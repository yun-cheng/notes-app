import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { demoEmbed } from './scripts/demoEmbed.mjs';

/**
 * Only in `npm run dev`, never in a build: /demo signs this browser in to the demo account that
 * `npm run demo` made on the local server, alongside any accounts it is already signed in to (/demo/sam to Sam's, the
 * other side of what it shares), and /api/demo-session/app signs in a native dev build, and the demo's photos and files are served from scripts/demoPhotos and
 * scripts/demoFiles.
 */
const API_PORT = Number(process.env.NOTES_API_PORT || 8788);
const WEB_PORT = Number(process.env.NOTES_WEB_PORT || 5191);
const DEMO_FILE_TYPES: Record<string, string> = { pdf: 'application/pdf', csv: 'text/csv', txt: 'text/plain', mp4: 'video/mp4', m4a: 'audio/mp4', jpg: 'image/jpeg' };

function demoSignIn(): Plugin {
  return {
    name: 'demo-sign-in',
    apply: 'serve',
    configureServer(server) {
      type Session = { token: string; user: { id: string } };
      const session = (who?: string) => {
        const file = '.wrangler/demo-session.json';
        const kept = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Session & { sam?: Session }) : null;
        return who === 'sam' ? (kept?.sam ?? null) : kept;
      };
      const who = (url: string | undefined) => (/(?:^\/sam\b|[?&]as=sam\b)/.test(url ?? '') ? 'sam' : undefined);
      /** The address of the demo account a request is from (Sam's, or the demo's own); null for any other account. */
      const demoEmail = ({ headers }: IncomingMessage) => {
        const account = String(headers['x-account'] ?? '');
        const token = (/(?:^|;\s*)session=([^;]*)/.exec(headers.cookie ?? '')?.[1] ?? '').split('.')[0];
        const isFrom = (demo: Session | null) => !!demo && (account ? account === demo.user.id : token === demo.token);
        return isFrom(session('sam')) ? 'sam@demo.local' : isFrom(session()) ? 'demo@demo.local' : null;
      };
      /** Sends a file as the API does: whole, or the range of it a player asks for. */
      const sendBytes = (req: IncomingMessage, res: ServerResponse, file: string) => {
        const bytes = readFileSync(file);
        res.setHeader('accept-ranges', 'bytes');
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
        if (!range || (!range[1] && !range[2])) return res.end(bytes);
        const start = range[1] ? Number(range[1]) : Math.max(0, bytes.length - Number(range[2]));
        const end = range[1] && range[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
        res.statusCode = 206;
        res.setHeader('content-range', `bytes ${start}-${end}/${bytes.length}`);
        return res.end(bytes.subarray(start, end + 1));
      };
      // A dev build of a native app signs in to the demo here (Use the demo account, on its sign-in screen, against a
      // local server): its own session, not the browser's, so signing out there leaves the browser signed in. Signing
      // out deletes it; it's made again the next time it's asked for.
      server.middlewares.use('/api/demo-session/app', async (req, res) => {
        const as = who(req.url);
        const demo = session(as);
        if (!demo || req.method !== 'POST') {
          res.statusCode = 404;
          res.end();
          return;
        }
        const token = `${demo.token}-app`;
        const me = () => fetch(`http://localhost:${API_PORT}/api/me`, { headers: { authorization: `Bearer ${token}` } });
        let reply = await me().catch(() => null);
        if (reply?.status === 401) {
          const hash = createHash('sha256').update(token).digest('base64url');
          const expires = Date.now() + 30 * 86_400_000;
          execFileSync('npx', ['wrangler', 'd1', 'execute', 'notes-app', '--local', '--command', `INSERT OR REPLACE INTO sessions (token_hash, user_id, expires_at) VALUES ('${hash}', '${demo.user.id}', ${expires})`], { stdio: 'ignore' });
          reply = await me().catch(() => null);
        }
        res.setHeader('content-type', 'application/json');
        if (!reply?.ok) {
          res.statusCode = 502;
          res.end(JSON.stringify({ error: 'Start the API (npm run dev:api) and run npm run demo first.' }));
          return;
        }
        res.end(JSON.stringify({ ...(await reply.json()), token }));
      });
      // Adds the demo account to the accounts this browser is signed in to, the way the API adds a sign-in, keeping
      // the others. Under /api, since the session cookie is only sent there.
      server.middlewares.use('/api/demo-session', (req, res) => {
        const demo = session(who(req.url));
        if (!demo || req.method !== 'POST') {
          res.statusCode = 404;
          res.end();
          return;
        }
        const current = /(?:^|;\s*)session=([^;]*)/.exec(req.headers.cookie ?? '')?.[1] ?? '';
        const tokens = [demo.token, ...current.split('.').filter((t) => t && t !== demo.token)].slice(0, 5);
        res.setHeader('set-cookie', `session=${tokens.join('.')}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${30 * 86_400}`);
        res.setHeader('content-type', 'application/json');
        res.end('{}');
      });
      // For the demo account on a local dev server without Google Drive OAuth, answer /api/drive/storage with a
      // sample quota so the storage meter in Settings can be tried against the demo.
      server.middlewares.use('/api/drive/storage', (req, res, next) => {
        if (req.method !== 'GET') return next();
        const email = demoEmail(req);
        if (!email) return next();
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            configured: true,
            connected: true,
            email,
            storage: { used: Math.round(4.2 * 1024 ** 3), limit: 15 * 1024 ** 3, drive: Math.round(3.1 * 1024 ** 3) },
            appBytes: Math.round(412 * 1024 ** 2),
          }),
        );
      });
      // For the demo account on a local dev server without remote Workers AI, answer /api/photo-vision/embed using the
      // same deterministic demo topic space seeded in scripts/demoData.ts so semantic photo search works locally.
      server.middlewares.use('/api/photo-vision/embed', (req, res, next) => {
        if (req.method !== 'POST') return next();
        if (!demoEmail(req)) return next();
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(Buffer.from(c)));
        req.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { text?: unknown };
            const embedding = typeof body?.text === 'string' ? demoEmbed(body.text) : null;
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ embedding }));
          } catch {
            res.statusCode = 400;
            res.end('{}');
          }
        });
      });
      // The demo's photos (`demo-photo-<name>` in its entries, or `demo-photo-<name>--<n>` for one of the copies its
      // years of history hold) come from scripts/demoPhotos rather than a Google Drive, for the app and for a public link
      // alike; every other photo goes on to the API.
      server.middlewares.use((req, res, next) => {
        const name = /^\/api\/(?:attachments|public\/[^/]+\/photos)\/demo-photo-([a-z-]+?)(?:--\d+)?$/.exec(req.url?.split('?')[0] ?? '')?.[1];
        // A photo's original (`demo-photo-<name>-original`) may have its own file (HEIC, RAW), else the same JPEG; a
        // sticker is a WebP, and an animated one's animation (`-motion`) a gzipped Lottie (`.tgs`).
        for (const [ext, type] of [['heic', 'image/heic'], ['raf', 'image/x-fuji-raf'], ['webp', 'image/webp'], ['tgs', 'application/x-tgsticker']] as const) {
          const own = name && `scripts/demoPhotos/${name}.${ext}`;
          if (req.method === 'GET' && own && existsSync(own)) {
            res.setHeader('content-type', type);
            res.setHeader('cache-control', 'private, max-age=31536000, immutable');
            return res.end(readFileSync(own));
          }
        }
        if (name?.endsWith('-motion')) {
          const motionFile = 'scripts/demoFiles/waves.mp4';
          if (req.method === 'GET' && existsSync(motionFile)) {
            res.setHeader('content-type', 'video/mp4');
            res.setHeader('cache-control', 'private, max-age=31536000, immutable');
            return sendBytes(req, res, motionFile);
          }
        }
        const file = name && `scripts/demoPhotos/${name.replace(/-original$/, '')}.jpg`;
        if (req.method !== 'GET' || !file || !existsSync(file)) return next();
        res.setHeader('content-type', 'image/jpeg');
        res.setHeader('cache-control', 'private, max-age=31536000, immutable');
        res.end(readFileSync(file));
      });
      // The demo's files (`demo-file-<name>`, or a copy's `demo-file-<name>--<n>`) likewise, from scripts/demoFiles, sent the way the API sends a file: a
      // video a range at a time when its player asks, and a video's still (`demo-file-<name>-poster`) as a photo.
      server.middlewares.use((req, res, next) => {
        const name = /^\/api\/(?:attachments|public\/[^/]+\/(?:files|photos))\/demo-file-([a-z-]+?)(?:--\d+)?$/.exec(req.url?.split('?')[0] ?? '')?.[1];
        const file = name && readdirSync('scripts/demoFiles').find((f) => f.startsWith(`${name}.`) && !f.endsWith('.mjs') && !f.endsWith('.json'));
        if (req.method !== 'GET' || !file) return next();
        const type = DEMO_FILE_TYPES[file.split('.').pop()!] ?? 'application/octet-stream';
        res.setHeader('content-type', type);
        if (!type.startsWith('image/')) {
          res.setHeader('content-disposition', 'attachment');
          res.setHeader('content-security-policy', 'sandbox');
        }
        res.setHeader('x-content-type-options', 'nosniff');
        sendBytes(req, res, `scripts/demoFiles/${file}`);
      });
      // The Diary's sealed photo and voice message (`demo-sealed-<name>`), sealed by `npm run demo` into
      // .wrangler/demo-sealed, sent as the API sends a sealed one: bytes that say nothing, a range at a time if asked.
      server.middlewares.use((req, res, next) => {
        const id = /^\/api\/attachments\/(demo-sealed-[a-z-]+)$/.exec(req.url?.split('?')[0] ?? '')?.[1];
        const file = id && `.wrangler/demo-sealed/${id}`;
        if (req.method !== 'GET' || !file || !existsSync(file)) return next();
        res.setHeader('content-type', 'application/octet-stream');
        res.setHeader('content-disposition', 'attachment');
        res.setHeader('x-content-type-options', 'nosniff');
        sendBytes(req, res, file);
      });
      server.middlewares.use('/demo', (req, res) => {
        res.setHeader('content-type', 'text/html; charset=utf-8');
        const as = who(req.url);
        const demo = session(as);
        if (!demo) {
          res.end('<p>Run <code>npm run demo</code> first, with <code>npm run dev:api</code> running.</p>');
          return;
        }
        res.end(`<!doctype html><meta charset="utf-8"><title>Demo</title><p>Signing in to the demo…</p><script>
(async () => {
  await fetch('/api/demo-session${as ? `?as=${as}` : ''}', { method: 'POST' });
  localStorage.setItem('notes-app:account', JSON.stringify(${JSON.stringify(demo.user)}));
  location.replace('/journal');
})();
</script>`);
      });
    },
  };
}

/**
 * Only in `npm run dev`: the tab says "Notes Dev" with the icon on amber, as the native dev builds do, so the dev
 * server is told apart from the deployed app at a glance. Builds keep "Notes" and the green icon.
 */
function devLook(): Plugin {
  return {
    name: 'dev-look',
    apply: 'serve',
    transformIndexHtml(html) {
      const icons = /\s*<link rel="icon"[^>]*>|\s*<link rel="apple-touch-icon"[^>]*>/g;
      const changed = html
        .replace('<title>Notes</title>', '<title>Notes Dev</title>')
        .replace(icons, '')
        .replace('</title>', '</title>\n    <link rel="icon" href="/src/assets/icon-dev.svg" type="image/svg+xml" />');
      if (changed === html || !changed.includes('Notes Dev')) throw new Error('dev-look: index.html no longer has <title>Notes</title>');
      return changed;
    },
  };
}

/**
 * Self-hosts the 6 `@vladmandic/face-api` model files (~11.6 MB) at `/models/face/*` directly from `node_modules`
 * (dev middleware + copied into `dist/models/face/` on build) without checking binary weights into git or precaching
 * them in the service worker — fetched lazily only when the user scans photos for People on-device.
 */
const FACE_MODEL_FILES = [
  'ssd_mobilenetv1_model-weights_manifest.json',
  'ssd_mobilenetv1_model.bin',
  'face_landmark_68_tiny_model-weights_manifest.json',
  'face_landmark_68_tiny_model.bin',
  'face_recognition_model-weights_manifest.json',
  'face_recognition_model.bin',
];

function faceModels(): Plugin {
  const srcDir = 'node_modules/@vladmandic/face-api/model';
  return {
    name: 'face-models',
    configureServer(server) {
      server.middlewares.use('/models/face/', (req, res, next) => {
        const name = (req.url ?? '').split('?')[0].replace(/^\/+/, '');
        if (!FACE_MODEL_FILES.includes(name)) return next();
        const file = `${srcDir}/${name}`;
        if (!existsSync(file)) return next();
        res.setHeader('content-type', name.endsWith('.json') ? 'application/json' : 'application/octet-stream');
        res.setHeader('cache-control', 'public, max-age=31536000, immutable');
        res.end(readFileSync(file));
      });
    },
    writeBundle(options) {
      const outDir = `${options.dir ?? 'dist'}/models/face`;
      mkdirSync(outDir, { recursive: true });
      for (const name of FACE_MODEL_FILES) {
        const from = `${srcDir}/${name}`;
        if (existsSync(from)) copyFileSync(from, `${outDir}/${name}`);
      }
    },
  };
}

/** The version being built: `APP_VERSION` from web-release.yml (`YYYY.MM.DD[.N]`), else commit SHA, or "dev" on the dev server. */
function appVersion(): string {
  const explicit = process.env.APP_VERSION?.trim();
  if (explicit) return explicit;
  if (process.env.WORKERS_CI_COMMIT_SHA) return process.env.WORKERS_CI_COMMIT_SHA.slice(0, 12);
  try {
    return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'unknown';
  }
}

export default defineConfig(({ command }) => ({
  define: { __APP_VERSION__: JSON.stringify(command === 'build' ? appVersion() : 'dev') },
  plugins: [
    react(),
    demoSignIn(),
    devLook(),
    faceModels(),
    VitePWA({
      registerType: 'prompt',
      includeAssets: ['icon.svg', 'apple-touch-icon-180x180.png', 'favicon.ico'],
      manifest: {
        id: '/',
        name: 'Notes',
        short_name: 'Notes',
        description: 'Notes, todos and diary in one local-first app.',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        background_color: '#f5f2ea',
        theme_color: '#f5f2ea',
        icons: [
          { src: 'pwa-64x64.png', sizes: '64x64', type: 'image/png' },
          { src: 'pwa-192x192.png', sizes: '192x192', type: 'image/png' },
          { src: 'pwa-512x512.png', sizes: '512x512', type: 'image/png' },
          { src: 'maskable-icon-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
        share_target: {
          action: '/capture',
          method: 'GET',
          params: {
            title: 'title',
            text: 'text',
            url: 'url',
          },
        },
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,ico}'],
        // Keep heavy lazy-loaded optional libraries (face recognition, HEIC decoder, Telegram live client,
        // MapLibre GL maps, and Lottie animated sticker player) out of the initial PWA precache so cold install
        // stays fast. MapLibre and animated stickers are runtime-cached on first use below.
        globIgnores: [
          '**/face-api*',
          '**/models/**',
          '**/libheif*',
          '**/heic.worker*',
          '**/telegramLive-*.js',
          '**/maplibre-gl*',
          '**/stickerAnimation-*.js',
        ],
        runtimeCaching: [
          {
            urlPattern: /\/assets\/(?:maplibre-gl|stickerAnimation)[^/]*\.(?:js|mjs|css)$/,
            handler: 'CacheFirst',
            options: {
              cacheName: 'lazy-optional-assets',
              expiration: { maxEntries: 24, maxAgeSeconds: 30 * 24 * 60 * 60 },
            },
          },
        ],
        // The app's page is kept as /, not /index.html: Cloudflare redirects /index.html to /, and a page load answered
        // by a redirect fails (ERR_FAILED), which is what fetching it afresh did if the kept copy was ever missing.
        manifestTransforms: [async (entries) => ({ manifest: entries.map((e) => (e.url === 'index.html' ? { ...e, url: '/' } : e)), warnings: [] })],
        navigateFallback: '/',
        // The privacy page is a plain page of its own (public/privacy.html), not one of the app's.
        // Approving an AI app is always the newest page, never the copy kept here: what's approved has to be what's asked.
        navigateFallbackDenylist: [/^\/api\//, /^\/privacy/, /^\/oauth\//],
        // Shows due-date reminders pushed by the server (public/push-sw.js).
        importScripts: ['push-sw.js'],
      },
    }),
  ],
  build: {
    rolldownOptions: {
      output: {
        // Split stable vendor libraries out of the app entry and shared chunks so deploys keep vendor caches warm
        // and the initial entry chunk stays well below 500 kB.
        codeSplitting: {
          groups: [
            {
              name: 'react-vendor',
              test: /node_modules[/\\](?:react|react-dom|react-router|scheduler)[/\\]/,
              priority: 30,
            },
            {
              name: 'editor-vendor',
              test: /node_modules[/\\](?:@tiptap|prosemirror-[^/\\]+|orderedmap|rope-sequence|w3c-keyname|linkifyjs)[/\\]/,
              priority: 25,
            },
            {
              name: 'storage-vendor',
              test: /node_modules[/\\](?:dexie|minisearch)[/\\]/,
              priority: 20,
            },
          ],
        },
      },
    },
  },
  // As modules, so the HEIC worker loads its decoder only when there's one to decode.
  worker: { format: 'es' },
  // Telegram's library finds its WebAssembly next to its own file, which pre-bundling in development would move.
  optimizeDeps: { exclude: ['@mtcute/wasm'] },
  // Google sign-in allows this origin, so the port is fixed by default (overridable via NOTES_WEB_PORT / NOTES_API_PORT for CI).
  server: { port: WEB_PORT, strictPort: true, proxy: { '/api': { target: `http://localhost:${API_PORT}`, ws: true } } },
  preview: { proxy: { '/api': { target: `http://localhost:${API_PORT}`, ws: true } } },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'server/**/*.test.ts'],
    // Cloudflare's build machines are slower than a laptop, and the first date formatting there can take seconds.
    testTimeout: 30_000,
  },
}));
