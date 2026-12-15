/**
 * Local music library: scanning, metadata extraction, cover art caching and
 * fuzzy lookup for `spotify:local:` URIs.
 *
 * The index is persisted to `<cacheDir>/index-v2.json` keyed by (path, size,
 * mtime) so restarts only re-read files that actually changed. Filesystem
 * watching triggers a debounced re-scan; unchanged files are not re-parsed.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { parseFile } from 'music-metadata';
import { buildQuery, buildTrackKeys, parseSpotifyLocalUri, TrackMatcher, cleanFilename } from './match.js';
import { DEFAULT_AUDIO_EXTENSIONS } from './config.js';
import { imageExtensionForMime } from './http-util.js';

const INDEX_VERSION = 2;
const MAX_ART_BYTES = 4 * 1024 * 1024;
const RESCAN_DEBOUNCE_MS = 500;

const IGNORED_DIRECTORY_NAMES = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.cache',
  '$recycle.bin',
  'system volume information',
  'lost+found',
  '@eadir',
  '.trash',
  '.trashes',
]);

/**
 * Stable track id derived from the library-relative path, so ids survive
 * daemon restarts and cache rebuilds. Case-only differences are folded because
 * Windows/macOS filesystems treat them as equal.
 * @param {string} relPath
 */
export function trackIdFromRelPath(relPath) {
  const normalized = relPath.split(path.sep).join('/').toLowerCase();
  return createHash('sha1').update(normalized).digest('hex').slice(0, 12);
}

export class Library {
  /**
   * @param {{musicDirs: string[], cacheDir: string, extensions?: string[],
   *          logger: object, watch?: boolean, scanConcurrency?: number}} options
   */
  constructor({ musicDirs, cacheDir, extensions = DEFAULT_AUDIO_EXTENSIONS, logger, watch = true, scanConcurrency = 4 }) {
    this.dirs = musicDirs;
    this.cacheDir = cacheDir;
    this.artDir = path.join(cacheDir, 'art');
    this.indexFile = path.join(cacheDir, 'index-v2.json');
    this.extensions = new Set(extensions.map((ext) => ext.toLowerCase()));
    this.logger = logger;
    this.watchEnabled = watch;
    this.scanConcurrency = scanConcurrency;

    /** @type {Map<string, object>} id -> record */
    this.records = new Map();
    /** @type {Map<string, string>} normalized absolute path -> id */
    this.pathToId = new Map();
    this.matcher = new TrackMatcher();

    /** @type {fs.FSWatcher[]} */
    this.watchers = [];
    this.rescanTimer = null;
    this.scanRunning = false;
    this.scanQueued = false;
    this.saveTimer = null;
    this.lastScanAt = null;
    this.lastScanDurationMs = 0;
    this.closed = false;
    this.startedAt = Date.now();
  }

  /**
   * Replace the indexed folders at runtime (used by the control panel).
   * Clears the index and re-scans, so removed folders stop being advertised.
   * @param {string[]} dirs absolute paths
   */
  async setDirs(dirs) {
    if (this.closed) return { indexed: 0, total: 0 };
    this.#stopWatchers();
    this.dirs = dirs;
    for (const id of [...this.records.keys()]) this.#deleteRecord(id);
    this.pathToId.clear();
    const result = await this.scanAll({ reason: 'folders-changed' });
    if (this.watchEnabled) this.#startWatchers();
    return result;
  }

  /** @returns {Promise<Library>} */
  async init() {
    await fsp.mkdir(this.artDir, { recursive: true });
    await this.#loadCache();
    await this.scanAll({ reason: 'startup' });
    if (this.watchEnabled) this.#startWatchers();
    return this;
  }

  get size() {
    return this.records.size;
  }

  /** @param {string} id */
  getRecord(id) {
    return this.records.get(id) ?? null;
  }

  /**
   * Public projection: never leaks absolute paths.
   * @param {object} record
   */
  publicTrack(record) {
    return {
      id: record.id,
      title: record.title,
      artist: record.artist,
      artists: record.artists,
      album: record.album,
      albumArtist: record.albumArtist,
      durationMs: record.durationMs,
      trackNo: record.trackNo,
      discNo: record.discNo,
      year: record.year,
      genre: record.genre,
      codec: record.codec,
      container: record.container,
      bitrate: record.bitrate,
      sampleRate: record.sampleRate,
      channels: record.channels,
      size: record.size,
      fileName: path.basename(record.path),
      hasArt: record.hasArt,
      artUrl: record.hasArt ? `/art/${record.id}` : null,
      streamUrl: `/stream/${record.id}`,
      addedAt: record.addedAt,
    };
  }

  /** @returns {object[]} */
  publicTracks() {
    return [...this.records.values()].map((record) => this.publicTrack(record));
  }

  /**
   * Resolve a `spotify:local:` URI to the best matching library file.
   * @param {string} uri
   */
  resolveSpotifyUri(uri) {
    const parsed = parseSpotifyLocalUri(uri);
    if (!parsed) return null;

    // Local URI encoders are inconsistent (percent-encoding vs `+`, artist and
    // title swapped, album omitted), so try a small Cartesian product of the
    // decoded candidates and keep the best score.
    const queries = [];
    const artists = parsed.candidates.artist.length ? parsed.candidates.artist : [''];
    const titles = parsed.candidates.title.length ? parsed.candidates.title : [''];
    for (const artist of artists) {
      for (const title of titles) {
        queries.push(buildQuery({ artist, album: parsed.album, title, durationMs: parsed.durationMs }));
        if (artist && title) {
          // swapped interpretation
          queries.push(buildQuery({ artist: title, album: parsed.album, title: artist, durationMs: parsed.durationMs }));
        }
      }
    }
    if (!queries.length) return null;

    let best = null;
    for (const query of queries) {
      const result = this.matcher.resolve(query);
      if (result && (!best || result.score > best.score)) best = { ...result, query };
    }
    return best;
  }

  /**
   * Free-text search over the current index.
   * @param {string} text
   * @param {number} [limit]
   */
  search(text, limit = 50) {
    return this.matcher.search(text, limit).map(({ track, score }) => ({ score, track: this.publicTrack(track) }));
  }

  /**
   * Full (incremental) scan of every configured root.
   * @param {{reason?: string, onProgress?: (info: {indexed: number, total: number}) => void}} [options]
   */
  async scanAll({ reason = 'manual', onProgress } = {}) {
    if (this.closed) return { indexed: 0, total: 0 };
    const startedAt = Date.now();
    const files = [];
    for (const dir of this.dirs) {
      try {
        await this.#walk(dir, dir, files);
      } catch (error) {
        this.logger.warn(`scan of ${dir} failed: ${error.message}`);
      }
    }

    const seenPaths = new Set();
    let parsedCount = 0;
    let unchangedCount = 0;
    await mapLimit(files, this.scanConcurrency, async (file) => {
      seenPaths.add(normalizePathKey(file.absPath));
      const existingId = this.pathToId.get(normalizePathKey(file.absPath));
      const existing = existingId ? this.records.get(existingId) : null;
      if (existing && existing.size === file.size && Math.abs(existing.mtimeMs - file.mtimeMs) < 1) {
        unchangedCount += 1;
        return;
      }
      const record = await this.#indexFile(file);
      if (record) {
        parsedCount += 1;
        if (onProgress) onProgress({ indexed: parsedCount, total: files.length });
      }
    });

    // Drop records whose files disappeared.
    for (const [id, record] of [...this.records]) {
      if (!seenPaths.has(normalizePathKey(record.path))) {
        this.#deleteRecord(id);
      }
    }

    this.#commit();
    this.lastScanAt = Date.now();
    this.lastScanDurationMs = this.lastScanAt - startedAt;
    this.logger.info(
      `scan(${reason}): ${this.records.size} tracks (${parsedCount} parsed, ${unchangedCount} unchanged) in ${this.lastScanDurationMs}ms`,
    );
    return { indexed: parsedCount, total: files.length };
  }

  /** Schedule a debounced re-scan (used by the filesystem watcher). */
  scheduleRescan(reason = 'watch') {
    if (this.closed) return;
    if (this.rescanTimer) clearTimeout(this.rescanTimer);
    this.rescanTimer = setTimeout(() => {
      this.rescanTimer = null;
      if (this.scanRunning) {
        this.scanQueued = true;
        return;
      }
      this.scanRunning = true;
      this.scanAll({ reason })
        .catch((error) => this.logger.error(`rescan failed: ${error.message}`))
        .finally(() => {
          this.scanRunning = false;
          if (this.scanQueued) {
            this.scanQueued = false;
            this.scheduleRescan('queued');
          }
        });
    }, RESCAN_DEBOUNCE_MS);
    this.rescanTimer.unref?.();
  }

  stats() {
    return {
      tracks: this.records.size,
      dirs: this.dirs.length,
      lastScanAt: this.lastScanAt,
      lastScanDurationMs: this.lastScanDurationMs,
      watching: this.watchers.length > 0,
      cacheDir: this.cacheDir,
    };
  }

  close() {
    this.closed = true;
    this.#stopWatchers();
    if (this.rescanTimer) clearTimeout(this.rescanTimer);
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
  }

  #stopWatchers() {
    for (const watcher of this.watchers) {
      try {
        watcher.close();
      } catch {
        /* ignore */
      }
    }
    this.watchers = [];
  }

  // ---------------------------------------------------------------------------
  // internals
  // ---------------------------------------------------------------------------

  async #walk(rootDir, currentDir, out) {
    let entries;
    try {
      entries = await fsp.readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      if (error.code !== 'ENOENT') this.logger.debug(`readdir ${currentDir}: ${error.message}`);
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const absPath = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORY_NAMES.has(entry.name.toLowerCase())) continue;
        await this.#walk(rootDir, absPath, out);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!this.extensions.has(path.extname(entry.name).toLowerCase())) continue;
      try {
        const stat = await fsp.stat(absPath);
        out.push({
          absPath,
          rootDir,
          relPath: path.relative(rootDir, absPath),
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      } catch {
        /* file vanished between readdir and stat */
      }
    }
  }

  /** @param {{absPath: string, rootDir: string, relPath: string, size: number, mtimeMs: number}} file */
  async #indexFile(file) {
    const id = this.#assignId(file);
    const folder = path.basename(path.dirname(file.absPath));
    /** @type {Record<string, any>} */
    const record = {
      id,
      path: file.absPath,
      rootDir: file.rootDir,
      relPath: file.relPath,
      size: file.size,
      mtimeMs: file.mtimeMs,
      title: cleanFilename(path.basename(file.absPath)) || path.basename(file.absPath),
      artist: '',
      artists: [],
      album: '',
      albumArtist: '',
      durationMs: 0,
      trackNo: null,
      discNo: null,
      year: null,
      genre: [],
      codec: '',
      container: '',
      bitrate: 0,
      sampleRate: 0,
      channels: 0,
      hasArt: false,
      artPath: null,
      artMime: null,
      artSize: 0,
      addedAt: Date.now(),
    };

    try {
      const metadata = await parseFile(file.absPath, { duration: true, skipCovers: false });
      const common = metadata.common ?? {};
      const format = metadata.format ?? {};
      const title = typeof common.title === 'string' ? common.title.trim() : '';
      const artistNames = Array.isArray(common.artists) && common.artists.length
        ? common.artists.filter(Boolean)
        : common.artist
          ? [common.artist]
          : [];

      record.title = title || record.title;
      record.artist = artistNames[0] || '';
      record.artists = artistNames;
      record.album = typeof common.album === 'string' ? common.album.trim() : '';
      record.albumArtist = typeof common.albumartist === 'string' ? common.albumartist.trim() : '';
      record.durationMs = Number.isFinite(format.duration) ? Math.round(format.duration * 1000) : 0;
      record.trackNo = common.track?.no ?? null;
      record.discNo = common.disk?.no ?? null;
      record.year = common.year ?? null;
      // music-metadata v13 exposes `genres`; older releases used `genre`.
      const genreList = Array.isArray(common.genres) ? common.genres : Array.isArray(common.genre) ? common.genre : [];
      record.genre = genreList.slice(0, 8);
      record.codec = format.codec ?? '';
      record.container = format.container ?? '';
      record.bitrate = Number.isFinite(format.bitrate) ? Math.round(format.bitrate) : 0;
      record.sampleRate = Number.isFinite(format.sampleRate) ? format.sampleRate : 0;
      record.channels = Number.isFinite(format.numberOfChannels) ? format.numberOfChannels : 0;

      const picture = pickCover(common.picture);
      if (picture?.data && picture.data.length && picture.data.length <= MAX_ART_BYTES) {
        const extension = imageExtensionForMime(picture.format);
        const artPath = path.join(this.artDir, `${id}${extension}`);
        await fsp.mkdir(this.artDir, { recursive: true });
        await fsp.writeFile(artPath, picture.data);
        record.hasArt = true;
        record.artPath = artPath;
        record.artMime = normalizeImageMime(picture.format);
        record.artSize = picture.data.length;
      }
    } catch (error) {
      this.logger.debug(`metadata parse failed for ${file.relPath}: ${error.message}`);
    }

    this.#storeRecord(record, folder);
    return record;
  }

  /** @param {Record<string, any>} record */
  #storeRecord(record, folder) {
    const previous = this.records.get(record.id);
    if (previous) {
      // keep first-seen timestamp so the guest UI stays stable
      record.addedAt = previous.addedAt;
      if (previous.artPath && previous.artMime === record.artMime && record.artPath === previous.artPath) {
        record.hasArt = true;
      }
      if (!record.hasArt && previous.artPath) {
        record.hasArt = false;
      }
    }
    if (!record.hasArt) {
      record.artPath = null;
      record.artMime = null;
      record.artSize = 0;
    }
    record.folder = folder;
    record.keys = buildTrackKeys({
      title: record.title,
      artist: record.artist,
      album: record.album,
      albumArtist: record.albumArtist,
      filename: path.basename(record.path),
      folder,
    });
    this.records.set(record.id, record);
    this.pathToId.set(normalizePathKey(record.path), record.id);
  }

  /** @param {string} id */
  #deleteRecord(id) {
    const record = this.records.get(id);
    if (!record) return;
    this.records.delete(id);
    this.pathToId.delete(normalizePathKey(record.path));
    if (record.artPath) fsp.unlink(record.artPath).catch(() => {});
  }

  /** @param {{absPath: string, rootDir: string, relPath: string}} file */
  #assignId(file) {
    const base = trackIdFromRelPath(file.relPath);
    let candidate = base;
    let suffix = 1;
    while (true) {
      const existing = this.records.get(candidate);
      if (!existing) return candidate;
      if (normalizePathKey(existing.path) === normalizePathKey(file.absPath)) return candidate;
      candidate = `${base}${(suffix += 1).toString(36)}`;
    }
  }

  #commit() {
    this.matcher.setTracks([...this.records.values()]);
    this.#scheduleSave();
  }

  #scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveIndex().catch((error) => this.logger.warn(`could not write index cache: ${error.message}`));
    }, 250);
    this.saveTimer.unref?.();
  }

  async saveIndex() {
    const payload = {
      version: INDEX_VERSION,
      savedAt: new Date().toISOString(),
      dirs: this.dirs,
      tracks: [...this.records.values()].map((record) => ({
        id: record.id,
        path: record.path,
        rootDir: record.rootDir,
        relPath: record.relPath,
        size: record.size,
        mtimeMs: record.mtimeMs,
        title: record.title,
        artist: record.artist,
        artists: record.artists,
        album: record.album,
        albumArtist: record.albumArtist,
        durationMs: record.durationMs,
        trackNo: record.trackNo,
        discNo: record.discNo,
        year: record.year,
        genre: record.genre,
        codec: record.codec,
        container: record.container,
        bitrate: record.bitrate,
        sampleRate: record.sampleRate,
        channels: record.channels,
        hasArt: record.hasArt,
        artPath: record.artPath,
        artMime: record.artMime,
        artSize: record.artSize,
        addedAt: record.addedAt,
      })),
    };
    await fsp.mkdir(this.cacheDir, { recursive: true });
    const tmp = `${this.indexFile}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(payload));
    await fsp.rename(tmp, this.indexFile);
  }

  async #loadCache() {
    let raw;
    try {
      raw = await fsp.readFile(this.indexFile, 'utf8');
    } catch {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.logger.warn('index cache is corrupt; rebuilding from scratch');
      return;
    }
    if (!parsed || parsed.version !== INDEX_VERSION || !Array.isArray(parsed.tracks)) return;

    let restored = 0;
    for (const stored of parsed.tracks) {
      if (!stored || typeof stored.path !== 'string' || typeof stored.id !== 'string') continue;
      let stat;
      try {
        stat = await fsp.stat(stored.path);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      if (stat.size !== stored.size || Math.abs(stat.mtimeMs - stored.mtimeMs) > 1) continue;

      const record = { ...stored };
      if (record.hasArt && record.artPath) {
        try {
          const artStat = await fsp.stat(record.artPath);
          record.artSize = artStat.size;
        } catch {
          record.hasArt = false;
          record.artPath = null;
          record.artMime = null;
        }
      }
      this.#storeRecord(record, path.basename(path.dirname(record.path)));
      restored += 1;
    }
    if (restored) {
      this.#commit();
      this.logger.info(`restored ${restored} tracks from index cache`);
    }
  }

  #startWatchers() {
    for (const dir of this.dirs) {
      try {
        const watcher = fs.watch(dir, { recursive: true }, () => this.scheduleRescan('fs-event'));
        watcher.on('error', (error) => this.logger.warn(`watcher error for ${dir}: ${error.message}`));
        this.watchers.push(watcher);
      } catch (error) {
        this.logger.warn(`could not watch ${dir}: ${error.message}`);
      }
    }
    if (this.watchers.length) this.logger.info(`watching ${this.watchers.length} director${this.watchers.length === 1 ? 'y' : 'ies'} for changes`);
  }
}

function pickCover(pictures) {
  if (!Array.isArray(pictures) || !pictures.length) return null;
  const front = pictures.find((picture) => typeof picture?.type === 'string' && /front/i.test(picture.type));
  return front ?? pictures[0];
}

function normalizeImageMime(format) {
  if (typeof format !== 'string' || !format) return 'image/jpeg';
  const lower = format.toLowerCase();
  if (lower === 'image/jpg') return 'image/jpeg';
  return lower.startsWith('image/') ? lower : 'image/jpeg';
}

function normalizePathKey(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function mapLimit(items, limit, worker) {
  let cursor = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      await worker(items[index], index);
    }
  });
  await Promise.all(runners);
}
