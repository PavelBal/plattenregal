// Unit tests for js/core/drive-redirect.js: the automatic Drive reconnect by a full-page OAuth
// redirect (issue #30). Pure functions only; no browser globals needed.
// Run from the repo root: node --test tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTH_ENDPOINT,
  abandoned,
  BLOCKING_ERRORS,
  MAX_UNRETURNED_TRIPS,
  MISSING_SCOPE,
  PENDING_MAX_AGE_MS,
  TRIP_MIN_INTERVAL_MS,
  armed,
  autoReconnectBlocker,
  blocked,
  buildAuthUrl,
  clientKey,
  isArmed,
  newState,
  normalizeMarker,
  parseAuthFragment,
  redirectUriFor,
  resolveAuthReturn,
  returned,
  started,
  unreturned
} from '../js/core/drive-redirect.js';

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const CLIENT = 'client-1.apps.googleusercontent.com';
const NOW = Date.UTC(2026, 11, 12, 10, 0, 0);
const STATE = 'a'.repeat(32);

const marker = (extra = {}) => ({ clientKey: clientKey(CLIENT), blocked: false, strikes: 0, lastTripAt: 0, pending: null, ...extra });
const fragment = (params) => `#${new URLSearchParams(params).toString()}`;
const grant = (extra = {}) => fragment({
  access_token: 'tok-redirect', token_type: 'Bearer', expires_in: '3599', scope: SCOPE, state: STATE, ...extra
});

test('redirectUriFor: the app directory, without file name, query or fragment', () => {
  assert.equal(redirectUriFor('https://pavelbal.github.io/plattenregal/'), 'https://pavelbal.github.io/plattenregal/');
  assert.equal(redirectUriFor('https://pavelbal.github.io/plattenregal/index.html'), 'https://pavelbal.github.io/plattenregal/');
  assert.equal(redirectUriFor('https://pavelbal.github.io/plattenregal/index.html?x=1#access_token=t'),
    'https://pavelbal.github.io/plattenregal/');
  assert.equal(redirectUriFor('https://pavelbal.github.io/plattenregal/?a=b#c'), 'https://pavelbal.github.io/plattenregal/');
  assert.equal(redirectUriFor('http://localhost:8000/index.html'), 'http://localhost:8000/');
  assert.equal(redirectUriFor('http://localhost:8000/'), 'http://localhost:8000/');
});

test('buildAuthUrl: implicit grant without a prompt, with state and login_hint, nothing else', () => {
  const url = new URL(buildAuthUrl({
    clientId: CLIENT, redirectUri: 'https://pavelbal.github.io/plattenregal/', scope: SCOPE, state: STATE,
    loginHint: 'user+tag@example.com'
  }));
  assert.equal(`${url.origin}${url.pathname}`, AUTH_ENDPOINT);
  assert.equal(AUTH_ENDPOINT, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    client_id: CLIENT,
    redirect_uri: 'https://pavelbal.github.io/plattenregal/',
    response_type: 'token',
    scope: SCOPE,
    state: STATE,
    prompt: 'none',
    login_hint: 'user+tag@example.com'
  });
  assert.ok(url.search.includes('login_hint=user%2Btag%40example.com'), 'the hint is encoded');
  assert.equal(url.hash, '');
  assert.ok(!url.searchParams.has('include_granted_scopes'));
});

test('buildAuthUrl: no login_hint parameter without a hint', () => {
  const url = new URL(buildAuthUrl({ clientId: CLIENT, redirectUri: 'http://localhost:8000/', scope: SCOPE, state: STATE }));
  assert.ok(!url.searchParams.has('login_hint'));
  assert.equal(url.searchParams.get('prompt'), 'none');
});

test('parseAuthFragment: a token answer', () => {
  assert.deepEqual(parseAuthFragment(grant()), {
    state: STATE, accessToken: 'tok-redirect', expiresIn: 3599, tokenType: 'Bearer', scope: SCOPE, error: ''
  });
});

test('parseAuthFragment: an error answer; an odd error code is reported as invalid_response', () => {
  assert.deepEqual(parseAuthFragment(fragment({ error: 'interaction_required', state: STATE })), {
    state: STATE, accessToken: '', expiresIn: 0, tokenType: '', scope: '', error: 'interaction_required'
  });
  for (const odd of ['<script>', 'Login Required', 'x'.repeat(41), 'access_denied tok-1']) {
    assert.equal(parseAuthFragment(fragment({ error: odd, state: STATE })).error, 'invalid_response', odd);
  }
});

test('parseAuthFragment: no OAuth answer gives null (empty, other fragments, the query is never read)', () => {
  for (const hash of ['', '#', '#section-2', '#foo=bar', null, undefined]) {
    assert.equal(parseAuthFragment(hash), null, String(hash));
  }
  assert.notEqual(parseAuthFragment('#state=abc'), null, 'a lone state still counts as an answer (cleared, then ignored)');
  assert.equal(parseAuthFragment('?access_token=tok&state=abc'), null, 'a query string is not a fragment');
});

test('resolveAuthReturn: none and unreturned without an answer', () => {
  assert.deepEqual(resolveAuthReturn({ fragment: null, pending: null, now: NOW, scope: SCOPE }), { outcome: 'none' });
  assert.deepEqual(
    resolveAuthReturn({ fragment: null, pending: { state: STATE, startedAt: NOW - 1000 }, now: NOW, scope: SCOPE }),
    { outcome: 'unreturned' });
});

test('resolveAuthReturn: success only with the pending state, in time, Bearer and drive.file', () => {
  const pending = { state: STATE, startedAt: NOW - 5000 };
  assert.deepEqual(resolveAuthReturn({ fragment: parseAuthFragment(grant()), pending, now: NOW, scope: SCOPE }), {
    outcome: 'success', accessToken: 'tok-redirect', expiresIn: 3599
  });
  const wide = parseAuthFragment(grant({ scope: `openid ${SCOPE} email`, token_type: 'bearer' }));
  assert.equal(resolveAuthReturn({ fragment: wide, pending, now: NOW, scope: SCOPE }).outcome, 'success');
});

test('resolveAuthReturn: foreign without a pending trip, with another state or an expired one', () => {
  const answer = parseAuthFragment(grant());
  assert.deepEqual(resolveAuthReturn({ fragment: answer, pending: null, now: NOW, scope: SCOPE }), { outcome: 'foreign' });
  const other = { state: 'b'.repeat(32), startedAt: NOW - 1000 };
  assert.deepEqual(resolveAuthReturn({ fragment: answer, pending: other, now: NOW, scope: SCOPE }), { outcome: 'foreign' });
  const old = { state: STATE, startedAt: NOW - PENDING_MAX_AGE_MS - 1 };
  assert.deepEqual(resolveAuthReturn({ fragment: answer, pending: old, now: NOW, scope: SCOPE }), { outcome: 'foreign' });
  const justInTime = { state: STATE, startedAt: NOW - PENDING_MAX_AGE_MS };
  assert.equal(resolveAuthReturn({ fragment: answer, pending: justInTime, now: NOW, scope: SCOPE }).outcome, 'success');
  const future = { state: STATE, startedAt: NOW + 2 * 60 * 1000 };
  assert.equal(resolveAuthReturn({ fragment: answer, pending: future, now: NOW, scope: SCOPE }).outcome, 'foreign');
  const noState = parseAuthFragment(fragment({ access_token: 'tok', token_type: 'Bearer', expires_in: '3599', scope: SCOPE }));
  assert.equal(resolveAuthReturn({ fragment: noState, pending: { state: '', startedAt: NOW }, now: NOW, scope: SCOPE }).outcome,
    'foreign', 'an empty state never matches');
});

test('resolveAuthReturn: an error answer, a token without drive.file and an invalid token answer are errors', () => {
  const pending = { state: STATE, startedAt: NOW - 1000 };
  const err = parseAuthFragment(fragment({ error: 'login_required', state: STATE }));
  assert.deepEqual(resolveAuthReturn({ fragment: err, pending, now: NOW, scope: SCOPE }), { outcome: 'error', error: 'login_required' });
  for (const narrow of [{ scope: 'https://www.googleapis.com/auth/drive.readonly' }, { scope: '' }, { scope: 'openid email' }]) {
    const answer = parseAuthFragment(grant(narrow));
    assert.deepEqual(resolveAuthReturn({ fragment: answer, pending, now: NOW, scope: SCOPE }),
      { outcome: 'error', error: MISSING_SCOPE }, JSON.stringify(narrow));
  }
  for (const bad of [
    { token_type: 'mac' },
    { access_token: '' },
    { expires_in: '0' },
    { expires_in: 'soon' }
  ]) {
    const answer = parseAuthFragment(grant(bad));
    assert.deepEqual(resolveAuthReturn({ fragment: answer, pending, now: NOW, scope: SCOPE }),
      { outcome: 'error', error: 'invalid_response' }, JSON.stringify(bad));
  }
});

test('clientKey: a fingerprint that differs per Client ID and never contains it', () => {
  assert.match(clientKey(CLIENT), /^c[0-9a-f]{8}$/);
  assert.equal(clientKey(CLIENT), clientKey(` ${CLIENT} `));
  assert.notEqual(clientKey(CLIENT), clientKey('client-2.apps.googleusercontent.com'));
  assert.ok(!clientKey(CLIENT).includes('client'));
  assert.equal(clientKey(''), '');
  assert.equal(clientKey(null), '');
});

test('normalizeMarker: null for anything but a marker with a Client ID key; fields cleaned', () => {
  const key = clientKey(CLIENT);
  for (const bad of [null, undefined, 'x', 1, [], {}, { clientKey: '' }, { clientKey: 3 }, { clientId: CLIENT }]) {
    assert.equal(normalizeMarker(bad), null, JSON.stringify(bad));
  }
  assert.deepEqual(normalizeMarker({ clientKey: key }), marker());
  assert.deepEqual(normalizeMarker({ clientKey: key, blocked: 'yes', strikes: -2, lastTripAt: 'x', pending: { state: '' } }), marker());
  assert.deepEqual(normalizeMarker({ clientKey: key, strikes: 1.7, lastTripAt: 5, pending: { state: STATE, startedAt: 4 } }),
    marker({ strikes: 1, lastTripAt: 5, pending: { state: STATE, startedAt: 4 } }));
});

test('isArmed: a marker for this Client ID, not blocked, below the strike limit', () => {
  assert.equal(isArmed(null, CLIENT), false);
  assert.equal(isArmed(marker(), CLIENT), true);
  assert.equal(isArmed(marker(), 'other-client'), false, 'a changed Client ID disarms');
  assert.equal(isArmed(marker(), ''), false);
  assert.equal(isArmed(marker({ blocked: true }), CLIENT), false);
  assert.equal(isArmed(marker({ strikes: MAX_UNRETURNED_TRIPS - 1 }), CLIENT), true);
  assert.equal(isArmed(marker({ strikes: MAX_UNRETURNED_TRIPS }), CLIENT), false);
  assert.equal(MAX_UNRETURNED_TRIPS, 2);
});

test('reducers: started, returned, unreturned, blocked', () => {
  const s = started(marker({ strikes: 1 }), STATE, NOW);
  assert.deepEqual(s, marker({ strikes: 1, lastTripAt: NOW, pending: { state: STATE, startedAt: NOW } }));
  assert.deepEqual(returned(s), marker({ strikes: 0, lastTripAt: NOW }), 'any returned trip resets the count');
  assert.deepEqual(returned(s, { error: 'temporarily_unavailable' }), marker({ lastTripAt: NOW }), 'other errors: session only');
  for (const code of BLOCKING_ERRORS) {
    assert.deepEqual(returned(s, { error: code }), marker({ lastTripAt: NOW, blocked: true }), code);
  }
  assert.deepEqual([...BLOCKING_ERRORS].sort(),
    ['access_denied', 'consent_required', 'interaction_required', 'login_required']);
  assert.deepEqual(returned(s, { error: MISSING_SCOPE }), marker({ lastTripAt: NOW, blocked: true }),
    'a token without drive.file needs a tap too');
  assert.deepEqual(returned(s, { error: 'invalid_response' }), marker({ lastTripAt: NOW }), 'other invalid answers: session only');
  assert.deepEqual(unreturned(s), marker({ strikes: 2, lastTripAt: NOW, blocked: true }), 'off until a tap succeeds');
  assert.deepEqual(blocked(marker()), marker({ blocked: true }));
  assert.equal(blocked(null), null);
  assert.equal(unreturned(null), null);
  assert.equal(returned(null), null);
});

test('armed: a tap or redirect re-arms; two unreturned trips in a row stay off until the Client ID changes or "Trennen"', () => {
  assert.deepEqual(armed(null, CLIENT), marker(), 'first connect');
  assert.ok(!JSON.stringify(armed(null, CLIENT)).includes(CLIENT), 'the Client ID itself is never stored');
  assert.deepEqual(armed(marker({ blocked: true, lastTripAt: 7 }), CLIENT), marker({ lastTripAt: 7 }), 'a tap lifts a block');
  const once = unreturned(started(marker(), STATE, NOW));
  assert.equal(isArmed(armed(once, CLIENT), CLIENT), true, 'one unreturned trip: the tap re-arms');
  const twice = unreturned(started(armed(once, CLIENT), STATE, NOW));
  assert.equal(twice.strikes, 2);
  assert.equal(isArmed(armed(twice, CLIENT), CLIENT), false, 'two in a row: a tap does not re-arm');
  assert.equal(isArmed(armed(twice, 'new-client'), 'new-client'), true, 'a new Client ID arms again');
  assert.equal(isArmed(armed(null, CLIENT), CLIENT), true, '"Trennen" (null) plus connect arms again');
  const reset = returned(started(armed(once, CLIENT), STATE, NOW), { error: 'login_required' });
  assert.equal(reset.strikes, 0, 'a returned trip (also an error) resets the count');
  assert.equal(armed(marker({ pending: { state: STATE, startedAt: 1 } }), CLIENT).pending, null);
});

test('abandoned (Q69): only this opening is skipped; two in a row with unreturned trips switch it off', () => {
  const s = started(marker(), STATE, NOW);
  const once = abandoned(s);
  assert.deepEqual(once, marker({ strikes: 1, lastTripAt: NOW }), 'pending cleared, trip time kept, not blocked');
  assert.equal(isArmed(once, CLIENT), true, 'the next opening may try again');
  const twice = abandoned(started(once, STATE, NOW + 1));
  assert.equal(twice.strikes, 2);
  assert.equal(isArmed(twice, CLIENT), false, 'give-up then give-up: off');
  assert.equal(isArmed(armed(twice, CLIENT), CLIENT), false, 'a tap does not re-arm');
  assert.equal(isArmed(armed(null, CLIENT), CLIENT), true, '"Trennen" plus connect does');
  assert.equal(isArmed(armed(twice, 'new-client'), 'new-client'), true, 'so does another Client ID');
  const thenUnreturned = unreturned(started(once, STATE, NOW + 1));
  assert.equal(isArmed(armed(thenUnreturned, CLIENT), CLIENT), false, 'give-up then unreturned: off');
  const unreturnedThenGiveUp = abandoned(started(armed(unreturned(s), CLIENT), STATE, NOW + 1));
  assert.equal(isArmed(armed(unreturnedThenGiveUp, CLIENT), CLIENT), false, 'unreturned then give-up: off');
  const thenReturned = returned(started(once, STATE, NOW + 1), { error: 'temporarily_unavailable' });
  assert.equal(thenReturned.strikes, 0, 'give-up then a returned trip: the count starts again');
  assert.equal(abandoned(null), null);
});

test('newState: 32 lowercase hex characters from 16 bytes', () => {
  const bytes = Uint8Array.from({ length: 16 }, (_, i) => i * 17);
  assert.equal(newState(bytes), '00112233445566778899aabbccddeeff');
  assert.match(newState(new Uint8Array(16)), /^[0-9a-f]{32}$/);
  assert.throws(() => newState(new Uint8Array(8)));
});

const ready = (extra = {}) => ({
  marker: marker(), clientId: CLIENT, accountHint: 'user@example.com', now: NOW, connected: false, signingIn: false,
  gisLoaded: true, spent: false, online: true, visible: true, dialogOpen: false, typing: false, busy: false, ...extra
});

test('autoReconnectBlocker: null only when every condition holds', () => {
  assert.equal(autoReconnectBlocker(ready()), null);
  assert.equal(autoReconnectBlocker(ready({ online: undefined })), null, 'navigator.onLine unknown counts as online');
  const cases = [
    [{ marker: null }, 'not-armed'],
    [{ marker: marker({ blocked: true }) }, 'not-armed'],
    [{ marker: marker({ strikes: 2 }) }, 'not-armed'],
    [{ clientId: 'other' }, 'not-armed'],
    [{ accountHint: '' }, 'no-hint'],
    [{ accountHint: '  ' }, 'no-hint'],
    [{ connected: true }, 'connected'],
    [{ signingIn: true }, 'signing-in'],
    [{ gisLoaded: false }, 'no-gis'],
    [{ spent: true }, 'spent'],
    [{ marker: marker({ lastTripAt: NOW - TRIP_MIN_INTERVAL_MS + 1 }) }, 'too-soon'],
    [{ marker: marker({ lastTripAt: NOW + 60 * 1000 }) }, 'too-soon'],
    [{ online: false }, 'offline'],
    [{ visible: false }, 'hidden'],
    [{ dialogOpen: true }, 'dialog'],
    [{ typing: true }, 'typing'],
    [{ busy: true }, 'busy']
  ];
  for (const [extra, reason] of cases) {
    assert.equal(autoReconnectBlocker(ready(extra)), reason, JSON.stringify(extra));
  }
  assert.equal(autoReconnectBlocker(ready({ marker: marker({ lastTripAt: NOW - TRIP_MIN_INTERVAL_MS }) })), null,
    'five minutes after the last trip');
  assert.equal(TRIP_MIN_INTERVAL_MS, 5 * 60 * 1000);
});
