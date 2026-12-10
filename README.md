# Wootz file service

Private file storage with a secure viewer that apps (first: the Wootz.Browser Glide app) show in a Web Embed.
Apps store only a **file id**; opening a file needs a ticket from the app's server-side call. See [PLAN.md](PLAN.md)
for the design.

```
service/   API (Lambda): tickets, sessions, 60-second S3 links, uploads      npm test
web/       viewer page (PDF via pdf.js, images); npm run build → web/dist
infra/     CloudFormation: file bucket, one Lambda (page + API) on a Function URL, secret
scripts/   deploy.sh · add-app.sh · upload-file.mjs · dev-server.mjs
drawing-viewer.html   the older GitHub Pages viewer (unchanged)
```

## Try it locally (no AWS)

```bash
cd web && npm install && npm run build && cd ..
node scripts/dev-server.mjs ~/folder-with-pdfs-and-images
# open one of the printed links
```

## Deploy

```bash
scripts/deploy.sh                       # stack "wootz-files" in ap-south-1; prints the address (…lambda-url…on.aws)
scripts/add-app.sh wootz-browser        # prints the app secret once
```

Lean setup: one S3 bucket for files, one Lambda that serves both the viewer page and `/api/*` from its Function URL
(so page and API share one origin), and one secret. The deploy script uploads the code straight into the Lambda, so
there is no artifacts bucket, site bucket, API Gateway or CloudFront. The Lambda sets the page's security headers
(CSP with `frame-ancestors` = the Glide app, HSTS, nosniff, no-referrer) itself.

Settings: `FRAME_ANCESTORS` (Glide app origin), `EMAIL_DOMAINS`, `MAX_CONCURRENCY` (default 30, caps cost).

Custom domain (e.g. `files.wootz.work`) is not possible on a Function URL directly; it needs CloudFront in front
(certificate in us-east-1 + CNAME at GoDaddy). Add that later only if the `on.aws` address is a problem.

## Glide setup (opening a file)

1. Each row with a file has a text column **fileId** (filled by the uploader or the migration).
2. Add a **user-specific** text column **viewerUrl** to that table.
3. Make the action on "Open" a sequence:
   1. **Call API**: `POST <base>/api/tickets`
      - Header `Authorization: Bearer <app secret>`, header `Content-Type: application/json`
      - Body: `{"email": "<Signed-in user email>", "userId": "<Signed-in user Row ID>", "fileIds": ["<fileId>"]}`
        (several files: a joined list of file ids, comma-separated, as `"fileIds": "<joined list>"`)
      - Optional `"allowDownload": false` hides Download for this open (default: allowed). Use it per role, e.g.
        `"allowDownload": "<If-then-else column: true for staff who may download>"`.
      - Save the result JSON into a column, then **Query JSON** `viewerUrl` into the **viewerUrl** column.
   2. **Show detail screen** with a **Web Embed** whose URL is **viewerUrl**.
4. The link works for about 90 seconds and only for that user and those files.
5. Viewer controls (as in drawing-viewer.html): zoom out / % (fit width) / zoom in / fit page, Ctrl/⌘ + wheel and pinch
   zoom, full screen, and **⋯ → Download** when allowed. There is no "open in new tab". Full screen and Download need the
   Web Embed frame to allow them; if Glide's frame does not, the full screen button is hidden and Download shows a
   message (nothing is opened outside the frame).

## Upload files (until the uploader page exists)

```bash
FILES_URL=<base> FILES_APP_SECRET=<app secret> node scripts/upload-file.mjs you@wootz.work drawing.pdf
```

## Security notes

- Identity is taken only from `/api/tickets` (needs the app secret, which only Glide's server-side Call API holds).
- Tickets ~90 s, sessions 15 min, S3 links 60 s; all HMAC-signed, nothing stored. Views are logged in CloudWatch
  (`/aws/lambda/wootz-files-api`: event `view`, user, file).
- Files are only served after upload is completed and the bytes match the declared type (S3 tag `verified=true`).
  Upload links are create-only (`If-None-Match: *`) and expire in 5 minutes, so a checked file cannot be replaced.
- Download is a separate call (`/api/files/download`), allowed only if the ticket allowed it, and logged (event `download`).
- Block one file: `aws s3api put-object-tagging --bucket <files bucket> --key files/<app>/<fileId>/original --tagging 'TagSet=[{Key=blocked,Value=true}]'`.
- Rotate an app secret: run `scripts/add-app.sh <app>` again. Rotate the signing key: change `signingKey` in the
  secret (every open ticket/session stops working).

### Known limits (accepted for now)

- **The app secret is the root of trust.** Anyone with it (Glide editors of the app) can mint a ticket for any email and
  file. Who may open which file is decided in Glide. Keep editor access small; rotate the secret when someone leaves.
- **Tickets and sessions are bearer tokens** until they expire (90 s / 15 min): a leaked viewer link works for that
  time. Making tickets single-use needs a small DynamoDB table (planned if needed).
- **No download / copy / print is a deterrent only.** Screenshots, phone cameras and dev tools cannot be stopped.
  The real controls are the short links, per-user logs and the per-open Download permission.
- **Abuse / cost:** the Function URL is public; the only throttle is the Lambda's reserved concurrency (30 at once),
  which caps cost but lets a flood crowd out real users. If that becomes a concern, put CloudFront + AWS WAF (rate rule)
  in front.
