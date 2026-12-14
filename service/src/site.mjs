// Serves the built viewer page (web/dist, packed into the Lambda as ./site) and sets the security headers that a
// CDN would otherwise add. Only files that exist in the package are served: paths are looked up in a list made at
// start-up, never joined onto the file system, so "../" tricks cannot reach anything else.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { gzipSync } from 'node:zlib';

const TYPES = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  wasm: 'application/wasm',
  ttf: 'font/ttf',
  bcmap: 'application/octet-stream',
  pfb: 'application/octet-stream',
  icc: 'application/octet-stream',
};
// Worth compressing; the rest is already compact (or tiny).
const COMPRESS = new Set(['html', 'js', 'mjs', 'css', 'wasm', 'ttf', 'pfb']);

/** Headers on every response, page or API. */
export const baseHeaders = () => ({
  'strict-transport-security': 'max-age=63072000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow',
});

/** The page's Content-Security-Policy: our own scripts only, files fetched only from the files bucket. */
export const contentSecurityPolicy = ({ frameAncestors, filesOrigin }) =>
  [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "worker-src 'self' blob:",
    `connect-src 'self'${filesOrigin ? ` ${filesOrigin}` : ''}`,
    `frame-ancestors ${frameAncestors || "'none'"}`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');

const listFiles = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return listFiles(full);
    return entry.isFile() ? [full] : [];
  });

/**
 * createSite({ root, frameAncestors, filesOrigin }) → serve({ method, path, headers }) → response | null.
 * null means "not a page file" (the caller answers 404). Responses are Lambda (Function URL) shaped.
 */
export const createSite = ({ root, frameAncestors, filesOrigin }) => {
  const files = new Map();
  let available = true;
  try {
    for (const full of listFiles(root)) {
      const path = `/${relative(root, full).split(sep).join('/')}`;
      const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
      if (!TYPES[ext]) continue; // licence texts and anything unexpected stay unserved
      files.set(path, { full, ext, body: null, gzip: null, etag: null });
    }
  } catch {
    available = false;
  }
  const csp = contentSecurityPolicy({ frameAncestors, filesOrigin });

  const load = (file) => {
    if (!file.body) {
      file.body = readFileSync(file.full);
      file.etag = `"${createHash('sha256').update(file.body).digest('base64url').slice(0, 27)}"`;
      if (COMPRESS.has(file.ext) && file.body.length > 1024) file.gzip = gzipSync(file.body, { level: 9 });
    }
    return file;
  };

  return ({ method, path, headers = {} }) => {
    if (!available || (method !== 'GET' && method !== 'HEAD')) return null;
    const file = files.get(path === '/' ? '/view.html' : path);
    if (!file) return null;
    load(file);

    const out = {
      ...baseHeaders(),
      'content-type': TYPES[file.ext],
      etag: file.etag,
      vary: 'accept-encoding',
      // pdf.js files only change with its version (a new deploy); the page and our script are checked every time.
      'cache-control': path.startsWith('/vendor/') ? 'public, max-age=604800' : 'no-cache',
    };
    if (file.ext === 'html') {
      out['content-security-policy'] = csp;
      out['permissions-policy'] = 'camera=(), microphone=(), geolocation=(), payment=(), usb=()';
      out['cross-origin-opener-policy'] = 'same-origin';
    }
    if (headers['if-none-match'] === file.etag) return { statusCode: 304, headers: out, body: '' };

    const gzip = file.gzip && /\bgzip\b/.test(headers['accept-encoding'] ?? '');
    const body = gzip ? file.gzip : file.body;
    if (gzip) out['content-encoding'] = 'gzip';
    return {
      statusCode: 200,
      headers: out,
      body: method === 'HEAD' ? '' : body.toString('base64'),
      isBase64Encoded: method !== 'HEAD',
    };
  };
};
