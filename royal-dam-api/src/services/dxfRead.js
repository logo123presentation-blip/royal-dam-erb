// Reads a text DXF drawing into plain shapes measured in metres.
// Scales that turn one unit into another. Any other scale on a whole plan only enlarges it for printing.
const UNIT_SCALES = [0.001, 0.01, 0.1, 10, 100, 1000, 0.0254, 2.54, 25.4, 39.37, 0.3048, 3.2808, 30.48, 304.8, 12, 1 / 12];
const METRES = { 4: 0.001, 5: 0.01, 6: 1, 14: 0.1 };
const UNIT_NAMES = { 1: 'متر', 0.1: 'ديسيمتر', 0.01: 'سنتيمتر', 0.001: 'مليمتر', 0.0254: 'بوصة', 0.3048: 'قدم' };
const NOT_MEASURED = new Set(['SPLINE', 'ELLIPSE', 'REGION', '3DSOLID', 'BODY', 'MLINE', '3DFACE', 'MESH', 'SURFACE', 'ACAD_TABLE', 'IMAGE']);

export const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

export function inside(point, points) {
  let result = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i], b = points[j];
    if ((a.y > point.y) !== (b.y > point.y) && point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x) result = !result;
  }
  return result;
}

// A "bulge" turns the segment between two polyline points into an arc.
export function pathSize(points, closed) {
  let length = 0, area = 0;
  points.forEach((a, index) => {
    if (index === points.length - 1 && !closed) return;
    const b = points[(index + 1) % points.length];
    const chord = distance(a, b);
    area += (a.x * b.y - b.x * a.y) / 2;
    if (a.bulge && chord) {
      const angle = 4 * Math.atan(a.bulge);
      const radius = chord / (2 * Math.sin(angle / 2));
      length += Math.abs(radius * angle);
      area += (radius * radius / 2) * (angle - Math.sin(angle));
    } else length += chord;
  });
  return { length, area: closed ? Math.abs(area) : 0 };
}

function decode(buffer) {
  const head = buffer.subarray(0, 4000).toString('latin1');
  const version = head.match(/\$ACADVER\s+1\s+AC(\d+)/)?.[1];
  const codepage = head.match(/\$DWGCODEPAGE\s+3\s+ANSI_(125\d)/)?.[1];
  // Files older than AutoCAD 2007 store Arabic in a Windows code page, not UTF-8.
  return new TextDecoder(version && Number(version) < 1021 && codepage ? `windows-${codepage}` : 'utf-8').decode(buffer);
}

const cleanText = value => value
  .replace(/\\U\+([0-9A-F]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
  .replace(/\\P|\^[IJM]/g, ' ').replace(/\\[ACcFHQTWfp][^;]*;/g, '').replace(/\\[LlOoKk~]/g, ' ').replace(/[{}]/g, '').replace(/%%[uUoO]/g, '').replace(/\s+/g, ' ').trim();

// The only values used here. Skipping the rest keeps a 100 MB drawing from filling the memory.
const CODES = new Set([1, 2, 3, 8, 10, 11, 12, 13, 14, 20, 21, 22, 23, 24, 30, 40, 41, 42, 43, 50, 51, 67, 70, 71, 72, 73, 75, 91, 92, 230]);

function parse(source) {
  let at = 0;
  const line = () => { let end = source.indexOf('\n', at); if (end < 0) end = source.length; const value = source.slice(at, end).trim(); at = end + 1; return value; };
  const model = [], blocks = new Map();
  let units = 0, section = '', entity = null, block = null, variable = '', named = false;
  while (at < source.length) {
    const code = Number(line());
    const value = line();
    if (named) { named = false; if (code === 2) { section = value; continue; } }
    if (code === 0) {
      entity = null;
      if (value === 'SECTION') named = true;
      else if (value === 'ENDSEC') section = '';
      else if (section === 'ENTITIES') model.push(entity = { type: value, groups: [] });
      else if (section === 'BLOCKS') {
        entity = { type: value, groups: [] };
        if (value === 'BLOCK') block = { head: entity, entities: [] };
        else if (value === 'ENDBLK') { if (block) blocks.set(block.head.groups.find(group => group[0] === 2)?.[1], block); block = null; } else block?.entities.push(entity);
      }
    } else if (entity) { if (CODES.has(code)) entity.groups.push([code, value]); }
    else if (code === 9) variable = value;
    else if (code === 70 && variable === '$INSUNITS') units = Number(value);
  }
  for (const item of [...model, ...[...blocks.values()].flatMap(({ head, entities }) => [head, ...entities])]) {
    item.get = code => item.groups.find(group => group[0] === code)?.[1];
    item.num = code => Number(item.get(code) ?? 0);
    item.layer = item.get(8) || '0';
  }
  // Group 67 = 1 is a print layout, which repeats the model.
  return { units, blocks, model: model.filter(item => item.get(67) !== '1') };
}

const arcPoints = (centre, radius, from, to) => {
  const sweep = ((to - from) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) || 2 * Math.PI;
  const steps = Math.max(2, Math.ceil(sweep / 0.2));
  return Array.from({ length: steps + 1 }, (_, step) => ({ x: centre.x + radius * Math.cos(from + sweep * step / steps), y: centre.y + radius * Math.sin(from + sweep * step / steps) }));
};
const radians = degrees => degrees * Math.PI / 180;

function hatchPaths(item) {
  const start = item.groups.findIndex(([code]) => code === 91);
  const paths = [];
  let path = null, edge = null;
  for (const [code, raw] of start < 0 ? [] : item.groups.slice(start + 1)) {
    if (code === 75) break;
    const value = Number(raw);
    if (code === 92) { paths.push(path = { polyline: Boolean(value & 2), points: [], edges: [] }); edge = null; } else if (!path) continue;
    else if (path.polyline) {
      if (code === 10) path.points.push({ x: value, y: 0, bulge: 0 });
      else if (code === 20 && path.points.length) path.points.at(-1).y = value;
      else if (code === 42 && path.points.length) path.points.at(-1).bulge = value;
    } else if (code === 72) path.edges.push(edge = { 72: value });
    else if (edge) edge[code] = value;
  }
  return paths.map(({ polyline, points, edges }) => {
    if (polyline) return points;
    if (edges.some(item => item[72] > 2)) return null; // curved edges we cannot measure
    return edges.flatMap(item => {
      if (item[72] === 1) return [{ x: item[10], y: item[20] }];
      const direction = item[73] === 0 ? -1 : 1;
      const points = arcPoints({ x: item[10], y: item[20] }, item[40], radians(item[50]), radians(item[51])).slice(0, -1);
      return direction === 1 ? points : points.map(point => ({ x: point.x, y: 2 * item[20] - point.y }));
    });
  });
}

function readShapes(entities) {
  const shapes = [], inserts = [], texts = [], dimensions = [], skipped = {};
  const seen = new Set();
  const skip = type => { skipped[type] = (skipped[type] || 0) + 1; };
  for (let index = 0; index < entities.length; index++) {
    const item = entities[index];
    const { layer } = item;
    // An extrusion of -1 means the object was mirrored, so its x values are reversed.
    const flip = item.num(230) === -1 ? -1 : 1;
    const at = { x: item.num(10) * flip, y: item.num(20), z: item.num(30) };
    if (item.type === 'LINE') {
      const points = [{ x: item.num(10), y: item.num(20) }, { x: item.num(11), y: item.num(21) }];
      const key = [layer, ...points.map(point => `${point.x},${point.y}`).sort()].join('|');
      if (seen.has(key)) continue; // the same line drawn twice
      seen.add(key);
      shapes.push({ kind: 'line', layer, points });
    } else if (item.type === 'LWPOLYLINE' || item.type === 'POLYLINE') {
      const flags = item.num(70);
      const points = [];
      if (item.type === 'LWPOLYLINE') {
        for (const [code, value] of item.groups) {
          if (code === 10) points.push({ x: Number(value) * flip, y: 0, bulge: 0 });
          else if (code === 20 && points.length) points.at(-1).y = Number(value);
          else if (code === 42 && points.length) points.at(-1).bulge = Number(value) * flip;
        }
      } else {
        while (entities[index + 1]?.type === 'VERTEX') {
          const vertex = entities[++index];
          if (!(vertex.num(70) & 16)) points.push({ x: vertex.num(10) * flip, y: vertex.num(20), bulge: vertex.num(42) * flip });
        }
        if (flags & 80) { skip('MESH'); continue; }
      }
      let closed = Boolean(flags & 1);
      if (!closed && points.length > 3 && distance(points[0], points.at(-1)) < 1e-6) { points.pop(); closed = true; }
      if (points.length > 1) shapes.push({ kind: 'polyline', layer, points, closed: closed && points.length > 2 || closed && points.some(point => point.bulge), width: item.num(43) });
    } else if (item.type === 'CIRCLE') shapes.push({ kind: 'circle', layer, points: arcPoints(at, item.num(40), 0, 2 * Math.PI).slice(0, -1), centre: at, radius: item.num(40), closed: true });
    else if (item.type === 'ARC') {
      const from = radians(item.num(50)), to = radians(item.num(51));
      shapes.push({ kind: 'arc', layer, points: arcPoints({ x: item.num(10), y: at.y }, item.num(40), from, to).map(point => ({ x: point.x * flip, y: point.y })), centre: at, radius: item.num(40), sweep: ((to - from) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) || 2 * Math.PI });
    } else if (item.type === 'SOLID' || item.type === 'TRACE') {
      const corner = code => ({ x: item.num(code) * flip, y: item.num(code + 10) });
      shapes.push({ kind: 'hatch', layer, solid: true, paths: [[corner(10), corner(11), corner(13), corner(12)]], points: [corner(10), corner(11), corner(13), corner(12)], closed: true });
    } else if (item.type === 'HATCH') {
      const paths = hatchPaths(item);
      if (!paths.length || paths.some(path => !path || path.length < 2)) { skip('HATCH'); continue; }
      const real = flip === 1 ? paths : paths.map(path => path.map(point => ({ ...point, x: -point.x, bulge: -(point.bulge || 0) })));
      shapes.push({ kind: 'hatch', layer, solid: item.num(70) === 1, paths: real, points: real.flat(), closed: true });
    } else if (['TEXT', 'MTEXT', 'ATTRIB'].includes(item.type)) {
      const value = cleanText(item.groups.filter(([code]) => code === 1 || code === 3).sort((a, b) => b[0] - a[0]).map(group => group[1]).join(''));
      if (value) texts.push({ ...at, layer, value });
    } else if (item.type === 'INSERT' || item.type === 'POINT') {
      inserts.push({ ...at, layer, block: item.type === 'INSERT' ? item.get(2) || 'بدون اسم' : '', sx: (Number(item.get(41) ?? 1) || 1) * flip, sy: Number(item.get(42) ?? 1) || 1, angle: radians(item.num(50)) * flip, count: Math.max(1, item.num(70)) * Math.max(1, item.num(71)) });
    } else if (item.type === 'DIMENSION') {
      const text = cleanText(item.get(1) || '');
      // AutoCAD leaves the measured value out of the file when it is exactly 1.
      dimensions.push({ text: text === '<>' ? '' : text, value: Number(item.get(42) ?? 1), layer });
    }
    else if (NOT_MEASURED.has(item.type)) skip(item.type);
  }
  return { shapes, inserts, texts, dimensions, skipped };
}

function place(insert, base) {
  const cos = Math.cos(insert.angle), sin = Math.sin(insert.angle), mirror = Math.sign(insert.sx * insert.sy);
  const point = item => {
    const x = (item.x - base.x) * insert.sx, y = (item.y - base.y) * insert.sy;
    return { ...item, x: insert.x + x * cos - y * sin, y: insert.y + x * sin + y * cos, ...(item.bulge ? { bulge: item.bulge * mirror } : {}) };
  };
  // Block parts drawn on layer 0 take the layer of the inserted block.
  const layer = item => item.layer === '0' ? insert.layer : item.layer;
  return {
    text: item => ({ ...point(item), layer: layer(item) }),
    insert: item => ({ ...point(item), layer: layer(item), sx: item.sx * insert.sx, sy: item.sy * insert.sy, angle: insert.angle + item.angle * mirror }),
    shape: item => ({
      ...item, layer: layer(item), block: insert.block, points: item.points.map(point),
      ...(item.paths ? { paths: item.paths.map(path => path.map(point)) } : {}),
      ...(item.centre ? { centre: point(item.centre), radius: item.radius * Math.abs(insert.sx) } : {}),
      ...(item.width ? { width: item.width * Math.abs(insert.sx) } : {}),
    }),
  };
}

export function bounds(points) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const { x, y } of points) { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); }
  return { minX, minY, maxX, maxY, size: Math.max(maxX - minX, maxY - minY) };
}

export function readDxf(buffer, openBlock, doorWidths) {
  const { units, blocks, model } = parse(decode(buffer));
  const drawing = readShapes(model);
  const contents = new Map();
  const contentOf = name => {
    if (!contents.has(name)) contents.set(name, blocks.has(name) ? readShapes(blocks.get(name).entities) : null);
    return contents.get(name);
  };
  const uses = {};
  for (const { block } of drawing.inserts) uses[block] = (uses[block] || 0) + 1;
  // Blocks are normally counted. A block used once that holds a whole plan, and doors and windows, are opened and measured.
  const enlargedBlocks = [];
  const queue = drawing.inserts.splice(0).map(insert => ({ insert, depth: 0 }));
  for (const { insert, depth } of queue) {
    const content = insert.block && contentOf(insert.block);
    const parts = content ? content.shapes.length + content.inserts.length : 0;
    const whole = depth ? parts >= 300 : uses[insert.block] === 1 && parts >= 20;
    if (!content || depth > 5 || !(whole || openBlock(insert, content))) {
      if (content) {
        content.box ??= bounds(content.shapes.flatMap(shape => shape.points));
        const { minX, minY, maxX, maxY } = content.box, head = blocks.get(insert.block).head, to = place(insert, { x: head.num(10), y: head.num(20) });
        if (minX <= maxX) insert.corners = [[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY]].map(([x, y]) => to.text({ x, y })).map(({ x, y }) => ({ x, y }));
      }
      drawing.inserts.push(insert); continue;
    }
    const head = blocks.get(insert.block).head;
    const base = { x: head.num(10), y: head.num(20) };
    const enlarged = Math.abs(insert.sx);
    if (!depth && parts >= 300 && Math.abs(enlarged - Math.abs(insert.sy)) < 1e-6 && Math.abs(enlarged - 1) > 1e-3 && !UNIT_SCALES.some(scale => Math.abs(enlarged / scale - 1) < 0.01)) {
      // Measured at its own size, around the same middle so it stays next to its title.
      const box = bounds(content.shapes.flatMap(shape => shape.points)), middle = { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 };
      const from = place(insert, base).text(middle), own = { ...insert, sx: Math.sign(insert.sx), sy: Math.sign(insert.sy) }, to = place(own, base).text(middle);
      Object.assign(insert, own, { x: insert.x + from.x - to.x, y: insert.y + from.y - to.y });
      enlargedBlocks.push(insert.block);
    }
    const to = place(insert, base);
    for (const shape of content.shapes) drawing.shapes.push(to.shape(shape));
    drawing.texts.push(...content.texts.map(to.text));
    drawing.dimensions.push(...content.dimensions);
    for (const [type, count] of Object.entries(content.skipped)) drawing.skipped[type] = (drawing.skipped[type] || 0) + count;
    queue.push(...content.inserts.map(item => ({ insert: to.insert(item), depth: depth + 1 })));
  }

  // The unit stored in a DXF is often just the program's default, so it is only trusted when the size makes sense.
  const { size } = bounds([...drawing.shapes.flatMap(shape => shape.points), ...drawing.inserts]);
  const stated = METRES[units];
  // A door leaf is always 0.55 to 1.3 m wide, so the doors show the real unit.
  const widths = doorWidths(drawing.shapes).sort((a, b) => a - b);
  const door = widths.length >= 2 && widths[widths.length >> 1];
  const proven = door && [1, 0.01, 0.001, 0.0254, 0.3048].find(unit => door * unit >= 0.55 && door * unit <= 1.3);
  // Written dimensions on a building are mostly between 0.3 and 30 m.
  const measured = drawing.dimensions.map(item => item.value).filter(value => value > 0).sort((a, b) => a - b);
  const middle = measured.length >= 5 && measured[measured.length >> 1];
  const fits = middle && [stated, 1, 0.01, 0.001, 0.0254, 0.3048].find(unit => unit && middle * unit >= 0.3 && middle * unit <= 30);
  const known = proven || fits || stated && size * stated >= 3;
  const scale = proven || fits || (known ? stated : size > 2000 ? 0.001 : 1);
  const unitNote = !proven && fits ? `وحدة الرسم: ${UNIT_NAMES[scale]} (مؤكدة من ${measured.length} بُعد مكتوب)` : proven ? `وحدة الرسم: ${UNIT_NAMES[scale]} (مؤكدة من عرض الأبواب)` : known ? `وحدة الرسم: ${UNIT_NAMES[scale]}` : `وحدة الرسم غير محددة في الملف، واعتُبرت ${UNIT_NAMES[scale]}. راجع طولًا معروفًا للتأكد`;
  const metres = point => ({ ...point, x: point.x * scale, y: point.y * scale, ...(point.z !== undefined ? { z: point.z * scale } : {}) });
  for (const shape of drawing.shapes) {
    shape.points = shape.points.map(metres);
    if (shape.paths) shape.paths = shape.paths.map(path => path.map(metres));
    if (shape.centre) { shape.centre = metres(shape.centre); shape.radius *= scale; }
    if (shape.width) shape.width *= scale;
    if (shape.kind === 'hatch') {
      // The outer edge minus the holes inside it.
      const areas = shape.paths.map(path => ({ path, area: pathSize(path, true).area })).sort((a, b) => b.area - a.area);
      shape.area = areas.reduce((sum, { path, area }, index) => sum + (areas.slice(0, index).filter(outer => inside(path[0], outer.path)).length % 2 ? -area : area), 0);
      shape.length = 0;
    } else if (shape.kind === 'circle') { shape.area = Math.PI * shape.radius ** 2; shape.length = 2 * Math.PI * shape.radius; } else if (shape.kind === 'arc') { shape.area = 0; shape.length = shape.radius * shape.sweep; } else Object.assign(shape, pathSize(shape.points, shape.closed));
  }
  return {
    ...drawing, unitNote, enlargedBlocks,
    texts: drawing.texts.map(metres),
    inserts: drawing.inserts.map(insert => ({ ...metres(insert), ...(insert.corners ? { box: bounds(insert.corners.map(metres)) } : {}) })),
    dimensions: drawing.dimensions.map(item => ({ ...item, value: item.value * scale })),
  };
}
