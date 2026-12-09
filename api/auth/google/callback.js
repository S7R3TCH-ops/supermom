import { google } from 'googleapis';
import { createClient } from '@supabase/supabase-js';
import {
  NONCE_COOKIE, canConnectCalendar, nonceCookie, safeEqual, settingsErrorUrl, verifyState,
} from '../../_lib/gcalOauth.js';

const supabase = createClient(
  process.env.VITE_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

function parseCookies(header) {
  if (!header) return {};
  return Object.fromEntries(
    header.split(';').map(c => {
      const [k, ...v] = c.trim().split('=');
      return [k, v.join('=')];
    })
  );
}

/** Re-checked here because access can change between starting and finishing the flow. */
async function stillAllowed(userId, businessId) {
  const { data, error } = await supabase.auth.admin.getUserById(userId);
  // A failed lookup is not a "no": throw so the caller asks them to try again.
  if (error && error.status !== 404) throw error;
  if (!data?.user) return false;
  const { data: profile, error: profileError } = await supabase
    .from('users')
    .select('business_id, role')
    .eq('id', userId)
    .single();
  if (profileError && profileError.code !== 'PGRST116') throw profileError; // PGRST116 = no row
  if (!profile) return false;
  return canConnectCalendar(
    { businessId: profile.business_id, role: profile.role, isAdmin: profile.role === 'admin' },
    businessId
  );
}

export default async function handler(req, res) {
  const { code, state, error: googleError } = req.query;
  const base = process.env.APP_BASE_URL || 'http://localhost:3000';
  const fail = (message) => res.redirect(settingsErrorUrl(message));

  // The nonce is single use: clear it on every exit.
  res.setHeader('Set-Cookie', nonceCookie('', base));
  res.setHeader('Cache-Control', 'no-store');

  if (googleError) {
    return fail(googleError === 'access_denied'
      ? 'Access was not granted. Tap Connect to try again.'
      : 'Google could not complete the request. Please try again.');
  }

  const signed = verifyState(state);
  const storedNonce = parseCookies(req.headers.cookie)[NONCE_COOKIE];
  if (!signed || !safeEqual(signed.nonce, storedNonce)) {
    return fail('The request expired. Please try again.');
  }
  if (typeof code !== 'string' || !code) {
    return fail('Google did not finish the request. Please try again.');
  }
  const { business_id, user_id } = signed;

  const oauth2Client = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    `${base}/api/auth/google/callback`
  );

  try {
    if (!(await stillAllowed(user_id, business_id))) {
      return fail('Only the business owner can connect Google Calendar.');
    }

    const { tokens } = await oauth2Client.getToken(code);
    const { refresh_token } = tokens;

    if (!refresh_token) {
      return fail('Google did not grant ongoing access. Please try again.');
    }

    const { error } = await supabase.from('integrations').upsert({
      business_id,
      service_name: 'google_calendar',
      refresh_token,
      calendar_id: 'primary',
      sync_status: 'ok',
    }, { onConflict: 'business_id, service_name' });

    if (error) throw error;

    res.redirect('/settings?sync=success');
  } catch (err) {
    console.error('GCal Callback Error:', err?.message);
    fail('Something went wrong saving the connection. Please try again.');
  }
}
