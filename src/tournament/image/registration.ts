/**
 * The image before the start: who is signed up. The data comes from the caller as plain names, because a
 * TournamentState only exists once the teams are final.
 */
import { block, sectionTitle } from './blocks';
import { cleanName, LayoutContext } from './draw';
import { bandBlock, maxHeightFor, paginate, scaleFor } from './layout';
import { CONTENT_WIDTH, label, LIGHT_THEME, mono, PAGE_PADDING, sans, Theme } from './theme';
import type { ImageLayout, MeasureText } from './types';

export interface RegistrationEntry {
  /** A player or a team. */
  name: string;
  /** Second line in small print, e.g. the players of a team. */
  detail?: string;
}

export interface RegistrationImageData {
  title: string;
  /** The tag in the top right corner. Default "REGISTRATION OPEN". */
  status?: string;
  /** Preformatted, e.g. "Starts today at 20:00". */
  startText?: string;
  /** Preformatted, e.g. formatLayoutPreview(): "8 teams -> Swiss, 4 rounds + final, about 1 h 50". */
  layoutPreview?: string;
  /** Heading of the list. Default "ENROLLED". The number of entries is appended. */
  enrolledTitle?: string;
  enrolled: Array<string | RegistrationEntry>;
  waitlist?: Array<string | RegistrationEntry>;
  /** Small print at the bottom. */
  footer?: string;
}

export interface RegistrationOptions {
  width?: number;
  /** Tallest image in design pixels; names that do not fit are counted in a last "+N more" entry. Default 2200. */
  maxHeight?: number;
  theme?: Theme;
}

const COLUMNS = 3;
const GAP = 12;
const ROW_GAP = 8;

const toEntry = (entry: string | RegistrationEntry): RegistrationEntry =>
  typeof entry === 'string' ? { name: entry } : entry;

export function buildRegistrationLayout(
  data: RegistrationImageData,
  options: RegistrationOptions & { measure: MeasureText },
): ImageLayout {
  const theme = options.theme ?? LIGHT_THEME;
  const context: LayoutContext = { measure: options.measure, theme };
  const maxHeight = maxHeightFor(options.maxHeight);
  const enrolled = data.enrolled.map(toEntry);
  const waitlist = (data.waitlist ?? []).map(toEntry);

  const header = bandBlock(context, {
    title: cleanName(data.title),
    tag: { text: cleanName(data.status ?? 'REGISTRATION OPEN'), kind: 'onInverse' },
    lines: [
      ...(data.startText ? [{ text: cleanName(data.startText), strong: true }] : []),
      ...(data.layoutPreview ? [{ text: cleanName(data.layoutPreview) }] : []),
    ],
  });
  const width = (CONTENT_WIDTH - (COLUMNS - 1) * GAP) / COLUMNS;

  /** A numbered grid of names, filled row by row, at most `budget` high: what does not fit is counted. */
  const grid = (title: string, entries: RegistrationEntry[], waiting: boolean, budget: number) =>
    block(context, (d) => {
      const { colors, radius } = d.theme;
      const top = sectionTitle(d, `${title} · ${entries.length}`) + 4;
      if (entries.length === 0) {
        d.text('Nobody yet.', 0, top + 14, sans(22), colors.textMuted);
        return top + 28;
      }
      const detailed = entries.some((entry) => entry.detail);
      const rowHeight = detailed ? 68 : 44;
      const rowsThatFit = Math.max(1, Math.floor((budget - top + ROW_GAP) / (rowHeight + ROW_GAP)));
      const capacity = rowsThatFit * COLUMNS;
      const shown = entries.length > capacity ? entries.slice(0, capacity - 1) : entries;
      const hidden = entries.length - shown.length;
      const numberFont = mono(17);
      const numberWidth = d.width(String(entries.length), numberFont);
      const cells = hidden > 0 ? shown.length + 1 : shown.length;
      for (let index = 0; index < cells; index++) {
        const x = (index % COLUMNS) * (width + GAP);
        const y = top + Math.floor(index / COLUMNS) * (rowHeight + ROW_GAP);
        const entry = shown[index];
        if (!entry) {
          d.rect(x, y, width, rowHeight, {
            stroke: colors.connector,
            strokeWidth: 1,
            dash: [7, 5],
            radius,
            role: 'entry',
          });
          d.text(`+${hidden} MORE`, x + width / 2, y + rowHeight / 2, label(16, 'bold'), colors.textMuted, {
            align: 'center',
          });
          continue;
        }
        d.rect(x, y, width, rowHeight, {
          fill: waiting ? colors.paper : colors.surface,
          stroke: waiting ? colors.connector : colors.hairline,
          strokeWidth: 1,
          radius,
          role: 'entry',
          ...(waiting ? { dash: [7, 5] } : {}),
        });
        const nameX = x + 14 + numberWidth + 14;
        const nameRoom = x + width - 14 - nameX;
        const nameY = detailed && entry.detail ? y + 23 : y + rowHeight / 2;
        d.text(String(index + 1), x + 14 + numberWidth, nameY, numberFont, colors.textMuted, { align: 'right' });
        d.text(
          cleanName(entry.name),
          nameX,
          nameY,
          sans(22, detailed ? 'bold' : 'normal'),
          waiting ? colors.textSecondary : colors.text,
          {
            maxWidth: nameRoom,
            role: 'name',
          },
        );
        if (entry.detail)
          d.text(cleanName(entry.detail), nameX, y + 49, sans(18), colors.textMuted, { maxWidth: nameRoom });
      }
      return top + Math.ceil(cells / COLUMNS) * (rowHeight + ROW_GAP) - ROW_GAP;
    });

  // One image: the lists share what is left below the header, the waitlist keeps room for two rows.
  const footerHeight = data.footer ? 40 : 0;
  const room = maxHeight - 2 * PAGE_PADDING - header.height - 34 - footerHeight - 10;
  const waitlistReserve = waitlist.length > 0 ? 34 + 42 + 2 * 52 : 0;
  const enrolledBlock = grid(cleanName(data.enrolledTitle ?? 'ENROLLED'), enrolled, false, room - waitlistReserve);
  const blocks = [enrolledBlock];
  if (waitlist.length > 0) blocks.push(grid('WAITLIST', waitlist, true, room - enrolledBlock.height - 34));
  if (data.footer) {
    const footer = cleanName(data.footer);
    blocks.push(
      block(
        context,
        (d) => {
          d.text(footer, CONTENT_WIDTH, 13, label(13), d.theme.colors.textMuted, {
            align: 'right',
            maxWidth: CONTENT_WIDTH,
          });
          return 26;
        },
        14,
      ),
    );
  }
  return paginate(() => header, blocks, {
    maxHeight: Number.MAX_SAFE_INTEGER,
    scale: scaleFor(options.width),
    theme,
  })[0];
}
