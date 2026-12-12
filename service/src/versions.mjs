// Reads a drawing's version log as Glide keeps it (All drawings → "Log Dwg Updation"), the same way
// drawing-viewer.html always has. Each entry is one JSON object made by the "Updated Drawing/Update Log" template:
//
//   ,{ "Project": …, "Part Number": …, "Uploaded By": …, "Time Stamp": …, "Version": "v0", "log": "Changes summary: …",
//      "Drawing": "https://…", "Approved By": …, "Approved Time Stamp": …, "dv fileId": "<uuid, newer entries only>" }
//
// Approve appends ", <entry>" to the text, so it is not strict JSON: leading and trailing commas, raw line breaks
// inside text, a missing comma between fields and no surrounding [ ]. Old entries use "Previous Drawing" and "By".
//
// An entry's file is found by its "dv fileId" field (entries written since the secure viewer) or, for older ones, by
// its public link, through the link → file id index the migration fills (see app.mjs, /api/uploads sourceUrl).

const MAX_ENTRIES = 60;
const MAX_TEXT = 600;

// Reads a field by any of several names, ignoring case and punctuation: {Rev: …} = {rev: …} = {"Re-v": …}
const field = (o, ...names) => {
  const keys = Object.keys(o || {});
  for (const n of names) {
    const k = keys.find((x) => x.toLowerCase().replace(/[^a-z]/g, '') === n);
    if (k && o[k] != null && String(o[k]).trim() !== '') return String(o[k]).trim();
  }
  return '';
};

const clip = (s, n = MAX_TEXT) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const revFromUrl = (u) => {
  let s = u;
  try {
    s = decodeURIComponent(u);
  } catch {}
  const m = s.match(/(?:^|[_\-\s/])REV[\s_-]?([A-Za-z0-9]{1,4})(?=[._\-\s?#]|$)/i);
  return m ? `REV${m[1].toUpperCase()}` : '';
};

// "1" → "V1", "v0" → "V0"; anything else (REV2, REVA) as given
export const versionLabel = (raw) => {
  const s = String(raw || '').trim();
  if (/^\d+$/.test(s)) return `V${s}`;
  if (/^v\d+$/i.test(s)) return s.toUpperCase();
  return s;
};

// Sort key from a version label: V3 → 3, REV12 → 12, REVB → 2
const versionKey = (label) => {
  const n = String(label).match(/(\d+)/);
  if (n) return +n[1];
  const l = String(label).replace(/^rev/i, '').match(/[A-Za-z]/);
  return l ? l[0].toUpperCase().charCodeAt(0) - 64 : NaN;
};

// "11/21/2026, 5:33:53 PM" (anything stuck on after it is ignored), or ISO dates
export const parseDate = (s) => {
  if (!s) return NaN;
  const m = String(s).match(/(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)?)?/i);
  if (m) {
    let h = +(m[4] || 0);
    const ap = (m[7] || '').toUpperCase();
    if (ap === 'PM' && h < 12) h += 12;
    if (ap === 'AM' && h === 12) h = 0;
    return Date.UTC(+m[3], +m[1] - 1, +m[2], h, +(m[5] || 0), +(m[6] || 0));
  }
  return Date.parse(String(s).replace(/^(\d{4}-\d\d-\d\d) /, '$1T'));
};

// "vineet.more@wootz.work" → "Vineet More" (also drops anything glued onto the end of the address, e.g. "…workapproved")
const person = (s) => {
  s = String(s || '').trim();
  if (!s.includes('@')) return s;
  return s
    .split('@')[0]
    .split(/[._-]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');
};

// "11/21/2026, 5:36:13 PMapp" → "11/21/2026, 5:36:13 PM" (the template glues a word onto some values)
const cleanStamp = (s) => String(s || '').trim().replace(/(\d|[AP]M)[a-z]+$/, '$1');

// "Changes summary:\n\nDrawing updated (Reason: Internal Update)" → "Drawing updated (Reason: Internal Update)".
// Empty reasons and reasons that are just a row ID are left out.
const cleanNote = (s) =>
  String(s || '')
    .replace(/^\s*changes summary:\s*/i, '')
    .replace(/\s*\(Reason:\s*\)/gi, '')
    .replace(/\s*\(Reason:\s*[A-Za-z0-9_.\-]{16,}\s*\)/g, '')
    .replace(/\n{2,}/g, '\n')
    .trim();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const normEntry = (o) => {
  const url = field(o, 'drawing', 'drawingurl', 'previousdrawing', 'url', 'link', 'file', 'fileurl', 'pdf', 'src');
  const fileId = field(o, 'dvfileid', 'fileid').toLowerCase();
  const approvedByRaw = field(o, 'approvedby', 'approver');
  const approvedAt = cleanStamp(field(o, 'approvedtimestamp', 'approvedat', 'approvedon', 'approveddate', 'approvaltime'));
  return {
    url: /^https?:\/\//i.test(url) ? url : '',
    fileId: UUID.test(fileId) ? fileId : null,
    rev: clip(versionLabel(field(o, 'version', 'versionnumber', 'versionno', 'ver', 'rev', 'revision')) || (url ? revFromUrl(url) : ''), 20),
    uploadedBy: clip(person(field(o, 'uploadedby', 'by', 'uploader', 'author', 'user')), 80),
    uploadedAt: clip(cleanStamp(field(o, 'timestamp', 'uploadedat', 'uploaded', 'date', 'time', 'createdat')), 40),
    approvedBy: clip(person(approvedByRaw), 80),
    approvedAt: clip(approvedAt, 40),
    approved: Boolean(approvedByRaw || approvedAt),
    note: clip(cleanNote(field(o, 'log', 'note', 'notes', 'changes', 'changesummary', 'description', 'comment'))),
  };
};

const tryJSON = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

// Accepts strict JSON, or what a Glide template produces: a leading comma, line breaks inside text, a missing comma
// between fields, trailing commas, and no surrounding [ ].
const parseLoose = (raw) => {
  let t = String(raw).trim();
  let out = '';
  let inStr = false;
  let escp = false;
  for (const ch of t) {
    if (inStr) {
      if (escp) {
        escp = false;
        out += ch;
        continue;
      }
      if (ch === '\\') {
        escp = true;
        out += ch;
        continue;
      }
      if (ch === '"') {
        inStr = false;
        out += ch;
        continue;
      }
      out += ch === '\n' ? '\\n' : ch === '\r' ? '' : ch === '\t' ? '\\t' : ch;
    } else {
      if (ch === '"') inStr = true;
      out += ch;
    }
  }
  t = out
    .replace(/^[\s,]+|[\s,]+$/g, '')
    .replace(/("|\d|true|false|null|\}|\])(\s*\n\s*)(")/g, '$1,$2$3')
    .replace(/\}\s*\{/g, '},{')
    .replace(/,(\s*[}\]])/g, '$1')
    .replace(/,\s*,/g, ',');
  if (!t.startsWith('[')) t = `[${t}]`;
  return JSON.parse(t);
};

/** The entries of a version log (any of the formats above); [] when there is none or it cannot be read. */
export const readLog = (raw) => {
  if (raw == null || String(raw).trim() === '') return [];
  let j = tryJSON(raw);
  if (j == null) {
    try {
      j = parseLoose(raw);
    } catch {
      return [];
    }
  }
  if (typeof j === 'string') j = tryJSON(j) ?? [];
  if (j && !Array.isArray(j) && typeof j === 'object') {
    const inner = j.approved || j.versions || j.data || j.items || j.rows;
    j = Array.isArray(inner) ? inner : [j];
  }
  return (Array.isArray(j) ? j : [])
    .filter((x) => x && typeof x === 'object' && !Array.isArray(x))
    .slice(-MAX_ENTRIES)
    .map(normEntry);
};

/** Oldest first: by version number when every entry has one, else by date when every entry has one, else as given. */
export const sortEntries = (entries) => {
  const all = entries.slice();
  if (all.length > 1) {
    if (all.every((v) => !Number.isNaN(versionKey(v.rev)))) all.sort((a, b) => versionKey(a.rev) - versionKey(b.rev));
    else if (all.every((v) => !Number.isNaN(parseDate(v.uploadedAt || v.approvedAt)))) {
      all.sort((a, b) => parseDate(a.uploadedAt || a.approvedAt) - parseDate(b.uploadedAt || b.approvedAt));
    }
  }
  all.forEach((v, i) => {
    if (!v.rev) v.rev = `V${i}`;
  });
  return all;
};

/** The link as used for the index: trimmed, without its #fragment. */
export const normalizeUrl = (url) => String(url ?? '').trim().split('#')[0];
