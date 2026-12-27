/**
 * The canvas side: measuring text and drawing a layout. Thin on purpose, everything that decides what goes where
 * is in the layout files.
 */
import type { Canvas2D, CanvasModule } from './canvas_loader';
import { graphemes } from './draw';
import { FONT_CANDIDATES, MAX_OUTPUT_HEIGHT, MAX_PIXELS, MIN_OUTPUT_WIDTH, MONO_FONT_CANDIDATES } from './theme';
import type { FontSpec, ImageLayout, MeasureText, RectNode, TextNode } from './types';

export interface FontInfo {
  /** The candidate families that are installed, in order of preference. */
  available: string[];
  /** The CSS font-family list names and other text are drawn with. */
  stack: string;
  /** The same for numbers and labels. */
  monoAvailable: string[];
  monoStack: string;
}

interface Tools {
  module: CanvasModule;
  /** One 1x1 canvas for all measuring. */
  context: Canvas2D;
  fonts: FontInfo;
  measure: MeasureText;
}

let tools: Tools | null = null;

/**
 * node-canvas cannot list fonts, so each candidate is measured in front of two generic families: if the width is
 * that of the generic family both times, the candidate is not installed and the fallback was used.
 */
function installed(context: Canvas2D, candidates: readonly string[], generics: [string, string]): string[] {
  const probe = 'mmmmmmmmmmlliWQ@0123456789';
  const widthOf = (family: string): number => {
    context.font = `72px ${family}`;
    return context.measureText(probe).width;
  };
  const generic = generics.map((family) => ({ family, width: widthOf(family) }));
  return candidates.filter((candidate) =>
    generic.some(({ family, width }) => widthOf(`"${candidate}", ${family}`) !== width),
  );
}

function detectFonts(context: Canvas2D): FontInfo {
  const available = installed(context, FONT_CANDIDATES, ['monospace', 'serif']);
  const monoAvailable = installed(context, MONO_FONT_CANDIDATES, ['sans-serif', 'serif']);
  const stackOf = (families: string[], generic: string): string =>
    [...families.map((family) => `"${family}"`), generic].join(', ');
  return {
    available,
    stack: stackOf(available, 'sans-serif'),
    monoAvailable,
    monoStack: stackOf(monoAvailable, 'monospace'),
  };
}

const cssFont = (font: FontSpec, fonts: FontInfo): string =>
  `${font.weight} ${font.size}px ${font.family === 'mono' ? fonts.monoStack : fonts.stack}`;

/** Widths are cached: the same names and numbers are measured again on every update of the image. */
const MAX_CACHED_WIDTHS = 20_000;

export function getTools(module: CanvasModule): Tools {
  if (tools && tools.module === module) return tools;
  const context = module.createCanvas(1, 1).getContext('2d');
  const fonts = detectFonts(context);
  const cache = new Map<string, number>();
  let currentFont = '';
  const measure: MeasureText = (text, font) => {
    const key = `${font.family === 'mono' ? 'm' : 's'}${font.weight === 'bold' ? 'b' : 'n'}${font.size}|${text}`;
    const known = cache.get(key);
    if (known !== undefined) return known;
    const css = cssFont(font, fonts);
    if (css !== currentFont) {
      context.font = css;
      currentFont = css;
    }
    const width = context.measureText(text).width;
    if (cache.size >= MAX_CACHED_WIDTHS) cache.clear();
    cache.set(key, width);
    return width;
  };
  tools = { module, context, fonts, measure };
  return tools;
}

function boxPath(context: Canvas2D, node: RectNode, inset: number): void {
  const x = node.x + inset;
  const y = node.y + inset;
  const w = node.w - 2 * inset;
  const h = node.h - 2 * inset;
  const radius = Math.max(0, Math.min((node.radius ?? 0) - inset, w / 2, h / 2));
  context.beginPath();
  if (radius <= 0) {
    context.rect(x, y, w, h);
    return;
  }
  context.moveTo(x + radius, y);
  context.arcTo(x + w, y, x + w, y + h, radius);
  context.arcTo(x + w, y + h, x, y + h, radius);
  context.arcTo(x, y + h, x, y, radius);
  context.arcTo(x, y, x + w, y, radius);
  context.closePath();
}

function drawText(context: Canvas2D, node: TextNode, fonts: FontInfo): void {
  context.font = cssFont(node.font, fonts);
  context.fillStyle = node.color;
  const left = node.align === 'left' ? node.x : node.align === 'right' ? node.x - node.width : node.x - node.width / 2;
  if (node.font.tracking) {
    // Letter-spacing: character by character from the left edge the layout computed.
    context.textAlign = 'left';
    let x = left;
    for (const part of graphemes(node.text)) {
      context.fillText(part, x, node.y);
      x += context.measureText(part).width + node.font.tracking;
    }
  } else {
    context.textAlign = node.align;
    // The room is only passed when the text is wider than it was measured to be: then it is squeezed.
    const actual = context.measureText(node.text).width;
    const room = node.maxWidth !== undefined && actual > node.maxWidth + 0.5 ? node.maxWidth : undefined;
    if (room !== undefined) context.fillText(node.text, node.x, node.y, room);
    else context.fillText(node.text, node.x, node.y);
  }
  if (node.strike || node.underline) {
    const thickness = Math.max(1.5, node.font.size / 12);
    const y = node.strike ? node.y + node.font.size * 0.04 : node.y + node.font.size * 0.55;
    context.fillRect(left - (node.strike ? 2 : 0), y - thickness / 2, node.width + (node.strike ? 4 : 0), thickness);
  }
}

/**
 * Draws one layout and returns it as a PNG. The canvas is released before returning. Throws, before any memory is
 * taken, for an image beyond the limits (theme.ts): the layout step has already scaled down what can be scaled.
 */
export function paintLayout(module: CanvasModule, layout: ImageLayout): Buffer {
  const { fonts } = getTools(module);
  const width = Math.max(1, Math.round(layout.width * layout.scale));
  const height = Math.max(1, Math.round(layout.height * layout.scale));
  if (width < MIN_OUTPUT_WIDTH || height > MAX_OUTPUT_HEIGHT || width * height > MAX_PIXELS) {
    throw new Error(
      `the content does not fit into one image (${layout.width}x${layout.height}, scaled ${width}x${height})`,
    );
  }
  const canvas = module.createCanvas(width, height);
  try {
    const context = canvas.getContext('2d');
    context.fillStyle = layout.background;
    context.fillRect(0, 0, width, height);
    context.scale(layout.scale, layout.scale);
    context.textBaseline = 'middle';
    for (const node of layout.nodes) {
      if (node.type === 'rect') {
        if (node.fill) {
          boxPath(context, node, 0);
          context.fillStyle = node.fill;
          context.fill();
        }
        if (node.stroke) {
          const lineWidth = node.strokeWidth ?? 1;
          // Inside the box, so a border never makes a box larger than the layout says.
          boxPath(context, node, lineWidth / 2);
          context.strokeStyle = node.stroke;
          context.lineWidth = lineWidth;
          context.setLineDash(node.dash ?? []);
          context.stroke();
          context.setLineDash([]);
        }
      } else if (node.type === 'path') {
        context.beginPath();
        node.points.forEach(([x, y], index) => (index === 0 ? context.moveTo(x, y) : context.lineTo(x, y)));
        context.strokeStyle = node.color;
        context.lineWidth = node.width;
        context.lineJoin = 'miter';
        context.setLineDash(node.dash ?? []);
        context.stroke();
        context.setLineDash([]);
      } else if (node.type === 'line') {
        context.beginPath();
        context.moveTo(node.x1, node.y1);
        context.lineTo(node.x2, node.y2);
        context.strokeStyle = node.color;
        context.lineWidth = node.width;
        context.stroke();
      } else {
        drawText(context, node, fonts);
      }
    }
    // Flat colours: without the row filters the PNG is both smaller and several times faster to encode.
    const filters = module.Canvas?.PNG_FILTER_NONE;
    return canvas.toBuffer('image/png', { compressionLevel: 4, ...(filters !== undefined ? { filters } : {}) });
  } finally {
    // Frees the pixel memory now instead of whenever the garbage collector gets to it.
    canvas.width = 0;
    canvas.height = 0;
  }
}
