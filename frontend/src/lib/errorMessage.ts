import { ApiError } from './api';

/** A feature's own messages for the API's business error codes (`ProblemDetails.code`), as translation keys. */
export type ErrorCodeMessages = Readonly<Record<string, string>>;

/**
 * The translation key of a clear, safe message for any failed request. Precedence:
 * 1. the feature's own message for the error's business code (`codes`);
 * 2. the transport: no answer at all (`network_error`) or no API behind the host (`api_unavailable`, 503);
 * 3. the HTTP status (400/422 input, 401 session, 403 permission, 404, 409, 413/415 file, 429);
 * 4. a generic message.
 * Only the status and the code are read: the server's title, detail or any other text is never shown.
 */
export function errorMessageKey(error: unknown, codes: ErrorCodeMessages = {}): string {
  if (!(error instanceof ApiError)) return 'errors.generic';
  const own = error.code ? codes[error.code] : undefined;
  if (own) return own;
  if (error.status === 0 || error.code === 'network_error') return 'errors.network';
  if (error.status === 503 || error.code === 'api_unavailable') return 'errors.unavailable';
  switch (error.status) {
    case 400:
    case 422:
      return 'errors.invalid';
    case 401:
      return 'errors.unauthorized';
    case 403:
      return 'errors.forbidden';
    case 404:
      return 'errors.notFound';
    case 409:
      return 'errors.conflict';
    case 413:
      return 'errors.tooLarge';
    case 415:
      return 'errors.unsupportedFile';
    case 429:
      return 'errors.tooManyRequests';
    default:
      return 'errors.generic';
  }
}
