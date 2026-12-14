// Builds dist/: the viewer page plus the parts of pdf.js it loads, all served from our own domain.
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, 'dist');
const pdfjs = join(root, 'node_modules', 'pdfjs-dist');
const vendor = join(dist, 'vendor', 'pdfjs');

rmSync(dist, { recursive: true, force: true });
mkdirSync(vendor, { recursive: true });

for (const file of ['view.html', 'viewer.js', 'viewer.css', 'upload.html', 'upload.js', 'thumb.html', 'thumb.js']) cpSync(join(root, 'src', file), join(dist, file));

// The legacy build also runs on older phone browsers.
cpSync(join(pdfjs, 'legacy', 'build', 'pdf.min.mjs'), join(vendor, 'pdf.min.mjs'));
cpSync(join(pdfjs, 'legacy', 'build', 'pdf.worker.min.mjs'), join(vendor, 'pdf.worker.min.mjs'));
for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) cpSync(join(pdfjs, dir), join(vendor, dir), { recursive: true });

console.log(`Built ${dist}`);
