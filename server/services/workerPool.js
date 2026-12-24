import { Worker } from 'node:worker_threads';
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Priority of the work started inside `taskPriority.run(level, fn)`: higher first, then in the
 * order it was asked for. A PDF or images processed on their own (1, the default) go ahead of
 * the PDFs of a bulk upload (0), so they start at once; the bulk upload goes on as workers free up.
 */
export const taskPriority = new AsyncLocalStorage();

/**
 * Minimal worker-thread pool. Each page is processed on its own thread so
 * CPU-heavy image work never blocks the web server, and several pages are
 * processed in parallel. A crashed worker is replaced and only its own task
 * fails.
 */
export class WorkerPool {
  constructor(file, size) {
    this.file = file;
    this.size = Math.max(1, size);
    this.workers = new Set();
    this.idle = [];
    this.queue = [];
    this.nextId = 1;
    this.closed = false;
  }

  run(task) {
    if (this.closed) return Promise.reject(new Error('Worker pool is closed.'));
    return new Promise((resolve, reject) => {
      const priority = taskPriority.getStore() ?? 1;
      const at = this.queue.findIndex((q) => q.priority < priority);
      const job = { id: this.nextId++, task, priority, resolve, reject };
      if (at < 0) this.queue.push(job);
      else this.queue.splice(at, 0, job);
      this.pump();
    });
  }

  spawn() {
    const worker = new Worker(this.file);
    worker.current = null;
    worker.on('message', ({ id, result, error }) => {
      const job = worker.current;
      if (!job || job.id !== id) return;
      worker.current = null;
      if (error) {
        const err = new Error(error.message);
        err.stack = error.stack;
        job.reject(err);
      } else job.resolve(result);
      worker.unref();
      this.idle.push(worker);
      this.pump();
    });
    const fail = (err) => {
      this.workers.delete(worker);
      this.idle = this.idle.filter((w) => w !== worker);
      if (worker.current) worker.current.reject(err instanceof Error ? err : new Error(`Worker stopped (code ${err}).`));
      worker.current = null;
      if (!this.closed) this.pump();
    };
    worker.on('error', fail);
    worker.on('exit', (code) => {
      if (this.workers.has(worker)) fail(code);
    });
    worker.unref();
    this.workers.add(worker);
    return worker;
  }

  pump() {
    while (this.queue.length) {
      const worker = this.idle.pop() ?? (this.workers.size < this.size ? this.spawn() : null);
      if (!worker) return;
      const job = this.queue.shift();
      worker.current = job;
      worker.ref(); // keep the process alive while work is in flight
      worker.postMessage({ id: job.id, task: job.task });
    }
  }

  async destroy() {
    this.closed = true;
    for (const job of this.queue.splice(0)) job.reject(new Error('Worker pool is closed.'));
    await Promise.all([...this.workers].map((w) => {
      this.workers.delete(w);
      return w.terminate();
    }));
    this.idle = [];
  }
}
