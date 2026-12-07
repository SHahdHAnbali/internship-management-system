import { ApiError } from '../../lib/api';
import { errorMessageKey } from '../../lib/errorMessage';

/** Maps a sign-in API error to its translated message; anything else gets the shared message (lib/errorMessage.ts). */
export function signInErrorKey(error: unknown): string {
  if (!(error instanceof ApiError)) return errorMessageKey(error);
  switch (true) {
    case error.code === 'auth.domain_not_allowed':
      return 'auth.errors.domainNotAllowed';
    case error.code === 'auth.invalid_code':
      return 'auth.errors.invalidCode';
    case error.status === 429:
      return 'auth.errors.tooManyRequests';
    case error.status === 0:
      return 'errors.network';
    case error.status === 503:
      return 'auth.errors.unavailable';
    case error.status === 400:
      return 'auth.errors.invalidEmail';
    case error.status === 401:
      return 'auth.errors.googleFailed';
    default:
      return errorMessageKey(error);
  }
}
