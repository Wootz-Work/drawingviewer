import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TokenError, issueToken, verifyToken } from '../src/tokens.mjs';

const masterKey = 'k'.repeat(48);
const now = Date.UTC(2026, 11, 9, 12, 0, 0);

test('a token verifies with its own type and key', () => {
  const { token } = issueToken({ typ: 'ticket', claims: { sub: 'a@wootz.work' }, ttlSeconds: 60, masterKey, now });
  const payload = verifyToken({ token, typ: 'ticket', masterKey, now: now + 1000 });
  assert.equal(payload.sub, 'a@wootz.work');
  assert.equal(payload.typ, 'ticket');
});

test('a ticket is not accepted as a session', () => {
  const { token } = issueToken({ typ: 'ticket', claims: {}, ttlSeconds: 60, masterKey, now });
  assert.throws(() => verifyToken({ token, typ: 'session', masterKey, now }), TokenError);
});

test('an expired token is refused', () => {
  const { token } = issueToken({ typ: 'session', claims: {}, ttlSeconds: 60, masterKey, now });
  assert.throws(() => verifyToken({ token, typ: 'session', masterKey, now: now + 61_000 }), /Expired/);
});

test('a token signed with another key is refused', () => {
  const { token } = issueToken({ typ: 'ticket', claims: {}, ttlSeconds: 60, masterKey, now });
  assert.throws(() => verifyToken({ token, typ: 'ticket', masterKey: 'x'.repeat(48), now }), /Invalid/);
});

test('changing the claims breaks the signature', () => {
  const { token } = issueToken({ typ: 'ticket', claims: { sub: 'a@wootz.work', files: ['1'] }, ttlSeconds: 60, masterKey, now });
  const [v, body, sig] = token.split('.');
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
  claims.sub = 'boss@wootz.work';
  const forged = `${v}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${sig}`;
  assert.throws(() => verifyToken({ token: forged, typ: 'ticket', masterKey, now }), /Invalid/);
});

test('garbage is refused', () => {
  for (const token of [undefined, '', 'abc', 'v1.a', 'v2.a.b', 'v1..', 'x'.repeat(9000)]) {
    assert.throws(() => verifyToken({ token, typ: 'ticket', masterKey, now }), TokenError);
  }
});

test('a short signing key is refused', () => {
  assert.throws(() => issueToken({ typ: 'ticket', claims: {}, ttlSeconds: 60, masterKey: 'short', now }));
});
