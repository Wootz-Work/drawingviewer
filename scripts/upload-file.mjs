// Uploads local files into the service, the way the uploader page and the migration will, and prints their file ids.
//
//   FILES_URL=https://files.wootz.work FILES_APP_SECRET=... node scripts/upload-file.mjs you@wootz.work a.pdf b.png
//
// The app secret is read from the environment (never pass it as an argument: it would end up in shell history).
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';

const base = (process.env.FILES_URL ?? '').replace(/\/+$/, '');
const secret = process.env.FILES_APP_SECRET;
const [uploadedBy, ...paths] = process.argv.slice(2);
if (!base || !secret || !uploadedBy || paths.length === 0) {
  console.error('usage: FILES_URL=... FILES_APP_SECRET=... node scripts/upload-file.mjs <your email> <file> [file...]');
  process.exit(1);
}

const api = async (path, body) => {
  const res = await fetch(`${base}/api/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path}: ${res.status} ${data.error ?? ''} ${data.message ?? ''}`.trim());
  return data;
};

for (const path of paths) {
  const size = statSync(path).size;
  const start = await api('uploads', { fileName: basename(path), size, uploadedBy });
  const put = await fetch(start.uploadUrl, { method: 'PUT', headers: start.headers, body: readFileSync(path) });
  if (!put.ok) throw new Error(`upload of ${path} failed: ${put.status} ${await put.text()}`);
  const done = await api('uploads/complete', { fileId: start.fileId });
  console.log(`${done.fileId}  ${done.kind.padEnd(6)}  ${done.name}`);
}
