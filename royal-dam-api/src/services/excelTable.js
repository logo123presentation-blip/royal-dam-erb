// Copies the rows of a priced or unpriced bill of quantities exactly, without AI, and accounts for every row.
const plain = value => String(value ?? '').toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[\u0640\u064b-\u0652]/g, '').replace(/\s+/g, ' ').trim();
// The first match wins: "سعر الوحدة" is a price, not a unit.
const COLUMNS = [
  ['total', /(سعر|price).*(اجمال|كلي)|total (price|cost|amount)/],
  ['price', /سعر|فئه|price|rate/],
  ['quantity', /كمي|qty|quantit/],
  ['total', /اجمال|مبلغ|قيمه|total|amount/],
  ['unit', /وحد|unit|uom/],
  ['itemNo', /رقم|^(م|ر ?\.? ?م|#|no\.?|s\.?n\.?)$|serial|code|كود|item no/],
  ['reference', /صفحه|مرجع|reference|page/],
  ['notes', /ملاحظ|note|remark/],
  ['location', /موقع|مكان|location/],
  ['category', /تصنيف|فئات|category/],
  ['description', /بيان|وصف|بند|اعمال|شرح|description|particular|work|item/],
];
const TOTAL_ROW = /^(ال)?(اجمالي|مجموع|total|sub ?-?total|grand total|carried|المنقول)/;
const digits = value => String(value ?? '').replace(/[٠-٩]/g, digit => '٠١٢٣٤٥٦٧٨٩'.indexOf(digit)).replace(/٫/g, '.').replace(/[,٬\s]/g, '');
const numeric = value => { const text = digits(value); return text !== '' && Number.isFinite(Number(text)) ? Number(text) : null; };

function headerOf(cells) {
  const map = { extra: [] };
  cells.forEach((cell, index) => {
    const name = plain(cell);
    if (!name || name.length > 60 || numeric(cell) !== null) return;
    const role = COLUMNS.find(([, pattern]) => pattern.test(name))?.[0];
    // "Item" next to a real description column holds the item number.
    if (role === 'description' && map.description !== undefined && /^(ال)?(item|بند)$/.test(plain(cells[map.description]))) { map.itemNo ??= map.description; map.description = index; return; }
    if (/^(ال)?(item|بند)$/.test(name) && map.description !== undefined && map.itemNo === undefined) { map.itemNo = index; return; }
    if (role && map[role] === undefined) map[role] = index; else map.extra.push({ index, name: String(cell).trim() });
  });
  return map.description !== undefined && map.quantity !== undefined ? map : null;
}

// Returns null when the sheet has no table with a description and a quantity column.
export function readTable({ name, rows }) {
  let map = null, headings = [], lastWasHeading = false;
  const items = [], count = { headings: 0, totals: 0 }, skipped = [], wrongTotals = [];
  let sourceTotal = 0, headerAt = 0;
  for (const { number, cells } of rows) {
    const header = headerOf(cells);
    if (header) { map = header; headerAt = number; continue; } // tables often repeat their header on every page
    if (!map) continue;
    const at = role => map[role] === undefined ? '' : String(cells[map[role]] ?? '').trim();
    const description = at('description'), quantity = at('quantity'), unit = at('unit');
    const label = plain(description || cells.find(cell => /\p{L}{3}/u.test(cell ?? '')) || '');
    if (TOTAL_ROW.test(label) && !unit) { count.totals++; continue; }
    if (!quantity && !unit && numeric(at('price')) === null) {
      if (!description && number === headerAt + 1) continue; // second line of the header
      const text = description || cells.filter(cell => /\p{L}{2}/u.test(cell ?? '')).join(' ');
      if (text) { headings = lastWasHeading ? [...headings, text] : [text]; lastWasHeading = true; count.headings++; } else if (cells.some(cell => numeric(cell))) skipped.push(number);
      continue;
    }
    lastWasHeading = false;
    const heading = headings.join(' - ').slice(0, 600);
    const price = numeric(at('price')) ?? 0, total = numeric(at('total')), amount = numeric(quantity);
    const notes = [at('notes'), ...map.extra.map(({ index, name: title }) => { const value = String(cells[index] ?? '').trim(); return value && value !== '0' && !(total && numeric(value) === total) ? `${title}: ${value}` : ''; })];
    if (!quantity) notes.push('الكمية غير مكتوبة في المصدر');
    if (total !== null) sourceTotal += total;
    if (total && price && amount !== null && Math.abs(total - amount * price) > Math.max(1, Math.abs(total) * 0.005)) { wrongTotals.push(number); notes.push(`⚠ الإجمالي في المصدر ${total} لا يساوي الكمية × السعر`); }
    items.push({ i: at('itemNo'), c: at('category') || (description ? heading : ''), d: description || heading || `بند بدون وصف (صف ${number})`, l: at('location'), u: unit, q: quantity, unit_price: price, p: at('reference') || `${name} - صف ${number}`, n: notes.filter(Boolean).join(' — ') });
  }
  if (!map) return null;
  const analysis = [{ check: `ورقة ${name}`, result: `${items.length} بند منقول كما هو من ${rows.length} صف (${count.headings} عنوان، ${count.totals} صف إجمالي لا يُنقل)`, ok: items.length > 0 }];
  if (skipped.length) analysis.push({ check: `صفوف غير مفهومة في ${name}`, result: `أرقام بلا وصف في الصفوف: ${skipped.slice(0, 40).join('، ')}`, ok: false });
  if (sourceTotal) {
    const own = items.reduce((sum, item) => sum + (numeric(item.q) ?? 0) * item.unit_price, 0);
    analysis.push({ check: `مطابقة القيمة في ${name}`, result: `مجموع الكمية × السعر ${own.toLocaleString('en-US', { maximumFractionDigits: 2 })}، ومجموع عمود الإجمالي في المصدر ${sourceTotal.toLocaleString('en-US', { maximumFractionDigits: 2 })}${wrongTotals.length ? `. راجع الصفوف: ${wrongTotals.slice(0, 40).join('، ')}` : ''}`, ok: Math.abs(own - sourceTotal) <= Math.max(1, sourceTotal * 0.001) && !wrongTotals.length });
  }
  return { items, analysis };
}
