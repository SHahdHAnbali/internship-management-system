/** Keeps two Arabic letters apart: they would otherwise join into a word. */
const NON_JOINER = '‌';

/** The initials of a full name: the first letters of its first and last words; one letter for an e-mail address. */
export function initials(name: string): string {
  const words = name.includes('@') ? [name] : name.split(/\s+/);
  const letters = words.flatMap((word) => word.match(/[\p{L}\p{N}]/u) ?? []);
  const chosen = letters.length > 1 ? [letters[0]!, letters[letters.length - 1]!] : letters;
  const arabic = chosen.some((letter) => /\p{Script=Arabic}/u.test(letter));
  return chosen.join(arabic ? NON_JOINER : '').toUpperCase();
}
