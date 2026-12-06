// Records a short canvas video in each format the replay recorder uses, finishes it with src/client/video-fix.ts,
// and prints what ffprobe reads from both copies. Usage: npx tsx tools/video-check.ts [out folder] [seconds]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { finishVideoFile } from '../src/client/video-fix.ts';

const out = path.resolve(process.argv[2] ?? 'out/video-check');
const seconds = Number(process.argv[3] ?? 4);
const TYPES = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/webm;codecs=vp9,opus'];
fs.mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage();
await page.setContent('<!DOCTYPE html><html><body></body></html>');

// A string rather than a function, because tsx adds helper calls to functions that the page does not have.
const RECORD = `async ([t, ms]) => {
  if (!MediaRecorder.isTypeSupported(t)) return null;
  const c = document.createElement('canvas');
  c.width = 320;
  c.height = 180;
  const g = c.getContext('2d');
  let n = 0;
  function draw() {
    g.fillStyle = 'hsl(' + ((n++ * 12) % 360) + ' 80% 50%)';
    g.fillRect(0, 0, 320, 180);
  }
  draw();
  const timer = setInterval(draw, 33);
  const ac = new AudioContext();
  const osc = ac.createOscillator();
  const dest = ac.createMediaStreamDestination();
  osc.connect(dest);
  osc.start();
  const tracks = [...c.captureStream(30).getVideoTracks(), ...dest.stream.getAudioTracks()];
  const r = new MediaRecorder(new MediaStream(tracks), { mimeType: t, videoBitsPerSecond: 500000, audioBitsPerSecond: 64000 });
  const chunks = [];
  r.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  const stopped = new Promise((done) => (r.onstop = done));
  r.start(1000);
  await new Promise((done) => setTimeout(done, ms));
  r.stop();
  await stopped;
  clearInterval(timer);
  osc.stop();
  await ac.close();
  const buf = new Uint8Array(await new Blob(chunks).arrayBuffer());
  let s = '';
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { frames: n, b64: btoa(s) };
}`;

for (const type of TYPES) {
  const res = (await page.evaluate(`(${RECORD})(${JSON.stringify([type, seconds * 1000])})`)) as { frames: number; b64: string } | null;
  const ext = type.startsWith('video/mp4') ? 'mp4' : 'webm';
  if (!res) {
    console.log(`${ext}: not supported by this browser`);
    continue;
  }
  const raw = new Uint8Array(Buffer.from(res.b64, 'base64'));
  const rawFile = path.join(out, `raw.${ext}`);
  fs.writeFileSync(rawFile, raw);
  const fixed = Buffer.concat(finishVideoFile(raw, ext, 30));
  const fixedFile = path.join(out, `fixed.${ext}`);
  fs.writeFileSync(fixedFile, fixed);
  console.log(`${ext}: ${res.frames} frames drawn, raw ${raw.length} bytes, fixed ${fixed.length} bytes`);
  for (const f of [rawFile, fixedFile]) console.log(`  ${path.basename(f)}: ${probe(f)}`);
}
await browser.close();

/** Duration, frame rate and decode errors as ffprobe and ffmpeg report them, or a note when they are missing. */
function probe(file: string): string {
  try {
    const json = JSON.parse(
      execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,r_frame_rate,avg_frame_rate,duration', '-of', 'json', file], { encoding: 'utf8' }),
    );
    const streams = (json.streams ?? []).map((s: Record<string, string>, i: number) => {
      const times = execFileSync('ffprobe', ['-v', 'error', '-select_streams', String(i), '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file], { encoding: 'utf8' })
        .split(/\s+/)
        .filter(Boolean)
        .map(Number);
      return `${s.codec_type} rate ${s.r_frame_rate} packets ${times.length} last ${Math.max(...times).toFixed(4)}`;
    });
    // The null output's complaint about frames closer together than the frame rate comes from its own timing rather than from the file.
    const errors = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-fps_mode', 'passthrough', '-f', 'null', '-'], { encoding: 'utf8' })
      .stderr.split('\n')
      .filter((l) => l.trim() && !l.includes('non monotonically increasing dts'))
      .join('\n');
    return `duration ${json.format?.duration ?? 'none'}; ${streams.join('; ')}${errors ? `; decode errors: ${errors.slice(0, 200)}` : ''}`;
  } catch (e) {
    return `ffprobe failed: ${(e as Error).message.slice(0, 200)}`;
  }
}
