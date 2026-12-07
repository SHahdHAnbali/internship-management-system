import arMessages from '../../public/i18n/ar.json?raw';
import enMessages from '../../public/i18n/en.json?raw';
import { ApiError } from './api';
import { errorMessageKey } from './errorMessage';

type Messages = { [key: string]: string | Messages };
const flatten = (messages: Messages, prefix = ''): Record<string, string> =>
  Object.entries(messages).reduce<Record<string, string>>((all, [key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return typeof value === 'string'
      ? { ...all, [path]: value }
      : { ...all, ...flatten(value, path) };
  }, {});
const ar = flatten(JSON.parse(arMessages) as Messages);
const en = flatten(JSON.parse(enMessages) as Messages);

describe('errorMessageKey', () => {
  it.each([
    [400, 'errors.invalid'],
    [422, 'errors.invalid'],
    [401, 'errors.unauthorized'],
    [403, 'errors.forbidden'],
    [404, 'errors.notFound'],
    [409, 'errors.conflict'],
    [413, 'errors.tooLarge'],
    [415, 'errors.unsupportedFile'],
    [429, 'errors.tooManyRequests'],
    [500, 'errors.generic'],
    [502, 'errors.generic'],
    [503, 'errors.unavailable'],
  ])('maps HTTP %i to %s', (status, key) => {
    expect(errorMessageKey(new ApiError(status, { status }))).toBe(key);
  });

  it('tells a lost connection and a missing API apart from other failures', () => {
    expect(errorMessageKey(new ApiError(0, { code: 'network_error' }))).toBe('errors.network');
    expect(errorMessageKey(new ApiError(503, { code: 'api_unavailable' }))).toBe(
      'errors.unavailable',
    );
  });

  it("gives the feature's own message for a known business code first, whatever the status", () => {
    const codes = { 'employee.last_admin': 'admin.users.lastAdmin' };
    expect(errorMessageKey(new ApiError(409, { code: 'employee.last_admin' }), codes)).toBe(
      'admin.users.lastAdmin',
    );
    expect(errorMessageKey(new ApiError(409, { code: 'other.code' }), codes)).toBe(
      'errors.conflict',
    );
  });

  it('anything that is not an API answer gets the safe generic message', () => {
    expect(errorMessageKey(new Error('TypeError: x is undefined'))).toBe('errors.generic');
    expect(errorMessageKey('boom')).toBe('errors.generic');
    expect(errorMessageKey(null)).toBe('errors.generic');
  });

  it("never passes on the server's own text (title, detail, SQL)", () => {
    const body = {
      status: 500,
      title: 'Internal Server Error',
      detail: 'duplicate key value violates unique constraint "ix_fields_name"',
      code: 'db.error',
    };
    const key = errorMessageKey(new ApiError(500, body));
    expect(key).toBe('errors.generic');
    for (const text of [en[key], ar[key]]) {
      expect(text).toBeTruthy();
      expect(text).not.toMatch(/constraint|Internal Server Error|ix_fields_name/);
    }
  });
});

describe('error message translations', () => {
  it('Arabic and English have exactly the same keys', () => {
    expect(Object.keys(ar).sort()).toEqual(Object.keys(en).sort());
  });

  it('every shared error message exists, non-empty, in both languages', () => {
    const shared = Object.keys(en).filter((key) => key.startsWith('errors.'));
    expect(shared.sort()).toEqual(
      [
        'errors.conflict',
        'errors.forbidden',
        'errors.generic',
        'errors.invalid',
        'errors.network',
        'errors.notFound',
        'errors.tooLarge',
        'errors.tooManyRequests',
        'errors.unauthorized',
        'errors.unavailable',
        'errors.unsupportedFile',
      ].sort(),
    );
    for (const key of shared) {
      expect(en[key]?.trim()).toBeTruthy();
      expect(ar[key]?.trim()).toBeTruthy();
    }
  });

  it('the generic Admin conflict no longer claims a duplicate name only', () => {
    expect(en['admin.errors.conflict']).not.toBe('A record with the same name already exists');
    expect(en['admin.errors.conflict']).toMatch(/changed|refresh/i);
    expect(ar['admin.errors.conflict']).toMatch(/حدّث/);
  });
});
