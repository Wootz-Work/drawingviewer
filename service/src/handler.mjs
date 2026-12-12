// Lambda entry point behind a Lambda Function URL (payload format 2.0): serves the viewer page (GET) and the API
// (POST /api/...) from one address, so the page and the API share an origin and no CDN or API gateway is needed.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.mjs';
import { loadSecrets } from './config.mjs';
import { readSettings } from './settings.mjs';
import { baseHeaders, createSite } from './site.mjs';
import { createStorage } from './storage.mjs';

const settings = readSettings();
const storage = createStorage({ bucket: settings.bucket, region: settings.region });
const app = createApp({ settings, storage, getSecrets: () => loadSecrets(settings) });
const site = createSite({
  root: process.env.SITE_DIR ?? join(dirname(fileURLToPath(import.meta.url)), 'site'),
  frameAncestors: process.env.FRAME_ANCESTORS ?? '',
  filesOrigin: settings.bucket ? `https://${settings.bucket}.s3.${settings.region}.amazonaws.com` : '',
});

const API_HEADERS = { ...baseHeaders(), 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const TEXT_HEADERS = { ...baseHeaders(), 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' };
const NOT_FOUND = { statusCode: 404, headers: { ...baseHeaders(), 'content-type': 'text/plain', 'cache-control': 'no-store' }, body: 'Not found' };

export const handler = async (event) => {
  const headers = Object.fromEntries(Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  // Function URLs (payload 2.0) hand cookies over separately.
  if (Array.isArray(event.cookies) && event.cookies.length) headers.cookie = event.cookies.join('; ');
  const method = event.requestContext?.http?.method ?? 'GET';
  const path = event.rawPath ?? '/';

  // The function's own address is only known once it exists; a Function URL's domain cannot be spoofed by the
  // caller (it is how the request reached us), so it is a safe base for the viewer links we hand out.
  if (!settings.publicBaseUrl && event.requestContext?.domainName) {
    settings.publicBaseUrl = `https://${event.requestContext.domainName}`;
  }

  if (path.startsWith('/api/')) {
    const rawBody = event.body ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : '';
    const result = await app({ method, path, query: event.queryStringParameters ?? {}, headers, rawBody });
    if (result.text !== undefined) return { statusCode: result.statusCode, headers: TEXT_HEADERS, body: result.text };
    const out = { statusCode: result.statusCode, headers: API_HEADERS, body: JSON.stringify(result.body) };
    if (result.cookies) out.cookies = result.cookies;
    return out;
  }
  return site({ method, path, headers }) ?? NOT_FOUND;
};
