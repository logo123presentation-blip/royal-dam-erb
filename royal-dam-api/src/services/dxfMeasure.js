// Turns a DXF drawing into takeoff rows: rooms, walls, openings, plots, lengths, counts and levels.
import { bounds, distance, inside, pathSize, readDxf } from './dxfRead.js';

const LISTED_PER_LAYER = 15;
export const LAYER_CLASSES = ['wall', 'door', 'window', 'column', 'footing', 'beam', 'stair', 'furniture', 'other'];
const LAYER_WORDS = [
  ['furniture', /furn|chair|sofa|phone|\bcpu\b|\bcars?\b|garden|tree|plant|landsc|slat|people|\banno|\btext|\bdim|title|border|defpoints|أثاث|اثاث|شجر|حديقة|سيار|نصوص|أبعاد/],
  ['door', /door|\bdr\b|باب|ابواب|أبواب/],
  ['window', /window|\bwin\b|glaz|شباك|شبابيك|نافذ|نوافذ/],
  ['column', /\bcol(umn)?s?\b|colm|عمود|أعمدة|اعمدة/],
  ['footing', /foot|found|قواعد|قاعدة|أساس|اساس/],
  ['beam', /beam|كمر|ميد/],
  ['stair', /stair|درج|سلم|سلالم/],
  ['wall', /wall|section ?cut|brick|masonry|حائط|حوائط|جدار|جدران|حيطان/],
];
const CLASS_NAMES = { column: 'أعمدة', footing: 'قواعد', beam: 'كمرات وميد' };
const classOf = name => { const words = name.toLowerCase().replace(/[_\-$|.\d]+/g, ' '); return LAYER_WORDS.find(([, pattern]) => pattern.test(words))?.[0]; };
const PLAN_TITLE = /\b(floor|storey|level|plan|basement)\b|^\W*(the )?roof\W*$|الدور|الطابق|مسقط|القبو|السطح|البدروم/i;
const SECTION_TITLE = /\b(section|elevation)s?\b|قطاع|واجهة|واجهه|تفصيل/i;
const FIXTURE = /sink|basin|lavab|\bw\.?c\b|toilet|bidet|shower|bath ?tub|urinal|مغسل|حوض|مرحاض|بانيو/i;
const LEVEL_TEXT = /^(?=.*(?:[+±]|GL|FL|منسوب))[+±-]?\s*(?:F?GL|S?FF?L|منسوب)?\s*[:=]?\s*([+±-]?)\s*(\d+\.\d{2,3})\s*(?:m|م)?$/i;
const AREA_TEXT = /^(\d+(?:\.\d+)?)\s*(?:m2|m²|م2|م²)$/i;
const SIZE_TEXT = /^(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)(\s*m|\s*م)?$/i;

const round = value => Math.round(value * 1000) / 1000;
const show = value => String(Math.round(value * 100) / 100);

// Finds plots drawn as separate lines, including neighbouring plots that share a side.
function lineLoops(lines, tolerance = 0.001) {
  const nodes = [], cells = new Map();
  const nodeOf = point => {
    const cx = Math.round(point.x / tolerance), cy = Math.round(point.y / tolerance);
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (const node of cells.get(`${x},${y}`) ?? []) if (distance(node, point) <= tolerance) return node;
    const node = { x: point.x, y: point.y, links: new Set() };
    nodes.push(node); cells.set(`${cx},${cy}`, [...cells.get(`${cx},${cy}`) ?? [], node]);
    return node;
  };
  const segments = lines.map(line => [nodeOf(line.points[0]), nodeOf(line.points[1])]).filter(([a, b]) => a !== b);
  // A side that ends in the middle of another line splits that line there.
  // shortcut: compares every line with every corner, so very busy layers are only joined end to end.
  const corners = [...nodes];
  for (const [a, b] of segments) {
    const length = distance(a, b);
    const on = lines.length > 1500 ? [] : corners.filter(node => node !== a && node !== b && Math.abs((b.x - a.x) * (node.y - a.y) - (b.y - a.y) * (node.x - a.x)) / length <= tolerance && distance(node, a) < length && distance(node, b) < length);
    const chain = [a, ...on.sort((one, two) => distance(one, a) - distance(two, a)), b];
    chain.slice(1).forEach((node, index) => { chain[index].links.add(node); node.links.add(chain[index]); });
  }
  const loose = nodes.filter(node => node.links.size === 1);
  while (loose.length) {
    const node = loose.pop();
    for (const other of node.links) { other.links.delete(node); if (other.links.size === 1) loose.push(other); }
    node.links.clear();
  }
  // Walk each side in both directions, always taking the sharpest turn: every walk encloses one plot.
  const angle = (from, to) => Math.atan2(to.y - from.y, to.x - from.x);
  const seen = new Map();
  const loops = [];
  for (const start of nodes) for (const first of start.links) {
    if (seen.get(start)?.has(first)) continue;
    const loop = [];
    for (let from = start, to = first; !seen.get(from)?.has(to);) {
      if (!seen.has(from)) seen.set(from, new Set());
      seen.get(from).add(to); loop.push(from);
      const back = angle(to, from);
      const turn = node => { const value = (back - angle(to, node)) % (2 * Math.PI); return value <= 1e-9 ? value + 2 * Math.PI : value; };
      const next = [...to.links].reduce((best, node) => turn(node) < turn(best) ? node : best);
      from = to; to = next;
    }
    const signed = loop.reduce((sum, a, index) => { const b = loop[(index + 1) % loop.length]; return sum + (a.x * b.y - b.x * a.y) / 2; }, 0);
    if (signed > tolerance) loops.push(loop); // the outside of the whole group is walked the other way round
  }
  return loops;
}

// The two faces of a wall drawn as parallel lines: returns wall length per thickness.
function facingLines(segments) {
  const walls = [];
  segments.forEach((one, index) => {
    const length = distance(...one);
    if (length < 0.05) return;
    const ux = (one[1].x - one[0].x) / length, uy = (one[1].y - one[0].y) / length;
    const partners = [];
    segments.forEach((two, other) => {
      if (other === index) return;
      const along = two.map(point => (point.x - one[0].x) * ux + (point.y - one[0].y) * uy);
      const across = two.map(point => (point.y - one[0].y) * ux - (point.x - one[0].x) * uy);
      if (Math.abs(across[0] - across[1]) > 0.02 * Math.abs(along[0] - along[1]) + 1e-4) return;
      const gap = Math.abs(across[0] + across[1]) / 2;
      const from = Math.max(0, Math.min(...along)), to = Math.min(length, Math.max(...along));
      if (gap >= 0.07 && gap <= 0.5 && to - from > 0.02) partners.push({ gap, from, to });
    });
    let free = [[0, length]];
    for (const { gap, from, to } of partners.sort((a, b) => a.gap - b.gap)) {
      const next = [];
      for (const [a, b] of free) {
        const start = Math.max(a, from), end = Math.min(b, to);
        if (end <= start) { next.push([a, b]); continue; }
        walls.push({ thickness: gap, length: (end - start) / 2 });
        if (start > a) next.push([a, start]);
        if (end < b) next.push([end, b]);
      }
      free = next;
    }
    // The outer face runs past the inner one at corners (shared by two faces) and where another wall joins (one face only).
    const gap = partners[0]?.gap;
    if (gap) for (const [a, b] of free) if (b - a <= gap * 1.5) walls.push({ thickness: gap, length: (b - a) * (a > 0.001 && b < length - 0.001 ? 1 : 0.5) });
  });
  return walls;
}

// A door closes the room but is not wall, so it is left out of the perimeter.
const EMPTY = 0, WALL = 1, EDGE = 2, DOOR = 3, GLASS = 4;

// A fine grid of the plan. Walls are filled in, then each room is flooded from its name.
function makeGrid(points) {
  const box = bounds(points);
  const cell = Math.max(0.01, box.size / 6000);
  // The odd offset keeps wall faces from falling exactly on the middle of a cell.
  const x0 = box.minX - 1.0037, y0 = box.minY - 1.0037;
  const width = Math.ceil((box.maxX - box.minX + 2.01) / cell), height = Math.ceil((box.maxY - box.minY + 2.01) / cell);
  const cells = new Uint8Array(width * height);
  const column = x => Math.floor((x - x0) / cell), row = y => Math.floor((y - y0) / cell);
  return {
    cell, width, height, cells, column, row, x0, y0,
    fill(paths, value = WALL) {
      const { minY, maxY } = bounds(paths.flat());
      for (let line = Math.max(0, row(minY)); line <= Math.min(height - 1, row(maxY)); line++) {
        const y = y0 + (line + 0.5) * cell;
        const cuts = [];
        for (const path of paths) path.forEach((a, index) => { const b = path[(index + 1) % path.length]; if ((a.y > y) !== (b.y > y)) cuts.push(a.x + (y - a.y) * (b.x - a.x) / (b.y - a.y)); });
        cuts.sort((a, b) => a - b);
        for (let pair = 0; pair + 1 < cuts.length; pair += 2) for (let x = Math.max(0, Math.ceil((cuts[pair] - x0) / cell - 0.5)); x < Math.min(width, Math.ceil((cuts[pair + 1] - x0) / cell - 0.5)); x++) if (value === WALL || cells[line * width + x] === EMPTY) cells[line * width + x] = value;
      }
    },
    line(a, b, value = EDGE) {
      const length = distance(a, b) || 1;
      const over = cell / length; // reach slightly past both ends so corners stay closed
      const steps = Math.ceil(length / cell * 2) + 4;
      for (let step = 0; step <= steps; step++) {
        const t = -over + (1 + 2 * over) * step / steps;
        const x = column(a.x + (b.x - a.x) * t), y = row(a.y + (b.y - a.y) * t);
        if (x >= 0 && y >= 0 && x < width && y < height && cells[y * width + x] === EMPTY) cells[y * width + x] = value;
      }
    },
  };
}

// Named rooms first, then every other closed space, then the outside.
function floodRooms(grid, labels) {
  const { cells, width, height, cell, column, row, x0, y0 } = grid;
  const owner = new Int32Array(cells.length);
  const rooms = [];
  const flood = (start, own) => {
    const id = rooms.length + 1, stack = [start];
    let count = 0, edges = 0, thin = 0, open = false, left = width, right = 0, bottom = height, top = 0;
    owner[start] = id;
    while (stack.length) {
      const at = stack.pop(), x = at % width, y = (at - x) / width;
      count++;
      if (x < left) left = x; if (x > right) right = x; if (y < bottom) bottom = y; if (y > top) top = y;
      if (!x || !y || x === width - 1 || y === height - 1) open = true;
      for (const next of [x ? at - 1 : -1, x < width - 1 ? at + 1 : -1, at - width, at + width]) {
        if (next < 0 || next >= cells.length || cells[next] === DOOR) continue;
        if (cells[next] !== EMPTY) { edges++; if (cells[next] === EDGE) thin++; } else if (!owner[next]) { owner[next] = id; stack.push(next); }
      }
    }
    // A thin line runs through the middle of its cells, so half of each belongs to the room.
    rooms.push({ labels: own, area: (count + thin / 2) * cell * cell, perimeter: edges * cell, open, box: { left: x0 + left * cell, right: x0 + (right + 1) * cell, bottom: y0 + bottom * cell, top: y0 + (top + 1) * cell } });
  };
  for (const label of labels) {
    const cx = column(label.x), cy = row(label.y), reach = Math.ceil(0.3 / cell);
    let start = -1;
    for (let ring = 0; ring <= reach && start < 0; ring++) for (let dx = -ring; dx <= ring && start < 0; dx++) for (const dy of [-ring, ring]) for (const [x, y] of [[cx + dx, cy + dy], [cx + dy, cy + dx]]) if (start < 0 && x >= 0 && y >= 0 && x < width && y < height && cells[y * width + x] === EMPTY) start = y * width + x;
    if (start < 0) continue;
    if (owner[start]) rooms[owner[start] - 1].labels.push(label);
    else flood(start, [label]);
  }
  for (let at = 0; at < cells.length; at++) if (cells[at] === EMPTY && !owner[at]) flood(at, []);
  const outside = rooms.filter(room => room.open);
  return { rooms: rooms.filter(room => !room.open), gross: cells.length * cell * cell - outside.reduce((sum, room) => sum + room.area, 0), facade: outside.reduce((sum, room) => sum + room.perimeter, 0) };
}

// Wall area and thickness read from the filled cells of one plan.
function filledWalls({ cells, width, height, cell, column, row }, box) {
  // Walls drawn as a thick centre line reach outside the box of their points.
  const left = Math.max(0, column(box.minX - 0.5)), right = Math.min(width - 1, column(box.maxX + 0.5)), bottom = Math.max(0, row(box.minY - 0.5)), top = Math.min(height - 1, row(box.maxY + 0.5));
  const across = new Uint16Array(cells.length);
  for (let y = bottom; y <= top; y++) for (let x = left; x <= right;) { let end = x; while (end <= right && cells[y * width + end] === WALL) end++; for (let at = x; at < end; at++) across[y * width + at] = end - x; x = end + 1; }
  const counts = new Map();
  for (let x = left; x <= right; x++) for (let y = bottom; y <= top;) { let end = y; while (end <= top && cells[end * width + x] === WALL) end++; for (let at = y; at < end; at++) { const size = Math.min(across[at * width + x], end - y); counts.set(size, (counts.get(size) || 0) + 1); } y = end + 1; }
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  const groups = [];
  for (const [size, count] of [...counts].sort((a, b) => b[1] - a[1])) {
    const near = groups.find(group => Math.abs(group.size - size) <= 1);
    if (near) { near.sum += size * count; near.count += count; } else if (count > total * 0.05 && size * cell <= 0.6) groups.push({ size, sum: size * count, count });
  }
  const grouped = groups.reduce((sum, group) => sum + group.count, 0);
  // Corners and joints have no thickness of their own, so they are shared between the walls.
  return groups.map(group => { const thickness = Math.round(group.sum / group.count * cell * 100) / 100; return { thickness, length: group.count / grouped * total * cell * cell / thickness }; });
}

function clusters(shapes, gap) {
  const items = shapes.map(shape => ({ shape, box: bounds(shape.points) })).sort((a, b) => a.box.minX - b.box.minX);
  const parent = items.map((_, index) => index);
  const root = index => { while (parent[index] !== index) index = parent[index] = parent[parent[index]]; return index; };
  items.forEach(({ box }, index) => {
    for (let other = index + 1; other < items.length && items[other].box.minX <= box.maxX + gap; other++) if (items[other].box.minY <= box.maxY + gap && box.minY <= items[other].box.maxY + gap) parent[root(other)] = root(index);
  });
  const groups = new Map();
  items.forEach(({ shape }, index) => { const key = root(index); if (groups.has(key)) groups.get(key).push(shape); else groups.set(key, [shape]); });
  return [...groups.values()];
}

// Reads a door leaf from its swing: where it is hinged, where it closes and how wide it is.
function doorLeaf(shape) {
  if (shape.kind === 'arc') return shape.sweep > 0.5 && shape.sweep < 3.3 ? { width: shape.radius, hinge: shape.centre, ends: [shape.points[0], shape.points.at(-1)] } : null;
  if (shape.kind !== 'polyline' || shape.closed) return null;
  const { points } = shape;
  const bulge = points.findIndex(point => Math.abs(point.bulge || 0) > 0.1);
  if (bulge >= 0 && points[bulge + 1]) {
    const a = points[bulge], b = points[bulge + 1], half = 2 * Math.atan(a.bulge);
    const radius = Math.abs(distance(a, b) / (2 * Math.sin(half)));
    const hinge = points.find(point => point !== a && point !== b && Math.abs(distance(point, a) - radius) < radius * 0.05 && Math.abs(distance(point, b) - radius) < radius * 0.05);
    return { width: radius, hinge, ends: [a, b] };
  }
  if (points.length < 5) return null;
  for (const [hinge, arc] of [[points[0], points.slice(1)], [points.at(-1), points.slice(0, -1)]]) {
    const radius = distance(hinge, arc[0]);
    if (radius && arc.every(point => Math.abs(distance(hinge, point) - radius) < radius * 0.03)) return { width: radius, hinge, ends: [arc[0], arc.at(-1)] };
  }
  return null;
}

const countBy = (list, key) => { const groups = new Map(); for (const item of list) { const name = key(item); if (groups.has(name)) groups.get(name).push(item); else groups.set(name, [item]); } return groups; };

// Steps are equal parallel lines, one tread apart.
function stairTreads(lines) {
  const treads = new Set();
  const rows = countBy(lines.filter(({ points: [a, b], length }) => length >= 0.7 && length <= 3 && a !== b), ({ points: [a, b], length }) => {
    const angle = (Math.atan2(b.y - a.y, b.x - a.x) + Math.PI * 2 + 1e-3) % Math.PI, ux = Math.cos(angle), uy = Math.sin(angle);
    return [Math.round(angle * 50), Math.round(length * 50), Math.round(Math.min(a.x * ux + a.y * uy, b.x * ux + b.y * uy) * 20)].join();
  });
  for (const row of rows.values()) {
    if (row.length < 5) continue;
    const { points: [a, b], length } = row[0];
    const offset = line => ((line.points[0].x - a.x) * (b.y - a.y) - (line.points[0].y - a.y) * (b.x - a.x)) / length;
    const sorted = row.map(line => ({ line, at: offset(line) })).sort((one, two) => one.at - two.at).filter((item, index, all) => !index || item.at - all[index - 1].at > 0.01);
    for (let first = 0, last = 0; first < sorted.length; first = last + 1) {
      last = first;
      const step = sorted[first + 1]?.at - sorted[first].at;
      if (step >= 0.24 && step <= 0.36) while (sorted[last + 1] && Math.abs(sorted[last + 1].at - sorted[last].at - step) < 0.015) last++;
      if (last - first >= 4 && last - first < 30) for (const { line } of sorted.slice(first, last + 1)) treads.add(line);
    }
  }
  return treads;
}

const thicknessOf = points => { const { area, length } = pathSize(points, true); return length ? 2 * area / length : 0; };
const straightened = points => points.filter((point, index) => { const a = points.at(index - 1), b = points[(index + 1) % points.length]; return Math.abs((point.x - a.x) * (b.y - point.y) - (point.y - a.y) * (b.x - point.x)) > 1e-6 * (1 + distance(a, point) * distance(point, b)); });

// Walls drawn as closed outlines, and the thin window frames between them.
function wallOutlines(segments) {
  if (segments.length > 1500) return { bars: [], glass: [], rest: segments };
  const loops = lineLoops(segments.map(points => ({ points })));
  const bars = loops.filter(points => { const size = thicknessOf(points); return size >= 0.07 && size < 0.6; }), glass = loops.filter(points => thicknessOf(points) < 0.07);
  const middles = [...bars, ...glass].flatMap(points => points.map((a, index) => { const b = points[(index + 1) % points.length]; return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }));
  const used = ([a, b]) => { const length = distance(a, b); return middles.some(point => Math.abs(distance(a, point) + distance(point, b) - length) < 1e-4); };
  return { bars: bars.map(straightened), glass, rest: segments.filter(segment => !used(segment)) };
}

// A door or window is the gap between two wall ends that face each other, or between a wall end and the next wall.
function wallGaps(bars, grid) {
  const ends = [];
  for (const points of bars) points.forEach((a, index) => {
    const b = points[(index + 1) % points.length], before = points.at(index - 1), after = points[(index + 2) % points.length], length = distance(a, b);
    if (length < 0.07 || length > 0.5) return;
    const nx = (b.y - a.y) / length, ny = (a.x - b.x) / length; // points away from the wall
    const back = (point, corner) => ((point.x - corner.x) * nx + (point.y - corner.y) * ny) / (distance(point, corner) || 1);
    if (back(before, a) < -0.9 && back(after, b) < -0.9) ends.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, nx, ny, length });
  });
  const isWall = (x, y) => grid.cells[grid.row(y) * grid.width + grid.column(x)] === WALL;
  const clear = (end, reach) => { for (let step = grid.cell * 2; step < reach; step += grid.cell) if (isWall(end.x + end.nx * step, end.y + end.ny * step)) return step; return reach; };
  const gaps = [], done = new Set();
  const facing = ends.flatMap((one, index) => ends.slice(index + 1).map(two => ({ one, two, width: (two.x - one.x) * one.nx + (two.y - one.y) * one.ny, side: Math.abs((two.x - one.x) * one.ny - (two.y - one.y) * one.nx) })).filter(({ two, width, side }) => one.nx * two.nx + one.ny * two.ny < -0.98 && width >= 0.4 && width <= 6 && side < Math.max(one.length, two.length) / 2 + 0.03)).sort((a, b) => a.width - b.width);
  for (const { one, two, width } of facing) {
    if (done.has(one) || done.has(two) || clear(one, width - grid.cell * 2) < width - grid.cell * 2) continue;
    done.add(one).add(two);
    gaps.push({ width, a: one, b: two });
  }
  for (const end of ends) if (!done.has(end)) {
    const width = clear(end, 1.6);
    if (width >= 0.55 && width < 1.55) gaps.push({ width: Math.round(width * 50) / 50, a: end, b: { x: end.x + end.nx * width, y: end.y + end.ny * width } });
  }
  return gaps;
}

// The same plan is often repeated on several sheets. Mirrored plans are real second buildings and do not match.
function samePlan(one, two) {
  if (Math.abs((one.box.maxX - one.box.minX) - (two.box.maxX - two.box.minX)) > 0.05 || Math.abs((one.box.maxY - one.box.minY) - (two.box.maxY - two.box.minY)) > 0.05) return false;
  const spots = ({ box, shapes }) => shapes.filter(shape => shape.class === 'wall').flatMap(shape => shape.points).map(point => [Math.round((point.x - box.minX) * 10), Math.round((point.y - box.minY) * 10)]);
  const known = new Set(spots(two).flatMap(([x, y]) => [-1, 0, 1].flatMap(dx => [-1, 0, 1].map(dy => `${x + dx},${y + dy}`))));
  const own = spots(one);
  return own.filter(([x, y]) => known.has(`${x},${y}`)).length >= own.length * 0.97;
}

function shapeName(shape) {
  if (shape.kind === 'circle') return `دائرة قطر ${show(shape.radius * 2)} م`;
  if (shape.points.length === 4) {
    const sides = shape.points.map((point, index) => distance(point, shape.points[(index + 1) % 4]));
    if (Math.abs(sides[0] - sides[2]) < 0.01 && Math.abs(sides[1] - sides[3]) < 0.01) return `مستطيل ${show(Math.max(sides[0], sides[1]))} × ${show(Math.min(sides[0], sides[1]))} م`;
  }
  return `شكل مغلق مساحته ${show(shape.area)} م²`;
}

export function measureDxf(buffer, layerClasses = {}, { wallHeight = 0, doorHeight = 0, windowHeight = 0 } = {}) {
  const kindOf = name => layerClasses[name] ?? classOf(name);
  const opening = (insert, content) => ['door', 'window'].includes(classOf(insert.block) ?? kindOf(insert.layer)) && content.shapes.some(shape => doorLeaf(shape));
  let { shapes, inserts, texts, dimensions, skipped, unitNote, enlargedBlocks } = readDxf(buffer, opening, all => all.filter(shape => (shape.block && classOf(shape.block) || kindOf(shape.layer)) === 'door').flatMap(shape => doorLeaf(shape)?.width ?? []));
  const items = [], used = new Set(), analysis = [];
  const report = (check, result, ok = true) => analysis.push({ check, result, ok });
  report('وحدة الرسم', unitNote.replace(/^وحدة الرسم:? ?/, ''), !/غير محددة/.test(unitNote));
  if (enlargedBlocks.length) report('مخططات مكبّرة للطباعة', `${enlargedBlocks.length} مخطط مرسوم مكبّرًا داخل الورقة، وأُعيد إلى مقاسه الحقيقي`);
  const add = (c, d, u, q, p, n = '', l = '') => items.push({ c, d, u, q: round(q), p, n, l });
  const layerRef = layer => `طبقة ${layer}`;
  for (const shape of shapes) shape.class = shape.block && classOf(shape.block) || kindOf(shape.layer) || 'other';
  const ofClass = name => shapes.filter(shape => shape.class === name);
  const treads = [];
  for (const kind of ['wall', 'other']) for (const line of stairTreads(shapes.filter(shape => shape.class === kind && shape.kind === 'line'))) { line.class = kind === 'wall' ? 'section' : 'other'; treads.push(line); }

  const isTitle = item => /\p{L}{2}/u.test(item.value) && item.value.length < 60 && (PLAN_TITLE.test(item.value) || SECTION_TITLE.test(item.value));
  const plain = value => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  // Floor names listed under each other belong to an area table, not to a plan.
  const titlesOf = list => { const found = list.filter(isTitle); return found.filter(one => !found.some(two => plain(two.value) !== plain(one.value) && distance(one, two) < 2.5)); };
  let titles = titlesOf(texts);

  // Group everything that belongs to one floor plan.
  const thin = shape => shape.closed && shape.length && 2 * shape.area / shape.length < 0.6;
  const isSolid = shape => shape.solid || shape.kind === 'polyline' && (shape.width || thin(shape));
  const isFace = shape => !shape.closed && !shape.width;
  const away = (box, point) => Math.hypot(Math.max(box.minX - point.x, 0, point.x - box.maxX), Math.max(box.minY - point.y, 0, point.y - box.maxY));
  const nearest = (list, distanceTo) => { let best = null, least = Infinity; for (const item of list) { const value = distanceTo(item); if (value < least) { best = item; least = value; } } return best; };
  let plans = [];
  if (ofClass('wall').some(shape => isSolid(shape) || isFace(shape))) plans = clusters(shapes.filter(shape => shape.class === 'wall' ? isSolid(shape) || isFace(shape) : ['column', 'window', 'door'].includes(shape.class)), 1.5)
    .filter(group => group.some(shape => shape.class === 'wall')).map(group => ({ shapes: group, box: bounds(group.flatMap(shape => shape.points)) }));
  // Loose pieces inside a plan are part of it.
  plans.sort((a, b) => b.box.size - a.box.size);
  plans = plans.filter((plan, index) => {
    const outer = plans.slice(0, index).find(other => !other.inner && away(other.box, { x: plan.box.minX, y: plan.box.minY }) === 0 && away(other.box, { x: plan.box.maxX, y: plan.box.maxY }) === 0);
    if (outer) { plan.inner = true; for (const shape of plan.shapes) outer.shapes.push(shape); }
    return !outer;
  });
  const ownTitles = countBy(titles, title => nearest(plans, plan => away(plan.box, title)));
  for (const plan of plans) {
    const near = title => away(plan.box, title);
    plan.title = nearest(ownTitles.get(plan) ?? [], near) ?? nearest(titles, near);
    if (plan.title && near(plan.title) > Math.max(60, plan.box.size * 2)) plan.title = null;
    plan.owned = Boolean(ownTitles.get(plan)?.includes(plan.title));
    plan.name = plan.title?.value ?? '';
  }
  // Sections and elevations show the same walls from the side.
  const sections = plans.filter(plan => plan.title && SECTION_TITLE.test(plan.name) && !PLAN_TITLE.test(plan.name));
  for (const shape of sections.flatMap(plan => plan.shapes)) shape.class = 'section';
  if (sections.length) report('قطاعات وواجهات', `لم تُحسب ضمن الحوائط: ${[...new Set(sections.map(plan => plan.name))].join('، ')}`);
  plans = plans.filter(plan => !sections.includes(plan));
  const within = (plan, point) => away(plan.box, point) < 1;
  const detail = countBy(plans.length > 1 ? inserts : [], insert => plans.find(plan => within(plan, insert)));
  const copies = [];
  for (const plan of [...plans].sort((a, b) => b.owned - a.owned || (detail.get(b)?.length ?? 0) - (detail.get(a)?.length ?? 0) || b.shapes.length - a.shapes.length)) {
    const original = plans.find(other => other !== plan && !copies.includes(other) && other.kept && (!plan.owned || plain(other.name) === plain(plan.name)) && samePlan(plan, other));
    if (original) { copies.push(plan); original.repeats = (original.repeats || 1) + 1; } else plan.kept = true;
  }
  if (copies.length) {
    plans = plans.filter(plan => plan.kept);
    const gone = new Set(copies.flatMap(plan => plan.shapes));
    const repeated = point => copies.some(plan => within(plan, point));
    shapes = shapes.filter(shape => !gone.has(shape) && !repeated(shape.points[0]));
    inserts = inserts.filter(insert => !repeated(insert));
    texts = texts.filter(text => !repeated(text));
    titles = titlesOf(texts);
    report('مخططات مكررة', `حُسب كل مخطط مرة واحدة: ${plans.filter(plan => plan.repeats).map(plan => `${plan.name || 'مخطط'} (مرسوم ${plan.repeats} مرات)`).join('، ')}. إذا كانت مباني متكررة فعلًا فاضرب في عددها`);
  }
  const planOf = point => plans.length ? nearest(plans, plan => away(plan.box, point)) : null;
  plans.forEach((plan, index) => { plan.name ||= plans.length > 1 ? `مخطط ${index + 1}` : ''; });
  // Two plans with the same title are two designs or two buildings, so they stay apart.
  for (const group of countBy(plans, plan => plan.name).values()) if (group.length > 1) group.sort((a, b) => a.box.minX - b.box.minX).forEach((plan, index) => { plan.name = `${plan.name} (${index + 1})`; });
  plans.sort((a, b) => a.box.minX - b.box.minX);
  const placeOf = shape => planOf(shape.points[0])?.name ?? '';
  const floors = [...new Set(plans.map(plan => plan.name))];

  // Survey software writes each point's number and level as texts exactly on the point.
  const textsAt = countBy(texts, item => `${item.x},${item.y}`);
  const survey = [];
  for (const point of inserts) {
    const labels = textsAt.get(`${point.x},${point.y}`) ?? [];
    const name = labels.find(label => /id|name|num/i.test(label.layer))?.value;
    if (name) { point.isPoint = true; survey.push({ ...point, name }); labels.forEach(label => used.add(label)); }
  }
  const names = texts.filter(item => !used.has(item) && /\p{L}{2}/u.test(item.value) && !SIZE_TEXT.test(item.value) && !LEVEL_TEXT.test(item.value) && !AREA_TEXT.test(item.value));
  const sizes = texts.filter(item => { const size = item.value.match(SIZE_TEXT); if (size) item.area = size[1] * size[2]; return size; });

  // Floor levels written on the plans and sections give the storey height.
  const levels = plans.length ? [...new Set(texts.flatMap(item => { const level = item.value.match(LEVEL_TEXT); if (!level) return []; used.add(item); return Number(`${/-/.test(item.value) ? '-' : ''}${level[2]}`); }))].sort((a, b) => a - b) : [];
  const storeys = countBy(levels.slice(1).map((level, index) => round(level - levels[index])).filter(height => height >= 2.6 && height <= 6), height => height);
  const storey = [...storeys].sort((a, b) => b[1].length - a[1].length)[0]?.[0] ?? 0;
  const heightNote = wallHeight ? '' : ' (من المناسيب المكتوبة، ويشمل سمك السقف. اكتب الارتفاع الصافي في إعدادات الحصر)';
  if (levels.length) report('المناسيب المكتوبة', `${levels.join('، ')}${storey ? ` — ارتفاع الدور ${storey} م` : ''}`);
  wallHeight ||= storey;
  if (plans.length) report('ارتفاع الحوائط', wallHeight ? `${wallHeight} م${heightNote}` : 'غير معروف: اكتبه في إعدادات الحصر ليُحسب المباني واللياسة', Boolean(wallHeight));

  // Doors and windows.
  const doors = [], doorLines = [];
  for (const shape of ofClass('door')) { const leaf = doorLeaf(shape); if (leaf) doors.push({ ...leaf, place: placeOf(shape) }); else if (!shape.closed && shape.points.length === 2) doorLines.push(shape); }
  const leafLine = line => doors.some(door => door.hinge && line.points.some(point => distance(point, door.hinge) < 0.1) && line.length < door.width * 1.1);
  const gates = doorLines.filter(line => line.length >= 0.6 && !leafLine(line));
  // Openings are measured from the walls themselves, so drawings without door or window layers work too.
  for (const plan of plans) {
    const faces = plan.shapes.filter(shape => shape.class === 'wall' && !isSolid(shape));
    const segments = faces.flatMap(shape => shape.points.slice(1).map((point, index) => [shape.points[index], point]));
    Object.assign(plan, { faces, outlines: wallOutlines(segments), grid: makeGrid(plan.shapes.flatMap(shape => shape.points)), openings: [] });
    for (const shape of plan.shapes) if (shape.class === 'wall' && isSolid(shape)) {
      if (shape.paths) plan.grid.fill(shape.paths);
      else if (shape.width) shape.points.forEach((b, index) => {
        const a = index ? shape.points[index - 1] : shape.closed ? shape.points.at(-1) : null;
        const length = a && distance(a, b);
        if (!length) return;
        const nx = (b.y - a.y) / length * shape.width / 2, ny = (a.x - b.x) / length * shape.width / 2;
        plan.grid.fill([[{ x: a.x + nx, y: a.y + ny }, { x: b.x + nx, y: b.y + ny }, { x: b.x - nx, y: b.y - ny }, { x: a.x - nx, y: a.y - ny }]]);
      });
      else plan.grid.fill([shape.points]);
    }
    for (const bar of plan.outlines.bars) plan.grid.fill([bar]);
    const byWall = plan.byWall = new Map();
    for (const { thickness, length } of [...filledWalls(plan.grid, plan.box), ...plan.outlines.rest.length <= 6000 ? facingLines(plan.outlines.rest) : []]) { const key = show(thickness); byWall.set(key, (byWall.get(key) || 0) + length); }
    for (const key of byWall.keys()) if (byWall.get(key) < 0.5) byWall.delete(key);
    plan.total = [...byWall.values()].reduce((sum, length) => sum + length, 0);
    if (plan.total < 3) { plan.grid = null; continue; } // a loose detail, not a floor plan
    const steps = new Map(treads.filter(line => within(plan, line.points[0])).map(line => [line.points.map(point => `${Math.round(point.x * 50)},${Math.round(point.y * 50)}`).sort().join(), line]));
    for (const line of treads) if (within(plan, line.points[0])) line.class = 'section';
    for (const [length, group] of countBy(steps.values(), line => show(line.length))) add('سلالم', `خطوط درج بطول ${length} م`, 'عدد', group.length, 'خطوط متوازية متساوية', `مجموع الأطوال ${show(length * group.length)} م.ط`, plan.name);
    const drawn = shapes.filter(shape => !['wall', 'section', 'stair'].includes(shape.class) && shape.kind !== 'hatch' && within(plan, shape.points[0])).flatMap(shape => shape.points);
    const parts = inserts.filter(insert => insert.box && insert.box.size > 0.5 && insert.box.size < 2.6 && within(plan, { x: insert.box.minX, y: insert.box.minY }));
    const glass = [...plan.outlines.glass, ...plan.shapes.filter(shape => shape.class === 'window').map(shape => shape.points)].flat();
    for (const gap of wallGaps(plan.outlines.bars, plan.grid)) {
      const { a, b, width } = gap, length = distance(a, b) || 1, ux = (b.x - a.x) / length, uy = (b.y - a.y) / length;
      const between = (point, margin) => { const along = (point.x - a.x) * ux + (point.y - a.y) * uy; return along > -margin && along < length + margin && Math.abs((point.x - a.x) * uy - (point.y - a.y) * ux) < 0.25 + margin; };
      const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const leaf = parts.filter(insert => away(insert.box, middle) < 0.3);
      for (const insert of leaf) insert.isDoor = true;
      const kind = glass.some(point => between(point, 0.02)) ? 'window' : leaf.length || drawn.some(point => between(point, 0)) ? 'door' : width <= 1.6 ? 'gap' : '';
      if (kind) plan.openings.push({ ...gap, kind, width: Math.round(width * 100) / 100 });
    }
    // Shop fronts run between wall faces, so the glass itself gives their width.
    plan.fronts = clusters([...plan.outlines.glass.map(points => ({ points, post: true })), ...plan.outlines.rest.map(points => ({ points }))], 0.1).filter(group => group.some(shape => shape.post)).map(group => bounds(group.flatMap(shape => shape.points))).filter(box => box.size >= 0.4 && Math.min(box.maxX - box.minX, box.maxY - box.minY) < 0.2 && !plan.openings.some(({ a, b }) => away(box, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }) < 0.4)).map(box => ({ kind: 'window', width: Math.round(box.size * 20) / 20 }));
    const named = kind => shapes.some(shape => shape.class === kind && within(plan, shape.points[0]));
    if (!named('door')) for (const [name, kind] of [['باب', 'door'], ['فتحة بدون باب مرسوم', 'gap']]) for (const [width, group] of countBy(plan.openings.filter(gap => gap.kind === kind), gap => show(Math.round(gap.width * 20) / 20))) add('أبواب', `${name} عرض ${width} م`, 'عدد', group.length, 'فتحات الحوائط', kind === 'gap' ? 'فتحة في الحائط لا يظهر فيها باب، راجعها' : '', plan.name);
    if (!named('window')) for (const [width, group] of countBy([...plan.openings, ...plan.fronts].filter(gap => gap.kind === 'window'), gap => show(Math.round(gap.width * 20) / 20))) add('شبابيك', `شباك أو واجهة زجاجية عرض ${width} م`, 'عدد', group.length, 'فتحات الحوائط', '', plan.name);
    plan.ownDoors = !named('door'); plan.ownWindows = !named('window');
  }
  plans = plans.filter(plan => plan.total >= 3);
  for (const [key, group] of countBy(doors, door => `${door.place}|${show(Math.round(door.width * 20) / 20)}`)) { const [place, width] = key.split('|'); add('أبواب', `باب عرض ${width} م`, 'عدد', group.length, 'الأبواب', 'كل ضلفة تُحسب بابًا', place); }
  for (const [key, group] of countBy(gates, line => `${placeOf(line)}|${show(Math.round(line.length * 20) / 20)}`)) { const [place, width] = key.split('|'); add('أبواب', `بوابة أو باب مرسوم كخط عرض ${width} م`, 'عدد', group.length, 'الأبواب', '', place); }
  const windows = clusters(ofClass('window'), 0.12).map(group => ({ width: Math.max(...group.flatMap(shape => shape.points.map((point, index) => index || shape.closed ? distance(point, shape.points.at(index - 1)) : 0))), place: placeOf(group[0]) })).filter(window => window.width >= 0.3);
  for (const [key, group] of countBy(windows, window => `${window.place}|${show(Math.round(window.width * 20) / 20)}`)) { const [place, width] = key.split('|'); add('شبابيك', `شباك عرض ${width} م`, 'عدد', group.length, 'الشبابيك', '', place); }

  // Walls and rooms.
  const checks = [];
  for (const plan of plans) {
    const { grid, outlines, byWall, total, name: place } = plan;
    const isRoof = /roof|السطح|سطح/i.test(place) && !plan.openings.length && !doors.some(door => door.place === place);
    plan.wall = Math.max(0, ...[...byWall.keys()].map(Number));
    const widths = (own, kind, listed) => own ? [...plan.openings, ...plan.fronts].filter(gap => kind.includes(gap.kind)).reduce((sum, gap) => sum + gap.width, 0) : listed.filter(item => item.place === place).reduce((sum, item) => sum + item.width, 0);
    const doorWidth = widths(plan.ownDoors, ['door', 'gap'], doors), windowWidth = widths(plan.ownWindows, ['window'], windows);
    for (const [thickness, length] of byWall) {
      if (wallHeight && !isRoof) add('أعمال محسوبة', `مباني حوائط سمك ${thickness} م`, 'م²', length * wallHeight, 'محسوبة', `الطول ${show(length)} م × الارتفاع ${wallHeight} م${heightNote}${doorHeight && windowHeight ? '' : '. الجزء فوق الأبواب وفوق وتحت الشبابيك غير محسوب'}`, place);
      add('حوائط', isRoof ? `سور السطح (دروة) سمك ${thickness} م` : `حوائط سمك ${thickness} م`, 'م.ط', length, 'الحوائط', 'الطول على محور الحائط بعد خصم الفتحات. اضرب في الارتفاع للحصول على م²', place);
    }
    const above = (doorHeight ? doorWidth * Math.max(0, wallHeight - doorHeight) : 0) + (windowHeight ? windowWidth * Math.max(0, wallHeight - windowHeight) : 0);
    if (wallHeight && above && !isRoof) add('أعمال محسوبة', 'مباني فوق الأبواب وفوق وتحت الشبابيك', 'م²', above, 'محسوبة', `${doorHeight ? `أبواب ${show(doorWidth)} م × (${wallHeight} − ${doorHeight})` : ''}${doorHeight && windowHeight ? ' + ' : ''}${windowHeight ? `شبابيك ${show(windowWidth)} م × (${wallHeight} − ${windowHeight})` : ''}`, place);

    // The gap is as deep as the wall, so rooms end at the wall face and not inside the window.
    for (const { a, b, kind } of plan.openings) {
      const length = distance(a, b), half = Math.min(a.length, b.length ?? a.length) / 2, nx = (b.y - a.y) / length * half, ny = (a.x - b.x) / length * half;
      grid.fill([[{ x: a.x + nx, y: a.y + ny }, { x: b.x + nx, y: b.y + ny }, { x: b.x - nx, y: b.y - ny }, { x: a.x - nx, y: a.y - ny }]], kind === 'window' ? GLASS : DOOR);
    }
    for (const shape of plan.shapes) if (['column', 'window'].includes(shape.class)) shape.points.forEach((point, index) => { if (index || shape.closed) grid.line(shape.points.at(index - 1), point); });
    for (const [a, b] of [...outlines.rest, ...outlines.glass.flatMap(points => points.map((point, index) => [points.at(index - 1), point]))]) grid.line(a, b);
    for (const door of doors) if (door.place === place) for (const end of door.ends) if (door.hinge) grid.line(door.hinge, end, DOOR); else grid.line(...door.ends, DOOR);
    for (const line of doorLines) if (placeOf(line) === place) grid.line(...line.points, DOOR);
    const straight = plan.shapes.filter(shape => shape.kind !== 'arc' && shape.class !== 'door').flatMap(shape => shape.points.slice(1).map((point, index) => [shape.points[index], point]));
    const square = straight.filter(([a, b]) => Math.min(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) < 0.01).length > straight.length * 0.6;
    const here = item => away(plan.box, item) === 0;
    const { rooms, gross, facade } = floodRooms(grid, [...names.filter(item => !titles.includes(item) && here(item)), ...sizes.filter(here)]);
    const spaces = rooms.filter(room => room.labels.some(label => !label.area) ? room.area >= 0.5 : room.area >= 1 && 2 * room.area / room.perimeter > 0.4);
    const corners = plan.shapes.filter(shape => shape.class === 'wall').flatMap(shape => shape.points), xs = [...new Set(corners.map(point => point.x))], ys = [...new Set(corners.map(point => point.y))];
    const snap = (value, list) => { const near = nearest(list, item => Math.abs(item - value)); return near !== null && Math.abs(near - value) < grid.cell * 2 ? near : value; };
    let unnamed = 0;
    const listed = spaces.sort((a, b) => Math.round((b.box.top - a.box.top) / 2) || a.box.left - b.box.left).map(room => {
      const own = room.labels.filter(label => !label.area).sort((a, b) => b.y - a.y);
      const written = room.labels.filter(label => label.area);
      own.forEach(label => used.add(label)); written.forEach(label => used.add(label));
      const title = own.map((label, index) => { const above = own[index - 1]; return `${index ? above && Math.abs(above.x - label.x) < 0.3 && above.y - label.y < 0.6 ? ' ' : ' + ' : ''}${label.value}`; }).join('') || `فراغ بدون اسم ${++unnamed}`;
      // A plain rectangle is measured from wall face to wall face exactly.
      const across = snap(room.box.right, xs) - snap(room.box.left, xs), deep = snap(room.box.top, ys) - snap(room.box.bottom, ys);
      const size = Math.abs(room.area / (across * deep) - 1) < 0.02 ? `${show(across)} × ${show(deep)} م` : '';
      const area = size ? across * deep : room.area;
      const stated = written.reduce((sum, label) => sum + label.area, 0);
      // Written sizes may be clear, or taken from wall centre to wall centre.
      const largest = area + room.perimeter * plan.wall / 2 + plan.wall * plan.wall;
      const comparable = written.length === 1 && own.length === 1;
      return { title, area, size, perimeter: room.perimeter, written: written.map(label => label.value).join(' + '), stated, differs: comparable && (stated < area * 0.92 || stated > largest * 1.05) };
    });
    const floor = listed.reduce((sum, room) => sum + room.area, 0), around = listed.reduce((sum, room) => sum + room.perimeter, 0);
    if (listed.length) {
      add('أعمال محسوبة', isRoof ? 'مسطح السقف العلوي من الخارج' : 'مسطح الدور من الخارج شامل الحوائط', 'م²', gross, 'محسوبة', '', place);
      checks.push({ place, gross, item: items.at(-1) });
    }
    if (floor && !isRoof) {
      add('أعمال محسوبة', 'أرضيات (بلاط)', 'م²', floor, 'محسوبة', 'مجموع مساحات الغرف المقاسة من الداخل، دون هالك', place);
      add('أعمال محسوبة', 'أسقف (لياسة ودهان)', 'م²', floor, 'محسوبة', 'مجموع مساحات الغرف المقاسة من الداخل', place);
      if (square) add('أعمال محسوبة', 'وزرة', 'م.ط', around, 'محسوبة', 'محيط الغرف من الداخل دون الأبواب', place);
      if (wallHeight && square) {
        const more = doorHeight ? doorWidth * Math.max(0, wallHeight - doorHeight) * 2 : 0, less = windowHeight ? windowWidth * Math.min(windowHeight, wallHeight) : 0;
        add('أعمال محسوبة', 'حوائط داخلية (لياسة ودهان)', 'م²', around * wallHeight + more - less, 'محسوبة', `محيط الغرف ${show(around)} م × الارتفاع ${wallHeight} م${heightNote}. عرض الأبواب مخصوم${more ? ` وأضيف ما فوقها من الوجهين ${show(more)} م²` : ''}، والشبابيك ${less ? `مخصومة ${show(less)} م²` : 'غير مخصومة'}`, place);
        add('أعمال محسوبة', 'واجهات خارجية (لياسة ودهان)', 'م²', facade * wallHeight - less, 'محسوبة', `المحيط الخارجي ${show(facade)} م × الارتفاع ${wallHeight} م${heightNote}. الشبابيك ${less ? `مخصومة ${show(less)} م²` : 'غير مخصومة'}`, place);
      }
    }
    for (const [, group] of countBy(isRoof ? [] : listed, room => `${room.title}|${room.area.toFixed(1)}|${room.written}`)) {
      const room = group[0];
      const notes = [group.length > 1 ? `العدد ${group.length} × ${room.area.toFixed(2)} م²` : '', room.size ? `المقاس ${room.size}` : '', square ? `محيط الحوائط من الداخل دون الأبواب ${room.perimeter.toFixed(2)} م` : '', room.stated ? `${room.differs ? '⚠ ' : ''}المكتوب على الرسم ${room.written} = ${room.stated.toFixed(2)} م²${room.differs ? '، راجع حدود الغرفة' : ''}` : ''];
      add('غرف وفراغات', room.title, 'م²', Math.round(group.reduce((sum, item) => sum + item.area, 0) * 100) / 100, 'مقاسة من الحوائط', notes.filter(Boolean).join(' — '), place);
    }
    report(`المخطط ${place || 'الوحيد'}`, `${listed.length} فراغ، ${plan.ownDoors ? plan.openings.filter(gap => gap.kind !== 'window').length : doors.filter(door => door.place === place).length} باب وفتحة، ${plan.ownWindows ? [...plan.openings, ...plan.fronts].filter(gap => gap.kind === 'window').length : windows.filter(window => window.place === place).length} شباك، حوائط ${show(total)} م.ط`, listed.length > 0);
    plan.grid = null; // large, and not needed again
  }
  // An area table on the sheet is the best check of the measuring.
  for (const { place, gross, item } of checks) {
    const label = texts.filter(text => plain(text.value) === plain(place)).flatMap(text => texts.filter(area => AREA_TEXT.test(area.value) && Math.abs(area.y - text.y) < 0.6 && Math.abs(area.x - text.x) < 15).map(area => ({ area, far: Math.abs(area.x - text.x) })));
    const written = nearest(label, found => found.far)?.area;
    if (!written) continue;
    const stated = Number(written.value.match(AREA_TEXT)[1]), off = Math.abs(gross / stated - 1);
    item.n = `${off > 0.03 ? '⚠ ' : ''}المكتوب على الرسم ${stated} م²، الفرق ${(off * 100).toFixed(1)}%`;
    report(`مطابقة مساحة ${place}`, `المقاس ${show(gross)} م²، والمكتوب على الرسم ${stated} م² (الفرق ${(off * 100).toFixed(1)}%)`, off <= 0.03);
  }
  // Rooms whose walls are not closed still have the size written under the name.
  for (const size of sizes.filter(item => !used.has(item))) {
    const name = names.filter(item => !titles.includes(item) && Math.abs(item.x - size.x) < 1.5 && item.y > size.y && item.y - size.y < 1.5).sort((a, b) => a.y - b.y)[0];
    if (!name) continue;
    used.add(name); used.add(size);
    add('غرف وفراغات', name.value, 'م²', size.area, 'المقاس المكتوب', `المقاس المكتوب ${size.value}، لأن حدود الغرفة غير مغلقة في الرسم`, planOf(size)?.name ?? '');
  }

  // Everything else, layer by layer.
  const nameOf = point => survey.find(item => distance(item, point) < 0.01)?.name ?? `(${point.x.toFixed(2)}، ${point.y.toFixed(2)})`;
  const loose = {};
  // Logos, sheet frames and details stand far from the plans.
  const apart = (box, other) => Math.max(box.minX - other.maxX, other.minX - box.maxX, box.minY - other.maxY, other.minY - box.maxY);
  const isFar = box => plans.length > 0 && !plans.some(plan => apart(plan.box, box) < plan.box.size);
  // A few lines far away can be the plot boundary, so only busy layers are left out.
  for (const [layer, group] of countBy(shapes.filter(shape => shape.class === 'other' && isFar(bounds(shape.points))), shape => shape.layer)) if (group.length > 40) { loose[layer] = group.length; for (const shape of group) shape.class = 'section'; }
  const rest = [...ofClass('wall').filter(shape => shape.closed && !shape.solid && !thin(shape)), ...shapes.filter(shape => !['wall', 'door', 'window', 'furniture', 'section'].includes(shape.class))];
  for (const own of countBy(rest, shape => `${shape.layer}\n${shape.class}`).values()) {
    const { layer } = own[0];
    // Beside a plan, thousands of unnamed lines are elevations, sheets and details, not work items.
    if (plans.length && own[0].class === 'other' && own.length > 1000) { loose[layer] = (loose[layer] || 0) + own.length; continue; }
    const title = CLASS_NAMES[own[0].class];
    if (title) {
      const closed = own.filter(shape => shape.closed);
      for (const [key, group] of countBy(closed, shape => `${placeOf(shape)}|${shapeName(shape)}`)) { const [place, name] = key.split('|'); add(title, `${title}: ${name}`, 'عدد', group.length, layerRef(layer), `مساحة المقطع ${show(group[0].area)} م² — المجموع ${show(group.reduce((sum, shape) => sum + shape.area, 0))} م²`, place); }
      const open = own.filter(shape => !shape.closed);
      if (open.length) add(title, `${title}: مجموع أطوال ${open.length} خط`, 'م.ط', open.reduce((sum, shape) => sum + shape.length, 0), layerRef(layer));
      continue;
    }
    if (own[0].class === 'stair') {
      for (const [key, group] of countBy(own.filter(shape => shape.points.length === 2 && shape.length >= 0.5), shape => `${placeOf(shape)}|${show(shape.length)}`)) { const [place, length] = key.split('|'); if (group.length >= 3) add('سلالم', `خطوط درج بطول ${length} م`, 'عدد', group.length, layerRef(layer), `مجموع الأطوال ${show(length * group.length)} م.ط`, place); }
      continue;
    }
    const hatches = own.filter(shape => shape.kind === 'hatch');
    if (hatches.length) add('مساحات', `مساحة التهشير (${hatches.length})`, 'م²', hatches.reduce((sum, shape) => sum + shape.area, 0), layerRef(layer));
    const loops = lineLoops(own.filter(shape => shape.kind === 'line')).map(points => ({ kind: 'loop', layer, points, closed: true, ...pathSize(points, true) }));
    const closed = [...loops, ...own.filter(shape => shape.closed && shape.kind !== 'hatch')].sort((a, b) => b.area - a.area);
    for (const [name, group] of countBy(closed, shape => shapeName(shape))) {
      const shape = group[0];
      const label = group.length === 1 && shape.kind !== 'circle' && !plans.length ? names.find(item => !used.has(item) && inside(item, shape.points)) : null;
      if (label) used.add(label);
      const corners = shape.kind === 'circle' || shape.points.length > 12 ? '' : `الأركان: ${shape.points.map(nameOf).join(' ← ')}`;
      if (group.length === 1 && closed.indexOf(shape) < LISTED_PER_LAYER) {
        const title = label?.value.slice(0, 80) ?? (shape.points.length > 12 || shape.kind === 'circle' ? name : 'شكل مغلق');
        add('مساحات', `مساحة ${title}`, 'م²', shape.area, layerRef(layer), [corners, unitNote].filter(Boolean).join(' — '));
        add('محيطات', `محيط ${title}`, 'م.ط', shape.length, layerRef(layer), shape.kind === 'loop' ? 'أضلاعه مذكورة أيضًا في بنود الأطوال، فلا تجمعهما معًا' : '');
      } else add('أشكال أخرى', name, 'عدد', group.length, layerRef(layer), `مجموع المساحات ${show(group.reduce((sum, item) => sum + item.area, 0))} م² — مجموع المحيطات ${show(group.reduce((sum, item) => sum + item.length, 0))} م.ط`);
    }
    const open = own.filter(shape => !shape.closed && shape.length > 0);
    if (open.length > LISTED_PER_LAYER) add('أطوال', `مجموع أطوال ${open.length} خط`, 'م.ط', open.reduce((sum, shape) => sum + shape.length, 0), layerRef(layer), unitNote);
    else for (const shape of open) add('أطوال', `${shape.kind === 'arc' ? 'قوس' : 'خط'} من ${nameOf(shape.points[0])} إلى ${nameOf(shape.points.at(-1))}`, 'م.ط', shape.length, layerRef(layer));
  }
  const blocks = new Map();
  for (const point of inserts) {
    if (point.isPoint || point.isDoor || isFar(bounds([point]))) continue;
    if (point.block && FIXTURE.test(point.block)) {
      const plan = planOf(point), place = plan && within(plan, point) ? plan.name : '', key = `${point.block}|${place}`;
      blocks.set(key, { name: point.block, place, count: (blocks.get(key)?.count || 0) + (point.count || 1), class: 'fixture' });
    } else if (point.block && !(/^\*/.test(point.block))) blocks.set(point.block, { name: point.block, count: (blocks.get(point.block)?.count || 0) + (point.count || 1), class: classOf(point.block) ?? kindOf(point.layer) });
  }
  for (const { name, place = '', count, class: kind } of blocks.values()) if (kind !== 'furniture') add(kind === 'fixture' ? 'أدوات صحية' : 'عناصر متكررة', kind === 'fixture' ? name : `بلوك ${name}`, 'عدد', count, 'البلوكات', '', place);

  if (survey.some(point => point.z)) {
    const low = survey.reduce((a, b) => b.z < a.z ? b : a), high = survey.reduce((a, b) => b.z > a.z ? b : a);
    add('مناسيب', 'فرق المنسوب بين أعلى وأدنى نقطة', 'م', high.z - low.z, 'النقاط', `الأعلى ${high.name}: ${high.z.toFixed(3)} — الأدنى ${low.name}: ${low.z.toFixed(3)}. لحساب الحفر والردم يلزم منسوب التصميم`);
  }
  for (const point of survey) add('نقاط الرفع المساحي', `نقطة ${point.name}`, 'نقطة', 1, layerRef(point.layer), `المنسوب: ${point.z.toFixed(3)} م`, `س ${point.x.toFixed(3)}، ص ${point.y.toFixed(3)}`);

  const order = ['أعمال محسوبة', 'غرف وفراغات', 'حوائط', 'أبواب', 'شبابيك', 'أدوات صحية', ...Object.values(CLASS_NAMES), 'سلالم', 'مساحات', 'محيطات', 'أطوال'];
  const rank = item => { const at = order.indexOf(item.c); return at < 0 ? order.length : at; };
  const floor = item => Math.max(0, floors.indexOf(item.l));
  items.sort((a, b) => rank(a) - rank(b) || floor(a) - floor(b));

  const left = [...countBy(shapes.filter(shape => shape.class === 'furniture'), shape => shape.layer)].map(([layer, group]) => `${layer}: ${group.length}`);
  for (const { name, count, class: kind } of blocks.values()) if (kind === 'furniture') left.push(`بلوك ${name}: ${count}`);
  if (Object.keys(loose).length) report('خطوط لم تُحسب', `خطوط خارج المخططات (واجهات ولوحات وتفاصيل): ${Object.entries(loose).map(([layer, count]) => `طبقة ${layer}: ${count}`).join('، ')}`);
  if (Object.keys(skipped).length) report('عناصر لم تُقس', Object.entries(skipped).map(([type, count]) => `${type}: ${count}`).join('، '), false);
  if (left.length) add('غير محسوب', 'أثاث وزراعة ونصوص (ليست من بنود الحصر)', '', 0, 'متعددة', left.join('، '));
  if (Object.keys(skipped).length) add('غير محسوب', '⚠ عناصر في الرسم لم يتم قياسها', 'عدد', Object.values(skipped).reduce((sum, count) => sum + count, 0), 'متعددة', Object.entries(skipped).map(([type, count]) => `${type}: ${count}`).join('، '));

  const structure = ofClass('wall');
  return {
    items, analysis,
    texts: [...new Set(texts.filter(item => !used.has(item) && !titles.includes(item)).map(item => item.value))],
    dimensions: dimensions.map(({ text, value, layer }) => ({ text, metres: round(value), layer })),
    // Layers to ask the AI about when the names alone do not show where the walls are.
    unknownLayers: structure.length >= 10 || structure.some(shape => shape.solid) || shapes.length < 60 ? [] : [...countBy(shapes, shape => shape.layer)].map(([layer, group]) => ({ layer, shapes: group.length })),
  };
}
