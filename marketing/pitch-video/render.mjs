// Renders pitch.html to an MP4 (1920x1080, 30 fps) with the music track.
//   node render.mjs video [out.mp4] [ctaUrl]     full video
//   node render.mjs stills <dir> t1 t2 ...       PNG frames at chosen seconds (for checking)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { launch } from './cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');                 // Desktop\Swift Cipher
const APP = path.join(ROOT, 'src', 'renderer');
const FFMPEG = path.join(ROOT, 'bin', 'ffmpeg.exe');
const FPS = 30, DURATION = 72;

// The real app window, with a demo stand-in for its main process.
function stagePage() {
  return fs.readFileSync(path.join(APP, 'index.html'), 'utf8')
    .replace(/<meta http-equiv="Content-Security-Policy"[\s\S]*?>/, '')
    .replace('href="styles.css"', 'href="/app/styles.css"')
    .replace('<script src="app.js"></script>',
      '<style>*,*::before,*::after{transition:none!important;animation:none!important}html{overflow:hidden}</style>' +
      '<script src="/video/stub.js"></script><script src="/app/app.js"></script>');
}
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const u = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (u === '/stage/app.html') { res.writeHead(200, { 'Content-Type': TYPES['.html'] }); return res.end(stagePage()); }
  let file = null;
  if (u.startsWith('/video/')) file = path.join(HERE, u.slice(7));
  else if (u.startsWith('/app/')) file = path.join(APP, u.slice(5));
  if (!file || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const [mode, arg1, ...rest] = process.argv.slice(2);
const b = await launch({ width: 1920, height: 1080 });
await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
const cta = mode === 'video' ? rest[0] : '';
await b.open(`${base}/video/pitch.html${cta ? '?url=' + encodeURIComponent(cta) : ''}`);
await b.eval('window.ready');
await new Promise((r) => setTimeout(r, 500));

if (mode === 'stills') {
  const dir = arg1; fs.mkdirSync(dir, { recursive: true });
  const times = rest.map(Number).sort((a, b2) => a - b2);
  let next = 0;
  for (let f = 0; f <= DURATION * 10 && next < times.length; f++) {     // step 0.1 s so timeline actions run in order
    const t = f / 10;
    if (t + 1e-9 >= times[next]) {
      await b.eval(`renderAt(${times[next]})`);
      await new Promise((r) => setTimeout(r, 60));
      fs.writeFileSync(path.join(dir, `t${String(times[next]).replace('.', '_')}.png`), await b.shot({ format: 'png' }));
      next++;
    } else await b.eval(`renderAt(${t})`);
  }
} else {
  const out = arg1 || path.join(HERE, 'Swift Cipher pitch video.mp4');
  const music = path.join(HERE, 'music.wav');
  const args = ['-y', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-'];
  if (fs.existsSync(music)) args.push('-i', music);
  args.push('-c:v', 'libx264', '-preset', 'medium', '-crf', '17', '-pix_fmt', 'yuv420p', '-r', String(FPS));
  if (fs.existsSync(music)) args.push('-c:a', 'aac', '-b:a', '192k', '-shortest');
  args.push('-movflags', '+faststart', out);
  const ff = spawn(FFMPEG, args, { stdio: ['pipe', 'ignore', 'pipe'] });
  let ffErr = ''; ff.stderr.on('data', (d) => { ffErr = (ffErr + d).slice(-4000); });
  const total = DURATION * FPS;
  const started = Date.now();
  for (let f = 0; f < total; f++) {
    await b.eval(`renderAt(${f / FPS})`);
    const jpg = await b.shot({ format: 'jpeg', quality: 94 });
    if (!ff.stdin.write(jpg)) await new Promise((r) => ff.stdin.once('drain', r));
    if (f % 150 === 0) console.log(`frame ${f}/${total}  ${((Date.now() - started) / 1000).toFixed(0)}s`);
  }
  ff.stdin.end();
  const code = await new Promise((r) => ff.on('close', r));
  console.log(code === 0 ? `saved ${out}` : `ffmpeg failed (${code})\n${ffErr}`);
}
await b.close();
server.close();
