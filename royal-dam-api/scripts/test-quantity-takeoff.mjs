import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { PDFDocument } from 'pdf-lib';
import * as XLSX from 'xlsx';
import { askGemini, calculateTotals, extractWithGemini, normalizeItems, normalizeUploadedFilename, parseGeminiItems } from '../src/services/quantityTakeoff.js';
import { buildQuantityTakeoffWorkbook } from '../src/services/quantityTakeoffExcel.js';

const items = normalizeItems([{ i: '1.1.2', description: 'خرسانة', unit: 'م3', quantity: 2, unit_price: 150 }]);
assert.equal(items[0].itemNo, '1.1.2');
assert.equal(normalizeItems([{ i: '1', description: 'قسم أعمال' }])[0].quantity, 0);
assert.deepEqual(normalizeItems([{ i: 'F1', description: 'قاعدة', location: 'الأساسات', unit: 'عدد', quantity: 3, p: 'صفحة 6' }])[0].reference, 'صفحة 6');
assert.deepEqual(calculateTotals(items), { itemCount: 1, total: 300 });
assert.equal(normalizeItems([{ description: 'وصف بند '.repeat(100), quantity: 1 }]).length, 1);
assert.equal(normalizeItems([{ description: 'وصف بند '.repeat(600), quantity: 1 }])[0].description.length, 4000);
// One odd row must not throw away the whole file.
const odd = normalizeItems([{ d: 'أ', q: '1,250.5' }, { d: 'ب', q: '١٢٫٥' }, { d: 'خصم فتحات', q: -3 }, { d: 'ج', q: 'حسب الموقع' }, { d: '', q: 4 }, null]);
assert.deepEqual(odd.map(item => item.quantity), [1250.5, 12.5, -3, 0]);
assert.match(odd[3].notes, /حسب الموقع/);
assert.equal(parseGeminiItems('{"items":[{"description":"حديد","unit":"طن","quantity":3,"unit_price":100}]}')[0].total, 300);
assert.deepEqual(parseGeminiItems('```json {"items":[{"d":"حديد","q":1}]} ```')[0].description, 'حديد');
const arabicFilename = 'مخطط الحصر.xlsx';
assert.equal(normalizeUploadedFilename(Buffer.from(arabicFilename, 'utf8').toString('latin1')), arabicFilename);
assert.equal(normalizeUploadedFilename('takeoff.xlsx'), 'takeoff.xlsx');

const pdfDocument = await PDFDocument.create();
pdfDocument.addPage(); pdfDocument.addPage();
const pdfBuffer = Buffer.from(await pdfDocument.save());
const reply = (rows, extra = {}) => ({ text: JSON.stringify({ items: rows }), ...extra });
const failure = (status, message) => Object.assign(new Error(message), { status });
const fake = generateContent => () => ({ models: { generateContent } });
const pdfOf = async count => { const document = await PDFDocument.create(); for (let index = 0; index < count; index++) document.addPage(); return Buffer.from(await document.save()); };
const pdfFile = (buffer = pdfBuffer) => ({ originalname: 'test.pdf', mimetype: 'application/pdf', buffer });

let generationParameters;
const extracted = await extractWithGemini(pdfFile(), { apiKey: 'test-key', clientFactory: fake(async parameters => { generationParameters = parameters; return reply([{ d: 'خرسانة', u: 'م3', q: 4, unit_price: 20, p: 'صفحة 2' }]); }) });
assert.equal(generationParameters.model, 'gemini-helium');
assert.equal(generationParameters.config.thinkingConfig.thinkingLevel, 'LOW');
assert.equal(generationParameters.config.responseMimeType, 'application/json');
assert.match(generationParameters.contents[0].parts[0].text, /قم بعمل حصر شامل ودقيق/);
assert.equal(generationParameters.contents[0].parts[1].inlineData.data, pdfBuffer.toString('base64'));
assert.equal(extracted.items[0].total, 80);
assert.deepEqual(extracted.unread, []);

// Long PDFs are read in parts, in page order.
const split = await extractWithGemini(pdfFile(await pdfOf(5)), { apiKey: 'k', clientFactory: fake(async parameters => reply([{ d: parameters.contents[0].parts[0].text.match(/pages (\d+-\d+)/)[1], q: 1 }])) });
assert.deepEqual(split.items.map(item => [item.description, item.reference]), [['1-4', 'الصفحات 1-4'], ['5-5', 'الصفحات 5-5']]);

// An answer that hits the length limit is asked again in halves, not failed.
const halves = await extractWithGemini(pdfFile(await pdfOf(4)), { apiKey: 'k', clientFactory: fake(async parameters => {
  const range = parameters.contents[0].parts[0].text.match(/pages (\d+-\d+)/)[1];
  return range === '1-4' ? reply([], { candidates: [{ finishReason: 'MAX_TOKENS' }] }) : reply([{ d: range, q: 1 }]);
}) });
assert.deepEqual(halves.items.map(item => item.description), ['1-2', '3-4']);

// A part that fails stays visible in the result.
const partial = await extractWithGemini(pdfFile(await pdfOf(5)), { apiKey: 'k', clientFactory: fake(async parameters => {
  if (/pages 5-5/.test(parameters.contents[0].parts[0].text)) throw failure(400, 'bad page');
  return reply([{ d: 'بند', q: 2 }]);
}) });
assert.deepEqual(partial.unread, ['الصفحات 5-5']);
assert.match(partial.items[1].description, /لم تتم قراءة/);

// Quota, retired model, timeout and broken JSON all move on to the next model or key.
for (const [label, error] of [['quota', failure(429, 'RESOURCE_EXHAUSTED PerDay')], ['retired', failure(404, 'no longer available')], ['timeout', new Error('This operation was aborted')], ['json', null]]) {
  const attempts = [];
  const result = await extractWithGemini(pdfFile(), { apiKey: 'key-1', apiKeys: ['key-2'], clientFactory: key => fake(async parameters => {
    attempts.push(`${key}:${parameters.model}`);
    if (parameters.model !== 'gemini-3.5-flash') { if (error) throw error; return { text: 'not json' }; }
    return reply([{ d: 'ok', q: 1 }]);
  })() });
  assert.deepEqual(attempts, ['key-1:gemini-helium', 'key-2:gemini-helium', 'key-1:gemini-3.5-flash'], label);
  assert.equal(result.items.length, 1);
}
// When only the lite model is left, its drawing counts are flagged for checking.
const lite = await extractWithGemini(pdfFile(), { apiKey: 'k', clientFactory: fake(async parameters => { if (parameters.model !== 'gemini-3.5-flash-lite') throw failure(429, 'RESOURCE_EXHAUSTED PerDay'); return reply([{ d: 'C1', q: 3, n: 'محور أ' }]); }) });
assert.match(lite.items[0].notes, /راجع الكمية - محور أ/);
assert.equal(extracted.items[0].notes, '');
let busyCalls = 0;
await extractWithGemini(pdfFile(), { apiKey: 'k', clientFactory: fake(async parameters => { assert.equal(parameters.model, 'gemini-helium'); if (!busyCalls++) throw failure(503, 'high demand'); return reply([{ d: 'ok', q: 1 }]); }) });
assert.equal(busyCalls, 2);
const quotaAttempts = [];
await assert.rejects(extractWithGemini(pdfFile(), { apiKey: 'k', clientFactory: fake(async parameters => { quotaAttempts.push(parameters.model); throw new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}'); }) }), error => { assert.match(error.message, /تم بلوغ الحد اليومي/); assert.equal(error.status, 429); return true; });
assert.equal(new Set(quotaAttempts).size, quotaAttempts.length);
await assert.rejects(extractWithGemini(pdfFile(), { apiKey: 'k', clientFactory: fake(async () => ({ text: 'not json' })) }), /valid JSON/);
await assert.rejects(extractWithGemini({ originalname: 'empty.pdf', buffer: Buffer.alloc(0) }, { apiKey: 'test-key' }), /فارغ/);
await assert.rejects(extractWithGemini({ originalname: 'corrupt.pdf', mimetype: 'application/pdf', buffer: Buffer.from('not a pdf') }, { apiKey: 'test-key' }), /PDF/);
await assert.rejects(extractWithGemini({ originalname: 'short.pdf', mimetype: 'application/pdf', buffer: pdfBuffer }, { apiKey: '' }), /GEMINI_API_KEY/);

const sourceBook = new ExcelJS.Workbook();
const sourceSheet = sourceBook.addWorksheet('مقايسة');
sourceSheet.addRow(['البند', 'الوحدة', 'الكمية', 'سعر الوحدة']);
sourceSheet.addRow(['خرسانة مسلحة', 'م3', 12, 850]);
const sourceBuffer = Buffer.from(await sourceBook.xlsx.writeBuffer());
let workbookContents;
// Big sheets are read in parts, old .xls files work, and a lazy short answer is asked again.
const bigBook = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(bigBook, XLSX.utils.aoa_to_sheet([['البند', 'الكمية'], ...Array.from({ length: 249 }, (_, index) => [`بند ${index + 1}`, index + 1])]), 'كميات');
for (const [name, bookType] of [['big.xlsx', 'xlsx'], ['old.xls', 'biff8']]) {
  let calls = 0;
  const result = await extractWithGemini({ originalname: name, buffer: XLSX.write(bigBook, { type: 'buffer', bookType }) }, { apiKey: 'k', clientFactory: fake(async parameters => {
    const rows = parameters.contents[0].parts[1].text.split('Rows to extract:\n').at(-1).split('\n').map(line => line.split('\t')).filter(cells => /^بند/.test(cells[1]));
    return reply((calls++ ? rows : rows.slice(0, 5)).map(cells => ({ d: cells[1], q: Number(cells[2]) })));
  }) });
  assert.equal(calls, 5);
  assert.deepEqual(result.items.map(item => item.quantity), Array.from({ length: 249 }, (_, index) => index + 1));
}
const workbookTakeoff = await extractWithGemini({
  originalname: 'مقايسة.xlsx', mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: sourceBuffer,
}, {
  apiKey: 'test-key', clientFactory: () => ({ models: { generateContent: async parameters => {
    workbookContents = parameters.contents[0].parts[1].text;
    return { text: '{"items":[{"c":"خرسانة","d":"خرسانة مسلحة","u":"م3","q":12,"unit_price":850,"p":"صفحة 17 - بند 1","n":"تفصيل"}]}' };
  } } }),
});
assert.match(workbookContents, /مقايسة/);
assert.match(workbookContents, /خرسانة مسلحة\tم3\t12\t850/);
assert.equal(workbookTakeoff.items[0].total, 10200);
await assert.rejects(extractWithGemini({ originalname: 'empty.xlsx', buffer: Buffer.from('not a workbook') }, { apiKey: 'test-key' }), /Excel|ملف/);
await assert.rejects(extractWithGemini({ originalname: 'drawing.dwg', buffer: Buffer.from('binary') }, { apiKey: 'test-key' }), /DWG/);
let dxfPrompt = '';
const dxfResult = await extractWithGemini({ originalname: 'drawing.dxf', buffer: Buffer.from('0\nSECTION\n2\nENTITIES\n0\nINSERT\n2\nF1\n0\nINSERT\n2\nF1\n0\nTEXT\n1\nF1 footing\n0\nENDSEC\n0\nEOF\n', 'utf8') }, {
  apiKey: 'test-key', clientFactory: () => ({ models: { generateContent: async parameters => { dxfPrompt = parameters.contents[0].parts[1].text; return { text: '{"items":[{"d":"قاعدة F1","u":"قطعة","q":2,"p":"DXF"}]}' }; } } }),
});
assert.equal(dxfResult.items[0].quantity, 2);
assert.match(dxfPrompt, /blockInsertCounts/);
assert.match(dxfPrompt, /F1/);

let chatParameters;
const englishAnswer = await askGemini('How do I calculate concrete volume?', {
  apiKey: 'test-key', clientFactory: () => ({ models: { generateContent: async parameters => {
    chatParameters = parameters;
    return { text: 'Multiply length by width by depth.' };
  } } }),
});
assert.match(chatParameters.config.systemInstruction, /For an English message, answer in English/);
assert.match(chatParameters.config.systemInstruction, /Never default to Arabic/);
assert.equal(chatParameters.config.temperature, 0);
assert.equal(chatParameters.config.maxOutputTokens, 32768);
assert.equal(chatParameters.contents[0].role, 'user');
assert.equal(englishAnswer, 'Multiply length by width by depth.');
let historyParameters;
await askGemini('Continue the calculation.', {
  apiKey: 'test-key',
  history: [{ role: 'user', content: 'The slab is 5 by 4 by 0.2.' }, { role: 'model', content: 'The volume is 4 m3.' }],
  clientFactory: () => ({ models: { generateContent: async parameters => { historyParameters = parameters; return { text: 'Add reinforcement next.' }; } } }),
});
assert.equal(historyParameters.model, 'gemini-3.5-flash');
assert.equal(historyParameters.contents.length, 3);
assert.equal(historyParameters.contents[1].role, 'model');
const extractionAnswer = await askGemini('extract the quantities', {
  apiKey: 'test-key',
  files: [{ originalname: 'drawing.pdf', mimetype: 'application/pdf', buffer: pdfBuffer }],
  clientFactory: () => ({
    models: { generateContent: async parameters => {
      assert.equal(parameters.model, 'gemini-helium');
      return { text: '{"items":[{"i":"C1","d":"Column | C1","u":"عدد","q":3,"n":"صفحة 5"}]}' };
    } },
  }),
});
assert.match(extractionAnswer, /\| # \| رقم البند \| الوصف/);
assert.match(extractionAnswer, /Column \/ C1/);
assert.match(await askGemini('ما حجم الخرسانة؟', { apiKey: 'test-key', clientFactory: () => ({ models: { generateContent: async () => ({ text: '' }) } }) }), /لم تصل إجابة/);
assert.match(await askGemini('What is the concrete volume?', { apiKey: 'test-key', clientFactory: () => ({ models: { generateContent: async () => ({ text: '' }) } }) }), /did not return an answer/);

const buffer = await buildQuantityTakeoffWorkbook({ items: workbookTakeoff.items, sourceFiles: [{ name: 'مقايسة.xlsx' }], total: 10200 });
const workbook = new ExcelJS.Workbook();
await workbook.xlsx.load(buffer);
assert.equal(workbook.getWorksheet('حصر الكميات').getCell('I7').value.formula, 'SUM(G7:H7)');
assert.match(workbook.getWorksheet('حصر الكميات').getCell('B7').value, /خرسانة مسلحة/);
assert.equal(workbook.getWorksheet('حصر الكميات').getCell('E7').value, 12);
assert.equal(workbook.getWorksheet('حصر الكميات').getCell('E8').value.result, 12);
assert.equal(workbook.getWorksheet('حصر الكميات').getCell('I8').value.result, 12);
assert.doesNotMatch(workbook.getWorksheet('حصر الكميات').getCell('B7').value, /المصدر|صفحة 17 - بند 1/);
assert.equal(workbook.getWorksheet('حصر الكميات').columnCount, 10);
assert.equal(workbook.getWorksheet('حصر الكميات').getCell('J7').value, 'تفصيل');
assert.equal(workbook.getWorksheet('حصر الكميات').views[0].showGridLines, true);
assert.ok(workbook.getWorksheet('حصر الكميات').getColumn(2).width >= 'خرسانة مسلحة'.length + 2);
console.log('quantity takeoff tests passed');
