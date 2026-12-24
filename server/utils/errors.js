/**
 * An error that is safe to show to the user. `status` is the HTTP status and
 * `code` is a stable machine-readable identifier the frontend can switch on.
 */
export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export const badRequest = (code, message, details) => new AppError(400, code, message, details);
export const notFound = (message = 'The requested item was not found or has expired.') =>
  new AppError(404, 'NOT_FOUND', message);
export const conflict = (code, message, details) => new AppError(409, code, message, details);
export const gone = (message) => new AppError(410, 'GONE', message);
export const tooLarge = (message) => new AppError(413, 'FILE_TOO_LARGE', message);
export const unsupported = (message) => new AppError(415, 'UNSUPPORTED_FORMAT', message);
export const unprocessable = (code, message) => new AppError(422, code, message);
