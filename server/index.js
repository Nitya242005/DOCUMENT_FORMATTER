import { createApp } from './app.js';
import { config } from './config.js';
import { initTempRoot, sweep, deleteAllBatches } from './services/batchStore.js';
import { closeEnhancerPool } from './services/enhancer.js';
import { deleteAllWebsites, sweepWebsites } from './website/sessions.js';

await initTempRoot();

const app = createApp();
const server = app.listen(config.port, config.host, () => {
  console.log(`CICT Document Formatter running at http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`);
  console.log(`Temporary files: ${config.tempRoot}`);
});
// Large uploads on slow links must not be cut off by the default 5-minute request timeout.
server.requestTimeout = 0;

const sweeper = setInterval(() => {
  sweep().catch((err) => console.error('[cleanup]', err));
  sweepWebsites().catch((err) => console.error('[cleanup]', err));
}, config.cleanup.sweepIntervalMs);
sweeper.unref();

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n${signal} received, cleaning up temporary files...`);
  clearInterval(sweeper);
  server.close();
  await closeEnhancerPool();
  await deleteAllBatches();
  await deleteAllWebsites();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
