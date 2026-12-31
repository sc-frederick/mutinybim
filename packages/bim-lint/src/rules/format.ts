/** Plain-words measurements for messages: feet-and-inches like a drawing, inches for small gaps. */

const MM_PER_IN = 25.4;
const MM_PER_FT = 304.8;

export function inches(mm: number): string {
  const v = Math.round((mm / MM_PER_IN) * 4) / 4;
  return `${v} in.`;
}

export function feetInches(mm: number): string {
  const sign = mm < 0 ? "-" : "";
  const totalIn = Math.round(Math.abs(mm) / MM_PER_IN);
  const ft = Math.floor(totalIn / 12);
  const inch = totalIn - ft * 12;
  return `${sign}${ft}'-${inch}"`;
}

export function feet(mm: number, digits = 1): number {
  return Math.round((mm / MM_PER_FT) * 10 ** digits) / 10 ** digits;
}

/** Eight-point compass direction from `from` to `to` in plan (plan north is +y). */
export function compass(dx: number, dy: number): string {
  if (Math.hypot(dx, dy) < 1) return "here";
  const names = ["E", "NE", "N", "NW", "W", "SW", "S", "SE"];
  const a = Math.atan2(dy, dx);
  const i = ((Math.round(a / (Math.PI / 4)) % 8) + 8) % 8;
  return names[i] as string;
}

/** Ends in a number that isn't part of a tag: 2 of "(2", 10 of 9'-10, but not of RTU-2 or A1.01. */
const ENDS_IN_NUMBER = /(?:^|\.\.|Ø|mm\/|[\d"'][x×]|[^\p{L}\d._/−-])[-−]?\d[\d.,'"-]*(?<!,)$/u;

/** Whether `next` belongs to the number `word` ends in: 2 800, 10 1/8", 120 mm. */
const continues = (word: string, next: string) =>
  /^mm(?![\p{L}\d])/u.test(next) ? /\d$/.test(word) : /^(?:\d{3}(?!\d)|\d+\/\d)/.test(next) && ENDS_IN_NUMBER.test(word);

/** Text cut to `max` characters. A cut inside a number moves back to before its word, so 0'-1" never reads as 0. */
export function clip(text: string, max = 160): string {
  if (text.length <= max) return text;
  const cut = max - 1;
  const words = [...text.slice(0, max + 40).matchAll(/\S+/g)];
  let at = words.findIndex((w) => w.index + w[0].replace(/[),.;:\]]+$/, "").length > cut);
  const word = words[at];
  let end = cut;
  if (word) {
    // The number in a word such as 12-sided is whole once the cut is past it.
    const whole = /^[^\p{L}\d]*\d+(?=-[^\d]+$)/u.exec(word[0])?.[0].length ?? word[0].length;
    if (/\d/.test(word[0]) && word.index < cut && cut < word.index + whole) end = word.index;
    for (; at > 0 && continues(words[at - 1]![0], words[at]![0]); at--) end = words[at - 1]!.index;
  }
  const kept = text.slice(0, end).trimEnd();
  // Losing more than this costs more than it saves: a short name label, a path, or text written without spaces.
  return `${kept && cut - kept.length <= max * 0.15 ? kept : text.slice(0, cut).trimEnd()}…`;
}
