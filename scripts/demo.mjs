// Loads the TypeScript seed through Vite, so it can reuse the app's own crypto and types.
// Keep the module runner open until seed() finishes so dynamic imports inside app modules
// (such as lazy-loaded hash-wasm in vaultKeys.ts) can resolve cleanly.
import { createServer, createServerModuleRunner } from 'vite';

const server = await createServer({
  configFile: false,
  logLevel: 'error',
  server: { middlewareMode: true, ws: false },
  optimizeDeps: { noDiscovery: true },
});
const runner = createServerModuleRunner(server.environments.ssr, { hmr: false });
try {
  const { seed } = await runner.import('./scripts/demoData.ts');
  const { cards, pin, recoveryKey, diaryOpen } = await seed();
  console.log(`Demo ready: ${cards} cards for "Demo", plus vaults shared with and by "Sam". Anything else in the accounts was kept.`);
  console.log('Open http://localhost:5191/demo with `npm run dev` running.');
  if (!diaryOpen) console.log(`The Diary vault's PIN is no longer ${pin}, so it was left as it is, without the demo's entries.`);
  else console.log(`The Diary and Health vaults' PIN is ${pin}${recoveryKey ? `; the Diary's recovery key is ${recoveryKey}` : ''}.`);
} finally {
  await runner.close();
  await server.close();
}
