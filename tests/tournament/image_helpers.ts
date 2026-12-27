import {
  advance,
  CommandContext,
  encounterOutcome,
  openEncounters,
  reportGame,
  SettingsOverrides,
  TournamentState,
} from '../../src/tournament';
import { hasClock, hasUnzonedClock } from '../../src/tournament/image';
import type { FontSpec, ImageLayout, LayoutNode, MeasureText, RectNode, TextNode } from '../../src/tournament/image';
import { MINUTE, run, started, system, T0 } from './helpers';

/** A measurer without a canvas: every character is about half its size wide, wide characters a full size. */
export const fakeMeasure: MeasureText = (text: string, font: FontSpec): number => {
  let width = 0;
  for (const char of Array.from(text)) {
    const code = char.codePointAt(0) ?? 0;
    const wide = code >= 0x1100;
    width += font.family === 'mono' ? 0.6 : wide ? 1 : font.weight === 'bold' ? 0.58 : 0.54;
  }
  return width * font.size;
};

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const isRect = (node: LayoutNode): node is RectNode => node.type === 'rect';
export const isText = (node: LayoutNode): node is TextNode => node.type === 'text';

export function textBox(node: TextNode): Box {
  const x = node.align === 'left' ? node.x : node.align === 'right' ? node.x - node.width : node.x - node.width / 2;
  return { x, y: node.y - node.font.size / 2, w: node.width, h: node.font.size };
}

const EPSILON = 0.01;
export const overlap = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w - EPSILON && b.x < a.x + a.w - EPSILON && a.y < b.y + b.h - EPSILON && b.y < a.y + a.h - EPSILON;
export const inside = (inner: Box, outer: Box): boolean =>
  inner.x >= outer.x - EPSILON &&
  inner.y >= outer.y - EPSILON &&
  inner.x + inner.w <= outer.x + outer.w + EPSILON &&
  inner.y + inner.h <= outer.y + outer.h + EPSILON;

/** The roles whose boxes must never overlap one another. */
const SOLID = new Set(['card', 'row', 'podium', 'cell', 'entry']);

/**
 * The invariants every layout has to keep: everything inside the image, no two boxes of content on top of each
 * other, no two texts on top of each other, every text inside the room it was fitted into, and a text that
 * starts in a box also ends in it.
 */
export function checkLayout(layout: ImageLayout): void {
  const page: Box = { x: 0, y: 0, w: layout.width, h: layout.height };
  const problems: string[] = [];
  const rects = layout.nodes.filter(isRect);
  const texts = layout.nodes.filter(isText);

  for (const rect of rects) if (!inside(rect, page)) problems.push(`box outside the image: ${JSON.stringify(rect)}`);
  for (const text of texts) {
    if (!inside(textBox(text), page)) problems.push(`text outside the image: "${text.text}"`);
    if (text.maxWidth !== undefined && text.width > text.maxWidth + EPSILON) {
      problems.push(`text wider than its room: "${text.text}" ${text.width} > ${text.maxWidth}`);
    }
  }
  for (const node of layout.nodes) {
    if (node.type === 'path') {
      for (const [x, y] of node.points) {
        if (x < 0 || y < 0 || x > layout.width || y > layout.height) problems.push(`connector outside: ${node.edge}`);
      }
    }
    if (node.type === 'line') {
      const { x1, y1, x2, y2 } = node;
      if (Math.min(x1, x2, y1, y2) < 0 || Math.max(x1, x2) > layout.width || Math.max(y1, y2) > layout.height) {
        problems.push('line outside the image');
      }
    }
  }

  const solid = rects.filter((rect) => rect.role !== undefined && SOLID.has(rect.role));
  for (let i = 0; i < solid.length; i++) {
    for (let j = i + 1; j < solid.length; j++) {
      if (overlap(solid[i], solid[j])) {
        problems.push(`boxes overlap: ${JSON.stringify(solid[i])} and ${JSON.stringify(solid[j])}`);
      }
    }
  }
  const boxes = texts.map(textBox);
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      if (overlap(boxes[i], boxes[j])) problems.push(`texts overlap: "${texts[i].text}" and "${texts[j].text}"`);
    }
  }
  const cards = rects.filter((rect) => rect.role === 'card' || rect.role === 'podium' || rect.role === 'entry');
  texts.forEach((text, index) => {
    const box = boxes[index];
    const centre: Box = { x: box.x + box.w / 2, y: box.y + box.h / 2, w: 0, h: 0 };
    for (const card of cards) {
      if (inside(centre, card) && !inside(box, card)) problems.push(`text leaves its box: "${text.text}"`);
    }
  });
  if (problems.length > 0) throw new Error(`${problems.length} layout problems:\n${problems.slice(0, 12).join('\n')}`);
}

/**
 * Every text with a "12:34" in it is either a clock time with its zone or the score of a game, by its `kind`; names
 * (of teams, players and the tournament) are what people typed and are not looked at. Returns the time texts.
 */
export function checkTimes(layout: ImageLayout, title?: string): string[] {
  const problems: string[] = [];
  const times: string[] = [];
  for (const node of layout.nodes.filter(isText)) {
    if (node.kind === 'time') {
      times.push(node.text);
      if (!hasClock(node.text) || hasUnzonedClock(node.text)) problems.push(`time without its zone: "${node.text}"`);
      if (node.text.endsWith('…')) problems.push(`time cut off: "${node.text}"`);
    } else if (hasClock(node.text) && node.kind !== 'score' && node.role !== 'name' && node.text !== title) {
      problems.push(`neither tagged as a time nor as a score: "${node.text}"`);
    }
  }
  if (problems.length > 0) throw new Error(problems.join('\n'));
  return times;
}

/** Reports every open encounter (team A wins 10:3 unless `winner` says otherwise) and pairs what follows. */
export function playRound(
  state: TournamentState,
  now: number,
  winner: (index: number) => 'A' | 'B' = () => 'A',
): TournamentState {
  let next = state;
  openEncounters(next).forEach((encounter, index) => {
    for (let game = 1; game <= 9 && !encounterOutcome(next.encounters[encounter.id]).decided; game++) {
      const won = winner(index);
      const score = won === 'A' ? { a: 10, b: index % 8 } : { a: index % 8, b: 10 };
      next = run(next, reportGame(next, { encounterId: encounter.id, gameNumber: game, winner: won, score }, at(now)));
    }
  });
  return run(next, advance(next, at(now)));
}

export const at = (now: number): CommandContext => system(now);

/** A tournament with its first round paired. */
export function begun(count: number, settings: SettingsOverrides = {}, seed: number = 1): TournamentState {
  const state = started(count, settings, seed);
  return run(state, advance(state, at(T0)));
}

export { MINUTE, T0 };
