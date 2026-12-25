import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mobileDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspace = path.resolve(mobileDir, '..');
const source = path.join(workspace, 'royal-dam-erp-updated.html');
const destination = path.join(mobileDir, 'www', 'index.html');
await mkdir(path.dirname(destination), { recursive: true });
let html = await readFile(source, 'utf8');
html = html.replace("VERSION: '6.0.4'", "VERSION: '1.0-mobile'");
await writeFile(destination, html, 'utf8');
console.log(`Mobile web bundle prepared: ${destination}`);
