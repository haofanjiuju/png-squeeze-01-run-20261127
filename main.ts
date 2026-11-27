// png-squeeze: a lossless PNG minimiser, written from scratch for this bounty.
//
// One program answers a whole set: it reads /input/<id>/image.png (1280x720 RGBA,
// 8 bit a channel, stored PNG) and writes /output/<id>/image.png holding the same
// pixels in as few bytes as it can. Everything here is my own code, using only
// Node's built-ins (node:zlib for the deflate engine, node:fs / node:path).
//
// How it squeezes, in order of effect:
//   1. Colour-type reduction. The image is analysed once: how many distinct
//      RGBA colours it holds (a palette, type 3, when at most 256), whether every
//      pixel is grey (type 0 or 4), whether every pixel is opaque, and whether a
//      single fully-transparent colour value can stand in for the alpha channel
//      through a tRNS key (type 0 or 2). Palette entries are tried in two orders
//      (by frequency, and by luminance so similar colours sit near each other).
//   2. Filter choice per row. For each candidate form it tries the five fixed
//      filters, the minimum-sum heuristic and the fewest-distinct-pairs heuristic,
//      weighs each by a real zlib run, then re-filters the winning form row by
//      row with brute force: every filter is compressed on its own against the
//      32 KiB written before it and the smallest is kept. Screenshots mix flat
//      areas, text and gradients, so no single filter wins every row.
//   3. Deflate. The winning filtered stream is written with zlib at level 9,
//      trying level 6 too, and again as one zlib stream spliced from chunks
//      (each chunk compressed on its own, primed with the 32 KiB before it,
//      so every chunk gets Huffman tables fitted to its own neighbourhood);
//      the smallest stream is kept.
//
// The output is deterministic: no clock, no randomness, no environment input
// beyond the images themselves, so two runs write identical bytes.

import { constants, createDeflate, deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------------------
// CRC-32 (PNG's, ISO 3309), built once from the polynomial.
// ---------------------------------------------------------------------------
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

// ---------------------------------------------------------------------------
// PNG reading: signature, chunks, inflate, unfilter, expand to RGBA.
// Only what the contest's own decoder accepts is read back (bit depth 8,
// colour types 0, 2, 3, 4, 6, no interlace).
// ---------------------------------------------------------------------------
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHAN = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIG[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC');
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], ct: data[9], interlace: data[12] };
      if (header.depth !== 8 || header.interlace !== 0 || !Object.hasOwn(CHAN, header.ct)) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error('unexpected chunk ' + type);
  }
  if (!ended || idat.length === 0) throw new Error('truncated PNG');
  const { width, height, ct } = header;
  const bpp = CHAN[ct];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('bad IDAT length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error('bad filter ' + ft);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (ct === 6) rgba.set(samples);
  else if (ct === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (ct === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------------------
// PNG writing: signature + IHDR [+ PLTE] [+ tRNS] + IDAT + IEND, CRCs correct.
// ---------------------------------------------------------------------------
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, ct) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = ct;
  return d;
}

// ---------------------------------------------------------------------------
// Analysis: opacity, greyness, distinct colours (up to 256), transparent key.
// ---------------------------------------------------------------------------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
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
  let colours = null;
  if (!many) {
    colours = [];
    for (const [word, count] of counts) {
      const b = new Uint8Array(Uint32Array.of(word).buffer);
      colours.push({ word, count, r: b[0], g: b[1], b: b[2], a: b[3] });
    }
  }
  return { opaque, grey, colours };
}

// The one fully-transparent colour value the image may key by tRNS: every
// non-opaque pixel is alpha 0 of that one value, and no opaque pixel shares it.
function transparentKey(rgba, grey) {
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

// ---------------------------------------------------------------------------
// Candidate forms: palette (two entry orders) and the channel form.
// ---------------------------------------------------------------------------
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { ct: 3, bpp: 1, samples: indices, plte, trns };
}

function channelSamples(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms; // a palette holds a non-grey image in a third of the bytes
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  forms.push({ ct, bpp: { 0: 1, 2: 3, 4: 2, 6: 4 }[ct], samples: channelSamples(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------------------
// Filtering: the five PNG filters, the minimum-sum and fewest-pairs heuristics,
// and brute force (each filter compressed on its own against the 32 KiB before
// the row, the smallest kept).
// ---------------------------------------------------------------------------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[t][0] = t;
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') {
        stamp++;
        let n = 0;
        const row = trial[t].subarray(1);
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
        }
        cost = n;
      } else { // brute: the real deflate cost of this row, given what came before
        // Weighed at level 6: level 9 trials rank the same filters but cost
        // twice the time for no measurable gain on these images, and the
        // final streams are compared at every level anyway.
        cost = before.length === 0
          ? deflateSync(trial[t], { level: 6, memLevel: 9 }).length
          : deflateSync(trial[t], { level: 6, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Deflate, written as one zlib stream but with fresh Huffman tables every
// chunk: a single streaming compressor is fed the data chunk by chunk, with
// Z_SYNC_FLUSH between chunks, which closes the block on a byte boundary
// (and keeps the 32 KiB window continuous across the boundary, so matches
// still reach into the previous chunk). Screenshots change character from
// region to region (flat chrome, text, gradients, photo patches), so tables
// fitted to a neighbourhood beat one table fitted to the whole image;
// several chunk sizes are tried and the smallest stream kept. The output is
// a pure function of the input bytes and the flush points, so it is
// deterministic across runs.
// ---------------------------------------------------------------------------
function chunkedZlib(data, chunkBytes, stride, strategy = constants.Z_DEFAULT_STRATEGY) {
  return new Promise((resolve, reject) => {
    const d = createDeflate({ level: 9, memLevel: 9, strategy });
    const parts = [];
    d.on('data', (c) => parts.push(c));
    d.on('error', reject);
    d.on('end', () => resolve(Buffer.concat(parts)));
    const step = Math.max(stride, Math.floor(chunkBytes / stride) * stride);
    let off = 0;
    const pump = () => {
      while (off < data.length) {
        const end = Math.min(data.length, off + step);
        const last = end === data.length;
        const chunk = data.subarray(off, end);
        off = end;
        if (last) { d.end(chunk); return; }
        d.write(chunk);
        d.flush(constants.Z_SYNC_FLUSH, pump);
        return;
      }
      d.end();
    };
    pump();
  });
}
const SCREEN = { level: 6, memLevel: 8 };
const CHUNK_BYTES = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

async function squeeze(rgba, width, height) {
  // Screen every form x filter choice at level 6; keep each form's best, so
  // the runner-up form can be brute-forced too (its brute variant can beat
  // the winner's at the final level).
  const perForm = [];
  for (const form of formsOf(rgba)) {
    let formBest = null;
    const choices = form.ct === 3 ? [0, 'minsum'] : [0, 1, 2, 4, 'minsum', 'pairs'];
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(data, SCREEN);
      const bytes = z.length + CHUNK_BYTES(form);
      if (formBest === null || bytes < formBest.bytes) formBest = { form, choice, data, bytes };
    }
    perForm.push(formBest);
  }
  perForm.sort((a, b) => a.bytes - b.bytes);
  // Brute-force the best two forms' rows: further candidates, judged the
  // same way as the screened ones (by their final stream, not by screening).
  const candidates = [];
  const seen = [];
  const addCandidate = (form, data, tag) => {
    if (seen.some((d) => d.length === data.length && d.every((v, i) => v === data[i]))) return;
    seen.push(data);
    candidates.push({ form, data, tag });
  };
  for (const [k, fb] of perForm.slice(0, 2).entries()) {
    addCandidate(fb.form, fb.data, String(fb.choice));
    // Brute-force only the leading form's rows: the runner-up's brute
    // variant never won in testing, and each brute pass costs seconds.
    if (k === 0) addCandidate(fb.form, filtered(fb.form.samples, width, height, fb.form.bpp, 'brute'), 'brute');
  }
  // Final write: each candidate as one level 9 stream (comparing totals, the
  // stream plus its form's PLTE / tRNS chunk bytes: a palette's IDAT alone
  // can look smaller than a grey stream it does not beat once its palette
  // is counted), then the best candidate again at level 6, with the filtered
  // strategy, and chunked at three sizes. Smallest total kept.
  let winner = null;
  const totalOf = (c) => c.z.length + CHUNK_BYTES(c.form);
  for (const cand of candidates) {
    const z = deflateSync(cand.data, { level: 9, memLevel: 9 });
    const c = { ...cand, z };
    if (winner === null || totalOf(c) < totalOf(winner)) winner = c;
  }
  const stride = winner.data.length / height;
  const trials = [
    deflateSync(winner.data, { level: 6, memLevel: 8 }),
    deflateSync(winner.data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED }),
    await chunkedZlib(winner.data, 131072, stride),
    await chunkedZlib(winner.data, 262144, stride),
    await chunkedZlib(winner.data, 524288, stride),
    await chunkedZlib(winner.data, 262144, stride, constants.Z_FILTERED),
  ];
  for (const z of trials) {
    if (z.length < winner.z.length) winner = { ...winner, z };
  }
  const bestForm = winner.form;
  const idat = winner.z;
  if (process.env.MAKEFUN_DEBUG) {
    console.error(`ct=${bestForm.ct} tag=${winner.tag} idat=${idat.length} total=${idat.length + CHUNK_BYTES(bestForm)}`);
  }
  const chunks = [['IHDR', ihdrOf(width, height, bestForm.ct)]];
  if (bestForm.plte !== null) chunks.push(['PLTE', bestForm.plte]);
  if (bestForm.trns !== null) chunks.push(['tRNS', bestForm.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------------------
// Driver: one run over the whole set, /input/<id>/image.png -> /output/<id>/.
// ---------------------------------------------------------------------------
for (const id of readdirSync(INPUT).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), await squeeze(rgba, width, height));
}
