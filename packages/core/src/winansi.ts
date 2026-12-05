// The characters the standard 14 PDF fonts can show (WinAnsiEncoding), with no PDF library, so
// the editor can check text as it is typed using the same table as the op. A unit test checks it
// against pdf-lib's own encoder for every code point.

/** Code points 0x80-0x9F that WinAnsi maps to typographic characters. */
const EXTRA = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
const EXTRA_SET = new Set([...EXTRA].map((c) => c.codePointAt(0)!));

export function isWinAnsi(codePoint: number): boolean {
  return (
    (codePoint >= 0x20 && codePoint <= 0x7e) ||
    (codePoint >= 0xa0 && codePoint <= 0xff) ||
    EXTRA_SET.has(codePoint)
  );
}

/**
 * The distinct characters in `text` that the standard fonts cannot show, in order of first use.
 * Line breaks and tabs are allowed (the op splits lines and turns tabs into spaces).
 */
export function unsupportedCharacters(text: string): string[] {
  const out = new Set<string>();
  for (const ch of text) {
    if (ch === '\n' || ch === '\r' || ch === '\t') continue;
    if (!isWinAnsi(ch.codePointAt(0)!)) out.add(ch);
  }
  return [...out];
}

/** A short, readable list of characters for messages: “漢”, “字” and 3 more. */
export function listCharacters(chars: string[], max = 5): string {
  const shown = chars
    .slice(0, max)
    .map((c) =>
      /\s/.test(c)
        ? `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`
        : `“${c}”`,
    );
  const rest = chars.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} and ${rest} more` : shown.join(', ');
}
