/**
 * The tournament as an image for Discord: a PNG of the standings, the rounds and the final, in place of several
 * messages of monospace text.
 *
 * Two steps. layout.ts turns a TournamentState into a plain description of boxes and texts (pure, tested without
 * a canvas); painter.ts draws that description with node-canvas. The native `canvas` module is loaded on first
 * use; where it cannot be loaded every render function returns null and the caller falls back to text
 * (format.ts). Nothing here imports discord.js: the caller wraps the buffers in attachments.
 *
 * Look: black on near-white, square corners, hairlines, small upper-case monospace labels; no colour. State is in
 * the form (bold, inverted, dashed, struck through, tagged). The theme is a plain object (theme.ts); LIGHT_THEME
 * is the default, DARK_THEME the same design inverted, and `accent` can give "live" one colour.
 *
 * Times: a picture is forwarded, so every clock time in it carries its zone. buildTimeLabels() (time_labels.ts)
 * makes all of these texts from timestamps and a zone; do not format them by hand.
 *
 * Limits: a PNG is 300 to 2400 pixels wide and has at most 12 million pixels (48 MB of canvas); a taller page is
 * scaled down, and what would then be too narrow to read is not rendered (null).
 *
 * Fonts: the first installed families of FONT_CANDIDATES and MONO_FONT_CANDIDATES (theme.ts), no font files are
 * shipped or downloaded. A server needs one of each, e.g. the package fonts-liberation (in docker-compose.yaml:
 * Liberation Sans and Liberation Mono); characters the font does not have (emoji, CJK) come from whatever
 * fontconfig finds as a fallback, or are drawn as boxes. Names are cut by their measured width, so the layout
 * holds either way.
 */
import type { LayoutPlan, TournamentState } from '../types';
import { loadCanvasModule } from './canvas_loader';
import { buildPlanLayout, buildTournamentLayout, buildTreeLayout } from './layout';
import { FontInfo, getTools, paintLayout } from './painter';
import { buildRegistrationLayout, RegistrationImageData, RegistrationOptions } from './registration';
import type { Theme } from './theme';
import type { LayoutOptions } from './types';
import type { TreeModel } from './tree';
import type { HeaderModel, TournamentPlanData } from './view_model';

export * from './types';
export {
  DARK_THEME,
  DEFAULT_MAX_HEIGHT,
  DESIGN_WIDTH,
  FONT_CANDIDATES,
  LIGHT_THEME,
  MAX_OUTPUT_WIDTH,
  MAX_PIXELS,
  MIN_OUTPUT_WIDTH,
  MONO_FONT_CANDIDATES,
} from './theme';
export type { Theme } from './theme';
export { buildPlanLayout, buildTournamentLayout, buildTreeLayout } from './layout';
export type { EncounterModel, HeaderModel, SideModel } from './view_model';
export { buildPlanViewModel, buildViewModel } from './view_model';
export type { TournamentPlanData, TournamentViewModel } from './view_model';
export { treeBlocks } from './tree';
export type { TreeEdgeModel, TreeModel, TreeNodeModel, TreeRoundModel, TreeStageModel } from './tree';
export { buildRegistrationLayout } from './registration';
export type { RegistrationEntry, RegistrationImageData, RegistrationOptions } from './registration';
export {
  buildTimeLabels,
  formatClock,
  formatDate,
  formatDateTime,
  hasClock,
  hasUnzonedClock,
  timesFromSchedule,
  zoneAbbreviation,
} from './time_labels';
export type { StartTime, TimeLabelInput, TimeLabels } from './time_labels';
export { cleanName, fitText } from './draw';
export type { FontInfo } from './painter';

export type RenderOptions = LayoutOptions;

/** Options of the images that are not drawn from a TournamentState. */
export interface ImageOptions {
  /** Width of the PNG in pixels, 300 to 2400. Default 1200. */
  width?: number;
  /** Tallest image in design pixels before the content is split. Default 2200. */
  maxHeight?: number;
  /** Default LIGHT_THEME. */
  theme?: Theme;
}

/** Whether images can be rendered here (the native canvas module loads). */
export function tournamentImagesAvailable(): boolean {
  return loadCanvasModule() !== null;
}

/** The fonts the images are drawn with on this machine, null without a (working) canvas. For a start-up log line. */
export function tournamentImageFonts(): FontInfo | null {
  const module = loadCanvasModule();
  if (!module) return null;
  try {
    return getTools(module).fonts;
  } catch (error) {
    console.warn(`Tournament image fonts unknown: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * The live overview of a tournament as PNG buffers: one image as long as it fits (16 teams do), several for a
 * bigger field, in reading order. null when no image can be rendered (no canvas, or drawing failed): show the
 * text instead.
 */
export async function renderTournamentImage(state: TournamentState, options: RenderOptions): Promise<Buffer[] | null> {
  const module = loadCanvasModule();
  if (!module) return null;
  try {
    const { measure } = getTools(module);
    return buildTournamentLayout(state, { ...options, measure }).map((layout) => paintLayout(module, layout));
  } catch (error) {
    console.warn(`Tournament image failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** The sign-up list before the start as one PNG, null when no image can be rendered. */
export async function renderRegistrationImage(
  data: RegistrationImageData,
  options: RegistrationOptions = {},
): Promise<Buffer | null> {
  const module = loadCanvasModule();
  if (!module) return null;
  try {
    const { measure } = getTools(module);
    return paintLayout(module, buildRegistrationLayout(data, { ...options, measure }));
  } catch (error) {
    console.warn(`Registration image failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * The planned bracket before the start (no teams needed) as PNG buffers, null when no image can be rendered.
 * `planDataFrom` turns the core's layout plan into the input.
 */
export async function renderPlanImage(plan: TournamentPlanData, options: ImageOptions = {}): Promise<Buffer[] | null> {
  const module = loadCanvasModule();
  if (!module) return null;
  try {
    const { measure } = getTools(module);
    return buildPlanLayout(plan, { ...options, measure }).map((layout) => paintLayout(module, layout));
  } catch (error) {
    console.warn(`Tournament plan image failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** The input of renderPlanImage from what planLayout() chose (`LayoutPlan`: format, rounds, teamCount). */
export function planDataFrom(
  plan: Pick<LayoutPlan, 'format' | 'rounds' | 'teamCount'>,
  extra: Omit<TournamentPlanData, 'format' | 'rounds' | 'teamCount'>,
): TournamentPlanData {
  return { ...extra, format: plan.format, rounds: plan.rounds, teamCount: plan.teamCount };
}

/**
 * Any tree as PNG buffers: for stage types the tournament core does not have yet (a knockout bracket, groups).
 * null when no image can be rendered.
 */
export async function renderTreeImage(
  tree: TreeModel,
  header: HeaderModel,
  options: ImageOptions = {},
): Promise<Buffer[] | null> {
  const module = loadCanvasModule();
  if (!module) return null;
  try {
    const { measure } = getTools(module);
    return buildTreeLayout(tree, header, { ...options, measure }).map((layout) => paintLayout(module, layout));
  } catch (error) {
    console.warn(`Tree image failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
