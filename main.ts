// png-squeeze-01 entry: a lossless PNG recompressor for 1280x720 RGBA screenshots.
//
// Pipeline per instance:
//   1. Decode the stored PNG to RGBA (own decoder; input is colour type 6, but all types are handled).
//   2. Analyse the pixels and build every lossless sample form that can beat the rest:
//      palette (colour type 3, several palette orderings) when the image holds at most 256 colours,
//      grey (0), grey+alpha (4), RGB (2) when fully opaque, RGBA (6) otherwise, plus tRNS keying
//      when exactly one colour is transparent and everything else is opaque.
//   3. Filter each form row by row: all five PNG filters are scored by the sum of the absolute
//      signed residuals (MSAD) and the best is kept; an all-Paeth variant is built too.
//   4. Compress each filtered stream with zlib at level 9 under a few strategies and keep the
//      smallest whole PNG. Everything is deterministic: fixed candidate order, fixed tie-breaks,
//      no clock, no randomness.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

// ---------------------------------------------------------------- PNG decode

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function decodePng(buf) {
  let pos = 8;
  let width = 0, height = 0, colorType = 6;
  let plte = null, trns = null;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const ch = CHANNELS[colorType];
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * ch;
  const samples = new Uint8Array(stride * height);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[rp++];
    const rowOff = y * stride;
    const upOff = rowOff - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[rp++];
      const a = x >= ch ? samples[rowOff + x - ch] : 0;
      const b = y > 0 ? samples[upOff + x] : 0;
      const c = x >= ch && y > 0 ? samples[upOff + x - ch] : 0;
      let out;
      switch (f) {
        case 0: out = v; break;
        case 1: out = v + a; break;
        case 2: out = v + b; break;
        case 3: out = v + ((a + b) >> 1); break;
        default: out = v + paeth(a, b, c);
      }
      samples[rowOff + x] = out & 0xff;
    }
  }
  // Expand to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 6) rgba.set(samples);
  else if (colorType === 2) {
    for (let i = 0, j = 0; i < samples.length; i += 3, j += 4) {
      rgba[j] = samples[i]; rgba[j + 1] = samples[i + 1]; rgba[j + 2] = samples[i + 2]; rgba[j + 3] = 255;
    }
  } else if (colorType === 0) {
    for (let i = 0, j = 0; i < samples.length; i++, j += 4) {
      rgba[j] = rgba[j + 1] = rgba[j + 2] = samples[i]; rgba[j + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, j = 0; i < samples.length; i += 2, j += 4) {
      rgba[j] = rgba[j + 1] = rgba[j + 2] = samples[i]; rgba[j + 3] = samples[i + 1];
    }
  } else if (colorType === 3) {
    const alphas = new Uint8Array(256).fill(255);
    if (trns) alphas.set(trns.subarray(0, Math.min(256, trns.length)));
    for (let i = 0, j = 0; i < samples.length; i++, j += 4) {
      const p = samples[i] * 3;
      rgba[j] = plte[p]; rgba[j + 1] = plte[p + 1]; rgba[j + 2] = plte[p + 2]; rgba[j + 3] = alphas[samples[i]];
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- analysis

function analyse(rgba) {
  const n = rgba.length / 4;
  const colors = new Map();
  let allOpaque = true;
  let allGrey = true;
  let transparentColor = -1;
  let transparentCount = 0;
  let binaryAlpha = true;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const key = ((rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3]) >>> 0;
    const e = colors.get(key);
    if (e) e.count++;
    else colors.set(key, { key, count: 1, first: i });
    const a = rgba[o + 3];
    if (a !== 255) {
      allOpaque = false;
      if (a !== 0) binaryAlpha = false;
      else {
        transparentCount++;
        const rgb = key >>> 8;
        if (transparentColor === -1) transparentColor = rgb;
        else if (transparentColor !== rgb) transparentColor = -2;
      }
    }
    if (rgba[o] !== rgba[o + 1] || rgba[o] !== rgba[o + 2]) allGrey = false;
  }
  return { colors, allOpaque, allGrey, binaryAlpha, transparentColor, transparentCount };
}

// ---------------------------------------------------------------- sample forms
// A form: { colorType, bpp, samples (rows, no filter bytes), plte?, trns? }

function paletteForms(rgba, colors) {
  const list = [...colors.values()];
  const orderings = {
    freq: [...list].sort((x, y) => y.count - x.count || x.key - y.key),
    appearance: [...list].sort((x, y) => x.first - y.first),
    chain: null,
  };
  // Greedy nearest-neighbour chain from the most frequent colour: neighbouring palette
  // indices then hold similar colours, which makes Sub/Paeth residuals on indices small.
  {
    const rest = new Set(list);
    const start = orderings.freq[0];
    const chain = [start];
    rest.delete(start);
    let last = start;
    while (rest.size) {
      let best = null, bestD = Infinity;
      const lr = (last.key >>> 24) & 255, lg = (last.key >>> 16) & 255, lb = (last.key >>> 8) & 255, la = last.key & 255;
      for (const c of rest) {
        const dr = ((c.key >>> 24) & 255) - lr;
        const dg = ((c.key >>> 16) & 255) - lg;
        const db = ((c.key >>> 8) & 255) - lb;
        const da = (c.key & 255) - la;
        const d = dr * dr * 3 + dg * dg * 6 + db * db + da * da * 3 - c.count;
        if (d < bestD) { bestD = d; best = c; }
      }
      chain.push(best);
      rest.delete(best);
      last = best;
    }
    orderings.chain = chain;
  }
  const forms = [];
  for (const name of ['freq', 'chain']) {
    const order = orderings[name];
    const index = new Map();
    const plte = new Uint8Array(order.length * 3);
    const alphas = [];
    order.forEach((c, i) => {
      index.set(c.key, i);
      plte[i * 3] = (c.key >>> 24) & 255;
      plte[i * 3 + 1] = (c.key >>> 16) & 255;
      plte[i * 3 + 2] = (c.key >>> 8) & 255;
      alphas.push(c.key & 255);
    });
    let trns = null;
    let lastA = alphas.length - 1;
    while (lastA >= 0 && alphas[lastA] === 255) lastA--;
    if (lastA >= 0) trns = Uint8Array.from(alphas.slice(0, lastA + 1));
    const samples = new Uint8Array(rgba.length / 4);
    for (let i = 0; i < samples.length; i++) {
      const o = i * 4;
      const key = ((rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3]) >>> 0;
      samples[i] = index.get(key);
    }
    forms.push({ colorType: 3, bpp: 1, samples, plte, trns });
  }
  return forms;
}

function plainForms(rgba, info) {
  const forms = [];
  const n = rgba.length / 4;
  if (info.allGrey && info.allOpaque) {
    const s = new Uint8Array(n);
    for (let i = 0; i < n; i++) s[i] = rgba[i * 4];
    forms.push({ colorType: 0, bpp: 1, samples: s });
  } else if (info.allGrey) {
    const s = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) { s[i * 2] = rgba[i * 4]; s[i * 2 + 1] = rgba[i * 4 + 3]; }
    forms.push({ colorType: 4, bpp: 2, samples: s });
  }
  if (info.allOpaque && !info.allGrey) {
    const s = new Uint8Array(n * 3);
    for (let i = 0, j = 0; i < n; i++, j += 3) {
      s[j] = rgba[i * 4]; s[j + 1] = rgba[i * 4 + 1]; s[j + 2] = rgba[i * 4 + 2];
    }
    forms.push({ colorType: 2, bpp: 3, samples: s });
  }
  // One transparent colour, everything else opaque: RGB/grey + tRNS keying.
  if (info.binaryAlpha && info.transparentColor >= 0 && info.transparentCount > 0) {
    const tc = info.transparentColor;
    const tr = (tc >>> 16) & 255, tg = (tc >>> 8) & 255, tb = tc & 255;
    if (info.allGrey) {
      const s = new Uint8Array(n);
      for (let i = 0; i < n; i++) s[i] = rgba[i * 4];
      const trns = new Uint8Array(2);
      trns[1] = tr;
      forms.push({ colorType: 0, bpp: 1, samples: s, trns });
    } else {
      const s = new Uint8Array(n * 3);
      for (let i = 0, j = 0; i < n; i++, j += 3) {
        s[j] = rgba[i * 4]; s[j + 1] = rgba[i * 4 + 1]; s[j + 2] = rgba[i * 4 + 2];
      }
      const trns = new Uint8Array(6);
      trns[1] = tr; trns[3] = tg; trns[5] = tb;
      forms.push({ colorType: 2, bpp: 3, samples: s, trns });
    }
  }
  if (!info.allOpaque || forms.length === 0) forms.push({ colorType: 6, bpp: 4, samples: rgba });
  return forms;
}

// ---------------------------------------------------------------- filtering

// Filter an image in one pass, producing three streams whose rows are chosen by three
// different heuristics, because no single one wins everywhere:
//   msad   - fewest total absolute signed residuals (the classic);
//   minsum - fewest total signed residuals (the house scale compressor's favourite);
//   pairs  - fewest distinct adjacent byte pairs in the row (an LZ77-friendliness proxy).
// Plus the all-Paeth stream. Rows of all five filters are materialised once per row.
function filterImage(samples, width, height, bpp) {
  const stride = width * bpp;
  const streams = {
    fixed0: new Uint8Array(height * (stride + 1)),
    fixed1: new Uint8Array(height * (stride + 1)),
    fixed2: new Uint8Array(height * (stride + 1)),
    msad: new Uint8Array(height * (stride + 1)),
    pairs: new Uint8Array(height * (stride + 1)),
    paeth: new Uint8Array(height * (stride + 1)),
  };
  const rows = new Uint8Array(5 * stride);
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    const upOff = rowOff - stride;
    const absScore = [0, 0, 0, 0, 0];
    for (let x = 0; x < stride; x++) {
      const v = samples[rowOff + x];
      const a = x >= bpp ? samples[rowOff + x - bpp] : 0;
      const b = y > 0 ? samples[upOff + x] : 0;
      const c = x >= bpp && y > 0 ? samples[upOff + x - bpp] : 0;
      const r0 = v;
      const r1 = v - a;
      const r2 = v - b;
      const r3 = v - ((a + b) >> 1);
      const r4 = v - paeth(a, b, c);
      rows[x] = r0 & 0xff;
      rows[stride + x] = r1 & 0xff;
      rows[2 * stride + x] = r2 & 0xff;
      rows[3 * stride + x] = r3 & 0xff;
      rows[4 * stride + x] = r4 & 0xff;
      const s0 = r0 & 0xff; absScore[0] += s0 < 128 ? s0 : 256 - s0;
      const s1 = r1 & 0xff; absScore[1] += s1 < 128 ? s1 : 256 - s1;
      const s2 = r2 & 0xff; absScore[2] += s2 < 128 ? s2 : 256 - s2;
      const s3 = r3 & 0xff; absScore[3] += s3 < 128 ? s3 : 256 - s3;
      const s4 = r4 & 0xff; absScore[4] += s4 < 128 ? s4 : 256 - s4;
    }
    const pairScore = [0, 0, 0, 0, 0];
    for (let f = 0; f < 5; f++) {
      stamp++;
      const base = f * stride;
      let n = 0;
      for (let x = 1; x < stride; x++) {
        const p = (rows[base + x - 1] << 8) | rows[base + x];
        if (seen[p] !== stamp) { seen[p] = stamp; n++; }
      }
      pairScore[f] = n;
    }
    const pick = (scores) => {
      let bf = 0;
      for (let f = 1; f < 5; f++) if (scores[f] < scores[bf]) bf = f;
      return bf;
    };
    const off = y * (stride + 1);
    const put = (stream, f) => {
      stream[off] = f;
      stream.set(rows.subarray(f * stride, f * stride + stride), off + 1);
    };
    put(streams.fixed0, 0);
    put(streams.fixed1, 1);
    put(streams.fixed2, 2);
    put(streams.msad, pick(absScore));
    put(streams.pairs, pick(pairScore));
    put(streams.paeth, 4);
  }
  return streams;
}

// ---------------------------------------------------------------- deflate
// An optimal-parse deflate in the manner of zopfli, written for this entry: LZ77 matches are
// precomputed with hash chains, symbol statistics give bit costs, and a shortest-path parse
// picks literals and matches minimising the true bit cost (two refinement rounds on smaller
// streams, one on larger). Blocks are split from the token list and each is emitted with
// whichever of dynamic or fixed Huffman costs less. Deterministic throughout.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SYM = new Int16Array(259);
const LEN_SYM_EXTRA = new Int8Array(259);
const DIST_SYM = new Int16Array(32769);
const DIST_SYM_EXTRA = new Int8Array(32769);
for (let s = 0; s < 29; s++) {
  const hi = s === 28 ? 258 : LEN_BASE[s] + (1 << LEN_EXTRA[s]) - 1;
  for (let l = LEN_BASE[s]; l <= hi; l++) { LEN_SYM[l] = 257 + s; LEN_SYM_EXTRA[l] = LEN_EXTRA[s]; }
}
for (let s = 0; s < 30; s++) {
  const hi = DIST_BASE[s] + (1 << DIST_EXTRA[s]) - 1;
  for (let d = DIST_BASE[s]; d <= hi; d++) { DIST_SYM[d] = s; DIST_SYM_EXTRA[d] = DIST_EXTRA[s]; }
}

// Length-limited Huffman code lengths by package-merge (alphabet is tiny: at most 288).
// freq: array of counts; maxbits: limit; returns lengths array (0 for unused symbols).
// The result is a complete tree (Kraft sum exactly 1) whenever at least two symbols are used.
function huffmanLengths(freq, maxbits) {
  const n = freq.length;
  const lengths = new Int32Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    // Complete the tree with the cheapest unused symbol so strict decoders are happy.
    for (let i = 0; i < n; i++) if (freq[i] === 0) { lengths[i] = 1; break; }
    return lengths;
  }
  used.sort((a, b) => freq[a] - freq[b] || a - b);
  // Items: { w: weight, syms: [symbol indices with multiplicity] }.
  let list = used.map((s) => ({ w: freq[s], syms: [s] }));
  const symbolsList = list;
  for (let level = 1; level < maxbits; level++) {
    const packages = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      packages.push({ w: list[i].w + list[i + 1].w, syms: list[i].syms.concat(list[i + 1].syms) });
    }
    // Merge symbolsList and packages by weight (both ascending; symbols first on a tie).
    const merged = [];
    let a = 0, b = 0;
    while (a < symbolsList.length || b < packages.length) {
      if (b >= packages.length || (a < symbolsList.length && symbolsList[a].w <= packages[b].w)) merged.push(symbolsList[a++]);
      else merged.push(packages[b++]);
    }
    list = merged;
  }
  const take = 2 * used.length - 2;
  for (let i = 0; i < take && i < list.length; i++) {
    for (const s of list[i].syms) lengths[s]++;
  }
  return lengths;
}

// Canonical codes from lengths; returns { codes, maxLen } with codes ready to write MSB-first.
function canonicalCodes(lengths) {
  const maxLen = Math.max(...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const next = new Int32Array(maxLen + 2);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    next[b] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    if (lengths[s] > 0) codes[s] = next[lengths[s]]++;
  }
  return { codes, maxLen };
}

function matchLenAt(data, i, j, maxLen) {
  let l = 0;
  while (l < maxLen && data[j + l] === data[i + l]) l++;
  return l;
}

// Precompute, for one segment of data, the best matches at every position in three distance
// classes: A = any distance, B = distance at most 1024, C = distance at most 32 (runs and
// near repeats, whose distance codes cost almost nothing). A compressor that only remembers
// the longest match overpays for distance bits; zlib's edge on these streams is exactly its
// use of distance 1. Returns parallel arrays lenA/distA, lenB/distB, lenC/distC.
function computeMatches(data, start, end) {
  const n = end - start;
  const lenA = new Uint16Array(n), distA = new Int32Array(n);
  const lenB = new Uint16Array(n), distB = new Int32Array(n);
  const lenC = new Uint16Array(n), distC = new Int32Array(n);
  const HASH_BITS = 16;
  const head = new Int32Array(1 << HASH_BITS).fill(-1);
  const prev = new Int32Array(n);
  const hashAt = (i) => {
    const v = (data[start + i] << 16) | (data[start + i + 1] << 8) | data[start + i + 2];
    return (v * 0x9e3779b1) >>> (32 - HASH_BITS);
  };
  for (let i = 0; i < n; i++) {
    if (i + 2 < n) {
      const h = hashAt(i);
      const maxLen = Math.min(258, n - i);
      let bA = 0, dA = 0, bB = 0, dB = 0, bC = 0, dC = 0;
      // Inherit the previous position's class-A match at the same distance, extended
      // forward: a match of length L at distance d from i-1 matches at least L-1 bytes
      // from i, and usually more (the 258 cap or a segment end may have cut it).
      if (i > 0 && lenA[i - 1] > 3) {
        dA = distA[i - 1];
        bA = lenA[i - 1] - 1;
        if (bA > maxLen) bA = maxLen;
        while (bA < maxLen && data[start + i + bA] === data[start + i - dA + bA]) bA++;
        if (dA <= 1024) { bB = bA; dB = dA; }
        if (dA <= 32) { bC = bA; dC = dA; }
      }
      {
        let cand = head[h];
        let probes = 0;
        while (cand >= 0 && probes < 128) {
          const d = i - cand;
          if (d > 32768) break;
          // Per-class pruning: a candidate only matters for a class if it can beat that
          // class's current length; check the byte at that offset before measuring.
          const need = d <= 32 ? bC : d <= 1024 ? bB : bA;
          if (need >= 3 && need < maxLen && data[start + cand + need] !== data[start + i + need]) {
            cand = prev[cand];
            probes++;
            continue;
          }
          const l = matchLenAt(data, start + cand, start + i, maxLen);
          if (l >= 3) {
            if (l > bA) { bA = l; dA = d; }
            if (d <= 1024 && l > bB) { bB = l; dB = d; }
            if (d <= 32 && l > bC) { bC = l; dC = d; }
            if (bA >= 200) break;
            if (bA >= 48 && probes > 48) break;
            // Near classes well served and a decent far match in hand: stop early.
            if (probes > 32 && bC >= 12 && bB >= 48) break;
          }
          cand = prev[cand];
          probes++;
        }
      }
      if (bA >= 3) { lenA[i] = bA; distA[i] = dA; }
      if (bB >= 3) { lenB[i] = bB; distB[i] = dB; }
      if (bC >= 3) { lenC[i] = bC; distC[i] = dC; }
      prev[i] = head[h];
      head[h] = i;
    }
  }
  return { lenA, distA, lenB, distB, lenC, distC, length: n };
}

// Greedy parse of a segment given precomputed matches; when stats is given, accumulate
// literal/length and distance frequencies into it. Returns tokens [{lit} or {len, dist}].
function greedyParse(data, start, m, stats) {
  const n = m.length;
  const tokens = [];
  const pickOf = (i) => {
    let L = m.lenA[i], d = m.distA[i], score = L - (d > 1024 ? 2 : d > 32 ? 1 : 0);
    if (m.lenB[i] >= 3) {
      const s = m.lenB[i] - (m.distB[i] > 32 ? 1 : 0);
      if (s > score) { L = m.lenB[i]; d = m.distB[i]; score = s; }
    }
    if (m.lenC[i] >= 3 && m.lenC[i] > score) { L = m.lenC[i]; d = m.distC[i]; }
    return L >= 3 ? { len: L, dist: d } : null;
  };
  let i = 0;
  while (i < n) {
    const t = pickOf(i);
    if (t) {
      // Lazy: prefer a longer match one byte later when it clearly pays.
      if (i + 1 < n && m.lenA[i + 1] > t.len + 1) {
        tokens.push({ lit: data[start + i] });
        if (stats) stats.lit[data[start + i]]++;
        i++;
        continue;
      }
      tokens.push(t);
      if (stats) { stats.lit[LEN_SYM[t.len]]++; stats.dist[DIST_SYM[t.dist]]++; }
      i += t.len;
    } else {
      tokens.push({ lit: data[start + i] });
      if (stats) stats.lit[data[start + i]]++;
      i++;
    }
  }
  return tokens;
}

// Optimal parse of a segment given per-symbol bit costs (arrays indexed by symbol).
function optimalParse(data, start, m, litCost, distCost) {
  const n = m.length;
  const cost = new Float64Array(n + 1);
  const choiceLen = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litCost[LEN_SYM[l]] + LEN_SYM_EXTRA[l];
  const distFull = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distFull[d] = distCost[DIST_SYM[d]] + DIST_SYM_EXTRA[d];
  cost[n] = litCost[256];
  const LADDER = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 16, 19, 22, 26, 31, 37, 44, 52, 62, 74, 88, 105, 125, 149, 177, 210, 258];
  for (let i = n - 1; i >= 0; i--) {
    let best = cost[i + 1] + litCost[data[start + i]];
    let bLen = 0, bDist = 0;
    for (let ci = 0; ci < 3; ci++) {
      const maxL = ci === 0 ? m.lenA[i] : ci === 1 ? m.lenB[i] : m.lenC[i];
      const d = ci === 0 ? m.distA[i] : ci === 1 ? m.distB[i] : m.distC[i];
      if (maxL < 3) continue;
      // Skip a class that merely repeats an earlier one.
      if (ci === 1 && maxL === m.lenA[i] && d === m.distA[i]) continue;
      if (ci === 2 && ((maxL === m.lenA[i] && d === m.distA[i]) || (maxL === m.lenB[i] && d === m.distB[i]))) continue;
      const dc = distFull[d];
      for (let li = 0; li < LADDER.length; li++) {
        const l = LADDER[li];
        if (l > maxL) break;
        const c = cost[i + l] + lenCost[l] + dc;
        if (c < best) { best = c; bLen = l; bDist = d; }
      }
      if (maxL !== bLen) {
        const c = cost[i + maxL] + lenCost[maxL] + dc;
        if (c < best) { best = c; bLen = maxL; bDist = d; }
      }
    }
    cost[i] = best;
    choiceLen[i] = bLen;
    choiceDist[i] = bDist;
  }
  const tokens = [];
  let i = 0;
  while (i < n) {
    const l = choiceLen[i];
    if (l >= 3) { tokens.push({ len: l, dist: choiceDist[i] }); i += l; }
    else { tokens.push({ lit: data[start + i] }); i++; }
  }
  return tokens;
}

function tokenStats(tokens) {
  const lit = new Float64Array(288);
  const dist = new Float64Array(32);
  for (const t of tokens) {
    if (t.lit !== undefined) lit[t.lit]++;
    else { lit[LEN_SYM[t.len]]++; dist[DIST_SYM[t.dist]]++; }
  }
  lit[256] = 1;
  return { lit, dist };
}

function costsFromStats(stats) {
  const litLen = huffmanLengths(stats.lit, 15);
  const distLen = huffmanLengths(stats.dist, 15);
  const litCost = new Float64Array(288);
  const distCost = new Float64Array(32);
  for (let i = 0; i < 288; i++) litCost[i] = litLen[i] > 0 ? litLen[i] : 25;
  for (let i = 0; i < 32; i++) distCost[i] = distLen[i] > 0 ? distLen[i] : 25;
  return { litCost, distCost };
}

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  bits(value, count) {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  // Huffman codes are written most-significant bit first.
  code(codeValue, count) {
    let rev = 0;
    let v = codeValue;
    for (let i = 0; i < count; i++) { rev = (rev << 1) | (v & 1); v >>>= 1; }
    this.bits(rev, count);
  }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Buffer.from(this.bytes);
  }
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// RLE-encode a code-length sequence (litlen lengths followed by dist lengths).
function rleLengths(seq) {
  const out = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    let left = run;
    if (v === 0) {
      while (left >= 11) {
        const take = Math.min(left, 138);
        out.push({ sym: 18, extra: take - 11, ebits: 7 });
        left -= take;
      }
      if (left >= 3) {
        out.push({ sym: 17, extra: left - 3, ebits: 3 });
        left = 0;
      }
      while (left-- > 0) out.push({ sym: 0 });
    } else {
      out.push({ sym: v });
      left--;
      while (left >= 3) {
        const take = Math.min(left, 6);
        out.push({ sym: 16, extra: take - 3, ebits: 2 });
        left -= take;
      }
      while (left-- > 0) out.push({ sym: v });
    }
    i += run;
  }
  return out;
}

// Emit one deflate block (dynamic or fixed Huffman, whichever the exact bit count prefers).
function emitBlock(w, tokens, isLast) {
  const stats = tokenStats(tokens);
  const litLen = huffmanLengths(stats.lit, 15);
  const distLen = huffmanLengths(stats.dist, 15);
  // Trim trailing zero lengths (at least 1 dist code must remain).
  let hlit = 288;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 32;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq = [...litLen.slice(0, hlit), ...distLen.slice(0, hdist)];
  const rle = rleLengths(seq);
  const clFreq = new Float64Array(19);
  for (const r of rle) clFreq[r.sym]++;
  const clLen = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  // Exact dynamic cost in bits (excluding the 3 header bits, common to both).
  let dynBits = 5 + 5 + 4 + hclen * 3;
  for (const r of rle) dynBits += clLen[r.sym] + (r.ebits ?? 0);
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  const clCodes = canonicalCodes(clLen);
  for (const t of tokens) {
    if (t.lit !== undefined) dynBits += litLen[t.lit];
    else dynBits += litLen[LEN_SYM[t.len]] + LEN_SYM_EXTRA[t.len] + distLen[DIST_SYM[t.dist]] + DIST_SYM_EXTRA[t.dist];
  }
  dynBits += litLen[256];
  // Fixed cost.
  const fixedLitLen = new Int32Array(288);
  for (let i = 0; i < 288; i++) fixedLitLen[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  let fixBits = 0;
  for (const t of tokens) {
    if (t.lit !== undefined) fixBits += fixedLitLen[t.lit];
    else fixBits += fixedLitLen[LEN_SYM[t.len]] + LEN_SYM_EXTRA[t.len] + 5 + DIST_SYM_EXTRA[t.dist];
  }
  fixBits += fixedLitLen[256];
  w.bits(isLast ? 1 : 0, 1);
  if (dynBits <= fixBits) {
    w.bits(2, 2);
    w.bits(hlit - 257, 5);
    w.bits(hdist - 1, 5);
    w.bits(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) w.bits(clLen[CL_ORDER[i]], 3);
    for (const r of rle) {
      w.code(clCodes.codes[r.sym], clLen[r.sym]);
      if (r.ebits) w.bits(r.extra, r.ebits);
    }
    for (const t of tokens) {
      if (t.lit !== undefined) w.code(litCodes.codes[t.lit], litLen[t.lit]);
      else {
        const ls = LEN_SYM[t.len];
        w.code(litCodes.codes[ls], litLen[ls]);
        if (LEN_SYM_EXTRA[t.len]) w.bits(t.len - LEN_BASE[ls - 257], LEN_SYM_EXTRA[t.len]);
        const ds = DIST_SYM[t.dist];
        w.code(distCodes.codes[ds], distLen[ds]);
        if (DIST_SYM_EXTRA[t.dist]) w.bits(t.dist - DIST_BASE[ds], DIST_SYM_EXTRA[t.dist]);
      }
    }
    w.code(litCodes.codes[256], litLen[256]);
  } else {
    w.bits(1, 2);
    const fixedLit = canonicalCodes(fixedLitLen);
    const fixedDistLen = new Int32Array(32).fill(5);
    const fixedDist = canonicalCodes(fixedDistLen);
    for (const t of tokens) {
      if (t.lit !== undefined) w.code(fixedLit.codes[t.lit], fixedLitLen[t.lit]);
      else {
        const ls = LEN_SYM[t.len];
        w.code(fixedLit.codes[ls], fixedLitLen[ls]);
        if (LEN_SYM_EXTRA[t.len]) w.bits(t.len - LEN_BASE[ls - 257], LEN_SYM_EXTRA[t.len]);
        const ds = DIST_SYM[t.dist];
        w.code(fixedDist.codes[ds], 5);
        if (DIST_SYM_EXTRA[t.dist]) w.bits(t.dist - DIST_BASE[ds], DIST_SYM_EXTRA[t.dist]);
      }
    }
    w.code(fixedLit.codes[256], fixedLitLen[256]);
  }
}

// Compress a filtered stream with the optimal-parse deflate; returns a zlib stream.
function deflateOptimal(data) {
  const SEG = 1_000_000;
  const stats = { lit: new Float64Array(288), dist: new Float64Array(32) };
  const segments = [];
  for (let start = 0; start < data.length; start += SEG) {
    const end = Math.min(data.length, start + SEG);
    const m = computeMatches(data, start, end);
    segments.push({ start, end, m });
    greedyParse(data, start, m, stats);
  }
  stats.lit[256] = segments.length;
  let { litCost, distCost } = costsFromStats(stats);
  let tokens = [];
  for (const seg of segments) tokens.push(...optimalParse(data, seg.start, seg.m, litCost, distCost));
  if (data.length <= 1_600_000) {
    const stats2 = tokenStats(tokens);
    ({ litCost, distCost } = costsFromStats(stats2));
    tokens = [];
    for (const seg of segments) tokens.push(...optimalParse(data, seg.start, seg.m, litCost, distCost));
  }
  // Split tokens into blocks of roughly 512 KB of source each.
  const w = new BitWriter();
  let block = [];
  let blockBytes = 0;
  const flush = (last) => {
    if (block.length === 0 && !last) return;
    emitBlock(w, block, last);
    block = [];
    blockBytes = 0;
  };
  for (const t of tokens) {
    block.push(t);
    blockBytes += t.lit !== undefined ? 1 : t.len;
    if (blockBytes >= 524288) flush(false);
  }
  flush(true);
  const body = w.finish();
  // zlib wrapper: CMF/FLG for a 32K window; Adler-32 of the raw data at the end.
  let a = 1, b = 0;
  for (let i = 0; i < data.length; i++) {
    a += data[i];
    b += a;
    if (i % 5552 === 5551) { a %= 65521; b %= 65521; }
  }
  a %= 65521; b %= 65521;
  const adler = Buffer.alloc(4);
  adler.writeUInt32BE(((b << 16) | a) >>> 0, 0);
  return Buffer.concat([Buffer.from([0x78, 0xda]), body, adler]);
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

function pngBytes(width, height, form, idat) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = form.colorType;
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (form.plte) parts.push(chunk('PLTE', form.plte));
  if (form.trns) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- compress

function squeeze(rgba, width, height) {
  const info = analyse(rgba);
  const forms = [];
  if (info.colors.size <= 256) forms.push(...paletteForms(rgba, info.colors));
  forms.push(...plainForms(rgba, info));
  const overhead = (form) => (form.plte ? form.plte.length + 12 : 0) + (form.trns ? form.trns.length + 12 : 0);
  // Screen every form x heuristic stream at zlib level 6 (fast, ranks almost like level 9).
  const screened = [];
  for (const form of forms) {
    const streams = filterImage(form.samples, width, height, form.bpp);
    for (const name of ['fixed0', 'fixed1', 'fixed2', 'msad', 'pairs', 'paeth']) {
      const z = deflateSync(streams[name], { level: 6, memLevel: 8 });
      screened.push({ form, stream: streams[name], size6: z.length + overhead(form) });
    }
  }
  screened.sort((a, b) => a.size6 - b.size6);
  // The screen winner gets zlib level 9 and the optimal-parse deflate; a runner-up within
  // 1.5% whose stream is small also gets the optimal-parse deflate. Keep the smallest PNG.
  const win = screened[0];
  let best = null;
  const consider = (form, z) => {
    if (!best || z.length + overhead(form) < best.total) {
      best = { form, z, total: z.length + overhead(form) };
    }
  };
  consider(win.form, deflateSync(win.stream, { level: 9, memLevel: 8 }));
  consider(win.form, deflateOptimal(win.stream));
  const runnerUp = screened.find((c) => c.stream !== win.stream && c.size6 <= win.size6 * 1.015);
  if (runnerUp && runnerUp.stream.length <= 1_300_000) {
    consider(runnerUp.form, deflateOptimal(runnerUp.stream));
  }
  return pngBytes(width, height, best.form, best.z);
}

// ---------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(readFileSync(join(I, id, 'image.png')));
  const out = squeeze(rgba, width, height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
