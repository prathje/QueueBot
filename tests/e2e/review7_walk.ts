/** Records everything the bot shows (through the observer of the emulator) and checks it. */
import * as fs from 'fs';
import * as path from 'path';
import { OBSERVER } from '../emulator/discord';

/** Set WALK_SAMPLES to a directory to have everything that was shown written there, one file per surface. */
export const SAMPLES = process.env.WALK_SAMPLES ?? null;

export function sample(name: string, text: string): void {
  if (!SAMPLES) return;
  fs.mkdirSync(SAMPLES, { recursive: true });
  fs.writeFileSync(path.join(SAMPLES, name), text);
}

/** Display names (Discord allows 32 characters) that break tables and markdown. */
export const NASTY = [
  '山田太郎山田太郎山田太郎山田太郎', // full-width
  '👨‍👩‍👧‍👦👨‍👩‍👧‍👦👾🔥', // joined emoji
  'שלום עולם abc', // right to left
  'Z̷̢̛a̴l̶g̸o̵ t̷e̴x̷t̸', // combining marks
  '```js break```', // code block
  '`tick` **bold** __u__ ~~s~~', // markdown
  '@everyone @here', // pings
  '[free nitro](http://evil.example)', // link
  '<@123456789012345678>', // mention
  '||spoiler|| > quote', // spoiler
  'WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWW', // 32 wide letters
  'x', // short
  '# heading', // heading
  'a\\', // trailing backslash
  '\u202Eevil reversed', // direction override
  'under_score_name_', // italics
];

const wide =
  /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|[\u{1f300}-\u{1faff}]|[\u{20000}-\u{3fffd}]/u;
/** How many cells a terminal-like font needs: wide characters two, marks and joiners none. */
export function cells(text: string): number {
  let sum = 0;
  for (const { segment } of new (Intl as any).Segmenter('en', { granularity: 'grapheme' }).segment(text)) {
    if (/^[\p{Mn}\p{Cf}]+$/u.test(segment)) continue;
    sum += wide.test(segment) ? 2 : 1;
  }
  return sum;
}

export function draw(shown: any, kind: string): string {
  if (kind === 'modal') {
    return [
      `[FORM] ${shown.title}`,
      ...shown.inputs.map(
        (i: any) => `  (${i.label}) placeholder="${i.placeholder}" value="${i.value}" max=${i.maxLength}`,
      ),
    ].join('\n');
  }
  const out: string[] = [];
  if (shown.content) out.push(shown.content);
  for (const embed of shown.embeds) {
    out.push(`[EMBED] ${embed.title ?? ''}`, embed.description ?? '');
    for (const f of embed.fields) out.push(`  [${f.name}]\n${f.value}`);
    if (embed.footer?.text) out.push(`  (footer) ${embed.footer.text}`);
  }
  for (const b of shown.buttons) out.push(`  <button ${b.label}${b.disabled ? ' (disabled)' : ''}>`);
  for (const s of shown.selects)
    out.push(
      `  <menu ${s.placeholder}>`,
      ...s.options.map((o: any) => `     - ${o.label}${o.description ? ` | ${o.description}` : ''}`),
    );
  if (shown.files.length) out.push(`  <files ${shown.files.map((f: any) => f.name).join(', ')}>`);
  return out.join('\n');
}

export class Walk {
  surface = 'boot';
  private readonly bySurface = new Map<string, Map<string, string>>();
  readonly problems = new Map<string, Set<string>>();
  readonly widths = new Map<string, number>();
  count = 0;

  constructor(
    private readonly prefix: string,
    private readonly data: string,
  ) {
    OBSERVER.rejected.length = 0;
    OBSERVER.seen = (shown, kind) => this.see(shown, kind);
  }

  problem(kind: string, detail: string): void {
    const known = this.problems.get(kind) ?? new Set();
    known.add(`${this.surface}: ${detail}`);
    this.problems.set(kind, known);
  }

  private see(shown: any, kind: string): void {
    this.count++;
    const text = draw(shown, kind);
    const where = kind === 'modal' ? 'form' : shown.ephemeral ? 'ephemeral' : `#${shown.channel?.name ?? 'DM'}`;
    const samples = this.bySurface.get(this.surface) ?? new Map();
    const shape = text.replace(/\d+/g, '0').slice(0, 60) + where;
    if (samples.size < 40 && (!samples.has(shape) || samples.get(shape).length < text.length))
      samples.set(shape, `--- ${where} (${text.length} chars)\n${text}`);
    this.bySurface.set(this.surface, samples);
    this.check(text);
  }

  private check(all: string): void {
    // Plain text for Discord: forms, buttons, menus, field names and code blocks. Escaped characters mean nothing.
    const text = all
      .split('\n')
      .map((line) =>
        /^\[FORM\]|^  \(|^  <button|^  <menu|^     - |^  \[.*\]$/.test(line) ? line.replace(/[<@\[]/g, '_') : line,
      )
      .join('\n')
      .replace(/```[\s\S]*?```/g, (block) => block.replace(/[<@\[]/g, '_'))
      .replace(/\\[<\[@]/g, '__');
    const near = (re: RegExp): string | null => {
      const m = re.exec(text);
      return m && text.slice(Math.max(0, m.index - 60), m.index + 60).replace(/\n/g, '⏎');
    };
    const tests: Array<[string, RegExp]> = [
      ['placeholder', /\bundefined\b|\bNaN\b|\[object |\bnull\b/],
      [
        'plural',
        /(?<![\d.:,])\b1 (?:players|teams|matches|matchs|minutes|votes|rounds|games|encounters|members|points|hours|seconds)\b/,
      ],
      ['typo', /\bmatchs\b/],
      ['cut mention', /<(?:@&|@|#)(?!&)\d*(?![\d>])|<t:\d*(?![\d:])|<t:\d+:(?![a-zA-Z]>)/],
      ['lone surrogate', /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/],
      ['live link', /\[free nitro\]\(http/],
      ['live ping', /@everyone/],
      ['cut ellipsis', /<[@#t][^>]*…/],
    ];
    for (const [name, re] of tests) {
      const at = near(re);
      if (at) this.problem(name, at);
    }
    if ((text.match(/```/g) ?? []).length % 2) this.problem('open code block', text.slice(-200));
    const outside = text.replace(/```[\s\S]*?```/g, '');
    for (const line of outside.split('\n')) {
      if (line.startsWith('  <') || line.startsWith('     -') || line.startsWith('[FORM]')) continue;
      const plain = line.replace(/\\[\\*_`~|]/g, '').replace(/`[^`]*`/g, '');
      if ((plain.match(/\*\*/g) ?? []).length % 2) this.problem('unbalanced bold', line.slice(-160));
    }
    for (const block of text.matchAll(/```(?:\w+\n)?([\s\S]*?)```/g)) {
      const lines = block[1].split('\n').filter((l) => l.trim());
      const widest = Math.max(0, ...lines.map(cells));
      this.widths.set(this.surface, Math.max(this.widths.get(this.surface) ?? 0, widest));
    }
  }

  finish(): void {
    OBSERVER.seen = null;
    for (const [surface, samples] of this.bySurface) {
      sample(
        `${this.prefix}-${surface.replace(/[^\w-]+/g, '_')}.txt`,
        `Surface: ${surface}\nData: ${this.data}\n\n${[...samples.values()].join('\n\n')}\n`,
      );
    }
    for (const rejected of new Set(OBSERVER.rejected)) this.problem('REFUSED BY DISCORD', rejected);
  }

  summary(): string {
    return [...this.problems]
      .map(
        ([kind, all]) =>
          `${kind} (${all.size})\n${[...all]
            .slice(0, 7)
            .map((x) => `   ${x}`)
            .join('\n')}`,
      )
      .join('\n');
  }
}
