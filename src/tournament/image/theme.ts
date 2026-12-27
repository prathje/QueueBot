import type { FontSpec } from './types';

/** The layout is always computed for this width; other output widths are a scale of it. */
export const DESIGN_WIDTH = 1200;
export const DEFAULT_MAX_HEIGHT = 2200;
/** Width of the PNG: narrower is unreadable, wider than twice the design adds nothing but memory. */
export const MIN_OUTPUT_WIDTH = 300;
export const MAX_OUTPUT_WIDTH = 2400;
/**
 * Most pixels of one image. The canvas takes four bytes for each, so an image never needs more than 48 MB. A page
 * of the default size has 2.6 million, at the full 2400 width 10.6 million.
 */
export const MAX_PIXELS = 12_000_000;
/** Cairo cannot make a surface with a longer side than 32767. */
export const MAX_OUTPUT_HEIGHT = 32_000;
export const PAGE_PADDING = 40;
export const CONTENT_WIDTH = DESIGN_WIDTH - 2 * PAGE_PADDING;

/**
 * The look of an image as plain data. Everything is drawn with these few tones; state is told apart by weight,
 * inversion (white on black), rules, dashes and small tags, never by colour alone.
 */
export interface Theme {
  name: string;
  colors: {
    /** Background of the image. */
    paper: string;
    /** Background of boxes. */
    surface: string;
    /** A slightly darker surface: lost cells, notes. */
    surfaceAlt: string;
    /** Clearly darker: cells that mean "nothing here". */
    surfaceDim: string;
    /** Strongest tone: rules, borders of what matters, the fill of inverted boxes. */
    ink: string;
    text: string;
    textSecondary: string;
    textMuted: string;
    /** Thin borders and separators. */
    hairline: string;
    /** Connectors that are not decided yet. */
    connector: string;
    /** Text on an inverted box, and its quieter variant. */
    onInverse: string;
    onInverseMuted: string;
  };
  /**
   * One optional accent for what is being played right now (the LIVE tag and the border of a live box). null:
   * "live" is shown by inversion like everything else, and the image stays strictly monochrome.
   */
  accent: string | null;
  /** Corner radius of boxes. */
  radius: number;
}

/**
 * Black on near-white with a handful of greys, square corners and hairlines: the default. The tones follow the
 * neutral scale of a typical "blueprint" style: paper #faf9f9, ink #000, text #1a1c1c, hairlines #cfc4c5.
 */
export const LIGHT_THEME: Theme = {
  name: 'light',
  colors: {
    paper: '#faf9f9',
    surface: '#ffffff',
    surfaceAlt: '#efeeee',
    surfaceDim: '#dddcdc',
    ink: '#000000',
    text: '#1a1c1c',
    textSecondary: '#4c4546',
    textMuted: '#6e6667',
    hairline: '#cfc4c5',
    connector: '#8a8182',
    onInverse: '#ffffff',
    onInverseMuted: '#c6c6c6',
  },
  accent: null,
  radius: 0,
};

/** The same design white on near-black, for whoever prefers the image to blend into a dark client. */
export const DARK_THEME: Theme = {
  name: 'dark',
  colors: {
    paper: '#1a1b1e',
    surface: '#232428',
    surfaceAlt: '#2b2d31',
    surfaceDim: '#3a3c42',
    ink: '#ffffff',
    text: '#f2f3f5',
    textSecondary: '#c4c9ce',
    textMuted: '#9a9fa7',
    hairline: '#4a4d55',
    connector: '#7b808a',
    onInverse: '#000000',
    onInverseMuted: '#3f4147',
  },
  accent: null,
  radius: 0,
};

export const sans = (size: number, weight: FontSpec['weight'] = 'normal'): FontSpec => ({ size, weight });
export const bold = (size: number): FontSpec => ({ size, weight: 'bold' });
/** Numbers: the same width for every digit, so columns line up. */
export const mono = (size: number, weight: FontSpec['weight'] = 'normal'): FontSpec => ({
  size,
  weight,
  family: 'mono',
});
/** Small upper-case labels: monospace, letter-spaced. */
export const label = (size: number, weight: FontSpec['weight'] = 'normal'): FontSpec => ({
  size,
  weight,
  family: 'mono',
  tracking: Math.round(size * 0.1 * 10) / 10,
});

/**
 * Font families in order of preference; the painter uses those that are installed. Liberation Sans and
 * Liberation Mono are what the Docker image has (package fonts-liberation); Liberation Sans has the metrics of
 * Arial, so a development machine with Arial lays out the same.
 */
export const FONT_CANDIDATES = [
  'Liberation Sans',
  'Arial',
  'Helvetica Neue',
  'Helvetica',
  'DejaVu Sans',
  'Noto Sans',
  'Segoe UI',
  'Roboto',
] as const;

export const MONO_FONT_CANDIDATES = [
  'Liberation Mono',
  'Menlo',
  'DejaVu Sans Mono',
  'SF Mono',
  'Consolas',
  'Noto Sans Mono',
  'Courier New',
] as const;
