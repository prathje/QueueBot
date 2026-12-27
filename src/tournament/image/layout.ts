/**
 * The layout step: view model -> boxes, lines and texts with positions. Pure and deterministic; the only things
 * it needs from the outside are a function that measures text and a theme, so it runs (and is tested) without a
 * canvas.
 */
import type { TournamentState } from '../types';
import { Block, block, BLOCK_GAP, sectionTitle } from './blocks';
import { Draw, LayoutContext, TagKind, translate } from './draw';
import {
  bold,
  CONTENT_WIDTH,
  DEFAULT_MAX_HEIGHT,
  DESIGN_WIDTH,
  label,
  LIGHT_THEME,
  MAX_OUTPUT_HEIGHT,
  MAX_OUTPUT_WIDTH,
  MAX_PIXELS,
  MIN_OUTPUT_WIDTH,
  mono,
  PAGE_PADDING,
  sans,
  Theme,
} from './theme';
import { hasClock } from './time_labels';
import { treeBlocks, TreeModel } from './tree';
import type { FontSpec, ImageLayout, LayoutNode, LayoutOptions, MeasureText, TextKind } from './types';
import {
  buildPlanViewModel,
  buildViewModel,
  CrossModel,
  HeaderModel,
  LegendItem,
  PodiumEntry,
  StatusTone,
  TableModel,
  TournamentPlanData,
  TournamentViewModel,
} from './view_model';

const COLUMN_GAP = 20;

// ---------------------------------------------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------------------------------------------

export interface BandModel {
  title: string;
  tag: { text: string; kind: TagKind };
  /** Lines below the title. `strong` lines are bold. The value on the right is a time. */
  lines: Array<{ text: string; kind?: TextKind; strong?: boolean; rightLabel?: string; rightValue?: string }>;
}

const BAND_LINE_HEIGHT = 36;

/**
 * The top of every image: a black band over the full width with the title, a status tag and a few lines. It is
 * what frames the image in a dark client, where the light page would otherwise float.
 */
export function bandBlock(context: LayoutContext, band: BandModel): Block {
  return block(
    context,
    (d) => {
      const { colors } = d.theme;
      const height = 60 + Math.max(1, band.lines.length) * BAND_LINE_HEIGHT + 14;
      d.rect(-PAGE_PADDING, -PAGE_PADDING, DESIGN_WIDTH, height + PAGE_PADDING, { fill: colors.ink, role: 'panel' });
      const tagWidth = d.tag(band.tag.text, CONTENT_WIDTH, 26, band.tag.kind, { align: 'right', size: 17 });
      d.text(band.title, 0, 26, bold(44), colors.onInverse, { maxWidth: CONTENT_WIDTH - tagWidth - 28 });
      band.lines.forEach((line, index) => {
        const y = 60 + index * BAND_LINE_HEIGHT + BAND_LINE_HEIGHT / 2;
        let right = CONTENT_WIDTH;
        if (line.rightValue) {
          const labelFont = label(15);
          const labelText = line.rightLabel ?? '';
          const labelWidth = labelText ? d.width(labelText, labelFont) : 0;
          const valueWidth = d.text(line.rightValue, right, y, bold(24), colors.onInverse, {
            align: 'right',
            maxWidth: CONTENT_WIDTH / 2 - labelWidth - 12,
            kind: 'time',
          });
          right -= valueWidth + 12;
          if (labelText) d.text(labelText, right, y + 1, labelFont, colors.onInverseMuted, { align: 'right' });
          right -= labelWidth + 32;
        }
        d.text(
          line.text,
          0,
          y,
          sans(24, line.strong ? 'bold' : 'normal'),
          line.strong ? colors.onInverse : colors.onInverseMuted,
          {
            maxWidth: right,
            ...(line.kind ? { kind: line.kind } : {}),
          },
        );
      });
      return height;
    },
    0,
  );
}

const TONE_TAG: Record<StatusTone, TagKind> = {
  live: 'onInverse',
  gold: 'onInverse',
  neutral: 'onInverseOutline',
  warn: 'onInverseOutline',
  danger: 'onInverseOutline',
};

export function headerBlock(context: LayoutContext, header: HeaderModel, page: number, pages: number): Block {
  const summary = pages > 1 ? `${header.summary} · image ${page} of ${pages}` : header.summary;
  return bandBlock(context, {
    title: header.title,
    tag: { text: header.status.text, kind: TONE_TAG[header.status.tone] },
    lines: [
      ...(header.start ? [{ text: header.start, strong: true, kind: 'time' as const }] : []),
      {
        text: summary,
        ...(header.expectedEnd ? { rightLabel: 'EXPECTED END', rightValue: header.expectedEnd } : {}),
      },
    ],
  });
}

function warningBlock(context: LayoutContext, text: string): Block {
  return block(context, (d) => {
    const { colors } = d.theme;
    d.rect(0, 0, CONTENT_WIDTH, 48, { fill: colors.surfaceAlt, role: 'panel' });
    d.rect(0, 0, 6, 48, { fill: colors.ink, role: 'bar' });
    const tagWidth = d.tag('NOTE', 22, 24, 'inverse', { size: 13 });
    d.text(text, 22 + tagWidth + 14, 24, sans(20), colors.text, { maxWidth: CONTENT_WIDTH - 22 - tagWidth - 14 - 16 });
    return 48;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Standings
// ---------------------------------------------------------------------------------------------------------------

/** From this many rows on the table is set in two columns. */
const DENSE_TABLE_FROM = 11;

function tableBlock(context: LayoutContext, table: TableModel): Block {
  return block(context, (d) => {
    const { colors } = d.theme;
    const top = sectionTitle(d, table.title);
    const dense = table.rows.length >= DENSE_TABLE_FROM;
    const columnCount = dense ? 2 : 1;
    const gapBetween = 28;
    const columnWidth = (CONTENT_WIDTH - (columnCount - 1) * gapBetween) / columnCount;
    const perColumn = Math.ceil(table.rows.length / columnCount);
    const size = dense ? 22 : 24;
    const rowHeight = dense ? 38 : 44;
    const headHeight = 30;
    const headFont = label(13);
    const statGap = dense ? 16 : 30;
    const edge = dense ? 12 : 16;

    const valueFont = (key: string): FontSpec => mono(size - 2, key === 'points' ? 'bold' : 'normal');
    const statWidths = table.columns.map((column) =>
      Math.max(
        d.width(column.label, headFont),
        ...table.rows.map((row) => d.width(row.cells[column.key], valueFont(column.key))),
      ),
    );
    const rankFont = mono(size - 2, 'bold');
    const rankWidth = Math.max(d.width('#', headFont), ...table.rows.map((row) => d.width(String(row.rank), rankFont)));

    for (let c = 0; c < columnCount; c++) {
      const x0 = c * (columnWidth + gapBetween);
      const rows = table.rows.slice(c * perColumn, (c + 1) * perColumn);
      if (rows.length === 0) continue;
      const headY = top + headHeight / 2 - 2;
      const rankRight = x0 + edge + rankWidth;
      const nameX = rankRight + (dense ? 14 : 20);
      d.text('#', rankRight, headY, headFont, colors.textMuted, { align: 'right' });
      d.text('TEAM', nameX, headY, headFont, colors.textMuted);
      const statRight: number[] = [];
      let cursor = x0 + columnWidth - edge;
      for (let s = table.columns.length - 1; s >= 0; s--) {
        statRight[s] = cursor;
        d.text(table.columns[s].label.toUpperCase(), cursor, headY, headFont, colors.textMuted, { align: 'right' });
        cursor -= statWidths[s] + statGap;
      }
      const nameRoom = Math.max(40, cursor - nameX);
      d.line(x0, top + headHeight - 0.5, x0 + columnWidth, top + headHeight - 0.5, colors.ink, 1);

      rows.forEach((row, index) => {
        const y = top + headHeight + index * rowHeight;
        const centre = y + rowHeight / 2;
        d.rect(x0, y, columnWidth, rowHeight, {
          role: 'row',
          teamId: row.teamId,
          ...(row.finalist ? { fill: colors.surface } : {}),
        });
        d.line(x0, y + rowHeight - 0.5, x0 + columnWidth, y + rowHeight - 0.5, colors.hairline, 1);
        if (row.finalist) d.rect(x0, y, 5, rowHeight - 1, { fill: colors.ink, role: 'bar' });
        const dim = row.withdrawn;
        d.text(String(row.rank), rankRight, centre, rankFont, dim ? colors.textMuted : colors.ink, { align: 'right' });
        table.columns.forEach((column, s) => {
          const decided = !dim && row.decidedColumn === column.key;
          const color = dim ? colors.textMuted : column.key === 'points' || decided ? colors.ink : colors.textSecondary;
          d.text(row.cells[column.key], statRight[s], centre, valueFont(column.key), color, {
            align: 'right',
            ...(decided ? { underline: true } : {}),
          });
        });
        const tag = row.withdrawn ? 'OUT' : row.decidedTag?.toUpperCase();
        const tagWidth = tag ? d.tagWidth(tag, 12) + 12 : 0;
        const nameWidth = d.text(
          row.name,
          nameX,
          centre,
          sans(size, row.finalist ? 'bold' : 'normal'),
          dim ? colors.textMuted : colors.text,
          { maxWidth: nameRoom - tagWidth, role: 'name', teamId: row.teamId, ...(dim ? { strike: true } : {}) },
        );
        if (tag) d.tag(tag, nameX + nameWidth + 12, centre, row.withdrawn ? 'outline' : 'quiet', { size: 12 });
      });
    }
    return top + headHeight + perColumn * rowHeight;
  });
}

const FOOTER_FONT = label(13);

/** The small print at the bottom right, centred vertically on `y`. */
export function drawFooter(d: Draw, footer: string, y: number): void {
  d.text(footer, CONTENT_WIDTH, y, FOOTER_FONT, d.theme.colors.textMuted, {
    align: 'right',
    maxWidth: CONTENT_WIDTH,
    ...(hasClock(footer) ? { kind: 'time' as const } : {}),
  });
}

function legendBlock(context: LayoutContext, items: LegendItem[], footer: string | undefined): Block {
  return block(
    context,
    (d) => {
      const { colors } = d.theme;
      const spec = sans(17);
      const lineHeight = 26;
      let x = 0;
      let line = 0;
      for (const item of items) {
        const mark = item.mark ? 24 : 0;
        const width = mark + d.width(item.text, spec);
        if (x > 0 && x + width > CONTENT_WIDTH) {
          x = 0;
          line++;
        }
        const y = line * lineHeight + lineHeight / 2;
        if (item.mark === 'rule') d.rect(x, y - 9, 5, 18, { fill: colors.ink, role: 'bar' });
        if (item.mark === 'underline') {
          d.text('0', x, y, mono(16), colors.ink, { underline: true });
        }
        d.text(item.text, x + mark, y, spec, colors.textMuted, { maxWidth: CONTENT_WIDTH - x - mark });
        x += width + 36;
      }
      if (footer) {
        const footerWidth = Math.min(d.width(footer, FOOTER_FONT), CONTENT_WIDTH);
        if (x > 0 && x + footerWidth > CONTENT_WIDTH) line++;
        drawFooter(d, footer, line * lineHeight + lineHeight / 2);
      }
      return (line + 1) * lineHeight;
    },
    14,
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Podium
// ---------------------------------------------------------------------------------------------------------------

const PODIUM = [
  { height: 172, nameSize: 32 },
  { height: 150, nameSize: 28 },
  { height: 134, nameSize: 26 },
];

/** First place inverted, second with a heavy border, third with a hairline: three steps without a colour. */
function podiumBlock(context: LayoutContext, podium: PodiumEntry[]): Block {
  return block(context, (d) => {
    const { colors, radius } = d.theme;
    const top = sectionTitle(d, 'FINAL RANKING') + 4;
    const width = (CONTENT_WIDTH - 2 * COLUMN_GAP) / 3;
    // The classic order: the winner in the middle, the runner-up on the left.
    const order = podium.length === 3 ? [1, 0, 2] : podium.map((_, index) => index);
    const used = order.length * width + (order.length - 1) * COLUMN_GAP;
    const left = (CONTENT_WIDTH - used) / 2;
    const tallest = PODIUM[0].height;
    order.forEach((entryIndex, slot) => {
      const entry = podium[entryIndex];
      const step = PODIUM[entryIndex];
      const inverted = entryIndex === 0;
      const x = left + slot * (width + COLUMN_GAP);
      const y = top + tallest - step.height;
      d.rect(x, y, width, step.height, {
        radius,
        role: 'podium',
        teamId: entry.teamId,
        fill: inverted ? colors.ink : colors.surface,
        ...(inverted
          ? {}
          : { stroke: entryIndex === 1 ? colors.ink : colors.hairline, strokeWidth: entryIndex === 1 ? 2 : 1 }),
      });
      const strong = inverted ? colors.onInverse : colors.ink;
      const quiet = inverted ? colors.onInverseMuted : colors.textSecondary;
      const numeral = String(entry.rank);
      const numeralFont = mono(step.nameSize * 2, 'bold');
      const numeralWidth = d.width(numeral, numeralFont);
      const centre = y + step.height / 2;
      d.text(numeral, x + 22, centre, numeralFont, strong);
      const textX = x + 22 + numeralWidth + 20;
      const room = x + width - 18 - textX;
      const lineGap = step.nameSize + 6;
      d.text(entry.label, textX, centre - lineGap, label(14, 'bold'), quiet, { maxWidth: room });
      d.text(entry.name, textX, centre, bold(step.nameSize), strong, {
        maxWidth: room,
        role: 'name',
        teamId: entry.teamId,
      });
      if (entry.record) d.text(entry.record, textX, centre + lineGap, sans(18), quiet, { maxWidth: room });
    });
    return top + tallest;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Cross table
// ---------------------------------------------------------------------------------------------------------------

const CROSS_GAP = 4;
const MIN_CROSS_CELL = 44;
const MAX_CROSS_CELL = 140;
/** With less room than this the names in front of the rows would be cut to a few letters. */
const MIN_CROSS_LABEL = 150;

/** The widths of a cross table of `count` teams, null when it does not fit on the page (from 21 teams on). */
export function crossTableWidths(count: number): { cellWidth: number; labelWidth: number } | null {
  if (count < 1) return null;
  const wanted = Math.floor((CONTENT_WIDTH - 260) / count) - CROSS_GAP;
  const cellWidth = Math.max(MIN_CROSS_CELL, Math.min(MAX_CROSS_CELL, wanted));
  const labelWidth = CONTENT_WIDTH - count * (cellWidth + CROSS_GAP);
  return labelWidth >= MIN_CROSS_LABEL ? { cellWidth, labelWidth } : null;
}

function crossBlock(
  context: LayoutContext,
  cross: CrossModel,
  { cellWidth, labelWidth }: { cellWidth: number; labelWidth: number },
): Block {
  return block(context, (d) => {
    const { colors, accent, radius } = d.theme;
    const top = sectionTitle(d, 'CROSS TABLE', 'ROW TEAM AGAINST COLUMN TEAM');
    const count = cross.teams.length;
    const gap = CROSS_GAP;
    const hasSub = cross.cells.some((row) => row.some((cell) => cell?.sub));
    const cellHeight = hasSub ? 58 : 46;
    const headHeight = 30;
    const mainSize = cellWidth >= 70 ? 22 : 18;
    const rankFont = mono(20, 'bold');
    const rankWidth = Math.max(...cross.teams.map((team) => d.width(String(team.rank), rankFont)));
    const cellX = (column: number): number => labelWidth + gap + column * (cellWidth + gap);

    cross.teams.forEach((team, column) => {
      d.text(
        String(team.rank),
        cellX(column) + cellWidth / 2,
        top + headHeight / 2 - 2,
        mono(16, 'bold'),
        colors.textMuted,
        {
          align: 'center',
        },
      );
    });
    cross.teams.forEach((team, rowIndex) => {
      const y = top + headHeight + rowIndex * (cellHeight + gap);
      const centre = y + cellHeight / 2;
      d.rect(0, y, labelWidth, cellHeight, {
        fill: colors.surface,
        stroke: colors.hairline,
        strokeWidth: 1,
        radius,
        role: 'row',
        teamId: team.teamId,
      });
      d.text(String(team.rank), 14 + rankWidth, centre, rankFont, colors.ink, { align: 'right' });
      const nameX = 14 + rankWidth + 16;
      d.text(team.name, nameX, centre, sans(22), team.withdrawn ? colors.textMuted : colors.text, {
        maxWidth: labelWidth - nameX - 12,
        role: 'name',
        teamId: team.teamId,
        ...(team.withdrawn ? { strike: true } : {}),
      });
      cross.cells[rowIndex].forEach((cell, column) => {
        const x = cellX(column);
        if (column === rowIndex) {
          d.rect(x, y, cellWidth, cellHeight, { fill: colors.surfaceDim, radius });
          return;
        }
        const live = cell?.tone === 'live';
        const lost = cell?.tone === 'loss';
        d.rect(x, y, cellWidth, cellHeight, {
          fill: lost ? colors.surfaceAlt : cell ? colors.surface : colors.paper,
          stroke: live ? (accent ?? colors.ink) : colors.hairline,
          strokeWidth: live ? 2 : 1,
          radius,
          ...(cell ? { role: 'cell' as const, encounterId: cell.encounterId, side: cell.side } : { dash: [5, 4] }),
        });
        if (!cell) return;
        const small = cell.main === 'LIVE' || cell.main === 'open';
        const won = cell.tone === 'win';
        const mainFont = small ? label(cellWidth >= 56 ? 14 : 12, 'bold') : mono(mainSize, won ? 'bold' : 'normal');
        const color = won || live ? colors.ink : cell.tone === 'draw' ? colors.text : colors.textMuted;
        const subFont = mono(15);
        const sub = cell.sub && d.width(cell.sub, subFont) <= cellWidth - 8 ? cell.sub : undefined;
        d.text(
          small ? cell.main.toUpperCase() : cell.main,
          x + cellWidth / 2,
          sub ? centre - 10 : centre,
          mainFont,
          color,
          {
            align: 'center',
            maxWidth: cellWidth - 8,
            ...(small ? {} : { kind: 'score' as const }),
          },
        );
        if (sub)
          d.text(sub, x + cellWidth / 2, centre + 14, subFont, colors.textMuted, { align: 'center', kind: 'score' });
      });
    });
    return top + headHeight + count * (cellHeight + gap) - gap;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------------------------------------------

export function contentBlocks(context: LayoutContext, model: TournamentViewModel): Block[] {
  const blocks: Block[] = [];
  for (const warning of model.warnings) blocks.push(warningBlock(context, warning));
  if (model.podium && model.podium.length > 0) blocks.push(podiumBlock(context, model.podium));
  const crossWidths = model.cross && crossTableWidths(model.cross.teams.length);
  if (model.cross && crossWidths) blocks.push(crossBlock(context, model.cross, crossWidths));
  // The bracket first, the table below it. With the cross table the tree is only the final.
  if (model.tree) blocks.push(...treeBlocks(context, model.tree));
  if (model.table && model.table.rows.length > 0) blocks.push(tableBlock(context, model.table));
  if (model.legend.length > 0 || model.header.footer) {
    blocks.push(legendBlock(context, model.legend, model.header.footer));
  }
  return blocks;
}

/** Height of the black bar that closes a page at the bottom. */
const FOOT_BAR = 10;

/**
 * Puts the blocks on pages DESIGN_WIDTH wide: one page while everything fits into `maxHeight`, otherwise as many
 * as it takes, each with the header on top. A block is never split (a single block taller than a page gets a
 * page of its own that is as tall as it needs).
 */
export function paginate(
  header: (page: number, pages: number) => Block,
  blocks: Block[],
  options: { maxHeight: number; scale: number; theme: Theme },
): ImageLayout[] {
  const fixed = PAGE_PADDING + header(1, 1).height + PAGE_PADDING + FOOT_BAR;
  const pages: Block[][] = [[]];
  let used = fixed;
  for (const item of blocks) {
    const current = pages[pages.length - 1];
    const cost = item.height + (current.length > 0 ? item.gap : BLOCK_GAP);
    if (current.length > 0 && used + cost > options.maxHeight) {
      pages.push([item]);
      used = fixed + item.height + BLOCK_GAP;
    } else {
      current.push(item);
      used += cost;
    }
  }
  return pages.map((items, index) => {
    const nodes: LayoutNode[] = [];
    const head = header(index + 1, pages.length);
    nodes.push(...translate(head.nodes, PAGE_PADDING, PAGE_PADDING));
    let y = PAGE_PADDING + head.height;
    items.forEach((item, position) => {
      y += position === 0 ? BLOCK_GAP : item.gap;
      nodes.push(...translate(item.nodes, PAGE_PADDING, y));
      y += item.height;
    });
    const height = Math.ceil(y + PAGE_PADDING + FOOT_BAR);
    nodes.push({
      type: 'rect',
      x: 0,
      y: height - FOOT_BAR,
      w: DESIGN_WIDTH,
      h: FOOT_BAR,
      fill: options.theme.colors.ink,
      role: 'panel',
    });
    return {
      width: DESIGN_WIDTH,
      height,
      scale: limitedScale(options.scale, height),
      theme: options.theme.name,
      background: options.theme.colors.paper,
      nodes,
    };
  });
}

export const scaleFor = (width: number | undefined): number => {
  const wanted = width !== undefined && Number.isFinite(width) ? Math.round(width) : DESIGN_WIDTH;
  return Math.min(MAX_OUTPUT_WIDTH, Math.max(MIN_OUTPUT_WIDTH, wanted)) / DESIGN_WIDTH;
};

/**
 * The scale for a page of this height: the wanted one, or less where the image would have more than MAX_PIXELS or
 * be taller than MAX_OUTPUT_HEIGHT. A page that would have to be narrower than MIN_OUTPUT_WIDTH for that is left to
 * the painter, which refuses it.
 */
export function limitedScale(wanted: number, height: number): number {
  const allowed = Math.min(Math.sqrt(MAX_PIXELS / (DESIGN_WIDTH * height)), MAX_OUTPUT_HEIGHT / height);
  if (wanted <= allowed) return wanted;
  // Whole pixels, rounded down in both directions.
  return Math.max(1, Math.floor(allowed * DESIGN_WIDTH) - 1) / DESIGN_WIDTH;
}

export const maxHeightFor = (maxHeight: number | undefined): number =>
  maxHeight !== undefined && Number.isFinite(maxHeight) ? Math.max(600, Math.floor(maxHeight)) : DEFAULT_MAX_HEIGHT;

export interface PageOptions {
  measure: MeasureText;
  width?: number;
  maxHeight?: number;
  theme?: Theme;
}

function pagesOf(
  header: HeaderModel,
  blocks: (context: LayoutContext) => Block[],
  options: PageOptions,
): ImageLayout[] {
  const theme = options.theme ?? LIGHT_THEME;
  const context: LayoutContext = { measure: options.measure, theme };
  return paginate((page, pages) => headerBlock(context, header, page, pages), blocks(context), {
    maxHeight: maxHeightFor(options.maxHeight),
    scale: scaleFor(options.width),
    theme,
  });
}

/**
 * The whole tournament as one or more pages to draw. `measure` returns the width of a text in design pixels; with
 * the same measuring function the result is always the same for the same state, `now` and options.
 */
export function buildTournamentLayout(
  state: TournamentState,
  options: LayoutOptions & { measure: MeasureText },
): ImageLayout[] {
  // A cross table that would not fit: the tree shows the same encounters for any number of teams.
  const view = options.view === 'crossTable' && !crossTableWidths(state.teams.length) ? 'tree' : options.view;
  const model = buildViewModel(state, { ...options, view });
  return pagesOf(model.header, (context) => contentBlocks(context, model), options);
}

/**
 * The empty bracket of a tournament that has not started: a box for every encounter that will be played, round
 * by round, and the final. For the time of the registration, when there is no TournamentState yet; build the
 * plan from the core's planLayout() for the teams that are signed up.
 */
export function buildPlanLayout(plan: TournamentPlanData, options: PageOptions): ImageLayout[] {
  const model = buildPlanViewModel(plan);
  return pagesOf(model.header, (context) => contentBlocks(context, model), options);
}

/** A page from a tree alone, without a tournament around it. For tests and previews of new stage types. */
export function buildTreeLayout(tree: TreeModel, header: HeaderModel, options: PageOptions): ImageLayout[] {
  return pagesOf(
    header,
    (context) => [...treeBlocks(context, tree), ...(header.footer ? [legendBlock(context, [], header.footer)] : [])],
    options,
  );
}
