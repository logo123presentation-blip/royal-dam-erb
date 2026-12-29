import { execFile } from 'node:child_process';
import { access, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const AUTODESK = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Autodesk');
const EXPORT_HELP = 'احفظه من AutoCAD بالأمر Save As بصيغة DXF ثم ارفع ملف DXF.';

async function findConsole() {
  const versions = (await readdir(AUTODESK).catch(() => [])).filter(name => /^AutoCAD .*\d{4}$/.test(name)).sort().reverse();
  for (const version of versions) {
    const folder = path.join(AUTODESK, version);
    // A half-installed version has the program but not this library.
    try { await access(path.join(folder, 'AcPal.dll')); await access(path.join(folder, 'accoreconsole.exe')); return path.join(folder, 'accoreconsole.exe'); } catch {}
  }
  return null;
}

// DWG is a closed format, so AutoCAD on this computer converts a copy of the file to DXF.
export async function dwgToDxf(buffer) {
  const program = await findConsole();
  if (!program) throw new Error(`لفتح ملفات DWG مباشرة يجب أن يكون AutoCAD مثبتًا على الكمبيوتر الرئيسي. ${EXPORT_HELP}`);
  if (!/^AC\d{4}/.test(buffer.toString('latin1', 0, 6))) throw new Error('ملف DWG تالف أو غير صالح.');
  const folder = await mkdtemp(path.join(tmpdir(), 'royal-dwg-'));
  try {
    const [drawing, script, output] = ['in.dwg', 'run.scr', 'out.dxf'].map(name => path.join(folder, name));
    await writeFile(drawing, buffer);
    await writeFile(script, `FILEDIA\n0\n_.DXFOUT\n"${output.replaceAll('\\', '/')}"\n16\n_.QUIT\n_Y\n`);
    await new Promise(resolve => execFile(program, ['/i', drawing, '/s', script], { timeout: 120_000, windowsHide: true, maxBuffer: 20_000_000 }, resolve));
    // The console's exit code says little, so the converted file itself is the proof.
    return await readFile(output).catch(() => { throw new Error(`تعذر على AutoCAD فتح ملف DWG. ${EXPORT_HELP}`); });
  } finally { await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {}); }
}
