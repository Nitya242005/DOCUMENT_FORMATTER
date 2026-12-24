import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { WorkerPool } from './workerPool.js';

const workerFile = fileURLToPath(new URL('../imaging/pageWorker.js', import.meta.url));
// Measured on a 6-core PC: 6 workers ~15% faster than 4, more gave nothing.
// About 0.4 GB per worker, so also limit by installed memory.
function autoWorkers() {
  return Math.max(1, Math.min(6, Math.floor(os.cpus().length / 2), Math.floor(os.totalmem() / 2.5e9)));
}
let pool = null;

export function getEnhancerPool() {
  pool ??= new WorkerPool(workerFile, config.enhance.workers || autoWorkers());
  return pool;
}

export async function closeEnhancerPool() {
  if (pool) await pool.destroy();
  pool = null;
}

/** Process one page on a worker thread (see imaging/enhance/enhancePage.js). */
export function enhanceOnWorker(task) {
  return getEnhancerPool().run({ maxPixels: config.enhance.maxPixels, ...task });
}
