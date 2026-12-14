// A small preview of one file, for a card's Web Embed: /thumb.html#f=<fileId>.
//
// It has no ticket: it relies on the "browse" cookie that opening any drawing in the viewer leaves (8 hours,
// Partitioned, HttpOnly). So a card shows its picture only to someone who opened a drawing from the app today.
// Without #f= the page only says whether that sign-in reached it: the test for phones (iPhone Safari may refuse
// cookies inside the app's frame).

const PDFJS_BASE = new URL('./vendor/pdfjs/', import.meta.url).href;
const $ = (id) => document.getElementById(id);

const say = (text) => {
  $('msg').textContent = text;
  $('msg').hidden = !text;
};

const api = async (path, body) => {
  const res = await fetch(`/api/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.message ?? res.status), { code: data.error });
  return data;
};

const draw = async (bytes, contentType) => {
  const box = $('box');
  const w = Math.max(120, box.clientWidth || innerWidth);
  const h = Math.max(90, box.clientHeight || innerHeight);
  const ratio = Math.min(devicePixelRatio || 1, 2);
  const canvas = document.createElement('canvas');
  if (contentType === 'application/pdf') {
    const pdfjs = await import(`${PDFJS_BASE}pdf.min.mjs`);
    pdfjs.GlobalWorkerOptions.workerSrc = `${PDFJS_BASE}pdf.worker.min.mjs`;
    const task = pdfjs.getDocument({ data: bytes, cMapUrl: `${PDFJS_BASE}cmaps/`, cMapPacked: true, standardFontDataUrl: `${PDFJS_BASE}standard_fonts/`, wasmUrl: `${PDFJS_BASE}wasm/`, enableXfa: false });
    const doc = await task.promise;
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(w / base.width, h / base.height) * ratio;
    const vp = page.getViewport({ scale });
    canvas.width = Math.round(vp.width);
    canvas.height = Math.round(vp.height);
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, canvasContext: ctx, viewport: vp }).promise;
    task.destroy().catch(() => {});
  } else {
    const img = await createImageBitmap(new Blob([bytes], { type: contentType }));
    const scale = Math.min(w / img.width, h / img.height, 1) * ratio;
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    img.close?.();
  }
  canvas.style.width = `${canvas.width / ratio}px`;
  canvas.style.height = `${canvas.height / ratio}px`;
  box.replaceChildren(canvas);
  box.hidden = false;
  say('');
};

const start = async () => {
  const fileId = new URLSearchParams(location.hash.replace(/^#/, '')).get('f');
  if (!fileId) {
    try {
      const me = await api('whoami', {});
      say(`Previews work here. Signed in as ${me.email} until ${new Date(me.until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`);
    } catch (error) {
      say(error.code === 'not_signed_in' ? 'Previews do NOT work here yet: open any drawing first, then come back. If it still says this, this browser blocks the sign-in inside the app.' : `Previews do not work here (${error.code ?? 'error'}).`);
    }
    return;
  }
  if (!/^[0-9a-f-]{36}$/i.test(fileId)) return say('');
  try {
    const { url, contentType } = await api('thumbs/url', { fileId });
    const res = await fetch(url, { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await draw(new Uint8Array(await res.arrayBuffer()), contentType);
  } catch (error) {
    console.warn(error);
    say(error.code === 'not_signed_in' ? 'Open a drawing to see previews' : '');
  }
};

for (const type of ['contextmenu', 'dragstart', 'selectstart']) document.addEventListener(type, (e) => e.preventDefault());
window.addEventListener('hashchange', () => location.reload());
start();
