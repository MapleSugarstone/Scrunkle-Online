// Rewrites a recorded video so that players and file browsers can read its length, frame rate and seek points.
// The browser's recorder writes WebM with no duration or index, and MP4 as fragments whose header gives a length of 0.

/**
 * The finished file as parts to join in order. Unchanged media data is shared with `data` rather than copied.
 * A file this cannot read comes back as recorded.
 */
export function finishVideoFile(data: Uint8Array, ext: 'mp4' | 'webm', fps: number): Uint8Array[] {
  try {
    return ext === 'webm' ? finishWebm(data, fps) : finishMp4(data);
  } catch (e) {
    console.warn('The video is saved as recorded:', e);
    return [data];
  }
}

// ---------------------------------------------------------------- shared writing helpers

type Bytes = Uint8Array | number[];

function concat(parts: Bytes[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** `value` as `width` big-endian bytes. */
function uint(value: number, width: number): number[] {
  const out = new Array<number>(width);
  let v = value;
  for (let i = width - 1; i >= 0; i--) {
    out[i] = v % 256;
    v = Math.floor(v / 256);
  }
  return out;
}

// ---------------------------------------------------------------- WebM

const EBML_HEADER = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const SEEK_HEAD = 0x114d9b74;
const SEEK = 0x4dbb;
const SEEK_ID = 0x53ab;
const SEEK_POSITION = 0x53ac;
const INFO = 0x1549a966;
const TIMECODE_SCALE = 0x2ad7b1;
const DURATION = 0x4489;
const TRACKS = 0x1654ae6b;
const TRACK_ENTRY = 0xae;
const TRACK_NUMBER = 0xd7;
const TRACK_TYPE = 0x83;
const DEFAULT_DURATION = 0x23e383;
const CLUSTER = 0x1f43b675;
const TIMECODE = 0xe7;
const SIMPLE_BLOCK = 0xa3;
const BLOCK_GROUP = 0xa0;
const BLOCK = 0xa1;
const REFERENCE_BLOCK = 0xfb;
const CUES = 0x1c53bb6b;
const CUE_POINT = 0xbb;
const CUE_TIME = 0xb3;
const CUE_TRACK_POSITIONS = 0xb7;
const CUE_TRACK = 0xf7;
const CUE_CLUSTER_POSITION = 0xf1;
const VOID = 0xec;
const CRC32 = 0xbf;
/** Elements a cluster can hold. Any other ID ends a cluster whose size is unknown. */
const CLUSTER_CHILDREN = new Set([TIMECODE, SIMPLE_BLOCK, BLOCK_GROUP, 0xa7, 0xab, 0xa8, VOID, CRC32]);

interface Element {
  id: number;
  start: number;
  dataStart: number;
  end: number;
}

function readId(b: Uint8Array, p: number): [id: number, length: number] {
  const first = b[p];
  const len = first >= 0x80 ? 1 : first >= 0x40 ? 2 : first >= 0x20 ? 3 : first >= 0x10 ? 4 : 0;
  if (!len || p + len > b.length) throw new Error(`no element ID at byte ${p}`);
  let id = 0;
  for (let i = 0; i < len; i++) id = id * 256 + b[p + i];
  return [id, len];
}

/** A variable-length size or track number. `unknown` is true for the all-ones value a recorder writes before it knows a size. */
function readVint(b: Uint8Array, p: number): [value: number, length: number, unknown: boolean] {
  const first = b[p];
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8 || p + len > b.length) throw new Error(`no size at byte ${p}`);
  let v = first & (0xff >> len);
  let ones = v === 0xff >> len;
  for (let i = 1; i < len; i++) {
    v = v * 256 + b[p + i];
    if (b[p + i] !== 0xff) ones = false;
  }
  return [v, len, ones];
}

/** The complete elements between `start` and `end`. A segment of unknown size runs to `end`, and a cluster of unknown size runs to its last block. */
function elements(b: Uint8Array, start: number, end: number): Element[] {
  const out: Element[] = [];
  let p = start;
  while (p < end) {
    const [id, idLen] = readId(b, p);
    const [size, sizeLen, unknown] = readVint(b, p + idLen);
    const dataStart = p + idLen + sizeLen;
    let elEnd: number;
    if (!unknown) elEnd = dataStart + size;
    else if (id === SEGMENT) elEnd = end;
    else if (id === CLUSTER) elEnd = clusterEnd(b, dataStart, end);
    else throw new Error(`element ${id.toString(16)} has no size`);
    // A recording cut short leaves its last element incomplete.
    if (elEnd > end) break;
    out.push({ id, start: p, dataStart, end: elEnd });
    p = elEnd;
  }
  return out;
}

function clusterEnd(b: Uint8Array, start: number, end: number): number {
  let p = start;
  while (p < end) {
    const [id, idLen] = readId(b, p);
    if (!CLUSTER_CHILDREN.has(id)) return p;
    const [size, sizeLen] = readVint(b, p + idLen);
    const next = p + idLen + sizeLen + size;
    if (next > end) return p;
    p = next;
  }
  return p;
}

function readUint(b: Uint8Array, e: Element): number {
  let v = 0;
  for (let p = e.dataStart; p < e.end; p++) v = v * 256 + b[p];
  return v;
}

function idBytes(id: number): number[] {
  const out: number[] = [];
  for (let v = id; v > 0; v = Math.floor(v / 256)) out.unshift(v % 256);
  return out;
}

/** A size as a variable-length integer of `width` bytes, or the shortest that holds it. */
function sizeBytes(size: number, width = 0): number[] {
  let len = width;
  if (!len) {
    len = 1;
    while (size >= 2 ** (7 * len) - 1) len++;
  }
  const out = uint(size, len);
  out[0] |= 0x80 >> (len - 1);
  return out;
}

function ebml(id: number, body: Bytes[], sizeWidth = 0): Uint8Array {
  const data = concat(body);
  return concat([idBytes(id), sizeBytes(data.length, sizeWidth), data]);
}

/** An unsigned integer element. A fixed width keeps an element's length the same whatever value it later gets. */
function ebmlUint(id: number, value: number, width = 0): Uint8Array {
  let w = width;
  if (!w) {
    w = 1;
    while (value >= 2 ** (8 * w)) w++;
  }
  return ebml(id, [uint(value, w)]);
}

function ebmlFloat(id: number, value: number): Uint8Array {
  const data = new Uint8Array(8);
  new DataView(data.buffer).setFloat64(0, value);
  return ebml(id, [data]);
}

function finishWebm(b: Uint8Array, fps: number): Uint8Array[] {
  const top = elements(b, 0, b.length);
  const header = top.find((e) => e.id === EBML_HEADER);
  const segment = top.find((e) => e.id === SEGMENT);
  if (!header || !segment) throw new Error('no WebM segment');
  const level1 = elements(b, segment.dataStart, segment.end);
  const info = level1.find((e) => e.id === INFO);
  const tracks = level1.find((e) => e.id === TRACKS);
  const clusters = level1.filter((e) => e.id === CLUSTER);
  if (!info || !tracks || !clusters.length) throw new Error('the WebM has no info, tracks or clusters');
  const rest = level1.filter((e) => ![SEEK_HEAD, INFO, TRACKS, CLUSTER, CUES, VOID, CRC32].includes(e.id));

  const infoKids = elements(b, info.dataStart, info.end);
  const scaleEl = infoKids.find((e) => e.id === TIMECODE_SCALE);
  const nsPerTick = scaleEl ? readUint(b, scaleEl) : 1_000_000;

  // The video track gets a frame duration, which is how players read the frame rate.
  let videoTrack = 0;
  const entries = elements(b, tracks.dataStart, tracks.end).filter((e) => e.id === TRACK_ENTRY);
  const newEntries = entries.map((entry) => {
    const kids = elements(b, entry.dataStart, entry.end).filter((k) => k.id !== CRC32);
    const type = kids.find((k) => k.id === TRACK_TYPE);
    const num = kids.find((k) => k.id === TRACK_NUMBER);
    const body: Bytes[] = kids.map((k) => b.subarray(k.start, k.end));
    if (type && readUint(b, type) === 1) {
      if (num && !videoTrack) videoTrack = readUint(b, num);
      if (!kids.some((k) => k.id === DEFAULT_DURATION)) body.push(ebmlUint(DEFAULT_DURATION, Math.round(1e9 / fps)));
    }
    return ebml(TRACK_ENTRY, body);
  });
  const newTracks = ebml(TRACKS, newEntries);

  // Block times give the duration, and each cluster's first video key frame becomes a seek point.
  const spans = new Map<number, { first: number; last: number; count: number }>();
  const cues: { time: number; cluster: number }[] = [];
  const contentEnds: number[] = [];
  clusters.forEach((cluster, ci) => {
    const kids = elements(b, cluster.dataStart, cluster.end);
    contentEnds.push(kids.length ? kids[kids.length - 1].end : cluster.dataStart);
    const tc = kids.find((k) => k.id === TIMECODE);
    const base = tc ? readUint(b, tc) : 0;
    let cued = false;
    for (const k of kids) {
      let block = k;
      let key = false;
      if (k.id === SIMPLE_BLOCK) key = (b[blockFlagsAt(b, k)] & 0x80) !== 0;
      else if (k.id === BLOCK_GROUP) {
        const inner = elements(b, k.dataStart, k.end);
        const found = inner.find((e) => e.id === BLOCK);
        if (!found) continue;
        block = found;
        key = !inner.some((e) => e.id === REFERENCE_BLOCK);
      } else continue;
      const [track, trackLen] = readVint(b, block.dataStart);
      const rel = ((b[block.dataStart + trackLen] << 24) >> 16) | b[block.dataStart + trackLen + 1];
      const time = base + rel;
      const s = spans.get(track);
      if (!s) spans.set(track, { first: time, last: time, count: 1 });
      else {
        s.first = Math.min(s.first, time);
        s.last = Math.max(s.last, time);
        s.count++;
      }
      if (!cued && key && (track === videoTrack || !videoTrack)) {
        cues.push({ time, cluster: ci });
        cued = true;
      }
    }
  });
  let duration = 0;
  for (const s of spans.values()) duration = Math.max(duration, s.last + (s.count > 1 ? (s.last - s.first) / (s.count - 1) : 0));

  const infoBody: Bytes[] = infoKids.filter((k) => k.id !== DURATION && k.id !== CRC32).map((k) => b.subarray(k.start, k.end));
  infoBody.push(ebmlFloat(DURATION, duration));
  const newInfo = ebml(INFO, infoBody);

  // Positions count from the start of the segment's data. Fixed-width numbers keep every length independent of them.
  const cueTrack = videoTrack || 1;
  const buildCues = (pos: number[]) =>
    ebml(
      CUES,
      cues.map((c) => ebml(CUE_POINT, [ebmlUint(CUE_TIME, c.time, 8), ebml(CUE_TRACK_POSITIONS, [ebmlUint(CUE_TRACK, cueTrack), ebmlUint(CUE_CLUSTER_POSITION, pos[c.cluster], 8)])])),
    );
  const buildSeekHead = (infoAt: number, tracksAt: number, cuesAt: number) =>
    ebml(
      SEEK_HEAD,
      [
        [INFO, infoAt],
        [TRACKS, tracksAt],
        [CUES, cuesAt],
      ].map(([id, at]) => ebml(SEEK, [ebml(SEEK_ID, [idBytes(id)]), ebmlUint(SEEK_POSITION, at, 8)])),
    );
  const seekLen = buildSeekHead(0, 0, 0).length;
  const cuesLen = buildCues(clusters.map(() => 0)).length;
  const infoAt = seekLen;
  const tracksAt = infoAt + newInfo.length;
  const cuesAt = tracksAt + newTracks.length;
  const clusterAt: number[] = [];
  let at = cuesAt + cuesLen;
  const clusterParts: Uint8Array[] = [];
  clusters.forEach((c, i) => {
    clusterAt.push(at);
    const content = b.subarray(c.dataStart, contentEnds[i]);
    const head = new Uint8Array([...idBytes(CLUSTER), ...sizeBytes(content.length, 8)]);
    clusterParts.push(head, content);
    at += head.length + content.length;
  });
  const restParts = rest.map((e) => b.subarray(e.start, e.end));
  for (const r of restParts) at += r.length;

  const body = [buildSeekHead(infoAt, tracksAt, cuesAt), newInfo, newTracks, buildCues(clusterAt)];
  const segmentHead = new Uint8Array([...idBytes(SEGMENT), ...sizeBytes(at, 8)]);
  return [b.subarray(header.start, header.end), segmentHead, ...body, ...clusterParts, ...restParts];
}

/** Where a simple block's flags byte is: after its track number and its 2-byte time. */
function blockFlagsAt(b: Uint8Array, e: Element): number {
  const [, trackLen] = readVint(b, e.dataStart);
  return e.dataStart + trackLen + 2;
}

// ---------------------------------------------------------------- MP4

interface Box {
  type: string;
  start: number;
  /** Where the box's contents start, after its size and type. */
  data: number;
  end: number;
}

interface Sample {
  pos: number;
  size: number;
  duration: number;
  flags: number;
  cto: number;
}

interface Track {
  id: number;
  trak: Box;
  scale: number;
  video: boolean;
  defaults: { duration: number; size: number; flags: number };
  samples: Sample[];
  /** The decode time of the first sample, in the track's time scale. */
  startTime: number;
  /** The decode time after the last sample so far. */
  nextTime: number;
}

/** A run of one track's samples that sit together in the file. */
interface Chunk {
  track: Track;
  start: number;
  end: number;
  count: number;
}

const NON_SYNC = 0x10000;

function mp4Boxes(b: Uint8Array, dv: DataView, start: number, end: number): Box[] {
  const out: Box[] = [];
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p);
    let head = 8;
    if (size === 1) {
      size = Number(dv.getBigUint64(p + 8));
      head = 16;
    } else if (size === 0) size = end - p;
    if (size < head || p + size > end) throw new Error(`box at byte ${p} runs past its parent`);
    out.push({ type: String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]), start: p, data: p + head, end: p + size });
    p += size;
  }
  return out;
}

function box(type: string, ...body: Bytes[]): Uint8Array {
  const data = concat(body);
  return concat([uint(data.length + 8, 4), [...type].map((c) => c.charCodeAt(0)), data]);
}

/** A full box: version and flags, then the contents. */
function fullBox(type: string, version: number, flags: number, ...body: Bytes[]): Uint8Array {
  return box(type, [version, ...uint(flags, 3)], ...body);
}

function finishMp4(b: Uint8Array): Uint8Array[] {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const top = mp4Boxes(b, dv, 0, b.length);
  const ftyp = top.find((x) => x.type === 'ftyp');
  const moov = top.find((x) => x.type === 'moov');
  if (!ftyp || !moov) throw new Error('no MP4 header');
  const kids = (x: Box) => mp4Boxes(b, dv, x.data, x.end);
  const child = (x: Box, type: string) => {
    const found = kids(x).find((k) => k.type === type);
    if (!found) throw new Error(`no ${type} box`);
    return found;
  };
  const moovKids = kids(moov);
  if (!moovKids.some((k) => k.type === 'mvex')) throw new Error('the MP4 is not fragmented');
  const mvhd = child(moov, 'mvhd');
  const movieScale = dv.getUint32(mvhd.data + (b[mvhd.data] === 1 ? 20 : 12));

  const trex = new Map<number, Track['defaults']>();
  for (const t of kids(child(moov, 'mvex')).filter((k) => k.type === 'trex')) {
    trex.set(dv.getUint32(t.data + 4), { duration: dv.getUint32(t.data + 12), size: dv.getUint32(t.data + 16), flags: dv.getUint32(t.data + 20) });
  }
  const tracks = moovKids
    .filter((k) => k.type === 'trak')
    .map((trak): Track => {
      const tkhd = child(trak, 'tkhd');
      const id = dv.getUint32(tkhd.data + (b[tkhd.data] === 1 ? 20 : 12));
      const mdia = child(trak, 'mdia');
      const mdhd = child(mdia, 'mdhd');
      const hdlr = child(mdia, 'hdlr');
      return {
        id,
        trak,
        scale: dv.getUint32(mdhd.data + (b[mdhd.data] === 1 ? 20 : 12)),
        video: String.fromCharCode(...b.subarray(hdlr.data + 8, hdlr.data + 12)) === 'vide',
        defaults: trex.get(id) ?? { duration: 0, size: 0, flags: 0 },
        samples: [],
        startTime: -1,
        nextTime: 0,
      };
    });

  const chunks: Chunk[] = [];
  for (const moof of top.filter((x) => x.type === 'moof')) {
    let prevEnd = moof.start;
    for (const traf of kids(moof).filter((k) => k.type === 'traf')) {
      const trafKids = kids(traf);
      const tfhd = trafKids.find((k) => k.type === 'tfhd');
      if (!tfhd) throw new Error('no tfhd box');
      const tf = dv.getUint32(tfhd.data) & 0xffffff;
      const track = tracks.find((t) => t.id === dv.getUint32(tfhd.data + 4));
      if (!track) throw new Error('a fragment names an unknown track');
      let q = tfhd.data + 8;
      let base = tf & 0x20000 ? moof.start : prevEnd;
      if (tf & 0x1) {
        base = Number(dv.getBigUint64(q));
        q += 8;
      }
      if (tf & 0x2) q += 4;
      let defDuration = track.defaults.duration;
      let defSize = track.defaults.size;
      let defFlags = track.defaults.flags;
      if (tf & 0x8) defDuration = dv.getUint32((q += 4) - 4);
      if (tf & 0x10) defSize = dv.getUint32((q += 4) - 4);
      if (tf & 0x20) defFlags = dv.getUint32((q += 4) - 4);
      const tfdt = trafKids.find((k) => k.type === 'tfdt');
      if (tfdt) {
        const time = b[tfdt.data] === 1 ? Number(dv.getBigUint64(tfdt.data + 4)) : dv.getUint32(tfdt.data + 4);
        if (track.startTime < 0) {
          track.startTime = time;
          track.nextTime = time;
        } else if (time !== track.nextTime && track.samples.length) {
          // The sample table has only durations, so a fragment that starts after or before the end of the last one
          // lengthens or shortens the sample before it.
          const last = track.samples[track.samples.length - 1];
          const fixed = last.duration + time - track.nextTime;
          if (fixed > 0) {
            last.duration = fixed;
            track.nextTime = time;
          }
        }
      }
      if (track.startTime < 0) track.startTime = 0;
      let pos = base;
      for (const trun of trafKids.filter((k) => k.type === 'trun')) {
        const version = b[trun.data];
        const rf = dv.getUint32(trun.data) & 0xffffff;
        const count = dv.getUint32(trun.data + 4);
        let r = trun.data + 8;
        if (rf & 0x1) {
          pos = base + dv.getInt32(r);
          r += 4;
        }
        let firstFlags = -1;
        if (rf & 0x4) firstFlags = dv.getUint32((r += 4) - 4);
        const chunkStart = pos;
        for (let i = 0; i < count; i++) {
          const duration = rf & 0x100 ? dv.getUint32((r += 4) - 4) : defDuration;
          const size = rf & 0x200 ? dv.getUint32((r += 4) - 4) : defSize;
          let flags = i === 0 && firstFlags >= 0 ? firstFlags : defFlags;
          if (rf & 0x400) flags = dv.getUint32((r += 4) - 4);
          let cto = 0;
          if (rf & 0x800) cto = version === 1 ? dv.getInt32((r += 4) - 4) : dv.getUint32((r += 4) - 4);
          if (pos + size > b.length) throw new Error('a sample runs past the end of the file');
          track.samples.push({ pos, size, duration, flags, cto });
          track.nextTime += duration;
          pos += size;
        }
        if (count) chunks.push({ track, start: chunkStart, end: pos, count });
      }
      prevEnd = pos;
    }
  }
  if (!chunks.length) throw new Error('the MP4 has no samples');

  const mediaDuration = (t: Track) => t.samples.reduce((n, s) => n + s.duration, 0);
  const toMovie = (t: Track, v: number) => Math.round((v * movieScale) / t.scale);
  const trackDuration = (t: Track) => toMovie(t, t.startTime + mediaDuration(t));
  const movieDuration = Math.max(...tracks.map(trackDuration));

  const chunkIndex = new Map<Track, number[]>();
  chunks.forEach((c, i) => {
    if (!chunkIndex.has(c.track)) chunkIndex.set(c.track, []);
    chunkIndex.get(c.track)!.push(i);
  });

  const buildMoov = (chunkOffsets: number[]): Uint8Array => {
    const traks = tracks.filter((t) => t.samples.length).map((t) => buildTrak(b, t, kids, child, chunks, chunkIndex.get(t) ?? [], chunkOffsets, toMovie(t, mediaDuration(t)), trackDuration(t), movieScale));
    const others = moovKids.filter((k) => !['mvhd', 'trak', 'mvex'].includes(k.type)).map((k) => b.subarray(k.start, k.end));
    return box('moov', withDuration(b, mvhd, 'mvhd', movieDuration), ...traks, ...others);
  };
  const payload = chunks.reduce((n, c) => n + (c.end - c.start), 0);
  const mdatHead = payload + 8 > 0xffffffff ? [...uint(1, 4), 0x6d, 0x64, 0x61, 0x74, ...uint(payload + 16, 8)] : [...uint(payload + 8, 4), 0x6d, 0x64, 0x61, 0x74];
  const ftypBytes = b.subarray(ftyp.start, ftyp.end);
  const moovLen = buildMoov(chunks.map(() => 0)).length;
  let at = ftypBytes.length + moovLen + mdatHead.length;
  const offsets = chunks.map((c) => {
    const o = at;
    at += c.end - c.start;
    return o;
  });
  const moovBytes = buildMoov(offsets);
  if (moovBytes.length !== moovLen) throw new Error('the header changed length');
  return [ftypBytes, moovBytes, new Uint8Array(mdatHead), ...chunks.map((c) => b.subarray(c.start, c.end))];
}

/** A copy of an mvhd, tkhd or mdhd box with its duration set. */
function withDuration(b: Uint8Array, x: Box, type: 'mvhd' | 'tkhd' | 'mdhd', duration: number): Uint8Array {
  const out = b.slice(x.start, x.end);
  const dv = new DataView(out.buffer);
  const data = x.data - x.start;
  const v1 = out[data] === 1;
  const at = data + (type === 'tkhd' ? (v1 ? 28 : 20) : v1 ? 24 : 16);
  if (v1) dv.setBigUint64(at, BigInt(duration));
  else dv.setUint32(at, Math.min(duration, 0xffffffff));
  return out;
}

function buildTrak(
  b: Uint8Array,
  t: Track,
  kids: (x: Box) => Box[],
  child: (x: Box, type: string) => Box,
  chunks: Chunk[],
  mine: number[],
  chunkOffsets: number[],
  mediaInMovie: number,
  trackDuration: number,
  movieScale: number,
): Uint8Array {
  const s = t.samples;
  const runs = (values: number[]) => {
    const out: [number, number][] = [];
    for (const v of values) {
      const last = out[out.length - 1];
      if (last && last[1] === v) last[0]++;
      else out.push([1, v]);
    }
    return out;
  };
  const stts = runs(s.map((x) => x.duration));
  const tables: Uint8Array[] = [fullBox('stts', 0, 0, uint(stts.length, 4), ...stts.map(([n, d]) => [...uint(n, 4), ...uint(d, 4)]))];
  const minCto = Math.min(...s.map((x) => x.cto));
  if (s.some((x) => x.cto !== 0)) {
    const ctts = runs(s.map((x) => x.cto));
    tables.push(fullBox('ctts', minCto < 0 ? 1 : 0, 0, uint(ctts.length, 4), ...ctts.map(([n, o]) => [...uint(n, 4), ...uint(o >>> 0, 4)])));
  }
  const sync = s.flatMap((x, i) => (x.flags & NON_SYNC ? [] : [i + 1]));
  if (sync.length < s.length) tables.push(fullBox('stss', 0, 0, uint(sync.length, 4), ...sync.map((i) => uint(i, 4))));
  const perChunk = runs(mine.map((ci) => chunks[ci].count));
  let first = 1;
  const stsc = perChunk.map(([n, count]) => {
    const entry = [...uint(first, 4), ...uint(count, 4), ...uint(1, 4)];
    first += n;
    return entry;
  });
  tables.push(fullBox('stsc', 0, 0, uint(stsc.length, 4), ...stsc));
  tables.push(fullBox('stsz', 0, 0, uint(0, 4), uint(s.length, 4), ...s.map((x) => uint(x.size, 4))));
  const big = mine.some((ci) => chunkOffsets[ci] > 0xffffffff);
  tables.push(fullBox(big ? 'co64' : 'stco', 0, 0, uint(mine.length, 4), ...mine.map((ci) => uint(chunkOffsets[ci], big ? 8 : 4))));

  const mdia = child(t.trak, 'mdia');
  const minf = child(mdia, 'minf');
  const stbl = child(minf, 'stbl');
  const stsd = child(stbl, 'stsd');
  const newStbl = box('stbl', b.subarray(stsd.start, stsd.end), ...tables);
  const newMinf = box('minf', ...kids(minf).map((k) => (k.type === 'stbl' ? newStbl : b.subarray(k.start, k.end))));
  const newMdia = box(
    'mdia',
    ...kids(mdia).map((k) => (k.type === 'mdhd' ? withDuration(b, k, 'mdhd', s.reduce((n, x) => n + x.duration, 0)) : k.type === 'minf' ? newMinf : b.subarray(k.start, k.end))),
  );
  const trakParts: Bytes[] = [];
  for (const k of kids(t.trak)) {
    if (k.type === 'tkhd') {
      trakParts.push(withDuration(b, k, 'tkhd', trackDuration));
      // A track that starts late, or whose first frame shows after its decode time, gets an edit list that keeps it in step.
      const delay = Math.round((t.startTime * movieScale) / t.scale);
      const mediaStart = Math.max(0, minCto);
      if (delay > 0 || mediaStart > 0) {
        const entries: number[][] = [];
        if (delay > 0) entries.push([...uint(delay, 4), ...uint(0xffffffff, 4), ...uint(0x10000, 4)]);
        entries.push([...uint(mediaInMovie, 4), ...uint(mediaStart, 4), ...uint(0x10000, 4)]);
        trakParts.push(box('edts', fullBox('elst', 0, 0, uint(entries.length, 4), ...entries)));
      }
    } else if (k.type === 'edts') continue;
    else if (k.type === 'mdia') trakParts.push(newMdia);
    else trakParts.push(b.subarray(k.start, k.end));
  }
  return box('trak', ...trakParts);
}
