import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./supabase', () => ({ authHeaders: async () => ({ Authorization: 'Bearer test-token' }) }));
const { requestGoogleConnectUrl } = await import('./googleConnect.js');

const respond = (status, body) =>
  fetch.mockResolvedValue({ status, ok: status < 400, json: async () => body });

beforeEach(() => vi.stubGlobal('fetch', vi.fn()));
afterEach(() => vi.unstubAllGlobals());

describe('requestGoogleConnectUrl', () => {
  it('posts the business id with the bearer token and returns the Google URL', async () => {
    respond(200, { url: 'https://accounts.google.com/o/oauth2/v2/auth?x=1' });
    expect(await requestGoogleConnectUrl('biz-1')).toBe('https://accounts.google.com/o/oauth2/v2/auth?x=1');
    const [path, init] = fetch.mock.calls[0];
    expect(path).toBe('/api/auth/google/login');
    expect(init).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer test-token' } });
    expect(JSON.parse(init.body)).toEqual({ business_id: 'biz-1' });
  });

  it.each([
    'http://accounts.google.com/x',
    'https://accounts.google.com.example.com/x',
    'https://accounts.google.com@example.com/x',
    'javascript:alert(1)',
    undefined,
  ])('refuses a non-Google URL: %s', async (url) => {
    respond(200, { url });
    await expect(requestGoogleConnectUrl('biz-1')).rejects.toThrow(/Could not start/);
  });

  it('gives readable errors', async () => {
    respond(401, { error: 'Invalid or expired token' });
    await expect(requestGoogleConnectUrl('biz-1')).rejects.toThrow(/sign-in has expired/);
    respond(403, { error: 'Only the business owner can connect Google Calendar.' });
    await expect(requestGoogleConnectUrl('biz-1')).rejects.toThrow(/Only the business owner/);
    respond(500, null);
    await expect(requestGoogleConnectUrl('biz-1')).rejects.toThrow(/Could not start/);
    fetch.mockRejectedValue(new TypeError('Load failed'));
    await expect(requestGoogleConnectUrl('biz-1')).rejects.toThrow(/Could not reach/);
  });

  it('does not call the server without a business id', async () => {
    await expect(requestGoogleConnectUrl(null)).rejects.toThrow(/No business/);
    expect(fetch).not.toHaveBeenCalled();
  });
});
