// Lossless PNG recompressor: decode stored RGBA, choose a PNG filter per row by
// minimum sum of absolute signed filtered bytes, then deflate at level 9.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

type Chunk = { type: string; data: Buffer };

function chunks(png: Buffer): Chunk[] {
  if (png.readUInt32BE(0) !== 0x89504e47) throw new Error('not PNG');
  const out: Chunk[] = [];
  let p = 8;
  while (p < png.length) {
    const len = png.readUInt32BE(p);
    const type = png.toString('latin1', p + 4, p + 8);
    out.push({ type, data: png.subarray(p + 8, p + 8 + len) });
    p += 12 + len;
    if (type === 'IEND') break;
  }
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// Undo the PNG filter on one row in place. bpp = bytes per pixel.
function unfilter(row: Buffer, prev: Buffer, filter: number, bpp: number): void {
  for (let i = 0; i < row.length; i++) {
    const x = row[i];
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev[i];
    const c = i >= bpp ? prev[i - bpp] : 0;
    let v: number;
    switch (filter) {
      case 0: v = x; break;
      case 1: v = x + a; break;
      case 2: v = x + b; break;
      case 3: v = x + ((a + b) >> 1); break;
      case 4: v = x + paeth(a, b, c); break;
      default: throw new Error('bad filter');
    }
    row[i] = v & 255;
  }
}

function decodeRGBA(png: Buffer): { w: number; h: number; raw: Buffer } {
  const cs = chunks(png);
  const ihdr = cs.find(c => c.type === 'IHDR')!.data;
  const w = ihdr.readUInt32BE(0), h = ihdr.readUInt32BE(4);
  const depth = ihdr[8], color = ihdr[9];
  if (depth !== 8 || color !== 6 || ihdr[12] !== 0) throw new Error('unsupported input PNG');
  const idat = Buffer.concat(cs.filter(c => c.type === 'IDAT').map(c => c.data));
  const inflated = inflateSync(idat);
  const stride = w * 4;
  const raw = Buffer.alloc(stride * h);
  let p = 0;
  const prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const f = inflated[p++];
    inflated.copy(raw, y * stride, p, p + stride);
    p += stride;
    const row = raw.subarray(y * stride, (y + 1) * stride);
    unfilter(row, y ? raw.subarray((y - 1) * stride, y * stride) : prev, f, 4);
  }
  return { w, h, raw };
}

// Signed byte for cost: values >=128 wrap to negative, as zlib sees them.
const signed = new Int8Array(256);
for (let i = 0; i < 256; i++) signed[i] = i < 128 ? i : i - 256;

function filterRow(row: Buffer, prev: Buffer, type: number, out: Buffer): number {
  let cost = 0;
  for (let i = 0; i < row.length; i++) {
    const a = i >= 4 ? row[i - 4] : 0;
    const b = prev[i];
    const c = i >= 4 ? prev[i - 4] : 0;
    let pred = 0;
    if (type === 1) pred = a;
    else if (type === 2) pred = b;
    else if (type === 3) pred = (a + b) >> 1;
    else if (type === 4) pred = paeth(a, b, c);
    const v = (row[i] - pred) & 255;
    out[i] = v;
    cost += Math.abs(signed[v]);
  }
  return cost;
}

function encodeRGBA(w: number, h: number, raw: Buffer): Buffer {
  const stride = w * 4;
  const filtered = Buffer.alloc((stride + 1) * h);
  const trial = Buffer.alloc(stride);
  const zero = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const row = raw.subarray(y * stride, (y + 1) * stride);
    const prev = y ? raw.subarray((y - 1) * stride, y * stride) : zero;
    const base = y * (stride + 1);
    let best = 0, bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      const cost = filterRow(row, prev, t, trial);
      if (cost < bestCost) { bestCost = cost; best = t; trial.copy(filtered, base + 1); }
    }
    filtered[base] = best;
  }
  return assemble(w, h, 6, Buffer.alloc(0), deflateSync(filtered, { level: 9 }));
}

const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const tag = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])));
  return Buffer.concat([len, tag, data, crc]);
}

function assemble(w: number, h: number, colorType: number, extra: Buffer, idat: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = colorType;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    extra,
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { w, h, raw } = decodeRGBA(readFileSync(join(I, id, 'image.png')));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeRGBA(w, h, raw));
}
