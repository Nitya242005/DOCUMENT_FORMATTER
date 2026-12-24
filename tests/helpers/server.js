import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

/**
 * Start the real app on a random port with an isolated temp folder.
 * Env vars must be set before the config module is first imported.
 */
export async function startTestServer() {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cict-test-'));
  process.env.TEMP_ROOT = tempRoot;
  process.env.OUTPUT_GRACE_SECONDS = '1';
  // The server's settings are read once. If a test file loaded server code before this point, the
  // server would use the real temporary folder, and the clean-up below would delete the work of a
  // running server (the user's own). Never: such a test must import server code after this call.
  const { config } = await import('../../server/config.js');
  if (path.resolve(config.tempRoot) !== path.resolve(tempRoot)) {
    await fs.rm(tempRoot, { recursive: true, force: true });
    throw new Error(`startTestServer: server code was loaded before the test server, so its temporary folder is ${config.tempRoot}, not a private one. Import server modules dynamically after startTestServer().`);
  }
  const { createApp } = await import('../../server/app.js');
  const store = await import('../../server/services/batchStore.js');
  await store.initTempRoot();
  const server = createApp().listen(0, '127.0.0.1');
  // Tests build pages for longer than the default 5 s keep-alive between two
  // requests; the next request could then hit a connection being closed (ECONNRESET).
  server.keepAliveTimeout = 120_000;
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  return {
    base,
    tempRoot,
    store,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      const { closeEnhancerPool } = await import('../../server/services/enhancer.js');
      await closeEnhancerPool();
      await store.deleteAllBatches();
      await fs.rm(tempRoot, { recursive: true, force: true });
    },
  };
}

export function client(base) {
  // Name the request in network errors so a failure says which call broke.
  const fetch = async (url, init) => {
    try {
      return await globalThis.fetch(url, init);
    } catch (err) {
      throw new Error(`${init?.method || 'GET'} ${url.slice(base.length)}: ${err.cause?.code || err.message}`, { cause: err });
    }
  };
  const json = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  return {
    json,
    async createBatch() {
      return (await json('POST', '/api/batches')).body.id;
    },
    async upload(batchId, name, bytes, relativePath) {
      const form = new FormData();
      form.append('fileName', name);
      if (relativePath) form.append('relativePath', relativePath);
      form.append('file', new Blob([bytes]), name);
      const res = await fetch(`${base}/api/batches/${batchId}/files`, { method: 'POST', body: form });
      return { status: res.status, body: await res.json() };
    },
    async waitForJob(jobId, timeoutMs = 30000) {
      const started = Date.now();
      for (;;) {
        const { body } = await json('GET', `/api/jobs/${jobId}`);
        if (body.status === 'completed' || body.status === 'failed') return body;
        if (Date.now() - started > timeoutMs) throw new Error('job timed out');
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    async download(jobId) {
      const res = await fetch(`${base}/api/jobs/${jobId}/download`);
      return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
    },
  };
}
