import ExcelJS from 'exceljs';

export async function buildQuantityTakeoffWorkbook(takeoff) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('حصر الكميات', { views: [{ rightToLeft: true, showGridLines: true, state: 'frozen', ySplit: 6 }] });
  sheet.columns = [
    { key: 'index', width: 11 },
    { key: 'description', width: 52 },
    { key: 'location', width: 26 },
    { key: 'unit', width: 12 },
    { key: 'quantity', width: 14 },
    { key: 'reference', width: 24 },
    { key: 'previousQuantity', width: 14 },
    { key: 'currentQuantity', width: 14 },
    { key: 'executedQuantity', width: 14 },
    { key: 'notes', width: 34 },
    { key: 'unitPrice', width: 13 },
    { key: 'total', width: 16 },
  ];

  sheet.mergeCells('A1:L1');
  sheet.getCell('A1').value = 'حصر الكميات - بنود الأعمال';
  sheet.mergeCells('A2:L2');
  sheet.getCell('A2').value = `الملفات المصدر: ${takeoff.sourceFiles?.map(file => file.name).join('، ') || takeoff.sourceFile?.name || takeoff.title || 'مرفق'}`;
  sheet.mergeCells('A3:L3');
  sheet.getCell('A3').value = `تاريخ إعداد الحصر: ${new Date().toLocaleDateString('ar-LY')}`;
  sheet.mergeCells('A5:A6'); sheet.getCell('A5').value = 'رقم البند';
  sheet.mergeCells('B5:B6'); sheet.getCell('B5').value = 'بيان الأعمال';
  sheet.mergeCells('C5:C6'); sheet.getCell('C5').value = 'الموقع';
  sheet.mergeCells('D5:D6'); sheet.getCell('D5').value = 'الوحدة';
  sheet.mergeCells('E5:E6'); sheet.getCell('E5').value = 'الكمية';
  sheet.mergeCells('F5:F6'); sheet.getCell('F5').value = 'الصفحة/المرجع';
  sheet.mergeCells('G5:I5'); sheet.getCell('G5').value = 'الكميات المنفذة';
  sheet.getCell('G6').value = 'سابقة';
  sheet.getCell('H6').value = 'حالية';
  sheet.getCell('I6').value = 'إجمالي';
  sheet.mergeCells('J5:J6'); sheet.getCell('J5').value = 'ملاحظات';
  sheet.mergeCells('K5:K6'); sheet.getCell('K5').value = 'سعر الوحدة';
  sheet.mergeCells('L5:L6'); sheet.getCell('L5').value = 'الإجمالي';

  const titleStyle = { font: { bold: true, size: 16, color: { argb: 'FF0F172A' } }, alignment: { horizontal: 'center', vertical: 'middle', readingOrder: 2 } };
  const subTitleStyle = { font: { bold: true, size: 11, color: { argb: 'FF334155' } }, alignment: { horizontal: 'center', vertical: 'middle', readingOrder: 2 } };
  Object.assign(sheet.getCell('A1'), titleStyle);
  Object.assign(sheet.getCell('A2'), subTitleStyle);
  Object.assign(sheet.getCell('A3'), subTitleStyle);
  sheet.getRow(1).height = 30; sheet.getRow(2).height = 22; sheet.getRow(3).height = 22;

  const header = sheet.getRow(5);
  header.height = 25; sheet.getRow(6).height = 25;
  for (const rowNumber of [5, 6]) sheet.getRow(rowNumber).eachCell({ includeEmpty: true }, cell => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle', readingOrder: 2 };
    cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
  });

  takeoff.items.forEach((item, index) => {
    const description = [item.category, item.description].filter(Boolean).join('\n');
    const row = sheet.addRow({ index: item.itemNo || index + 1, description, location: item.location, unit: item.unit, quantity: item.quantity, reference: item.reference, previousQuantity: 0, currentQuantity: item.quantity, executedQuantity: undefined, notes: item.notes, unitPrice: item.unitPrice || undefined });
    // Prices can also be typed into the sheet: the totals follow.
    row.getCell(12).value = { formula: `IF(K${row.number}="","",E${row.number}*K${row.number})`, result: item.unitPrice ? item.quantity * item.unitPrice : '' };
    [11, 12].forEach(column => { row.getCell(column).numFmt = '#,##0.00'; });
    row.getCell(9).value = { formula: `SUM(G${row.number}:H${row.number})`, result: item.quantity };
    row.eachCell(cell => { cell.alignment = { vertical: 'middle', readingOrder: 2, wrapText: true }; });
    row.height = Math.max(24, Math.min(72, 18 + Math.ceil(description.length / 70) * 16));
    row.eachCell({ includeEmpty: true }, cell => { cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } }; });
    [5, 7, 8, 9].forEach(column => { row.getCell(column).numFmt = '#,##0.###'; });
  });

  // Adding metres to counts gives a meaningless number, so mixed units get no total.
  if (new Set(takeoff.items.map(item => item.unit)).size <= 1) {
  const firstDataRow = 7, lastDataRow = Math.max(firstDataRow, sheet.lastRow.number);
  const totalRow = sheet.addRow({ description: 'إجمالي الكميات' });
  const totalQuantity = takeoff.items.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
  totalRow.getCell(5).value = { formula: `SUM(E${firstDataRow}:E${lastDataRow})`, result: totalQuantity };
  totalRow.getCell(7).value = { formula: `SUM(G${firstDataRow}:G${lastDataRow})`, result: 0 };
  totalRow.getCell(8).value = { formula: `SUM(H${firstDataRow}:H${lastDataRow})`, result: totalQuantity };
  totalRow.getCell(9).value = { formula: `SUM(I${firstDataRow}:I${lastDataRow})`, result: totalQuantity };
  totalRow.font = { bold: true }; totalRow.height = 26;
  totalRow.eachCell({ includeEmpty: true }, cell => { cell.alignment = { vertical: 'middle', readingOrder: 2 }; cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } }; cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } }; });
  [5, 7, 8, 9].forEach(column => { totalRow.getCell(column).numFmt = '#,##0.###'; });
  }
  const lastItem = 6 + takeoff.items.length;
  const money = sheet.addRow({ description: 'إجمالي القيمة' });
  money.getCell(12).value = { formula: `SUM(L7:L${Math.max(7, lastItem)})`, result: takeoff.items.reduce((sum, item) => sum + (item.unitPrice ? item.quantity * item.unitPrice : 0), 0) };
  money.getCell(12).numFmt = '#,##0.00'; money.font = { bold: true }; money.height = 26;
  sheet.getColumn(2).alignment = { wrapText: true, vertical: 'middle' };
  sheet.pageSetup = { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, margins: { left: 0.2, right: 0.2, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 } };
  sheet.printOptions = { horizontalCentered: true, verticalCentered: false };

  // The same work on every floor, added up for the whole building.
  const works = new Map();
  for (const item of takeoff.items) {
    const key = [item.category, item.description, item.unit].join('\n'), work = works.get(key) ?? { ...item, quantity: 0, total: 0, places: [] };
    work.quantity += Number(item.quantity || 0); work.total += item.quantity * item.unitPrice || 0;
    if (item.location) work.places.push(item.location);
    works.set(key, work);
  }
  if ([...works.values()].some(work => new Set(work.places).size > 1)) {
    const summary = workbook.addWorksheet('ملخص المبنى', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }] });
    summary.columns = [{ header: 'الفئة', width: 20 }, { header: 'بيان الأعمال', width: 52 }, { header: 'الوحدة', width: 10 }, { header: 'إجمالي الكمية', width: 16 }, { header: 'الإجمالي', width: 16 }, { header: 'الأدوار', width: 60 }];
    for (const work of works.values()) if (work.quantity && work.category !== 'غير محسوب' && !/بدون اسم/.test(work.description)) summary.addRow([work.category, work.description, work.unit, Math.round(work.quantity * 1000) / 1000, Math.round(work.total * 100) / 100 || '', [...new Set(work.places)].join('، ')]);
    summary.getColumn(4).numFmt = summary.getColumn(5).numFmt = '#,##0.##';
    summary.eachRow(row => row.eachCell(cell => { cell.alignment = { vertical: 'middle', wrapText: true, readingOrder: 2 }; }));
    summary.getRow(1).eachCell(cell => { cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }; cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } }; });
  }

  // What the app understood and checked before giving these quantities.
  if (takeoff.analysis?.length) {
    const report = workbook.addWorksheet('تحليل الملف', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }] });
    report.columns = [{ header: 'الحالة', width: 12 }, { header: 'الفحص', width: 38 }, { header: 'النتيجة', width: 110 }];
    for (const { check, result, ok } of takeoff.analysis) {
      const row = report.addRow([ok ? '✓ سليم' : '⚠ راجع', check, result]);
      row.getCell(1).font = { bold: true, color: { argb: ok ? 'FF166534' : 'FFB45309' } };
    }
    report.eachRow(row => row.eachCell(cell => { cell.alignment = { vertical: 'top', wrapText: true, readingOrder: 2 }; }));
    report.getRow(1).eachCell(cell => { cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }; cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } }; });
  }
  return workbook.xlsx.writeBuffer();
}

// Any table on the screen as a real Excel sheet: numbers stay numbers, so they can be summed.
export async function buildTableWorkbook(rows) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('التقرير', { views: [{ rightToLeft: true }] });
  const widths = [];
  for (const cells of rows) {
    const row = sheet.addRow([]);
    let column = 1;
    for (const { v, span = 1, head } of cells) {
      const cell = row.getCell(column), text = String(v ?? '').slice(0, 30_000);
      // A leading zero is part of a phone or reference number, not of an amount.
      const amount = text.replace(/,/g, '').match(/^([+\-−]?(?:0|[1-9]\d{0,14})(?:\.\d+)?)$/)?.[1];
      cell.value = amount === undefined ? text : Number(amount.replace('−', '-'));
      if (amount !== undefined) cell.numFmt = '#,##0.##';
      const last = column + Math.min(60, Math.max(1, Number(span) || 1)) - 1;
      if (last > column) sheet.mergeCells(row.number, column, row.number, last);
      else widths[column] = Math.min(48, Math.max(widths[column] || 10, text.length + 3));
      const title = last > column + 2;
      cell.alignment = { vertical: 'middle', horizontal: title ? 'center' : undefined, wrapText: true, readingOrder: 2 };
      cell.font = { bold: head || title, ...(head ? { color: { argb: 'FFFFFFFF' } } : {}) };
      if (head) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      column = last + 1;
    }
  }
  widths.forEach((width, index) => { if (index) sheet.getColumn(index).width = width; });
  sheet.pageSetup = { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
  return workbook.xlsx.writeBuffer();
}
