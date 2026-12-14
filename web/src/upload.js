// The uploader shown in the app's Web Embed, in place of Glide's own file picker (whose files get public links).
//
// Opened as /upload.html#t=<ticket> (a ticket with purpose "upload", made by the app's Call API for the user's row).
// The file goes straight from this page into the private bucket (a 5-minute, create-only link), together with a small
// picture of page 1 made here. /api/upload/finish checks the bytes and writes the new file id into the app's row (the
// user's "DV upload fileId" column); the app's own Submit then does the rest, as it always has.

const PDFJS_BASE = new URL('./vendor/pdfjs/', import.meta.url).href;
const THUMB_WIDTH = 480;

const $ = (id) => document.getElementById(id);
const MESSAGES = {
  no_ticket: 'Open the uploader from the app.',
  ticket_expired: 'This link has expired. Open the uploader again from the app.',
  bad_ticket: 'This link is not valid. Open the uploader again from the app.',
  session_expired: 'This upload screen has expired. Open it again from the app.',
  bad_session: 'This upload screen has expired. Open it again from the app.',
  not_upload_session: 'This link is not an upload link. Open the uploader again from the app.',
  type_not_allowed: 'This type of file is not allowed. Use PDF, an image, Word or Excel.',
  too_large: 'The file is too large (at most 50 MB).',
  content_mismatch: 'The file is not what its name says (for example a renamed file). It was not kept.',
  bad_email: 'The app did not send your sign-in email. Please tell the app team (Call API email setting).',
  user_not_allowed: 'Your account cannot upload files here.',
  no_row: 'The app did not say where to save the file. Please tell the app team (Call API rowId setting).',
  network: 'No connection. Check the internet and try again.',
};
const messageOf = (e) => MESSAGES[e?.code] ?? 'The upload did not work. Try again, or open the uploader again from the app.';

class UploadError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
}

const state = { session: null, file: null, busy: false };

const say = (text, kind = '') => {
  $('msg').textContent = text;
  $('msg').className = `up-msg ${kind}`;
  $('msg').hidden = !text;
};

const api = async (path, body) => {
  let res;
  try {
    res = await fetch(`/api/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
  } catch {
    throw new UploadError('network');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new UploadError(data.error ?? `http_${res.status}`, data.message);
  return data;
};

/** PUT with progress (fetch cannot report upload progress). */
const put = (url, headers, blob, onProgress) =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    for (const [k, v] of Object.entries(headers ?? {})) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new UploadError('put_failed', `HTTP ${xhr.status}`)));
    xhr.onerror = () => reject(new UploadError('network'));
    xhr.send(blob);
  });

let pdfjsPromise = null;
const loadPdfjs = () => {
  pdfjsPromise ??= import(`${PDFJS_BASE}pdf.min.mjs`).then((lib) => {
    lib.GlobalWorkerOptions.workerSrc = `${PDFJS_BASE}pdf.worker.min.mjs`;
    return lib;
  });
  return pdfjsPromise;
};

const toBlob = (canvas) =>
  new Promise((resolve) => {
    // WebP where the browser can make it (older Safari makes PNG instead: then JPEG, which is smaller).
    canvas.toBlob((webp) => {
      if (webp && webp.type === 'image/webp') resolve(webp);
      else canvas.toBlob((jpeg) => resolve(jpeg), 'image/jpeg', 0.82);
    }, 'image/webp', 0.8);
  });

/** A small picture of page 1 (PDF or image); null for Word / Excel or when it cannot be made. */
const makeThumb = async (file) => {
  try {
    let canvas;
    if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
      const pdfjs = await loadPdfjs();
      const task = pdfjs.getDocument({
        data: new Uint8Array(await file.arrayBuffer()),
        cMapUrl: `${PDFJS_BASE}cmaps/`,
        cMapPacked: true,
        standardFontDataUrl: `${PDFJS_BASE}standard_fonts/`,
        wasmUrl: `${PDFJS_BASE}wasm/`,
        iccUrl: `${PDFJS_BASE}iccs/`,
        enableXfa: false,
      });
      const doc = await task.promise;
      const page = await doc.getPage(1);
      const base = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: THUMB_WIDTH / base.width });
      canvas = document.createElement('canvas');
      canvas.width = Math.round(vp.width);
      canvas.height = Math.round(vp.height);
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas, canvasContext: ctx, viewport: vp }).promise;
      task.destroy().catch(() => {});
    } else if (file.type.startsWith('image/')) {
      const img = await createImageBitmap(file);
      const w = Math.min(THUMB_WIDTH, img.width);
      canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = Math.round((img.height * w) / img.width);
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      img.close?.();
    } else return null;
    return await toBlob(canvas);
  } catch (error) {
    console.warn('No preview made', error);
    return null;
  }
};

const progress = (p) => {
  $('progress').hidden = p == null;
  $('bar').style.width = `${Math.round((p ?? 0) * 100)}%`;
};

const choose = (file) => {
  if (!file || state.busy) return;
  state.file = file;
  $('drop-text').innerHTML = '';
  const b = document.createElement('b');
  b.textContent = file.name;
  const s = document.createElement('span');
  s.className = 'faint';
  s.textContent = ` ${(file.size / 1024 / 1024).toFixed(1)} MB — choose another file to change it`;
  $('drop-text').append(b, document.createElement('br'), s);
  $('go').disabled = false;
  say('');
};

const upload = async () => {
  const file = state.file;
  if (!file || state.busy) return;
  state.busy = true;
  $('go').disabled = true;
  $('file').disabled = true;
  try {
    say('Uploading…');
    progress(0);
    const start = await api('upload/start', { session: state.session, fileName: file.name, size: file.size });
    const thumbPromise = makeThumb(file); // made while the file uploads
    await put(start.uploadUrl, start.headers, file, (p) => progress(p * 0.9));
    const thumb = await thumbPromise;
    if (thumb) {
      try {
        const t = await api('upload/thumb', { session: state.session, fileId: start.fileId, size: thumb.size, contentType: thumb.type });
        await put(t.uploadUrl, t.headers, thumb);
      } catch (error) {
        console.warn('Preview not saved', error); // the drawing itself is what matters
      }
    }
    progress(0.95);
    say('Checking the file…');
    const done = await api('upload/finish', { session: state.session, fileId: start.fileId });
    progress(1);
    if (done.savedToApp) say(`Uploaded: ${done.name}. Now press Submit in the app.`, 'ok');
    else say(`Uploaded: ${done.name}, but it could not be saved into the app yet. Please tell the app team (${done.reason}).`, 'warn');
  } catch (error) {
    console.warn(error);
    progress(null);
    say(messageOf(error), 'err');
    $('go').disabled = false;
    $('file').disabled = false;
  } finally {
    state.busy = false;
  }
};

$('file').addEventListener('change', (e) => choose(e.target.files?.[0]));
$('go').addEventListener('click', upload);
const drop = $('drop');
drop.addEventListener('dragover', (e) => {
  e.preventDefault();
  drop.classList.add('over');
});
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  choose(e.dataTransfer?.files?.[0]);
});

// A new upload link arriving in the address (the app opened the uploader again): start over.
window.addEventListener('hashchange', () => {
  const params = new URLSearchParams(location.hash.replace(/^#/, ''));
  if (params.get('t') || params.get('e')) location.reload();
});

const start = async () => {
  const params = new URLSearchParams(location.hash.replace(/^#/, ''));
  const ticket = params.get('t');
  history.replaceState(null, '', location.pathname);
  const refused = params.get('e');
  if (!ticket && refused) throw new UploadError(/^[a-z_]{1,40}$/.test(refused) ? refused : 'internal');
  if (!ticket) throw new UploadError('no_ticket');
  const opened = await api('session', { ticket });
  if (opened.purpose !== 'upload') throw new UploadError('not_upload_session');
  state.session = opened.session;
  $('who').textContent = opened.user.email;
  say('');
  $('form').hidden = false;
};

start().catch((error) => {
  console.warn(error);
  say(messageOf(error), 'err');
});
