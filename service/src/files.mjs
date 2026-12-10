// File types the service accepts, and how each is shown.
//
// kind 'pdf' and 'image' are drawn by the viewer as they are. kind 'office' (Word / Excel) is shown through a PDF
// preview made after upload (phase 2); until that exists the viewer says the preview is not ready.

export const FILE_TYPES = {
  pdf: { contentType: 'application/pdf', kind: 'pdf' },
  png: { contentType: 'image/png', kind: 'image' },
  jpg: { contentType: 'image/jpeg', kind: 'image' },
  jpeg: { contentType: 'image/jpeg', kind: 'image' },
  webp: { contentType: 'image/webp', kind: 'image' },
  gif: { contentType: 'image/gif', kind: 'image' },
  docx: { contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'office' },
  xlsx: { contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'office' },
  doc: { contentType: 'application/msword', kind: 'office' },
  xls: { contentType: 'application/vnd.ms-excel', kind: 'office' },
};

const KIND_BY_CONTENT_TYPE = Object.fromEntries(Object.values(FILE_TYPES).map((t) => [t.contentType, t.kind]));

export const kindOfContentType = (contentType) => KIND_BY_CONTENT_TYPE[contentType] ?? null;

/** The file type for a file name, from its extension; null when not accepted. */
export const fileTypeOfName = (fileName) => {
  const match = /\.([a-z0-9]{1,5})$/i.exec(String(fileName ?? ''));
  return match ? (FILE_TYPES[match[1].toLowerCase()] ?? null) : null;
};

/**
 * Whether a file's first bytes match its declared content type. The declared type comes from the uploader and is
 * not trusted on its own: a renamed file must not be served as something it is not.
 */
export const bytesMatchContentType = (head, contentType) => {
  const b = Buffer.from(head);
  const starts = (...sig) => sig.every((v, i) => b[i] === v);
  switch (contentType) {
    case 'application/pdf':
      return b.subarray(0, 1024).toString('latin1').includes('%PDF-');
    case 'image/png':
      return starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case 'image/jpeg':
      return starts(0xff, 0xd8, 0xff);
    case 'image/gif':
      return b.subarray(0, 6).toString('latin1') === 'GIF87a' || b.subarray(0, 6).toString('latin1') === 'GIF89a';
    case 'image/webp':
      return b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP';
    case FILE_TYPES.docx.contentType:
    case FILE_TYPES.xlsx.contentType:
      return starts(0x50, 0x4b, 0x03, 0x04); // zip
    case FILE_TYPES.doc.contentType:
    case FILE_TYPES.xls.contentType:
      return starts(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1); // OLE compound file
    default:
      return false;
  }
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const isFileId = (value) => typeof value === 'string' && UUID.test(value);

/** A safe display name: no folders, no control characters, at most 200 characters. */
export const cleanFileName = (value) =>
  String(value ?? '')
    .split(/[\\/]/)
    .pop()
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 200);
