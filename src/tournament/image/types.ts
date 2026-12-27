/**
 * The drawing description the layout step produces and the painter draws. Plain JSON: numbers, strings, arrays.
 * All coordinates are in design pixels (the design is DESIGN_WIDTH wide); the painter scales them to the
 * requested output width.
 */
import type { Side } from '../types';
import type { Theme } from './theme';

export interface FontSpec {
  /** Pixels. */
  size: number;
  weight: 'normal' | 'bold';
  /** Default 'sans'. 'mono' for numbers and small labels. */
  family?: 'sans' | 'mono';
  /** Extra space after every character, in pixels (letter-spacing). Only meant for short upper-case labels. */
  tracking?: number;
}

/**
 * Width of `text` in design pixels when drawn with `font`, without its `tracking` (the layout adds that itself).
 * Injected, so the layout needs no canvas.
 */
export type MeasureText = (text: string, font: FontSpec) => number;

export type Align = 'left' | 'center' | 'right';

/**
 * What a node stands for, for tests and for anybody who wants to post-process a layout:
 * - 'card': an encounter (also the final and the placeholders of rounds that are not paired yet)
 * - 'row': a row of the standings
 * - 'podium': one of the podium boxes
 * - 'cell': a cell of the cross table
 * - 'entry': a name of the registration view
 * - 'pill': a status tag; 'panel', 'bar', 'highlight': decoration inside or behind other boxes
 * - 'name': the text of a team name
 */
export type NodeRole = 'card' | 'row' | 'podium' | 'cell' | 'entry' | 'pill' | 'panel' | 'bar' | 'highlight' | 'name';

export interface NodeMeta {
  role?: NodeRole;
  teamId?: string;
  encounterId?: string;
  /** Cross table: whose view the cell shows. */
  side?: Side;
}

export interface RectNode extends NodeMeta {
  type: 'rect';
  x: number;
  y: number;
  w: number;
  h: number;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  radius?: number;
  dash?: number[];
}

/**
 * What a text with a "12:34" in it means: 'time' a clock time, which must carry its zone (time_labels.ts), 'score'
 * the score of a game. Every such text has one of the two, except for names that people choose.
 */
export type TextKind = 'time' | 'score';

export interface TextNode extends NodeMeta {
  type: 'text';
  kind?: TextKind;
  /** Already cut to fit, with an ellipsis if something was cut. */
  text: string;
  /** Anchor: the left edge, the centre or the right edge of the text, by `align`. */
  x: number;
  /** Vertical centre of the line. */
  y: number;
  align: Align;
  font: FontSpec;
  color: string;
  /** Measured width of `text`. */
  width: number;
  /** The room the text was fitted into. The painter squeezes the text should its own measuring disagree. */
  maxWidth?: number;
  /** A line through the text: a team that has left. */
  strike?: boolean;
  /** A rule below the text: the value that decided a tie. */
  underline?: boolean;
}

export interface LineNode {
  type: 'line';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  width: number;
}

/** A connector: straight segments from point to point. */
export interface PathNode {
  type: 'path';
  points: Array<[number, number]>;
  color: string;
  width: number;
  dash?: number[];
  /** Which edge of the tree this is: "<from>><to node>:<slot>", or "<stage>>" for the bracket that closes a stage. */
  edge?: string;
}

export type LayoutNode = RectNode | TextNode | LineNode | PathNode;

export interface ImageLayout {
  /** Design pixels. */
  width: number;
  height: number;
  /** Output pixels per design pixel. */
  scale: number;
  /** Name of the theme the colours come from. */
  theme: string;
  background: string;
  nodes: LayoutNode[];
}

/**
 * Text the caller supplies, because the image cannot know the time zone and cannot count down. Build it with
 * buildTimeLabels() (time_labels.ts), not by hand: an image is forwarded, so every time in it needs its zone.
 */
export interface ImageLabels {
  /** The date of the tournament, e.g. "Starts Sat 2 Jan, 20:00 CET". Shown until the first round is paired. */
  start?: string;
  /**
   * The day of the tournament, e.g. "Sat 2 Jan". Shown in front of the summary once `start` no longer is (from the
   * first round on, also when it is completed or cancelled), so that a forwarded image says when it was.
   */
  date?: string;
  /** When the tournament is expected to end, e.g. "about 21:45 CET". Shown while it is running. */
  expectedEnd?: string;
  /** Replaces the status in the top right corner ("ROUND 3 OF 4 · LIVE"). */
  status?: string;
  /** Replaces the line below the title ("Swiss · 4 rounds + final · 8 teams"). */
  summary?: string;
  /** Small print at the bottom, e.g. "Updated Sat 2 Jan, 20:31 CET". */
  footer?: string;
  /** Per round (1-based): its start as text, e.g. { 3: "~20:45 CET" }. Shown below the title of the round. */
  rounds?: Record<number, string>;
  /** The start of the final as text. */
  final?: string;
}

export type TournamentView = 'auto' | 'tree' | 'crossTable';

export interface LayoutOptions {
  /** Epoch milliseconds: decides what counts as running. The image code never reads a clock. */
  now: number;
  /**
   * 'tree' (also 'auto', the default): the bracket, every encounter of every round as a box, the final at the far
   * right. 'crossTable': teams x teams in place of the rounds, round robin of up to 20 teams only (a Swiss
   * tournament and a bigger field, whose table would not fit, get the tree).
   */
  view?: TournamentView;
  labels?: ImageLabels;
  /**
   * Width of the PNG in pixels, 300 to 2400 (other values are clamped). Default 1200. The design is always laid
   * out 1200 wide and scaled. An image that would have more than 12 million pixels comes out narrower.
   */
  width?: number;
  /** Tallest page in design pixels before the content is split into several images. Default 2200. */
  maxHeight?: number;
  /** Colours and corners. Default LIGHT_THEME: black on near-white. */
  theme?: Theme;
}
