// Settings from the Lambda environment (no AWS imports, so tests can use it).
const int = (value, fallback) => {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const readSettings = (env = process.env) => ({
  region: env.AWS_REGION ?? 'ap-south-1',
  bucket: env.FILES_BUCKET,
  secretArn: env.SECRET_ARN,
  publicBaseUrl: (env.PUBLIC_BASE_URL ?? '').replace(/\/+$/, ''),
  allowedEmailDomains: (env.ALLOWED_EMAIL_DOMAINS ?? 'wootz.work')
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean),
  ticketTtlSeconds: int(env.TICKET_TTL_SECONDS, 90),
  sessionTtlSeconds: int(env.SESSION_TTL_SECONDS, 900),
  readUrlTtlSeconds: int(env.READ_URL_TTL_SECONDS, 60),
  uploadUrlTtlSeconds: int(env.UPLOAD_URL_TTL_SECONDS, 300),
  maxUploadBytes: int(env.MAX_UPLOAD_BYTES, 50 * 1024 * 1024),
  maxFilesPerTicket: int(env.MAX_FILES_PER_TICKET, 50),
  browseTtlSeconds: int(env.BROWSE_TTL_SECONDS, 8 * 3600),
  maxThumbBytes: int(env.MAX_THUMB_BYTES, 2 * 1024 * 1024),
});
