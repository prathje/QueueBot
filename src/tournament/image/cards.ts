/**
 * The box of one encounter, the way a bracket shows it: team A on top, team B below, the score of each at the
 * right edge.
 *
 * Without colour, state is in the form: the winner is bold and black, the loser regular and grey; a box that is
 * being played has a heavy border and an inverted LIVE tag, one that waits a thin border and an outlined OPEN
 * tag, one that is not paired yet a dashed border; the champion's row is inverted.
 */
import { Draw } from './draw';
import { label, mono, sans } from './theme';
import type { FontSpec } from './types';
import type { EncounterModel, SideModel } from './view_model';

export interface CardStyle {
  padX: number;
  padY: number;
  /** Height of the line above the teams that says "Best of 3" and labels the games (the final only). */
  headHeight: number;
  rowHeight: number;
  nameSize: number;
  mapSize: number;
  totalSize: number;
  /** The scores of the single games are only shown while the names keep at least this much room. */
  minNameRoom: number;
  final: boolean;
}

export const REGULAR_CARD: CardStyle = {
  padX: 14,
  padY: 8,
  headHeight: 0,
  rowHeight: 28,
  nameSize: 22,
  mapSize: 17,
  totalSize: 22,
  minNameRoom: 190,
  final: false,
};
/** In a narrow column every pixel goes to the names: slightly smaller type, no tags inside the box. */
export const NARROW_CARD: CardStyle = { ...REGULAR_CARD, padX: 9, nameSize: 20, totalSize: 20 };
export const FINAL_CARD_WIDE: CardStyle = {
  padX: 22,
  padY: 14,
  headHeight: 34,
  rowHeight: 52,
  nameSize: 28,
  mapSize: 21,
  totalSize: 30,
  minNameRoom: 190,
  final: true,
};
export const FINAL_CARD_NARROW: CardStyle = {
  padX: 14,
  padY: 12,
  headHeight: 30,
  rowHeight: 42,
  nameSize: 22,
  mapSize: 19,
  totalSize: 24,
  minNameRoom: 150,
  final: true,
};

export const cardHeight = (style: CardStyle): number => 2 * style.padY + style.headHeight + 2 * style.rowHeight;

/** Vertical centres of the two team rows of a card whose top edge is at `y`. */
export function slotCentres(style: CardStyle, y: number): [number, number] {
  const rowsTop = y + style.padY + style.headHeight;
  return [rowsTop + style.rowHeight / 2, rowsTop + style.rowHeight * 1.5];
}

/** `dense`: a long column (a big field), where the boxes are a little lower so that the image stays short. */
export function cardStyleFor(width: number, final: boolean, dense: boolean = false): CardStyle {
  if (final) return width >= 500 ? FINAL_CARD_WIDE : FINAL_CARD_NARROW;
  const base = width >= 240 ? REGULAR_CARD : NARROW_CARD;
  return dense ? { ...base, padY: 5, rowHeight: 25, nameSize: Math.min(base.nameSize, 21) } : base;
}

const isNarrow = (width: number, style: CardStyle): boolean => !style.final && width < 240;

/**
 * Draws an encounter. `champion`: the team that won the tournament with this encounter, for the inverted row.
 * Returns whether the scores of the single games were drawn (false also when there are none).
 */
export function drawEncounter(
  d: Draw,
  encounter: EncounterModel,
  x: number,
  y: number,
  width: number,
  style: CardStyle,
  champion: string | null = null,
): boolean {
  const { colors, accent, radius } = d.theme;
  const narrow = isNarrow(width, style);
  let mapsShown = false;
  const height = cardHeight(style);
  const live = encounter.status === 'live';
  const planned = encounter.status === 'planned';
  const decided = encounter.status === 'done';
  const heavy = live || style.final;
  d.rect(x, y, width, height, {
    radius,
    role: 'card',
    fill: planned ? colors.paper : colors.surface,
    stroke: live ? (accent ?? colors.ink) : style.final ? colors.ink : colors.hairline,
    strokeWidth: heavy ? 2 : 1,
    ...(planned ? { dash: [7, 5] } : {}),
    ...(encounter.id ? { encounterId: encounter.id } : {}),
  });
  const left = x + style.padX;
  let right = x + width - style.padX;
  const rowsTop = y + style.padY + style.headHeight;
  const rowCentre = slotCentres(style, y);
  const middle = rowsTop + style.rowHeight;
  const headCentre = y + style.padY + style.headHeight / 2 - 3;
  let headRight = left;
  if (style.headHeight > 0) {
    headRight += d.text(`BEST OF ${encounter.bestOf}`, left, headCentre, label(14), colors.textMuted) + 12;
  }

  if (!encounter.b) {
    const tagWidth = d.tag('BYE', right, rowCentre[0], 'quiet', { align: 'right', size: 13 });
    d.text(encounter.a.name, left, rowCentre[0], sans(style.nameSize), planned ? colors.textSecondary : colors.text, {
      maxWidth: right - tagWidth - 10 - left,
      role: 'name',
      teamId: encounter.a.teamId,
    });
    d.text('no opponent', left, rowCentre[1], sans(18), colors.textMuted, { maxWidth: right - left });
    return false;
  }

  const sides: [SideModel, SideModel] = [encounter.a, encounter.b];
  const championIndex = champion === null ? -1 : sides.findIndex((side) => side.teamId === champion);
  if (championIndex >= 0) {
    d.rect(x + 6, rowsTop + championIndex * style.rowHeight + 3, width - 12, style.rowHeight - 6, {
      fill: colors.ink,
      radius,
      role: 'highlight',
    });
  }
  /** Colours of a row: strong for the winner (and for everybody while nothing is decided), quiet for the loser. */
  const tone = (index: number): { strong: string; quiet: string } => {
    if (index === championIndex) return { strong: colors.onInverse, quiet: colors.onInverseMuted };
    const side = sides[index];
    if (planned) return { strong: colors.textSecondary, quiet: colors.textMuted };
    if (!decided || side.winner) return { strong: colors.ink, quiet: colors.textSecondary };
    return { strong: colors.textMuted, quiet: colors.textMuted };
  };

  if (narrow) {
    // No room for a tag: the heavy border and a solid square say "being played", an empty box "waiting".
    if (live) {
      d.rect(right - 10, middle - 5, 10, 10, { fill: accent ?? colors.ink, role: 'bar' });
      right -= 18;
    }
  } else if (style.headHeight > 0) {
    // The final has a line above the teams: the tag goes there and the names keep the whole row.
    if (live || encounter.status === 'open') {
      d.tag(live ? 'LIVE' : 'OPEN', headRight, headCentre, live ? 'live' : 'quiet', { size: 12 });
    }
  } else if (live || encounter.status === 'open') {
    const tagWidth = d.tag(live ? 'LIVE' : 'OPEN', right, middle, live ? 'live' : 'quiet', { align: 'right' });
    right -= tagWidth + 10;
  }

  if (encounter.hasTotals) {
    const totalFont = (side: SideModel): FontSpec =>
      side.total === 'FF'
        ? mono(style.totalSize - 4, 'bold')
        : mono(style.totalSize, side.winner || !decided ? 'bold' : 'normal');
    const totalWidth = Math.max(...sides.map((side) => d.width(side.total, totalFont(side))));
    sides.forEach((side, index) => {
      d.text(side.total, right, rowCentre[index], totalFont(side), tone(index).strong, { align: 'right' });
    });
    right -= totalWidth + (narrow ? 9 : 14);

    // The scores of the single games, one column per game, like a tennis scoreboard.
    const games = encounter.a.maps.length;
    const mapFont = mono(style.mapSize);
    const mapGap = Math.round(style.mapSize * 0.65);
    const labelFont = label(13);
    const labelled = style.headHeight > 0;
    const widths = Array.from({ length: games }, (_, game) =>
      Math.max(
        d.width(encounter.a.maps[game], mapFont),
        d.width(encounter.b!.maps[game], mapFont),
        labelled ? d.width(`G${game + 1}`, labelFont) : 0,
      ),
    );
    const needed = widths.reduce((sum, w) => sum + w + mapGap, 0);
    if (games > 0 && right - needed - left >= style.minNameRoom) {
      mapsShown = true;
      for (let game = games - 1; game >= 0; game--) {
        sides.forEach((side, index) => {
          const colours = tone(index);
          d.text(
            side.maps[game],
            right,
            rowCentre[index],
            mono(style.mapSize, side.mapWon[game] ? 'bold' : 'normal'),
            side.mapWon[game] ? colours.quiet : index === championIndex ? colours.quiet : colors.textMuted,
            { align: 'right' },
          );
        });
        if (labelled) d.text(`G${game + 1}`, right, headCentre, labelFont, colors.textMuted, { align: 'right' });
        right -= widths[game] + mapGap;
      }
      right -= 2;
    }
  }

  const room = Math.max(0, right - left);
  sides.forEach((side, index) => {
    const nameWidth = d.text(
      side.name,
      left,
      rowCentre[index],
      sans(style.nameSize, side.winner ? 'bold' : 'normal'),
      tone(index).strong,
      { maxWidth: room, role: 'name', teamId: side.teamId },
    );
    if (index === championIndex && room - nameWidth >= d.tagWidth('CHAMPION') + 16) {
      d.tag('CHAMPION', left + nameWidth + 16, rowCentre[index], 'onInverse');
    }
  });
  return mapsShown;
}

/** A box for an encounter that does not exist yet: two rows saying who will be in it as far as that is known. */
export function drawSlotCard(
  d: Draw,
  slots: [string, string | null],
  x: number,
  y: number,
  width: number,
  style: CardStyle,
  bestOf?: number,
): void {
  const { colors, radius } = d.theme;
  d.rect(x, y, width, cardHeight(style), {
    fill: colors.paper,
    stroke: style.final ? colors.ink : colors.connector,
    strokeWidth: style.final ? 2 : 1,
    dash: [7, 5],
    radius,
    role: 'card',
  });
  const left = x + style.padX;
  const right = x + width - style.padX;
  const rows = slotCentres(style, y);
  if (style.headHeight > 0 && bestOf !== undefined) {
    d.text(`BEST OF ${bestOf}`, left, y + style.padY + style.headHeight / 2 - 3, label(14), colors.textMuted);
  }
  const size = Math.min(style.nameSize, 22);
  if (slots[1] === null) {
    const tagWidth = d.tag('BYE', right, rows[0], 'quiet', { align: 'right', size: 13 });
    d.text(slots[0], left, rows[0], sans(size), colors.textMuted, { maxWidth: right - tagWidth - 10 - left });
    d.text('no opponent', left, rows[1], sans(18), colors.textMuted, { maxWidth: right - left });
    return;
  }
  d.text(slots[0], left, rows[0], sans(size), colors.textMuted, { maxWidth: right - left });
  d.text(slots[1], left, rows[1], sans(size), colors.textMuted, { maxWidth: right - left });
}
