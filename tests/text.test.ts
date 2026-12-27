import {
  displayWidth,
  inlineMap,
  inlineName,
  linesInParts,
  listed,
  padEnd,
  padStart,
  plainName,
  plural,
  safeCut,
  titleName,
  truncate,
  wholeLines,
} from '../src/utils/text';

const FAMILY = '👨‍👩‍👧‍👦';

describe('width in cells', () => {
  it.each([
    ['abc', 3],
    ['山田', 4],
    [FAMILY, 2],
    ['🇩🇪', 2],
    ['e\u0301', 1],
    ['a\u200bb', 2],
    ['ｗ', 2],
    ['', 0],
  ])('%j takes %i', (text, cells) => expect(displayWidth(text)).toBe(cells));

  it('pads and cuts by cells, and never through a character', () => {
    expect(padEnd('山', 4)).toBe('山  ');
    expect(padStart('山', 4)).toBe('  山');
    expect(truncate('山田太郎', 5)).toBe('山田…');
    expect(truncate(`ab${FAMILY}cd`, 4)).toBe('ab…');
    expect(truncate(FAMILY + FAMILY, 3)).toBe(`${FAMILY}…`);
  });
});

describe('names of others', () => {
  it('neither format nor ping nor link', () => {
    expect(inlineName('**a** __b__ `c`')).toBe("\\*\\*a\\*\\* \\_\\_b\\_\\_ 'c'");
    expect(inlineName('@everyone')).toBe('@\u200beveryone');
    expect(inlineName('<@123>')).toBe('\\<@\u200b123\\>');
    expect(inlineName('[x](http://y.z)')).not.toMatch(/\]\(|:\/\//);
    expect(inlineName('a\nb')).toBe('a b');
    expect(inlineName('\u202E')).toBe('?');
    expect(inlineName('a\\')).toBe('a\\\\');
  });

  it('leave a map name as it can be typed, and are bounded', () => {
    expect(inlineMap('ctf_5_limited')).toBe('ctf_5_limited');
    expect(inlineMap('_x_')).toBe('\\_x\\_');
    expect(displayWidth(plainName('x'.repeat(100), 20))).toBe(20);
    expect(titleName('Weekly #1 - *x*')).toBe('Weekly #1 - \\*x\\*');
  });
});

it.each([
  [1, 'match', '1 match'],
  [2, 'match', '2 matches'],
  [0, 'team', '0 teams'],
  [1, 'vote', '1 vote'],
])('%i %s', (count, word, text) => expect(plural(count, word)).toBe(text));

describe('safeCut', () => {
  it('leaves what fits', () => expect(safeCut('abc', 3)).toBe('abc'));

  it.each([
    ['a mention', 'hello <@123456789012345678> x', 15, 'hello…'],
    ['a timestamp', 'at <t:1768046970:R> x', 12, 'at…'],
    ['an escape', 'abc\\*defgh', 5, 'abc…'],
    ['bold text', '**bold text** and more', 9, '**bold…**'],
  ])('does not cut through %s', (_what, text, max, cut) => {
    expect(safeCut(text, max)).toBe(cut);
    expect(cut.length).toBeLessThanOrEqual(max);
  });

  it('is within the limit and well formed for every limit', () => {
    const text = `**a** <@123> \\* ${FAMILY} \`\`\`\nrow one\nrow two\n\`\`\` [x](http://y) ~~end~~`;
    for (let max = 8; max < text.length; max++) {
      const cut = safeCut(text, max);
      expect(cut.length).toBeLessThanOrEqual(max);
      expect(cut.split('```').length % 2).toBe(1);
      expect(cut).not.toMatch(/<@\d*(?![\d>])|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    }
  });
});

describe('lists', () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);

  it('wholeLines counts what it leaves out', () => {
    const text = wholeLines(lines, 100, (left) => `+${left} more`);
    const shown = text.split('\n');
    expect(text.length).toBeLessThanOrEqual(100);
    expect(shown[shown.length - 1]).toBe(`+${30 - (shown.length - 1)} more`);
    expect(wholeLines(lines, 1000, () => 'no')).toBe(lines.join('\n'));
  });

  it('listed counts what it leaves out', () => {
    const text = listed(lines, 60);
    const shown = text.split(' +')[0].split(', ');
    expect(text.length).toBeLessThanOrEqual(60);
    expect(text).toMatch(new RegExp(`\\+${30 - shown.length} more$`));
  });

  it('linesInParts keeps every line', () => {
    const parts = linesInParts(lines, 40);
    expect(parts.join('\n')).toBe(lines.join('\n'));
    expect(Math.max(...parts.map(({ length }) => length))).toBeLessThanOrEqual(40);
  });
});
