// The API, independent of AWS wiring so it can be tested with a fake storage.
//
//   POST /api/tickets          app secret   → ticket for a user and a set of files
//   POST /api/session          ticket       → session + the files' details
//   POST /api/files/url        session      → 60-second link to show one file
//   POST /api/files/download   session      → 60-second link to save one file (only if the ticket allowed it)
//   POST /api/uploads          app secret   → pre-signed upload for a new file
//   POST /api/uploads/complete app secret   → checks an upload's bytes and marks it verified
//   POST /api/files/lookup     app secret   → file ids of migrated public links (so a migration can resume)
//   POST /api/upload/start     upload session → pre-signed upload, from the uploader page
//   POST /api/upload/thumb     upload session → pre-signed upload of the page-1 picture the page made
//   POST /api/upload/finish    upload session → checks the upload and writes the file id back into the Glide row
//   POST /api/whoami           browse cookie → who is signed in (thumbnail test)
//   POST /api/thumbs/url       browse cookie → 60-second link to a file's small picture
//
// A view ticket may carry the drawing's version log (Glide's "Log Dwg Updation" text, sent as the raw request body
// with ?body=log). Its entries are matched to files, kept in files/<app>/_meta/versions/<id>, and the session gives
// them to the viewer for its version list, compare and history. Public links in the log never reach the viewer.
//
// Opening a file also leaves a "browse" cookie (8 h, Partitioned, HttpOnly) that only opens small previews.
//
// Identity (the user's email) is accepted ONLY on /api/tickets, which needs the app secret. Every later step trusts
// nothing but our own signed tokens. A file is served only when verified and not blocked.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { bytesMatchContentType, cleanFileName, fileTypeOfName, isFileId, kindOfContentType } from './files.mjs';
import { createGlide } from './glide.mjs';
import { TokenError, issueToken, verifyToken } from './tokens.mjs';
import { normalizeUrl, readLog, sortEntries } from './versions.mjs';

export class HttpError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

const EMAIL = /^[^\s@]+@([^\s@]+\.[^\s@]+)$/;
const MAX_BODY_BYTES = 256 * 1024;
const ROW_ID = /^[A-Za-z0-9._-]{1,100}$/;
const THUMB_TYPES = ['image/webp', 'image/png', 'image/jpeg'];
const BROWSE_COOKIE = 'wfb';

const sha256 = (value) => createHash('sha256').update(String(value)).digest();
/** Index key of a public link: its sha256, base64url (43 characters). */
export const sourceKey = (url) => sha256(normalizeUrl(url)).toString('base64url');

const readCookie = (header, name) => {
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
};

/** The app whose secret is in the Authorization header. Every app is compared, in constant time. */
export const appFromAuthorization = (header, apps) => {
  const match = /^Bearer\s+(.+)$/i.exec(header ?? '');
  if (!match) return null;
  const given = sha256(match[1].trim());
  let found = null;
  for (const [app, secret] of Object.entries(apps)) {
    if (timingSafeEqual(given, sha256(secret)) && !found) found = app;
  }
  return found;
};

/** File ids from a JSON array, or from the comma-separated text a Glide joined-list column gives. */
export const parseFileIds = (value) => {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,]+/) : [];
  return [...new Set(list.map((v) => String(v).trim().toLowerCase()).filter(Boolean))];
};

/** allowDownload from the app: true/false, or the text "true"/"false" a Glide template gives. Default: allowed. */
const parseAllowDownload = (value) => {
  if (value === undefined || value === null || value === '') return true;
  if (typeof value === 'boolean') return value;
  return !['false', '0', 'no'].includes(String(value).trim().toLowerCase());
};

export const createApp = ({
  settings,
  getSecrets,
  storage,
  glide = createGlide(),
  log = (entry) => console.log(JSON.stringify(entry)),
  now = () => Date.now(),
}) => {
  const requireApp = async (headers) => {
    const { apps } = await getSecrets();
    const app = appFromAuthorization(headers.authorization, apps);
    if (!app) throw new HttpError(401, 'unauthorized', 'Missing or wrong app secret');
    return app;
  };

  const checkUser = (email) => {
    const normalized = String(email ?? '').trim().toLowerCase();
    const match = EMAIL.exec(normalized);
    if (!match) throw new HttpError(400, 'bad_email', 'A signed-in user email is required');
    if (!settings.allowedEmailDomains.includes(match[1])) {
      throw new HttpError(403, 'user_not_allowed', 'This user is not allowed to view files');
    }
    return normalized;
  };

  const verify = async (token, typ) => {
    const { signingKey } = await getSecrets();
    try {
      return verifyToken({ token, typ, masterKey: signingKey, now: now() });
    } catch (error) {
      if (error instanceof TokenError) {
        throw new HttpError(401, error.message === 'Expired token' ? `${typ}_expired` : `bad_${typ}`, `${error.message}`);
      }
      throw error;
    }
  };

  const issue = async (typ, claims, ttlSeconds) => {
    const { signingKey } = await getSecrets();
    return issueToken({ typ, claims, ttlSeconds, masterKey: signingKey, now: now() });
  };

  /** The file's details when it may be served; otherwise throws (missing, not verified, blocked). */
  const servableFile = async (app, fileId) => {
    const [head, status] = await Promise.all([storage.headFile(app, fileId), storage.fileStatus(app, fileId)]);
    if (!head || !status) throw new HttpError(404, 'file_not_found', 'The file does not exist');
    if (!status.verified) throw new HttpError(409, 'file_not_ready', 'The file upload was not completed');
    if (status.blocked) throw new HttpError(403, 'file_blocked', 'This file is blocked');
    const kind = kindOfContentType(head.contentType) ?? 'other';
    const preview = kind === 'office' ? await storage.headFile(app, fileId, 'preview.pdf') : null;
    return {
      fileId,
      name: head.name || fileId,
      contentType: head.contentType,
      size: head.size,
      kind,
      previewReady: kind === 'office' ? Boolean(preview) : undefined,
    };
  };

  const sessionFile = async (body) => {
    const session = await verify(body.session, 'session');
    const fileId = String(body.fileId ?? '').toLowerCase();
    if (!session.files.includes(fileId)) throw new HttpError(403, 'file_not_in_session', 'This file was not opened from the app');
    return { session, fileId, file: await servableFile(session.app, fileId) };
  };

  /** The upload session in the body; refuses a viewing session. */
  const uploadSession = async (body) => {
    const session = await verify(body.session, 'session');
    if (session.pur !== 'upload') throw new HttpError(403, 'not_upload_session', 'This view cannot upload');
    return session;
  };

  /** A file this upload session started (same user), with its details. */
  const ownUpload = async (session, fileIdRaw) => {
    const fileId = String(fileIdRaw ?? '').toLowerCase();
    if (!isFileId(fileId)) throw new HttpError(400, 'bad_file_id', 'fileId is required');
    const head = await storage.headFile(session.app, fileId);
    if (!head) throw new HttpError(404, 'file_not_found', 'Nothing was uploaded for this file');
    if (head.uploadedBy !== session.sub) throw new HttpError(403, 'not_your_upload', 'This upload belongs to someone else');
    return { fileId, head };
  };

  /** Checks an upload's bytes (removing it when they do not match its type) and marks it verified. */
  const verifyUpload = async (app, fileId, head) => {
    const firstBytes = await storage.readHead(app, fileId);
    if (!bytesMatchContentType(firstBytes, head.contentType)) {
      await storage.deleteFile(app, fileId);
      log({ event: 'upload_rejected', app, file: fileId, reason: 'content does not match type' });
      throw new HttpError(415, 'content_mismatch', 'The file content does not match its type; it was removed');
    }
    await storage.markVerified(app, fileId);
  };

  /** The signed-in user of the browse cookie; only for same-origin requests from our own pages. */
  const browseUser = async (headers) => {
    const site = headers['sec-fetch-site'];
    if (site && site !== 'same-origin') throw new HttpError(403, 'cross_site', 'Only our own pages may ask');
    const token = readCookie(headers.cookie, BROWSE_COOKIE);
    if (!token) throw new HttpError(401, 'not_signed_in', 'Open a drawing from the app first');
    const user = await verify(token, 'browse');
    return user;
  };

  const browseCookie = async (app, email) => {
    const { token } = await issue('browse', { app, sub: email }, settings.browseTtlSeconds);
    return `${BROWSE_COOKIE}=${token}; Path=/; Max-Age=${settings.browseTtlSeconds}; Secure; HttpOnly; SameSite=None; Partitioned`;
  };

  /**
   * The version list of a drawing: each log entry matched to a file (by its "dv fileId", or its public link through the
   * migration index), the current file marked or added as "Current". Entries keep their order (oldest first).
   */
  const matchVersions = async (app, currentId, entries) => {
    const out = [];
    for (const e of entries) {
      let fileId = e.fileId;
      if (!fileId && e.url) fileId = (await storage.getMeta(app, `urls/${sourceKey(e.url)}`))?.fileId ?? null;
      if (fileId) {
        try {
          await servableFile(app, fileId);
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          fileId = null;
        }
      }
      const { url, ...rest } = e; // the public link stays here
      out.push({ ...rest, fileId, current: false });
    }
    let current = null;
    for (let i = out.length - 1; i >= 0 && !current; i--) if (out[i].fileId === currentId) current = out[i];
    if (!current) {
      current = { rev: 'Current', fileId: currentId, uploadedBy: '', uploadedAt: '', approvedBy: '', approvedAt: '', approved: false, note: '' };
      out.push(current);
    }
    current.current = true;
    return out;
  };

  const routes = {
    // Values may also come in the query string: Glide's Call API builds key/value query rows from columns, but its
    // body box takes either typed text or one column, so a JSON body with two column values is awkward to build there.
    'POST /api/tickets': async ({ headers, body: json, query, rawBody }) => {
      const pick = (key) => json[key] ?? query[key];
      const app = await requireApp(headers);
      const email = checkUser(pick('email'));
      const userId = pick('userId') == null ? '' : String(pick('userId')).slice(0, 200);

      if (String(pick('purpose') ?? '') === 'upload') {
        const rowId = String(pick('rowId') ?? '').trim();
        if (!ROW_ID.test(rowId)) throw new HttpError(400, 'no_row', 'rowId (the row to write the file id into) is required');
        // Optional: the drawing this upload is for. Written next to the file id so the app copies the file only
        // into that drawing, never into another one the user opens before submitting.
        const drawingRowId = String(pick('drawingRowId') ?? '').trim();
        if (drawingRowId && !ROW_ID.test(drawingRowId)) throw new HttpError(400, 'bad_drawing_row', 'drawingRowId is not a row id');
        const claims = { app, sub: email, uid: userId, pur: 'upload', row: rowId, ...(drawingRowId ? { drow: drawingRowId } : {}), files: [] };
        const { token, payload } = await issue('ticket', claims, settings.ticketTtlSeconds);
        log({ event: 'ticket', purpose: 'upload', app, user: email, uid: userId, row: rowId, drawingRow: drawingRowId || undefined, jti: payload.jti });
        return { ticket: token, viewerUrl: `${settings.publicBaseUrl}/upload.html#t=${token}`, expiresAt: new Date(payload.exp * 1000).toISOString() };
      }

      let fileIds = parseFileIds(pick('fileIds') ?? pick('fileId'));
      if (fileIds.length === 0) throw new HttpError(400, 'no_files', 'fileIds is required');
      if (fileIds.length > settings.maxFilesPerTicket) {
        throw new HttpError(400, 'too_many_files', `At most ${settings.maxFilesPerTicket} files per ticket`);
      }
      const bad = fileIds.find((id) => !isFileId(id));
      if (bad) throw new HttpError(400, 'bad_file_id', `Not a file id: ${bad.slice(0, 60)}`);
      for (const id of fileIds) await servableFile(app, id);

      // The version log: the raw body (?body=log, what Glide's Call API body box sends from one column) or a field.
      const logText = query.body === 'log' ? rawBody : pick('log');
      const entries = sortEntries(readLog(logText));
      let ver;
      if (entries.length > 0) {
        const versions = await matchVersions(app, fileIds[0], entries);
        // The ticket covers the current file and the version files, newest first when there are too many.
        const extra = versions.map((v) => v.fileId).filter(Boolean).reverse();
        fileIds = [...new Set([...fileIds, ...extra])].slice(0, settings.maxFilesPerTicket);
        for (const v of versions) if (v.fileId && !fileIds.includes(v.fileId)) v.fileId = null;
        ver = randomUUID();
        await storage.putMeta(app, `versions/${ver}`, { versions });
      }

      const dl = parseAllowDownload(pick('allowDownload'));
      const claims = { app, sub: email, uid: userId, files: fileIds, dl };
      if (ver) claims.ver = ver;
      const { token, payload } = await issue('ticket', claims, settings.ticketTtlSeconds);
      log({ event: 'ticket', app, user: email, uid: userId, files: fileIds, versions: entries.length, download: dl, jti: payload.jti });
      return {
        ticket: token,
        // The ticket goes after '#', so it never reaches a server log or a Referer header.
        viewerUrl: `${settings.publicBaseUrl}/view.html#t=${token}`,
        expiresAt: new Date(payload.exp * 1000).toISOString(),
      };
    },

    'POST /api/session': async ({ body, res }) => {
      const ticket = await verify(body.ticket, 'ticket');
      res.cookies.push(await browseCookie(ticket.app, ticket.sub));

      if (ticket.pur === 'upload') {
        const { token, payload } = await issue(
          'session',
          { app: ticket.app, sub: ticket.sub, uid: ticket.uid, pur: 'upload', row: ticket.row, ...(ticket.drow ? { drow: ticket.drow } : {}), files: [], tkt: ticket.jti },
          settings.sessionTtlSeconds,
        );
        log({ event: 'session', purpose: 'upload', app: ticket.app, user: ticket.sub, ticket: ticket.jti, session: payload.jti });
        return { session: token, purpose: 'upload', expiresAt: new Date(payload.exp * 1000).toISOString(), user: { email: ticket.sub }, files: [] };
      }

      const files = [];
      for (const id of ticket.files) {
        try {
          files.push(await servableFile(ticket.app, id));
        } catch (error) {
          if (!(error instanceof HttpError)) throw error; // a file blocked or removed since the ticket: left out
        }
      }
      let versions = null;
      if (ticket.ver) {
        const servable = new Set(files.map((f) => f.fileId));
        const record = await storage.getMeta(ticket.app, `versions/${ticket.ver}`);
        versions = (record?.versions ?? []).map((v) => ({ ...v, fileId: servable.has(v.fileId) ? v.fileId : null }));
      }
      const dl = ticket.dl === true;
      const { token, payload } = await issue(
        'session',
        { app: ticket.app, sub: ticket.sub, uid: ticket.uid, files: ticket.files, dl, tkt: ticket.jti },
        settings.sessionTtlSeconds,
      );
      log({ event: 'session', app: ticket.app, user: ticket.sub, ticket: ticket.jti, session: payload.jti });
      return {
        session: token,
        purpose: 'view',
        expiresAt: new Date(payload.exp * 1000).toISOString(),
        user: { email: ticket.sub },
        canDownload: dl,
        files,
        versions,
      };
    },

    'POST /api/files/url': async ({ body }) => {
      const { session, fileId, file } = await sessionFile(body);
      let part = 'original';
      let contentType = file.contentType;
      if (file.kind === 'office') {
        if (!file.previewReady) throw new HttpError(409, 'preview_not_ready', 'The preview of this file is not ready yet');
        part = 'preview.pdf';
        contentType = 'application/pdf';
      } else if (file.kind !== 'pdf' && file.kind !== 'image') {
        throw new HttpError(415, 'not_viewable', 'This type of file cannot be shown');
      }
      const url = await storage.signedReadUrl(session.app, fileId, part, settings.readUrlTtlSeconds);
      log({ event: 'view', app: session.app, user: session.sub, uid: session.uid, file: fileId, session: session.jti });
      return { url, contentType, expiresAt: new Date(now() + settings.readUrlTtlSeconds * 1000).toISOString() };
    },

    'POST /api/files/download': async ({ body }) => {
      const { session, fileId, file } = await sessionFile(body);
      if (session.dl !== true) throw new HttpError(403, 'download_not_allowed', 'Downloading is not allowed for this file');
      // Always the original file (a Word / Excel file downloads as itself, not as its preview).
      const url = await storage.signedReadUrl(session.app, fileId, 'original', settings.readUrlTtlSeconds, { downloadName: file.name });
      log({ event: 'download', app: session.app, user: session.sub, uid: session.uid, file: fileId, session: session.jti });
      return { url, name: file.name, contentType: file.contentType, expiresAt: new Date(now() + settings.readUrlTtlSeconds * 1000).toISOString() };
    },

    'POST /api/uploads': async ({ headers, body }) => {
      const app = await requireApp(headers);
      const uploadedBy = checkUser(body.uploadedBy ?? body.email);
      const name = cleanFileName(body.fileName);
      const type = fileTypeOfName(name);
      if (!name || !type) throw new HttpError(415, 'type_not_allowed', 'Allowed: PDF, PNG, JPEG, WebP, GIF, Word, Excel');
      const size = Number(body.size);
      if (!Number.isInteger(size) || size < 1) throw new HttpError(400, 'bad_size', 'size (bytes) is required');
      if (size > settings.maxUploadBytes) throw new HttpError(413, 'too_large', `At most ${settings.maxUploadBytes} bytes`);

      const sourceUrl = body.sourceUrl ? normalizeUrl(body.sourceUrl) : '';
      if (sourceUrl && !/^https:\/\/[^\s]{4,2000}$/.test(sourceUrl)) throw new HttpError(400, 'bad_source_url', 'sourceUrl must be an https link');

      const fileId = randomUUID();
      const { url, headers: uploadHeaders } = await storage.signedUploadUrl({
        app,
        fileId,
        contentType: type.contentType,
        size,
        name,
        uploadedBy,
        source: sourceUrl ? sourceKey(sourceUrl) : undefined,
        ttlSeconds: settings.uploadUrlTtlSeconds,
      });
      log({ event: 'upload_start', app, user: uploadedBy, file: fileId, name, size, migrated: Boolean(sourceUrl) });
      return { fileId, uploadUrl: url, method: 'PUT', headers: uploadHeaders };
    },

    'POST /api/uploads/complete': async ({ headers, body }) => {
      const app = await requireApp(headers);
      const fileId = String(body.fileId ?? '').toLowerCase();
      if (!isFileId(fileId)) throw new HttpError(400, 'bad_file_id', 'fileId is required');
      const head = await storage.headFile(app, fileId);
      if (!head) throw new HttpError(404, 'file_not_found', 'Nothing was uploaded for this file');
      await verifyUpload(app, fileId, head);
      // A migrated file: remember which public link it came from, so version logs that still hold the link find it.
      if (/^[A-Za-z0-9_-]{43}$/.test(head.source ?? '')) await storage.putMeta(app, `urls/${head.source}`, { fileId });
      log({ event: 'upload_done', app, file: fileId, size: head.size });
      return servableFile(app, fileId);
    },

    'POST /api/files/lookup': async ({ headers, body }) => {
      const app = await requireApp(headers);
      const urls = Array.isArray(body.urls) ? body.urls.map(normalizeUrl).filter(Boolean) : [];
      if (urls.length > 200) throw new HttpError(400, 'too_many_urls', 'At most 200 links per call');
      const found = {};
      for (const url of new Set(urls)) {
        const fileId = (await storage.getMeta(app, `urls/${sourceKey(url)}`))?.fileId ?? null;
        const status = fileId ? await storage.fileStatus(app, fileId) : null;
        found[url] = status?.verified ? fileId : null;
      }
      return { found };
    },

    'POST /api/upload/start': async ({ body }) => {
      const session = await uploadSession(body);
      const name = cleanFileName(body.fileName);
      const type = fileTypeOfName(name);
      if (!name || !type) throw new HttpError(415, 'type_not_allowed', 'Allowed: PDF, PNG, JPEG, WebP, GIF, Word, Excel');
      const size = Number(body.size);
      if (!Number.isInteger(size) || size < 1) throw new HttpError(400, 'bad_size', 'size (bytes) is required');
      if (size > settings.maxUploadBytes) throw new HttpError(413, 'too_large', `At most ${settings.maxUploadBytes} bytes`);
      const fileId = randomUUID();
      const { url, headers: uploadHeaders } = await storage.signedUploadUrl({
        app: session.app,
        fileId,
        contentType: type.contentType,
        size,
        name,
        uploadedBy: session.sub,
        ttlSeconds: settings.uploadUrlTtlSeconds,
      });
      log({ event: 'upload_start', app: session.app, user: session.sub, file: fileId, name, size, row: session.row });
      return { fileId, kind: type.kind, uploadUrl: url, method: 'PUT', headers: uploadHeaders };
    },

    'POST /api/upload/thumb': async ({ body }) => {
      const session = await uploadSession(body);
      const { fileId } = await ownUpload(session, body.fileId);
      const contentType = String(body.contentType ?? '');
      if (!THUMB_TYPES.includes(contentType)) throw new HttpError(415, 'type_not_allowed', 'A preview must be WebP, PNG or JPEG');
      const size = Number(body.size);
      if (!Number.isInteger(size) || size < 1 || size > settings.maxThumbBytes) throw new HttpError(413, 'too_large', 'Preview too large');
      const { url, headers: uploadHeaders } = await storage.signedUploadUrl({
        app: session.app,
        fileId,
        part: 'thumb',
        contentType,
        size,
        uploadedBy: session.sub,
        ttlSeconds: settings.uploadUrlTtlSeconds,
      });
      return { uploadUrl: url, method: 'PUT', headers: uploadHeaders };
    },

    'POST /api/upload/finish': async ({ body }) => {
      const session = await uploadSession(body);
      const { fileId, head } = await ownUpload(session, body.fileId);
      await verifyUpload(session.app, fileId, head);
      const thumb = await storage.headFile(session.app, fileId, 'thumb');
      if (thumb && !(THUMB_TYPES.includes(thumb.contentType) && bytesMatchContentType(await storage.readHead(session.app, fileId, 1024, 'thumb'), thumb.contentType))) {
        await storage.deleteFile(session.app, fileId, 'thumb');
      }

      let savedToApp = false;
      let reason;
      const g = (await getSecrets()).glide?.[session.app];
      if (!g) reason = 'glide_not_configured';
      else {
        try {
          const values = { [g.uploadColumn]: fileId };
          // Always written when configured (empty when the ticket named no drawing), so an older value never matches.
          if (g.drawingRowColumn) values[g.drawingRowColumn] = session.drow ?? '';
          await glide.setColumns({ token: g.token, appId: g.appId, table: g.table, rowId: session.row, values });
          savedToApp = true;
        } catch (error) {
          reason = 'glide_write_failed';
          log({ event: 'glide_write_failed', app: session.app, row: session.row, file: fileId, message: error?.message });
        }
      }
      log({ event: 'upload_done', app: session.app, user: session.sub, file: fileId, size: head.size, row: session.row, drawingRow: session.drow, savedToApp });
      return { ...(await servableFile(session.app, fileId)), savedToApp, reason };
    },

    'POST /api/whoami': async ({ headers }) => {
      const user = await browseUser(headers);
      return { email: user.sub, app: user.app, until: new Date(user.exp * 1000).toISOString() };
    },

    'POST /api/thumbs/url': async ({ headers, body }) => {
      const user = await browseUser(headers);
      const fileId = String(body.fileId ?? '').toLowerCase();
      if (!isFileId(fileId)) throw new HttpError(400, 'bad_file_id', 'fileId is required');
      const file = await servableFile(user.app, fileId);
      const thumb = await storage.headFile(user.app, fileId, 'thumb');
      let part = 'thumb';
      let contentType = thumb?.contentType;
      if (!thumb) {
        // No picture made yet (e.g. a migrated file): the page draws page 1 of the file itself.
        if (file.kind === 'pdf' || file.kind === 'image') {
          part = 'original';
          contentType = file.contentType;
        } else if (file.kind === 'office' && file.previewReady) {
          part = 'preview.pdf';
          contentType = 'application/pdf';
        } else throw new HttpError(404, 'no_thumb', 'No preview for this file');
      }
      const url = await storage.signedReadUrl(user.app, fileId, part, settings.readUrlTtlSeconds);
      log({ event: 'thumb', app: user.app, user: user.sub, file: fileId, part });
      return { url, contentType, name: file.name };
    },
  };

  /**
   * Handles one request: { method, path, query, headers (lower-case), rawBody } → { statusCode, body } or, for
   * POST /api/tickets?format=url, { statusCode, text }: only the viewer link as plain text, because Glide's Call API
   * stores the whole response body in one column and the link can then be used as it is.
   */
  return async ({ method, path, query = {}, headers, rawBody }) => {
    const result = await handle({ method, path, query, headers, rawBody });
    if (method === 'POST' && path === '/api/tickets' && query.format === 'url') {
      if (result.statusCode === 200) return { statusCode: 200, text: result.body.viewerUrl };
      // Glide saves this reply into the column its Web Embed shows, so a refusal is also answered with a viewer link:
      // the page then explains the problem instead of the embed loading the text "error: …". The link carries only the
      // error code, and the real status is logged here.
      const code = /^[a-z_]{1,40}$/.test(result.body?.error ?? '') ? result.body.error : 'internal';
      log({ event: 'ticket_refused', status: result.statusCode, error: code });
      return { statusCode: 200, text: `${settings.publicBaseUrl}/view.html#e=${code}` };
    }
    return result;
  };

  async function handle({ method, path, query, headers, rawBody }) {
    const route = routes[`${method} ${path}`];
    try {
      if (!route) throw new HttpError(404, 'not_found', 'Not found');
      if ((rawBody?.length ?? 0) > MAX_BODY_BYTES) throw new HttpError(413, 'body_too_large', 'Request body too large');
      let body = {};
      const res = { cookies: [] };
      // ?body=log: the body is a drawing's version log as text, not JSON (see 'POST /api/tickets').
      if (rawBody && !(path === '/api/tickets' && query.body === 'log')) {
        try {
          body = JSON.parse(rawBody);
        } catch {
          throw new HttpError(400, 'bad_json', 'Body must be JSON');
        }
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'bad_json', 'Body must be a JSON object');
      const out = await route({ headers, body, query, rawBody, res });
      return res.cookies.length ? { statusCode: 200, body: out, cookies: res.cookies } : { statusCode: 200, body: out };
    } catch (error) {
      if (error instanceof HttpError) return { statusCode: error.statusCode, body: { error: error.code, message: error.message } };
      log({ event: 'error', path, message: error?.message, stack: error?.stack });
      return { statusCode: 500, body: { error: 'internal', message: 'Something went wrong' } };
    }
  }
};
