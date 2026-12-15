import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, unlink, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { Library, trackIdFromRelPath } from '../daemon/lib/library.js';
import { nullLogger } from '../daemon/lib/logger.js';
import { makeDefaultLibrary, makeTempMusicDir, TMP_ROOT } from './helpers/harness.js';
import { makeMp3 } from './helpers/fixtures.js';

/** @type {string} */
let musicDir;
/** @type {string} */
let cacheDir;
/** @type {Library} */
let library;

before(async () => {
  musicDir = await makeDefaultLibrary();
  cacheDir = await mkdtemp(path.join(TMP_ROOT, 'cache-'));
  library = new Library({ musicDirs: [musicDir], cacheDir, logger: nullLogger, watch: false });
  await library.init();
});

after(async () => {
  library?.close();
  await rm(musicDir, { recursive: true, force: true });
  await rm(cacheDir, { recursive: true, force: true });
});

describe('Library indexing', () => {
  it('indexes supported files and ignores the rest', () => {
    assert.equal(library.size, 4);
  });

  it('reads ID3 metadata', () => {
    const track = library.publicTracks().find((candidate) => candidate.title === 'First Song');
    assert.ok(track, 'expected First Song in the index');
    assert.equal(track.artist, 'Artist One');
    assert.equal(track.album, 'Album A');
    assert.equal(track.genre[0], 'Rock');
    assert.equal(track.codec, 'MPEG 1 Layer 3');
    assert.ok(track.durationMs > 1000 && track.durationMs < 3000, `unexpected duration ${track.durationMs}`);
  });

  it('falls back to the filename when tags are missing', () => {
    const track = library.publicTracks().find((candidate) => candidate.fileName === 'Untagged Track.mp3');
    assert.ok(track);
    assert.equal(track.title, 'Untagged Track');
    assert.equal(track.artist, '');
  });

  it('reads WAV INFO tags', () => {
    const track = library.publicTracks().find((candidate) => candidate.fileName === 'Live Recording.wav');
    assert.ok(track);
    assert.equal(track.title, 'Live Recording');
    assert.equal(track.artist, 'Wav Artist');
    assert.ok(track.durationMs >= 400 && track.durationMs <= 700, `unexpected duration ${track.durationMs}`);
  });

  it('extracts and caches cover art', async () => {
    const track = library.publicTracks().find((candidate) => candidate.title === 'First Song');
    assert.equal(track.hasArt, true);
    assert.equal(track.artUrl, `/art/${track.id}`);
    const record = library.getRecord(track.id);
    assert.equal(record.artMime, 'image/png');
    const bytes = await readFile(record.artPath);
    assert.ok(bytes.length > 0);
    assert.equal(bytes[0], 0x89, 'PNG signature');
  });

  it('exposes no absolute paths in the public projection', () => {
    const track = library.publicTracks()[0];
    assert.equal('path' in track, false);
    assert.equal('rootDir' in track, false);
    assert.equal(track.fileName.includes('\\'), false);
    assert.ok(track.streamUrl.startsWith('/stream/'));
  });

  it('derives stable ids from the relative path', () => {
    assert.equal(trackIdFromRelPath('Artist One/Album A/01 - First Song.mp3'), trackIdFromRelPath('artist one/album a/01 - first song.mp3'));
    assert.match(trackIdFromRelPath('x.mp3'), /^[a-f0-9]{12}$/);
  });
});

describe('Library persistence', () => {
  it('writes an index cache and restores identical ids', async () => {
    await library.saveIndex();
    const cacheRaw = await readFile(path.join(cacheDir, 'index-v2.json'), 'utf8');
    const cached = JSON.parse(cacheRaw);
    assert.equal(cached.version, 2);
    assert.equal(cached.tracks.length, 4);

    const idsBefore = library.publicTracks().map((track) => track.id).sort();

    const restored = new Library({ musicDirs: [musicDir], cacheDir, logger: nullLogger, watch: false });
    await restored.init();
    const idsAfter = restored.publicTracks().map((track) => track.id).sort();
    assert.deepEqual(idsAfter, idsBefore);
    assert.equal(restored.size, 4);

    const firstSong = restored.publicTracks().find((track) => track.title === 'First Song');
    assert.equal(firstSong.hasArt, true, 'art must survive a cache restore');
    restored.close();
  });

  it('rebuilds when a cached file changed on disk', async () => {
    const target = path.join(musicDir, 'Artist One', 'Album A', '02 - Second Song.mp3');
    await writeFile(target, makeMp3({ title: 'Second Song (Reprise)', artist: 'Artist One', album: 'Album A', frames: 30 }));

    const lib = new Library({ musicDirs: [musicDir], cacheDir, logger: nullLogger, watch: false });
    await lib.init();
    const track = lib.publicTracks().find((candidate) => candidate.fileName === '02 - Second Song.mp3');
    assert.equal(track.title, 'Second Song (Reprise)');
    lib.close();
  });
});

describe('Library resolve', () => {
  it('matches a percent-encoded spotify:local URI', () => {
    const uri = `spotify:local:${encodeURIComponent('Artist One')}:${encodeURIComponent('Album A')}:${encodeURIComponent('First Song')}:2`;
    const result = library.resolveSpotifyUri(uri);
    assert.ok(result, 'expected a match');
    assert.equal(result.track.title, 'First Song');
    assert.equal(result.score, 1);
    assert.equal(result.strategy, 'artist+title');
  });

  it('matches a + encoded URI', () => {
    const result = library.resolveSpotifyUri('spotify:local:Artist+One:Album+A:First+Song:2');
    assert.ok(result);
    assert.equal(result.track.title, 'First Song');
  });

  it('matches when the duration is missing', () => {
    const result = library.resolveSpotifyUri('spotify:local:Artist%20One:Album%20A:First%20Song');
    assert.ok(result);
    assert.equal(result.track.title, 'First Song');
  });

  it('matches the untagged file through its filename', () => {
    const result = library.resolveSpotifyUri('spotify:local::Artist%20Two:Untagged%20Track:2');
    assert.ok(result, 'expected the untagged file to match by filename');
    assert.equal(library.publicTrack(result.track).fileName, 'Untagged Track.mp3');
  });

  it('returns null for unrelated queries', () => {
    assert.equal(library.resolveSpotifyUri('spotify:local:Nobody:Nowhere:Sandstorm:220'), null);
    assert.equal(library.resolveSpotifyUri('spotify:track:4uLU6hMCjMI75M1A2tKUQC'), null);
  });

  it('surfaces the strongest candidates', () => {
    const result = library.resolveSpotifyUri('spotify:local:Artist%20One:Album%20A:First%20Song:2');
    assert.ok(result.candidates.length >= 1);
    assert.equal(result.candidates[0].track.id, result.track.id);
  });
});

describe('Library search', () => {
  it('searches by title, artist and album', () => {
    assert.ok(library.search('first').length >= 1);
    assert.ok(library.search('artist one').length >= 2);
    assert.equal(library.search('zzzz').length, 0);
  });
});

describe('Library rescans', () => {
  it('picks up new files and drops deleted ones', async () => {
    const before = library.size;
    const added = path.join(musicDir, 'Artist Two', 'Brand New.mp3');
    await writeFile(added, makeMp3({ title: 'Brand New', artist: 'Artist Two', album: 'Fresh' }));
    await library.scanAll({ reason: 'test-add' });
    assert.equal(library.size, before + 1);
    assert.ok(library.publicTracks().some((track) => track.title === 'Brand New'));

    await unlink(added);
    await library.scanAll({ reason: 'test-remove' });
    assert.equal(library.size, before);
  });
});

describe('Library folder changes', () => {
  it('switches indexed folders at runtime', async () => {
    const dirA = await makeTempMusicDir({ 'a.mp3': makeMp3({ title: 'Track A', artist: 'A' }) });
    const dirB = await makeTempMusicDir({
      'b.mp3': makeMp3({ title: 'Track B', artist: 'B' }),
      'c.mp3': makeMp3({ title: 'Track C', artist: 'B' }),
    });
    const cache = await mkdtemp(path.join(TMP_ROOT, 'cache-switch-'));

    const lib = new Library({ musicDirs: [dirA], cacheDir: cache, logger: nullLogger, watch: false });
    await lib.init();
    assert.equal(lib.size, 1);

    await lib.setDirs([dirB]);
    assert.deepEqual(lib.dirs, [dirB]);
    assert.equal(lib.size, 2);
    assert.ok(lib.publicTracks().every((track) => track.fileName !== 'a.mp3'));

    await lib.setDirs([dirA, dirB]);
    assert.equal(lib.size, 3);
    assert.equal(lib.stats().dirs, 2);

    lib.close();
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
    await rm(cache, { recursive: true, force: true });
  });
});

describe('Library watcher', () => {
  it('indexes a new file without a manual rescan', async () => {
    const watchDir = await mkdtemp(path.join(TMP_ROOT, 'watch-'));
    const watchCache = await mkdtemp(path.join(TMP_ROOT, 'watch-cache-'));
    await writeFile(path.join(watchDir, 'one.mp3'), makeMp3({ title: 'Watched One', artist: 'Watcher' }));

    const watched = new Library({ musicDirs: [watchDir], cacheDir: watchCache, logger: nullLogger, watch: true });
    await watched.init();
    assert.equal(watched.size, 1);

    await writeFile(path.join(watchDir, 'two.mp3'), makeMp3({ title: 'Watched Two', artist: 'Watcher' }));

    const deadline = Date.now() + 15000;
    while (watched.size < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    assert.equal(watched.size, 2, 'watcher should have picked up the new file');
    assert.ok((await stat(watchDir)).isDirectory());

    watched.close();
    await rm(watchDir, { recursive: true, force: true });
    await rm(watchCache, { recursive: true, force: true });
  });
});
