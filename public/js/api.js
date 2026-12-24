/**
 * Thin client for the backend API. Every failure is turned into an ApiError
 * that carries the server's user-facing message.
 */
export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function request(method, url, body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'NETWORK', 'Could not reach the server. Check that it is running and try again.');
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok && !(data && 'valid' in data)) {
    throw new ApiError(res.status, data?.error?.code ?? 'HTTP_ERROR', data?.error?.message ?? `The server responded with an error (${res.status}).`, data?.error?.details);
  }
  return data;
}

export const api = {
  getConfig: () => request('GET', '/api/config'),
  createBatch: () => request('POST', '/api/batches'),
  resetBatch: (batchId) => request('DELETE', `/api/batches/${batchId}`),
  removeFile: (batchId, fileId) => request('DELETE', `/api/batches/${batchId}/files/${fileId}`),
  startJob: (batchId, order, options) => request('POST', `/api/batches/${batchId}/jobs`, { order, options }),
  getJob: (jobId) => request('GET', `/api/jobs/${jobId}`),
  startSeries: (batchId, order, options) => request('POST', `/api/batches/${batchId}/series`, { order, options }),
  getSeries: (seriesId) => request('GET', `/api/series/${seriesId}`),
  cancelSeries: (seriesId) => request('POST', `/api/series/${seriesId}/cancel`),
  validateUrl: (url) => request('POST', '/api/url/validate', { url }),

  // Bulk PDF download from a website (Phase 8).
  checkWebsite: (url) => request('POST', '/api/website/check', { url }),
  startWebsiteSession: (url) => request('POST', '/api/website/sessions', { url }),
  /** The list of PDFs comes only when it changed since `rev`. */
  getWebsiteSession: (id, rev) => request('GET', `/api/website/sessions/${id}${rev ? `?rev=${rev}` : ''}`),
  downloadWebsitePdfs: (id, ids) => request('POST', `/api/website/sessions/${id}/download`, { ids }),
  retryWebsiteDownloads: (id) => request('POST', `/api/website/sessions/${id}/retry`),
  cancelWebsiteSession: (id) => request('POST', `/api/website/sessions/${id}/cancel`),
  deleteWebsiteSession: (id) => request('DELETE', `/api/website/sessions/${id}`),
  thumbnailUrl: (batchId, fileId) => `/api/batches/${batchId}/files/${fileId}/thumbnail`,

  // Adaptive enhancement: review, per-page override and PDF generation.
  getPages: (jobId) => request('GET', `/api/jobs/${jobId}/pages`),
  /** choice: { strategy?, edgeCleaning?, noiseRemoval?, stampRemoval?, stamp?: { id, action } }; whatever is left out keeps its value. */
  reprocessPage: (jobId, index, choice) => request('POST', `/api/jobs/${jobId}/pages/${index}/strategy`, choice),
  buildPdf: (jobId, pageSize, watermark) => request('POST', `/api/jobs/${jobId}/build`, { pageSize, watermark }),
  /** Compression report of the finished PDF, with every page. */
  getCompression: (jobId) => request('GET', `/api/jobs/${jobId}/compression`),
  /** Picture of a page read back from the finished PDF. `key` changes with every new PDF. */
  compressedPageUrl: (jobId, page, { full, key }) => `/api/jobs/${jobId}/pages/${page.index}/compressed?v=${key}&full=${full}`,
  /** Where the watermark goes on every page. */
  getWatermark: (jobId, pageSize) => request('GET', `/api/jobs/${jobId}/watermark?pageSize=${pageSize}`),
  /** place: 'auto', or 'anyway' for a page without free space at the bottom. */
  placeWatermark: (jobId, index, place) => request('POST', `/api/jobs/${jobId}/pages/${index}/watermark`, { place }),
  /** Picture of the final PDF page. `key` changes whenever its watermark does. */
  finalPageUrl: (jobId, page, { pageSize, watermark, full, key }) => `/api/jobs/${jobId}/pages/${page.index}/final?v=${page.version}-${key}&pageSize=${pageSize}&watermark=${watermark}&full=${full}`,
  /**
   * variant: before | after | cleaned | thumb (previews), original | processed |
   * cleaned-full (full resolution), regions (overlay of detected edge artefacts),
   * enhanced | enhanced-full (before noise removal), noise-regions (overlay of detected noise),
   * stamped | stamped-full (before stamp removal), or stamp-regions (overlay of detected stamps).
   */
  pageImageUrl: (jobId, page, variant) => `/api/jobs/${jobId}/pages/${page.index}/image/${variant}?v=${page.version}`,

  /**
   * Upload one file with progress reporting. XMLHttpRequest is used because
   * fetch() cannot report upload progress. Returns { promise, abort }.
   */
  uploadFile(batchId, file, relativePath, onProgress) {
    const xhr = new XMLHttpRequest();
    const promise = new Promise((resolve, reject) => {
      const form = new FormData();
      form.append('fileName', file.name);
      form.append('relativePath', relativePath || file.name);
      form.append('file', file, file.name);

      xhr.open('POST', `/api/batches/${batchId}/files`);
      xhr.responseType = 'json';
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress?.(e.loaded / e.total);
      };
      xhr.onload = () => {
        const data = xhr.response;
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(new ApiError(xhr.status, data?.error?.code ?? 'HTTP_ERROR', data?.error?.message ?? `Upload failed (${xhr.status}).`, data?.error?.details));
      };
      xhr.onerror = () => reject(new ApiError(0, 'NETWORK', `Upload of "${file.name}" failed because of a network error.`));
      xhr.onabort = () => reject(new ApiError(0, 'ABORTED', 'Upload cancelled.'));
      xhr.send(form);
    });
    return { promise, abort: () => xhr.abort() };
  },
};
