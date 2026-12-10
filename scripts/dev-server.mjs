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

const storage = {
  headFile: async (_app, fileId, part = 'original') => (part === 'original' ? local.get(fileId) ?? null : null),
  fileStatus: async (_app, fileId) => (local.has(fileId) ? { verified: true, blocked: false } : null),
  markVerified: async () => {},
  signedReadUrl: async (_app, fileId, _part, _ttl, opts = {}) => `${base}/__local/${fileId}${opts.downloadName ? '?save=1' : ''}`,
  signedUploadUrl: async () => ({ url: `${base}/__upload-not-supported`, headers: {} }),
  readHead: async (_app, fileId) => readFileSync(local.get(fileId).path).subarray(0, 1024),
  deleteFile: async () => {},
};

const app = createApp({
  settings: { ...readSettings({ PUBLIC_BASE_URL: base }), ticketTtlSeconds: 3600 },
  storage,
  getSecrets: async () => ({ signingKey, apps: { [APP]: appSecret } }),
});

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream', '.ttf': 'font/ttf', '.icc': 'application/octet-stream' };

const server = createServer(async (req, res) => {
  const url = new URL(req.url, base);
  if (url.pathname.startsWith('/api/')) {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const out = await app({ method: req.method, path: url.pathname, headers: Object.fromEntries(Object.entries(req.headers)), rawBody: raw });
    res.writeHead(out.statusCode, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(out.body));
  }
  if (url.pathname.startsWith('/__local/')) {
    const file = local.get(url.pathname.slice('/__local/'.length));
    if (!file) return res.writeHead(404).end();
    const save = url.searchParams.has('save') ? { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}` } : {};
    // Like the S3 bucket's CORS rule: the viewer page may read the file.
    res.writeHead(200, { 'content-type': file.contentType, 'cache-control': 'no-store', 'access-control-allow-origin': base, ...save });
    return createReadStream(file.path).pipe(res);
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
  console.log('Links are valid for 1 hour (the real service: 90 seconds).\n');
  const first = [...local.keys()][0] ?? '<fileId>';
  console.log(`Call the API like Glide does (local app secret: ${appSecret}):`);
  console.log(`  curl -s ${base}/api/tickets -H 'authorization: Bearer ${appSecret}' -H 'content-type: application/json' \\`);
  console.log(`    -d '{"email":"you@wootz.work","fileIds":["${first}"]}'`);
});
