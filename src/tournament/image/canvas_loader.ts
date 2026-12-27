/**
 * The native `canvas` module (node-canvas), loaded on first use. It links against cairo and pango; where those
 * are missing the bot must still start, so a failed load is remembered and reported as "no canvas".
 *
 * Kept in a module of its own so tests can replace it.
 */

export interface Canvas2D {
  font: string;
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  lineJoin: string;
  textAlign: string;
  textBaseline: string;
  measureText(text: string): { width: number };
  fillText(text: string, x: number, y: number, maxWidth?: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arcTo(x1: number, y1: number, x2: number, y2: number, radius: number): void;
  rect(x: number, y: number, w: number, h: number): void;
  fill(): void;
  stroke(): void;
  setLineDash(segments: number[]): void;
  scale(x: number, y: number): void;
}

export interface CanvasLike {
  width: number;
  height: number;
  getContext(kind: '2d'): Canvas2D;
  toBuffer(mime: 'image/png', config?: { compressionLevel?: number; filters?: number }): Buffer;
}

export interface CanvasModule {
  createCanvas(width: number, height: number): CanvasLike;
  Canvas?: { PNG_FILTER_NONE?: number };
}

let loaded: CanvasModule | null = null;
let failed = false;

export function loadCanvasModule(): CanvasModule | null {
  if (loaded) return loaded;
  if (failed) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const module = require('canvas') as CanvasModule;
    if (typeof module.createCanvas !== 'function') throw new Error('createCanvas is missing');
    loaded = module;
    return loaded;
  } catch (error) {
    failed = true;
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`Tournament images disabled (canvas unavailable): ${message}`);
    return null;
  }
}
