/// <reference lib="es2022.intl" />
/**
 * Text for Discord: the ONE place where names are made safe, texts are cut, widths are measured and things are
 * counted. No dependency on discord.js, so the tournament core uses it as well.
 */

// --- width -----------------------------------------------------------------------------------------------------------

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
/** What a reader sees as one character each: a letter with its accents, a joined emoji, a flag. */
export const graphemes = (text: string): string[] =>
  isAscii(text) ? Array.from(text) : Array.from(segmenter.segment(text), ({ segment }) => segment);

const isAscii = (text: string): boolean => /^[\x20-\x7e]*$/.test(text);

/** East Asian wide and full-width characters, and the pictures: two cells in the font of a code block. */
const WIDE =
  /[\u1100-\u115f\u2329\u232a\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]|[\u{1f200}-\u{1f2ff}\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}|\ufe0f|[\u{1f1e6}-\u{1f1ff}]{2}/u;
/** Only marks, joiners and other characters without a width of their own. */
const WIDTHLESS = /^[\p{Mn}\p{Me}\p{Cf}\u200b-\u200f]+$/u;

/** How many cells of a code block a text takes. Not its length: "山" takes two, an accent none. */
export function displayWidth(text: string): number {
  if (isAscii(text)) return text.length;
  let sum = 0;
  for (const segment of graphemes(text)) sum += WIDTHLESS.test(segment) ? 0 : WIDE.test(segment) ? 2 : 1;
  return sum;
}

export const padEnd = (text: string, width: number): string =>
  text + ' '.repeat(Math.max(0, width - displayWidth(text)));
export const padStart = (text: string, width: number): string =>
  ' '.repeat(Math.max(0, width - displayWidth(text))) + text;

/** Cuts to `maxWidth` cells, the "…" that says so included. At least one character stays. */
export function truncate(text: string, maxWidth: number): string {
  if (displayWidth(text) <= maxWidth) return text;
  let kept = '';
  let used = 0;
  for (const segment of graphemes(text)) {
    const cells = displayWidth(segment);
    if (kept !== '' && used + cells > maxWidth - 1) break;
    kept += segment;
    used += cells;
  }
  return `${kept}…`;
}

// --- names -----------------------------------------------------------------------------------------------------------

export const BACKTICKS = /[`\u02cb\uff40]/g;
/** Line breaks, tabs and other control characters: they would break a table row. */
export const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
/** Characters that render as an empty box of some width: a name made of them would look like no name at all. */
const BLANKS = /[\u115f\u1160\u2800\u3164\uffa0]/g;
/**
 * Characters without a width of their own: soft hyphen, joiners, zero-width spaces, direction marks, embeddings,
 * overrides and isolates (which could turn a row around), variation selectors, tags.
 */
const INVISIBLES =
  /[\u00ad\u034f\u061c\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff\ufff9-\ufffb]|[\u{e0000}-\u{e0fff}]/gu;
/** More than two combining marks on one character ("zalgo") tower over the rows above and below. */
const STACKED_MARKS = /(\p{M}{2})\p{M}+/gu;

/**
 * A name that is safe inside a code block: backticks (which could end the block) become apostrophes, line breaks
 * become spaces, invisible and direction-changing characters and stacks of combining marks go, and it is cut to
 * `maxWidth` cells. A name with nothing visible left is shown as "?". Inside a code block (and in what Discord never
 * renders: labels of buttons and menus, names of embed fields) there is neither markdown nor a mention.
 */
export function plainName(name: string, maxWidth: number = 20): string {
  const cleaned = String(name)
    .replace(BACKTICKS, "'")
    .replace(CONTROLS, ' ')
    .replace(BLANKS, ' ')
    .replace(INVISIBLES, '')
    .replace(STACKED_MARKS, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return truncate(cleaned === '' ? '?' : cleaned, maxWidth);
}

/**
 * Text of somebody else (a name, a map, a reason) that is safe in normal message text: markdown is escaped, mentions
 * (@everyone, <@id>, <#id>, <@&id>) are broken up so that they neither render nor ping, and so is everything that
 * Discord would turn into a link (a zero-width space after every dot and slash: "discord.gg/abc" stays readable but
 * is not an invite). `maxWidth` is before the escaping. An underscore between letters does nothing in Discord and stays:
 * maps are called ctf_5_limited, and somebody may copy that.
 */
export function inlineName(name: string, maxWidth: number = 64): string {
  return plainName(name, maxWidth)
    .replace(/[\\*~|>#[\]()<:-]|(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, (match) => `\\${match}`)
    .replace(/[@./]/g, (match) => `${match}\u200b`);
}

/**
 * A name in the title of an embed, where Discord renders bold text and timestamps but neither lists nor headings: only
 * what could do something there is escaped, so "Weekly #1" stays as it is.
 */
export function titleName(name: string, maxWidth: number = 100): string {
  return plainName(name, maxWidth)
    .replace(/[\\*~|[\]<]|(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, (match) => `\\${match}`)
    .replace(/[@./]/g, (match) => `${match}\u200b`);
}

/** The longest name of a map that a command takes; also what is shown of one. */
export const MAX_MAP_NAME = 64;
/** The longest reason an administrator can give; the players get to read all of it. */
export const MAX_REASON = 300;

/** The name of a map in a message. Map names are typed by administrators and by players who propose one. */
export const inlineMap = (map: string): string => inlineName(map, MAX_MAP_NAME);
/** The reason of an administrator, as the players read it. */
export const inlineReason = (reason: string): string => inlineName(reason, MAX_REASON);

// --- counting --------------------------------------------------------------------------------------------------------

/** The word for this many: "team" or "teams", "match" or "matches". */
export const pluralWord = (count: number, word: string): string =>
  count === 1 ? word : `${word}${/(?:s|x|z|ch|sh)$/.test(word) ? 'es' : 's'}`;

/** "1 team", "2 teams", "2 matches". */
export const plural = (count: number, word: string): string => `${count} ${pluralWord(count, word)}`;

// --- cutting ---------------------------------------------------------------------------------------------------------

/** What must not be cut in two: mentions, timestamps, custom emoji, links, escaped characters, bold and code marks. */
const TOKENS =
  /<(?:@[!&]?|#|t:|a?:\w+:)[^<>\s]*>|\[[^\]\n]*\]\([^)\s]*\)|https?:\/\/\S+|\\.|\*\*|```(?:\w+(?=\n))?|~~|\|\|/gsu;

/**
 * At most `max` UTF-16 units of a text, "…" included when something is missing. Never cuts inside a mention, a
 * timestamp, a link, an escape or a character, and closes a code block or bold text that the cut left open.
 */
export function safeCut(text: string, max: number): string {
  if (text.length <= max) return text;
  const attempt = (room: number): string => {
    let end = Math.max(0, room);
    for (const token of text.matchAll(TOKENS)) {
      if (token.index >= end) break;
      if (token.index + token[0].length > end) end = token.index;
    }
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
    let kept = text.slice(0, end).trimEnd();
    const open = (mark: string): boolean => kept.split(mark).length % 2 === 0;
    if (open('```')) return `${kept}\n…\n\`\`\``;
    kept += '…';
    return open('**') ? `${kept}**` : kept;
  };
  // The closing marks take a few characters more.
  for (let room = max - 1; room > 0; room -= 2) {
    const cut = attempt(room);
    if (cut.length <= max) return cut;
  }
  return '…'.slice(0, Math.max(0, max));
}

/**
 * As many whole lines as fit into `max` characters, and a last line that counts the rest (`more`). Nothing is dropped
 * without being counted, and no line is cut in two; only a first line that is too long by itself is.
 */
export function wholeLines(lines: readonly string[], max: number, more: (left: number) => string): string {
  if (lines.join('\n').length <= max) return lines.join('\n');
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const tail = more(lines.length - kept.length - 1).length;
    if (used + line.length + 1 + tail > max) break;
    kept.push(line);
    used += line.length + 1;
  }
  if (kept.length === 0 && lines.length === 1) return safeCut(lines[0], max);
  if (kept.length === 0) kept.push(safeCut(lines[0], Math.max(1, max - more(lines.length - 1).length - 1)));
  return [...kept, more(lines.length - kept.length)].join('\n');
}

/** "a, b, c", or "a, b +5 more" when it would be longer than `max`: no item is cut in two and none is dropped silently. */
export function listed(items: readonly string[], max: number): string {
  const all = items.join(', ');
  if (all.length <= max) return all;
  let kept = 0;
  let used = 0;
  while (kept < items.length && used + items[kept].length + 2 + 12 <= max) used += items[kept++].length + 2;
  if (kept === 0) return safeCut(all, max);
  return `${items.slice(0, kept).join(', ')} +${items.length - kept} more`;
}

/** The lines in as many texts of at most `max` characters as they need; only a line longer than that is cut. */
export function linesInParts(lines: readonly string[], max: number): string[] {
  const parts: string[] = [];
  for (const raw of lines) {
    const line = safeCut(raw, max);
    const last = parts.length - 1;
    if (last >= 0 && parts[last].length + 1 + line.length <= max) parts[last] += `\n${line}`;
    else parts.push(line);
  }
  return parts;
}
