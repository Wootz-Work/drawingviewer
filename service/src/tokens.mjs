// Signed, expiring tokens (tickets and sessions). Nothing is stored: a token is valid when its HMAC checks out and it
// has not expired. Each token type is signed with its own key derived from the master key, so a ticket can never be
// passed off as a session or the other way round.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

// browse: the longer sign-in kept in a cookie, only for small previews (thumbnails) of the app's files.
export const TOKEN_TYPES = ['ticket', 'session', 'browse'];

export class TokenError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TokenError';
  }
}

const deriveKey = (masterKey, typ) => createHmac('sha256', masterKey).update(`wootz-files:${typ}:v1`).digest();

const sign = (body, masterKey, typ) => createHmac('sha256', deriveKey(masterKey, typ)).update(`v1.${body}`).digest('base64url');

/** A token of type `typ` carrying `claims`, valid for `ttlSeconds`. */
export const issueToken = ({ typ, claims, ttlSeconds, masterKey, now = Date.now() }) => {
  if (!TOKEN_TYPES.includes(typ)) throw new Error(`Unknown token type ${typ}`);
  if (!masterKey || masterKey.length < 32) throw new Error('The signing key is missing or too short');
  const iat = Math.floor(now / 1000);
  const payload = { ...claims, typ, iat, exp: iat + ttlSeconds, jti: randomUUID() };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return { token: `v1.${body}.${sign(body, masterKey, typ)}`, payload };
};

/** The claims of a valid token of type `typ`; throws TokenError otherwise. */
export const verifyToken = ({ token, typ, masterKey, now = Date.now() }) => {
  if (typeof token !== 'string' || token.length > 8192) throw new TokenError('Invalid token');
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') throw new TokenError('Invalid token');
  const [, body, signature] = parts;
  const expected = Buffer.from(sign(body, masterKey, typ));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw new TokenError('Invalid token');
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw new TokenError('Invalid token');
  }
  if (payload.typ !== typ) throw new TokenError('Invalid token');
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= now) throw new TokenError('Expired token');
  return payload;
};
