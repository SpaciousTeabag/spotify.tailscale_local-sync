/**
 * Track matching.
 *
 * Spotify identifies a local file with `spotify:local:<artist>:<album>:<title>:<seconds>`.
 * The daemon never sees the file path, only that URI, so we match on normalized
 * metadata plus duration. Local libraries are messy (untagged files, "Artist -
 * Title" filenames, remaster suffixes), so every track exposes several matching
 * keys derived from metadata, filename and folder name.
 */

const QUALIFIER_WORDS =
  /(remaster(ed)?|deluxe|expanded|anniversary|special|bonus|explicit|clean|mono|stereo|radio\s*(edit|mix)|album\s*version|single\s*version|original\s*mix|instrumental|acoustic|live|demo|edit|version|mix|feat\.?|ft\.?|with\s)/i;

const TRAILING_QUALIFIER = /\s+[-–—]\s+(remaster(ed)?.*|live.*|demo.*|mono.*|stereo.*|.*\bedition\b.*|.*\bversion\b.*|.*\bmix\b.*)$/i;
const LEADING_TRACK_NUMBER = /^\s*(?:\d{1,3}\s*[.)\-–—]\s*|\d{1,2}\s+)/;
const BRACKETED = /\([^()]*\)|\[[^\[\]]*\]/g;

/**
 * Fold text for comparison: strip diacritics, case, punctuation and quotes.
 * Unicode letters/digits are preserved so non-Latin titles still match.
 * @param {unknown} input
 * @returns {string}
 */
export function normalizeText(input) {
  if (typeof input !== 'string' || !input) return '';
  return input
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[’'`´]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Remove release-qualifier noise: "(Remastered 2011)", "[Deluxe Edition]",
 * " - Live at Wembley", "feat. Someone".
 * @param {unknown} input
 * @returns {string}
 */
export function stripQualifiers(input) {
  if (typeof input !== 'string') return '';
  let out = input;
  // Bracketed groups are only dropped when they look like qualifiers; titles
  // such as "Time (Clock of the Heart)" must survive.
  out = out.replace(BRACKETED, (match) => (QUALIFIER_WORDS.test(match) ? ' ' : match));
  out = out.replace(/\s+(feat\.?|ft\.?|featuring)\s+.*$/i, ' ');
  out = out.replace(TRAILING_QUALIFIER, ' ');
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Decode one percent-encoded segment, tolerating producers that used `+` for
 * spaces and producers that used `%20`. Both interpretations are returned so
 * scoring can try either.
 * @param {string} raw
 * @returns {string[]}
 */
export function decodeComponentCandidates(raw) {
  if (typeof raw !== 'string' || raw === '') return [''];
  const hasPercentEscapes = /%[0-9a-f]{2}/i.test(raw);
  let decoded = raw;
  if (hasPercentEscapes) {
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      decoded = raw.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    }
  }
  const candidates = [];
  if (!hasPercentEscapes && raw.includes('+')) {
    // Some producers emit form-encoded segments where `+` means a space; treat
    // that as the primary reading and keep the literal as a fallback.
    candidates.push(raw.replace(/\+/g, ' '), raw);
  } else {
    candidates.push(decoded);
    if (decoded.includes('+')) candidates.push(decoded.replace(/\+/g, ' '));
  }
  return [...new Set(candidates.map((s) => s.trim()))];
}

/**
 * Parse `spotify:local:` into its components.
 * @param {unknown} uri
 * @returns {{artist: string, album: string, title: string, durationMs: number|null,
 *            candidates: {artist: string[], album: string[], title: string[]}} | null}
 */
export function parseSpotifyLocalUri(uri) {
  const PREFIX = 'spotify:local:';
  if (typeof uri !== 'string') return null;
  if (!uri.toLowerCase().startsWith(PREFIX)) return null;
  const rest = uri.slice(PREFIX.length);
  if (!rest) return null;

  let parts = rest.split(':');
  let durationSec = null;
  const last = parts[parts.length - 1];
  if (parts.length >= 2 && /^\d+$/.test(last)) {
    durationSec = Number(last);
    parts = parts.slice(0, -1);
  }
  if (parts.length < 2) return null;

  const artistCandidates = decodeComponentCandidates(parts[0] ?? '');
  const albumCandidates = decodeComponentCandidates(parts[1] ?? '');
  const titleRaw = parts.slice(2).join(':');
  const titleCandidates = titleRaw ? decodeComponentCandidates(titleRaw) : [''];

  return {
    artist: artistCandidates[0] ?? '',
    album: albumCandidates[0] ?? '',
    title: titleCandidates[0] ?? '',
    durationMs: durationSec === null ? null : durationSec * 1000,
    candidates: {
      artist: artistCandidates,
      album: albumCandidates,
      title: titleCandidates.length ? titleCandidates : [''],
    },
  };
}

/** Strip a file extension and leading track numbers from a basename. */
export function cleanFilename(filename) {
  if (typeof filename !== 'string') return '';
  return filename
    .replace(/\.[a-z0-9]{1,5}$/i, '')
    .replace(LEADING_TRACK_NUMBER, '')
    .trim();
}

/**
 * Build the normalized key sets used for scoring.
 * @param {{title?: string, artist?: string, album?: string, albumArtist?: string,
 *          filename?: string, folder?: string}} input
 * @returns {{titles: string[], artists: string[], albums: string[]}}
 */
export function buildTrackKeys(input = {}) {
  const titles = new Set();
  const artists = new Set();
  const albums = new Set();

  const addTitle = (value) => {
    for (const candidate of [value, stripQualifiers(value)]) {
      const norm = normalizeText(candidate);
      if (norm) titles.add(norm);
    }
  };
  const addArtist = (value) => {
    const norm = normalizeText(value);
    if (norm) artists.add(norm);
    // "A & B" / "A, B" / "A feat. B" -> individual names
    if (norm.includes(' ')) {
      const split = normalizeText(value.replace(/\s*(?:&|,|\/|\bfeat\.?\b|\bft\.?\b|\band\b)\s*/gi, ' '));
      if (split && split !== norm) artists.add(split);
    }
  };
  const addAlbum = (value) => {
    for (const candidate of [value, stripQualifiers(value)]) {
      const norm = normalizeText(candidate);
      if (norm) albums.add(norm);
    }
  };

  addTitle(input.title);
  addArtist(input.artist);
  addArtist(input.albumArtist);
  addAlbum(input.album);
  addAlbum(input.folder);

  const base = cleanFilename(input.filename);
  if (base) {
    addTitle(base);
    const split = base.split(/\s+[-–—]\s+/);
    if (split.length >= 2) {
      const [head, ...tail] = split;
      const remainder = tail.join(' - ');
      addTitle(remainder);
      addArtist(head);
      addArtist(remainder);
    }
  }

  return { titles: [...titles], artists: [...artists], albums: [...albums] };
}

/**
 * Build the key set for an incoming query.
 * @param {{title?: string, artist?: string, album?: string, durationMs?: number|null}} input
 */
export function buildQuery(input = {}) {
  const keys = buildTrackKeys({ title: input.title, artist: input.artist, album: input.album });
  return {
    ...keys,
    durationMs: Number.isFinite(input.durationMs) ? Number(input.durationMs) : null,
  };
}

/** Dice coefficient over token sets. */
export function diceCoefficient(a, b) {
  const left = new Set(String(a || '').split(' ').filter(Boolean));
  const right = new Set(String(b || '').split(' ').filter(Boolean));
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return (2 * shared) / (left.size + right.size);
}

/** Classic Levenshtein distance with two rolling rows. */
export function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let previous = new Array(b.length + 1);
  let current = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) previous[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
    }
    [previous, current] = [current, previous];
  }
  return previous[b.length];
}

/** Blended token/character similarity in [0, 1]. */
export function textSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const dice = diceCoefficient(a, b);
  const lev = 1 - levenshtein(a, b) / Math.max(a.length, b.length);
  return Math.min(1, Math.max(dice, 0.65 * lev + 0.35 * dice));
}

/**
 * Score how well a track matches a query. Higher is better, 0 means unrelated.
 * @param {object} track record with `keys` and `durationMs`
 * @param {{titles: string[], artists: string[], albums: string[], durationMs: number|null}} query
 * @returns {{score: number, strategy: string}}
 */
export function scoreTrack(track, query) {
  const keys = track.keys ?? buildTrackKeys(track);
  const durationDelta =
    Number.isFinite(track.durationMs) && track.durationMs > 0 && Number.isFinite(query.durationMs)
      ? Math.abs(track.durationMs - query.durationMs)
      : null;

  const sharesTitle = intersects(keys.titles, query.titles);
  const sharesArtist = intersects(keys.artists, query.artists);
  const sharesAlbum = intersects(keys.albums, query.albums);
  const bonus = durationBonus(durationDelta);

  if (sharesTitle && sharesArtist) {
    if (durationDelta === null || durationDelta <= 5000) return { score: 1, strategy: 'artist+title' };
    if (durationDelta <= 30000) return { score: 0.95, strategy: 'artist+title' };
    return { score: 0.8, strategy: 'artist+title' };
  }

  if (sharesTitle) {
    let score = 0.9 + bonus;
    if (!sharesArtist && query.artists.length && keys.artists.length) score -= 0.03;
    if (sharesAlbum) score += 0.01;
    return { score: clamp01(score), strategy: 'title' };
  }

  let bestSimilarity = 0;
  for (const queryTitle of query.titles) {
    for (const trackTitle of keys.titles) {
      const similarity = textSimilarity(queryTitle, trackTitle);
      if (similarity > bestSimilarity) bestSimilarity = similarity;
    }
  }
  if (bestSimilarity >= 0.72) {
    if (durationDelta !== null && durationDelta > 20000) return { score: 0, strategy: 'none' };
    const score = 0.3 + 0.55 * bestSimilarity + bonus * 0.5;
    return { score: clamp01(score), strategy: 'fuzzy-title' };
  }

  if (sharesAlbum && durationDelta !== null && durationDelta <= 3000) {
    return { score: 0.66, strategy: 'album+duration' };
  }
  return { score: 0, strategy: 'none' };
}

/** @param {number|null} deltaMs */
export function durationBonus(deltaMs) {
  if (deltaMs === null || deltaMs === undefined) return 0;
  if (deltaMs <= 2000) return 0.07;
  if (deltaMs <= 5000) return 0.04;
  if (deltaMs <= 15000) return 0.01;
  if (deltaMs <= 30000) return -0.05;
  return -0.15;
}

export const MATCH_THRESHOLD = 0.62;

/**
 * In-memory matcher over the current library. Rebuilt lazily whenever the
 * library reports a new version, so lookups stay O(candidates) per request.
 */
export class TrackMatcher {
  #tracks = [];
  #version = 0;
  #builtVersion = -1;
  #titleIndex = new Map();
  #tokenIndex = new Map();

  /** @param {object[]} tracks */
  setTracks(tracks) {
    this.#tracks = tracks;
    this.#version += 1;
  }

  get size() {
    return this.#tracks.length;
  }

  #ensureIndex() {
    if (this.#builtVersion === this.#version) return;
    this.#titleIndex = new Map();
    this.#tokenIndex = new Map();
    for (const track of this.#tracks) {
      const keys = track.keys ?? buildTrackKeys(track);
      for (const title of keys.titles) {
        addToMap(this.#titleIndex, title, track);
        for (const token of title.split(' ')) {
          if (token.length < 2) continue;
          addToMap(this.#tokenIndex, token, track);
        }
      }
    }
    this.#builtVersion = this.#version;
  }

  /**
   * @param {object} query from buildQuery()
   * @param {{threshold?: number, limit?: number}} [options]
   * @returns {{track: object, score: number, strategy: string, candidates: Array<{track: object, score: number, strategy: string}>} | null}
   */
  resolve(query, { threshold = MATCH_THRESHOLD, limit = 3 } = {}) {
    this.#ensureIndex();
    const candidates = this.#candidatePool(query);
    const scored = [];
    for (const track of candidates) {
      const { score, strategy } = scoreTrack(track, query);
      if (score > 0) scored.push({ track, score, strategy });
    }
    if (!scored.length) return null;
    scored.sort((a, b) => b.score - a.score || a.track.id.localeCompare(b.track.id));
    const best = scored[0];
    if (best.score < threshold) return null;
    return { ...best, candidates: scored.slice(0, limit) };
  }

  /**
   * Substring search used by `/library?q=` and for manual lookups.
   * @param {string} text
   * @param {number} [limit]
   */
  search(text, limit = 50) {
    this.#ensureIndex();
    const needle = normalizeText(text);
    if (!needle) return [];
    const results = [];
    for (const track of this.#tracks) {
      const keys = track.keys ?? buildTrackKeys(track);
      const haystacks = [
        ...keys.titles.map((t) => ({ value: t, weight: 2 })),
        ...keys.artists.map((a) => ({ value: a, weight: 1 })),
        ...keys.albums.map((al) => ({ value: al, weight: 1 })),
      ];
      let best = 0;
      for (const { value, weight } of haystacks) {
        if (value === needle) best = Math.max(best, 1 * weight);
        else if (value.startsWith(needle)) best = Math.max(best, 0.8 * weight);
        else if (value.includes(needle)) best = Math.max(best, 0.5 * weight);
      }
      if (best > 0) results.push({ track, score: best });
    }
    results.sort((a, b) => b.score - a.score || a.track.title.localeCompare(b.track.title));
    return results.slice(0, limit);
  }

  #candidatePool(query) {
    const pool = new Set();
    for (const title of query.titles) {
      for (const track of this.#titleIndex.get(title) ?? []) pool.add(track);
    }
    for (const token of query.titles.flatMap((t) => t.split(' '))) {
      if (token.length < 2) continue;
      for (const track of this.#tokenIndex.get(token) ?? []) pool.add(track);
    }
    const maxPool = 500;
    let candidates = [...pool];
    if (candidates.length > maxPool) {
      candidates = candidates.slice(0, maxPool);
    }
    // Nothing shares a token (e.g. a typo in the first word): fall back to a
    // bounded linear scan. Libraries are small enough that this stays cheap.
    if (candidates.length < 5 && this.#tracks.length <= 20000) {
      const seen = new Set(candidates.map((t) => t.id));
      for (const track of this.#tracks) if (!seen.has(track.id)) candidates.push(track);
    }
    return candidates;
  }
}

function addToMap(map, key, value) {
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
}

function intersects(a = [], b = []) {
  if (!a.length || !b.length) return false;
  const lookup = new Set(b);
  return a.some((value) => lookup.has(value));
}

function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}
