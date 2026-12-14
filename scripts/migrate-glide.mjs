// Moves a Glide table's drawings into the file service: the current drawing of every row and every older version in
// its version log. Each file is uploaded once, remembered against the public link it came from (so version logs that
// still hold links find it), and the row's "dv fileId" column is filled with the current drawing's file id.
//
// It can be stopped and run again: links already moved are looked up, not uploaded again, and rows that already have
// a dv fileId are left alone (unless --force).
//
//   GLIDE_TOKEN_FILE=~/.wootz-files/glide-api-token \
//   GLIDE_APP_ID=… GLIDE_TABLE=native-table-… \
//   COL_DRAWING=… COL_UPDATED=… COL_LOG=… COL_DV_FILE_ID=… \
//   FILES_URL=https://… FILES_APP_SECRET="$(tr -d '\n' < ~/.wootz-files/wootz-browser.secret)" \
//   node scripts/migrate-glide.mjs --by you@wootz.work [--dry-run] [--limit 1] [--row <rowID>] [--force]
//
// Column ids are the names Glide's Data Editor → "Show API" gives (not the display names). Secrets come from the
// environment or a file, never from arguments (they would end up in shell history). Two transfers at a time.
import { appendFileSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { readLog } from '../service/src/versions.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const env = (name) => {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing ${name}. See the top of this file.`);
    process.exit(1);
  }
  return v;
};

const DRY = flag('dry-run');
const FORCE = flag('force');
const LIMIT = opt('limit') ? Number(opt('limit')) : Infinity;
const ONLY_ROW = opt('row');
const BY = opt('by');
if (!BY || !/@wootz\.work$/i.test(BY)) {
  console.error('Give --by <your @wootz.work email> (recorded as the uploader of the moved files).');
  process.exit(1);
}
const REPORT = opt('report') ?? `migrate-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`;

const glideToken = readFileSync(env('GLIDE_TOKEN_FILE').replace(/^~/, homedir()), 'utf8').trim();
const APP_ID = env('GLIDE_APP_ID');
const TABLE = env('GLIDE_TABLE');
const COL = { drawing: env('COL_DRAWING'), updated: env('COL_UPDATED'), log: env('COL_LOG'), dv: env('COL_DV_FILE_ID') };
const FILES = env('FILES_URL').replace(/\/+$/, '');
const SECRET = env('FILES_APP_SECRET');

// Only links from where Glide keeps files are fetched (anything else is listed in the report, not touched).
const ALLOWED_HOSTS = [/^storage\.googleapis\.com$/, /\.imgix\.net$/, /^firebasestorage\.googleapis\.com$/, /(^|\.)glideapps\.com$/, /(^|\.)glideapp\.io$/];
const MAX_BYTES = 50 * 1024 * 1024;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const report = (entry) => appendFileSync(REPORT, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);

// ── Glide API ────────────────────────────────────────────────────────────────
const glide = async (fn, body) => {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`https://api.glideapp.io/api/function/${fn}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${glideToken}` },
      body: JSON.stringify({ appID: APP_ID, ...body }),
    });
    if (res.ok) return res.json();
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      await sleep(2000 * attempt);
      continue;
    }
    throw new Error(`Glide ${fn}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  }
};

const readRows = async () => {
  const rows = [];
  let startAt;
  do {
    const [result] = await glide('queryTables', { queries: [{ tableName: TABLE, utc: true, ...(startAt ? { startAt } : {}) }] });
    rows.push(...(result.rows ?? []));
    startAt = result.next;
  } while (startAt);
  return rows;
};

const setDvFileIds = async (updates) => {
  for (let i = 0; i < updates.length; i += 100) {
    const mutations = updates.slice(i, i + 100).map(({ rowId, fileId }) => ({
      kind: 'set-columns-in-row',
      tableName: TABLE,
      columnValues: { [COL.dv]: fileId },
      rowID: rowId,
    }));
    await glide('mutateTables', { mutations });
  }
};

// ── file service ─────────────────────────────────────────────────────────────
const files = async (path, body) => {
  const res = await fetch(`${FILES}/api/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}` },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path}: ${res.status} ${data.error ?? ''} ${data.message ?? ''}`.trim());
  return data;
};

const lookup = async (urls) => {
  const found = {};
  for (let i = 0; i < urls.length; i += 200) Object.assign(found, (await files('files/lookup', { urls: urls.slice(i, i + 200) })).found);
  return found;
};

const EXT_OF_TYPE = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const sniff = (b) => {
  if (b.subarray(0, 1024).toString('latin1').includes('%PDF-')) return 'pdf';
  if (b[0] === 0x89 && b[1] === 0x50) return 'png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'jpg';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (b.subarray(0, 3).toString('latin1') === 'GIF') return 'gif';
  return null;
};

/** A file name with the extension its bytes really have. */
const nameFor = (url, bytes, contentType) => {
  let base = 'drawing';
  try {
    base = decodeURIComponent(new URL(url).pathname.split('/').pop() || 'drawing');
  } catch {}
  const ext = sniff(bytes) ?? EXT_OF_TYPE[contentType?.split(';')[0]] ?? null;
  if (!ext) return null;
  base = base.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').slice(0, 180);
  return /\.[a-z0-9]{2,5}$/i.test(base) && base.toLowerCase().endsWith(`.${ext}`) ? base : `${base.replace(/\.[a-z0-9]{2,5}$/i, '')}.${ext}`;
};

const moveOne = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`download ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length === 0 || bytes.length > MAX_BYTES) throw new Error(`size ${bytes.length}`);
  const name = nameFor(url, bytes, res.headers.get('content-type'));
  if (!name) throw new Error('not a PDF or image');
  const start = await files('uploads', { fileName: name, size: bytes.length, uploadedBy: BY, sourceUrl: url });
  const put = await fetch(start.uploadUrl, { method: 'PUT', headers: start.headers, body: bytes });
  if (!put.ok) throw new Error(`upload ${put.status} ${(await put.text()).slice(0, 200)}`);
  const done = await files('uploads/complete', { fileId: start.fileId });
  return { fileId: done.fileId, name, size: bytes.length };
};

// ── run ──────────────────────────────────────────────────────────────────────
const allowed = (url) => {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && ALLOWED_HOSTS.some((h) => h.test(u.hostname));
  } catch {
    return false;
  }
};
const text = (v) => (v == null ? '' : String(v).trim());

console.log(`Reading ${TABLE}…`);
let rows = await readRows();
console.log(`${rows.length} rows`);
if (ONLY_ROW) rows = rows.filter((r) => r.$rowID === ONLY_ROW);

const work = [];
for (const r of rows) {
  if (work.length >= LIMIT) break;
  const current = text(r[COL.updated]) || text(r[COL.drawing]);
  const logUrls = readLog(r[COL.log]).map((e) => e.url);
  const urls = [...new Set([text(r[COL.drawing]), text(r[COL.updated]), ...logUrls].filter((u) => /^https?:\/\//i.test(u)))];
  if (!current && urls.length === 0) continue;
  work.push({ rowId: r.$rowID, current, urls, hasDv: Boolean(text(r[COL.dv])) });
}
const allUrls = [...new Set(work.flatMap((w) => w.urls))];
const skipped = allUrls.filter((u) => !allowed(u));
const found = await lookup(allUrls.filter(allowed));
const toMove = allUrls.filter((u) => allowed(u) && !found[u]);
console.log(`${work.length} rows with drawings · ${allUrls.length} links · ${Object.values(found).filter(Boolean).length} already moved · ${toMove.length} to move · ${skipped.length} skipped (other sites)`);
for (const u of skipped.slice(0, 10)) console.log(`  skipped: ${new URL(u).hostname}`);
if (DRY) {
  console.log('Dry run: nothing uploaded, nothing written to Glide.');
  process.exit(0);
}

// Two at a time (this laptop), in order.
let done = 0;
let failed = 0;
const queue = toMove.slice();
const worker = async () => {
  while (queue.length) {
    const url = queue.shift();
    try {
      const moved = await moveOne(url);
      found[url] = moved.fileId;
      done++;
      report({ event: 'moved', url, ...moved });
    } catch (error) {
      failed++;
      report({ event: 'failed', url, error: error.message });
      console.log(`  failed: ${error.message}`);
    }
    if ((done + failed) % 25 === 0) console.log(`  ${done + failed}/${toMove.length} (${failed} failed)`);
  }
};
await Promise.all([worker(), worker()]);
console.log(`Moved ${done}, failed ${failed}.`);

const updates = work
  .filter((w) => (FORCE || !w.hasDv) && w.current && found[w.current])
  .map((w) => ({ rowId: w.rowId, fileId: found[w.current] }));
console.log(`Writing dv fileId on ${updates.length} rows…`);
await setDvFileIds(updates);
for (const u of updates) report({ event: 'row', ...u });
console.log(`Done. Report: ${REPORT}`);
