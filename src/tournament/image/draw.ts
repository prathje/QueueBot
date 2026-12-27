import { plainName } from '../format';
import { label, Theme } from './theme';
import type { Align, FontSpec, LayoutNode, MeasureText, NodeMeta, RectNode, TextKind } from './types';

const ELLIPSIS = '…';

type Segmenter = { segment(text: string): Iterable<{ segment: string }> };
const segmenter: Segmenter | null = (() => {
  const ctor = (Intl as unknown as { Segmenter?: new (locale: string, options: object) => Segmenter }).Segmenter;
  return ctor ? new ctor('en', { granularity: 'grapheme' }) : null;
})();

/** User-perceived characters, so an emoji sequence or a letter with its accents is never cut in half. */
export function graphemes(text: string): string[] {
  return segmenter ? Array.from(segmenter.segment(text), (part) => part.segment) : Array.from(text);
}

/**
 * A user-controlled name as it may be drawn: the core's sanitising (control characters, invisible and
 * direction-changing characters, stacked combining marks) without its cut by character count; the cut happens
 * by rendered width in fitText. Limited to 100 characters so a huge name costs no measuring time.
 */
export function cleanName(name: string): string {
  return plainName(name, 100);
}

/** What the layout step needs from the outside. */
export interface LayoutContext {
  measure: MeasureText;
  theme: Theme;
}

/** Width of a text including its letter-spacing. */
export function textWidth(measure: MeasureText, text: string, font: FontSpec): number {
  const base = measure(text, font);
  return font.tracking ? base + font.tracking * Math.max(0, graphemes(text).length - 1) : base;
}

export interface FittedText {
  text: string;
  width: number;
}

/** `text` if it fits into `maxWidth`, otherwise its longest beginning that fits together with an ellipsis. */
export function fitText(measure: MeasureText, text: string, font: FontSpec, maxWidth: number): FittedText {
  const full = textWidth(measure, text, font);
  if (full <= maxWidth) return { text, width: full };
  const parts = graphemes(text);
  let low = 0;
  let high = parts.length - 1;
  let best: FittedText | null = null;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const candidate = parts.slice(0, middle).join('').trimEnd() + ELLIPSIS;
    const width = textWidth(measure, candidate, font);
    if (width <= maxWidth) {
      best = { text: candidate, width };
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best ?? { text: '', width: 0 };
}

export interface TextOptions extends NodeMeta {
  align?: Align;
  /** The text is cut with an ellipsis to fit this width. */
  maxWidth?: number;
  kind?: TextKind;
  strike?: boolean;
  underline?: boolean;
}

/**
 * The kinds of tag. Without colour they differ by fill and border:
 * 'inverse' black with white text (the strongest: LIVE, CHAMPION), 'outline' a black border, 'quiet' a grey
 * border and grey text, 'onInverse' and 'onInverseOutline' the same on a black background.
 */
export type TagKind = 'inverse' | 'outline' | 'quiet' | 'onInverse' | 'onInverseOutline' | 'live';

export interface TagOptions {
  /** 'right': `x` is the right edge of the tag. Default 'left'. */
  align?: 'left' | 'right';
  size?: number;
}

/** Collects the nodes of one block. Coordinates are relative to the block until it is placed on a page. */
export class Draw {
  readonly nodes: LayoutNode[] = [];
  readonly theme: Theme;

  constructor(readonly context: LayoutContext) {
    this.theme = context.theme;
  }

  rect(x: number, y: number, w: number, h: number, style: Omit<RectNode, 'type' | 'x' | 'y' | 'w' | 'h'> = {}): void {
    this.nodes.push({ type: 'rect', x, y, w, h, ...style });
  }

  line(x1: number, y1: number, x2: number, y2: number, color: string, width: number = 1): void {
    this.nodes.push({ type: 'line', x1, y1, x2, y2, color, width });
  }

  path(
    points: Array<[number, number]>,
    color: string,
    width: number,
    options: { edge?: string; dash?: number[] } = {},
  ): void {
    this.nodes.push({ type: 'path', points, color, width, ...options });
  }

  width(text: string, font: FontSpec): number {
    return textWidth(this.context.measure, text, font);
  }

  /** Draws one line of text centred vertically on `y`. Returns the width it takes (0 if nothing fits). */
  text(text: string, x: number, y: number, font: FontSpec, color: string, options: TextOptions = {}): number {
    const { align = 'left', maxWidth, ...meta } = options;
    const fitted =
      maxWidth === undefined
        ? { text, width: this.width(text, font) }
        : fitText(this.context.measure, text, font, maxWidth);
    if (fitted.text === '') return 0;
    this.nodes.push({
      type: 'text',
      text: fitted.text,
      x,
      y,
      align,
      font,
      color,
      width: fitted.width,
      ...(maxWidth !== undefined ? { maxWidth } : {}),
      ...meta,
    });
    return fitted.width;
  }

  tagWidth(text: string, size: number = 14): number {
    return Math.ceil(this.width(text, label(size, 'bold')) + 2 * Math.round(size * 0.6));
  }

  /** A small upper-case tag in a box, centred vertically on `y`. Returns its width. */
  tag(text: string, x: number, y: number, kind: TagKind, options: TagOptions = {}): number {
    const { colors, accent } = this.theme;
    const size = options.size ?? 14;
    const spec = label(size, 'bold');
    const height = size + 12;
    const width = this.tagWidth(text, size);
    const left = options.align === 'right' ? x - width : x;
    const look: { fill?: string; stroke?: string; color: string } =
      kind === 'live'
        ? { fill: accent ?? colors.ink, color: colors.onInverse }
        : kind === 'inverse'
          ? { fill: colors.ink, color: colors.onInverse }
          : kind === 'outline'
            ? { stroke: colors.ink, color: colors.ink }
            : kind === 'quiet'
              ? { stroke: colors.hairline, color: colors.textMuted }
              : kind === 'onInverse'
                ? { fill: colors.onInverse, color: colors.ink }
                : { stroke: colors.onInverse, color: colors.onInverse };
    this.rect(left, y - height / 2, width, height, {
      role: 'pill',
      radius: this.theme.radius,
      ...(look.fill ? { fill: look.fill } : {}),
      ...(look.stroke ? { stroke: look.stroke, strokeWidth: 1.5 } : {}),
    });
    this.text(text, left + width / 2, y, spec, look.color, { align: 'center' });
    return width;
  }
}

/** Moves the nodes of a block to its place on the page. */
export function translate(nodes: readonly LayoutNode[], dx: number, dy: number): LayoutNode[] {
  return nodes.map((node) => {
    if (node.type === 'line') {
      return { ...node, x1: node.x1 + dx, y1: node.y1 + dy, x2: node.x2 + dx, y2: node.y2 + dy };
    }
    if (node.type === 'path') {
      return { ...node, points: node.points.map(([x, y]): [number, number] => [x + dx, y + dy]) };
    }
    return { ...node, x: node.x + dx, y: node.y + dy };
  });
}
