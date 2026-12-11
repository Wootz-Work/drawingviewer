// The file viewer shown in the app's Web Embed.
//
// Opened as /view.html#t=<ticket>. The ticket (from the app, valid ~90 s) is exchanged for a short session; for each
// file the session gets a link valid 60 s, the bytes are fetched in the background and drawn on canvases exactly as
// they are. Nothing is stored in the browser and no file link is shown. Controls follow drawing-viewer.html: zoom
// (buttons, Ctrl/⌘ + wheel, pinch), fit width / whole page, full screen and Download in the ⋯ menu. There is no
// "open in a new tab": a file is only ever shown here.

const PDFJS_BASE = new URL('./vendor/pdfjs/', import.meta.url).href;
const MAX_CANVAS_PIXELS = 16_000_000; // keeps phones from running out of memory on big drawings
const ZOOM_STEP = 1.25;
const MIN_ZOOM = 0.2; // relative to fit-to-width, like drawing-viewer.html
const MAX_ZOOM = 6;
const PAD = 16; // .pages padding

const $ = (id) => document.getElementById(id);
const ui = {
  fileSel: $('file-sel'),
  picker: $('file-picker'),
  name: $('file-name'),
  who: $('viewer-email'),
  pageInfo: $('page-info'),
  zoomOut: $('zoom-out'),
  zoomWidth: $('zoom-width'),
  zoomIn: $('zoom-in'),
  zoomPage: $('zoom-page'),
  full: $('fullscreen'),
  iconFull: $('icon-full'),
  iconUnfull: $('icon-unfull'),
  moreWrap: $('more-wrap'),
  more: $('more'),
  moreMenu: $('more-menu'),
  download: $('download'),
  stage: $('stage'),
  pages: $('pages'),
  message: $('message'),
  busy: $('busy'),
};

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
  user_not_allowed: 'Your account cannot open files here.',
  unauthorized: 'The secure viewer is not set up for this app yet.',
};

// ── state (memory only) ──────────────────────────────────────────────────────
const state = {
  session: null,
  email: '',
  canDownload: false,
  files: [],
  fileId: null,
  current: null, // { kind: 'pdf', doc } | { kind: 'image', bitmap }
  pageSizes: [], // unscaled sizes: [{ width, height }]
  scale: 1, // CSS px per unscaled unit
  fit: 'page', // 'page' | 'width' | null (manual zoom)
  openToken: 0, // bumps on every open, so a slow earlier load never draws over a later one
  observer: null,
  rendered: new Map(), // page index → { scale, task }
};

// ── helpers ──────────────────────────────────────────────────────────────────
class ViewerError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
}

const showMessage = (text) => {
  ui.message.textContent = text;
  ui.message.hidden = !text;
};

const showError = (error) => {
  console.warn(error);
  showMessage(MESSAGES[error?.code] ?? 'The file could not be shown. Open it again from the app.');
};

let busyTimer;
const busy = (text) => {
  clearTimeout(busyTimer);
  ui.busy.textContent = text ?? '';
  ui.busy.hidden = !text;
};
const flash = (text) => {
  busy(text);
  busyTimer = setTimeout(() => busy(null), 3500);
};

const api = async (path, body) => {
  let res;
  try {
    res = await fetch(`/api/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'omit',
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

/** A canvas for a page of CSS size w × h, sharp on this screen but within the pixel budget. */
const makeCanvas = (w, h) => {
  let dpr = window.devicePixelRatio || 1;
  if (w * h * dpr * dpr > MAX_CANVAS_PIXELS) dpr = Math.sqrt(MAX_CANVAS_PIXELS / (w * h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(w * dpr));
  canvas.height = Math.max(1, Math.floor(h * dpr));
  return { canvas, dpr };
};

// ── zoom ─────────────────────────────────────────────────────────────────────
const paneW = () => ui.stage.clientWidth - PAD * 2;
const paneH = () => ui.stage.clientHeight - PAD * 2;
const widestPage = () => Math.max(...state.pageSizes.map((p) => p.width), 1);
const widthScale = () => Math.max(paneW(), 50) / widestPage();
const pageScale = () => {
  const first = state.pageSizes[0] ?? { width: 1, height: 1 };
  return Math.min(widthScale(), Math.max(paneH(), 50) / first.height);
};

const setZoomEnabled = (enabled) => {
  for (const b of [ui.zoomOut, ui.zoomWidth, ui.zoomIn, ui.zoomPage]) b.disabled = !enabled;
};

const showPercent = () => {
  ui.zoomWidth.textContent = `${Math.round((state.scale / widthScale()) * 100)}%`;
};

let renderTimer;
/** Resizes the pages at once (the canvases stretch), then re-draws the visible ones sharply a moment later. */
const applyScale = () => {
  const holders = ui.pages.children;
  for (let i = 0; i < holders.length; i++) {
    const { width, height } = state.pageSizes[i];
    holders[i].style.width = `${Math.round(width * state.scale)}px`;
    holders[i].style.height = `${Math.round(height * state.scale)}px`;
  }
  showPercent();
  updatePageInfo();
  clearTimeout(renderTimer);
  renderTimer = setTimeout(renderVisible, 180);
};

/**
 * Zooms to `next` (CSS px per unit), keeping the point (cx, cy) of the pane where it is. `fit` remembers a fit mode so
 * resizing the window (or full screen) keeps it.
 */
const setZoom = (next, { cx = ui.stage.clientWidth / 2, cy = ui.stage.clientHeight / 2, fit = null } = {}) => {
  if (!state.current) return;
  const base = widthScale();
  next = Math.min(base * MAX_ZOOM, Math.max(base * MIN_ZOOM, next));
  const stage = ui.stage;
  const x = stage.scrollLeft + cx - PAD;
  const y = stage.scrollTop + cy - PAD;
  const f = next / state.scale;
  state.scale = next;
  state.fit = fit;
  applyScale();
  stage.scrollLeft = x * f - cx + PAD;
  stage.scrollTop = y * f - cy + PAD;
};

const fitTo = (mode) => setZoom(mode === 'width' ? widthScale() : pageScale(), { fit: mode });

// ── pages ────────────────────────────────────────────────────────────────────
const clearPages = () => {
  state.observer?.disconnect();
  clearTimeout(renderTimer);
  for (const { task } of state.rendered.values()) task?.cancel?.();
  state.rendered.clear();
  ui.pages.replaceChildren();
  ui.pageInfo.textContent = '';
};

const renderPage = async (index, holder, token) => {
  if (token !== state.openToken || !state.current) return;
  const scale = state.scale;
  const prior = state.rendered.get(index);
  if (prior && prior.scale === scale) return;
  prior?.task?.cancel?.();
  const entry = { scale, task: null };
  state.rendered.set(index, entry);

  const { width, height } = state.pageSizes[index];
  const { canvas, dpr } = makeCanvas(width * scale, height * scale);
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  try {
    if (state.current.kind === 'pdf') {
      const page = await state.current.doc.getPage(index + 1);
      if (token !== state.openToken || state.rendered.get(index) !== entry) return;
      entry.task = page.render({ canvas, canvasContext: ctx, viewport: page.getViewport({ scale: scale * dpr }) });
      await entry.task.promise;
    } else {
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(state.current.bitmap, 0, 0, canvas.width, canvas.height);
    }
  } catch (error) {
    if (error?.name === 'RenderingCancelledException') return;
    throw error;
  }
  if (token !== state.openToken || state.rendered.get(index) !== entry) return;
  holder.replaceChildren(canvas);
};

/** Re-draws the pages on or near the screen at the current zoom. */
const renderVisible = () => {
  const token = state.openToken;
  const view = ui.stage.getBoundingClientRect();
  for (const holder of ui.pages.children) {
    const r = holder.getBoundingClientRect();
    if (r.bottom >= view.top - 400 && r.top <= view.bottom + 400) {
      renderPage(Number(holder.dataset.index), holder, token).catch(showError);
    }
  }
};

/** Builds one holder per page at the current scale; pages are drawn as they come near the screen. */
const buildPages = () => {
  const token = state.openToken;
  clearPages();
  const holders = state.pageSizes.map((_, index) => {
    const holder = document.createElement('div');
    holder.className = 'page';
    holder.dataset.index = String(index);
    return holder;
  });
  ui.pages.append(...holders);
  applyScale();
  state.observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) renderPage(Number(e.target.dataset.index), e.target, token).catch(showError);
      }
    },
    { root: ui.stage, rootMargin: '400px' },
  );
  holders.forEach((h) => state.observer.observe(h));
};

/** "3 / 12": the first page still covering the top third of the screen. */
const updatePageInfo = () => {
  const holders = ui.pages.children;
  if (holders.length < 2) {
    ui.pageInfo.textContent = '';
    return;
  }
  const line = ui.stage.scrollTop + ui.stage.clientHeight / 3;
  let current = holders.length - 1;
  for (let i = 0; i < holders.length; i++) {
    if (holders[i].offsetTop + holders[i].offsetHeight > line) {
      current = i;
      break;
    }
  }
  ui.pageInfo.textContent = `${current + 1} / ${holders.length}`;
};

// ── opening files ────────────────────────────────────────────────────────────
const releaseCurrent = () => {
  const current = state.current;
  state.current = null;
  if (current?.kind === 'pdf') current.doc.destroy().catch(() => {});
  if (current?.kind === 'image') current.bitmap.close?.();
};

const openFile = async (fileId) => {
  const token = ++state.openToken;
  const file = state.files.find((f) => f.fileId === fileId);
  state.fileId = fileId;
  releaseCurrent();
  clearPages();
  setZoomEnabled(false);
  ui.name.textContent = file?.name ?? '';
  document.title = file?.name ?? 'File';
  showMessage('Loading…');

  try {
    const { url, contentType } = await api('files/url', { session: state.session, fileId });
    const bytes = await fetchBytes(url);
    if (token !== state.openToken) return;

    if (contentType === 'application/pdf') {
      const pdfjs = await loadPdfjs();
      const doc = await pdfjs.getDocument({
        data: bytes,
        cMapUrl: `${PDFJS_BASE}cmaps/`,
        cMapPacked: true,
        standardFontDataUrl: `${PDFJS_BASE}standard_fonts/`,
        wasmUrl: `${PDFJS_BASE}wasm/`,
        iccUrl: `${PDFJS_BASE}iccs/`,
        enableXfa: false,
      }).promise;
      if (token !== state.openToken) {
        doc.destroy();
        return;
      }
      const sizes = [];
      for (let i = 1; i <= doc.numPages; i++) {
        const vp = (await doc.getPage(i)).getViewport({ scale: 1 });
        sizes.push({ width: vp.width, height: vp.height });
      }
      if (token !== state.openToken) {
        doc.destroy();
        return;
      }
      state.current = { kind: 'pdf', doc };
      state.pageSizes = sizes;
    } else if (contentType.startsWith('image/')) {
      const bitmap = await createImageBitmap(new Blob([bytes], { type: contentType }));
      if (token !== state.openToken) {
        bitmap.close?.();
        return;
      }
      state.current = { kind: 'image', bitmap };
      state.pageSizes = [{ width: bitmap.width, height: bitmap.height }];
    } else {
      throw new ViewerError('not_viewable');
    }

    showMessage('');
    // Like drawing-viewer.html: open with the whole page in view.
    state.scale = pageScale();
    state.fit = 'page';
    buildPages();
    ui.stage.scrollTop = 0;
    ui.stage.scrollLeft = 0;
    setZoomEnabled(true);
  } catch (error) {
    if (token === state.openToken) showError(error);
  }
};

// ── download (the ⋯ menu) ────────────────────────────────────────────────────
// Only shown when the app's ticket allowed it. /api/files/download checks that again, logs it, and gives a 60-second
// link to the original; the bytes are saved from here. If the app's frame blocks downloads, nothing opens elsewhere.
const safeName = (name) => String(name || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_');

let downloading = false;
const downloadCurrent = async () => {
  if (!state.canDownload || !state.fileId || downloading) return;
  downloading = true;
  busy('Preparing download…');
  try {
    const { url, name, contentType } = await api('files/download', { session: state.session, fileId: state.fileId });
    const bytes = await fetchBytes(url);
    const href = URL.createObjectURL(new Blob([bytes], { type: contentType || 'application/octet-stream' }));
    const a = document.createElement('a');
    a.href = href;
    a.download = safeName(name);
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 10_000);
    busy(null);
  } catch (error) {
    console.warn(error);
    flash(MESSAGES[error?.code] ?? 'The download did not work. Open the file again from the app and retry.');
  } finally {
    downloading = false;
  }
};

// ── full screen ──────────────────────────────────────────────────────────────
// The browser's own full screen. Where the app's frame does not allow it, the button is not shown (no new tab).
const fullEnabled = () => Boolean(document.fullscreenEnabled || document.webkitFullscreenEnabled);
const isFull = () => Boolean(document.fullscreenElement || document.webkitFullscreenElement);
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
const onFullChange = () => {
  const full = isFull();
  ui.iconFull.hidden = full;
  ui.iconUnfull.hidden = !full;
  ui.full.setAttribute('aria-label', full ? 'Exit full screen' : 'Full screen');
  ui.full.title = full ? 'Exit full screen (Esc)' : 'Full screen';
};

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
  state.session = opened.session;
  state.email = opened.user.email;
  state.canDownload = opened.canDownload === true;
  state.files = opened.files;
  ui.who.textContent = state.email;
  ui.moreWrap.hidden = !state.canDownload;
  if (state.files.length === 0) throw new ViewerError('no_files');

  if (state.files.length > 1) {
    ui.picker.replaceChildren(...state.files.map((f) => new Option(f.name, f.fileId)));
    ui.fileSel.hidden = false;
    ui.name.hidden = true;
    ui.picker.addEventListener('change', () => openFile(ui.picker.value));
  }
  // Let the embed settle to its real size (up to ~0.5 s) before fitting the page.
  for (let i = 0; i < 10 && ui.stage.clientHeight < 50; i++) await new Promise((r) => setTimeout(r, 50));
  await openFile(state.files[0].fileId);
};

// ── controls ─────────────────────────────────────────────────────────────────
ui.zoomIn.addEventListener('click', () => setZoom(state.scale * ZOOM_STEP));
ui.zoomOut.addEventListener('click', () => setZoom(state.scale / ZOOM_STEP));
ui.zoomWidth.addEventListener('click', () => fitTo('width'));
ui.zoomPage.addEventListener('click', () => fitTo('page'));
ui.full.hidden = !fullEnabled();
ui.full.addEventListener('click', toggleFull);
document.addEventListener('fullscreenchange', onFullChange);
document.addEventListener('webkitfullscreenchange', onFullChange);

const closeMenu = () => {
  ui.moreMenu.hidden = true;
  ui.more.setAttribute('aria-expanded', 'false');
};
ui.more.addEventListener('click', () => {
  ui.moreMenu.hidden = !ui.moreMenu.hidden;
  ui.more.setAttribute('aria-expanded', String(!ui.moreMenu.hidden));
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.menuwrap')) closeMenu();
});
ui.download.addEventListener('click', () => {
  closeMenu();
  downloadCurrent();
});

ui.stage.addEventListener('scroll', updatePageInfo, { passive: true });

// Ctrl/⌘ + wheel and trackpad pinch (Chrome sends it as Ctrl + wheel).
ui.stage.addEventListener(
  'wheel',
  (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const r = ui.stage.getBoundingClientRect();
    const step = Math.max(-25, Math.min(25, e.deltaY));
    setZoom(state.scale * Math.exp(-step * 0.01), { cx: e.clientX - r.left, cy: e.clientY - r.top });
  },
  { passive: false },
);
// Safari trackpad pinch.
let gestureStart = 1;
ui.stage.addEventListener('gesturestart', (e) => {
  e.preventDefault();
  gestureStart = state.scale;
});
ui.stage.addEventListener('gesturechange', (e) => {
  e.preventDefault();
  const r = ui.stage.getBoundingClientRect();
  setZoom(gestureStart * e.scale, { cx: e.clientX - r.left, cy: e.clientY - r.top });
});
// Two-finger pinch on phones.
let pinch = null;
const spread = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
ui.stage.addEventListener(
  'touchstart',
  (e) => {
    if (e.touches.length === 2) pinch = { d: spread(e.touches) || 1, scale: state.scale };
  },
  { passive: true },
);
ui.stage.addEventListener(
  'touchmove',
  (e) => {
    if (!pinch || e.touches.length !== 2) return;
    e.preventDefault();
    const r = ui.stage.getBoundingClientRect();
    setZoom((pinch.scale * spread(e.touches)) / pinch.d, {
      cx: (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left,
      cy: (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top,
    });
  },
  { passive: false },
);
ui.stage.addEventListener('touchend', () => {
  pinch = null;
});

// Keep the fit when the frame changes size (window resize, full screen, phone rotation).
let resizeTimer;
new ResizeObserver(() => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (!state.current) return;
    if (state.fit) fitTo(state.fit);
    else showPercent();
  }, 120);
}).observe(ui.stage);

// Lock-down: no selecting, copying, saving or printing from the page (Download is the only way to get the file).
for (const type of ['contextmenu', 'dragstart', 'selectstart', 'copy', 'cut']) {
  document.addEventListener(type, (e) => e.preventDefault());
}
document.addEventListener('keydown', (e) => {
  const key = e.key.toLowerCase();
  const mod = e.ctrlKey || e.metaKey;
  if (key === 'escape') closeMenu();
  if (mod && ['s', 'p', 'c', 'a'].includes(key)) e.preventDefault();
  if (mod && (key === '=' || key === '+')) {
    e.preventDefault();
    setZoom(state.scale * ZOOM_STEP);
  }
  if (mod && key === '-') {
    e.preventDefault();
    setZoom(state.scale / ZOOM_STEP);
  }
  if (mod && key === '0') {
    e.preventDefault();
    fitTo('page');
  }
});
window.addEventListener('beforeprint', () => clearPages());

// Glide keeps the embed open and only swaps its address when the drawing is opened again. A change after
// the # does not reload a page, so a fresh ticket arriving that way would never be read: reload to start over.
window.addEventListener('hashchange', () => {
  const params = new URLSearchParams(location.hash.replace(/^#/, ''));
  if (params.get('t') || params.get('e')) location.reload();
});

start().catch(showError);
