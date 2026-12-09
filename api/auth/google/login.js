import { google } from 'googleapis';
import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';
import { requireUser } from '../../_lib/authGuard.js';
import { canConnectCalendar, nonceCookie, settingsErrorUrl, signState } from '../../_lib/gcalOauth.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  // Older cached app versions still navigate here; send them back to Settings.
  if (req.method === 'GET') {
    return res.redirect(settingsErrorUrl('Please close and reopen the app, then try again.'));
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !supabaseServiceKey || !process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    console.error('GCal Login Error: server configuration missing');
    return res.status(500).json({ error: 'Google Calendar connect is not configured.' });
  }

  try {
    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, { auth: { persistSession: false } });
    const auth = await requireUser(req, supabaseAdmin);
    if (auth.error) return res.status(auth.error.status).json({ error: auth.error.message });

    let business_id;
    try {
      business_id = req.body?.business_id; // Vercel's body getter throws on invalid JSON
    } catch {
      business_id = null;
    }
    if (typeof business_id !== 'string' || !business_id) {
      return res.status(400).json({ error: 'Missing business_id' });
    }
    if (!canConnectCalendar(auth, business_id)) {
      return res.status(403).json({ error: 'Only the business owner can connect Google Calendar.' });
    }

    const base = process.env.APP_BASE_URL || 'http://localhost:3000';
    // Google always returns to APP_BASE_URL, and the cookie belongs to the host serving this
    // request: from any other address the flow could never finish.
    const appHost = new URL(base).host;
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
    if (host && host !== appHost) {
      return res.status(400).json({ error: `Open the app at ${appHost} to connect Google Calendar.` });
    }
    const nonce = crypto.randomBytes(16).toString('hex');

    const oauth2Client = new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      `${base}/api/auth/google/callback`
    );

    const url = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      scope: [
        'https://www.googleapis.com/auth/calendar.events',
        'https://www.googleapis.com/auth/calendar.readonly',
      ],
      prompt: 'consent',
      state: signState({ nonce, business_id, user_id: auth.user.id }),
    });

    res.setHeader('Set-Cookie', nonceCookie(nonce, base));
    return res.status(200).json({ url });
  } catch (err) {
    console.error('GCal Login Error:', err?.message);
    return res.status(500).json({ error: 'Could not start Google Calendar connect. Please try again.' });
  }
}
