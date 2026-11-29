// Lossless PNG recompressor for Node 22, no dependencies beyond node:zlib.
// Reads every screenshot under /input/<id>/image.png, writes an identical RGBA
// image to /output/<id>/image.png as the smallest PNG of several candidates.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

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
  if (depthOf(ihdr) !== 8 || ihdr[9] !== 6 || ihdr[12] !== 0) throw new Error('unsupported input PNG');
  const idat = Buffer.concat(cs.filter(c => c.type === 'IDAT').map(c => c.data));
  const inflated = inflateSync(idat);
  const stride = w * 4;
  const raw = Buffer.alloc(stride * h);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const f = inflated[p++];
    inflated.copy(raw, y * stride, p, p + stride);
    p += stride;
    const prev = y ? raw.subarray((y - 1) * stride, y * stride) : Buffer.alloc(stride);
    unfilter(raw.subarray(y * stride, (y + 1) * stride), prev, f, 4);
  }
  return { w, h, raw };
}
const depthOf = (ihdr: Buffer) => ihdr[8];

const signed = new Int8Array(256);
for (let i = 0; i < 256; i++) signed[i] = i < 128 ? i : i - 256;

function paethPredict(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// Filter one row into `out` and return the sum of absolute signed bytes (PNG's min-sum heuristic).
function filterRow(row: Buffer, prev: Buffer, type: number, out: Buffer, bpp: number): number {
  let cost = 0;
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev[i];
    const c = i >= bpp ? prev[i - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = a;
    else if (type === 2) pred = b;
    else if (type === 3) pred = (a + b) >> 1;
    else if (type === 4) pred = paethPredict(a, b, c);
    const v = (row[i] - pred) & 255;
    out[i] = v;
    cost += Math.abs(signed[v]);
  }
  return cost;
}

// mode 0..4 = fixed filter; 5 = per-row min-sum; 6 = per-row fewest distinct byte pairs.
function filtered(samples: Buffer, w: number, h: number, bpp: number, mode: number): Buffer {
  const stride = w * bpp;
  const out = Buffer.alloc((stride + 1) * h);
  const trial = Buffer.alloc(stride);
  const zero = Buffer.alloc(stride);
  const seen = new Int32Array(65536);
  let stamp = 0;
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y ? samples.subarray((y - 1) * stride, y * stride) : zero;
    const base = y * (stride + 1);
    if (mode <= 4) {
      out[base] = mode;
      filterRow(cur, prev, mode, out.subarray(base + 1, base + 1 + stride), bpp);
      continue;
    }
    let best = 0, bestCost = Infinity;
    const before = out.subarray(Math.max(0, base - 32768), base);
    for (let t = 0; t < 5; t++) {
      const cost = filterRow(cur, prev, t, trial, bpp);
      let score = cost;
      if (mode === 7) {
        score = deflateSync(trial, before.length ? { level: 4, memLevel: 9, dictionary: before } : { level: 4, memLevel: 9 }).length;
      } else if (mode === 6) {
        score = 0;
        for (let i = 1; i < stride; i++) {
          const pair = (trial[i - 1] << 8) | trial[i];
          if (seen[pair] !== stamp) { seen[pair] = stamp; score++; }
        }
        stamp++;
      }
      if (score < bestCost) {
        bestCost = score;
        best = t;
        trial.copy(out, base + 1);
      }
    }
    out[base] = best;
  }
  return out;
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
function assemble(w: number, h: number, colorType: number, plte: Buffer, trns: Buffer, idat: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    plte.length ? chunk('PLTE', plte) : Buffer.alloc(0),
    trns.length ? chunk('tRNS', trns) : Buffer.alloc(0),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// What the pixels allow, computed once per image.
function analyse(raw: Buffer) {
  const n = raw.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map<number, number>();
  let many = false;
  let greyKey = -1, rgbKey = -1, keyValid = true;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    const r = raw[d], g = raw[d + 1], b = raw[d + 2], a = raw[d + 3];
    if (a !== 255) {
      opaque = false;
      if (a !== 0) keyValid = false;
      const key = grey ? r : (r << 16) | (g << 8) | b;
      if (greyKey === -1) { greyKey = key; rgbKey = key; }
      else if (greyKey !== key || rgbKey !== key) keyValid = false;
    }
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const word = (r << 24) | (g << 16) | (b << 8) | a;
      const c = counts.get(word);
      if (c === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, 1);
      } else counts.set(word, c + 1);
    }
  }
  // A tRNS key must not collide with any opaque pixel's colour.
  for (let d = 0; d < raw.length; d += 4) {
    if (raw[d + 3] !== 255) continue;
    const key = grey ? raw[d] : (raw[d] << 16) | (raw[d + 1] << 8) | raw[d + 2];
    if (key === greyKey) keyValid = false;
  }
  return { opaque, grey, colours: many ? null : [...counts], key: keyValid && greyKey !== -1 ? greyKey : -1 };
}

function samplesOf(raw: Buffer, ct: number): Buffer {
  const n = raw.length >>> 2;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : ct === 2 ? 3 : 4;
  const out = Buffer.alloc(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0 || ct === 4) out[s] = raw[d];
    else { out[s] = raw[d]; out[s + 1] = raw[d + 1]; out[s + 2] = raw[d + 2]; }
    if (ct === 4 || ct === 6) out[s + ch - 1] = raw[d + 3];
  }
  return out;
}

function paletteOf(raw: Buffer, entries: [number, number][], order: 'count' | 'luminance') {
  const words = entries.map(([word]) => word);
  const lum = (w: number) => 299 * ((w >>> 24) & 255) + 587 * ((w >>> 16) & 255) + 114 * ((w >>> 8) & 255);
  words.sort((x, y) => {
    const ax = x & 255, ay = y & 255;
    if ((ax === 255) !== (ay === 255)) return ax === 255 ? 1 : -1;
    if (ax !== 255 && ax !== ay) return ax - ay;
    if (order === 'luminance') return lum(x) - lum(y) || x - y;
    return (entries.find(e => e[0] === y)![1] - entries.find(e => e[0] === x)![1]) || x - y;
  });
  const index = new Map<number, number>(words.map((w, i) => [w, i]));
  const plte = Buffer.alloc(words.length * 3);
  let trnsLen = 0;
  words.forEach((w, i) => {
    plte[i * 3] = (w >>> 24) & 255;
    plte[i * 3 + 1] = (w >>> 16) & 255;
    plte[i * 3 + 2] = (w >>> 8) & 255;
    if ((w & 255) !== 255) trnsLen = i + 1;
  });
  const trns = Buffer.alloc(trnsLen);
  for (let i = 0; i < trnsLen; i++) trns[i] = words[i] & 255;
  const n = raw.length >>> 2;
  const idx = Buffer.alloc(n);
  for (let i = 0; i < n; i++) idx[i] = index.get(((raw[i * 4] << 24) | (raw[i * 4 + 1] << 16) | (raw[i * 4 + 2] << 8) | raw[i * 4 + 3]))!;
  return { plte, trns, idx };
}

function encode(w: number, h: number, raw: Buffer): Buffer {
  const a = analyse(raw);
  const candidates: { buf: Buffer; data: Buffer; ct: number; plte: Buffer; trns: Buffer }[] = [];
  const add = (ct: number, plte: Buffer, trns: Buffer, samples: Buffer, modes: number[]) => {
    for (const mode of modes) {
      const data = filtered(samples, w, h, ct === 3 ? 1 : ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[ct], mode);
      const z = deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
      candidates.push({ buf: assemble(w, h, ct, plte, trns, z), data, ct, plte, trns });
    }
  };
  const NONE = Buffer.alloc(0);
  // Fixed None/Paeth, per-row min-sum and per-row fewest-distinct-pairs: on this
  // task these always win, and keeping the set small bounds the 60 s wall.
  const all = [0, 4, 5, 6];
  if (a.colours) {
    for (const order of ['count', 'luminance'] as const) {
      const p = paletteOf(raw, a.colours, order);
      add(3, p.plte, p.trns, p.idx, order === 'count' ? [0] : [0, 5, 6]);
    }
  }
  if (a.grey) {
    if (a.opaque) add(0, NONE, NONE, samplesOf(raw, 0), all);
    if (a.key !== -1) {
      const t = Buffer.alloc(2);
      t.writeUInt16BE(a.key);
      add(0, NONE, t, samplesOf(raw, 0), all);
    }
    add(4, NONE, NONE, samplesOf(raw, 4), all);
  } else {
    if (a.opaque) add(2, NONE, NONE, samplesOf(raw, 2), all);
    if (a.key !== -1) {
      const t = Buffer.alloc(6);
      t[1] = (a.key >>> 16) & 255; t[3] = (a.key >>> 8) & 255; t[5] = a.key & 255;
      add(2, NONE, t, samplesOf(raw, 2), all);
    }
    add(6, NONE, NONE, samplesOf(raw, 6), all);
  }
  if (a.colours) {
    for (const order of ['count', 'luminance'] as const) {
      const p = paletteOf(raw, a.colours, order);
      add(3, p.plte, p.trns, p.idx, [7]);
    }
  }
  if (a.grey) {
    if (a.opaque) add(0, NONE, NONE, samplesOf(raw, 0), [7]);
    add(4, NONE, NONE, samplesOf(raw, 4), [7]);
  } else {
    if (a.opaque) add(2, NONE, NONE, samplesOf(raw, 2), [7]);
    add(6, NONE, NONE, samplesOf(raw, 6), [7]);
  }
  let best = candidates[0];
  for (const c of candidates) if (c.buf.length < best.buf.length) best = c;
  // One extra pass over the winner only: on flat screenshot runs another
  // deflate strategy sometimes beats the default by a few hundred bytes.
  for (const strategy of [constants.Z_FILTERED, constants.Z_RLE, constants.Z_HUFFMAN_ONLY]) {
    const z = deflateSync(best.data, { level: 9, memLevel: 9, strategy });
    const buf = assemble(w, h, best.ct, best.plte, best.trns, z);
    if (buf.length < best.buf.length) best = { ...best, buf };
  }
  return best.buf;
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { w, h, raw } = decodeRGBA(readFileSync(join(I, id, 'image.png')));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encode(w, h, raw));
}
