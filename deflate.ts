// A small optimal-parsing DEFLATE compressor (zopfli-style) in pure TypeScript, written for
// this entry. No dependencies, deterministic (fixed work budgets, no clock, no randomness).
//
// Pipeline per input block (200,000 bytes):
//   1. hash-chain longest-match finder (window 32 KiB, adaptive chain depth);
//   2. optimal parsing by dynamic programming over literal/match costs, first with the
//      fixed Huffman costs, then once more with the real dynamic Huffman costs;
//   3. length-limited Huffman codes (max 15 bits, zlib-style overflow fix);
//   4. emit the block as dynamic Huffman, or fixed Huffman when that is smaller.
// The stream is wrapped as zlib (header 0x78 0xDA, Adler-32 trailer).

// ---------- DEFLATE tables ----------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// length symbol (257..285) and extra bits for a match length
// NOTE: Uint16Array — symbols exceed 255, a Uint8Array would silently truncate them.
const LEN_SYM = new Uint16Array(259);
const LEN_SYM_EXTRA = new Uint8Array(259);
for (let s = 0; s < 29; s++) {
  const base = LEN_BASE[s];
  const next = s === 28 ? 259 : LEN_BASE[s + 1];
  for (let l = base; l < next; l++) {
    LEN_SYM[l] = 257 + s;
    LEN_SYM_EXTRA[l] = LEN_EXTRA[s];
  }
}
// distance symbol (0..29) and extra bits for a distance
const DIST_SYM = new Uint8Array(32769);
const DIST_SYM_EXTRA = new Uint8Array(32769);
for (let s = 0; s < 30; s++) {
  const base = DIST_BASE[s];
  const next = s === 29 ? 32769 : DIST_BASE[s + 1];
  for (let d = base; d < next; d++) {
    DIST_SYM[d] = s;
    DIST_SYM_EXTRA[d] = DIST_EXTRA[s];
  }
}

// fixed Huffman costs (bits)
const FIXED_LIT_COST = new Uint8Array(288);
const FIXED_DIST_COST = new Uint8Array(30);
for (let i = 0; i < 288; i++) FIXED_LIT_COST[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
for (let i = 0; i < 30; i++) FIXED_DIST_COST[i] = 5;

// ---------- bit writer ----------
class BitWriter {
  buf: Uint8Array;
  pos = 0; // bytes written
  bitbuf = 0;
  bitcnt = 0;
  constructor(capacity: number) {
    this.buf = new Uint8Array(capacity);
  }
  private grow(): void {
    const nb = new Uint8Array(this.buf.length * 2);
    nb.set(this.buf);
    this.buf = nb;
  }
  bits(value: number, len: number): void {
    // value's low `len` bits, emitted LSB-first
    this.bitbuf |= value << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  align(): void {
    if (this.bitcnt > 0) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf = 0;
      this.bitcnt = 0;
    }
  }
  bytes(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

// ---------- Huffman code lengths (length-limited, zlib-style overflow fix) ----------
// freqs: symbol frequencies. Returns a length per symbol, 0 for unused, 1..maxBits else.
function huffmanLengths(freqs: Uint32Array, maxBits: number): Uint8Array {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  let symbols = 0;
  for (let i = 0; i < n; i++) if (freqs[i] > 0) symbols++;
  if (symbols === 0) return lengths;
  if (symbols === 1) {
    for (let i = 0; i < n; i++) if (freqs[i] > 0) lengths[i] = 1;
    return lengths;
  }
  // Binary heap of tree nodes, by frequency. Leaves are symbols; internal nodes are
  // [left, right] pairs. nodeFreq holds each node's total frequency.
  const hf: number[] = [];
  const hn: number[] = [];
  const left: number[] = [];
  const right: number[] = [];
  const isLeaf: boolean[] = [];
  const leafSym: number[] = [];
  const nodeFreq: number[] = [];
  const push = (freq: number, node: number): void => {
    hf.push(freq);
    hn.push(node);
    let i = hf.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (hf[p] <= hf[i]) break;
      const tf = hf[p]; hf[p] = hf[i]; hf[i] = tf;
      const tn = hn[p]; hn[p] = hn[i]; hn[i] = tn;
      i = p;
    }
  };
  const pop = (): number => {
    const top = hn[0];
    const lf = hf.pop() as number;
    const ln = hn.pop() as number;
    if (hf.length > 0) {
      hf[0] = lf;
      hn[0] = ln;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < hf.length && hf[l] < hf[m]) m = l;
        if (r < hf.length && hf[r] < hf[m]) m = r;
        if (m === i) break;
        const tf = hf[m]; hf[m] = hf[i]; hf[i] = tf;
        const tn = hn[m]; hn[m] = hn[i]; hn[i] = tn;
        i = m;
      }
    }
    return top;
  };
  for (let i = 0; i < n; i++) {
    if (freqs[i] > 0) {
      const node = left.length;
      left.push(-1);
      right.push(-1);
      isLeaf.push(true);
      leafSym.push(i);
      nodeFreq.push(freqs[i]);
      push(freqs[i], node);
    }
  }
  while (hn.length > 1) {
    const a = pop();
    const b = pop();
    const node = left.length;
    left.push(a);
    right.push(b);
    isLeaf.push(false);
    leafSym.push(-1);
    nodeFreq.push(nodeFreq[a] + nodeFreq[b]);
    push(nodeFreq[node], node);
  }
  const root = hn[0];
  // Depths by traversal; clamp to maxBits and count the overflow (zlib's gen_bitlen).
  const blCount = new Int32Array(maxBits + 1);
  let overflow = 0;
  const stack: [number, number][] = [[root, 0]];
  while (stack.length > 0) {
    const [node, d] = stack.pop() as [number, number];
    if (isLeaf[node]) {
      const len = d === 0 ? 1 : d;
      if (len > maxBits) {
        lengths[leafSym[node]] = maxBits;
        overflow++;
      } else {
        lengths[leafSym[node]] = len;
      }
      blCount[lengths[leafSym[node]]]++;
    } else {
      stack.push([left[node], d + 1]);
      stack.push([right[node], d + 1]);
    }
  }
  if (overflow > 0) {
    // Move one leaf down from the longest level below maxBits, twice per overflow pair.
    let ov = overflow;
    while (ov > 0) {
      let m = maxBits - 1;
      while (m >= 1 && blCount[m] === 0) m--;
      blCount[m]--;
      blCount[m + 1] += 2;
      blCount[maxBits]--;
      ov -= 2;
    }
    // Reassign lengths by frequency order (most frequent gets shortest).
    const order: number[] = [];
    for (let i = 0; i < n; i++) if (freqs[i] > 0) order.push(i);
    order.sort((a, b) => freqs[b] - freqs[a] || a - b);
    let idx = 0;
    for (let b = 1; b <= maxBits; b++) {
      for (let k = 0; k < blCount[b]; k++) lengths[order[idx++]] = b;
    }
  }
  return lengths;
}

// Canonical codes from lengths: codes are bit-reversed for LSB-first emission.
function canonicalCodes(lengths: Uint8Array): { codes: Uint16Array; lengths: Uint8Array } {
  const n = lengths.length;
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len !== 0) codes[i] = reverseBits(nextCode[len]++, len);
  }
  return { codes, lengths };
}

// ---------- match finder ----------
const WSIZE = 32768;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

class Matcher {
  head = new Int32Array(HASH_SIZE).fill(-1);
  prev = new Int32Array(WSIZE).fill(-1);
  hash(data: Uint8Array, i: number): number {
    return ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK;
  }
  insert(data: Uint8Array, i: number): void {
    const h = this.hash(data, i);
    this.prev[i & (WSIZE - 1)] = this.head[h];
    this.head[h] = i;
  }
  // Longest match at i within [i, end), distance <= 32768, as a Pareto frontier of
  // (length, distance) points: for each length, the smallest distance achieving it.
  // Writes up to 4 points, sorted by length ascending, into ptsLen/ptsDist at idx*4
  // (a length of 0 marks an absent point), and returns the longest length found.
  //
  // The chain is walked most-recent-first, so distances strictly increase along the
  // walk. A candidate (L, D) is dominated exactly when an earlier candidate has
  // length >= L (its distance is then <= D). So the frontier is precisely the
  // record-breakers: candidates whose length beats every earlier candidate's. The
  // `len > bestLen` test below already is that test, so the frontier costs nothing
  // extra to track. When it exceeds 4 points the second-shortest is dropped,
  // keeping the smallest-distance point and the longest ones.
  longest(data: Uint8Array, i: number, end: number, ptsLen: Uint16Array, ptsDist: Uint16Array, idx: number): number {
    const maxLen = Math.min(258, end - i);
    if (maxLen < 3 || i + 2 >= end) return 0;
    const h = this.hash(data, i);
    let cur = this.head[h];
    let bestLen = 0;
    const limit = i - WSIZE;
    let chain = 512;
    const d0 = data[i];
    const d1 = data[i + 1];
    // Frontier points are written straight into the flat arrays (no allocation):
    // record-breakers arrive in increasing-length order, so they land sorted.
    let npts = 0;
    while (cur > limit && chain-- > 0) {
      if (data[cur] === d0 && data[cur + 1] === d1) {
        let len = 2;
        while (len < maxLen && data[cur + len] === data[i + len]) len++;
        if (len >= 3 && len > bestLen) {
          const dist = i - cur;
          if (npts < 4) {
            ptsLen[idx * 4 + npts] = len;
            ptsDist[idx * 4 + npts] = dist;
            npts++;
          } else {
            // Over cap: drop the second-shortest point, keep the smallest-distance
            // point and the longest ones, append the new record-breaker last.
            ptsLen[idx * 4 + 1] = ptsLen[idx * 4 + 2];
            ptsDist[idx * 4 + 1] = ptsDist[idx * 4 + 2];
            ptsLen[idx * 4 + 2] = ptsLen[idx * 4 + 3];
            ptsDist[idx * 4 + 2] = ptsDist[idx * 4 + 3];
            ptsLen[idx * 4 + 3] = len;
            ptsDist[idx * 4 + 3] = dist;
          }
          bestLen = len;
          if (len >= maxLen) break;
          if (len >= 32) break;
          if (len >= 8) chain = Math.min(chain, 64);
        }
      }
      cur = this.prev[cur & (WSIZE - 1)];
    }
    return bestLen;
  }
}

// ---------- optimal parse ----------
interface Parse {
  lens: Uint16Array; // per position: 0 = literal, else match length
  dists: Uint16Array; // per position: match distance
}

function optimalParse(
  data: Uint8Array,
  start: number,
  end: number,
  ptsLen: Uint16Array,
  ptsDist: Uint16Array,
  litCost: Uint8Array,
  lenCost: Uint16Array,
  distCost: Uint16Array,
): Parse {
  const n = end - start;
  const INF = 1 << 30;
  const cost = new Int32Array(n + 1).fill(INF);
  const plen = new Uint16Array(n + 1);
  const pdist = new Uint16Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === INF) continue;
    const lc = c + litCost[data[start + i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      plen[i + 1] = 0;
    }
    // Matches: walk the frontier points at i (sorted by length ascending); each
    // point's distance covers every length up to its length that no shorter point
    // covers, at the smallest distance achieving that length.
    const pbase = i * 4;
    let prevL = 2;
    for (let k = 0; k < 4; k++) {
      const L = ptsLen[pbase + k];
      if (L === 0) break;
      const maxL = Math.min(L, n - i);
      if (maxL > prevL) {
        const base = c + distCost[ptsDist[pbase + k]];
        const dk = ptsDist[pbase + k];
        for (let len = prevL + 1; len <= maxL; len++) {
          const nc = base + lenCost[len];
          if (nc < cost[i + len]) {
            cost[i + len] = nc;
            plen[i + len] = len;
            pdist[i + len] = dk;
          }
        }
      }
      prevL = L;
      if (L >= n - i) break;
    }
  }
  const lens = new Uint16Array(n);
  const dists = new Uint16Array(n);
  let i = n;
  while (i > 0) {
    const len = plen[i];
    if (len === 0) {
      lens[i - 1] = 0;
      i--;
    } else {
      const s = i - len;
      lens[s] = len;
      dists[s] = pdist[i];
      i = s;
    }
  }
  return { lens, dists };
}

// ---------- block emit ----------
function buildBlock(
  data: Uint8Array,
  start: number,
  end: number,
  parse: Parse,
): { dynBits: number; fixedBits: number; emitDyn: (w: BitWriter, last: boolean) => void; emitFixed: (w: BitWriter, last: boolean) => void } {
  const n = end - start;
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let i = 0; i < n; ) {
    const len = parse.lens[i];
    if (len === 0) {
      litFreq[data[start + i]]++;
      i++;
    } else {
      litFreq[LEN_SYM[len]]++;
      distFreq[DIST_SYM[parse.dists[i]]]++;
      i += len;
    }
  }
  litFreq[256] = 1; // end of block
  const litLen = huffmanLengths(litFreq, 15);
  let distLen = huffmanLengths(distFreq, 15);
  if (distLen.every((v) => v === 0)) {
    // No match at all: DEFLATE still needs one distance code.
    distLen = new Uint8Array(30);
    distLen[0] = 1;
  }
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);

  // Dynamic header: RLE-encode the lit+dist code lengths (litLen[0..hlit) then
  // distLen[0..hdist), concatenated), then the CL code.
  let hlit = 288;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const totalLens = hlit + hdist;
  const allLens = new Uint8Array(totalLens);
  allLens.set(litLen.subarray(0, hlit), 0);
  allLens.set(distLen.subarray(0, hdist), hlit);
  const rs: number[] = [];
  const re: number[] = [];
  {
    let i = 0;
    while (i < totalLens) {
      const v = allLens[i];
      let run = 1;
      while (i + run < totalLens && allLens[i + run] === v) run++;
      if (v === 0) {
        let r = run;
        while (r >= 11) {
          const take = Math.min(r, 138);
          rs.push(18);
          re.push(take - 11);
          r -= take;
        }
        if (r >= 3) {
          rs.push(17);
          re.push(r - 3);
          r = 0;
        }
        while (r > 0) {
          rs.push(0);
          re.push(0);
          r--;
        }
      } else {
        rs.push(v);
        re.push(0);
        let r = run - 1;
        while (r >= 3) {
          const take = Math.min(r, 6);
          rs.push(16);
          re.push(take - 3);
          r -= take;
        }
        while (r > 0) {
          rs.push(v);
          re.push(0);
          r--;
        }
      }
      i += run;
    }
  }
  const clFreq = new Uint32Array(19);
  for (const s of rs) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  const clCode = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;

  // Bit counts for the dynamic-vs-fixed choice.
  let dynBits = 3 + 5 + 5 + 4 + hclen * 3;
  for (let k = 0; k < rs.length; k++) dynBits += clLen[rs[k]] + (rs[k] === 16 ? 2 : rs[k] === 17 ? 3 : rs[k] === 18 ? 7 : 0);
  let fixedBits = 3;
  for (let i = 0; i < n; ) {
    const len = parse.lens[i];
    if (len === 0) {
      dynBits += litLen[data[start + i]];
      fixedBits += FIXED_LIT_COST[data[start + i]];
      i++;
    } else {
      const d = parse.dists[i];
      dynBits += litLen[LEN_SYM[len]] + LEN_SYM_EXTRA[len] + distLen[DIST_SYM[d]] + DIST_SYM_EXTRA[d];
      fixedBits += FIXED_LIT_COST[LEN_SYM[len]] + LEN_SYM_EXTRA[len] + FIXED_DIST_COST[DIST_SYM[d]] + DIST_SYM_EXTRA[d];
      i += len;
    }
  }
  dynBits += litLen[256];
  fixedBits += FIXED_LIT_COST[256];

  const emitData = (w: BitWriter, litC: { codes: Uint16Array; lengths: Uint8Array }, distC: { codes: Uint16Array; lengths: Uint8Array }): void => {
    for (let i = 0; i < n; ) {
      const len = parse.lens[i];
      if (len === 0) {
        const s = data[start + i];
        w.bits(litC.codes[s], litC.lengths[s]);
        i++;
      } else {
        const d = parse.dists[i];
        const ls = LEN_SYM[len];
        w.bits(litC.codes[ls], litC.lengths[ls]);
        const le = LEN_SYM_EXTRA[len];
        if (le > 0) w.bits(len - LEN_BASE[ls - 257], le);
        const ds = DIST_SYM[d];
        w.bits(distC.codes[ds], distC.lengths[ds]);
        const de = DIST_SYM_EXTRA[d];
        if (de > 0) w.bits(d - DIST_BASE[ds], de);
        i += len;
      }
    }
    w.bits(litC.codes[256], litC.lengths[256]);
  };

  const emitDyn = (w: BitWriter, last: boolean): void => {
    w.bits(last ? 1 : 0, 1);
    w.bits(2, 2);
    w.bits(hlit - 257, 5);
    w.bits(hdist - 1, 5);
    w.bits(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) w.bits(clLen[CL_ORDER[k]], 3);
    for (let k = 0; k < rs.length; k++) {
      const s = rs[k];
      w.bits(clCode.codes[s], clLen[s]);
      if (s === 16) w.bits(re[k], 2);
      else if (s === 17) w.bits(re[k], 3);
      else if (s === 18) w.bits(re[k], 7);
    }
    emitData(w, litCode, distCode);
  };

  const fixedLitCode = canonicalCodes(FIXED_LIT_COST);
  const fixedDistCode = canonicalCodes(FIXED_DIST_COST);
  const emitFixed = (w: BitWriter, last: boolean): void => {
    w.bits(last ? 1 : 0, 1);
    w.bits(1, 2);
    emitData(w, fixedLitCode, fixedDistCode);
  };

  return { dynBits, fixedBits, emitDyn, emitFixed };
}

// ---------- top level ----------
const BLOCK = 200000;

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

export function deflateZlib(data: Uint8Array): Uint8Array {
  const matcher = new Matcher();
  const w = new BitWriter(data.length + 1024);
  const n = data.length;
  let pos = 0;
  const lenCostFixed = new Uint16Array(259);
  for (let l = 3; l <= 258; l++) lenCostFixed[l] = FIXED_LIT_COST[LEN_SYM[l]] + LEN_SYM_EXTRA[l];
  const distCostFixed = new Uint16Array(32769);
  for (let d = 1; d <= 32768; d++) distCostFixed[d] = FIXED_DIST_COST[DIST_SYM[d]] + DIST_SYM_EXTRA[d];

  // do-while: even an empty input gets one (empty) block, as DEFLATE requires.
  do {
    const end = Math.min(n, pos + BLOCK);
    const bn = end - pos;
    // Match finding for this block (insert positions as we go, so later blocks
    // can still match into earlier ones).
    const ptsLen = new Uint16Array(bn * 4);
    const ptsDist = new Uint16Array(bn * 4);
    for (let i = 0; i < bn; i++) {
      const p = pos + i;
      if (p + 2 < end) {
        matcher.longest(data, p, end, ptsLen, ptsDist, i);
        matcher.insert(data, p);
      } else if (p + 2 < n) {
        matcher.insert(data, p);
      }
    }
    // Iteration 1: fixed-Huffman costs.
    let parse = optimalParse(data, pos, end, ptsLen, ptsDist, FIXED_LIT_COST, lenCostFixed, distCostFixed);
    // Iteration 2: dynamic-Huffman costs from iteration 1's parse.
    const litFreq = new Uint32Array(288);
    const distFreq = new Uint32Array(30);
    for (let i = 0; i < bn; ) {
      const len = parse.lens[i];
      if (len === 0) {
        litFreq[data[pos + i]]++;
        i++;
      } else {
        litFreq[LEN_SYM[len]]++;
        distFreq[DIST_SYM[parse.dists[i]]]++;
        i += len;
      }
    }
    litFreq[256] = 1;
    const litLen2 = huffmanLengths(litFreq, 15);
    let distLen2 = huffmanLengths(distFreq, 15);
    if (distLen2.every((v) => v === 0)) {
      distLen2 = new Uint8Array(30);
      distLen2[0] = 1;
    }
    // Iteration-2 costs from the dynamic lengths. A symbol unused in iteration 1's
    // parse has length 0 there, but it must not cost 0: a zero-cost literal would make
    // the DP pick literals everywhere. Fall back to the fixed-Huffman cost for those.
    const litCost2 = new Uint8Array(288);
    for (let i = 0; i < 288; i++) litCost2[i] = litLen2[i] === 0 ? FIXED_LIT_COST[i] : litLen2[i];
    const lenCost2 = new Uint16Array(259);
    for (let l = 3; l <= 258; l++) lenCost2[l] = (litLen2[LEN_SYM[l]] === 0 ? FIXED_LIT_COST[LEN_SYM[l]] : litLen2[LEN_SYM[l]]) + LEN_SYM_EXTRA[l];
    const distCost2 = new Uint16Array(32769);
    for (let d = 1; d <= 32768; d++) distCost2[d] = (distLen2[DIST_SYM[d]] === 0 ? FIXED_DIST_COST[DIST_SYM[d]] : distLen2[DIST_SYM[d]]) + DIST_SYM_EXTRA[d];
    parse = optimalParse(data, pos, end, ptsLen, ptsDist, litCost2, lenCost2, distCost2);
    // Emit the block, dynamic or fixed, whichever is smaller.
    const last = end === n;
    const block = buildBlock(data, pos, end, parse);
    if (block.dynBits <= block.fixedBits) block.emitDyn(w, last);
    else block.emitFixed(w, last);
    pos = end;
  } while (pos < n);
  w.align();
  const body = w.bytes();
  const out = new Uint8Array(body.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}
