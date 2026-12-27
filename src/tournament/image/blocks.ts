import { Draw, LayoutContext } from './draw';
import { CONTENT_WIDTH, label } from './theme';
import type { LayoutNode } from './types';

/** A piece of a page, laid out from (0, 0) in a box CONTENT_WIDTH wide. A block is never split between pages. */
export interface Block {
  nodes: LayoutNode[];
  height: number;
  /** Space above the block when something precedes it on the page. */
  gap: number;
}

export const BLOCK_GAP = 34;
export const SECTION_TITLE_HEIGHT = 38;

export function block(context: LayoutContext, build: (d: Draw) => number, gap: number = BLOCK_GAP): Block {
  const d = new Draw(context);
  const height = build(d);
  return { nodes: d.nodes, height, gap };
}

/** A section heading: a small upper-case label on a black rule. Returns the height it takes. */
export function sectionTitle(d: Draw, title: string, hint?: string): number {
  const { colors } = d.theme;
  d.line(0, 1, CONTENT_WIDTH, 1, colors.ink, 2);
  const width = d.text(title, 0, 18, label(15, 'bold'), colors.ink);
  if (hint) {
    d.text(hint, CONTENT_WIDTH, 18, label(14), colors.textMuted, {
      align: 'right',
      maxWidth: CONTENT_WIDTH - width - 32,
    });
  }
  return SECTION_TITLE_HEIGHT;
}
