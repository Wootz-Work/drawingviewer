import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSite } from '../src/site.mjs';

const root = mkdtempSync(join(tmpdir(), 'site-'));
mkdirSync(join(root, 'vendor'));
writeFileSync(join(root, 'view.html'), '<!DOCTYPE html><p>' + 'x'.repeat(2000));
writeFileSync(join(root, 'vendor', 'lib.mjs'), 'export {}');
writeFileSync(join(root, 'vendor', 'LICENSE'), 'text');
const secret = join(root, '..', `secret-${Date.now()}.mjs`);
writeFileSync(secret, 'nope');
const site = createSite({ root, frameAncestors: 'https://app.example', filesOrigin: 'https://b.s3.example' });

test('serves the page with its security headers', () => {
  const r = site({ method: 'GET', path: '/' });
  assert.equal(r.statusCode, 200);
  assert.match(r.headers['content-security-policy'], /frame-ancestors https:\/\/app\.example/);
  assert.match(r.headers['content-security-policy'], /connect-src 'self' https:\/\/b\.s3\.example/);
  assert.equal(r.headers['cache-control'], 'no-cache');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.match(Buffer.from(r.body, 'base64').toString(), /<!DOCTYPE html>/);
});

test('gzip when asked, 304 on a matching etag', () => {
  const r = site({ method: 'GET', path: '/view.html', headers: { 'accept-encoding': 'gzip' } });
  assert.equal(r.headers['content-encoding'], 'gzip');
  assert.equal(site({ method: 'GET', path: '/view.html', headers: { 'if-none-match': r.headers.etag } }).statusCode, 304);
});

test('vendor files cache long', () => {
  assert.equal(site({ method: 'GET', path: '/vendor/lib.mjs' }).headers['cache-control'], 'public, max-age=604800');
});

test('nothing outside the listed files: traversal, unknown types, other methods', () => {
  assert.equal(site({ method: 'GET', path: `/../${secret.split('/').pop()}` }), null);
  assert.equal(site({ method: 'GET', path: '/vendor/LICENSE' }), null);
  assert.equal(site({ method: 'GET', path: '/vendor/%2e%2e/view.html' }), null);
  assert.equal(site({ method: 'POST', path: '/view.html' }), null);
});

test('no frame ancestors given → the page may not be framed', () => {
  const s = createSite({ root, frameAncestors: '' });
  assert.match(s({ method: 'GET', path: '/' }).headers['content-security-policy'], /frame-ancestors 'none'/);
});
