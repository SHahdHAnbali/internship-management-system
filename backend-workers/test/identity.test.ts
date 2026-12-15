import { describe, expect, it, vi } from 'vitest';
import { googlePictureUrl } from '../src/auth/google';
import { newTicket, protectTicket, unprotectTicket } from '../src/auth/session';
import {
  body,
  COMPANY_DOMAIN,
  createTestApi,
  setRole,
  signInStaff,
  signInTrainee,
  type TestApi,
  type TestClient,
  uniqueEmail,
  withDb,
} from './helpers';
import { newField, submitApplication } from './seed';

/**
 * The identity in the header (owner decision 2026-12-15): the registered IMS name, whatever the sign-in method, and the
 * signed-in user's own Google picture, kept in the encrypted session ticket and served by the API (never by id, never
 * from another host). Synthetic data only; Google is never contacted.
 */
const SECRET = 'test-session-secret-0123456789abcdef0123456789';
const PICTURE = 'https://lh3.googleusercontent.com/a/synthetic-one=s96-c';
const OTHER_PICTURE = 'https://lh3.googleusercontent.com/a/synthetic-two=s96-c';
const DAY = 24 * 60;

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 7]);
const image = (bytes: Uint8Array, type = 'image/jpeg', headers: Record<string, string> = {}) =>
  new Response(bytes, { headers: { 'content-type': type, ...headers } });

type Me = { id: string; role: string | null; name: string | null; email: string; picture?: string };
const me = async (client: TestClient) => body<Me>(await client.get('/api/auth/me'));
const picture = async (client: TestClient, version?: string) =>
  client.get(`/api/auth/me/picture?v=${version ?? (await me(client)).picture}`);

async function google(
  api: TestApi,
  {
    email = uniqueEmail(COMPANY_DOMAIN),
    hd = COMPANY_DOMAIN as string | null,
    pic = PICTURE as unknown,
    name = 'Test User',
  } = {},
) {
  const client = api.client();
  const response = await client.post('/api/auth/staff/google', {
    idToken: await api.google.issue(email, hd, { name, claims: pic === null ? {} : { picture: pic } }),
  });
  expect(response.status).toBe(200);
  return { client, email, user: await body<Me>(response), response };
}
/** An API whose only way out is `fetchPicture`. */
const apiWith = (fetchPicture: (url: string, init: RequestInit) => Promise<Response>) => {
  const spy = vi.fn(fetchPicture);
  return { api: createTestApi({ fetchPicture: spy }), spy };
};

describe('the registered name of a trainee', () => {
  const api = createTestApi();
  const storedName = (id: string) =>
    withDb((db) => db.query<{ full_name: string | null }>('SELECT full_name FROM trainees WHERE id = $1', [id])).then(
      (r) => r.rows[0]!.full_name,
    );

  it('none before the first application; then at once in the same session, with both sign-in methods', async () => {
    const admin = await signInStaff(api, 'Admin');
    const email = uniqueEmail('gmail.com');
    const t = await signInTrainee(api, email);
    expect(await me(t.client)).toEqual({ id: t.user.id, role: 'Trainee', email, name: null });

    await submitApplication(t.client, (await newField(admin.client)).id, 'لينا صالح');
    expect((await me(t.client)).name).toBe('لينا صالح'); // no new sign-in

    const byCode = await signInTrainee(api, email);
    expect(byCode.user).toMatchObject({ id: t.user.id, name: 'لينا صالح' });
    const byGoogle = await google(api, { email, hd: null, name: 'A Different Google Name' });
    expect(byGoogle.user).toMatchObject({ id: t.user.id, role: 'Trainee', name: 'لينا صالح' });
    expect((await me(byGoogle.client)).name).toBe('لينا صالح');
    expect(await storedName(t.user.id)).toBe('لينا صالح'); // Google's name is never written
  });

  it('an unnamed trainee who signs in with Google stays unnamed: Google’s name is neither shown nor stored', async () => {
    const email = uniqueEmail('gmail.com');
    const t = await signInTrainee(api, email);
    const g = await google(api, { email, hd: null, name: 'Google Name' });
    expect(g.user).toMatchObject({ id: t.user.id, name: null });
    expect((await me(g.client)).name).toBeNull();
    expect(await storedName(t.user.id)).toBeNull();
  });

  it('a blank stored name counts as missing', async () => {
    const t = await signInTrainee(api);
    await withDb((db) => db.query("UPDATE trainees SET full_name = '   ' WHERE id = $1", [t.user.id]));
    expect((await me(t.client)).name).toBeNull();
  });

  it('a staff name is not replaced by a later Google name', async () => {
    const first = await google(api, { name: 'Registered Name' });
    const again = await google(api, { email: first.email, name: 'Renamed At Google' });
    expect(again.user.name).toBe('Registered Name');
  });
});

describe('the picture in the session', () => {
  it.each(['Admin', 'HR', 'Employee'] as const)('%s: a version, never Google’s address or the token', async (role) => {
    const api = createTestApi();
    const s = await google(api);
    if (role !== 'Employee') await setRole(s.email, role);
    const user = await me(s.client);
    expect(user).toMatchObject({ role, picture: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(s.user.picture).toBe(user.picture);
    expect(JSON.stringify(user)).not.toMatch(/googleusercontent|eyJ/);
  });

  it('a trainee and an ordinary Google user have it too; an e-mailed code gives none', async () => {
    const api = createTestApi();
    const email = uniqueEmail('gmail.com');
    const byCode = await signInTrainee(api, email);
    expect(await me(byCode.client)).not.toHaveProperty('picture');
    expect((await byCode.client.get('/api/auth/me/picture?v=0')).status).toBe(404);
    expect((await google(api, { email, hd: null })).user).toMatchObject({
      role: 'Trainee',
      picture: expect.any(String),
    });
    expect((await google(api, { email: uniqueEmail('gmail.com'), hd: null })).user).toMatchObject({
      role: null,
      picture: expect.any(String),
    });
  });

  it.each([
    ['missing', null],
    ['not text', 42],
    ['not an address', 'nonsense'],
    ['http', 'http://lh3.googleusercontent.com/a/x'],
    ['another host', 'https://evil.example/a.png'],
    ['a look-alike host', 'https://lh3.googleusercontent.com.evil.example/a'],
    ['a user part', 'https://lh3.googleusercontent.com@evil.example/a'],
    ['credentials', 'https://u:p@lh3.googleusercontent.com/a'],
    ['another port', 'https://lh3.googleusercontent.com:8443/a'],
    ['an internal address', 'https://127.0.0.1/a'],
    ['too long', `https://lh3.googleusercontent.com/${'a'.repeat(600)}`],
  ])('a picture claim that is %s: signed in normally, without a picture', async (_name, pic) => {
    const s = await google(createTestApi(), { pic });
    expect(s.user).not.toHaveProperty('picture');
    expect((await me(s.client)).role).toBe('Employee');
    expect(googlePictureUrl(pic)).toBeNull();
  });

  it('survives the hourly renewal and a role change; ends with sign-out; a new sign-in brings a new picture', async () => {
    const api = createTestApi();
    const s = await google(api);
    const version = s.user.picture;
    api.clock.advanceMinutes(61);
    const renewed = await s.client.get('/api/auth/me');
    expect(renewed.headers.getSetCookie()).toHaveLength(1);
    await setRole(s.email, 'HR');
    expect(await me(s.client)).toMatchObject({ role: 'HR', picture: version });
    expect(await me(s.client)).toMatchObject({ role: 'HR', picture: version }); // from the re-issued ticket

    api.clock.offsetMs = 0; // Google's test tokens use the real time
    const again = await google(api, { email: s.email, pic: OTHER_PICTURE });
    expect(again.user.picture).not.toBe(version);
    const copy = s.client.cookies.get('ims.session')!;
    await s.client.post('/api/auth/sign-out');
    const old = api.client();
    old.cookies.set('ims.session', copy);
    expect((await old.get(`/api/auth/me/picture?v=${version}`)).status).toBe(401);
  });

  it('a ticket issued before this feature stays valid, without a picture; an invalid one is ignored', async () => {
    const now = new Date();
    const session = { id: crypto.randomUUID(), expiresAt: new Date(now.getTime() + 30 * DAY * 60_000) };
    const old = newTicket(
      { id: crypto.randomUUID(), role: 'HR', email: 'x@y.example', name: 'X' },
      session,
      now,
      7 * DAY,
    );
    expect(old).not.toHaveProperty('pic'); // exactly the earlier shape
    const read = async (ticket: object) => unprotectTicket(await protectTicket(ticket as never, SECRET), [SECRET], now);
    expect(await read(old)).toEqual(old);
    expect(await read({ ...old, pic: PICTURE })).toEqual({ ...old, pic: PICTURE });
    for (const pic of ['https://evil.example/x', 7, null]) expect(await read({ ...old, pic })).toEqual(old);
  });

  it('the cookie stays well under the 4 KB browser limit with the longest values', async () => {
    const now = new Date();
    const ticket = newTicket(
      { id: `google:${'9'.repeat(255)}`, role: null, email: `${'e'.repeat(308)}@uni.example`, name: 'ن'.repeat(200) },
      { id: crypto.randomUUID(), expiresAt: new Date(now.getTime() + 30 * DAY * 60_000) },
      now,
      7 * DAY,
      `https://lh3.googleusercontent.com/${'a'.repeat(478)}`,
    );
    expect((await protectTicket(ticket, SECRET)).length).toBeLessThan(3000);
  });
});

describe('GET /api/auth/me/picture', () => {
  it.each([
    ['image/jpeg', JPEG],
    ['image/png', PNG],
    ['image/webp', WEBP],
  ])('serves the own %s, never stored by the browser, with strict headers', async (type, bytes) => {
    const { api, spy } = apiWith(async () => image(bytes, type, { 'set-cookie': 'google=1', 'x-google': 'y' }));
    const response = await picture((await google(api)).client);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      'content-type': type,
      'cache-control': 'private, no-store',
      'content-security-policy': "default-src 'none'; sandbox",
      'cross-origin-resource-policy': 'same-origin',
      'x-content-type-options': 'nosniff',
    });
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('x-google')).toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);
    const [url, init] = spy.mock.calls[0]!;
    expect(url).toBe(PICTURE);
    expect(init).toMatchObject({ redirect: 'manual' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.headers).toBeUndefined(); // nothing about the user is sent
  });

  it('is only for the signed-in user, and takes no address, id or host from the request', async () => {
    const { api, spy } = apiWith(async () => image(JPEG));
    expect((await api.client().get('/api/auth/me/picture?v=0')).status).toBe(401);
    const s = await google(api);
    const v = s.user.picture;
    await s.client.get(`/api/auth/me/picture?v=${v}&url=https://evil.example/x&id=${crypto.randomUUID()}`);
    expect(spy.mock.calls.map(([url]) => url)).toEqual([PICTURE]);
  });

  it('account switching: the previous user’s address never answers with the new user’s picture', async () => {
    const { api, spy } = apiWith(async (url) =>
      image(url === PICTURE ? JPEG : PNG, url === PICTURE ? 'image/jpeg' : 'image/png'),
    );
    const first = await google(api);
    const second = await first.client.post('/api/auth/staff/google', {
      idToken: await api.google.issue(uniqueEmail(COMPANY_DOMAIN), COMPANY_DOMAIN, {
        claims: { picture: OTHER_PICTURE },
      }),
    });
    const user = await body<Me>(second);
    expect(user.picture).not.toBe(first.user.picture);
    const stale = await picture(first.client, first.user.picture);
    expect(stale.status).toBe(404);
    expect(stale.headers.get('cache-control')).toContain('no-store');
    expect(spy).not.toHaveBeenCalled();
    expect((await picture(first.client)).headers.get('content-type')).toBe('image/png');
  });

  it('after sign-out the same address is refused, for the browser and for a copy of the cookie', async () => {
    const { api, spy } = apiWith(async () => image(JPEG));
    const s = await google(api);
    expect((await picture(s.client)).status).toBe(200);
    const copy = s.client.cookies.get('ims.session')!;
    await s.client.post('/api/auth/sign-out');
    const stolen = api.client();
    stolen.cookies.set('ims.session', copy);
    for (const client of [s.client, stolen]) {
      const response = await picture(client, s.user.picture);
      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toContain('no-store');
    }
    expect(spy).toHaveBeenCalledTimes(1);
  });

  const endless = () =>
    new Response(
      new ReadableStream({
        pull: (c) => c.enqueue(new Uint8Array([...JPEG, ...new Uint8Array(65_536)])),
      }),
      { headers: { 'content-type': 'image/jpeg' } },
    );
  it.each<[string, () => Promise<Response>]>([
    ['a network error', async () => Promise.reject(new TypeError('network'))],
    ['404', async () => new Response('gone', { status: 404 })],
    ['500', async () => new Response('x', { status: 500 })],
    ['a redirect', async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/' } })],
    ['HTML', async () => new Response('<script>1</script>', { headers: { 'content-type': 'text/html' } })],
    ['SVG', async () => new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } })],
    [
      'HTML named as JPEG',
      async () => new Response('<script>1</script>', { headers: { 'content-type': 'image/jpeg' } }),
    ],
    ['an empty body', async () => image(new Uint8Array())],
    ['a declared size over the limit', async () => image(JPEG, 'image/jpeg', { 'content-length': '99999999' })],
    ['an endless body', async () => endless()],
  ])('%s from Google: 404, never stored, and the session goes on', async (_name, answer) => {
    const { api } = apiWith(answer);
    const s = await google(api);
    const response = await picture(s.client);
    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await me(s.client)).toMatchObject({ role: 'Employee', picture: s.user.picture });
  });

  it('a Google that never answers is given up on', async () => {
    const { api } = apiWith(
      (_url, init) =>
        new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason))),
    );
    const s = await google(api);
    const started = Date.now();
    expect((await picture(s.client)).status).toBe(404);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('signing in and the session check never contact the picture host', async () => {
    const { api, spy } = apiWith(async () => Promise.reject(new Error('down')));
    const s = await google(api);
    await me(s.client);
    await s.client.post('/api/auth/sign-out');
    expect(spy).not.toHaveBeenCalled();
  });
});
