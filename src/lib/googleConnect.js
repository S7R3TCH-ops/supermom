import { authHeaders } from './supabase';

const GOOGLE_ORIGIN = 'https://accounts.google.com/';

/** Asks the server to start a Google Calendar connect; returns the Google sign-in URL to open. */
export async function requestGoogleConnectUrl(businessId) {
  if (!businessId) throw new Error('No business selected.');

  let res;
  try {
    res = await fetch('/api/auth/google/login', {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({ business_id: businessId }),
    });
  } catch {
    throw new Error('Could not reach the server. Check your connection and try again.');
  }

  const body = await res.json().catch(() => null);
  if (res.status === 401) throw new Error('Your sign-in has expired. Please sign out and back in, then try again.');
  if (!res.ok) throw new Error(body?.error || 'Could not start Google Calendar connect. Please try again.');
  if (typeof body?.url !== 'string' || !body.url.startsWith(GOOGLE_ORIGIN)) {
    throw new Error('Could not start Google Calendar connect. Please try again.');
  }
  return body.url;
}
