import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildQuery,
  buildTrackKeys,
  cleanFilename,
  diceCoefficient,
  normalizeText,
  parseSpotifyLocalUri,
  scoreTrack,
  stripQualifiers,
  textSimilarity,
  TrackMatcher,
} from '../daemon/lib/match.js';

function makeTrack({ id = 'aaaa00000001', title, artist, album = '', durationMs = 180000 }) {
  return {
    id,
    title,
    artist,
    album,
    albumArtist: '',
    durationMs,
    keys: buildTrackKeys({ title, artist, album }),
  };
}

describe('normalizeText', () => {
  it('folds case, diacritics and punctuation', () => {
    assert.equal(normalizeText('Café del Mar'), 'cafe del mar');
    assert.equal(normalizeText('Sigur Rós'), 'sigur ros');
    assert.equal(normalizeText('AC/DC'), 'ac dc');
    assert.equal(normalizeText("Don't Stop Me Now"), 'dont stop me now');
    assert.equal(normalizeText('Guns & Roses'), 'guns and roses');
    assert.equal(normalizeText('  extra   spaces '), 'extra spaces');
  });

  it('keeps non-latin scripts instead of dropping them', () => {
    assert.equal(normalizeText('東京事変'), '東京事変');
    assert.equal(normalizeText('Кино'), 'кино');
  });

  it('returns empty string for non-strings', () => {
    assert.equal(normalizeText(undefined), '');
    assert.equal(normalizeText(null), '');
    assert.equal(normalizeText(42), '');
  });
});

describe('stripQualifiers', () => {
  it('drops release qualifiers', () => {
    assert.equal(stripQualifiers('Song (Remastered 2011)'), 'Song');
    assert.equal(stripQualifiers('Song [Deluxe Edition]'), 'Song');
    assert.equal(stripQualifiers('Song (2011 Remaster)'), 'Song');
    assert.equal(stripQualifiers('Song - Live at Wembley'), 'Song');
  });

  it('drops featured artists', () => {
    assert.equal(stripQualifiers('Song feat. Someone Else'), 'Song');
    assert.equal(stripQualifiers('Song ft. Someone'), 'Song');
  });

  it('keeps meaningful parentheses', () => {
    assert.equal(stripQualifiers('Time (Clock of the Heart)'), 'Time (Clock of the Heart)');
    assert.equal(stripQualifiers('Song (Part 2)'), 'Song (Part 2)');
  });
});

describe('cleanFilename', () => {
  it('strips extensions and leading track numbers', () => {
    assert.equal(cleanFilename('01 - First Song.mp3'), 'First Song');
    assert.equal(cleanFilename('03. Song.flac'), 'Song');
    assert.equal(cleanFilename('12 Song.ogg'), 'Song');
    assert.equal(cleanFilename('Just A Song.m4a'), 'Just A Song');
    assert.equal(cleanFilename('1999.mp3'), '1999');
  });
});

describe('parseSpotifyLocalUri', () => {
  it('parses the canonical form', () => {
    const parsed = parseSpotifyLocalUri('spotify:local:Energy%2052:Energy%2052:9%20PM:180');
    assert.equal(parsed.artist, 'Energy 52');
    assert.equal(parsed.album, 'Energy 52');
    assert.equal(parsed.title, '9 PM');
    assert.equal(parsed.durationMs, 180000);
  });

  it('treats + as a space when nothing is percent-encoded', () => {
    const parsed = parseSpotifyLocalUri('spotify:local:Artist+Name:Album+Name:Track+Name:180');
    assert.equal(parsed.artist, 'Artist Name');
    assert.equal(parsed.title, 'Track Name');
  });

  it('decodes UTF-8 percent escapes', () => {
    const parsed = parseSpotifyLocalUri('spotify:local:Bj%C3%B6rk:Homogenic:J%C3%B3ga:305');
    assert.equal(parsed.artist, 'Björk');
    assert.equal(parsed.title, 'Jóga');
  });

  it('handles a missing duration', () => {
    const parsed = parseSpotifyLocalUri('spotify:local:Artist:Album:Title');
    assert.equal(parsed.durationMs, null);
    assert.equal(parsed.title, 'Title');
  });

  it('keeps colons inside the title', () => {
    const parsed = parseSpotifyLocalUri('spotify:local:A:B:C:D:180');
    assert.equal(parsed.title, 'C:D');
  });

  it('rejects non-local URIs', () => {
    assert.equal(parseSpotifyLocalUri('spotify:track:4uLU6hMCjMI75M1A2tKUQC'), null);
    assert.equal(parseSpotifyLocalUri('spotify:local:'), null);
    assert.equal(parseSpotifyLocalUri(null), null);
  });
});

describe('buildTrackKeys', () => {
  it('derives keys from filename when tags are missing', () => {
    const keys = buildTrackKeys({ filename: '01 - Artist One - First Song.mp3', folder: 'Album A' });
    assert.ok(keys.titles.includes('first song'));
    assert.ok(keys.artists.includes('artist one'));
  });

  it('keeps qualifier-free variants', () => {
    const keys = buildTrackKeys({ title: 'Song (Remastered 2011)', artist: 'Band' });
    assert.ok(keys.titles.includes('song remastered 2011'));
    assert.ok(keys.titles.includes('song'));
  });
});

describe('scoreTrack', () => {
  it('scores an artist+title match at the top', () => {
    const track = makeTrack({ title: 'First Song', artist: 'Artist One', durationMs: 1568 });
    const { score } = scoreTrack(track, buildQuery({ title: 'First Song', artist: 'Artist One', durationMs: 1568 }));
    assert.equal(score, 1);
  });

  it('prefers the track whose duration matches', () => {
    const short = makeTrack({ id: 'aaaa00000001', title: 'Intro', artist: 'Band', durationMs: 30000 });
    const long = makeTrack({ id: 'aaaa00000002', title: 'Intro', artist: 'Band', durationMs: 240000 });
    const query = buildQuery({ title: 'Intro', artist: 'Band', durationMs: 241000 });
    assert.ok(scoreTrack(long, query).score > scoreTrack(short, query).score);
  });

  it('falls back to fuzzy title matching', () => {
    const track = makeTrack({ title: 'Bohemian Rhapsody', artist: 'Queen', durationMs: 355000 });
    const query = buildQuery({ title: 'Bohemian Rapsody', artist: '', durationMs: 355000 });
    const { score, strategy } = scoreTrack(track, query);
    assert.ok(score > 0.62, `expected > 0.62, got ${score}`);
    assert.ok(['fuzzy-title', 'title'].includes(strategy));
  });

  it('returns zero for unrelated tracks', () => {
    const track = makeTrack({ title: 'Bohemian Rhapsody', artist: 'Queen' });
    const query = buildQuery({ title: 'Sandstorm', artist: 'Darude', durationMs: 220000 });
    assert.equal(scoreTrack(track, query).score, 0);
  });
});

describe('similarity helpers', () => {
  it('computes dice coefficient over tokens', () => {
    assert.equal(diceCoefficient('a b', 'a b'), 1);
    assert.equal(diceCoefficient('a b', 'c d'), 0);
    assert.ok(diceCoefficient('first song', 'first son') > 0.4);
  });

  it('blends token and character similarity', () => {
    assert.equal(textSimilarity('first song', 'first song'), 1);
    assert.ok(textSimilarity('first song', 'first son') > 0.7);
  });
});

describe('TrackMatcher', () => {
  const tracks = [
    makeTrack({ id: 'aaaa00000001', title: 'First Song', artist: 'Artist One', album: 'Album A', durationMs: 1568 }),
    makeTrack({ id: 'aaaa00000002', title: 'Second Song', artist: 'Artist One', album: 'Album A', durationMs: 1045 }),
    makeTrack({ id: 'aaaa00000003', title: 'First Song', artist: 'Artist Two', album: 'Album B', durationMs: 200000 }),
  ];

  const matcher = new TrackMatcher();
  matcher.setTracks(tracks);

  it('resolves by artist and title', () => {
    const result = matcher.resolve(buildQuery({ title: 'First Song', artist: 'Artist Two', durationMs: 200000 }));
    assert.ok(result);
    assert.equal(result.track.id, 'aaaa00000003');
    assert.equal(result.strategy, 'artist+title');
  });

  it('uses duration to disambiguate', () => {
    const result = matcher.resolve(buildQuery({ title: 'First Song', artist: '', durationMs: 1500 }));
    assert.ok(result);
    assert.equal(result.track.id, 'aaaa00000001');
  });

  it('returns null when nothing is close enough', () => {
    assert.equal(matcher.resolve(buildQuery({ title: 'Unrelated', artist: 'Nobody' })), null);
  });

  it('searches title, artist and album', () => {
    assert.equal(matcher.search('first').length, 2);
    assert.equal(matcher.search('album b')[0].track.id, 'aaaa00000003');
    assert.equal(matcher.search('').length, 0);
  });
});
