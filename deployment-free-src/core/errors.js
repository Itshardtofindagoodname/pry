// Errors that carry an HTTP status (same `.status` convention as accounts.js and names.js). The router maps err.status.
export class HttpError extends Error {
  constructor(status, message) { super(message); this.name = 'HttpError'; this.status = status; }
}
