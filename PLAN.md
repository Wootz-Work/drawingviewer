# Secure file viewer — plan

A standalone file service for Wootz apps (first user: the Wootz.Browser Glide app). Files live in a private S3
bucket. Apps such as Glide store only a file ID; they never hold a link that opens a file.

Phase 1 (this branch): the **viewer**. Thumbnails and the uploader UI come later.

## How a file is opened

```
Glide (tap "Open drawing")
  └─ Call API action, run on Glide's servers
       POST /api/tickets            Authorization: Bearer <app secret>
       { email, userId, fileIds }   ← the signed-in user, filled in by Glide
     ◄── { ticket, viewerUrl }      viewerUrl = /view.html#t=<ticket>, valid ~90 s
  └─ Glide saves viewerUrl in a per-user column and opens a screen whose Web Embed shows it

Viewer page (in the Web Embed)
  POST /api/session  { ticket }           ◄── short session (15 min) + the files' names and types
  POST /api/files/url { session, fileId } ◄── S3 link valid 60 s, fetched in the background
  draws the file on a canvas exactly as it is (no marks on the drawing); the viewer's email is shown in the
  top bar; no download, no print, no text selection
```

Rules:

- A user's identity is accepted **only** from `/api/tickets`, which needs the app secret. Glide's Call API runs on
  Glide's servers, so the secret never reaches a browser. The viewer URL carries a ticket, never an identity or a
  file link.
- A ticket is tied to one user, one app and the listed files, and expires in about 90 seconds. A session lasts
  15 minutes. Both are HMAC-signed by us; nothing is stored.
- S3 links last 60 seconds and are fetched by script, never shown.
- Users must have an allowed email domain (default `wootz.work`).
- The page can only be framed by the allowed Glide origins (`frame-ancestors`), and the API only answers our page.

## Storage (no database in phase 1)

Bucket `wootz-files-<account>` (private, encrypted, versioned, all public access blocked).

```
files/<app>/<fileId>/original.<ext>   the file; metadata: name, uploaded-by, content type
files/<app>/<fileId>/preview.pdf      Word/Excel converted to PDF (phase 2)
```

`fileId` is a random UUID we create. Blocking a file = tag `blocked=true`; the API checks it before handing out a link.

## API

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/api/tickets` | app secret | Ticket for a user and a set of files |
| POST | `/api/session` | ticket | Session + file list for the viewer |
| POST | `/api/files/url` | session | 60-second S3 link for one file |
| POST | `/api/uploads` | app secret | Pre-signed upload for a new file (used by the import script and, later, the uploader) |
| POST | `/api/uploads/complete` | app secret | Checks the uploaded file and returns its details |

## AWS

One CloudFormation stack (`infra/template.yaml`), region ap-south-1:

- S3 files bucket (private; files are read with 60-second presigned links).
- One Lambda (Node 22) on a Function URL that serves the viewer page and `/api/*` from the same origin, and sets
  the security headers (CSP with `frame-ancestors`, HSTS, nosniff). Reserved concurrency caps cost.
- Secrets Manager secret with the signing key and one secret per app.
- Later, only if needed: CloudFront (+ WAF) in front for a custom domain such as `files.wootz.work`.

## Phases

1. Viewer: PDFs and images (this branch).
2. Word/Excel → PDF preview (LibreOffice Lambda on upload); the viewer shows the preview.
3. Uploader page for Glide (ticket purpose `upload`), writing `fileId` back to the Glide row.
4. Migration of existing Glide/imgix files into the bucket.
5. Thumbnails (open question: Glide serves card images through its own public image cache).

## Still to confirm

- Glide fills the signed-in user's email on its own servers, so a user can't change it (test by tampering).
- Glide's Call API → save result → open screen is fast enough on web and mobile.
- Glide's Web Embed lets the page run scripts and fetch from our API.
