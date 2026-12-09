// Shared pieces of the Google Calendar connect flow
// (api/auth/google/login.js + callback.js).

import crypto from 'crypto';
import { canAccessBusiness } from './authGuard.js';

export const NONCE_COOKIE = 'gcal_oauth_nonce';
export const STATE_TTL_SECONDS = 600;

// Separates this key from any other use of the same secret.
const KEY_LABEL = 'supermom:gcal-oauth-state:v1';

function signature(payload) {
  const secret = process.env.GOOGLE_CLIENT_SECRET;
  if (!secret) return null;
  const key = crypto.createHmac('sha256', secret).update(KEY_LABEL).digest();
  return crypto.createHmac('sha256', key).update(payload).digest();
}

/** The app's public address, where Google returns to. No trailing slash. */
export function appBaseUrl() {
  return (process.env.APP_BASE_URL || 'http://localhost:3000').replace(/[/]+$/, '');
}

function nonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

/** Length-safe constant-time compare of two strings. */
export function safeEqual(a, b) {
  if (!nonEmptyString(a) || !nonEmptyString(b)) return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** Returns `<payload>.<hmac>` (base64url). Throws when the server secret is missing. */
export function signState({ nonce, business_id, user_id }, nowMs = Date.now()) {
  const exp = Math.floor(nowMs / 1000) + STATE_TTL_SECONDS;
  const payload = Buffer.from(JSON.stringify({ nonce, business_id, user_id, exp })).toString('base64url');
  const sig = signature(payload);
  if (!sig) throw new Error('GOOGLE_CLIENT_SECRET is not configured');
  return `${payload}.${sig.toString('base64url')}`;
}

/** Returns the signed payload, or null when it is malformed, altered or expired. */
export function verifyState(state, nowMs = Date.now()) {
  if (!nonEmptyString(state)) return null;
  const parts = state.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;

  const expected = signature(payload);
  if (!expected || !safeEqual(sig, expected.toString('base64url'))) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (![data.nonce, data.business_id, data.user_id].every(nonEmptyString)) return null;
    if (!Number.isFinite(data.exp) || data.exp * 1000 <= nowMs) return null;
    return data;
  } catch {
    return null;
  }
}

/** Only the owner of that business, or a super admin, may connect its calendar. */
export function canConnectCalendar(auth, businessId) {
  if (!auth.isAdmin && auth.role !== 'owner') return false;
  return canAccessBusiness(auth, businessId);
}

/** Cookie attributes; pass an empty value to clear it. */
export function nonceCookie(value, base) {
  const secure = base.startsWith('https') ? '; Secure' : '';
  return `${NONCE_COOKIE}=${value}; HttpOnly; SameSite=Lax; Max-Age=${value ? STATE_TTL_SECONDS : 0}; Path=/${secure}`;
}

/** Settings shows the `error` text to the user as-is, so pass a readable sentence. */
export function settingsErrorUrl(message) {
  return `/settings?error=${encodeURIComponent(message)}`;
}
