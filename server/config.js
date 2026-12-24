import os from 'node:os';
import path from 'node:path';

const num = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
/** Like num, but 0 is a valid value. */
const numOrZero = (value, fallback) => {
  const n = Number(value);
  return value !== undefined && value !== '' && Number.isFinite(n) && n >= 0 ? n : fallback;
};

/**
 * Central configuration. Every value can be overridden with an environment
 * variable so deployments can tune limits without code changes.
 */
export const config = Object.freeze({
  port: num(process.env.PORT, 3000),
  host: process.env.HOST || '127.0.0.1',

  /** Root folder for all temporary uploads and generated files. */
  tempRoot: process.env.TEMP_ROOT || path.join(os.tmpdir(), 'cict-formatter'),

  limits: {
    // No file-size or image-dimension limits: PDFs and images of any size are accepted.
    maxFilesPerBatch: num(process.env.MAX_FILES, 2000),
  },

  cleanup: {
    /** A batch with no activity for this long is deleted with all its files. */
    batchIdleMs: num(process.env.BATCH_IDLE_MINUTES, 30) * 60_000,
    /** Generated PDFs are deleted this long after their first successful download. */
    outputGraceMs: num(process.env.OUTPUT_GRACE_SECONDS, 120) * 1000,
    sweepIntervalMs: num(process.env.SWEEP_SECONDS, 60) * 1000,
  },

  series: {
    /** Several PDFs: how many are processed at the same time (0 = automatic, see seriesRunner.js). */
    documents: Number(process.env.SERIES_DOCUMENTS) || 0,
  },
  enhance: {
    /** Parallel page-processing threads (0 = automatic). */
    workers: Number(process.env.ENHANCE_WORKERS) || 0,
    /**
     * Pages are processed at full resolution up to this size. Only larger
     * pages (beyond ~A4 at 600 DPI) are reduced for processing, to bound memory.
     */
    maxPixels: num(process.env.ENHANCE_MAX_MEGAPIXELS, 60) * 1_000_000,
  },

  compression: {
    /** Every finished PDF should be smaller than this (Phase 7): 50 MB, counted as 50,000,000 bytes. */
    targetBytes: num(process.env.MAX_OUTPUT_BYTES, 50_000_000),
  },

  /** Phase 8: finding PDFs on a website and downloading them as a ZIP. */
  website: {
    /** Web pages read at most per search, and how many links deep from the start page. */
    maxPages: num(process.env.WEBSITE_MAX_PAGES, 300),
    maxDepth: num(process.env.WEBSITE_MAX_DEPTH, 5),
    /** PDF links collected at most per search. */
    maxPdfs: num(process.env.WEBSITE_MAX_PDFS, 5000),
    /** A search stops after this long, with what it has found. */
    maxCrawlMs: num(process.env.WEBSITE_CRAWL_MINUTES, 15) * 60_000,
    /** Pause between two requests to the same website; robots.txt may ask for a longer one (up to maxDelayMs). */
    delayMs: numOrZero(process.env.WEBSITE_DELAY_MS, 500),
    maxDelayMs: 30_000,
    /** Web pages read at the same time, and PDFs downloaded at the same time. */
    crawlConcurrency: num(process.env.WEBSITE_CRAWL_CONCURRENCY, 2),
    downloadConcurrency: num(process.env.WEBSITE_DOWNLOADS, 3),
    /** Waiting for an answer, and for the next data of a running download. */
    timeoutMs: num(process.env.WEBSITE_TIMEOUT_SECONDS, 30) * 1000,
    idleTimeoutMs: num(process.env.WEBSITE_IDLE_SECONDS, 60) * 1000,
    maxRedirects: 5,
    /** Automatic new attempts for a download that was interrupted or met a temporary server error. */
    retries: numOrZero(process.env.WEBSITE_RETRIES, 2),
    maxHtmlBytes: 5_000_000,
    /** Ports a website may use. Private and local network addresses are never contacted. */
    ports: (process.env.WEBSITE_PORTS || '80,443,8000,8080,8443,8888').split(',').map(Number).filter((p) => p > 0 && p < 65536),
    /** A download is refused when less than this would be left free on the disk. */
    minFreeBytes: numOrZero(process.env.WEBSITE_MIN_FREE_MB, 500) * 1_000_000,
    /** Searches that may run at the same time on this server. */
    maxActive: num(process.env.WEBSITE_MAX_ACTIVE, 3),
    userAgent: 'CICT-Document-Formatter/1.0 (bulk PDF download for the Central Institute of Classical Tamil; respects robots.txt)',
    robotsName: 'CICT-Document-Formatter',
  },

  thumbnails: {
    width: 240,
    quality: 70,
  },
});
