/**
 * Writes the demo's sticker (`sticker-peak.webp`), a mountain under the sun on a clear background, as Telegram's
 * stickers are WebP with clear around them; the dev server serves it as the demo's photos are (vite.config.ts). Needs
 * ffmpeg and cwebp; run `node scripts/demoPhotos/sticker.mjs` from the project folder.
 */
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';

const here = new URL('.', import.meta.url).pathname;
const sun = "lt(hypot(X-188,Y-74),42)";
const peak = "lte(abs(X-112),(Y-52)*0.62)*lte(Y,232)*gte(Y,52)";
const snow = `${peak}*lt(Y,104)`;
const edge = `lte(abs(X-112),(Y-52)*0.62+7)*lte(Y,239)*gte(Y,44)`;
execFileSync('ffmpeg', [
  '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x256,format=rgba', '-frames:v', '1', '-vf',
  `geq=r='if(${snow},250,if(${peak},62,if(${sun},250,255)))':g='if(${snow},250,if(${peak},140,if(${sun},176,255)))':b='if(${snow},250,if(${peak},96,if(${sun},50,255)))':a='255*gt(${edge}+${sun},0)'`,
  `${here}sticker-peak.png`,
]);
execFileSync('cwebp', ['-quiet', '-q', '90', '-alpha_q', '100', `${here}sticker-peak.png`, '-o', `${here}sticker-peak.webp`]);
rmSync(`${here}sticker-peak.png`);
