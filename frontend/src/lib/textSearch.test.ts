import { matchesSearch, searchKey } from './textSearch';

describe('textSearch', () => {
  it('trims the query and ignores case', () => {
    expect(searchKey('  SaRa ')).toBe('sara');
    expect(matchesSearch(searchKey('  SARA '), ['Sara Ahmad'])).toBe(true);
    expect(matchesSearch(searchKey('ahmad@EXAMPLE'), [null, 'ahmad@example.com'])).toBe(true);
  });

  it('matches Arabic text as typed, without folding hamza or diacritics', () => {
    expect(matchesSearch(searchKey('سارة'), ['سارة أحمد'])).toBe(true);
    expect(matchesSearch(searchKey('احمد'), ['سارة أحمد'])).toBe(false);
  });

  it('an empty or blank query matches everything; absent values never match', () => {
    expect(matchesSearch(searchKey('   '), [null])).toBe(true);
    expect(matchesSearch(searchKey('x'), [null, undefined, ''])).toBe(false);
  });
});
