import { EncounterOutcome, encounterOutcome } from './encounter';
import { activeEncounters, formatOf, getPhase, getStandings, getWarnings, totalRounds } from './queries';
import { getSchedule } from './schedule';
import { Criterion, explainRanking } from './standings';
import { EncounterState, LayoutPlan, LayoutResult, TeamId, Timestamp, TournamentState } from './types';

/*
 * Text for Discord. Tables come as chunks, each one a complete code block of at most `maxLength` characters, so
 * every chunk can be sent as one message and no row is ever cut in two.
 */

export const DEFAULT_MAX_LENGTH = 1900;
const DEFAULT_NAME_WIDTH = 20;

export interface FormatOptions {
  /** Longest chunk, code fences included. Default 1900 (Discord allows 2000 per message). At least 9. */
  maxLength?: number;
  /** Team names are cut to this many characters. Default 20. */
  nameWidth?: number;
}

const chars = (text: string): string[] => Array.from(text);
const width = (text: string): number => chars(text).length;
const padEnd = (text: string, length: number): string => text + ' '.repeat(Math.max(0, length - width(text)));
const padStart = (text: string, length: number): string => ' '.repeat(Math.max(0, length - width(text))) + text;

function truncate(text: string, maxWidth: number): string {
  const list = chars(text);
  return list.length <= maxWidth ? text : `${list.slice(0, Math.max(1, maxWidth - 1)).join('')}…`;
}

const BACKTICKS = /[`\u02cb\uff40]/g;
/** Line breaks, tabs and other control characters: they would break a table row. */
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
/** Characters that render as an empty box of some width: a name made of them would look like no name at all. */
const BLANKS = /[\u115f\u1160\u2800\u3164\uffa0]/g;
/**
 * Characters without a width of their own: soft hyphen, joiners, zero-width spaces, direction marks, embeddings,
 * overrides and isolates (which could turn a row around), variation selectors, tags.
 */
const INVISIBLES =
  /[\u00ad\u034f\u061c\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff\ufff9-\ufffb]|[\u{e0000}-\u{e0fff}]/gu;
/** More than two combining marks on one character ("zalgo") tower over the rows above and below. */
const STACKED_MARKS = /(\p{M}{2})\p{M}+/gu;

/**
 * A name that is safe inside a code block: backticks (which could end the block) become apostrophes, line breaks
 * become spaces, invisible and direction-changing characters and stacks of combining marks go, and it is cut to
 * `maxWidth`. A name with nothing visible left is shown as "?". Inside a code block Discord renders neither
 * markdown nor mentions.
 */
export function plainName(name: string, maxWidth: number = DEFAULT_NAME_WIDTH): string {
  const cleaned = String(name)
    .replace(BACKTICKS, "'")
    .replace(CONTROLS, ' ')
    .replace(BLANKS, ' ')
    .replace(INVISIBLES, '')
    .replace(STACKED_MARKS, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return truncate(cleaned === '' ? '?' : cleaned, maxWidth);
}

/**
 * A name that is safe in normal message text: markdown is escaped, mentions (@everyone, <@id>, <#id>, <@&id>)
 * are broken up so that they neither render nor ping, and so is everything that Discord would turn into a link
 * (a zero-width space after every dot and slash: "discord.gg/abc" stays readable but is not an invite).
 */
export function inlineName(name: string, maxWidth: number = 64): string {
  return plainName(name, maxWidth)
    .replace(/[\\*_~|>#[\]()<:-]/g, (match) => `\\${match}`)
    .replace(/[@./]/g, (match) => `${match}\u200b`);
}

/** Cuts to at most `max` UTF-16 units without leaving half of a surrogate pair behind. */
function cutTo(text: string, max: number): string {
  if (text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

/** The shortest chunk that still holds one character between its fences. */
const MIN_CHUNK_LENGTH = 9;

/**
 * Packs lines into code blocks of at most `maxLength` characters. `header` lines are repeated at the top of
 * every chunk. A line is never split; one that cannot fit even alone is cut at the end. Backticks in a line
 * become apostrophes, so no line can close the block.
 *
 * With a very small `maxLength` something has to give: lines are cut, and a header that would take more than half
 * of a chunk is left out. A `maxLength` below 9 (the fences and one character) is treated as 9.
 */
export function chunkLines(lines: string[], options: FormatOptions & { header?: string[] } = {}): string[] {
  const wanted = options.maxLength ?? DEFAULT_MAX_LENGTH;
  const maxLength = Number.isFinite(wanted) ? Math.max(MIN_CHUNK_LENGTH, Math.floor(wanted)) : DEFAULT_MAX_LENGTH;
  const fence = '```';
  const available = maxLength - (fence.length * 2 + 2);
  const clean = (line: string): string => line.replace(BACKTICKS, "'").replace(CONTROLS, ' ');
  let header = (options.header ?? []).map((line) => cutTo(clean(line), available));
  let headerLength = header.reduce((sum, line) => sum + line.length + 1, 0);
  if (headerLength > available / 2) {
    header = [];
    headerLength = 0;
  }
  const room = available - headerLength;
  const chunks: string[] = [];
  let current: string[] = [];
  let used = 0;
  const flush = (): void => {
    if (current.length === 0) return;
    chunks.push([fence, ...header, ...current, fence].join('\n'));
    current = [];
    used = 0;
  };
  for (const raw of lines) {
    // An empty line would be fine in the middle of a block but not as its only content.
    const line = cutTo(clean(raw), room) || ' ';
    const cost = line.length + (current.length > 0 ? 1 : 0);
    if (used + cost > room) flush();
    used += line.length + (current.length > 0 ? 1 : 0);
    current.push(line);
  }
  flush();
  return chunks;
}

/** 45 -> "45 min", 115 -> "1 h 55", 120 -> "2 h". */
export function formatDuration(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  if (total < 60) return `${total} min`;
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${String(rest).padStart(2, '0')}`;
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

/** One line for the registration message, e.g. "8 teams -> Swiss, 4 rounds + final, about 1 h 50". */
export function formatLayoutPreview(layout: LayoutPlan | LayoutResult, teamCount?: number): string {
  const plan = 'candidates' in layout ? layout.chosen : layout;
  if (!plan) {
    const reason = 'candidates' in layout && layout.reason ? layout.reason : 'not enough teams';
    return teamCount === undefined
      ? `no layout yet: ${reason}`
      : `${plural(teamCount, 'team')} -> no layout yet: ${reason}`;
  }
  const format = plan.format === 'swiss' ? 'Swiss' : 'round robin';
  const cap = plan.overCap ? ` (over the cap of ${formatDuration(plan.capMinutes)})` : '';
  return `${plural(plan.teamCount, 'team')} -> ${format}, ${plural(plan.rounds, 'round')} + final, about ${formatDuration(plan.estimatedMinutes)}${cap}`;
}

const CRITERION_SHORT: Record<Criterion, string> = {
  active: 'out',
  points: 'pts',
  headToHead: 'h2h',
  buchholz: 'BH',
  gameDiff: 'games',
  scoreDiff: 'score',
  seed: 'seed',
};

const CRITERION_LONG: Record<Criterion, string> = {
  active: 'still in the tournament',
  points: 'points',
  headToHead: 'head-to-head wins among the tied teams',
  buchholz: 'Buchholz (points of the opponents)',
  gameDiff: 'game difference',
  scoreDiff: 'score difference',
  seed: 'seed',
};

const signed = (value: number): string => (value > 0 ? `+${value}` : String(value));

function teamNames(state: TournamentState, nameWidth: number): (id: TeamId | null) => string {
  const names = new Map(state.teams.map((team) => [team.id, plainName(team.name, nameWidth)]));
  return (id) => (id === null ? 'bye' : (names.get(id) ?? '?'));
}

/**
 * The standings as a table. The last column says which tiebreaker puts a team below the one above it. The score
 * column is only shown when scores were recorded, the Buchholz column only for Swiss.
 */
export function formatStandings(state: TournamentState, options: FormatOptions = {}): string[] {
  const nameWidth = options.nameWidth ?? DEFAULT_NAME_WIDTH;
  const nameOf = teamNames(state, nameWidth);
  const rows = getStandings(state);
  if (rows.length === 0) return chunkLines(['No teams yet.'], options);
  const showScore = rows.some((row) => row.scoreFor !== 0 || row.scoreAgainst !== 0);
  const showBuchholz = formatOf(state) === 'swiss';
  const showDraws = rows.some((row) => row.draws > 0);
  const names = rows.map((row) => nameOf(row.teamId) + (row.withdrawn ? ' (out)' : ''));
  const nameColumn = Math.max(4, ...names.map(width));

  const line = (cells: {
    rank: string;
    name: string;
    pts: string;
    wl: string;
    games: string;
    score: string;
    bh: string;
    by: string;
  }) =>
    [
      padStart(cells.rank, 2),
      padEnd(cells.name, nameColumn),
      padStart(cells.pts, 3),
      padStart(cells.wl, showDraws ? 7 : 5),
      padStart(cells.games, 5),
      ...(showScore ? [padStart(cells.score, 5)] : []),
      ...(showBuchholz ? [padStart(cells.bh, 3)] : []),
      cells.by,
    ]
      .join('  ')
      .trimEnd();

  const header = line({
    rank: '#',
    name: 'Team',
    pts: 'Pts',
    wl: showDraws ? 'W-D-L' : 'W-L',
    games: 'Games',
    score: 'Score',
    bh: 'BH',
    by: 'by',
  });
  const body = rows.map((row, index) =>
    line({
      rank: String(row.rank),
      name: names[index],
      pts: String(row.points),
      wl: showDraws ? `${row.wins}-${row.draws}-${row.losses}` : `${row.wins}-${row.losses}`,
      games: signed(row.gameDiff),
      score: signed(row.scoreDiff),
      bh: String(row.buchholz),
      by: row.decidedBy ? CRITERION_SHORT[row.decidedBy] : '',
    }),
  );
  return chunkLines(body, { ...options, header: [header] });
}

/** One sentence: why the one team ranks above the other. Safe for normal message text. */
export function formatRankingReason(state: TournamentState, a: TeamId, b: TeamId): string {
  const reason = explainRanking(getStandings(state), a, b);
  const nameOf = (id: TeamId): string => inlineName(state.teams.find((team) => team.id === id)?.name ?? '?');
  if (!reason) return 'These teams cannot be compared.';
  const { criterion, higherValue, lowerValue } = reason;
  if (criterion === 'active')
    return `${nameOf(reason.higher)} ranks above ${nameOf(reason.lower)}, which has left the tournament.`;
  const values = criterion === 'seed' ? `seed ${higherValue} v seed ${lowerValue}` : `${higherValue} v ${lowerValue}`;
  return `${nameOf(reason.higher)} ranks above ${nameOf(reason.lower)} on ${CRITERION_LONG[criterion]}: ${values}.`;
}

/** Game points of both sides, e.g. "2:1", or "1.5:0.5" when a game was drawn. */
function gamePoints(outcome: EncounterOutcome): string {
  const half = outcome.gamesDrawn / 2;
  return `${outcome.gamesA + half}:${outcome.gamesB + half}`;
}

function encounterLine(encounter: EncounterState, nameOf: (id: TeamId | null) => string, nameColumn: number): string {
  if (encounter.teamB === null) return ` ${padEnd(nameOf(encounter.teamA), nameColumn)} bye`;
  const outcome = encounterOutcome(encounter);
  const scores = encounter.games
    .filter((game) => game.result?.score)
    .map((game) => `${game.result!.score!.a}:${game.result!.score!.b}`);
  let result = gamePoints(outcome);
  let note = '';
  if (outcome.by === 'forfeit') {
    const by = encounter.forfeit!.by;
    result = by === 'both' ? '-:-' : by === 'A' ? '-:+' : '+:-';
    note = by === 'both' ? 'both forfeit' : `${nameOf(by === 'A' ? encounter.teamA : encounter.teamB)} forfeits`;
  } else if (outcome.drawn) {
    note = 'draw';
  } else if (!outcome.decided) {
    const playing = encounter.games.length > outcome.reportedGames;
    note = playing ? `game ${outcome.reportedGames + 1} running` : outcome.reportedGames > 0 ? 'in progress' : 'open';
    if (outcome.reportedGames === 0) result = 'v';
  }
  const details = [...(scores.length > 0 ? [scores.join(', ')] : []), ...(note ? [note] : [])];
  const marker = (side: 'A' | 'B'): string => (outcome.decided && outcome.winner === side ? '*' : ' ');
  return [
    `${marker('A')}${padEnd(nameOf(encounter.teamA), nameColumn)}`,
    padStart(result, 3),
    `${marker('B')}${padEnd(nameOf(encounter.teamB), nameColumn)}`,
    details.length > 0 ? `(${details.join('; ')})` : '',
  ]
    .join(' ')
    .trimEnd();
}

function nameColumnFor(state: TournamentState, nameOf: (id: TeamId | null) => string): number {
  return Math.max(4, ...state.teams.map((team) => width(nameOf(team.id))));
}

/** All rounds with their encounters and results. The winner of a decided encounter is marked with '*'. */
export function formatRounds(state: TournamentState, options: FormatOptions = {}): string[] {
  const nameOf = teamNames(state, options.nameWidth ?? DEFAULT_NAME_WIDTH);
  const nameColumn = nameColumnFor(state, nameOf);
  if (state.rounds.length === 0) return chunkLines(['No rounds yet.'], options);
  const lines: string[] = [];
  const total = totalRounds(state);
  for (const round of state.rounds) {
    lines.push(`Round ${round.number} of ${total}`);
    for (const id of round.encounterIds) lines.push(`  ${encounterLine(state.encounters[id], nameOf, nameColumn)}`);
  }
  return chunkLines(lines, options);
}

/** The encounters that should be running right now. */
export function formatCurrentEncounters(
  state: TournamentState,
  now?: Timestamp,
  options: FormatOptions = {},
): string[] {
  const nameOf = teamNames(state, options.nameWidth ?? DEFAULT_NAME_WIDTH);
  const nameColumn = nameColumnFor(state, nameOf);
  if (state.cancelled) return chunkLines(['The tournament was cancelled.'], options);
  if (state.paused) return chunkLines(['The tournament is paused.'], options);
  const active = activeEncounters(state, now);
  if (active.length === 0) {
    return chunkLines(
      [getPhase(state) === 'completed' ? 'The tournament is over.' : 'No encounter is running.'],
      options,
    );
  }
  const lines = active.map(({ encounter, gameNumber }) => {
    const where = encounter.round === null ? 'Final' : `Round ${encounter.round}`;
    const bestOf = encounter.settings.bestOf;
    const game = bestOf > 1 ? `  game ${gameNumber} of ${bestOf}` : '';
    const outcome = encounterOutcome(encounter);
    const standing = outcome.reportedGames > 0 ? gamePoints(outcome) : 'v';
    return `${padEnd(where, 8)} ${padEnd(nameOf(encounter.teamA), nameColumn)} ${padStart(standing, 3)} ${padEnd(nameOf(encounter.teamB), nameColumn)}${game}`.trimEnd();
  });
  return chunkLines(lines, options);
}

/** The final: who plays, the games so far and the winner, and a warning if it is not the top two any more. */
export function formatFinal(state: TournamentState, options: FormatOptions = {}): string[] {
  const nameOf = teamNames(state, options.nameWidth ?? DEFAULT_NAME_WIDTH);
  if (!state.final) {
    const phase = getPhase(state);
    const text =
      phase === 'cancelled'
        ? 'The tournament was cancelled.'
        : phase === 'completed'
          ? 'No final was played.'
          : 'The final is played by the top two of the standings.';
    return chunkLines([text], options);
  }
  const encounter = state.encounters[state.final.encounterId];
  const outcome = encounterOutcome(encounter);
  const lines = [
    `Final (best of ${encounter.settings.bestOf})`,
    `  ${encounterLine(encounter, nameOf, nameColumnFor(state, nameOf))}`,
  ];
  encounter.games.forEach((game) => {
    if (!game.result) return;
    const winner =
      game.result.winner === 'draw' ? 'draw' : nameOf(game.result.winner === 'A' ? encounter.teamA : encounter.teamB);
    const score = game.result.score ? ` ${game.result.score.a}:${game.result.score.b}` : '';
    lines.push(
      `  Game ${game.number}: ${winner}${score}${game.result.drawAtTimeLimit ? ' (after a draw at the time limit)' : ''}`,
    );
  });
  if (outcome.decided) {
    lines.push(
      outcome.winner ? `Winner: ${nameOf(outcome.winner === 'A' ? encounter.teamA : encounter.teamB)}` : 'No winner.',
    );
  }
  for (const warning of getWarnings(state)) {
    const [first, second] = warning.topTwo;
    lines.push(
      `Warning: the standings now have ${nameOf(first)} and ${nameOf(second)} on top.`,
      warning.acknowledged
        ? '  The final stands (acknowledged by the council).'
        : '  The final stands; the council has to acknowledge this.',
    );
  }
  return chunkLines(lines, options);
}

/** Rounds and final with their times relative to `now`, and the expected end. */
export function formatSchedule(state: TournamentState, now: Timestamp, options: FormatOptions = {}): string[] {
  const schedule = getSchedule(state, now);
  if (!schedule) return chunkLines(['No schedule yet: not enough teams.'], options);
  const minutes = (time: Timestamp): number => Math.round((time - now) / 60_000);
  const lines = schedule.entries.map((entry) => {
    const label = padEnd(entry.kind === 'final' ? 'Final' : `Round ${entry.round}`, 9);
    if (entry.status === 'done') return `${label} done`;
    if (entry.status === 'running') return `${label} running, up to ${formatDuration(minutes(entry.end))} left`;
    const start = minutes(entry.start);
    return `${label} ${start <= 0 ? 'now' : `in ${formatDuration(start)}`}`;
  });
  const phase = getPhase(state);
  if (phase === 'cancelled') lines.push('Cancelled.');
  else if (phase !== 'completed') lines.push(`Expected end in about ${formatDuration(minutes(schedule.estimatedEnd))}`);
  return chunkLines(lines, options);
}
