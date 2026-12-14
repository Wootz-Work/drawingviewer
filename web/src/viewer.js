// The file viewer shown in the app's Web Embed.
//
// Opened as /view.html#t=<ticket>. The ticket (from the app, valid ~90 s) is exchanged for a short session; for each
// file the session gets a link valid 60 s, the bytes are fetched in the background and drawn on canvases exactly as
// they are. Nothing is stored in the browser and no file link is shown.
//
// When the app sent the drawing's version log, the session lists the versions and this page works like
// drawing-viewer.html: version picker, "Compare with …" (side by side or swipe), the change notes of the versions
// compared, and the version history panel (uploaded / approved by, change log). Zoom (buttons, Ctrl/⌘ + wheel,
// pinch), fit width / whole page, full screen and Download (when allowed) are kept; "open in a new tab" is not.

const PDFJS_BASE = new URL('./vendor/pdfjs/', import.meta.url).href;
const MAX_PIXELS = 12e6; // per canvas, however far you zoom in (phones run out of memory beyond that)

const MESSAGES = {
  no_ticket: 'Open this file from the app.',
  ticket_expired: 'This link has expired. Open the file again from the app.',
  bad_ticket: 'This link is not valid. Open the file again from the app.',
  session_expired: 'This view has expired. Open the file again from the app.',
  bad_session: 'This view has expired. Open the file again from the app.',
  preview_not_ready: 'The preview of this file is still being prepared. Try again in a minute.',
  not_viewable: 'This type of file cannot be shown here.',
  file_blocked: 'This file is not available.',
  file_not_found: 'This file no longer exists.',
  file_not_ready: 'This file is not available yet.',
  file_not_in_session: 'Open this file from the app.',
  download_not_allowed: 'Downloading this file is not allowed.',
  no_files: 'This drawing is not in the secure viewer yet.',
  bad_file_id: 'This drawing is not in the secure viewer yet.',
  bad_email: 'The app did not send your sign-in email to the viewer. Please tell the app team (Call API email setting).',
  user_not_allowed: 'Your account cannot open files here.',
  unauthorized: 'The secure viewer is not set up for this app yet.',
  network: 'No connection. Check the internet and open the file again.',
};

// ── helpers ──────────────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const el = (tag, cls, html) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
};
const canvasOf = (w, h) => {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
};

class ViewerError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
}
const messageOf = (error) => MESSAGES[error?.code] ?? 'The file could not be shown. Open it again from the app.';

const ICONS = {
  compare: '<rect x="3" y="4" width="8" height="16" rx="1.5"/><rect x="13" y="4" width="8" height="16" rx="1.5"/>',
  zin: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3M11 8v6M8 11h6"/>',
  zout: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3M8 11h6"/>',
  fit: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 9h10v6H7z"/>',
  full: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  unfull: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
  dots: '<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  dl: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/>',
};
const ic = (n) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONS[n]}</svg>`;

// "11/21/2026, 5:33:53 PM" or ISO → a short local label ("Today, 5:33 pm", "21 Nov")
const parseDate = (s) => {
  if (!s) return NaN;
  const m = String(s).match(/(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)?)?/i);
  if (m) {
    let h = +(m[4] || 0);
    const ap = (m[7] || '').toUpperCase();
    if (ap === 'PM' && h < 12) h += 12;
    if (ap === 'AM' && h === 12) h = 0;
    return new Date(+m[3], +m[1] - 1, +m[2], h, +(m[5] || 0), +(m[6] || 0)).getTime();
  }
  return Date.parse(String(s).replace(/^(\d{4}-\d\d-\d\d) /, '$1T'));
};
const niceDate = (s) => {
  const t = parseDate(s);
  if (Number.isNaN(t)) return s || '';
  const d = new Date(t);
  const now = new Date();
  const day =
    d.toDateString() === now.toDateString()
      ? 'Today'
      : d.toLocaleDateString([], { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
  return /\d:\d/.test(s) ? `${day}, ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).toLowerCase()}` : day;
};

// ── state (memory only) ──────────────────────────────────────────────────────
const S = {
  session: null,
  email: '',
  canDownload: false,
  plain: false, // files without a version log: a file picker, no compare / history
  V: [], // viewable versions, oldest first: { rev, fileId, name, current, approved, uploadedBy, … }
  history: [], // every log entry, newest first (some without a file)
  legacy: false,
  CUR: 0,
  view: 0,
  base: null, // index compared against, or null
  mode: 'side',
  zoom: 1,
  swipe: 50,
  drawer: false,
  fit: true,
};
const label = (i) => S.V[i].rev + (i === S.CUR && !S.plain && S.V[i].rev !== 'Current' ? ' (current)' : '');
const uploadedLine = (v) =>
  v.uploadedAt || v.uploadedBy ? `Uploaded${v.uploadedAt ? ` ${esc(niceDate(v.uploadedAt))}` : ''}${v.uploadedBy ? ` by ${esc(v.uploadedBy)}` : ''}` : '';

const api = async (path, body) => {
  let res;
  try {
    res = await fetch(`/api/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin', // /api/session leaves the preview cookie (thumbnails)
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
  } catch {
    throw new ViewerError('network', 'No connection');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ViewerError(data.error ?? `http_${res.status}`, data.message);
  return data;
};

const fetchBytes = async (url) => {
  const res = await fetch(url, { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
  if (!res.ok) throw new ViewerError('download_failed', `HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
};

let pdfjsPromise = null;
const loadPdfjs = () => {
  pdfjsPromise ??= import(`${PDFJS_BASE}pdf.min.mjs`).then((lib) => {
    lib.GlobalWorkerOptions.workerSrc = `${PDFJS_BASE}pdf.worker.min.mjs`;
    return lib;
  });
  return pdfjsPromise;
};

// ── loading files ────────────────────────────────────────────────────────────
const docCache = new Map(); // fileId → Promise<{ type: 'pdf', pdf, pages } | { type: 'image', img, pages: 1, w, h }>
const loadDoc = (v) => {
  if (!docCache.has(v.fileId)) {
    const p = (async () => {
      const lib = loadPdfjs().catch(() => null); // fetch the library and the file together
      const { url, contentType } = await api('files/url', { session: S.session, fileId: v.fileId });
      const bytes = await fetchBytes(url);
      if (contentType === 'application/pdf') {
        const pdfjs = await lib;
        if (!pdfjs) throw new ViewerError('pdf_library');
        const pdf = await pdfjs.getDocument({
          data: bytes,
          cMapUrl: `${PDFJS_BASE}cmaps/`,
          cMapPacked: true,
          standardFontDataUrl: `${PDFJS_BASE}standard_fonts/`,
          wasmUrl: `${PDFJS_BASE}wasm/`,
          iccUrl: `${PDFJS_BASE}iccs/`,
          enableXfa: false,
        }).promise;
        return { type: 'pdf', pdf, pages: pdf.numPages };
      }
      if (contentType.startsWith('image/')) {
        const img = await createImageBitmap(new Blob([bytes], { type: contentType }));
        return { type: 'image', img, pages: 1, w: img.width, h: img.height };
      }
      throw new ViewerError('not_viewable');
    })();
    docCache.set(v.fileId, p);
    p.catch(() => docCache.delete(v.fileId));
  }
  return docCache.get(v.fileId);
};

const pageAspect = async (doc, n = 1) => {
  if (doc.type === 'image') return doc.h / doc.w;
  const vp = (await doc.pdf.getPage(n)).getViewport({ scale: 1 });
  return vp.height / vp.width;
};
const capRatio = (w, h, ratio) => Math.max(0.25, Math.min(ratio, Math.sqrt(MAX_PIXELS / Math.max(1, w * h))));

// Renders page n at a CSS width; returns a white-backed canvas at device resolution.
const renderPage = async (doc, n, cssW) => {
  if (n > doc.pages) return null;
  let ratio = Math.min(window.devicePixelRatio || 1, 2);
  if (doc.type === 'image') {
    const cssH = (cssW * doc.h) / doc.w;
    ratio = capRatio(cssW, cssH, ratio);
    const c = canvasOf(cssW * ratio, cssH * ratio);
    const ctx = c.getContext('2d', { alpha: false });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(doc.img, 0, 0, c.width, c.height);
    return { canvas: c, w: cssW, h: cssH };
  }
  const page = await doc.pdf.getPage(n);
  const base = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: cssW / base.width });
  ratio = capRatio(vp.width, vp.height, ratio);
  const c = canvasOf(vp.width * ratio, vp.height * ratio);
  const ctx = c.getContext('2d', { alpha: false });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvas: c, canvasContext: ctx, viewport: vp, transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : null }).promise;
  return { canvas: c, w: vp.width, h: vp.height };
};

// ── toolbar ──────────────────────────────────────────────────────────────────
const fullEnabled = () => Boolean(document.fullscreenEnabled || document.webkitFullscreenEnabled);
const isFull = () => Boolean(document.fullscreenElement || document.webkitFullscreenElement);

const renderBar = () => {
  const { V } = S;
  const last = V.length - 1;
  const multi = V.length > 1 && !S.plain;
  const opts = (sel, min, max) =>
    V.map((v, i) => (i >= min && i <= max ? `<option value="${i}" ${i === sel ? 'selected' : ''}>${esc(label(i))}</option>` : ''))
      .reverse()
      .join('');
  let picker;
  if (V.length < 2) picker = `<span class="name">${esc(V[0].name || V[0].rev)}</span>`;
  else if (S.plain) picker = `<span class="sel"><select id="verSel" aria-label="File">${V.map((v, i) => `<option value="${i}" ${i === S.view ? 'selected' : ''}>${esc(v.rev)}</option>`).join('')}</select></span>`;
  else picker = `<span class="sel"><select id="verSel" aria-label="Version">${opts(S.view, 0, last)}</select></span>`;
  const full = isFull();
  const tools = `<span class="spacer"></span>
    <span class="who hide-sm">${esc(S.email)}</span>
    <span class="tools">
      <button class="icon-btn" data-z="out" aria-label="Zoom out" title="Zoom out">${ic('zout')}</button>
      <button class="icon-btn pct" data-z="width" title="Fit to width" id="pct">${Math.round(S.zoom * 100)}%</button>
      <button class="icon-btn" data-z="in" aria-label="Zoom in" title="Zoom in">${ic('zin')}</button>
      <button class="icon-btn" data-z="page" aria-label="Fit whole page" title="Fit whole page">${ic('fit')}</button>
      ${fullEnabled() ? `<button class="icon-btn" data-act="fullscreen" aria-label="${full ? 'Exit full screen' : 'Full screen'}" title="${full ? 'Exit full screen (Esc)' : 'Full screen'}">${ic(full ? 'unfull' : 'full')}</button>` : ''}
      ${!S.plain && S.history.length > 1 ? `<button class="icon-btn" data-act="history" aria-label="Version history" title="Version history" aria-pressed="${S.drawer}">${ic('history')}<span class="badge">${S.history.length}</span></button>` : ''}
      ${
        S.canDownload
          ? `<span class="menuwrap"><button class="icon-btn" data-act="more" aria-haspopup="menu" aria-expanded="false" aria-label="More" title="More">${ic('dots')}</button>
        <div class="menu" id="more" role="menu" hidden>
          <button role="menuitem" data-act="download">${ic('dl')}Download${S.plain ? '' : ` ${esc(V[S.view].rev)}`}</button>
        </div></span>`
          : ''
      }
    </span>`;
  const bar = $('bar');
  if (S.base === null) {
    const prev = S.view > 0 ? V[S.view - 1] : null;
    const cmpLabel = prev
      ? `Compare with ${esc(prev.rev)}${!V[S.view].approved && prev.approved ? '<span class="hide-sm faint">, last approved</span>' : ''}`
      : 'Compare versions';
    bar.innerHTML = `${picker}${multi ? `<button class="btn" data-act="compare">${ic('compare')}${cmpLabel}</button>` : ''}${tools}`;
  } else {
    bar.innerHTML = `<span class="sel"><select id="verSel" aria-label="Version">${opts(S.view, 1, last)}</select></span>
      <span class="vs">vs</span>
      <span class="sel"><select id="baseSel" aria-label="Compare with">${opts(S.base, 0, S.view - 1)}</select></span>
      <span class="seg" role="group" aria-label="Compare mode">
        ${[['side', 'Side by side'], ['swipe', 'Swipe']].map(([k, l]) => `<button data-mode="${k}" aria-pressed="${S.mode === k}">${l}</button>`).join('')}
      </span>
      <button class="btn" data-act="done">Done</button>${tools}`;
  }
  renderSub();
};

const renderSub = () => {
  const sub = $('sub');
  const { V } = S;
  if (S.base === null) {
    if (!S.plain && S.view !== S.CUR) {
      sub.hidden = false;
      sub.innerHTML = `<span>You’re viewing ${esc(V[S.view].rev)}, an older version.</span><button class="lnk" data-act="latest">View current drawing</button>`;
    } else {
      sub.hidden = true;
      sub.innerHTML = '';
    }
    return;
  }
  const notes = [];
  for (let i = S.base + 1; i <= S.view; i++) if (V[i].note) notes.push(`<span class="n"><b>${esc(V[i].rev)}</b>${esc(V[i].note)}</span>`);
  const legend = S.mode === 'swipe' ? `<span>Drag the handle to wipe between ${esc(V[S.base].rev)} and ${esc(V[S.view].rev)}.</span>` : '';
  sub.hidden = !notes.length && !legend;
  sub.innerHTML = `${notes.length ? `<div class="notes">${notes.join('')}</div>` : ''}${legend}`;
};

// ── history drawer ───────────────────────────────────────────────────────────
const renderDrawer = () => {
  const d = $('drawer');
  d.classList.toggle('open', S.drawer);
  if (!S.drawer) return;
  const items = S.history
    .map((v) => {
      const i = S.V.indexOf(v);
      const up = uploadedLine(v);
      const appr =
        v.approved && (v.approvedBy || v.approvedAt)
          ? `Approved${v.approvedAt ? ` ${esc(niceDate(v.approvedAt))}` : ''}${v.approvedBy ? ` by ${esc(v.approvedBy)}` : ''}`
          : '';
      const acts =
        i < 0
          ? '<span class="faint small">This version’s file is not in the secure viewer</span>'
          : `${i === S.view && S.base === null ? '<span class="faint small">Viewing</span>' : `<button class="lnk" data-view="${i}">View</button>`}
           ${i > 0 ? `<button class="lnk" data-cmp="${i}">Compare with ${esc(S.V[i - 1].rev)}</button>` : ''}`;
      return `<div class="ver ${i === S.view ? 'viewing' : ''}">
        <div class="vh"><span class="tag">${esc(v.rev)}</span>${v.current && v.rev !== 'Current' ? '<span class="muted small">Current</span>' : ''}</div>
        ${up ? `<div class="up">${up}</div>` : ''}${appr ? `<div class="up">${appr}</div>` : ''}
        ${v.note ? `<p>${esc(v.note)}</p>` : ''}
        <div class="acts">${acts}</div></div>`;
    })
    .join('');
  d.innerHTML = `<div class="dhead">Version history<span class="spacer"></span><button class="icon-btn" data-act="history" aria-label="Close">${ic('x')}</button></div>
    <div class="dbody"><div class="dsec">${S.history.length} version${S.history.length === 1 ? '' : 's'}${S.legacy ? ', from before approvals were recorded' : ''}</div>${items}</div>`;
};

// ── drawing ──────────────────────────────────────────────────────────────────
const viewer = $('viewer');
const scroll = el('div', 'scroll');
const pages = el('div', 'pages');
scroll.append(pages);
let rendered = 0;
let drawToken = 0;
let renderTimer = null;
let fitWidth = 0;
let fitHeight = 0;
let lazyObs = null;
const paneW = () => Math.max(200, scroll.clientWidth - 32);
const paneH = () => Math.max(200, scroll.clientHeight - 32);

const busy = (on, text = 'Rendering…') => {
  let b = viewer.querySelector('.busy');
  if (on && !b) {
    b = el('div', 'busy');
    viewer.append(b);
  }
  if (on) b.textContent = text;
  if (!on && b) b.remove();
};
let flashTimer;
const flash = (text) => {
  busy(true, text);
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => busy(false), 3500);
};

const showMessage = (text) => {
  rendered = 0;
  viewer.replaceChildren(el('div', 'empty', esc(text)));
};

const pageBox = (r) => {
  const box = el('div', 'page');
  box.style.width = `${r.w}px`;
  box.style.height = `${r.h}px`;
  r.canvas.style.width = `${r.w}px`;
  r.canvas.style.height = `${r.h}px`;
  box.append(r.canvas);
  return box;
};
const missingBox = (w, h, rev, p) => {
  const box = el('div', 'page missing', `No page ${p} in ${esc(rev)}`);
  box.style.width = `${w}px`;
  box.style.height = `${h}px`;
  return box;
};
const swipeBox = (a, b, revA, revB) => {
  const ref = b || a;
  const h = Math.max(a ? a.h : 0, b ? b.h : 0);
  const box = el('div', 'page swipe');
  box.style.width = `${ref.w}px`;
  box.style.height = `${h}px`;
  if (a) {
    a.canvas.style.width = `${a.w}px`;
    a.canvas.style.height = `${a.h}px`;
    box.append(a.canvas);
  }
  if (b) {
    b.canvas.classList.add('top');
    b.canvas.style.width = `${b.w}px`;
    b.canvas.style.height = `${b.h}px`;
    b.canvas.style.clipPath = `inset(0 0 0 ${S.swipe}%)`;
    box.append(b.canvas);
  }
  const ta = el('span', 'stag', esc(revA));
  ta.style.left = '10px';
  const tb = el('span', 'stag', esc(revB));
  tb.style.right = '10px';
  const hd = el('div', 'handle');
  hd.style.left = `${S.swipe}%`;
  hd.tabIndex = 0;
  hd.setAttribute('role', 'slider');
  hd.setAttribute('aria-label', 'Swipe position');
  hd.setAttribute('aria-valuemin', '0');
  hd.setAttribute('aria-valuemax', '100');
  hd.setAttribute('aria-valuenow', String(Math.round(S.swipe)));
  box.append(ta, tb, hd);
  return box;
};
const setSwipe = (p) => {
  S.swipe = Math.max(0, Math.min(100, p));
  pages.querySelectorAll('.swipe').forEach((box) => {
    const top = box.querySelector('canvas.top');
    if (top) top.style.clipPath = `inset(0 0 0 ${S.swipe}%)`;
    const hd = box.querySelector('.handle');
    hd.style.left = `${S.swipe}%`;
    hd.setAttribute('aria-valuenow', String(Math.round(S.swipe)));
  });
};
const bindSwipe = () => {
  pages.querySelectorAll('.swipe:not([data-bound])').forEach((box) => {
    box.dataset.bound = '1';
    const move = (e) => {
      const r = box.getBoundingClientRect();
      setSwipe(((e.clientX - r.left) / r.width) * 100);
    };
    box.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      box.setPointerCapture(e.pointerId);
      move(e);
      const mv = (ev) => move(ev);
      const up = () => {
        box.removeEventListener('pointermove', mv);
        box.removeEventListener('pointerup', up);
      };
      box.addEventListener('pointermove', mv);
      box.addEventListener('pointerup', up);
    });
    box.querySelector('.handle').addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') {
        setSwipe(S.swipe - 5);
        e.preventDefault();
      }
      if (e.key === 'ArrowRight') {
        setSwipe(S.swipe + 5);
        e.preventDefault();
      }
    });
  });
};

const draw = async () => {
  const token = ++drawToken;
  const vView = S.V[S.view];
  const vBase = S.base !== null ? S.V[S.base] : null;
  busy(true, rendered ? 'Rendering…' : 'Loading drawing…');
  let dView;
  let dBase = null;
  try {
    [dView, dBase] = await Promise.all([loadDoc(vView), vBase ? loadDoc(vBase) : null]);
  } catch (error) {
    if (token !== drawToken) return;
    busy(false);
    console.warn(error);
    showMessage(messageOf(error));
    return;
  }
  if (token !== drawToken) return;
  if (!viewer.contains(scroll)) viewer.replaceChildren(scroll);

  const n = vBase ? Math.max(dView.pages, dBase.pages) : dView.pages;
  const side = Boolean(vBase) && S.mode === 'side';
  const w = side ? ((paneW() - 16) / 2) * S.zoom : paneW() * S.zoom;
  const build = async (p) => {
    if (!vBase) return pageBox(await renderPage(dView, p, w));
    const [a, b] = await Promise.all([renderPage(dBase, p, w), renderPage(dView, p, w)]);
    if (side) {
      const row = el('div', 'row');
      [
        [a, vBase],
        [b, vView],
      ].forEach(([r, v]) => {
        const cell = el('div', 'cell');
        if (p === 1) cell.append(el('div', 'cap', `<span class="tag">${esc(v.rev)}</span>${esc(niceDate(v.approvedAt || v.uploadedAt))}`));
        cell.append(r ? pageBox(r) : missingBox(w, (a || b).h, v.rev, p));
        row.append(cell);
      });
      return row;
    }
    return swipeBox(a, b, vBase.rev, vView.rev);
  };
  let firstEl;
  try {
    firstEl = await build(1);
  } catch (error) {
    if (token === drawToken) {
      busy(false);
      console.warn(error);
      showMessage(messageOf(error));
    }
    return;
  }
  if (token !== drawToken) return;
  const out = [firstEl];
  // Later pages: a placeholder the size of page 1, rendered only when it scrolls near the view
  lazyObs?.disconnect();
  if (n > 1) {
    lazyObs = new IntersectionObserver(
      (entries) =>
        entries.forEach(async (e) => {
          if (!e.isIntersecting) return;
          const slot = e.target;
          lazyObs.unobserve(slot);
          const real = await build(+slot.dataset.page).catch(() => null);
          if (real && token === drawToken && slot.isConnected) {
            slot.replaceWith(real);
            bindSwipe();
          }
        }),
      { root: scroll, rootMargin: '600px 0px' },
    );
    for (let p = 2; p <= n; p++) {
      const slot = el('div', 'page lazy');
      slot.dataset.page = String(p);
      out.push(slot);
    }
  }
  pages.replaceChildren(...out);
  pages.style.zoom = '';
  const firstBox = out[0].classList.contains('page') ? out[0] : out[0].querySelector('.page');
  out.slice(1).forEach((slot) => {
    slot.style.width = `${side ? out[0].offsetWidth : (firstBox || out[0]).offsetWidth}px`;
    slot.style.height = `${(firstBox || out[0]).offsetHeight}px`;
    lazyObs.observe(slot);
  });
  rendered = S.zoom;
  fitWidth = paneW();
  busy(false);
  bindSwipe();
};

// ── zoom ─────────────────────────────────────────────────────────────────────
const setZoom = (next, cx = scroll.clientWidth / 2, cy = scroll.clientHeight / 2, keepFit = false) => {
  S.fit = keepFit;
  next = Math.min(6, Math.max(0.2, next));
  const pct = $('pct');
  if (pct) pct.textContent = `${Math.round(next * 100)}%`;
  if (!rendered) {
    S.zoom = next;
    return;
  }
  const x = scroll.scrollLeft + cx;
  const y = scroll.scrollTop + cy;
  const f = next / S.zoom;
  S.zoom = next;
  pages.style.zoom = String(S.zoom / rendered);
  scroll.scrollLeft = x * f - cx;
  scroll.scrollTop = y * f - cy;
  clearTimeout(renderTimer);
  renderTimer = setTimeout(async () => {
    const l = scroll.scrollLeft;
    const t = scroll.scrollTop;
    await draw();
    scroll.scrollLeft = l;
    scroll.scrollTop = t;
  }, 180);
};
const fitPage = async () => {
  try {
    const d = await loadDoc(S.V[S.view]);
    const aspect = await pageAspect(d);
    const perW = S.base !== null && S.mode === 'side' ? (paneW() - 16) / 2 : paneW();
    return Math.min(1, paneH() / (perW * aspect));
  } catch {
    return 1;
  }
};

scroll.addEventListener(
  'wheel',
  (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const r = scroll.getBoundingClientRect();
    const step = Math.max(-25, Math.min(25, e.deltaY));
    setZoom(S.zoom * Math.exp(-step * 0.01), e.clientX - r.left, e.clientY - r.top);
  },
  { passive: false },
);
let gestureStart = 1;
scroll.addEventListener('gesturestart', (e) => {
  e.preventDefault();
  gestureStart = S.zoom;
});
scroll.addEventListener('gesturechange', (e) => {
  e.preventDefault();
  const r = scroll.getBoundingClientRect();
  setZoom(gestureStart * e.scale, e.clientX - r.left, e.clientY - r.top);
});
let pinch = null;
const spread = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
scroll.addEventListener(
  'touchstart',
  (e) => {
    if (e.touches.length === 2) pinch = { d: spread(e.touches) || 1, z: S.zoom };
  },
  { passive: true },
);
scroll.addEventListener(
  'touchmove',
  (e) => {
    if (!pinch || e.touches.length !== 2) return;
    e.preventDefault();
    const r = scroll.getBoundingClientRect();
    setZoom(
      (pinch.z * spread(e.touches)) / pinch.d,
      (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left,
      (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top,
    );
  },
  { passive: false },
);
scroll.addEventListener('touchend', () => {
  pinch = null;
});
let resizeTimer = null;
new ResizeObserver(() => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(async () => {
    if (!rendered) return;
    if (S.fit) {
      if (Math.abs(paneW() - fitWidth) > 4 || Math.abs(paneH() - fitHeight) > 4) {
        fitHeight = paneH();
        setZoom(await fitPage(), undefined, undefined, true);
      }
    } else if (Math.abs(paneW() - fitWidth) > 4) setZoom(S.zoom);
  }, 120);
}).observe(scroll);

// ── actions ──────────────────────────────────────────────────────────────────
const refresh = async (refit) => {
  renderBar();
  renderDrawer();
  if (refit) {
    S.fit = true;
    fitHeight = paneH();
    S.zoom = await fitPage();
    const p = $('pct');
    if (p) p.textContent = `${Math.round(S.zoom * 100)}%`;
  }
  await draw();
};
const startCompare = (i) => {
  S.view = i === undefined ? (S.view > 0 ? S.view : S.V.length - 1) : i;
  S.base = S.view - 1;
  refresh(true);
};

// Download (⋯ menu, only when the app allowed it): /api/files/download checks again, logs it, gives a 60-second link.
const safeName = (name) => String(name || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_');
let downloading = false;
const download = async (v) => {
  if (!S.canDownload || downloading) return;
  downloading = true;
  busy(true, 'Preparing download…');
  try {
    const { url, name, contentType } = await api('files/download', { session: S.session, fileId: v.fileId });
    const bytes = await fetchBytes(url);
    const href = URL.createObjectURL(new Blob([bytes], { type: contentType || 'application/octet-stream' }));
    const a = document.createElement('a');
    a.href = href;
    a.download = safeName(name);
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 10_000);
    busy(false);
  } catch (error) {
    console.warn(error);
    flash(MESSAGES[error?.code] ?? 'The download did not work. Open the file again from the app and retry.');
  } finally {
    downloading = false;
  }
};

const toggleFull = async () => {
  try {
    if (isFull()) await (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    else {
      const root = document.documentElement;
      await (root.requestFullscreen || root.webkitRequestFullscreen).call(root);
    }
  } catch (error) {
    console.warn(error);
    flash('Full screen is not available here.');
  }
};
const onFullChange = async () => {
  renderBar();
  await new Promise((r) => setTimeout(r, 80)); // let the layout settle
  fitHeight = paneH();
  S.zoom = await fitPage();
  await draw();
  const p = $('pct');
  if (p) p.textContent = `${Math.round(S.zoom * 100)}%`;
};
document.addEventListener('fullscreenchange', onFullChange);
document.addEventListener('webkitfullscreenchange', onFullChange);

document.addEventListener('click', (e) => {
  const menu = $('more');
  if (menu && !e.target.closest('.menuwrap')) menu.hidden = true;
  const t = e.target.closest('button');
  if (!t || !S.V.length) return;
  const a = t.dataset.act;
  if (a === 'compare') startCompare();
  else if (a === 'done') {
    S.base = null;
    refresh(true);
  } else if (a === 'latest') {
    S.view = S.CUR;
    refresh(true);
  } else if (a === 'history') {
    S.drawer = !S.drawer;
    renderBar();
    renderDrawer();
  } else if (a === 'fullscreen') toggleFull();
  else if (a === 'download') {
    $('more').hidden = true;
    download(S.V[S.view]);
  } else if (a === 'more') {
    const m = $('more');
    m.hidden = !m.hidden;
    t.setAttribute('aria-expanded', String(!m.hidden));
  } else if (t.dataset.mode) {
    S.mode = t.dataset.mode;
    refresh(true);
  } else if (t.dataset.z) {
    const z = t.dataset.z;
    if (z === 'in') setZoom(S.zoom * 1.25);
    else if (z === 'out') setZoom(S.zoom / 1.25);
    else if (z === 'width') setZoom(1);
    else
      fitPage().then((f) => {
        fitHeight = paneH();
        setZoom(f, undefined, undefined, true);
      });
  } else if (t.dataset.view !== undefined) {
    S.view = +t.dataset.view;
    S.base = null;
    refresh(true);
  } else if (t.dataset.cmp !== undefined) startCompare(+t.dataset.cmp);
});
document.addEventListener('change', (e) => {
  if (e.target.id === 'verSel') {
    S.view = +e.target.value;
    if (S.base !== null) {
      if (S.view === 0) S.base = null;
      else if (S.base >= S.view) S.base = S.view - 1;
    }
    refresh(true);
  }
  if (e.target.id === 'baseSel') {
    S.base = +e.target.value;
    refresh(false);
  }
});

// Lock-down: no selecting, copying, saving or printing from the page (Download is the only way to get the file).
for (const type of ['contextmenu', 'dragstart', 'selectstart', 'copy', 'cut']) {
  document.addEventListener(type, (e) => e.preventDefault());
}
document.addEventListener('keydown', (e) => {
  const key = e.key.toLowerCase();
  const mod = e.ctrlKey || e.metaKey;
  if (key === 'escape') {
    if (S.drawer) {
      S.drawer = false;
      renderBar();
      renderDrawer();
    }
    const m = $('more');
    if (m) m.hidden = true;
  }
  if (mod && ['s', 'p', 'c', 'a'].includes(key)) e.preventDefault();
  if (!S.V.length) return;
  if (mod && (key === '=' || key === '+')) {
    e.preventDefault();
    setZoom(S.zoom * 1.25);
  }
  if (mod && key === '-') {
    e.preventDefault();
    setZoom(S.zoom / 1.25);
  }
  if (mod && key === '0') {
    e.preventDefault();
    fitPage().then((f) => setZoom(f, undefined, undefined, true));
  }
});
window.addEventListener('beforeprint', () => pages.replaceChildren());

// Glide keeps the embed open and only swaps its address when the drawing is opened again. A change after the # does
// not reload a page, so a fresh ticket arriving that way would never be read: reload to start over.
window.addEventListener('hashchange', () => {
  const params = new URLSearchParams(location.hash.replace(/^#/, ''));
  if (params.get('t') || params.get('e')) location.reload();
});

// ── start ────────────────────────────────────────────────────────────────────
const start = async () => {
  // Take the ticket out of the address at once, so it is not left in history or copied with the address.
  const params = new URLSearchParams(location.hash.replace(/^#/, ''));
  const ticket = params.get('t');
  history.replaceState(null, '', location.pathname);
  // The app's server answers a refused request with a link that carries only an error code (#e=…).
  const refused = params.get('e');
  if (!ticket && refused) throw new ViewerError(/^[a-z_]{1,40}$/.test(refused) ? refused : 'internal');
  if (!ticket) throw new ViewerError('no_ticket');

  const opened = await api('session', { ticket });
  if (opened.purpose === 'upload') throw new ViewerError('bad_ticket');
  S.session = opened.session;
  S.email = opened.user.email;
  S.canDownload = opened.canDownload === true;
  const byId = new Map(opened.files.map((f) => [f.fileId, f]));
  if (Array.isArray(opened.versions) && opened.versions.length) {
    const all = opened.versions.map((v) => ({ ...v, name: byId.get(v.fileId)?.name ?? '' }));
    S.V = all.filter((v) => v.fileId);
    S.history = all.slice().reverse();
    S.legacy = !all.some((v) => v.approved);
    S.CUR = Math.max(0, S.V.findIndex((v) => v.current));
  } else {
    S.plain = true;
    S.V = opened.files.map((f, i) => ({ rev: f.name || `File ${i + 1}`, fileId: f.fileId, name: f.name, current: i === 0 }));
    S.CUR = 0;
  }
  if (!S.V.length) throw new ViewerError('no_files');
  S.view = S.CUR;
  document.title = S.V[S.CUR].name || 'Drawing';

  viewer.replaceChildren(scroll);
  // Let the embed settle to its real size (up to ~0.5 s) before fitting the page.
  for (let i = 0; i < 10 && scroll.clientHeight < 50; i++) await new Promise((r) => setTimeout(r, 50));
  await refresh(true);
};

start().catch((error) => {
  console.warn(error);
  showMessage(messageOf(error));
});
