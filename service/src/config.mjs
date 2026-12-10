// The secrets from Secrets Manager (read once per container).
//
// The secret is JSON: { "signingKey": "<64+ random chars>", "apps": { "wootz-browser": "<app secret>", ... } }
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

const CACHE_MS = 5 * 60 * 1000; // a newly added app works within 5 minutes, no redeploy
let cached = null;
let cachedAt = 0;

/** { signingKey, apps } from Secrets Manager, cached for 5 minutes. */
export const loadSecrets = async ({ secretArn, region }, client = new SecretsManagerClient({ region })) => {
  if (cached && Date.now() - cachedAt < CACHE_MS) return cached;
  const res = await client.send(new GetSecretValueCommand({ SecretId: secretArn }));
  const parsed = JSON.parse(res.SecretString ?? '{}');
  if (typeof parsed.signingKey !== 'string' || parsed.signingKey.length < 32) {
    throw new Error('The secret has no usable signingKey');
  }
  const apps = Object.fromEntries(
    Object.entries(parsed.apps ?? {}).filter(([, secret]) => typeof secret === 'string' && secret.length >= 32),
  );
  cached = { signingKey: parsed.signingKey, apps };
  cachedAt = Date.now();
  return cached;
};
