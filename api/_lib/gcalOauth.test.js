import { describe, it, expect, vi, beforeEach } from 'vitest';
import crypto from 'crypto';

let profiles; // public.users rows by id
let authUsers; // ids that exist in auth
let upserts;
let upsertError;
let tokens;
let lookupError; // simulates the auth service being down
const getToken = vi.fn(async () => ({ tokens }));

vi.mock('googleapis', () => ({
  google: {
    auth: {
      OAuth2: class {
        generateAuthUrl({ state }) {
          return `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(state)}`;
        }
        getToken(code) { return getToken(code); }
      },
    },
  },
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    auth: {
      // test tokens are "tok-<user id>"
      getUser: async (token) => {
        const id = token.replace(/^tok-/, '');
        return token.startsWith('tok-') && authUsers.has(id)
          ? { data: { user: { id } }, error: null }
          : { data: { user: null }, error: { message: 'bad jwt' } };
      },
      admin: {
        getUserById: async (id) => {
          if (lookupError) return { data: { user: null }, error: lookupError };
          return authUsers.has(id)
            ? { data: { user: { id } }, error: null }
            : { data: { user: null }, error: { message: 'not found', status: 404 } };
        },
      },
    },
    from: (table) => ({
      select: () => ({
        eq: (_c, id) => ({
          single: async () => ({ data: profiles[id] ?? null, error: profiles[id] ? null : { message: 'none', code: 'PGRST116' } }),
        }),
      }),
      upsert: async (row, opts) => {
        upserts.push({ table, row, opts });
        return { error: upsertError };
      },
    }),
  }),
}));

const { default: login } = await import('../auth/google/login.js');
const { default: callback } = await import('../auth/google/callback.js');
const { signState, verifyState, appBaseUrl, STATE_TTL_SECONDS } = await import('./gcalOauth.js');

const BIZ_A = 'biz-a';
const BIZ_B = 'biz-b';

function mockRes() {
  const out = { headers: {} };
  const res = {
    setHeader: (k, v) => { out.headers[k.toLowerCase()] = v; return res; },
    status: (c) => { out.code = c; return res; },
    json: (b) => { out.body = b; return res; },
    redirect: (url) => { out.code = 302; out.location = url; return res; },
  };
  return { res, out };
}

async function callLogin({ method = 'POST', user, token, body = { business_id: BIZ_A }, query = {}, host } = {}) {
  const { res, out } = mockRes();
  const bearer = token ?? (user && `tok-${user}`);
  await login({ method, query, body, headers: { ...(host ? { host } : {}), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) } }, res);
  return out;
}

async function callCallback({ state, nonce, code = 'the-code', ...query }) {
  const { res, out } = mockRes();
  const cookie = nonce === undefined ? undefined : `other=1; gcal_oauth_nonce=${nonce}`;
  await callback({ method: 'GET', query: { state, code, ...query }, headers: { cookie } }, res);
  return out;
}

/** Runs a real login and returns what the browser would carry to the callback. */
async function begin(user = 'owner-a', business_id = BIZ_A) {
  const out = await callLogin({ user, body: { business_id } });
  return {
    state: new URL(out.body.url).searchParams.get('state'),
    nonce: out.headers['set-cookie'].match(/^gcal_oauth_nonce=([^;]+)/)[1],
  };
}

const decode = (state) => JSON.parse(Buffer.from(state.split('.')[0], 'base64url').toString());
const encode = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

function expectRejected(out, message) {
  expect(out.location).toMatch(/^\/settings\?error=./);
  if (message) expect(decodeURIComponent(out.location)).toMatch(message);
  expect(out.headers['set-cookie']).toMatch(/^gcal_oauth_nonce=;.*Max-Age=0/);
  expect(getToken).not.toHaveBeenCalled();
  expect(upserts).toEqual([]);
}

beforeEach(() => {
  vi.stubEnv('VITE_SUPABASE_URL', 'http://db.test');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-key');
  vi.stubEnv('GOOGLE_CLIENT_ID', 'client-id');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'client-secret');
  vi.stubEnv('APP_BASE_URL', 'https://app.test');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  getToken.mockClear();
  upserts = [];
  upsertError = null;
  lookupError = null;
  tokens = { refresh_token: 'refresh-1' };
  profiles = {
    'owner-a': { business_id: BIZ_A, role: 'owner' },
    'worker-a': { business_id: BIZ_A, role: 'worker' },
    'super-admin': { business_id: null, role: 'admin' },
  };
  authUsers = new Set([...Object.keys(profiles), 'no-profile']);
});

it('the app address never ends in a slash', () => {
  vi.stubEnv('APP_BASE_URL', 'https://app.test/');
  expect(appBaseUrl()).toBe('https://app.test');
});

describe('google login', () => {
  it.each([
    ['no bearer', {}, 401],
    ['invalid token', { token: 'garbage' }, 401],
    ['no profile', { user: 'no-profile' }, 403],
    ['another business', { user: 'owner-a', body: { business_id: BIZ_B } }, 403],
    ['worker of the same business', { user: 'worker-a' }, 403],
    ['missing business_id', { user: 'owner-a', body: {} }, 400],
    ['no body', { user: 'owner-a', body: null }, 400],
    ['non-string business_id', { user: 'super-admin', body: { business_id: [BIZ_A] } }, 400],
    ['business_id only in the query', { user: 'owner-a', body: {}, query: { business_id: BIZ_A } }, 400],
    ['unsupported method', { method: 'PUT', user: 'owner-a' }, 405],
  ])('%s is refused', async (_name, opts, code) => {
    const out = await callLogin(opts);
    expect(out.code).toBe(code);
    expect(out.body.error).toBeTruthy();
    expect(out.body.url).toBeUndefined();
    expect(out.headers['set-cookie']).toBeUndefined();
  });

  it('gives an owner the Google URL and a matching HttpOnly cookie', async () => {
    const out = await callLogin({ user: 'owner-a' });
    expect(out.code).toBe(200);
    expect(out.headers['cache-control']).toBe('no-store');
    expect(out.headers['set-cookie']).toMatch(/HttpOnly; SameSite=Lax; Max-Age=600; Path=\/; Secure$/);
    const { state, nonce } = await begin();
    expect(verifyState(state)).toMatchObject({ nonce, business_id: BIZ_A, user_id: 'owner-a' });
  });

  it('lets a super admin connect any business', async () => {
    const { state } = await begin('super-admin', BIZ_B);
    expect(verifyState(state)).toMatchObject({ business_id: BIZ_B, user_id: 'super-admin' });
  });

  it('a plain GET goes back to Settings without starting the flow', async () => {
    const out = await callLogin({ method: 'GET', user: 'owner-a', query: { business_id: BIZ_A } });
    expect(decodeURIComponent(out.location)).toMatch(/^\/settings\?error=.*reopen the app/);
    expect(out.headers['set-cookie']).toBeUndefined();
  });

  it('refuses an address Google would not return to, and accepts the app address', async () => {
    const out = await callLogin({ user: 'owner-a', host: 'preview.test' });
    expect(out.code).toBe(400);
    expect(out.body.error).toMatch(/app.test/);
    expect(out.headers['set-cookie']).toBeUndefined();
    expect((await callLogin({ user: 'owner-a', host: 'app.test' })).code).toBe(200);
  });

  it('refuses to start when the signing secret is missing', async () => {
    vi.stubEnv('GOOGLE_CLIENT_SECRET', '');
    const out = await callLogin({ user: 'owner-a' });
    expect(out.code).toBe(500);
    expect(out.headers['set-cookie']).toBeUndefined();
  });
});

describe('google callback', () => {
  it('saves the integration for the signed business', async () => {
    const out = await callCallback(await begin());
    expect(getToken).toHaveBeenCalledWith('the-code');
    expect(upserts).toEqual([{
      table: 'integrations',
      row: {
        business_id: BIZ_A,
        service_name: 'google_calendar',
        refresh_token: 'refresh-1',
        calendar_id: 'primary',
        sync_status: 'ok',
      },
      opts: { onConflict: 'business_id, service_name' },
    }]);
    expect(out.location).toBe('/settings?sync=success');
    expect(out.headers['set-cookie']).toMatch(/^gcal_oauth_nonce=;.*Max-Age=0/);
  });

  it('works for a super admin', async () => {
    await callCallback(await begin('super-admin', BIZ_B));
    expect(upserts[0].row.business_id).toBe(BIZ_B);
  });

  it('refuses a valid nonce and signature paired with a different business_id', async () => {
    const { state, nonce } = await begin();
    const altered = encode({ ...decode(state), business_id: BIZ_B });
    expectRejected(await callCallback({ state: `${altered}.${state.split('.')[1]}`, nonce }));
  });

  it('refuses unsigned, re-signed and malformed states', async () => {
    const { state, nonce } = await begin();
    const [payload, sig] = state.split('.');
    const exp = Math.floor(Date.now() / 1000) + 300;
    const own = encode({ nonce, business_id: BIZ_B, user_id: 'owner-a', exp });
    const plainHmac = (key) => crypto.createHmac('sha256', key).update(own).digest('base64url');
    const bad = [
      encode({ nonce, business_id: BIZ_A }), // the old unsigned format
      `${payload}.`,
      `${payload}.${sig.slice(0, -2)}`,
      `${payload}.${sig}.${sig}`,
      `${payload}.${'é'.repeat(sig.length)}`,
      `${own}.${plainHmac('')}`,
      `${own}.${plainHmac('client-secret')}`, // key without the purpose label
      '.', '', undefined, [state, state],
    ];
    for (const s of bad) expectRejected(await callCallback({ state: s, nonce }));
  });

  // Only the signature stops these: the named user passes the permission re-check.
  it('refuses a state rewritten to name a user who would be allowed', async () => {
    const { state, nonce } = await begin();
    const sig = state.split('.')[1];
    const exp = Math.floor(Date.now() / 1000) + 300;
    for (const claim of [
      { nonce, business_id: BIZ_B, user_id: 'super-admin', exp },
      { nonce, business_id: BIZ_A, user_id: 'owner-a', exp },
    ]) {
      const payload = encode(claim);
      const unlabelled = crypto.createHmac('sha256', 'client-secret').update(payload).digest('base64url');
      expectRejected(await callCallback({ state: `${payload}.${sig}`, nonce }), /expired/);
      expectRejected(await callCallback({ state: `${payload}.${unlabelled}`, nonce }), /expired/);
    }
  });

  it('asks to try again, rather than naming the role, when the lookup fails', async () => {
    const carried = await begin();
    lookupError = { message: 'unavailable', status: 503 };
    expectRejected(await callCallback(carried), /try again/);
  });

  it('refuses a state signed under another secret, or when the secret is missing', async () => {
    const { state, nonce } = await begin();
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'other-secret');
    expectRejected(await callCallback({ state, nonce }));
    vi.stubEnv('GOOGLE_CLIENT_SECRET', '');
    expectRejected(await callCallback({ state, nonce }));
    expect(() => signState({ nonce, business_id: BIZ_A, user_id: 'owner-a' })).toThrow();
  });

  it('refuses an expired state', async () => {
    const then = Date.now() - STATE_TTL_SECONDS * 1000 - 1000;
    const state = signState({ nonce: 'n1', business_id: BIZ_A, user_id: 'owner-a' }, then);
    expect(verifyState(state, then + 1000)).toBeTruthy();
    expectRejected(await callCallback({ state, nonce: 'n1' }), /expired/);
  });

  it('refuses a missing, empty or different cookie', async () => {
    const { state } = await begin();
    const other = await begin();
    for (const nonce of [undefined, '', 'nope', other.nonce]) {
      expectRejected(await callCallback({ state, nonce }));
    }
  });

  it.each([
    ['moved to another business', () => { profiles['owner-a'].business_id = BIZ_B; }],
    ['changed to worker', () => { profiles['owner-a'].role = 'worker'; }],
    ['lost their profile', () => { delete profiles['owner-a']; }],
    ['deleted from auth', () => { authUsers.delete('owner-a'); }],
  ])('refuses a user who has since been %s', async (_name, change) => {
    const carried = await begin();
    change();
    expectRejected(await callCallback(carried), /Only the business owner/);
  });

  it('handles a cancelled Google screen and a missing code', async () => {
    const carried = await begin();
    expectRejected(await callCallback({ ...carried, code: undefined, error: 'access_denied' }), /not granted/);
    expectRejected(await callCallback({ ...carried, error: 'server_error' }), /could not complete/);
    expectRejected(await callCallback({ ...carried, code: '' }), /did not finish/);
  });

  it('saves nothing without a refresh token', async () => {
    tokens = {};
    const out = await callCallback(await begin());
    expect(out.location).toMatch(/^\/settings\?error=/);
    expect(upserts).toEqual([]);
  });

  it('does not pass internal error text to the browser', async () => {
    upsertError = new Error('internal detail');
    const out = await callCallback(await begin());
    expect(out.location).toMatch(/^\/settings\?error=/);
    expect(out.location).not.toMatch(/internal/);
    expect(out.headers['set-cookie']).toMatch(/Max-Age=0/);
  });
});
