// png-squeeze-01-run-20261127: lossless PNG re-encoder for make.fun's "Squeeze screenshots
// into the smallest PNG" bounty. Written from scratch for this entry (algorithms follow the
// public PNG spec and the kit's own MIT screen in program/generator/subject/scale.mjs).
//
// Strategy per screenshot (1280x720 RGBA8):
//  1. Decode the stored input PNG.
//  2. Screen every lossless form: palette (<=256 colours, count and luminance order),
//     grey / grey+alpha, RGB / RGBA, and a tRNS-key form when the image has one fully
//     transparent value and is otherwise opaque.
//  3. For each form, screen every filter choice (fixed 0-4, minimum-sum, fewest-pairs,
//     brute force per row weighed by a real zlib run) and keep the smallest by zlib level 6.
//  4. Re-weigh each form's winner with zlib level 9 (default / filtered / huffman-only
//     strategies) and write the smallest as the PNG.
// Deterministic: no clock, no randomness, no environment reads; ties keep the first form.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';
import { deflateZlib } from './deflate.ts';

// ---------- CRC32 ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------- PNG decode (input is a stored RGBA8 PNG; unfilter implemented generally) ----------
function u32be(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function decodePng(buf: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const parts: Uint8Array[] = [];
  let total = 0;
  while (pos + 8 <= buf.length) {
    const len = u32be(buf, pos);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = u32be(data, 0);
      height = u32be(data, 4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      parts.push(data);
      total += len;
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported input PNG');
  const idat = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    idat.set(p, off);
    off += p.length;
  }
  const raw = inflateSync(idat);
  const ch = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
  if (ch === 0) throw new Error('unsupported input colour type ' + colorType);
  const stride = width * ch;
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = rgba.subarray(y * width * 4, (y + 1) * width * 4);
    for (let x = 0; x < stride; x++) {
      const a = row[x];
      const b = prev[x];
      const c = x >= ch ? prev[x - ch] : 0;
      let v: number;
      if (f === 0) v = a;
      else if (f === 1) v = a + c;
      else if (f === 2) v = a + b;
      else if (f === 3) v = a + ((b + c) >> 1);
      else {
        const p = b + c - (x >= ch ? prev[x - ch] : 0);
        const pa = Math.abs(p - b);
        const pb = Math.abs(p - c);
        const pc = Math.abs(p - (x >= ch ? prev[x - ch] : 0));
        const pr = pa <= pb && pa <= pc ? c : pb <= pc ? b : x >= ch ? prev[x - ch] : 0;
        v = a + pr;
      }
      prev[x] = v & 0xff;
      // expand to RGBA
      const px = (x / ch) | 0;
      const comp = x % ch;
      if (ch === 4) out[x] = prev[x];
      else if (ch === 3) {
        out[px * 4 + comp] = prev[x];
        if (comp === 2) out[px * 4 + 3] = 255;
      } else if (ch === 2) {
        out[px * 4] = prev[x];
        if (comp === 1) {
          out[px * 4 + 1] = out[px * 4];
          out[px * 4 + 2] = out[px * 4];
          out[px * 4 + 3] = prev[x];
        }
      } else {
        out[px * 4] = prev[x];
        out[px * 4 + 1] = prev[x];
        out[px * 4 + 2] = prev[x];
        out[px * 4 + 3] = 255;
      }
    }
  }
  return { width, height, rgba };
}

// ---------- PNG filters ----------
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
    return;
  }
  if (type === 2) {
    if (prev === null) {
      out.set(cur);
      return;
    }
    for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((a + b) >> 1);
    }
    return;
  }
  // Paeth
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = i >= bpp && prev !== null ? prev[i - bpp] : 0;
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    out[i] = cur[i] - pr;
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ---------- Image analysis ----------
interface Colour {
  rgba: [number, number, number, number];
  word: number;
  count: number;
}

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]] as [number, number, number, number], word: c, count: counts.get(c) ?? 0 };
  });
  return { opaque, grey, colours };
}

function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance'): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
  const lum = (c: Colour): number => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) as number;
  return { plte, trns, indices };
}

// ---------- Filtered data ----------
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
type Choice = number | 'minsum' | 'pairs' | 'brute';

function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: Choice, raw?: Uint8Array): Uint8Array {
  const stride = width * bpp;
  const out = raw ?? new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      out[at] = choice;
      filterRow(choice, cur, prev, bpp, out.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = out.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    out.set(trial[type], at);
  }
  return out;
}

// ---------- Forms ----------
interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: Choice[];
}

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0] as Choice[]],
      ['luminance', [0, 'minsum', 'pairs', 'brute'] as Choice[]],
    ] as const) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        filters,
      });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

const chunkBytes = (form: Form): number =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------- PNG writer ----------
function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const b = new Uint8Array(13);
  b[0] = (width >>> 24) & 0xff;
  b[1] = (width >>> 16) & 0xff;
  b[2] = (width >>> 8) & 0xff;
  b[3] = width & 0xff;
  b[4] = (height >>> 24) & 0xff;
  b[5] = (height >>> 16) & 0xff;
  b[6] = (height >>> 8) & 0xff;
  b[7] = height & 0xff;
  b[8] = 8;
  b[9] = colourType;
  b[10] = 0;
  b[11] = 0;
  b[12] = 0;
  return b;
}

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let total = 8;
  for (const [, data] of chunks) total += 12 + data.length;
  const out = new Uint8Array(total);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let pos = 8;
  for (const [type, data] of chunks) {
    out[pos] = (data.length >>> 24) & 0xff;
    out[pos + 1] = (data.length >>> 16) & 0xff;
    out[pos + 2] = (data.length >>> 8) & 0xff;
    out[pos + 3] = data.length & 0xff;
    out[pos + 4] = type.charCodeAt(0);
    out[pos + 5] = type.charCodeAt(1);
    out[pos + 6] = type.charCodeAt(2);
    out[pos + 7] = type.charCodeAt(3);
    out.set(data, pos + 8);
    const crc = crc32(out.subarray(pos + 4, pos + 8 + data.length));
    out[pos + 8 + data.length] = (crc >>> 24) & 0xff;
    out[pos + 9 + data.length] = (crc >>> 16) & 0xff;
    out[pos + 10 + data.length] = (crc >>> 8) & 0xff;
    out[pos + 11 + data.length] = crc & 0xff;
    pos += 12 + data.length;
  }
  return out;
}

// ---------- Compress one image ----------
const SCREEN = { level: 6, memLevel: 8 };
const FINAL_VARIANTS = [
  { level: 9, memLevel: 9 },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 9, strategy: constants.Z_HUFFMAN_ONLY },
];

function compressImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  // Screen every form x filter choice at zlib level 6; keep each form's best filtered data.
  const formBest: { form: Form; data: Uint8Array; screenBytes: number }[] = [];
  let spare: Uint8Array | null = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    let bestData: Uint8Array | null = null;
    let bestBytes = Infinity;
    for (const choice of form.filters) {
      const buf = spare !== null && spare.length === size ? spare : new Uint8Array(size);
      spare = null;
      const data = filtered(form.samples, width, height, form.bpp, choice, buf);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunkBytes(form);
      if (bytes < bestBytes) {
        if (bestData !== null) spare = bestData;
        bestData = data;
        bestBytes = bytes;
      } else {
        spare = data;
      }
    }
    formBest.push({ form, data: bestData as Uint8Array, screenBytes: bestBytes });
  }
  // Final: re-weigh each form's winner with zlib level 9 (several strategies), and
  // run the optimal-parsing deflate on the best form only (it dominates the runtime).
  // Keep the smallest overall.
  let bestPng: Uint8Array | null = null;
  let bestTotal = Infinity;
  const consider = (form: Form, zlib: Uint8Array): void => {
    const total = zlib.length + chunkBytes(form) + 25 + 12; // IHDR + IEND chunks
    if (total < bestTotal) {
      bestTotal = total;
      const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
      if (form.plte !== null) chunks.push(['PLTE', form.plte]);
      if (form.trns !== null) chunks.push(['tRNS', form.trns]);
      chunks.push(['IDAT', new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length)]);
      chunks.push(['IEND', new Uint8Array(0)]);
      bestPng = pngOf(chunks);
    }
  };
  // Best form by the level-6 screen (first on a tie).
  let bestForm = formBest[0];
  for (const fb of formBest) {
    if (fb.screenBytes < bestForm.screenBytes) bestForm = fb;
  }
  consider(bestForm.form, deflateZlib(bestForm.data));
  for (const { form, data } of formBest) {
    for (const variant of FINAL_VARIANTS) consider(form, deflateSync(data, variant));
  }
  return bestPng as Uint8Array;
}

// ---------- Main ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), compressImage(image.rgba, image.width, image.height));
}
