// The one typed API error: { status, code, message, details? }. The code is a machine word; it defaults from the status.
const CODES = { 400: 'bad_request', 401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 405: 'method_not_allowed', 409: 'conflict', 413: 'payload_too_large', 499: 'client_closed', 501: 'not_implemented', 502: 'bad_gateway', 503: 'unavailable', 504: 'timeout' };
export const httpError = (status, message, { code, details } = {}) =>
  Object.assign(new Error(message), { status, code: code ?? CODES[status] ?? (status >= 500 ? 'internal' : 'error'), ...(details === undefined ? {} : { details }), apiError: true });
