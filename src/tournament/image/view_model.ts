/**
 * What the tournament image shows, as plain data without any geometry: the step between the core's queries and
 * the layout. Pure, a function of the state, `now` and the options.
 */
import { encounterOutcome } from '../encounter';
import { roundRobinSchedule } from '../pairing';
import {
  activeEncounters,
  activeTeams,
  currentSettings,
  formatOf,
  getFinalRanking,
  getPhase,
  getStandings,
  getWarnings,
  totalRounds,
} from '../queries';
import { getSchedule } from '../schedule';
import type { Criterion, StandingRow } from '../standings';
import type { EncounterState, Format, Side, TeamId, TournamentState } from '../types';
import { cleanName } from './draw';
import type { TreeModel, TreeNodeModel, TreeRoundModel } from './tree';
import type { ImageLabels, TournamentView } from './types';

/** How loud the status tag is. Named after what it meant in colour; the theme decides how it looks. */
export type StatusTone = 'live' | 'gold' | 'neutral' | 'warn' | 'danger';

export interface HeaderModel {
  title: string;
  summary: string;
  /** Preformatted by the caller: the date, until the first round is paired. */
  start?: string;
  status: { text: string; tone: StatusTone };
  /** Preformatted by the caller; absent once nothing is left to play. */
  expectedEnd?: string;
  footer?: string;
}

export type ColumnKey = 'points' | 'record' | 'games' | 'score' | 'buchholz';

export interface StandingModel {
  rank: number;
  teamId: TeamId;
  name: string;
  withdrawn: boolean;
  /** Plays (or would play) the final. */
  finalist: boolean;
  cells: Record<ColumnKey, string>;
  /** The column whose value puts the team below the one above it, if it is a column of the table. */
  decidedColumn?: ColumnKey;
  /** Tiebreaks without a column of their own, shown as a small tag: 'h2h' or 'seed'. */
  decidedTag?: string;
}

export interface TableModel {
  title: string;
  columns: Array<{ key: ColumnKey; label: string }>;
  rows: StandingModel[];
}

export interface SideModel {
  teamId: TeamId;
  name: string;
  /** Game points ("2", "1.5"), 'W' for a win by forfeit, 'FF' for the team that forfeits. */
  total: string;
  /** Score of each reported game ("10"), '-' for a game without a score. Empty when no score was recorded. */
  maps: string[];
  /** Per game: this side won it. */
  mapWon: boolean[];
  winner: boolean;
  forfeits: boolean;
}

/** 'planned': not paired yet, but it is known who will meet (a later round of a round robin). */
export type EncounterStatus = 'done' | 'live' | 'open' | 'planned';

export interface EncounterModel {
  /** Empty for a planned encounter: it has no id yet. */
  id: string;
  final: boolean;
  round: number | null;
  status: EncounterStatus;
  bestOf: number;
  a: SideModel;
  /** null: a bye for `a`. */
  b: SideModel | null;
  /** Some game has a result or the encounter is decided: there are totals to show. */
  hasTotals: boolean;
}

export type RoundStatus = 'done' | 'live' | 'next' | 'upcoming';

export interface RoundModel {
  number: number;
  status: RoundStatus;
  /** Empty for a round that is not paired yet. */
  encounters: EncounterModel[];
  /** One box per encounter the round has or will have, in the order they are shown. */
  nodes: TreeNodeModel[];
}

export interface FinalModel {
  /** null until the final is paired. */
  encounter: EncounterModel | null;
  bestOf: number;
  /** Team that won the final. */
  champion: TeamId | null;
}

export interface PodiumEntry {
  rank: number;
  teamId: TeamId;
  name: string;
  label: string;
  record: string;
}

export interface CrossCell {
  encounterId: string;
  /** The side of the row team in that encounter. */
  side: Side;
  main: string;
  sub?: string;
  tone: 'win' | 'loss' | 'draw' | 'live' | 'open';
}

export interface CrossModel {
  teams: Array<{ teamId: TeamId; name: string; rank: number; withdrawn: boolean }>;
  /** cells[row][column]: the result of the row team against the column team, null where they have not been paired. */
  cells: Array<Array<CrossCell | null>>;
}

export interface LegendItem {
  /** The sample in front of the text: the rule of a finalist's row, an underlined value, or nothing. */
  mark: 'rule' | 'underline' | null;
  text: string;
}

export interface TournamentViewModel {
  header: HeaderModel;
  warnings: string[];
  /** Only for a completed tournament. */
  podium: PodiumEntry[] | null;
  /** null when there is nothing to list (a completed tournament of up to three teams). */
  table: TableModel | null;
  view: 'tree' | 'crossTable';
  /** The bracket: main stage and final. null when there is no layout yet. */
  tree: TreeModel | null;
  rounds: RoundModel[];
  /** null when no final will be played (no layout yet, or the tournament ended without one). */
  final: FinalModel | null;
  cross: CrossModel | null;
  legend: LegendItem[];
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;
const signed = (value: number): string => (value > 0 ? `+${value}` : String(value));
const FORMAT_NAME: Record<Format, string> = { swiss: 'Swiss', roundRobin: 'Round robin' };

function nameLookup(state: TournamentState): (id: TeamId) => string {
  const names = new Map(state.teams.map((team) => [team.id, cleanName(team.name)]));
  return (id) => names.get(id) ?? '?';
}

function liveEncounterIds(state: TournamentState, now: number): Set<string> {
  if (state.paused || state.cancelled) return new Set();
  const ids = new Set(activeEncounters(state, now).map((entry) => entry.encounter.id));
  // A game that was started and has no result yet is being played, whatever the schedule says.
  for (const encounter of Object.values(state.encounters)) {
    if (encounter.games.some((game) => !game.result)) ids.add(encounter.id);
  }
  return ids;
}

function encounterModel(
  encounter: EncounterState,
  nameOf: (id: TeamId) => string,
  live: ReadonlySet<string>,
): EncounterModel {
  const outcome = encounterOutcome(encounter);
  const reported = encounter.games.filter((game) => game.result);
  const anyScore = reported.some((game) => game.result?.score);
  const half = outcome.gamesDrawn / 2;
  const forfeitBy = encounter.forfeit?.by ?? null;
  const side = (which: Side, teamId: TeamId): SideModel => {
    const forfeits = forfeitBy === which || forfeitBy === 'both';
    const games = (which === 'A' ? outcome.gamesA : outcome.gamesB) + half;
    return {
      teamId,
      name: nameOf(teamId),
      total: forfeits ? 'FF' : forfeitBy ? 'W' : String(games),
      maps: anyScore
        ? reported.map((game) => {
            const score = game.result?.score;
            return score ? String(which === 'A' ? score.a : score.b) : '-';
          })
        : [],
      mapWon: anyScore ? reported.map((game) => game.result?.winner === which) : [],
      winner: outcome.decided && outcome.winner === which,
      forfeits,
    };
  };
  return {
    id: encounter.id,
    final: encounter.kind === 'final',
    round: encounter.round,
    status: outcome.decided ? 'done' : live.has(encounter.id) ? 'live' : 'open',
    bestOf: encounter.settings.bestOf,
    a: side('A', encounter.teamA),
    b: encounter.teamB === null ? null : side('B', encounter.teamB),
    hasTotals: outcome.decided || reported.length > 0,
  };
}

function roundStatus(encounters: EncounterModel[]): RoundStatus {
  if (encounters.every((encounter) => encounter.status === 'done')) return 'done';
  return encounters.some((encounter) => encounter.status === 'live') ? 'live' : 'next';
}

function headerStatus(
  state: TournamentState,
  rounds: RoundModel[],
  final: FinalModel | null,
): { text: string; tone: StatusTone } {
  const phase = getPhase(state);
  if (phase === 'cancelled') return { text: 'CANCELLED', tone: 'danger' };
  if (phase === 'completed') return { text: 'COMPLETED', tone: 'gold' };
  if (state.paused) return { text: 'PAUSED', tone: 'warn' };
  if (phase === 'registration') return { text: 'REGISTRATION', tone: 'neutral' };
  if (phase === 'seeded') return { text: 'STARTING SOON', tone: 'neutral' };
  if (phase === 'final') {
    const live = final?.encounter?.status === 'live';
    return { text: live ? 'FINAL · LIVE' : 'FINAL · UP NEXT', tone: live ? 'live' : 'gold' };
  }
  const total = rounds.length;
  // The round to look at: the first one that is not done (an older round can be open again after a correction).
  const current = rounds.find((round) => round.status !== 'done');
  if (!current) return { text: 'FINAL · UP NEXT', tone: 'gold' };
  const live = current.status === 'live';
  return {
    text: `ROUND ${current.number} OF ${total} · ${live ? 'LIVE' : 'UP NEXT'}`,
    tone: live ? 'live' : 'neutral',
  };
}

const DECIDED_COLUMN: Partial<Record<Criterion, ColumnKey>> = {
  buchholz: 'buchholz',
  gameDiff: 'games',
  scoreDiff: 'score',
};
const DECIDED_TAG: Partial<Record<Criterion, string>> = { headToHead: 'h2h', seed: 'seed' };

function recordOf(row: StandingRow, showDraws: boolean): string {
  return showDraws ? `${row.wins}-${row.draws}-${row.losses}` : `${row.wins}-${row.losses}`;
}

function standingModel(
  row: StandingRow,
  rank: number,
  nameOf: (id: TeamId) => string,
  showDraws: boolean,
  finalists: ReadonlySet<TeamId>,
  withTiebreak: boolean,
): StandingModel {
  const decidedColumn = withTiebreak && row.decidedBy ? DECIDED_COLUMN[row.decidedBy] : undefined;
  const decidedTag = withTiebreak && row.decidedBy ? DECIDED_TAG[row.decidedBy] : undefined;
  return {
    rank,
    teamId: row.teamId,
    name: nameOf(row.teamId),
    withdrawn: row.withdrawn,
    finalist: finalists.has(row.teamId),
    cells: {
      points: String(row.points),
      record: recordOf(row, showDraws),
      games: signed(row.gameDiff),
      score: signed(row.scoreDiff),
      buchholz: String(row.buchholz),
    },
    ...(decidedColumn ? { decidedColumn } : {}),
    ...(decidedTag ? { decidedTag } : {}),
  };
}

function crossModel(
  state: TournamentState,
  standings: StandingRow[],
  encounters: EncounterModel[],
  nameOf: (id: TeamId) => string,
): CrossModel {
  const teams = standings.map((row) => ({
    teamId: row.teamId,
    name: nameOf(row.teamId),
    rank: row.rank,
    withdrawn: row.withdrawn,
  }));
  const index = new Map(teams.map((team, position) => [team.teamId, position]));
  const cells: Array<Array<CrossCell | null>> = teams.map(() => teams.map(() => null));
  const cellFor = (encounter: EncounterModel, own: SideModel, other: SideModel, side: Side): CrossCell => {
    const base = { encounterId: encounter.id, side };
    if (encounter.status !== 'done') {
      const started = encounter.hasTotals ? `${own.total}:${other.total}` : undefined;
      return encounter.status === 'live'
        ? { ...base, main: 'LIVE', tone: 'live', ...(started ? { sub: started } : {}) }
        : { ...base, main: started ?? 'open', tone: 'open' };
    }
    const forfeit = own.forfeits || other.forfeits;
    const maps = own.maps.map((score, game) => `${score}:${other.maps[game]}`).join(' ');
    return {
      ...base,
      main: forfeit ? own.total : `${own.total}:${other.total}`,
      tone: own.winner ? 'win' : other.winner || own.forfeits ? 'loss' : 'draw',
      ...(forfeit ? { sub: 'forfeit' } : maps ? { sub: maps } : {}),
    };
  };
  for (const encounter of encounters) {
    if (encounter.final || !encounter.b) continue;
    const row = index.get(encounter.a.teamId);
    const column = index.get(encounter.b.teamId);
    if (row === undefined || column === undefined) continue;
    cells[row][column] = cellFor(encounter, encounter.a, encounter.b, 'A');
    cells[column][row] = cellFor(encounter, encounter.b, encounter.a, 'B');
  }
  return { teams, cells };
}

/** One box per encounter of a round that is not paired yet: "TBD v TBD", and a bye for an odd number of teams. */
function placeholderNodes(prefix: string, teamCount: number): TreeNodeModel[] {
  const nodes: TreeNodeModel[] = [];
  for (let index = 0; index < Math.floor(teamCount / 2); index++) {
    nodes.push({ id: `${prefix}-${index + 1}`, slots: ['TBD', 'TBD'] });
  }
  if (teamCount % 2 === 1 && teamCount > 1) nodes.push({ id: `${prefix}-bye`, slots: ['TBD', null] });
  return nodes;
}

const TREE_STATUS: Record<RoundStatus, NonNullable<TreeRoundModel['status']>> = {
  done: { text: 'DONE', tone: 'muted' },
  live: { text: 'LIVE', tone: 'live' },
  next: { text: 'UP NEXT', tone: 'normal' },
  upcoming: { text: '', tone: 'muted' },
};

/**
 * Main stage and final as a tree. The only connectors that are true for Swiss and round robin are the two from
 * the standings of the main stage into the final; who meets whom in a later round does not follow from single
 * results, so there are no lines between rounds.
 */
function treeModel(input: {
  format: Format;
  rounds: RoundModel[];
  final: FinalModel | null;
  labels: ImageLabels;
}): TreeModel {
  const { format, rounds, final, labels } = input;
  const tree: TreeModel = { stages: [], edges: [] };
  if (rounds.length > 0) {
    tree.stages.push({
      id: 'main',
      title: `MAIN STAGE · ${FORMAT_NAME[format].toUpperCase()}`,
      kind: 'main',
      rounds: rounds.map((round) => {
        const unpaired = round.status === 'upcoming';
        const pairing =
          unpaired && format === 'swiss'
            ? round.number === 1
              ? 'paired at the start'
              : `paired after round ${round.number - 1}`
            : undefined;
        const time = labels.rounds?.[round.number];
        const note = time ?? pairing;
        return {
          id: `round-${round.number}`,
          title: `Round ${round.number}`,
          ...(round.status !== 'upcoming' ? { status: TREE_STATUS[round.status] } : {}),
          ...(note ? { note: cleanName(note) } : {}),
          ...(time ? { noteKind: 'time' as const } : {}),
          nodes: round.nodes,
        };
      }),
    });
  }
  if (final) {
    const encounter = final.encounter;
    const id = encounter ? encounter.id : 'final';
    const status: TreeRoundModel['status'] = !encounter
      ? undefined
      : encounter.status === 'done'
        ? TREE_STATUS.done
        : encounter.status === 'live'
          ? TREE_STATUS.live
          : TREE_STATUS.next;
    tree.stages.push({
      id: 'final',
      title: 'FINAL',
      kind: 'final',
      rounds: [
        {
          id: 'final',
          title: 'Final',
          ...(status ? { status } : {}),
          ...(labels.final ? { note: cleanName(labels.final), noteKind: 'time' as const } : {}),
          nodes: [
            encounter
              ? { id, encounter, champion: final.champion }
              : { id, slots: ['1st seed', '2nd seed'], bestOf: final.bestOf },
          ],
        },
      ],
    });
    if (rounds.length > 0) {
      const resolved = encounter !== null;
      tree.edges.push(
        { from: { stage: 'main' }, to: { node: id, slot: 0 }, label: '1st', resolved },
        { from: { stage: 'main' }, to: { node: id, slot: 1 }, label: '2nd', resolved },
      );
    }
  }
  return tree;
}

/** A tournament that has not started, as far as it is planned: enough to draw the empty bracket. */
export interface TournamentPlanData {
  title: string;
  format: Format;
  /** Rounds of the main stage. */
  rounds: number;
  teamCount: number;
  /** Best-of of the final, for its box. Default 3. */
  finalBestOf?: number;
  /** The tag in the top right corner. Default "PLANNED". */
  status?: string;
  labels?: ImageLabels;
}

/** The view model of a planned tournament: header and an empty tree with a box for every encounter to come. */
export function buildPlanViewModel(plan: TournamentPlanData): TournamentViewModel {
  const labels = plan.labels ?? {};
  const roundCount = Math.max(0, Math.min(64, Math.floor(plan.rounds)));
  const teamCount = Math.max(0, Math.min(256, Math.floor(plan.teamCount)));
  const rounds: RoundModel[] = Array.from({ length: roundCount }, (_, index) => ({
    number: index + 1,
    status: 'upcoming' as const,
    encounters: [],
    nodes: placeholderNodes(`round-${index + 1}`, teamCount),
  }));
  const final: FinalModel = { encounter: null, bestOf: plan.finalBestOf ?? 3, champion: null };
  const tree = treeModel({ format: plan.format, rounds, final, labels });
  // A round robin is not paired round by round, but before the teams are known its boxes are just as empty.
  if (plan.format === 'roundRobin' && tree.stages[0]?.id === 'main') {
    for (const round of tree.stages[0].rounds) {
      if (!round.note) round.note = 'drawn at the start';
    }
  }
  const summary = [FORMAT_NAME[plan.format], `${plural(roundCount, 'round')} + final`, plural(teamCount, 'team')].join(
    ' · ',
  );
  return {
    header: {
      title: cleanName(plan.title),
      summary: labels.summary ? cleanName(labels.summary) : summary,
      ...(labels.start ? { start: cleanName(labels.start) } : {}),
      status: { text: cleanName(plan.status ?? labels.status ?? 'PLANNED'), tone: 'neutral' },
      ...(labels.expectedEnd ? { expectedEnd: cleanName(labels.expectedEnd) } : {}),
      ...(labels.footer ? { footer: cleanName(labels.footer) } : {}),
    },
    warnings: [],
    podium: null,
    table: null,
    view: 'tree',
    tree,
    rounds,
    final,
    cross: null,
    legend: [],
  };
}

export interface ViewModelOptions {
  now: number;
  view?: TournamentView;
  labels?: ImageLabels;
}

export function buildViewModel(state: TournamentState, options: ViewModelOptions): TournamentViewModel {
  const { now, labels = {} } = options;
  const nameOf = nameLookup(state);
  const phase = getPhase(state);
  const format = formatOf(state);
  const live = liveEncounterIds(state, now);
  const schedule = getSchedule(state, now);
  const total = state.layout ? totalRounds(state) : 0;

  const standings = getStandings(state);
  const rankOf = new Map(standings.map((row) => [row.teamId, row.rank]));
  /** The better placed team of an encounter decides where its box goes: the top of the table on top. */
  const boxOrder = (encounter: EncounterModel): number => {
    const a = rankOf.get(encounter.a.teamId) ?? Number.MAX_SAFE_INTEGER;
    const b = encounter.b ? (rankOf.get(encounter.b.teamId) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
    // Byes below everything that is played.
    return encounter.b ? Math.min(a, b) : Number.MAX_SAFE_INTEGER / 2 + a;
  };
  const toNodes = (encounters: EncounterModel[], prefix: string): TreeNodeModel[] =>
    [...encounters]
      .sort((first, second) => boxOrder(first) - boxOrder(second))
      .map((encounter, index) => ({ id: encounter.id || `${prefix}-${index + 1}`, encounter }));

  const rounds: RoundModel[] = state.rounds.map((round) => {
    const encounters = round.encounterIds.map((id) => encounterModel(state.encounters[id], nameOf, live));
    return {
      number: round.number,
      status: roundStatus(encounters),
      encounters,
      nodes: toNodes(encounters, `round-${round.number}`),
    };
  });
  if (phase !== 'completed' && phase !== 'cancelled' && !state.final) {
    const bestOf = currentSettings(state, { stage: 'main' }).bestOf;
    const schedule = format === 'roundRobin' && state.layout ? roundRobinSchedule(state.layout.teamOrder) : null;
    const out = new Set(state.teams.filter((team) => team.withdrawn).map((team) => team.id));
    const active = activeTeams(state).length;
    for (let number = rounds.length + 1; number <= total; number++) {
      const pairings = schedule?.[number - 1];
      let nodes: TreeNodeModel[];
      if (pairings) {
        // A round robin knows all its rounds from the start. A team that has left leaves its opponent without one.
        const planned: EncounterModel[] = [];
        for (const pairing of pairings) {
          const teams = [pairing.teamA, pairing.teamB].filter((id): id is TeamId => id !== null && !out.has(id));
          if (teams.length === 0) continue;
          const side = (teamId: TeamId): SideModel => ({
            teamId,
            name: nameOf(teamId),
            total: '',
            maps: [],
            mapWon: [],
            winner: false,
            forfeits: false,
          });
          planned.push({
            id: '',
            final: false,
            round: number,
            status: 'planned',
            bestOf,
            a: side(teams[0]),
            b: teams[1] ? side(teams[1]) : null,
            hasTotals: false,
          });
        }
        nodes = toNodes(planned, `round-${number}`);
      } else {
        nodes = placeholderNodes(`round-${number}`, active);
      }
      rounds.push({ number, status: 'upcoming', encounters: [], nodes });
    }
  }

  let final: FinalModel | null = null;
  if (state.final) {
    const encounter = encounterModel(state.encounters[state.final.encounterId], nameOf, live);
    const winner = encounter.a.winner ? encounter.a : encounter.b?.winner ? encounter.b : null;
    final = { encounter, bestOf: encounter.bestOf, champion: winner ? winner.teamId : null };
  } else if (state.layout && phase !== 'completed' && phase !== 'cancelled') {
    final = {
      encounter: null,
      bestOf: currentSettings(state, { stage: 'final', kind: 'final' }).bestOf,
      champion: null,
    };
  }

  // Standings
  const showScore = standings.some((row) => row.scoreFor !== 0 || row.scoreAgainst !== 0);
  const showDraws = standings.some((row) => row.draws > 0);
  const columns: TableModel['columns'] = [
    { key: 'points', label: 'Pts' },
    { key: 'record', label: showDraws ? 'W-D-L' : 'W-L' },
    { key: 'games', label: 'Games' },
    ...(showScore ? [{ key: 'score' as const, label: 'Score' }] : []),
    ...(format === 'swiss' && state.layout ? [{ key: 'buchholz' as const, label: 'BH' }] : []),
  ];
  const finalEncounter = state.final ? state.encounters[state.final.encounterId] : null;
  const anyResult = rounds.some((round) => round.encounters.some((encounter) => encounter.b && encounter.hasTotals));
  const finalists = new Set<TeamId>();
  if (finalEncounter) {
    finalists.add(finalEncounter.teamA);
    if (finalEncounter.teamB) finalists.add(finalEncounter.teamB);
  } else if (phase === 'rounds' && anyResult) {
    for (const row of standings.filter((candidate) => !candidate.withdrawn).slice(0, 2)) finalists.add(row.teamId);
  }

  let podium: PodiumEntry[] | null = null;
  let table: TableModel | null;
  const ranking = getFinalRanking(state);
  if (ranking) {
    const rowOf = new Map(standings.map((row) => [row.teamId, row]));
    const labelsByRank = ['CHAMPION', 'RUNNER-UP', 'THIRD PLACE'];
    podium = ranking.slice(0, 3).map((entry, position) => {
      const row = rowOf.get(entry.teamId);
      return {
        rank: entry.rank,
        teamId: entry.teamId,
        name: nameOf(entry.teamId),
        label: labelsByRank[position],
        record: row ? `${recordOf(row, showDraws)} in the rounds · ${plural(row.points, 'point')}` : '',
      };
    });
    const rest = ranking.slice(3).flatMap((entry) => {
      const row = rowOf.get(entry.teamId);
      return row ? [standingModel(row, entry.rank, nameOf, showDraws, new Set(), false)] : [];
    });
    table = rest.length > 0 ? { title: `PLACES 4 TO ${ranking.length}`, columns, rows: rest } : null;
  } else {
    table = {
      title: state.layout ? 'STANDINGS' : 'TEAMS',
      columns: state.layout ? columns : [],
      rows: standings.map((row) => standingModel(row, row.rank, nameOf, showDraws, finalists, true)),
    };
  }

  const wantsCross = format === 'roundRobin' && state.layout !== null && options.view === 'crossTable';
  const allModels = rounds.flatMap((round) => round.encounters);
  const cross = wantsCross ? crossModel(state, standings, allModels, nameOf) : null;

  const warnings = getWarnings(state).map((warning) => {
    const [first, second] = warning.topTwo;
    return (
      `The standings changed after the final was paired (now ${nameOf(first)} and ${nameOf(second)} on top). ` +
      (warning.acknowledged ? 'The final stands, as confirmed by the council.' : 'The final stands.')
    );
  });

  const legend: LegendItem[] = [];
  if (table && table.rows.some((row) => row.finalist)) {
    legend.push({ mark: 'rule', text: finalEncounter ? 'plays the final' : 'top two play the final' });
  }
  if (table && table.rows.some((row) => row.decidedColumn || row.decidedTag)) {
    legend.push({ mark: 'underline', text: 'the tiebreak that puts a team below the one above (H2H: head-to-head)' });
  }
  if (table && table.columns.some((column) => column.key === 'buchholz')) {
    legend.push({ mark: null, text: 'BH: Buchholz, the points of the opponents' });
  }

  const teamCount = state.teams.length;
  const summaryParts: string[] = [];
  if (schedule)
    summaryParts.push(
      FORMAT_NAME[schedule.format],
      `${plural(state.layout ? total : schedule.rounds, 'round')} + final`,
    );
  summaryParts.push(plural(teamCount, 'team'));
  const running = phase === 'rounds' || phase === 'final' || phase === 'seeded';
  const showStart = Boolean(labels.start) && state.rounds.length === 0 && phase !== 'cancelled';
  if (labels.date && !showStart) summaryParts.unshift(cleanName(labels.date));

  return {
    header: {
      title: cleanName(state.config.name),
      summary: labels.summary ? cleanName(labels.summary) : summaryParts.join(' · '),
      ...(labels.start && showStart ? { start: cleanName(labels.start) } : {}),
      status: labels.status
        ? { text: cleanName(labels.status), tone: headerStatus(state, rounds, final).tone }
        : headerStatus(state, rounds, final),
      ...(labels.expectedEnd && running ? { expectedEnd: cleanName(labels.expectedEnd) } : {}),
      ...(labels.footer ? { footer: cleanName(labels.footer) } : {}),
    },
    warnings,
    podium,
    table,
    view: cross ? 'crossTable' : 'tree',
    tree: state.layout
      ? treeModel({
          format,
          rounds: cross ? [] : rounds,
          final,
          labels,
        })
      : null,
    rounds,
    final,
    cross,
    legend,
  };
}
