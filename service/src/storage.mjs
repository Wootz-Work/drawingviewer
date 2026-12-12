// S3 access. The bucket is private; files are reached only through short-lived pre-signed links made here.
//
// Layout:  files/<app>/<fileId>/original      the uploaded file (metadata: name, uploaded-by; ContentType)
//          files/<app>/<fileId>/preview.pdf   Word / Excel preview (phase 2)
//          files/<app>/<fileId>/thumb          small picture of page 1 (WebP/PNG/JPEG), made by the uploader page
//          files/<app>/_meta/…                 small JSON records: link → file id index, version lists of tickets
//
// Tags on the original:
//   verified=true   set by /api/uploads/complete once the bytes were checked; nothing unverified is ever served
//   blocked=true    set by hand to stop a file being served
import {
  DeleteObjectCommand,
  GetObjectCommand,
  GetObjectTaggingCommand,
  HeadObjectCommand,
  PutObjectCommand,
  PutObjectTaggingCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const APP_ID = /^[a-z0-9][a-z0-9-]{1,40}$/;

export const fileKey = (app, fileId, part = 'original') => {
  if (!APP_ID.test(app)) throw new Error('Invalid app id');
  return `files/${app}/${fileId}/${part}`;
};

const META_PATH = /^[a-z]+\/[A-Za-z0-9_-]{8,80}$/;
export const metaKey = (app, path) => {
  if (!APP_ID.test(app)) throw new Error('Invalid app id');
  if (!META_PATH.test(path)) throw new Error('Invalid meta path');
  return `files/${app}/_meta/${path}.json`;
};

const isNotFound = (error) => error?.name === 'NotFound' || error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404;

const decodeName = (value) => {
  try {
    return decodeURIComponent(value ?? '');
  } catch {
    return value ?? '';
  }
};

/** Content-Disposition for saving a file under its own name (RFC 6266, with a plain fallback). */
export const attachmentDisposition = (name) => {
  const plain = String(name || 'file').replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(name || 'file')}`;
};

export const createStorage = ({ bucket, region, client = new S3Client({ region }) }) => {
  /** The file's details, or null when there is no such file. */
  const headFile = async (app, fileId, part = 'original') => {
    try {
      const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: fileKey(app, fileId, part) }));
      return {
        contentType: head.ContentType ?? 'application/octet-stream',
        size: head.ContentLength ?? 0,
        name: decodeName(head.Metadata?.name),
        uploadedBy: head.Metadata?.uploadedby ?? '',
        source: head.Metadata?.source ?? '',
        lastModified: head.LastModified?.toISOString?.() ?? null,
      };
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  };

  const readTags = async (app, fileId) => {
    const res = await client.send(new GetObjectTaggingCommand({ Bucket: bucket, Key: fileKey(app, fileId) }));
    return res.TagSet ?? [];
  };

  /** { verified, blocked } of a file, or null when there is no such file. */
  const fileStatus = async (app, fileId) => {
    try {
      const tags = await readTags(app, fileId);
      const has = (key) => tags.some((t) => t.Key === key && t.Value === 'true');
      return { verified: has('verified'), blocked: has('blocked') };
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  };

  /** Marks a checked upload as verified, keeping any other tag (e.g. blocked). */
  const markVerified = async (app, fileId) => {
    const others = (await readTags(app, fileId)).filter((t) => t.Key !== 'verified');
    await client.send(
      new PutObjectTaggingCommand({
        Bucket: bucket,
        Key: fileKey(app, fileId),
        Tagging: { TagSet: [...others, { Key: 'verified', Value: 'true' }] },
      }),
    );
  };

  /**
   * A link that reads the file for `ttlSeconds`. Shown inline by default; with `downloadName` the browser is told to
   * save it under that name.
   */
  const signedReadUrl = (app, fileId, part, ttlSeconds, { downloadName } = {}) =>
    getSignedUrl(
      client,
      new GetObjectCommand({
        Bucket: bucket,
        Key: fileKey(app, fileId, part),
        ResponseContentDisposition: downloadName ? attachmentDisposition(downloadName) : 'inline',
        ResponseCacheControl: 'private, no-store',
      }),
      { expiresIn: ttlSeconds },
    );

  /**
   * A link that CREATES a new file of exactly `size` bytes of `contentType`, for `ttlSeconds`. It can never replace a
   * file (If-None-Match: *), so nothing can be swapped in after /api/uploads/complete has checked the bytes.
   */
  const signedUploadUrl = async ({ app, fileId, part = 'original', contentType, size, name, uploadedBy, source, ttlSeconds }) => {
    const metadata = { name: encodeURIComponent(name ?? ''), uploadedby: uploadedBy ?? '' };
    if (source) metadata.source = source; // sha256 of the public link a migrated file came from
    const url = await getSignedUrl(
      client,
      new PutObjectCommand({
        Bucket: bucket,
        Key: fileKey(app, fileId, part),
        ContentType: contentType,
        ContentLength: size,
        IfNoneMatch: '*',
        // The metadata travels in the signed query string (the presigner moves x-amz-* headers there).
        Metadata: metadata,
      }),
      { expiresIn: ttlSeconds, signableHeaders: new Set(['content-type', 'content-length', 'if-none-match']) },
    );
    // Signed headers: the uploader must send exactly these, and exactly `size` bytes.
    return { url, headers: { 'Content-Type': contentType, 'If-None-Match': '*' } };
  };

  /** The first `bytes` bytes of a file (or of one of its parts). */
  const readHead = async (app, fileId, bytes = 1024, part = 'original') => {
    const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: fileKey(app, fileId, part), Range: `bytes=0-${bytes - 1}` }));
    return Buffer.from(await res.Body.transformToByteArray());
  };

  const deleteFile = (app, fileId, part = 'original') => client.send(new DeleteObjectCommand({ Bucket: bucket, Key: fileKey(app, fileId, part) }));

  /** A small JSON record under files/<app>/_meta/. */
  const putMeta = (app, path, value) =>
    client.send(
      new PutObjectCommand({ Bucket: bucket, Key: metaKey(app, path), Body: JSON.stringify(value), ContentType: 'application/json' }),
    );

  /** The JSON record, or null when there is none. */
  const getMeta = async (app, path) => {
    try {
      const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: metaKey(app, path) }));
      return JSON.parse(await res.Body.transformToString());
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  };

  return { headFile, fileStatus, markVerified, signedReadUrl, signedUploadUrl, readHead, deleteFile, putMeta, getMeta };
};
