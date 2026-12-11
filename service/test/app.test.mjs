import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { appFromAuthorization, createApp, parseFileIds } from '../src/app.mjs';
import { readSettings } from '../src/settings.mjs';

const APP_SECRET = 'glide-secret-'.padEnd(40, 'x');
const OTHER_SECRET = 'other-secret-'.padEnd(40, 'y');
const FILE_A = '11111111-1111-4111-8111-111111111111';
const FILE_B = '22222222-2222-4222-8222-222222222222';
const FILE_DOC = '33333333-3333-4333-8333-333333333333';
const PDF_BYTES = Buffer.from('%PDF-1.7\n...');

const settings = { ...readSettings({ PUBLIC_BASE_URL: 'https://files.example.test/' }) };

/** In-memory stand-in for storage.mjs. */
const fakeStorage = () => {
  const files = new Map();
  const put = (app, fileId, part, file) => files.set(`${app}/${fileId}/${part}`, file);
  return {
    files,
    put,
    headFile: async (app, fileId, part = 'original') => files.get(`${app}/${fileId}/${part}`) ?? null,
    fileStatus: async (app, fileId) => {
      const f = files.get(`${app}/${fileId}/original`);
      return f ? { verified: Boolean(f.verified), blocked: Boolean(f.blocked) } : null;
    },
    markVerified: async (app, fileId) => {
      files.get(`${app}/${fileId}/original`).verified = true;
    },
    signedReadUrl: async (app, fileId, part, ttl, opts = {}) =>
      `https://s3.test/${app}/${fileId}/${part}?ttl=${ttl}${opts.downloadName ? `&save=${encodeURIComponent(opts.downloadName)}` : ''}`,
    signedUploadUrl: async ({ app, fileId, contentType, size, name, uploadedBy }) => {
      put(app, fileId, 'pending', { contentType, size, name, uploadedBy });
      return { url: `https://s3.test/upload/${fileId}`, headers: { 'Content-Type': contentType } };
    },
    readHead: async (app, fileId) => files.get(`${app}/${fileId}/original`)?.bytes ?? Buffer.alloc(0),
    deleteFile: async (app, fileId) => files.delete(`${app}/${fileId}/original`),
  };
};

let storage;
let clock;
let logs;
let call;
let app;

beforeEach(() => {
  storage = fakeStorage();
  storage.put('wootz-browser', FILE_A, 'original', { contentType: 'application/pdf', size: 100, name: 'Drawing A.pdf', verified: true });
  storage.put('wootz-browser', FILE_B, 'original', { contentType: 'image/png', size: 50, name: 'Photo B.png', verified: true });
  storage.put('wootz-browser', FILE_DOC, 'original', { contentType: 'application/msword', size: 70, name: 'Spec.doc', verified: true });
  storage.put('other-app', FILE_A, 'original', { contentType: 'application/pdf', size: 1, name: 'x.pdf', verified: true });
  clock = Date.UTC(2026, 11, 9, 12, 0, 0);
  logs = [];
  app = createApp({
    settings,
    storage,
    getSecrets: async () => ({ signingKey: 's'.repeat(64), apps: { 'wootz-browser': APP_SECRET, 'other-app': OTHER_SECRET } }),
    log: (entry) => logs.push(entry),
    now: () => clock,
  });
  call = (path, body, headers = {}) => app({ method: 'POST', path, headers, rawBody: JSON.stringify(body) });
});

const auth = { authorization: `Bearer ${APP_SECRET}` };
const openTicket = async (fileIds = [FILE_A, FILE_B], email = 'Aniket@Wootz.work', extra = {}) => {
  const res = await call('/api/tickets', { email, userId: 'row-1', fileIds, ...extra }, auth);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  return res.body;
};
const openSession = async (fileIds, extra = {}) => {
  const { ticket } = await openTicket(fileIds, undefined, extra);
  const res = await call('/api/session', { ticket });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  return res.body;
};

test('the app secret picks the app; anything else is refused', () => {
  const apps = { a: APP_SECRET, b: OTHER_SECRET };
  assert.equal(appFromAuthorization(`Bearer ${APP_SECRET}`, apps), 'a');
  assert.equal(appFromAuthorization(`bearer ${OTHER_SECRET}`, apps), 'b');
  assert.equal(appFromAuthorization('Bearer nope', apps), null);
  assert.equal(appFromAuthorization(undefined, apps), null);
});

test('file ids come from an array or from Glide joined text', () => {
  assert.deepEqual(parseFileIds([FILE_A, FILE_A.toUpperCase()]), [FILE_A]);
  assert.deepEqual(parseFileIds(`${FILE_A}, ${FILE_B}`), [FILE_A, FILE_B]);
  assert.deepEqual(parseFileIds(undefined), []);
});

test('ticket → session → file link, for the signed-in user', async () => {
  const { ticket, viewerUrl } = await openTicket();
  assert.ok(viewerUrl.startsWith('https://files.example.test/view.html#t=v1.'));
  const session = await call('/api/session', { ticket });
  assert.equal(session.statusCode, 200);
  assert.equal(session.body.user.email, 'aniket@wootz.work');
  assert.deepEqual(session.body.files.map((f) => [f.name, f.kind]), [['Drawing A.pdf', 'pdf'], ['Photo B.png', 'image']]);

  const link = await call('/api/files/url', { session: session.body.session, fileId: FILE_A });
  assert.equal(link.statusCode, 200);
  assert.equal(link.body.url, `https://s3.test/wootz-browser/${FILE_A}/original?ttl=60`);
  assert.equal(link.body.contentType, 'application/pdf');
  assert.ok(logs.some((l) => l.event === 'view' && l.user === 'aniket@wootz.work' && l.file === FILE_A));
});

test('?format=url answers with only the viewer link, as plain text (for Glide Call API)', async () => {
  const ok = await app({ method: 'POST', path: '/api/tickets', query: { format: 'url' }, headers: auth, rawBody: JSON.stringify({ email: 'a@wootz.work', fileId: FILE_A }) });
  assert.equal(ok.statusCode, 200);
  assert.match(ok.text, /^https:\/\/files\.example\.test\/view\.html#t=[\w.-]+$/);
  const bad = await app({ method: 'POST', path: '/api/tickets', query: { format: 'url' }, headers: auth, rawBody: JSON.stringify({ email: 'a@gmail.com', fileId: FILE_A }) });
  assert.equal(bad.statusCode, 200);
  assert.equal(bad.text, 'https://files.example.test/view.html#e=user_not_allowed');
  const json = await call('/api/tickets', { email: 'a@wootz.work', fileId: FILE_A }, auth);
  assert.equal(json.text, undefined);
  assert.ok(json.body.viewerUrl);
});

test('a ticket can take fileId and email from the query string (Glide Call API key/value rows)', async () => {
  const res = await app({ method: 'POST', path: '/api/tickets', query: { format: 'url', fileId: ` ${FILE_A.toUpperCase()} `, email: 'A@Wootz.work' }, headers: auth, rawBody: '' });
  assert.equal(res.statusCode, 200, res.text);
  assert.match(res.text, /view\.html#t=/);
  const none = await app({ method: 'POST', path: '/api/tickets', query: { format: 'url', email: 'a@wootz.work' }, headers: auth, rawBody: '' });
  assert.equal(none.text, 'https://files.example.test/view.html#e=no_files');
});

test('tickets need the app secret', async () => {
  const res = await call('/api/tickets', { email: 'a@wootz.work', fileIds: [FILE_A] }, { authorization: 'Bearer wrong' });
  assert.equal(res.statusCode, 401);
  const none = await call('/api/tickets', { email: 'a@wootz.work', fileIds: [FILE_A] });
  assert.equal(none.statusCode, 401);
});

test('only allowed email domains get a ticket', async () => {
  for (const email of ['someone@gmail.com', 'x@wootz.work.evil.com', '', 'not-an-email']) {
    const res = await call('/api/tickets', { email, fileIds: [FILE_A] }, auth);
    assert.ok([400, 403].includes(res.statusCode), `${email} → ${res.statusCode}`);
  }
});

test('a ticket only covers existing files of its own app', async () => {
  const missing = await call('/api/tickets', { email: 'a@wootz.work', fileIds: ['44444444-4444-4444-8444-444444444444'] }, auth);
  assert.equal(missing.statusCode, 404);
  const bad = await call('/api/tickets', { email: 'a@wootz.work', fileIds: ['../../etc'] }, auth);
  assert.equal(bad.statusCode, 400);
  const empty = await call('/api/tickets', { email: 'a@wootz.work', fileIds: [] }, auth);
  assert.equal(empty.statusCode, 400);
});

test('a session cannot open a file it was not given', async () => {
  const { session } = await openSession([FILE_A]);
  const res = await call('/api/files/url', { session, fileId: FILE_B });
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.error, 'file_not_in_session');
});

test('a ticket is not a session and a session is not a ticket', async () => {
  const { ticket } = await openTicket([FILE_A]);
  const asSession = await call('/api/files/url', { session: ticket, fileId: FILE_A });
  assert.equal(asSession.statusCode, 401);
  const { session } = await openSession([FILE_A]);
  const asTicket = await call('/api/session', { ticket: session });
  assert.equal(asTicket.statusCode, 401);
});

test('tickets and sessions expire', async () => {
  const { ticket } = await openTicket([FILE_A]);
  clock += 91_000;
  const late = await call('/api/session', { ticket });
  assert.equal(late.statusCode, 401);
  assert.equal(late.body.error, 'ticket_expired');

  const { session } = await openSession([FILE_A]);
  clock += 901_000;
  const lateUrl = await call('/api/files/url', { session, fileId: FILE_A });
  assert.equal(lateUrl.statusCode, 401);
  assert.equal(lateUrl.body.error, 'session_expired');
});

test('a blocked file is refused', async () => {
  const { session } = await openSession([FILE_A]);
  storage.files.get(`wootz-browser/${FILE_A}/original`).blocked = true;
  const res = await call('/api/files/url', { session, fileId: FILE_A });
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.error, 'file_blocked');
});

test('Word/Excel are shown through their PDF preview once it exists', async () => {
  const { session, files } = await openSession([FILE_DOC]);
  assert.equal(files[0].previewReady, false);
  const notYet = await call('/api/files/url', { session, fileId: FILE_DOC });
  assert.equal(notYet.statusCode, 409);

  storage.put('wootz-browser', FILE_DOC, 'preview.pdf', { contentType: 'application/pdf', size: 9 });
  const ready = await call('/api/files/url', { session, fileId: FILE_DOC });
  assert.equal(ready.statusCode, 200);
  assert.match(ready.body.url, /preview\.pdf/);
  assert.equal(ready.body.contentType, 'application/pdf');
});

test('upload: start, then complete checks the bytes', async () => {
  const start = await call('/api/uploads', { fileName: 'C:\\temp\\Bracket.PDF', size: 1234, uploadedBy: 'a@wootz.work' }, auth);
  assert.equal(start.statusCode, 200, JSON.stringify(start.body));
  const { fileId } = start.body;
  assert.equal(start.body.headers['Content-Type'], 'application/pdf');
  assert.equal(storage.files.get(`wootz-browser/${fileId}/pending`).name, 'Bracket.PDF');

  // Simulate the PUT landing.
  storage.put('wootz-browser', fileId, 'original', { contentType: 'application/pdf', size: 1234, name: 'Bracket.PDF', bytes: PDF_BYTES });
  // Before /complete the file is not verified, so no one can open it.
  const early = await call('/api/tickets', { email: 'a@wootz.work', fileIds: [fileId] }, auth);
  assert.equal(early.statusCode, 409);
  assert.equal(early.body.error, 'file_not_ready');

  const done = await call('/api/uploads/complete', { fileId }, auth);
  assert.equal(done.statusCode, 200);
  assert.equal(done.body.kind, 'pdf');
  assert.equal(storage.files.get(`wootz-browser/${fileId}/original`).verified, true);
  const later = await call('/api/tickets', { email: 'a@wootz.work', fileIds: [fileId] }, auth);
  assert.equal(later.statusCode, 200);
});

test('download: allowed by default, saves the original under its name, and is logged', async () => {
  const { session, canDownload } = await openSession([FILE_A]);
  assert.equal(canDownload, true);
  const res = await call('/api/files/download', { session, fileId: FILE_A });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.name, 'Drawing A.pdf');
  assert.match(res.body.url, /original\?ttl=60&save=Drawing%20A\.pdf$/);
  assert.ok(logs.some((l) => l.event === 'download' && l.file === FILE_A && l.user === 'aniket@wootz.work'));
});

test('download: a Word/Excel file downloads as itself, even without a preview', async () => {
  const { session } = await openSession([FILE_DOC]);
  const res = await call('/api/files/download', { session, fileId: FILE_DOC });
  assert.equal(res.statusCode, 200);
  assert.match(res.body.url, /\/original\?/);
});

test('download: refused when the app says so', async () => {
  for (const allowDownload of [false, 'false', 'no', '0']) {
    const { session, canDownload } = await openSession([FILE_A], { allowDownload });
    assert.equal(canDownload, false);
    const res = await call('/api/files/download', { session, fileId: FILE_A });
    assert.equal(res.statusCode, 403, String(allowDownload));
    assert.equal(res.body.error, 'download_not_allowed');
    // Viewing still works.
    assert.equal((await call('/api/files/url', { session, fileId: FILE_A })).statusCode, 200);
  }
});

test('download: the session cannot be widened by the viewer', async () => {
  const { session } = await openSession([FILE_A], { allowDownload: false });
  const [v, body, sig] = session.split('.');
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
  claims.dl = true;
  const forged = `${v}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${sig}`;
  const res = await call('/api/files/download', { session: forged, fileId: FILE_A });
  assert.equal(res.statusCode, 401);
});

test('a file blocked after the ticket was made is left out of the session and refused', async () => {
  const { ticket } = await openTicket([FILE_A, FILE_B]);
  storage.files.get(`wootz-browser/${FILE_B}/original`).blocked = true;
  const res = await call('/api/session', { ticket });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.files.map((f) => f.fileId), [FILE_A]);
  const dl = await call('/api/files/download', { session: res.body.session, fileId: FILE_B });
  assert.equal(dl.statusCode, 403);
  assert.equal(dl.body.error, 'file_blocked');
});

test('upload: a file whose bytes do not match its type is removed', async () => {
  const fileId = '55555555-5555-4555-8555-555555555555';
  storage.put('wootz-browser', fileId, 'original', { contentType: 'application/pdf', size: 3, name: 'fake.pdf', bytes: Buffer.from('MZ\x90') });
  const res = await call('/api/uploads/complete', { fileId }, auth);
  assert.equal(res.statusCode, 415);
  assert.equal(storage.files.has(`wootz-browser/${fileId}/original`), false);
});

test('upload: refused types and sizes', async () => {
  const exe = await call('/api/uploads', { fileName: 'tool.exe', size: 10, uploadedBy: 'a@wootz.work' }, auth);
  assert.equal(exe.statusCode, 415);
  const big = await call('/api/uploads', { fileName: 'big.pdf', size: 60 * 1024 * 1024, uploadedBy: 'a@wootz.work' }, auth);
  assert.equal(big.statusCode, 413);
  const outsider = await call('/api/uploads', { fileName: 'a.pdf', size: 10, uploadedBy: 'x@gmail.com' }, auth);
  assert.equal(outsider.statusCode, 403);
});

test('apps cannot reach each other’s files', async () => {
  // other-app has its own file with the same id; a wootz-browser session must only ever sign wootz-browser keys.
  const { session } = await openSession([FILE_A]);
  const res = await call('/api/files/url', { session, fileId: FILE_A });
  assert.match(res.body.url, /\/wootz-browser\//);
  const otherAuth = { authorization: `Bearer ${OTHER_SECRET}` };
  const otherTicket = await call('/api/tickets', { email: 'a@wootz.work', fileIds: [FILE_B] }, otherAuth);
  assert.equal(otherTicket.statusCode, 404);
});

test('unknown routes, bad JSON and errors', async () => {
  const app = createApp({
    settings,
    storage: { ...storage, headFile: async () => { throw new Error('S3 down'); } },
    getSecrets: async () => ({ signingKey: 's'.repeat(64), apps: { 'wootz-browser': APP_SECRET } }),
    log: (entry) => logs.push(entry),
    now: () => clock,
  });
  assert.equal((await app({ method: 'GET', path: '/api/tickets', headers: {}, rawBody: '' })).statusCode, 404);
  assert.equal((await app({ method: 'POST', path: '/api/session', headers: {}, rawBody: '{' })).statusCode, 400);
  const crash = await app({ method: 'POST', path: '/api/tickets', headers: auth, rawBody: JSON.stringify({ email: 'a@wootz.work', fileIds: [FILE_A] }) });
  assert.equal(crash.statusCode, 500);
  assert.equal(crash.body.message, 'Something went wrong');
});
