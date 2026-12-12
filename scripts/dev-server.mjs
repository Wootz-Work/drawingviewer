// Local try-out of the whole flow without AWS: the real API code (service/src/app.mjs) with files from a local folder
// instead of S3, and the built viewer page.
//
//   cd web && npm run build && cd ..
//   node scripts/dev-server.mjs ~/some-folder-with-pdfs-and-images
//
// It prints a viewer link for every PDF / image in the folder (as Glide would get from /api/tickets).
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../service/src/app.mjs';
import { fileTypeOfName } from '../service/src/files.mjs';
import { readSettings } from '../service/src/settings.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = join(root, 'web', 'dist');
const folder = resolve(process.argv[2] ?? '.');
const port = Number(process.env.PORT ?? 8787);
const base = `http://localhost:${port}`;
const APP = 'wootz-browser';
// Local only. Set DEV_APP_SECRET to choose it; it is printed so you can call /api/tickets yourself, like Glide does.
const appSecret = process.env.DEV_APP_SECRET ?? randomBytes(24).toString('hex');
const signingKey = randomBytes(32).toString('hex');

// A stable fake UUID per file name, so links stay the same between runs.
const idFor = (name) => {
  const h = createHash('sha256').update(name).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

const local = new Map();
for (const name of readdirSync(folder)) {
  const type = fileTypeOfName(name);
  if (!type || !statSync(join(folder, name)).isFile()) continue;
  local.set(idFor(name), { path: join(folder, name), name, contentType: type.contentType, size: statSync(join(folder, name)).size });
}

// Uploads made through the uploader page stay in memory: `${fileId}/${part}` → { contentType, size, name, uploadedBy, bytes, verified }
const uploads = new Map();
const meta = new Map();
const storage = {
  headFile: async (_app, fileId, part = 'original') => (part === 'original' ? local.get(fileId) : null) ?? uploads.get(`${fileId}/${part}`) ?? null,
  fileStatus: async (_app, fileId) => {
    if (local.has(fileId)) return { verified: true, blocked: false };
    const u = uploads.get(`${fileId}/original`);
    return u ? { verified: Boolean(u.verified), blocked: false } : null;
  },
  markVerified: async (_app, fileId) => {
    uploads.get(`${fileId}/original`).verified = true;
  },
  signedReadUrl: async (_app, fileId, part, _ttl, opts = {}) => `${base}/__local/${fileId}/${part}${opts.downloadName ? '?save=1' : ''}`,
  signedUploadUrl: async ({ fileId, part = 'original', contentType, size, name, uploadedBy }) => {
    uploads.set(`${fileId}/${part}:pending`, { contentType, size, name, uploadedBy });
    return { url: `${base}/__put/${fileId}/${part}`, headers: { 'Content-Type': contentType, 'If-None-Match': '*' } };
  },
  readHead: async (_app, fileId, bytes = 1024, part = 'original') => {
    const l = part === 'original' && local.get(fileId);
    return l ? readFileSync(l.path).subarray(0, bytes) : (uploads.get(`${fileId}/${part}`)?.bytes ?? Buffer.alloc(0)).subarray(0, bytes);
  },
  deleteFile: async (_app, fileId, part = 'original') => uploads.delete(`${fileId}/${part}`),
  putMeta: async (_app, path, value) => meta.set(path, JSON.parse(JSON.stringify(value))),
  getMeta: async (_app, path) => meta.get(path) ?? null,
};
const glideWrites = [];

const app = createApp({
  settings: { ...readSettings({ PUBLIC_BASE_URL: base }), ticketTtlSeconds: 3600 },
  storage,
  getSecrets: async () => ({ signingKey, apps: { [APP]: appSecret }, glide: { [APP]: { token: 'dev', appId: 'dev', table: 'users', uploadColumn: 'dvUpload' } } }),
  // Glide is not called locally: the write is printed instead.
  glide: { setColumns: async (args) => console.log('Glide write (local, not sent):', JSON.stringify({ rowId: args.rowId, values: args.values })) || glideWrites.push(args) },
});

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream', '.ttf': 'font/ttf', '.icc': 'application/octet-stream' };

const server = createServer(async (req, res) => {
  const url = new URL(req.url, base);
  if (url.pathname.startsWith('/api/')) {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const query = Object.fromEntries(url.searchParams);
    const out = await app({ method: req.method, path: url.pathname, query, headers: Object.fromEntries(Object.entries(req.headers)), rawBody: raw });
    const head = { 'cache-control': 'no-store' };
    if (out.cookies) head['set-cookie'] = out.cookies;
    if (out.text !== undefined) {
      res.writeHead(out.statusCode, { ...head, 'content-type': 'text/plain' });
      return res.end(out.text);
    }
    res.writeHead(out.statusCode, { ...head, 'content-type': 'application/json' });
    return res.end(JSON.stringify(out.body));
  }
  if (url.pathname.startsWith('/__put/') && req.method === 'PUT') {
    const [, , fileId, part] = url.pathname.split('/');
    const pending = uploads.get(`${fileId}/${part}:pending`);
    if (!pending) return res.writeHead(403).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (bytes.length !== pending.size) return res.writeHead(400).end('size');
    uploads.set(`${fileId}/${part}`, { ...pending, bytes });
    uploads.delete(`${fileId}/${part}:pending`);
    return res.writeHead(200).end();
  }
  if (url.pathname.startsWith('/__local/')) {
    const [, , fileId, part = 'original'] = url.pathname.split('/');
    const file = part === 'original' ? local.get(fileId) : null;
    const up = uploads.get(`${fileId}/${part}`);
    if (!file && !up) return res.writeHead(404).end();
    const name = file?.name ?? up.name ?? 'file';
    const save = url.searchParams.has('save') ? { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` } : {};
    // Like the S3 bucket's CORS rule: the viewer page may read the file.
    res.writeHead(200, { 'content-type': file?.contentType ?? up.contentType, 'cache-control': 'no-store', 'access-control-allow-origin': base, ...save });
    return file ? createReadStream(file.path).pipe(res) : res.end(up.bytes);
  }
  const path = join(dist, url.pathname === '/' ? 'view.html' : url.pathname);
  if (!path.startsWith(dist)) return res.writeHead(403).end();
  try {
    const body = readFileSync(path);
    res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
});

server.listen(port, async () => {
  console.log(`Viewer dev server on ${base} (files from ${folder})\n`);
  if (local.size === 0) console.log('No PDF / image / Word / Excel files found in that folder.');
  const call = (fileIds) =>
    app({ method: 'POST', path: '/api/tickets', headers: { authorization: `Bearer ${appSecret}` }, rawBody: JSON.stringify({ email: 'dev@wootz.work', fileIds }) });
  for (const [fileId, file] of local) {
    const out = await call([fileId]);
    console.log(`${file.name}\n  ${out.body.viewerUrl ?? JSON.stringify(out.body)}\n`);
  }
  if (local.size > 1) {
    const out = await call([...local.keys()].slice(0, 50));
    console.log(`All files in one viewer:\n  ${out.body.viewerUrl}\n`);
  }
  // A drawing with a version log, as Glide sends it: every local PDF / image is a version, the last one is current.
  const ids = [...local.keys()].slice(0, 6);
  if (ids.length > 1) {
    const log = ids
      .slice(0, -1)
      .map((id, i) => `,{\n"Uploaded By": "riya.mehta@wootz.work",\n"Time Stamp": "11/${10 + i}/2026, 10:0${i}:00 AM",\n"Version": "v${i}",\n"log": "Changes summary: \n\nDrawing updated (Reason: change ${i})",\n"Drawing": "https://storage.googleapis.com/x/${i}.pdf",\n"dv fileId": "${id}",\n"Approved By": "vikram.shah@wootz.workapproved",\n"Approved Time Stamp": "11/${11 + i}/2026, 4:00:00 PMapp",\n}`)
      .join('');
    const out = await app({ method: 'POST', path: '/api/tickets', query: { format: 'url', body: 'log', fileId: ids.at(-1), email: 'dev@wootz.work' }, headers: { authorization: `Bearer ${appSecret}` }, rawBody: log });
    console.log(`With version history (${ids.length - 1} logged versions + current):\n  ${out.text}\n`);
  }
  const up = await app({ method: 'POST', path: '/api/tickets', query: { format: 'url', purpose: 'upload', rowId: 'dev-row-1', email: 'dev@wootz.work' }, headers: { authorization: `Bearer ${appSecret}` } });
  console.log(`Uploader:\n  ${up.text}\n`);
  console.log(`Thumbnail (after opening any viewer link above): ${base}/thumb.html#f=${[...local.keys()][0] ?? ''}`);
  console.log(`Sign-in test: ${base}/thumb.html\n`);
  console.log('Links are valid for 1 hour (the real service: 90 seconds).\n');
  const first = [...local.keys()][0] ?? '<fileId>';
  console.log(`Call the API like Glide does (local app secret: ${appSecret}):`);
  console.log(`  curl -s ${base}/api/tickets -H 'authorization: Bearer ${appSecret}' -H 'content-type: application/json' \\`);
  console.log(`    -d '{"email":"you@wootz.work","fileIds":["${first}"]}'`);
});
