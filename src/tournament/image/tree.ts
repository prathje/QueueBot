/**
 * The bracket: stages side by side, each with its rounds as columns of encounter boxes, and connectors between
 * what leads into what. Generic on purpose: a tree is "stages -> rounds -> nodes" plus edges, and the layout
 * knows nothing about Swiss or round robin. Today the callers build "main stage + final" (view_model.ts); a
 * knockout stage whose winners move on along edges lays out with the same code.
 */
import { Block, block } from './blocks';
import { cardHeight, cardStyleFor, CardStyle, drawEncounter, drawSlotCard, slotCentres } from './cards';
import type { LayoutContext } from './draw';
import { bold, CONTENT_WIDTH, label, mono } from './theme';
import type { TextKind } from './types';
import type { EncounterModel } from './view_model';

export interface TreeNodeModel {
  /** Unique within the tree; edges refer to it. */
  id: string;
  /** An encounter that exists (or, with status 'planned', one whose teams are known already). */
  encounter?: EncounterModel;
  /** For an encounter that does not exist yet: what to write into its two rows. null as the second: a bye. */
  slots?: [string, string | null];
  bestOf?: number;
  /** The team that wins the tournament with this encounter. */
  champion?: string | null;
}

export interface TreeRoundModel {
  id: string;
  title: string;
  status?: { text: string; tone: 'live' | 'normal' | 'muted' };
  /** Small print below the title: the scheduled start as the caller formats it, or when the round is paired. */
  note?: string;
  /** 'time' when the note is a clock time. */
  noteKind?: TextKind;
  nodes: TreeNodeModel[];
}

export interface TreeStageModel {
  id: string;
  /** The label of the band above the rounds of the stage, e.g. "MAIN STAGE · SWISS". */
  title: string;
  /** 'final': its band is inverted, its boxes have a heavy border, and its columns are wider. */
  kind: 'main' | 'final';
  rounds: TreeRoundModel[];
}

export interface TreeEdgeModel {
  /** A node (its winner moves on) or a whole stage (a place in its standings moves on). */
  from: { node: string } | { stage: string };
  /** The row of the target box the line ends at. */
  to: { node: string; slot: 0 | 1 };
  label?: string;
  /** The team at the end of the edge is known: a solid black line instead of a dashed grey one. */
  resolved?: boolean;
}

export interface TreeModel {
  stages: TreeStageModel[];
  edges: TreeEdgeModel[];
}

interface Column {
  stage: TreeStageModel;
  round: TreeRoundModel;
  weight: number;
}

interface PlacedColumn extends Column {
  x: number;
  width: number;
}

interface PlacedNode {
  x: number;
  y: number;
  width: number;
  height: number;
  style: CardStyle;
  stage: string;
}

const NODE_GAP = 8;
/** A column with more boxes than this gets lower boxes and smaller gaps. */
const DENSE_FROM = 7;
const STAGE_BAR_HEIGHT = 30;
const STAGE_BAR_GAP = 12;
/** Between two columns of a stage without connectors, with connectors, and between two stages. */
const GAP_PLAIN = 12;
const GAP_CONNECTED = 40;
const GAP_STAGES = 46;
const FINAL_WEIGHT = 1.25;
const MIN_COLUMN_WIDTH = 176;
const MAX_COLUMN_WIDTH = 380;

function placeColumns(row: Column[], connectedStages: ReadonlySet<string>): PlacedColumn[] {
  const gaps = row.map((column, index): number => {
    if (index === 0) return 0;
    if (row[index - 1].stage !== column.stage) return GAP_STAGES;
    return connectedStages.has(column.stage.id) ? GAP_CONNECTED : GAP_PLAIN;
  });
  const totalGap = gaps.reduce((sum, gap) => sum + gap, 0);
  const totalWeight = row.reduce((sum, column) => sum + column.weight, 0);
  const unit = Math.min(MAX_COLUMN_WIDTH, (CONTENT_WIDTH - totalGap) / totalWeight);
  let x = 0;
  return row.map((column, index) => {
    x += gaps[index];
    const placed = { ...column, x, width: unit * column.weight };
    x += placed.width;
    return placed;
  });
}

/** The columns in as few rows as possible without a column getting narrower than MIN_COLUMN_WIDTH. */
function partition(columns: Column[], connectedStages: ReadonlySet<string>): PlacedColumn[][] {
  for (let rows = 1; rows <= columns.length; rows++) {
    const size = Math.ceil(columns.length / rows);
    const placed: PlacedColumn[][] = [];
    for (let start = 0; start < columns.length; start += size) {
      placed.push(placeColumns(columns.slice(start, start + size), connectedStages));
    }
    const narrowest = Math.min(...placed.flat().map((column) => column.width / column.weight));
    if (narrowest >= MIN_COLUMN_WIDTH || rows === columns.length) return placed;
  }
  return [];
}

/**
 * The tree as blocks, one per row of columns (a tree with many rounds wraps, so that the boxes stay readable).
 *
 * Within a row the columns are placed left to right. A node that edges lead into is centred on the nodes they
 * come from, the way a bracket does it; a node fed by a whole stage is centred on that stage; everything else
 * is stacked from the top in the order given. Edges are only drawn inside a row.
 */
export function treeBlocks(context: LayoutContext, tree: TreeModel): Block[] {
  const { colors, radius } = context.theme;
  const columns: Column[] = tree.stages.flatMap((stage) =>
    stage.rounds.map((round) => ({ stage, round, weight: stage.kind === 'final' ? FINAL_WEIGHT : 1 })),
  );
  if (columns.length === 0) return [];
  const stageOf = new Map<string, string>();
  for (const column of columns) for (const node of column.round.nodes) stageOf.set(node.id, column.stage.id);
  const connectedStages = new Set<string>();
  for (const edge of tree.edges) {
    if ('node' in edge.from && stageOf.get(edge.from.node) === stageOf.get(edge.to.node)) {
      const stage = stageOf.get(edge.to.node);
      if (stage !== undefined) connectedStages.add(stage);
    }
  }

  return partition(columns, connectedStages).map((row, rowIndex) =>
    block(
      context,
      (d) => {
        // Stage bands: a rule and a label; the final's band is inverted
        for (let index = 0; index < row.length; index++) {
          if (index > 0 && row[index - 1].stage === row[index].stage) continue;
          let last = index;
          while (last + 1 < row.length && row[last + 1].stage === row[index].stage) last++;
          const stage = row[index].stage;
          const x = row[index].x;
          const width = row[last].x + row[last].width - x;
          const inverted = stage.kind === 'final';
          d.rect(x, 0, width, STAGE_BAR_HEIGHT, {
            radius,
            role: 'panel',
            ...(inverted ? { fill: colors.ink } : { fill: colors.surfaceAlt }),
          });
          if (!inverted) d.line(x, 1, x + width, 1, colors.ink, 2);
          d.text(
            stage.title,
            x + 12,
            STAGE_BAR_HEIGHT / 2 + 1,
            label(14, 'bold'),
            inverted ? colors.onInverse : colors.ink,
            { maxWidth: width - 24 },
          );
        }

        const headHeight = row.some((column) => column.round.note) ? 58 : 38;
        const dense = row.some((column) => column.round.nodes.length >= DENSE_FROM);
        const nodeGap = dense ? 5 : NODE_GAP;
        const headTop = STAGE_BAR_HEIGHT + STAGE_BAR_GAP;
        const nodesTop = headTop + headHeight;
        const placed = new Map<string, PlacedNode>();
        /** Top and bottom of the boxes of a stage in this row, and its right edge. */
        const extents = new Map<string, { top: number; bottom: number; right: number }>();
        let bottom = nodesTop;

        for (const column of row) {
          const { round, stage, x, width } = column;
          const final = stage.kind === 'final';
          let statusWidth = 0;
          if (round.status?.text) {
            const { text, tone } = round.status;
            statusWidth =
              (tone === 'live'
                ? d.tag(text, x + width, headTop + 14, 'live', { align: 'right', size: 12 })
                : d.text(
                    text,
                    x + width,
                    headTop + 15,
                    label(13, tone === 'normal' ? 'bold' : 'normal'),
                    tone === 'normal' ? colors.ink : colors.textMuted,
                    {
                      align: 'right',
                    },
                  )) + 10;
          }
          d.text(round.title, x, headTop + 14, bold(22), colors.ink, { maxWidth: width - statusWidth });
          if (round.note) {
            d.text(round.note, x, headTop + 42, label(13), colors.textMuted, {
              maxWidth: width,
              ...(round.noteKind ? { kind: round.noteKind } : {}),
            });
          }

          const style = cardStyleFor(width, final, dense);
          const height = cardHeight(style);
          let cursor = nodesTop;
          let columnExtent: { top: number; bottom: number; right: number } | null = null as {
            top: number;
            bottom: number;
            right: number;
          } | null;
          for (const node of round.nodes) {
            const sources: number[] = [];
            for (const edge of tree.edges) {
              if (edge.to.node !== node.id) continue;
              if ('node' in edge.from) {
                const source = placed.get(edge.from.node);
                if (source) sources.push(source.y + source.height / 2);
              } else {
                const extent = extents.get(edge.from.stage);
                if (extent) sources.push((extent.top + extent.bottom) / 2);
              }
            }
            const wanted =
              sources.length > 0
                ? sources.reduce((sum, value) => sum + value, 0) / sources.length - height / 2
                : cursor;
            const y = Math.max(cursor, Math.round(wanted));
            let used = height;
            if (node.encounter) {
              const mapsShown = drawEncounter(d, node.encounter, x, y, width, style, node.champion ?? null);
              const { a, b } = node.encounter;
              if (final && !mapsShown && b && a.maps.length > 0) {
                // The box is too narrow for the scores of the games: they go below it.
                const games = a.maps.map((score, game) => `${score}:${b.maps[game]}`).join('  ');
                d.text(`GAMES  ${games}`, x + 2, y + height + 16, label(13), colors.textMuted, {
                  maxWidth: width - 4,
                  kind: 'score',
                });
                used += 28;
              }
            } else {
              drawSlotCard(d, node.slots ?? ['TBD', 'TBD'], x, y, width, style, node.bestOf);
            }
            placed.set(node.id, { x, y, width, height, style, stage: stage.id });
            columnExtent = {
              top: Math.min(columnExtent?.top ?? y, y),
              bottom: Math.max(columnExtent?.bottom ?? 0, y + height),
              right: x + width,
            };
            cursor = y + used + nodeGap;
            bottom = Math.max(bottom, y + used);
          }
          // What a stage hands on is read off its last column.
          if (columnExtent) extents.set(stage.id, columnExtent);
        }

        // Connectors
        const braces = new Map<string, { x: number; top: number; bottom: number; resolved: boolean }>();
        const stroke = (resolved: boolean | undefined): { color: string; dash?: number[] } =>
          resolved ? { color: colors.ink } : { color: colors.connector, dash: [5, 4] };
        for (const edge of tree.edges) {
          const target = placed.get(edge.to.node);
          if (!target) continue;
          const targetY = slotCentres(target.style, target.y)[edge.to.slot];
          const { color, dash } = stroke(edge.resolved);
          const name = `${'node' in edge.from ? edge.from.node : edge.from.stage}>${edge.to.node}:${edge.to.slot}`;
          let labelCentre: number;
          if ('node' in edge.from) {
            const source = placed.get(edge.from.node);
            if (!source || source.x + source.width >= target.x) continue;
            const startX = source.x + source.width;
            const startY = source.y + source.height / 2;
            const elbow = Math.round((startX + target.x) / 2);
            d.path(
              [
                [startX, startY],
                [elbow, startY],
                [elbow, targetY],
                [target.x, targetY],
              ],
              color,
              2,
              { edge: name, ...(dash ? { dash } : {}) },
            );
            labelCentre = (elbow + target.x) / 2;
          } else {
            const extent = extents.get(edge.from.stage);
            if (!extent || extent.right >= target.x) continue;
            const x = extent.right + 14;
            const brace = braces.get(edge.from.stage) ?? {
              x,
              top: extent.top + 10,
              bottom: extent.bottom - 10,
              resolved: false,
            };
            brace.top = Math.min(brace.top, targetY);
            brace.bottom = Math.max(brace.bottom, targetY);
            brace.resolved = brace.resolved || edge.resolved === true;
            braces.set(edge.from.stage, brace);
            d.path(
              [
                [x, targetY],
                [target.x, targetY],
              ],
              color,
              2,
              { edge: name, ...(dash ? { dash } : {}) },
            );
            labelCentre = (x + target.x) / 2;
          }
          if (edge.label) {
            d.text(
              edge.label,
              labelCentre + 1,
              targetY - 10,
              mono(12, 'bold'),
              edge.resolved ? colors.ink : colors.textMuted,
              {
                align: 'center',
              },
            );
          }
        }
        // A stage that feeds the next one as a whole is closed with a bracket: "the standings of all of this".
        for (const [stage, brace] of braces) {
          const extent = extents.get(stage)!;
          const { color, dash } = stroke(brace.resolved);
          d.path(
            [
              [extent.right + 5, brace.top],
              [brace.x, brace.top],
              [brace.x, brace.bottom],
              [extent.right + 5, brace.bottom],
            ],
            color,
            2,
            { edge: `${stage}>`, ...(dash ? { dash } : {}) },
          );
        }
        return bottom;
      },
      rowIndex === 0 ? 30 : 26,
    ),
  );
}
