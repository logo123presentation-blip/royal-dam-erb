import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { PDFDocument } from 'pdf-lib';
import * as XLSX from 'xlsx';
import { askGemini, applyPrices, calculateTotals, extractWithGemini, normalizeItems, normalizeUploadedFilename, parseGeminiItems } from '../src/services/quantityTakeoff.js';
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
const promptOf = parameters => parameters.contents[0].parts[0].text;
// The overview and the second check have their own tests below.
const fake = generateContent => () => ({ models: { generateContent: async parameters => /Another surveyor/.test(promptOf(parameters)) ? reply([]) : /Read this whole/.test(promptOf(parameters)) ? { text: 'ملف من عدة صفحات' } : generateContent(parameters) } });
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
// Sheets without clear columns are read by the AI in parts, old .xls files work, and a lazy short answer is asked again.
const bigBook = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(bigBook, XLSX.utils.aoa_to_sheet([['قائمة', 'رقم'], ...Array.from({ length: 249 }, (_, index) => [`بند ${index + 1}`, index + 1])]), 'كميات');
for (const [name, bookType] of [['big.xlsx', 'xlsx'], ['old.xls', 'biff8']]) {
  let calls = 0;
  const result = await extractWithGemini({ originalname: name, buffer: XLSX.write(bigBook, { type: 'buffer', bookType }) }, { apiKey: 'k', clientFactory: fake(async parameters => {
    const rows = parameters.contents[0].parts[1].text.split('Rows to extract:\n').at(-1).split('\n').map(line => line.split('\t')).filter(cells => /^بند/.test(cells[1]));
    return reply((calls++ ? rows : rows.slice(0, 5)).map(cells => ({ d: cells[1], q: Number(cells[2]) })));
  }) });
  assert.equal(calls, 5);
  assert.deepEqual(result.items.map(item => item.quantity), Array.from({ length: 249 }, (_, index) => index + 1));
}
const aiMustNotRun = { apiKey: 'k', clientFactory: fake(async () => { throw new Error('AI must not be called'); }) };
const workbookTakeoff = await extractWithGemini({ originalname: 'مقايسة.xlsx', mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: sourceBuffer }, { ...aiMustNotRun, request: 'اعمل حصر كميات كامل' });
assert.equal(workbookTakeoff.items[0].total, 10200);
workbookTakeoff.items[0].notes = 'تفصيل';

assert.equal((await extractWithGemini({ originalname: 'nokey.xlsx', buffer: sourceBuffer }, { apiKey: '' })).items.length, 1, 'tables need no AI key');

// Every row of a bill of quantities is copied exactly: 3,000 rows, headings, sub-items, totals, repeated headers and extra columns.
const longBook = XLSX.utils.book_new();
const longRows = [['مشروع تجربة'], ['رقم البند', 'بيان الأعمال', 'الوحدة', 'الكمية', 'سعر الوحدة', 'الإجمالي', 'الدفعة الأولى']];
for (let index = 1; index <= 3000; index++) {
  if (index % 500 === 1) longRows.push([`${index}`, `قسم ${index}`]);
  if (index === 1500) longRows.push(longRows[1]);
  longRows.push([`1.${index}`, `بند ${index}`, 'م3', index / 4, 10, index / 4 * 10, index === 7 ? 5 : '']);
}
longRows.push(['', 'الإجمالي', '', '', '', 11253750]);
XLSX.utils.book_append_sheet(longBook, XLSX.utils.aoa_to_sheet(longRows), 'مقايسة');
const long = await extractWithGemini({ originalname: 'long.xlsx', buffer: XLSX.write(longBook, { type: 'buffer', bookType: 'xlsx' }) }, aiMustNotRun);
assert.equal(long.items.length, 3000);
assert.ok(long.items.every((item, index) => item.quantity === (index + 1) / 4 && item.itemNo === `1.${index + 1}` && item.unit === 'م3'));
assert.equal(long.items[600].category, 'قسم 501');
assert.match(long.items[6].notes, /الدفعة الأولى: 5/);
assert.ok(long.analysis.every(line => line.ok), JSON.stringify(long.analysis));
// A wrong total in the source is pointed out, and a row without a description takes the text above it.
const oddBook = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(oddBook, XLSX.utils.aoa_to_sheet([['Item', 'Description', 'Unit', 'Qty', 'Rate', 'Amount'], ['3.1', 'خرسانة مسلحة للقواعد'], ['', '', 'م3', '1,250.5', 2, 9999], ['3.2', 'حديد', 'طن', '', 5, '']]), 'BOQ');
const oddTable = await extractWithGemini({ originalname: 'odd.xlsx', buffer: XLSX.write(oddBook, { type: 'buffer', bookType: 'xlsx' }) }, aiMustNotRun);
assert.deepEqual(oddTable.items.map(item => [item.description, item.quantity]), [['خرسانة مسلحة للقواعد', 1250.5], ['حديد', 0]]);
assert.match(oddTable.items[0].notes, /⚠ الإجمالي في المصدر 9999/);
assert.match(oddTable.items[1].notes, /غير مكتوبة/);
assert.ok(oddTable.analysis.some(line => !line.ok));

// Drawings are read twice: the second reading adds missed rows and corrects wrong counts, visibly.
const prompts = [];
const reviewed = await extractWithGemini(pdfFile(await pdfOf(5)), { apiKey: 'k', clientFactory: () => ({ models: { generateContent: async parameters => {
  const prompt = promptOf(parameters); prompts.push(prompt);
  if (/Read this whole/.test(prompt)) return { text: 'الدور المتكرر ×3' };
  if (/Another surveyor/.test(prompt)) return /pages 1-4/.test(prompt) ? reply([{ row: 1, i: 'C1', d: 'عمود C1', u: 'عدد', q: 12, p: '1', n: 'محور ب' }, { i: 'F9', d: 'قاعدة F9', u: 'عدد', q: 2, p: '3' }, { row: 2, i: 'C2', d: 'عمود C2', u: 'عدد', q: 4, p: '1' }]) : Promise.reject(failure(400, 'busy'));
  return reply(/pages 1-4/.test(prompt) ? [{ i: 'C1', d: 'عمود C1', u: 'عدد', q: 10 }, { i: 'C2', d: 'عمود C2', u: 'عدد', q: 4 }] : [{ d: 'سور', u: 'م', q: 7 }]);
} } }) });
assert.deepEqual(reviewed.items.map(item => item.quantity), [12, 4, 2, 7]);
assert.match(reviewed.items[0].notes, /من 10 إلى 12/);
assert.match(reviewed.items[2].notes, /أُضيف عند المراجعة/);
assert.ok(prompts.filter(prompt => !/Read this whole/.test(prompt)).every(prompt => /الدور المتكرر ×3/.test(prompt)));
assert.deepEqual(reviewed.analysis.map(line => line.ok), [true, true, false]);
await assert.rejects(extractWithGemini({ originalname: 'empty.xlsx', buffer: Buffer.from('not a workbook') }, { apiKey: 'test-key' }), /Excel|ملف/);
const dxf = (...groups) => ({ originalname: 'drawing.dxf', buffer: Buffer.from(['0', 'SECTION', '2', 'ENTITIES', ...groups.flat(), '0', 'ENDSEC', '0', 'EOF', ''].join('\n'), 'utf8') });
const line = (x1, y1, x2, y2) => [0, 'LINE', 8, 'plot', 10, x1, 20, y1, 11, x2, 21, y2];
const noAi = { apiKey: 'k', clientFactory: fake(async () => { throw new Error('AI must not be called'); }) };
const flat = (...points) => points.flatMap(([x, y]) => [10, x, 20, y]);
const rowOf = (result, pattern) => result.items.find(item => pattern.test(item.description));

// A plot drawn as separate lines gets an exact area, perimeter and side lengths, named by its survey points, without AI.
const surveyPoint = (name, x, y, z) => [0, 'INSERT', 8, 'POINT', 2, 'CROSS', 10, x, 20, y, 30, z, 0, 'TEXT', 8, 'PT_ID', 10, x, 20, y, 1, name];
const plot = await extractWithGemini(dxf(line(0, 0, 20, 0), line(20, 10, 20, 0), line(20, 10, 0, 10), line(0, 10, 0, 0), line(0, 0, 20, 0), line(50, 50, 53, 54), surveyPoint('ST1', 0, 0, 0.5), surveyPoint('2', 20, 0, 1.25)), noAi);
assert.equal(rowOf(plot, /^مساحة/).quantity, 200);
assert.equal(rowOf(plot, /^محيط/).quantity, 60);
assert.equal(rowOf(plot, /من ST1 إلى 2$/).quantity, 20);
assert.equal(plot.items.filter(item => item.category === 'أطوال').length, 5);
assert.equal(rowOf(plot, /فرق المنسوب/).quantity, 0.75);
assert.match(rowOf(plot, /نقطة 2/).notes, /1\.250/);

// Millimetre drawings, arcs in polylines, room names and block counts.
const room = await extractWithGemini(dxf([0, 'LWPOLYLINE', 8, 'rooms', 90, 4, 70, 1, 10, 0, 20, 0, 10, 5000, 20, 0, 10, 5000, 20, 4000, 10, 0, 20, 4000], [0, 'TEXT', 8, 'txt', 10, 100, 20, 100, 1, 'صالة'], [0, 'LWPOLYLINE', 8, 'round', 90, 2, 70, 1, 10, 0, 20, 0, 42, 1, 10, 2000, 20, 0, 42, 1], [0, 'INSERT', 2, 'F1', 10, 9, 20, 9], [0, 'INSERT', 2, 'F1', 10, 8, 20, 8], [0, 'SPLINE', 8, 'x']), noAi);
assert.equal(rowOf(room, /مساحة صالة/).quantity, 20);
assert.equal(rowOf(room, /^مساحة شكل مغلق/).quantity, 3.142);
assert.equal(rowOf(room, /بلوك F1/).quantity, 2);
assert.match(rowOf(room, /لم يتم قياسها/).notes, /SPLINE: 1/);

// Two plots that share a side are measured one by one.
const plots = await extractWithGemini(dxf(line(0, 0, 30, 0), line(30, 0, 30, 10), line(30, 10, 0, 10), line(0, 10, 0, 0), line(10, 0, 10, 10)), noAi);
assert.deepEqual(plots.items.filter(item => item.category === 'مساحات').map(item => item.quantity), [200, 100]);

// A house in centimetres with 20 cm walls drawn as two faces, a door block, a window and a room name. Inside: 5 x 4 m and 3 x 4 m.
const face = (...points) => [0, 'LWPOLYLINE', 8, 'A-WALL', 90, points.length, 70, 0, ...flat(...points)];
const block = [0, 'SECTION', 2, 'BLOCKS', 0, 'BLOCK', 2, 'DOOR90', 10, 0, 20, 0, 0, 'LINE', 8, '0', 10, 0, 20, 0, 11, 0, 21, 90, 0, 'ARC', 8, '0', 10, 0, 20, 0, 40, 90, 50, 0, 51, 90, 0, 'ENDBLK', 0, 'ENDSEC'];
const houseParts = [
  face([200, 0], [840, 0], [840, 440], [0, 440], [0, 0], [80, 0]), face([200, 20], [520, 20], [520, 100]), face([520, 190], [520, 420], [20, 420], [20, 20], [80, 20]), face([540, 100], [540, 20], [820, 20], [820, 420], [540, 420], [540, 190]),
  line(80, 0, 80, 20), line(200, 0, 200, 20), line(520, 100, 540, 100), line(520, 190, 540, 190)].map(part => part.map(value => value === 'plot' ? 'A-WALL' : value));
const house = { originalname: 'house.dxf', buffer: Buffer.from([...block, 0, 'SECTION', 2, 'ENTITIES', ...houseParts.flat(),
  0, 'LINE', 8, 'A-WINDOW', 10, 80, 20, 10, 11, 200, 21, 10, 0, 'INSERT', 8, 'A-DOOR', 2, 'DOOR90', 10, 520, 20, 100, 0, 'INSERT', 8, 'A-DOOR', 2, 'DOOR90', 10, 2000, 20, 2000,
  0, 'TEXT', 8, 'A-TEXT', 10, 250, 20, 250, 1, 'صالة', 0, 'TEXT', 8, 'A-TEXT', 10, 250, 20, 210, 1, '5.0 x 4.0', 0, 'TEXT', 8, 'A-TEXT', 10, 680, 20, 250, 1, 'غرفة نوم',
  0, 'LWPOLYLINE', 8, 'FURNITURE', 90, 4, 70, 1, ...flat([100, 100], [200, 100], [200, 200], [100, 200]), 0, 'ENDSEC', 0, 'EOF', ''].join('\n')) };
const home = await extractWithGemini(house, noAi);
assert.ok(Math.abs(rowOf(home, /^صالة$/).quantity - 20) < 0.3, String(rowOf(home, /^صالة$/).quantity));
assert.match(rowOf(home, /^صالة$/).notes, /المكتوب على الرسم 5.0 x 4.0/);
assert.doesNotMatch(rowOf(home, /^صالة$/).notes, /⚠/);
assert.ok(Math.abs(rowOf(home, /غرفة نوم/).quantity - 11.2) < 0.3, String(rowOf(home, /غرفة نوم/).quantity));
assert.ok(Math.abs(rowOf(home, /سمك 0.2 م/).quantity - 26.7) < 0.6, String(rowOf(home, /سمك 0.2 م/).quantity));
assert.equal(rowOf(home, /باب عرض 0.9 م/).quantity, 2);
assert.equal(rowOf(home, /شباك عرض 1.2 م/).quantity, 1);
assert.equal(home.items.filter(item => item.category === 'أثاث').length, 0);

// With a wall height the drawing also gives the finishing works.
const works = await extractWithGemini(house, { ...noAi, wallHeight: 3 });
const near = (value, expected, error) => assert.ok(Math.abs(value - expected) < error, `${value} is not ${expected}`);
near(rowOf(works, /أرضيات/).quantity, 31.2, 0.6);
// 18 + 13.6 m around the rooms, less the door on both sides.
near(rowOf(works, /حوائط داخلية/).quantity, (18 + 13.6 - 1.8) * 3, 0.2);
near(rowOf(works, /مباني حوائط سمك 0.2/).quantity, 26.7 * 3, 1.8);

// Heights of doors and windows add the masonry above them and take the windows off the plaster.
const net = await extractWithGemini(house, { ...noAi, wallHeight: 3, doorHeight: 2.1, windowHeight: 1.2 });
near(rowOf(net, /مباني فوق الأبواب/).quantity, 1.8 * 0.9 + 1.2 * 1.8, 0.01);
near(rowOf(net, /حوائط داخلية/).quantity, (18 + 13.6 - 1.8) * 3 + 1.8 * 0.9 * 2 - 1.2 * 1.2, 0.2);

// A SketchUp-style plan: no names, walls as outlines, the door is a gap, the unit is wrong, the sheet copy is twice as big, and a section shows the same walls.
const cut = (...points) => points.map((point, index) => [0, 'LINE', 8, 'SectionCutEdges', 10, point[0], 20, point[1], 11, points[(index + 1) % points.length][0], 21, points[(index + 1) % points.length][1]]).flat();
const move = (points, x, y) => points.map(([a, b]) => [a + x, b + y]);
// Outside 8.6 x 4.4 m with 0.2 m walls; rooms 5 x 4 and 3 x 4 m; a 1 m door between them, a 0.9 m entrance and a 1.5 m window.
const outline = [[2, 0], [8.6, 0], [8.6, 4.4], [6, 4.4], [6, 4.2], [8.4, 4.2], [8.4, 0.2], [5.4, 0.2], [5.4, 1], [5.2, 1], [5.2, 0.2], [2, 0.2]];
const rest = [[1.1, 0], [1.1, 0.2], [0.2, 0.2], [0.2, 4.2], [4.5, 4.2], [4.5, 4.4], [0, 4.4], [0, 0]];
const divider = [[5.2, 2], [5.4, 2], [5.4, 4.2], [5.2, 4.2]];
const frame = [[4.5, 4.28], [6, 4.28], [6, 4.32], [4.5, 4.32]];
const whole = (x, y) => [outline, rest, divider, frame].flatMap(part => cut(...move(part, x, y)));
const label = (value, x, y) => [0, 'TEXT', 8, 'T', 10, x, 20, y, 1, value];
const measure = Array.from({ length: 6 }, () => [0, 'DIMENSION', 8, 'D', 42, 3.5]).flat();
const filler = Array.from({ length: 300 }, (_, index) => [0, 'LINE', 8, '0', 10, 4 + index / 1000, 20, 2, 11, 4 + index / 1000, 21, 2.01]).flat();
const sketch = { originalname: 'sketch.dxf', buffer: Buffer.from([0, 'SECTION', 2, 'HEADER', 9, '$INSUNITS', 70, 4, 0, 'ENDSEC',
  0, 'SECTION', 2, 'BLOCKS', 0, 'BLOCK', 2, 'copy', 10, 0, 20, 0, ...whole(0, 0), ...filler, 0, 'ENDBLK', 0, 'ENDSEC',
  0, 'SECTION', 2, 'ENTITIES', ...whole(100, 100), ...measure, ...label('GROUND FLOOR', 103, 98), 0, 'INSERT', 8, '0', 2, 'copy', 10, 300, 20, 100, 41, 2, 42, 2,
  ...cut([100, 0], [100.2, 0], [100.2, 9], [100, 9]), ...cut([105, 0], [105.2, 0], [105.2, 9], [105, 9]), ...label('SECTION AA', 102, -2),
  ...label('+GL0.00m', 110, 0), ...label('+GL3.20m', 110, 3), ...label('+GL6.40m', 110, 6), ...label('Ground floor', 120, 50), ...label('37.84m2', 124, 50), 0, 'ENDSEC', 0, 'EOF', ''].join('\n')) };
const unnamed = await extractWithGemini(sketch, noAi);
assert.deepEqual(unnamed.items.filter(item => item.category === 'غرف وفراغات').map(item => item.quantity).sort(), [12, 20]);
near(rowOf(unnamed, /مسطح الدور/).quantity, 8.6 * 4.4, 0.1);
assert.match(rowOf(unnamed, /مسطح الدور/).notes, /المكتوب على الرسم 37.84/);
assert.equal(unnamed.items.filter(item => item.category === 'شبابيك').map(item => `${item.description}=${item.quantity}`).join(), 'شباك أو واجهة زجاجية عرض 1.5 م=1');
assert.equal(unnamed.items.filter(item => item.category === 'أبواب').reduce((sum, item) => sum + item.quantity, 0), 2);
near(rowOf(unnamed, /^حوائط سمك 0.2/).quantity, 8.4 * 2 + 4.2 * 2 + 4 - 0.9 - 1 - 1.5, 0.4);
near(rowOf(unnamed, /حوائط داخلية/).quantity, (18 + 14 - 0.9 - 2) * 3.2, 0.3);
for (const pattern of [/وحدة الرسم/, /مخططات مكبّرة/, /مخططات مكررة/, /قطاعات/, /مطابقة مساحة/]) assert.ok(unnamed.analysis.some(line => pattern.test(line.check) && line.ok), String(pattern));

// The user's prices land only on rows with the same unit and all the words, the most exact name first.
const priced = applyPrices(works.items, [{ name: 'حوائط', unit: 'م2', price: 10 }, { name: 'مبانى الحوائط', unit: 'م²', price: 25 }, { name: 'باب', unit: 'عدد', price: 400 }, { name: 'أرضيات', unit: 'م3', price: 999 }]);
assert.equal(rowOf({ items: priced }, /مباني حوائط/).unitPrice, 25);
assert.equal(rowOf({ items: priced }, /حوائط داخلية/).unitPrice, 10);
assert.equal(rowOf({ items: priced }, /باب عرض 0.9/).total, 800);
assert.equal(rowOf({ items: priced }, /أرضيات/).unitPrice, 0);

// When layer names say nothing, the AI names the layers and the app still measures.
const coded = { originalname: 'coded.dxf', buffer: Buffer.from(house.buffer.toString().replaceAll('A-WALL', 'X1').replace('FURNITURE', 'X9').replace(/0\nENDSEC\n0\nEOF/, `${Array.from({ length: 60 }, (_, index) => line(100 + index, 300, 100 + index, 310).join('\n').replace('plot', 'X9')).join('\n')}\n0\nENDSEC\n0\nEOF`)) };
const named = await extractWithGemini(coded, { apiKey: 'k', clientFactory: fake(async () => ({ text: JSON.stringify({ layers: [{ name: 'X1', kind: 'wall' }, { name: 'X9', kind: 'furniture' }] }) })) });
assert.ok(Math.abs(rowOf(named, /^صالة$/).quantity - 20) < 0.3);
assert.ok((await extractWithGemini(coded, noAi)).items.length, 'measured rows survive when the AI cannot name the layers');
await assert.rejects(extractWithGemini({ originalname: 'broken.dwg', buffer: Buffer.from('not a drawing') }, noAi), /DWG/);

// PDF labels are counted in the text, given to the AI, and used to flag a wrong count.
const { StandardFonts } = await import('pdf-lib');
const marked = await PDFDocument.create();
const font = await marked.embedFont(StandardFonts.Helvetica), sheet = marked.addPage([1190, 842]);
for (let index = 0; index < 8; index++) sheet.drawText('C1', { x: 100 + index * 90, y: 500, size: 10, font });
const markedFile = pdfFile(Buffer.from(await marked.save()));
let markPrompt = '';
const counted = quantity => extractWithGemini(markedFile, { apiKey: 'k', clientFactory: fake(async parameters => { markPrompt = parameters.contents[0].parts[0].text; assert.equal(parameters.model, 'gemini-helium'); return reply([{ i: 'C1', d: 'عمود', u: 'عدد', q: quantity }]); }) });
assert.doesNotMatch((await counted(8)).items[0].notes, /⚠/);
assert.match(markPrompt, /"C1":8/);
assert.match((await counted(11)).items[0].notes, /مكتوبة 8 مرة/);
assert.match((await counted(3)).items[0].notes, /مكتوبة 8 مرة/);

// Text tables in a PDF go to the fast model, without the drawing warning.
const table = await PDFDocument.create();
const tableFont = await table.embedFont(StandardFonts.Helvetica), tablePage = table.addPage([595, 842]);
for (let index = 0; index < 20; index++) tablePage.drawText(`${index + 1}.1  Reinforced concrete  m3  ${index * 7 + 11}.50`, { x: 50, y: 780 - index * 20, size: 10, font: tableFont });
const tableRows = await extractWithGemini(pdfFile(Buffer.from(await table.save())), { apiKey: 'k', clientFactory: fake(async parameters => { assert.equal(parameters.model, 'gemini-3.5-flash-lite'); return reply([{ d: 'خرسانة', u: 'م3', q: 11.5 }, { d: 'خرسانة', u: 'م3', q: 12345 }]); }) });
assert.equal(tableRows.items[0].notes, '');
assert.match(tableRows.items[1].notes, /غير مكتوبة بنفس الرقم/);

// Written dimensions go to the AI; if it fails, the measured rows are kept and the gap is shown.
const written = dxf(line(0, 0, 10, 0), [0, 'TEXT', 10, 1, 20, 1, 1, 'F1 1.80x1.80']);
let dxfPrompt = '';
const noted = await extractWithGemini(written, { apiKey: 'k', clientFactory: fake(async parameters => { dxfPrompt = parameters.contents[0].parts[1].text; return reply([{ d: 'قاعدة F1', q: 1 }]); }) });
assert.match(dxfPrompt, /F1 1\.80x1\.80/);
assert.deepEqual(noted.items.map(item => item.quantity), [10, 1]);
const notesFailed = await extractWithGemini(written, { apiKey: 'k', clientFactory: fake(async () => { throw failure(429, 'RESOURCE_EXHAUSTED PerDay'); }) });
assert.equal(notesFailed.items[0].quantity, 10);
assert.equal(notesFailed.unread.length, 1);
await assert.rejects(extractWithGemini(dxf(), noAi), /Model Space/);

// A typed request reaches the AI together with the measured rows.
let requestParts;
const dug = await extractWithGemini(dxf(line(0, 0, 20, 0), line(20, 0, 20, 10), line(20, 10, 0, 10), line(0, 10, 0, 0)), { apiKey: 'k', request: 'احسب الحفر بعمق 1.5 متر', clientFactory: fake(async parameters => { requestParts = parameters.contents[0].parts; return reply([{ d: 'حفر', u: 'م3', q: 300 }]); }) });
assert.match(requestParts[0].text, /بعمق 1\.5 متر/);
assert.match(requestParts[1].text, /"q":200/);
assert.equal(dug.items.at(-1).quantity, 300);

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

const mixedUnits = new ExcelJS.Workbook();
await mixedUnits.xlsx.load(await buildQuantityTakeoffWorkbook({ items: plot.items, sourceFiles: [{ name: 'a.dxf' }] }));
assert.equal(mixedUnits.getWorksheet('حصر الكميات').rowCount, 7 + plot.items.length, 'mixed units get no quantity total, only the money total');
// The Excel holds every row, the checks, and one line per work for the whole building.
const fullBook = new ExcelJS.Workbook();
await fullBook.xlsx.load(await buildQuantityTakeoffWorkbook({ items: long.items, analysis: long.analysis, sourceFiles: [{ name: 'long.xlsx' }] }));
const fullSheet = fullBook.getWorksheet('حصر الكميات');
assert.deepEqual([fullSheet.getCell('E7').value, fullSheet.getCell('E3006').value, fullSheet.getCell('A3006').value], [0.25, 750, '1.3000']);
assert.equal(fullBook.getWorksheet('تحليل الملف').rowCount, 1 + long.analysis.length);
assert.equal(fullBook.getWorksheet('ملخص المبنى'), undefined);
const floorsBook = new ExcelJS.Workbook();
await floorsBook.xlsx.load(await buildQuantityTakeoffWorkbook({ items: normalizeItems([{ c: 'أعمال', d: 'أرضيات', l: 'الأرضي', u: 'م²', q: 10, unit_price: 5 }, { c: 'أعمال', d: 'أرضيات', l: 'الأول', u: 'م²', q: 12.5, unit_price: 5 }]) }));
assert.deepEqual([4, 5, 6].map(column => floorsBook.getWorksheet('ملخص المبنى').getRow(2).getCell(column).value), [22.5, 112.5, 'الأرضي، الأول']);

const buffer = await buildQuantityTakeoffWorkbook({ items: workbookTakeoff.items, sourceFiles: [{ name: 'مقايسة.xlsx' }], total: 10200 });
const workbook = new ExcelJS.Workbook();
await workbook.xlsx.load(buffer);
assert.equal(workbook.getWorksheet('حصر الكميات').getCell('I7').value.formula, 'SUM(G7:H7)');
assert.match(workbook.getWorksheet('حصر الكميات').getCell('B7').value, /خرسانة مسلحة/);
assert.equal(workbook.getWorksheet('حصر الكميات').getCell('E7').value, 12);
assert.equal(workbook.getWorksheet('حصر الكميات').getCell('E8').value.result, 12);
assert.equal(workbook.getWorksheet('حصر الكميات').getCell('I8').value.result, 12);
assert.doesNotMatch(workbook.getWorksheet('حصر الكميات').getCell('B7').value, /المصدر|صفحة 17 - بند 1/);
assert.equal(workbook.getWorksheet('حصر الكميات').columnCount, 12);
assert.equal(workbook.getWorksheet('حصر الكميات').getCell('J7').value, 'تفصيل');
assert.equal(workbook.getWorksheet('حصر الكميات').views[0].showGridLines, true);
assert.ok(workbook.getWorksheet('حصر الكميات').getColumn(2).width >= 'خرسانة مسلحة'.length + 2);

// Any table from the screen becomes a real sheet: amounts are numbers, phone numbers stay text.
const { buildTableWorkbook } = await import('../src/services/quantityTakeoffExcel.js');
const tableBook = new ExcelJS.Workbook();
await tableBook.xlsx.load(await buildTableWorkbook([[{ v: 'العمال', span: 4 }], [{ v: 'الاسم', head: true }, { v: 'الهاتف', head: true }, { v: 'الأجر', head: true }, { v: 'الفرق', head: true }], [{ v: 'علي' }, { v: '0912345678' }, { v: '1,980.5' }, { v: '−20' }]]));
const tableSheet = tableBook.worksheets[0];
assert.deepEqual([tableSheet.getCell('A1').isMerged, tableSheet.getCell('B3').value, tableSheet.getCell('C3').value, tableSheet.getCell('D3').value], [true, '0912345678', 1980.5, -20]);
console.log('quantity takeoff tests passed');
