import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { config } from './config.js';
import batchesRouter from './routes/batches.js';
import jobsRouter from './routes/jobs.js';
import seriesRouter from './routes/series.js';
import urlRouter from './routes/url.js';
import websiteRouter from './routes/website.js';
import { errorHandler, apiNotFound } from './middleware/errorHandler.js';
import { ACCEPTED_EXTENSIONS } from './utils/fileTypes.js';
import { PAGE_SIZES, DEFAULT_OPTIONS, ENHANCEMENT_MODES } from './pipeline/options.js';
import { STRATEGY_CHOICES } from './imaging/enhance/strategies.js';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * When the server listens only on this computer, a request must also name this computer: a web
 * page on another site cannot then reach it by pointing its own name at 127.0.0.1 (DNS rebinding).
 */
function sameComputerOnly(req, res, next) {
  const host = String(req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
  if (LOOPBACK.has(host)) return next();
  res.status(421).json({ error: { code: 'WRONG_HOST', message: 'Open the application at http://localhost or http://127.0.0.1.' } });
}

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  if (LOOPBACK.has(config.host)) app.use(sameComputerOnly);
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY' });
    next();
  });
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (req, res) => res.json({ status: 'ok' }));
  app.get('/api/config', (req, res) => {
    res.json({
      acceptedExtensions: ACCEPTED_EXTENSIONS,
      limits: {
        maxFilesPerBatch: config.limits.maxFilesPerBatch,
      },
      pageSizes: Object.entries(PAGE_SIZES).map(([id, p]) => ({ id, label: p.label })),
      defaultOptions: DEFAULT_OPTIONS,
      enhancementModes: ENHANCEMENT_MODES,
      strategies: STRATEGY_CHOICES,
    });
  });
  app.use('/api/batches', batchesRouter);
  app.use('/api/jobs', jobsRouter);
  app.use('/api/series', seriesRouter);
  app.use('/api/url', urlRouter);
  app.use('/api/website', websiteRouter);
  app.use('/api', apiNotFound);

  app.use(express.static(publicDir, { index: 'index.html', extensions: ['html'] }));
  app.use(errorHandler);
  return app;
}
