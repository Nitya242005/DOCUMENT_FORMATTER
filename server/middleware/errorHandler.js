import multer from 'multer';
import { AppError } from '../utils/errors.js';

const MULTER_MESSAGES = {
  LIMIT_FILE_COUNT: () => 'Please upload one file per request.',
  LIMIT_UNEXPECTED_FILE: () => 'Unexpected upload field. Send the file in the "file" field.',
};

/** Errors of the multipart parser (busboy) for requests that are not valid uploads. */
const MALFORMED_UPLOAD = new Set(['Unexpected end of form', 'Malformed part header', 'Multipart: Boundary not found', 'Malformed urlencoded form', 'Unexpected end of file']);

export function apiNotFound(req, res) {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: `No API endpoint ${req.method} ${req.originalUrl}.` } });
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  if (res.headersSent) {
    req.socket?.destroy();
    return;
  }
  if (err instanceof AppError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
    return;
  }
  if (err instanceof multer.MulterError) {
    const message = MULTER_MESSAGES[err.code]?.() ?? 'The upload could not be read.';
    res.status(400).json({ error: { code: 'UPLOAD_ERROR', message } });
    return;
  }
  if (MALFORMED_UPLOAD.has(err.message)) {
    // A cut-off or malformed multipart request (multer removes what it had written).
    res.status(400).json({ error: { code: 'UPLOAD_ERROR', message: 'The upload could not be read. Please try again.' } });
    return;
  }
  if (err.type === 'entity.parse.failed') {
    res.status(400).json({ error: { code: 'INVALID_JSON', message: 'The request body is not valid JSON.' } });
    return;
  }
  if (err.type === 'entity.too.large') {
    res.status(413).json({ error: { code: 'REQUEST_TOO_LARGE', message: 'The request body is too large.' } });
    return;
  }
  if (err.code === 'ECONNABORTED' || err.message === 'Request aborted' || err.code === 'ECONNRESET') {
    return; // client went away mid-upload; nothing to send
  }
  console.error('[unhandled error]', err);
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong on the server. Please try again.' } });
}
