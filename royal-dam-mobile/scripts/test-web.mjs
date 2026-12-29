import { readFile } from 'node:fs/promises';
import path from 'node:path';

const file = path.resolve('www/index.html');
const html = await readFile(file, 'utf8');
const scripts = [...html.matchAll(/<script(?:[^>]*)>([\s\S]*?)<\/script>/gi)].map(match => match[1]).filter(Boolean);
for (const script of scripts) new Function(script);
const required = ['loginServer', 'btnSaveServer', 'royal_dam_server', "VERSION: '1.0-mobile'"];
for (const marker of required) if (!html.includes(marker)) throw Error(`Missing mobile marker: ${marker}`);
console.log(`PASS: mobile web bundle parses (${scripts.length} scripts)`);
