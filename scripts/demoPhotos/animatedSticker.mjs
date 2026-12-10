/**
 * Writes the demo's animated sticker (since 2026-12-10): `sticker-sun-motion.tgs`, a Lottie animation gzipped as
 * Telegram keeps one, of a sun that bounces and squashes as it lands, and `sticker-sun.webp`, its first frame, the
 * still an imported one is saved with. The dev server serves both as the demo's photos are (vite.config.ts). Needs
 * ffmpeg and cwebp; run `node scripts/demoPhotos/animatedSticker.mjs` from the project folder.
 */
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const here = new URL('.', import.meta.url).pathname;
const still = (k) => ({ a: 0, k });
const ease = { i: { x: [0.4], y: [1] }, o: { x: [0.6], y: [0] } };
// Up at frame 0, down at 30 (squashed as it lands), up again at 60.
const moves = (top, bottom) => ({ a: 1, k: [{ t: 0, s: top, ...ease }, { t: 30, s: bottom, ...ease }, { t: 60, s: top }] });
const sun = {
  ddd: 0, ind: 1, ty: 4, nm: 'sun', sr: 1, ao: 0, ip: 0, op: 60, st: 0, bm: 0,
  ks: { o: still(100), r: still(0), a: still([0, 0, 0]), p: moves([256, 170, 0], [256, 350, 0]), s: moves([100, 100, 100], [118, 84, 100]) },
  shapes: [
    {
      ty: 'gr', nm: 'face',
      it: [
        { ty: 'el', d: 1, nm: 'disc', s: still([240, 240]), p: still([0, 0]) },
        { ty: 'st', nm: 'rim', c: still([0.93, 0.47, 0.08, 1]), o: still(100), w: still(14), lc: 2, lj: 2 },
        { ty: 'fl', nm: 'fill', c: still([1, 0.76, 0.18, 1]), o: still(100), r: 1 },
        { ty: 'tr', p: still([0, 0]), a: still([0, 0]), s: still([100, 100]), r: still(0), o: still(100), sk: still(0), sa: still(0) },
      ],
    },
  ],
};
const animation = { v: '5.5.2', fr: 60, ip: 0, op: 60, w: 512, h: 512, nm: 'sun', ddd: 0, assets: [], tgs: 1, layers: [sun] };
writeFileSync(`${here}sticker-sun-motion.tgs`, gzipSync(JSON.stringify(animation)));

// The first frame: the sun up top, at 170, 240 across with a 14 wide rim, on a clear background.
const inside = 'lt(hypot(X-256,Y-170),113)';
const ring = 'lt(hypot(X-256,Y-170),127)';
execFileSync('ffmpeg', [
  '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=512x512,format=rgba', '-frames:v', '1', '-vf',
  `geq=r='if(${inside},255,237)':g='if(${inside},194,120)':b='if(${inside},46,20)':a='255*${ring}'`,
  `${here}sticker-sun.png`,
]);
execFileSync('cwebp', ['-quiet', '-q', '90', '-alpha_q', '100', `${here}sticker-sun.png`, '-o', `${here}sticker-sun.webp`]);
rmSync(`${here}sticker-sun.png`);
