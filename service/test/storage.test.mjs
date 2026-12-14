// The pre-signed links storage.mjs makes, checked offline (signing needs no network).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { S3Client } from '@aws-sdk/client-s3';
import { attachmentDisposition, createStorage, fileKey } from '../src/storage.mjs';

const client = new S3Client({
  region: 'ap-south-1',
  credentials: { accessKeyId: 'AKIATESTTESTTESTTEST', secretAccessKey: 'test-secret-key-test-secret-key-test1234' },
});
const storage = createStorage({ bucket: 'wootz-files-123', region: 'ap-south-1', client });
const FILE = '11111111-1111-4111-8111-111111111111';

const signedHeaders = (url) => new URL(url).searchParams.get('X-Amz-SignedHeaders').split(';');

test('keys stay inside the app folder', () => {
  assert.equal(fileKey('wootz-browser', FILE), `files/wootz-browser/${FILE}/original`);
  for (const app of ['../x', 'A', '', 'a/b', 'x'.repeat(50)]) assert.throws(() => fileKey(app, FILE));
});

test('upload link: create-only, exact type and size, metadata signed in', async () => {
  const { url, headers } = await storage.signedUploadUrl({
    app: 'wootz-browser', fileId: FILE, contentType: 'application/pdf', size: 1234,
    name: 'Bracket Ø10.pdf', uploadedBy: 'a@wootz.work', ttlSeconds: 300,
  });
  const u = new URL(url);
  assert.equal(u.hostname, 'wootz-files-123.s3.ap-south-1.amazonaws.com');
  assert.equal(u.pathname, `/files/wootz-browser/${FILE}/original`);
  assert.equal(u.searchParams.get('X-Amz-Expires'), '300');
  // These must be sent exactly as signed, so the uploader cannot change type or size or overwrite a file.
  for (const h of ['content-type', 'content-length', 'if-none-match', 'host']) assert.ok(signedHeaders(url).includes(h), h);
  assert.equal(u.searchParams.get('x-amz-meta-name'), encodeURIComponent('Bracket Ø10.pdf'));
  assert.equal(u.searchParams.get('x-amz-meta-uploadedby'), 'a@wootz.work');
  assert.deepEqual(headers, { 'Content-Type': 'application/pdf', 'If-None-Match': '*' });
});

test('read link: inline for viewing, 60 seconds, never cached', async () => {
  const url = await storage.signedReadUrl('wootz-browser', FILE, 'original', 60);
  const u = new URL(url);
  assert.equal(u.searchParams.get('X-Amz-Expires'), '60');
  assert.equal(u.searchParams.get('response-content-disposition'), 'inline');
  assert.equal(u.searchParams.get('response-cache-control'), 'private, no-store');
});

test('download link: saves under the file name', async () => {
  const url = await storage.signedReadUrl('wootz-browser', FILE, 'original', 60, { downloadName: 'Bracket Ø10.pdf' });
  const disposition = new URL(url).searchParams.get('response-content-disposition');
  assert.equal(disposition, `attachment; filename="Bracket _10.pdf"; filename*=UTF-8''Bracket%20%C3%9810.pdf`);
});

test('download names cannot break out of the header', () => {
  assert.equal(attachmentDisposition('a"b\\c.pdf'), `attachment; filename="a_b_c.pdf"; filename*=UTF-8''a%22b%5Cc.pdf`);
  assert.equal(attachmentDisposition(''), `attachment; filename="file"; filename*=UTF-8''file`);
});
