const unitSeconds: Record<string, number> = {
  ns: 1e-9,
  us: 1e-6,
  µs: 1e-6, // U+00B5
  μs: 1e-6, // U+03BC
  ms: 1e-3,
  s: 1,
  m: 60,
  h: 3600,
};

const part = /^(\d+\.?\d*|\.\d+)([^\d.]+)/;

/**
 * Parses Go's `time.ParseDuration` syntax into seconds: an optional sign and one or more decimal
 * numbers with a unit (`ns`, `us`, `µs`, `ms`, `s`, `m`, `h`), or `0`. `undefined` when `text`
 * is not a duration.
 */
export function parseDuration(text: string): number | undefined {
  let rest = text;
  let sign = 1;
  if (rest.startsWith('-') || rest.startsWith('+')) {
    sign = rest.startsWith('-') ? -1 : 1;
    rest = rest.slice(1);
  }
  if (rest === '0') return 0;
  if (rest === '') return undefined;
  let seconds = 0;
  while (rest !== '') {
    const match = part.exec(rest);
    const scale = unitSeconds[match?.[2] ?? ''];
    if (match === null || scale === undefined) return undefined;
    seconds += Number.parseFloat(match[1] ?? '') * scale;
    rest = rest.slice(match[0].length);
  }
  return sign * seconds;
}
