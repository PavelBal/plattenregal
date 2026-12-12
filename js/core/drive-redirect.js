// Automatic Drive reconnect by a full-page OAuth redirect (issue #30). Pure and DOM-free: main.js
// reads the page, the clock and the settings and asks these functions what to do.
//
// The trip: location.replace() to Google's OAuth endpoint (implicit grant, prompt=none, the known
// account as login_hint, a fresh single-use state), which sends the browser back to the app
// directory with the token or an error in the URL fragment. It is not requestAccessToken(): no
// popup, no tap. Its guard state lives only in this device's settings (driveAutoReconnect):
//   null | { clientKey, blocked, strikes, lastTripAt, pending: null | { state, startedAt } }
// Only a successful connect (tap or redirect) arms it, for the Client ID it used. clientKey is a
// fingerprint of that Client ID, not the ID itself: the preset Client ID never reaches storage.

export const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
// The reachability probe before leaving (navigator.onLine is true on flaky networks).
export const PROBE_URL = 'https://accounts.google.com/gsi/client';
export const PROBE_TIMEOUT_MS = 4000;
// At most one trip per app session (main.js) and at least this long between two trips.
export const TRIP_MIN_INTERVAL_MS = 5 * 60 * 1000;
// A pending trip's state is accepted this long after it started.
export const PENDING_MAX_AGE_MS = 10 * 60 * 1000;
// A small backwards clock step must not turn a returned trip into a foreign answer.
const CLOCK_SKEW_MS = 60 * 1000;
// Unreturned trips in a row after which a tap no longer re-arms (Q65).
export const MAX_UNRETURNED_TRIPS = 2;
// Answers that need the user (Q66): off until a tap succeeds. Other errors only end this session's try.
export const BLOCKING_ERRORS = Object.freeze(['login_required', 'interaction_required', 'consent_required', 'access_denied']);
// A validated error code or this one: nothing else from the URL is ever reported or logged.
const INVALID_RESPONSE = 'invalid_response';

// A short fingerprint of a Client ID (FNV-1a, 32 bit), only to notice that the Client ID changed.
export function clientKey(clientId) {
  const id = typeof clientId === 'string' ? clientId.trim() : '';
  if (!id) return '';
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `c${hash.toString(16).padStart(8, '0')}`;
}

export function isBlockingError(code) {
  return BLOCKING_ERRORS.includes(code);
}

// The redirect URI: the app directory (https://<name>.github.io/plattenregal/), without file name,
// query or fragment. It must be registered exactly so in the OAuth client.
export function redirectUriFor(href) {
  const url = new URL('./', href);
  url.search = '';
  url.hash = '';
  return url.href;
}

export function buildAuthUrl({ clientId, redirectUri, scope, state, loginHint = '' }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'token',
    scope,
    state,
    prompt: 'none'
  });
  const hint = (loginHint || '').trim();
  if (hint) params.set('login_hint', hint);
  return `${AUTH_ENDPOINT}?${params.toString()}`;
}

// The OAuth answer in a URL fragment ('#access_token=…&state=…' or '#error=…&state=…'), or null
// when the fragment is none. Only the fragment is read: a token in the query is never adopted.
export function parseAuthFragment(hash) {
  if (typeof hash !== 'string' || !hash.startsWith('#')) return null;
  const params = new URLSearchParams(hash.slice(1));
  if (!params.has('access_token') && !params.has('error') && !params.has('state')) return null;
  const rawError = params.get('error');
  let error = '';
  if (rawError !== null) error = /^[a-z_]{1,40}$/.test(rawError) ? rawError : INVALID_RESPONSE;
  const expiresIn = Number(params.get('expires_in'));
  return {
    state: params.get('state') || '',
    accessToken: params.get('access_token') || '',
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 0,
    tokenType: params.get('token_type') || '',
    scope: params.get('scope') || '',
    error
  };
}

// What a page start found: 'none' (no trip, no answer), 'success' (the answer to this device's
// pending trip, with a usable token), 'error' (the answer to it, without one), 'foreign' (an answer
// to no pending trip, another state or an expired one: ignored) or 'unreturned' (a pending trip and
// no answer). pending: the marker's pending trip; scope: the scope the token must carry.
export function resolveAuthReturn({ fragment, pending, now, scope }) {
  if (!fragment) return { outcome: pending ? 'unreturned' : 'none' };
  const age = pending ? now - pending.startedAt : NaN;
  const matches = Boolean(pending?.state) && fragment.state === pending.state &&
    age >= -CLOCK_SKEW_MS && age <= PENDING_MAX_AGE_MS;
  if (!matches) return { outcome: 'foreign' };
  if (fragment.error) return { outcome: 'error', error: fragment.error };
  const scopes = fragment.scope.split(/\s+/);
  const usable = fragment.accessToken && fragment.tokenType.toLowerCase() === 'bearer' &&
    scopes.includes(scope) && fragment.expiresIn > 0;
  if (!usable) return { outcome: 'error', error: INVALID_RESPONSE };
  return { outcome: 'success', accessToken: fragment.accessToken, expiresIn: fragment.expiresIn };
}

// The stored marker with clean fields, or null.
export function normalizeMarker(value) {
  if (!value || typeof value !== 'object' || typeof value.clientKey !== 'string' || !value.clientKey) return null;
  const strikes = Number.isFinite(value.strikes) && value.strikes > 0 ? Math.floor(value.strikes) : 0;
  const lastTripAt = Number.isFinite(value.lastTripAt) && value.lastTripAt > 0 ? value.lastTripAt : 0;
  const p = value.pending;
  const pending = p && typeof p.state === 'string' && p.state && Number.isFinite(p.startedAt)
    ? { state: p.state, startedAt: p.startedAt }
    : null;
  return { clientKey: value.clientKey, blocked: value.blocked === true, strikes, lastTripAt, pending };
}

export function isArmed(marker, clientId) {
  const m = normalizeMarker(marker);
  const key = clientKey(clientId);
  return Boolean(m && key && m.clientKey === key && !m.blocked && m.strikes < MAX_UNRETURNED_TRIPS);
}

// A successful connect (tap or redirect) with clientId. The same Client ID keeps its count, so
// after MAX_UNRETURNED_TRIPS unreturned trips in a row a tap does not re-arm (Q65); a new Client
// ID, or "Trennen" (marker null) plus connect, starts fresh.
export function armed(marker, clientId) {
  const m = normalizeMarker(marker);
  const key = clientKey(clientId);
  if (m && m.clientKey === key) return { ...m, blocked: false, pending: null };
  return { clientKey: key, blocked: false, strikes: 0, lastTripAt: 0, pending: null };
}

// Right before leaving.
export function started(marker, state, now) {
  const m = normalizeMarker(marker);
  return m && { ...m, lastTripAt: now, pending: { state, startedAt: now } };
}

// The trip came back (with a token, an error or an invalid answer): the count starts again; an
// error that needs the user keeps it off until a tap succeeds.
export function returned(marker, { error = '' } = {}) {
  const m = normalizeMarker(marker);
  return m && { ...m, pending: null, strikes: 0, blocked: m.blocked || isBlockingError(error) };
}

// The trip never came back: off until a tap succeeds, and one more in the count.
export function unreturned(marker) {
  const m = normalizeMarker(marker);
  return m && { ...m, pending: null, strikes: m.strikes + 1, blocked: true };
}

// Off until a tap succeeds (the trip returned a token for another account).
export function blocked(marker) {
  const m = normalizeMarker(marker);
  return m && { ...m, blocked: true };
}

// The single-use state: 16 random bytes as 32 hex characters.
export function newState(bytes) {
  if (!bytes || bytes.length < 16) throw new RangeError('newState needs 16 random bytes');
  return Array.from(bytes.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Why no trip may start now, or null. input: marker, clientId (the effective one), accountHint,
// now, connected (valid token), signingIn (a popup sign-in runs), spent (this session's trip is
// used), online (navigator.onLine), visible, dialogOpen, typing (a text field has the focus) and
// busy (a sync, a Drive request or a cover write runs).
export function autoReconnectBlocker(input) {
  const m = normalizeMarker(input.marker);
  if (!isArmed(m, input.clientId)) return 'not-armed';
  if (!(input.accountHint || '').trim()) return 'no-hint';
  if (input.connected) return 'connected';
  if (input.signingIn) return 'signing-in';
  if (input.spent) return 'spent';
  if (Math.abs(input.now - m.lastTripAt) < TRIP_MIN_INTERVAL_MS) return 'too-soon';
  if (input.online === false) return 'offline';
  if (!input.visible) return 'hidden';
  if (input.dialogOpen) return 'dialog';
  if (input.typing) return 'typing';
  if (input.busy) return 'busy';
  return null;
}
