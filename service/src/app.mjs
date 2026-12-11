// The API, independent of AWS wiring so it can be tested with a fake storage.
//
//   POST /api/tickets          app secret   → ticket for a user and a set of files
//   POST /api/session          ticket       → session + the files' details
//   POST /api/files/url        session      → 60-second link to show one file
//   POST /api/files/download   session      → 60-second link to save one file (only if the ticket allowed it)
//   POST /api/uploads          app secret   → pre-signed upload for a new file
//   POST /api/uploads/complete app secret   → checks an upload's bytes and marks it verified
//
// Identity (the user's email) is accepted ONLY on /api/tickets, which needs the app secret. Every later step trusts
// nothing but our own signed tokens. A file is served only when verified and not blocked.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { bytesMatchContentType, cleanFileName, fileTypeOfName, isFileId, kindOfContentType } from './files.mjs';
import { TokenError, issueToken, verifyToken } from './tokens.mjs';

export class HttpError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

const EMAIL = /^[^\s@]+@([^\s@]+\.[^\s@]+)$/;
const MAX_BODY_BYTES = 64 * 1024;

const sha256 = (value) => createHash('sha256').update(String(value)).digest();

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

export const createApp = ({ settings, getSecrets, storage, log = (entry) => console.log(JSON.stringify(entry)), now = () => Date.now() }) => {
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

  const routes = {
    // Values may also come in the query string: Glide's Call API builds key/value query rows from columns, but its
    // body box takes either typed text or one column, so a JSON body with two column values is awkward to build there.
    'POST /api/tickets': async ({ headers, body: json, query }) => {
      const pick = (key) => json[key] ?? query[key];
      const body = { email: pick('email'), fileIds: pick('fileIds') ?? pick('fileId'), userId: pick('userId'), allowDownload: pick('allowDownload') };
      const app = await requireApp(headers);
      const email = checkUser(body.email);
      const fileIds = parseFileIds(body.fileIds);
      if (fileIds.length === 0) throw new HttpError(400, 'no_files', 'fileIds is required');
      if (fileIds.length > settings.maxFilesPerTicket) {
        throw new HttpError(400, 'too_many_files', `At most ${settings.maxFilesPerTicket} files per ticket`);
      }
      const bad = fileIds.find((id) => !isFileId(id));
      if (bad) throw new HttpError(400, 'bad_file_id', `Not a file id: ${bad.slice(0, 60)}`);
      for (const id of fileIds) await servableFile(app, id);

      const userId = body.userId == null ? '' : String(body.userId).slice(0, 200);
      const dl = parseAllowDownload(body.allowDownload);
      const { token, payload } = await issue('ticket', { app, sub: email, uid: userId, files: fileIds, dl }, settings.ticketTtlSeconds);
      log({ event: 'ticket', app, user: email, uid: userId, files: fileIds, download: dl, jti: payload.jti });
      return {
        ticket: token,
        // The ticket goes after '#', so it never reaches a server log or a Referer header.
        viewerUrl: `${settings.publicBaseUrl}/view.html#t=${token}`,
        expiresAt: new Date(payload.exp * 1000).toISOString(),
      };
    },

    'POST /api/session': async ({ body }) => {
      const ticket = await verify(body.ticket, 'ticket');
      const files = [];
      for (const id of ticket.files) {
        try {
          files.push(await servableFile(ticket.app, id));
        } catch (error) {
          if (!(error instanceof HttpError)) throw error; // a file blocked or removed since the ticket: left out
        }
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
        expiresAt: new Date(payload.exp * 1000).toISOString(),
        user: { email: ticket.sub },
        canDownload: dl,
        files,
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

      const fileId = randomUUID();
      const { url, headers: uploadHeaders } = await storage.signedUploadUrl({
        app,
        fileId,
        contentType: type.contentType,
        size,
        name,
        uploadedBy,
        ttlSeconds: settings.uploadUrlTtlSeconds,
      });
      log({ event: 'upload_start', app, user: uploadedBy, file: fileId, name, size });
      return { fileId, uploadUrl: url, method: 'PUT', headers: uploadHeaders };
    },

    'POST /api/uploads/complete': async ({ headers, body }) => {
      const app = await requireApp(headers);
      const fileId = String(body.fileId ?? '').toLowerCase();
      if (!isFileId(fileId)) throw new HttpError(400, 'bad_file_id', 'fileId is required');
      const head = await storage.headFile(app, fileId);
      if (!head) throw new HttpError(404, 'file_not_found', 'Nothing was uploaded for this file');
      const firstBytes = await storage.readHead(app, fileId);
      if (!bytesMatchContentType(firstBytes, head.contentType)) {
        await storage.deleteFile(app, fileId);
        log({ event: 'upload_rejected', app, file: fileId, reason: 'content does not match type' });
        throw new HttpError(415, 'content_mismatch', 'The file content does not match its type; it was removed');
      }
      await storage.markVerified(app, fileId);
      log({ event: 'upload_done', app, file: fileId, size: head.size });
      return servableFile(app, fileId);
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
      if (rawBody) {
        try {
          body = JSON.parse(rawBody);
        } catch {
          throw new HttpError(400, 'bad_json', 'Body must be JSON');
        }
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'bad_json', 'Body must be a JSON object');
      return { statusCode: 200, body: await route({ headers, body, query }) };
    } catch (error) {
      if (error instanceof HttpError) return { statusCode: error.statusCode, body: { error: error.code, message: error.message } };
      log({ event: 'error', path, message: error?.message, stack: error?.stack });
      return { statusCode: 500, body: { error: 'internal', message: 'Something went wrong' } };
    }
  }
};
