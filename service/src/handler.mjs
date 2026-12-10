// Lambda entry point (API Gateway HTTP API, payload format 2.0).
import { createApp } from './app.mjs';
import { loadSecrets } from './config.mjs';
import { readSettings } from './settings.mjs';
import { createStorage } from './storage.mjs';

const settings = readSettings();
const storage = createStorage({ bucket: settings.bucket, region: settings.region });
const app = createApp({ settings, storage, getSecrets: () => loadSecrets(settings) });

const RESPONSE_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

export const handler = async (event) => {
  const headers = Object.fromEntries(Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const rawBody = event.body ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : '';
  const result = await app({
    method: event.requestContext?.http?.method ?? 'GET',
    path: event.rawPath ?? '/',
    headers,
    rawBody,
  });
  return { statusCode: result.statusCode, headers: RESPONSE_HEADERS, body: JSON.stringify(result.body) };
};
