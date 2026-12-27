/**
 * The menus of the council console. Pure: a flow is nothing but the path of what was picked so far, and `screenOf`
 * says for a path and the tournament AS IT IS NOW what is shown: more options, a field to fill in, or a decision to
 * confirm. So every step is checked against the current state again, and the decision that is carried out is the one
 * computed from the state it is applied to, not the one that was shown (`fingerprint` tells whether they are the same).
 */
import {
  acknowledgeWarning,
  addSwissRound,
  admitToStandby,
  changeSettings,
  dropSwissRound,
  fillPlace,
  forfeitEncounter,
  overrideGame,
  setScore,
  pause,
  recordNoShow,
  reinstatePlayer,
  reinstateTeam,
  reportGame,
  resume,
  revertEvent,
  substitutePlayer,
  withdrawPlayer,
  withdrawTeam,
} from '../commands';
import { encounterOutcome, nextGameNumber } from '../encounter';
import { formatLayoutPreview, inlineName, plainName } from '../format';
import { planLayout } from '../planning';
import {
  allEncounters,
  currentSettings,
  formatOf,
  getPhase,
  getWarnings,
  isShort,
  settingsLevels,
  totalRounds,
} from '../queries';
import { getSchedule } from '../schedule';
import { applySettingsPatch, resolveSettings } from '../settings';
import type { TournamentRecord } from '../storage/types';
import type {
  CommandContext,
  EncounterState,
  EventType,
  GameResult,
  SettingsOverrides,
  SettingsPatch,
  SettingsScope,
  SettingsTarget,
  TournamentError,
  TournamentSettings,
  TournamentState,
} from '../types';
import { EventBatch } from './core_log';
import {
  Decision,
  decisionsOf,
  consequencePrint,
  effectLines,
  findDecision,
  gameLabel,
  placeLabel,
  settingName,
  settingValueText,
  targetName,
  teamLabel,
  teamLines,
  warningLines,
} from './council_render';
import { checkinEffect, checkinState, setCheckin } from './check_ins';
import { applyEffect, CouncilEffect, isBeforeStartOnly } from './effects';
import { electionOf, standings } from './election';
import type { CycleData } from './cycle_data';
import { cycleDecisions } from './cycle_decisions';
import { activeEnrolments, applyEnrolment, CapacityRules, Enrolment, viewRoster } from './enrolment';
import { openProposals, rankMaps } from './map_vote';
import { MAX_START_AHEAD_MS, MAX_START_GRACE_MINUTES } from './limits';
import { holdOf, keptOutOf } from './queue_hold';
import { closesAt, CouncilAction, graceMinutesOf, ServiceMeta } from './meta';
import {
  hasSomethingLeft,
  MAX_COUNCIL_MIN_VOTES,
  MAX_SCORE,
  MAX_MAP_POOL,
  RunSettings,
  runSettingsOf,
  standbyInUse,
} from './running';
import {
  changeLines,
  electionViewOf,
  holdersOf,
  isCurrentElection,
  SeatAction,
  seatActionsOf,
  seatsOf,
  takeSeatBack,
  withElection,
  withSeatAction,
} from './seat_record';
import { beforeStart, closedBy, graceFrom, MIN_NOTICE_MINUTES, moveStart, startTimesOf, timesFor } from './start_times';
import {
  AUTO_LARGE,
  AUTO_SMALL,
  canBeAuto,
  convertByHand,
  dissolvedBy,
  modeOf,
  openedBy,
  SizeChoice,
  teamsOfSize,
  withSize,
} from './team_size';
import { allTeams, membersOf, teamById } from './teams';
import { discordTime, discordTimeWithRelative, parseLocalDateTime, START_FORMAT } from './time';
import { takeBack } from './undo';
import { settingsOf } from './render';
import { mention, testPlayerName } from '../../utils/test_players';
import { plural } from '../../utils/text';

const MINUTE = 60_000;
/** Discord: at most this many options in a menu; two are kept for turning the page. */
const PAGE = 23;

export interface FlowContext {
  record: TournamentRecord;
  meta: ServiceMeta;
  state: TournamentState;
  rules: CapacityRules;
  /** The team sizes the gamemode can play. */
  sizes: readonly SizeChoice[];
  now: number;
  /** The undecided matches, by encounter. */
  live: ReadonlyMap<string, { matchId: string; gameNumber: number; state: string }>;
  /** Display names for the menus (they cannot show mentions). */
  names: ReadonlyMap<string, string>;
  /** What is stored for the gamemode: the seats of the council outlive the tournament. */
  cycle: CycleData;
}

/** Everything the council decided: about this tournament, the poll and the seats of the council. Oldest first. */
export const allDecisionsOf = (ctx: Pick<FlowContext, 'state' | 'meta' | 'cycle'>): Decision[] =>
  [...decisionsOf(ctx.state, ctx.meta), ...cycleDecisions(ctx.cycle).map(({ decision }) => decision)].sort(
    (a, b) => a.at - b.at,
  );

export interface Option {
  value: string;
  label: string;
  description?: string;
}

/** How a decision is carried out, see CouncilDesk. */
export type Execution =
  /** Events in the core's log; `lead` says which of them stands for the decision. */
  | {
      kind: 'log';
      lead: EventType[];
      run(batch: EventBatch, as: CommandContext, reason?: string): TournamentError | null;
    }
  /** A change of the meta that is recorded as a CouncilAction; null: not possible (any more). */
  | {
      kind: 'meta';
      action: Pick<
        CouncilAction,
        | 'type'
        | 'playerId'
        | 'enrolment'
        | 'team'
        | 'before'
        | 'after'
        | 'target'
        | 'effect'
        | 'checkins'
        | 'mapVotes'
        | 'joined'
      >;
      change(meta: ServiceMeta, now: number): ServiceMeta | null;
      /** It still matters when the tournament is over. */
      whenOver?: boolean;
    }
  /** A decision about a seat in the council, recorded with the gamemode as a SeatAction. */
  | { kind: 'seat'; action: Pick<SeatAction, 'type' | 'target' | 'playerId' | 'tournamentId'> }
  | { kind: 'force'; matchId: string; team: 1 | 2 }
  | { kind: 'restart'; matchId: string; title: string }
  | { kind: 'cancel' };

export interface Proposal {
  title: string;
  lines: string[];
  /** What undoing it does and does not restore. */
  undo: string;
  /** What the decision is based on: carried out only while this is the same as when it was shown. */
  fingerprint: string;
  danger?: boolean;
  /** The reason is not optional. Its text is the label of the field. */
  needsReason?: string;
  /** The reason that is used when none is given. */
  reason?: string;
  execute: Execution;
}

export type Screen =
  | { kind: 'menu'; text: string; options: Option[]; placeholder: string }
  | { kind: 'input'; text: string; label: string; button: string; value?: string; max: number; hint?: string }
  | { kind: 'confirm'; proposal: Proposal }
  /** Nothing to pick here. */
  | { kind: 'text'; text: string };

const text = (message: string): Screen => ({ kind: 'text', text: message });
const menu = (message: string, options: Option[], placeholder: string): Screen =>
  options.length > 0
    ? { kind: 'menu', text: message, options, placeholder }
    : text(`${message}\nThere is nothing to pick.`);
const confirm = (proposal: Proposal): Screen => ({ kind: 'confirm', proposal });
/** After a changed result. Who the final is between then is among the effects, see effectLines. */
const ROUNDS_STAY =
  'Rounds that are paired already stay as they are; later ones follow the new standings. A final that has no match yet ' +
  'is paired again if the top two change; one that has a match, or was played, stands.';
const STALE = 'That is not possible (any more): the tournament has changed. Go back and look again.';

const UNDO_LOG = 'Undo restores it as if it had not happened. Games that were played in between stay played.';

/** The options of one page, with the values that turn it. */
export function pageOf(options: readonly Option[], page: number): Option[] {
  if (options.length <= 25) return [...options];
  const pages = Math.ceil(options.length / PAGE);
  const shown = Math.min(Math.max(0, page), pages - 1);
  return [
    ...options.slice(shown * PAGE, (shown + 1) * PAGE),
    ...(shown > 0 ? [{ value: `page:${shown - 1}`, label: '◀ Previous page' }] : []),
    ...(shown < pages - 1 ? [{ value: `page:${shown + 1}`, label: '▶ Next page' }] : []),
  ];
}

const firstError = (batch: EventBatch): TournamentError | null => batch.refused[0] ?? null;

/** A decision in the core's log, tried out on the state as it is: refused here means refused later. */
function logProposal(
  ctx: FlowContext,
  input: Omit<Proposal, 'execute' | 'undo' | 'lines'> & {
    undo?: string;
    lines?: string[];
    lead: EventType[];
    run: Extract<Execution, { kind: 'log' }>['run'];
    /** What it leads to is part of what is confirmed: should that have changed, it is shown again. */
    printEffects?: boolean;
  },
): Screen {
  const { lead, run, lines, undo, printEffects, ...rest } = input;
  const batch = new EventBatch(ctx.state);
  const error = run(batch, { now: ctx.now, actor: 'preview', role: 'council' });
  if (error) return text(`That is not possible: ${error.message}.`);
  if (batch.events.length === 0) return text('That changes nothing: it is like this already.');
  batch.advance(ctx.now);
  return confirm({
    ...rest,
    ...(printEffects ? { fingerprint: `${rest.fingerprint}:${consequencePrint(ctx.state, batch.state)}` } : {}),
    lines: [
      ...(lines ?? []),
      ...(printEffects ? teamLines(ctx.state, batch.state) : []),
      ...effectLines(ctx.state, batch.state, ctx.now),
    ],
    undo: undo ?? UNDO_LOG,
    execute: { kind: 'log', lead, run },
  });
}

/** Runs commands one after the other; the first refusal is the answer. */
const run =
  (...commands: Array<(batch: EventBatch, as: CommandContext, reason?: string) => void>) =>
  (batch: EventBatch, as: CommandContext, reason?: string): TournamentError | null => {
    for (const command of commands) {
      command(batch, as, reason);
      if (batch.refused.length > 0) break;
    }
    return firstError(batch);
  };

const nameOf = (ctx: FlowContext, playerId: string): string => plainName(ctx.names.get(playerId) || playerId, 40);
const plainTeam = (ctx: FlowContext, teamId: string | null): string =>
  plainName(ctx.state.teams.find((team) => team.id === teamId)?.name ?? '?', 40);

// --- matches and results -----------------------------------------------------------------------------------------

/** What the result of an encounter hangs on: changes when a game is reported or corrected, or a forfeit comes or goes. */
const encounterPrint = (encounter: EncounterState): string =>
  JSON.stringify([
    encounter.games.map(
      (game) =>
        game.result && [
          game.result.winner,
          game.result.overriddenBy,
          game.result.score,
          game.result.scoreDisputed,
          game.result.scoreSetBy,
        ],
    ),
    encounter.forfeit?.eventId,
  ]);

/** "10:7", or why there is none. */
const scoreText = ({ score, scoreDisputed }: GameResult): string =>
  score ? `${score.a}:${score.b}` : scoreDisputed ? 'none: the teams entered different ones' : 'none';

function encounterStatus(ctx: FlowContext, encounter: EncounterState): string {
  if (encounter.forfeit) {
    const { by } = encounter.forfeit;
    return by === 'both' ? 'both teams forfeited' : `${by === 'A' ? 'Red' : 'Blue'} forfeited`;
  }
  const outcome = encounterOutcome(encounter);
  if (outcome.decided) {
    const winner = outcome.winner === 'A' ? encounter.teamA : outcome.winner === 'B' ? encounter.teamB : null;
    return winner ? `won by ${plainTeam(ctx, winner)}` : 'drawn';
  }
  const live = ctx.live.get(encounter.id);
  return live ? `being played (${live.state.replace('_', ' ')})` : 'open, no match right now';
}

function gamesScreen(ctx: FlowContext, path: readonly string[]): Screen {
  const { state } = ctx;
  if (!ctx.meta.run) return text('The tournament has not started: there are no matches yet.');
  if (state.cancelled) return text('The tournament is cancelled. Undo the cancellation first.');
  const [encounterId, action, typed] = path;
  const encounters = allEncounters(state).filter((encounter) => encounter.teamB !== null);
  if (encounterId === undefined) {
    const open = encounters.filter((encounter) => !encounterOutcome(encounter).decided);
    const rest = encounters.filter((encounter) => encounterOutcome(encounter).decided).reverse();
    return menu(
      '**Matches & results** — which match?',
      [...open, ...rest].map((encounter) => ({
        value: encounter.id,
        label: `${placeLabel(state, encounter.id)}: ${plainTeam(ctx, encounter.teamA)} vs ${plainTeam(ctx, encounter.teamB)}`,
        description: encounterStatus(ctx, encounter),
      })),
      'Pick a match',
    );
  }
  const encounter = encounters.find((candidate) => candidate.id === encounterId);
  if (!encounter) return text(STALE);
  const { decided } = encounterOutcome(encounter);
  const live = ctx.live.get(encounter.id);
  const next = nextGameNumber(encounter);
  const place = placeLabel(state, encounter.id);
  const [red, blue] = [encounter.teamA, encounter.teamB as string];
  const print = encounterPrint(encounter);

  if (action === undefined) {
    const options: Option[] = [];
    if (!decided) {
      for (const [side, teamId] of [
        ['A', red],
        ['B', blue],
      ] as const) {
        options.push({
          value: `win:${next}:${side}`,
          label: `Set the winner of ${gameLabel(state, encounter.id, next)}: ${plainTeam(ctx, teamId)}`,
          description: live ? 'Ends the match that is running with this result' : 'There is no match right now',
        });
      }
    }
    for (const game of encounter.games) {
      if (!game.result) continue;
      for (const [side, teamId] of [
        ['A', red],
        ['B', blue],
      ] as const) {
        if (game.result.winner === side) continue;
        options.push({
          value: `over:${game.number}:${side}`,
          label: `Change the result of ${gameLabel(state, encounter.id, game.number)}: ${plainTeam(ctx, teamId)} wins`,
        });
      }
    }
    for (const game of encounter.games) {
      if (!game.result) continue;
      options.push({
        value: `score:${game.number}`,
        label: `Set the score of ${gameLabel(state, encounter.id, game.number)}`,
        description: scoreText(game.result),
      });
    }
    if (live) {
      options.push({
        value: 'restart',
        label: `Start ${gameLabel(state, encounter.id, live.gameNumber)} again`,
        description: 'The running match ends without a result; a new one is made',
      });
    }
    if (encounter.forfeit) {
      options.push({ value: 'lift', label: 'Take the forfeit back' });
    } else {
      options.push(
        { value: 'forfeit:A', label: `Forfeit: ${plainTeam(ctx, red)} loses` },
        { value: 'forfeit:B', label: `Forfeit: ${plainTeam(ctx, blue)} loses` },
        { value: 'forfeit:both', label: 'Forfeit: both teams lose' },
      );
    }
    return menu(
      `**${place}**: **${teamLabel(state, red)}** (Red) vs **${teamLabel(state, blue)}** (Blue) — ${inlineName(encounterStatus(ctx, encounter), 100)}`,
      options,
      'What should happen?',
    );
  }

  const [what, first, second] = action.split(':');
  const winnerId = second === 'A' ? red : blue;
  if (what === 'win' && (second === 'A' || second === 'B')) {
    if (decided || Number(first) !== next) return text(STALE);
    const title = `Set the result of ${gameLabel(state, encounter.id, next)}: **${teamLabel(state, winnerId)}** wins`;
    const undo =
      'Undo takes the result back and the game is played again with a new match (as long as no later game of this ' +
      'encounter was played). The votes and the channels of the match that ends now are gone.';
    const fingerprint = `win:${encounter.id}:${next}:${print}`;
    if (live) {
      return confirm({
        title,
        lines: ['The match that is running ends with this result.'],
        undo,
        fingerprint,
        danger: true,
        execute: { kind: 'force', matchId: live.matchId, team: second === 'A' ? 1 : 2 },
      });
    }
    return logProposal(ctx, {
      title,
      lines: ['There is no match for this game: only the tournament gets the result, no ratings change.'],
      undo,
      fingerprint,
      danger: true,
      lead: ['gameReported'],
      run: run((batch, as) =>
        batch.run((current) => reportGame(current, { encounterId, gameNumber: next, winner: second }, as)),
      ),
    });
  }
  if (what === 'over' && (second === 'A' || second === 'B')) {
    const game = encounter.games[Number(first) - 1];
    if (!game?.result || game.result.winner === second) return text(STALE);
    return logProposal(ctx, {
      title: `Change the result of ${gameLabel(state, encounter.id, game.number)}: **${teamLabel(state, winnerId)}** wins`,
      lines: [
        encounter.settings.rated
          ? game.matchId
            ? 'The stored result is corrected and all ratings are computed again.'
            : 'No rated match was played for this game: the ratings stay.'
          : 'The tournament is unrated: no ratings change.',
        ...(game.result.score
          ? [`The score ${scoreText(game.result)} is removed; you can set another one after this.`]
          : []),
        ROUNDS_STAY,
      ],
      undo: 'Undo restores the old result, the standings and (if rated) the ratings. Pairings made in between stand.',
      fingerprint: `over:${encounter.id}:${print}`,
      lead: ['gameOverridden'],
      run: run((batch, as, reason) =>
        batch.run((current) =>
          overrideGame(current, { encounterId, gameNumber: game.number, winner: second, reason }, as),
        ),
      ),
    });
  }
  if (what === 'score') {
    const game = encounter.games[Number(first) - 1];
    if (!game?.result) return text(STALE);
    const { result } = game;
    const label = gameLabel(state, encounter.id, game.number);
    const heading = `**Score of ${label}**: ${teamLabel(state, red)} (Red) : ${teamLabel(state, blue)} (Blue), now ${scoreText(result)}`;
    if (typed === undefined) {
      return {
        kind: 'input',
        text: `${heading}. Red first, e.g. \`10:7\`. Nothing at all removes the score.`,
        label: 'Red:Blue, empty: no score',
        button: 'Enter the score…',
        max: 15,
        hint: 'empty: no score',
      };
    }
    const parsed = /^\s*(\d{1,7})\s*[:\-]\s*(\d{1,7})\s*$/.exec(typed);
    if (!parsed && typed.trim() !== '') return text('A score looks like `10:7`, Red first.');
    const score = parsed ? { a: Number(parsed[1]), b: Number(parsed[2]) } : null;
    const { maxGameScore } = runSettingsOf(currentSettings(state));
    if (score && Math.max(score.a, score.b) > (maxGameScore ?? MAX_SCORE)) {
      return text(
        maxGameScore === null
          ? `A score has at most ${String(MAX_SCORE).length} digits.`
          : `No score is higher than ${maxGameScore} (**Settings** → ${settingName('maxGameScore')}).`,
      );
    }
    return logProposal(ctx, {
      title: score ? `Set the score of ${label} to **${score.a}:${score.b}**` : `Remove the score of ${label}`,
      lines: [
        `${teamLabel(state, red)} (Red) : ${teamLabel(state, blue)} (Blue), now ${scoreText(result)}. Who won stays, and so do the ratings.`,
        'It counts for the order of teams that are equal otherwise. Rounds that are paired already stay as they are, ' +
          'and so does the final: a score never changes who plays it.',
      ],
      undo: 'Undo restores the score that was there before.',
      fingerprint: `score:${encounter.id}:${print}`,
      lead: ['scoreSet'],
      run: run((batch, as, reason) =>
        batch.run((current) => setScore(current, { encounterId, gameNumber: game.number, score, reason }, as)),
      ),
    });
  }
  if (what === 'forfeit' && (first === 'A' || first === 'B' || first === 'both')) {
    if (encounter.forfeit) return text(STALE);
    const who = first === 'both' ? 'both teams lose' : `**${teamLabel(state, first === 'A' ? red : blue)}** loses`;
    return logProposal(ctx, {
      title: `Forfeit of ${place}: ${who}`,
      lines: live ? ['The match that is running ends without a result.'] : [],
      undo: `${UNDO_LOG} A match that is ended by this is played again from the start.`,
      fingerprint: `forfeit:${encounter.id}:${print}`,
      danger: true,
      lead: ['encounterForfeited'],
      run: run((batch, as, reason) =>
        batch.run((current) => forfeitEncounter(current, { encounterId, by: first, reason }, as)),
      ),
    });
  }
  if (what === 'lift') {
    if (!encounter.forfeit) return text(STALE);
    return undoScreen(ctx, encounter.forfeit.eventId);
  }
  if (what === 'restart') {
    if (!live) return text(STALE);
    const title = `${place} (${plainTeam(ctx, red)} vs ${plainTeam(ctx, blue)})`;
    // Whoever is in the teams now plays, not whoever started the match that ends.
    const lineUp = [red, blue].map((id) => {
      const players = state.teams.find((team) => team.id === id)?.players ?? [];
      const short = isShort(state, id) ? ' and **an open place**' : '';
      return `**${teamLabel(state, id)}**: ${players.map((playerId) => mention(playerId)).join(' ')}${short}`;
    });
    return confirm({
      title: `Start ${gameLabel(state, encounter.id, live.gameNumber)} again`,
      lines: [
        'The running match ends without a result, its channels are deleted, and a new match is made.',
        `The new match is played by the teams as they are now — ${lineUp.join('; ')}.`,
        ...([red, blue].some((id) => isShort(state, id))
          ? ['⚠️ It does not start before you have filled the open place (**Players & teams**).']
          : []),
      ],
      undo: '**This cannot be undone**: the votes and the channels of the running match are gone.',
      fingerprint: `restart:${live.matchId}:${lineUp.join()}`,
      danger: true,
      execute: { kind: 'restart', matchId: live.matchId, title },
    });
  }
  return text(STALE);
}

// --- players and teams -------------------------------------------------------------------------------------------

/** What the players vote on: the maps, and who joins the council. */
function votesScreen(ctx: FlowContext, path: readonly string[]): Screen {
  const { meta } = ctx;
  const [key] = path;
  const open = beforeStart(meta, ctx.now);
  const election = electionOf(meta);
  // Switched off: who stands already is only shown again when it is switched on again.
  const held = runSettingsOf(settingsOf(ctx.record)).councilElection;
  const counted = election.result !== undefined || meta.phase === 'cancelled' || meta.phase === 'completed';
  const seats = seatsOf(ctx.cycle);
  if (key === undefined) {
    // Who was taken out and can come back: by the decision that stands about them.
    const out = [
      ...(meta.council?.actions ?? []).flatMap(({ id, effect, type, undoneBy }) =>
        type === 'effect' && !undoneBy && effect?.kind === 'candidateOut' && (!counted || currentElection(ctx))
          ? [{ id, playerId: effect.playerId }]
          : [],
      ),
      ...seatActionsOf(ctx.cycle)
        .filter(
          ({ type, undoneBy, tournamentId }) => type === 'out' && !undoneBy && tournamentId === seats?.tournamentId,
        )
        .map(({ id, playerId }) => ({ id, playerId })),
    ];
    const own = seats?.tournamentId === ctx.record.id;
    return menu(
      counted
        ? '**Council seats** — pick a player to take away the seat they were elected into, or to give it back.'
        : held
          ? '**Maps & election** — pick a map to take it out of the vote, or a player to take them out of the election.'
          : '**Maps** — pick a map to take it out of the vote. There is no council election (setting).',
      [
        ...(open && held && !election.closed ? [{ value: 'close', label: 'Close the election now' }] : []),
        ...(counted || !held ? [] : standings(meta)).map(({ playerId, votes }) => ({
          value: `out:${playerId}`,
          label: nameOf(ctx, playerId),
          description: `candidate, votes: ${votes}`,
        })),
        ...(open ? rankMaps(meta) : []).map((proposal) => ({
          value: `map:${proposal.map}`.slice(0, 100),
          label: `Map ${plainName(proposal.map, 60)}`,
          description: `votes: ${proposal.votes}`,
        })),
        ...holdersOf(ctx.cycle).map((playerId) => ({
          value: `seat:${playerId}`,
          label: `${own ? '' : 'Seat: '}${nameOf(ctx, playerId)}`,
          description:
            seats?.given[playerId]?.state === 'taken'
              ? 'elected, but an administrator took the access away'
              : own
                ? 'elected, has a seat in the council'
                : 'has a seat in the council since the last election',
        })),
        ...out.map(({ id, playerId }) => ({
          value: `back:${id}`,
          label: `Bring back ${nameOf(ctx, playerId)}`,
          description: 'taken out by the council',
        })),
      ],
      counted ? 'Pick a player' : held ? 'Pick a map or a player' : 'Pick a map',
    );
  }
  if (key.startsWith('back:')) return undoScreen(ctx, key.slice(5));
  if (key.startsWith('seat:')) {
    const playerId = key.slice(5);
    if (!seats || !holdersOf(ctx.cycle).includes(playerId)) return text(STALE);
    const action = { type: 'out' as const, playerId, tournamentId: seats.tournamentId };
    return confirm({
      title: `Take ${mention(playerId)} out of the council election: they lose their seat`,
      lines: changeLines(ctx.cycle, withSeatAction(ctx.cycle, { ...action, at: 0, by: '' }), playerId),
      undo: 'Undo gives the seat back, until the next election. Access an administrator took away is not given back.',
      danger: true,
      fingerprint: `seat:${playerId}:${seats.tournamentId}`,
      execute: { kind: 'seat', action },
    });
  }
  if (key === 'close') {
    return effectProposal(
      ctx,
      { kind: 'electionClosed' },
      {
        title: 'Close the council election now',
        lines: ['Nobody can stand or vote any more. The votes are counted when check-in closes, as planned.'],
        undo: 'Undo opens it again.',
      },
    );
  }
  if (key.startsWith('out:')) {
    const playerId = key.slice(4);
    return effectProposal(
      ctx,
      { kind: 'candidateOut', playerId },
      {
        title: `Take ${mention(playerId)} out of the council election`,
        lines: ['They cannot stand again. The votes for them do not count.'],
        undo: 'Undo lets them back in, with their votes.',
        danger: true,
      },
    );
  }
  const proposal = openProposals(meta).find(({ map }) => `map:${map}`.slice(0, 100) === key);
  if (!proposal) return text(STALE);
  return effectProposal(
    ctx,
    { kind: 'mapRemoved', map: proposal.map },
    {
      title: `Take the map **${inlineName(proposal.map, 60)}** out of the vote`,
      lines: [`Proposed by ${mention(proposal.by)}. It cannot be proposed again.`],
      undo: 'Undo puts it back, with its votes.',
      danger: true,
    },
  );
}

/** Whether the seats go by the election of this tournament (or would, if it gave somebody one). */
const currentElection = ({ meta, record, cycle }: FlowContext): boolean => {
  const { result } = electionOf(meta);
  return result !== undefined && isCurrentElection(cycle, record.id, result.at);
};

/** A decision about what the players decide themselves, see effects.ts. */
function effectProposal(
  ctx: FlowContext,
  effect: CouncilEffect,
  shown: Pick<Proposal, 'title' | 'lines' | 'undo' | 'danger'>,
): Screen {
  const possible = (meta: ServiceMeta, now: number): boolean =>
    beforeStart(meta, now) || (!isBeforeStartOnly(effect) && meta.phase === 'checkin');
  if (!possible(ctx.meta, ctx.now)) {
    return text('The tournament has started (or is over): this cannot be changed any more.');
  }
  if (!applyEffect(effect, ctx.meta, ctx.rules, ctx.now)) return text(STALE);
  return confirm({
    ...shown,
    fingerprint: `effect:${JSON.stringify(effect)}`,
    execute: {
      kind: 'meta',
      action: { type: 'effect', effect },
      change: (current, at) => (possible(current, at) ? applyEffect(effect, current, ctx.rules, at) : null),
    },
  });
}

const REASONS: Record<string, string> = { noshow: 'no-show', banned: 'banned' };

/** Before the start: the sign-up list. */
/** The council presses Check in (or takes it back) for a player. */
function checkinScreen(ctx: FlowContext, enrolment: Enrolment, checkIn: boolean): Screen {
  const { meta, now } = ctx;
  const { playerId } = enrolment;
  if (meta.phase !== 'checkin' || !beforeStart(meta, now)) return text('Check-in is not open.');
  const state = checkinState(enrolment);
  if (state > 0 === checkIn)
    return text(`${mention(playerId)} is ${checkIn ? 'checked in already' : 'not checked in'}.`);
  const effect = checkinEffect(playerId, state, checkIn ? now : -now);
  return confirm({
    title: checkIn ? `Check ${mention(playerId)} in` : `Take the check-in of ${mention(playerId)} back`,
    lines: [
      ...(checkIn
        ? [
            enrolment.status === 'waitlisted'
              ? 'They stay on the waitlist: they play if somebody before them is not there, else they are on standby.'
              : 'They have a place, by their sign-up. If they are not there, the match shows it.',
          ]
        : ['They stay signed up in their place, and can check in again themselves.']),
      'They get a DM, and can change it themselves.',
    ],
    undo: `Undo ${checkIn ? 'takes the check-in back' : 'checks them in again'}, unless the player changed it since.`,
    fingerprint: `checkin:${playerId}:${state}`,
    execute: {
      kind: 'meta',
      action: { type: 'effect', effect },
      change: (current, at) => (beforeStart(current, at) ? setCheckin(current, playerId, effect.now) : null),
    },
  });
}

function signUpScreen(ctx: FlowContext, path: readonly string[]): Screen {
  const { meta, rules } = ctx;
  const [key, why] = path;
  const active = activeEnrolments(meta);
  const removed = Object.values(meta.enrolments).filter((enrolment) => enrolment.status === 'removed');
  if (key === undefined) {
    return menu(
      '**Players** — pick somebody to check in or to take off the sign-up list, or somebody who was removed to let them ' +
        'sign up again.',
      [
        ...allTeams(meta).map((team) => ({
          value: `team:${team.id}`,
          label: `Team ${plainName(team.name, 40)}`,
          description: `premade, ${membersOf(meta, team.id).length} of ${plural(rules.teamSize, 'player')}`,
        })),
        ...active.map((enrolment) => ({
          value: enrolment.playerId,
          label: nameOf(ctx, enrolment.playerId),
          description: `${enrolment.status}${enrolment.checkedInAt != null ? ', checked in' : ''}`,
        })),
        ...removed.map((enrolment) => ({
          value: enrolment.playerId,
          label: nameOf(ctx, enrolment.playerId),
          description: 'removed by the council',
        })),
      ],
      'Pick a player',
    );
  }
  if (key.startsWith('team:')) {
    const team = teamById(meta, key.slice(5));
    if (!team) return text(STALE);
    const members = membersOf(meta, team.id).map((member) => member.playerId);
    return effectProposal(
      ctx,
      { kind: 'teamDissolved', team, members },
      {
        title: `Dissolve the premade team **${inlineName(team.name, 60)}**`,
        lines: ['Its players stay signed up, on their own. They can make a new team.'],
        undo: 'Undo brings the team back, with those of its players who are not in another team by then.',
        danger: true,
      },
    );
  }
  const enrolment = Object.prototype.hasOwnProperty.call(meta.enrolments, key) ? meta.enrolments[key] : undefined;
  if (!enrolment || enrolment.status === 'withdrawn') return text(STALE);
  const fingerprint = `enrolment:${key}:${enrolment.status}`;
  const proposal = (type: 'remove' | 'reinstate'): Pick<Proposal, 'fingerprint' | 'execute'> => ({
    fingerprint,
    execute: {
      kind: 'meta',
      action: {
        type: type === 'remove' ? 'removed' : 'readmitted',
        playerId: key,
        enrolment,
        ...(teamById(meta, enrolment.teamId) ? { team: teamById(meta, enrolment.teamId)! } : {}),
      },
      change: (current, now) => {
        const result = applyEnrolment(current, { type, playerId: key, at: now }, rules);
        if (!result.changed) return null;
        return { ...current, enrolments: result.roster.enrolments, nextSeq: result.roster.nextSeq };
      },
    },
  });
  if (enrolment.status === 'removed') {
    return confirm({
      title: `Allow ${mention(key)} to sign up again`,
      lines: ['They are not signed up by this; they have to press Enrol.'],
      undo: 'Undo bars them again.',
      ...proposal('reinstate'),
    });
  }
  const open = meta.phase === 'checkin' && beforeStart(meta, ctx.now);
  const present = enrolment.checkedInAt != null;
  if (why === undefined) {
    return menu(
      `${mention(key)} is ${enrolment.status}${open ? `, ${present ? 'checked in' : 'not checked in'}` : ''}.`,
      [
        ...(open
          ? [
              present
                ? { value: 'out', label: 'Take the check-in back' }
                : { value: 'in', label: 'Check in', description: 'As if they had pressed the button themselves' },
            ]
          : []),
        { value: 'banned', label: 'Remove: banned' },
        { value: 'other', label: 'Remove: another reason…' },
      ],
      'What should happen?',
    );
  }
  if (why === 'in' || why === 'out') return checkinScreen(ctx, enrolment, why === 'in');
  if (why !== 'banned' && why !== 'other') return text(STALE);
  return confirm({
    title: `Remove ${mention(key)} from the sign-up list`,
    lines: ['They cannot sign up again, and get a DM.'],
    undo: 'Undo puts them back in the place they had, with their check-in. The DM cannot be taken back.',
    danger: true,
    ...(why === 'other' ? { needsReason: 'Why is the player removed?' } : { reason: REASONS[why] }),
    ...proposal('remove'),
  });
}

/** Who has signed up and is not part of the tournament: removed before the start, not checked in, or out by now. */
export function outsidersOf({ meta, state }: Pick<FlowContext, 'meta' | 'state'>): string[] {
  if (!standbyInUse(state) || state.teams.length === 0) return [];
  // The players who are left of a team that is out can play for another one; they leave theirs for that.
  const inside = new Set([...state.teams.flatMap((team) => (team.withdrawn ? [] : team.players)), ...state.standby]);
  return Object.values(meta.enrolments)
    .filter(({ playerId }) => !inside.has(playerId))
    .sort((a, b) => Number(b.status === 'removed') - Number(a.status === 'removed') || a.seq - b.seq)
    .map(({ playerId }) => playerId);
}

/** Who is kept out of the queues, and changing that by hand for one player. */
function queuesScreen(ctx: FlowContext, path: readonly string[]): Screen {
  const { state, meta } = ctx;
  if (meta.phase !== 'running' || ['completed', 'cancelled'].includes(getPhase(state))) {
    return text('The tournament is over: it keeps nobody out of the queues.');
  }
  const actions = meta.council?.actions ?? [];
  const kept = new Set(keptOutOf(state, meta, ctx.now).players);
  const everybody = [
    ...new Set([...state.teams.flatMap((team) => [...team.players, ...team.formerPlayers]), ...state.standby]),
  ];
  const status = (playerId: string): string => {
    const hold = holdOf(actions, playerId);
    if (hold === 'released' && kept.has(playerId)) return 'released by the council, but their match is due';
    if (hold) return `${hold} by the council`;
    return kept.has(playerId) ? 'kept out: has something to play' : 'free: nothing left to play';
  };
  const [playerId, what] = path;
  if (playerId === undefined) {
    return menu(
      '**Queues** — who takes part is kept out of the queues while they have something to play. For whom do you want ' +
        'to decide that yourself?',
      everybody.map((id) => ({ value: id, label: nameOf(ctx, id), description: status(id) })),
      'Pick a player',
    );
  }
  if (!everybody.includes(playerId)) return text(STALE);
  const hold = holdOf(actions, playerId);
  if (what === undefined) {
    return menu(
      `${mention(playerId)}: ${status(playerId)}.${hold ? ' **Undo** of that decision lets the rule decide again.' : ''}`,
      [
        ...(hold === 'locked' ? [] : [{ value: 'lock', label: 'Lock: no queues until the tournament is over' }]),
        ...(hold === 'released'
          ? []
          : [{ value: 'release', label: 'Release: free to join queues between their matches' }]),
      ],
      'What should happen?',
    );
  }
  if ((what !== 'lock' && what !== 'release') || hold === (what === 'lock' ? 'locked' : 'released')) return text(STALE);
  const effect: CouncilEffect = { kind: what === 'lock' ? 'queueLocked' : 'queueReleased', playerId };
  return confirm({
    title:
      what === 'lock'
        ? `Lock ${mention(playerId)} out of the queues until the tournament is over`
        : `Release ${mention(playerId)} for the queues`,
    lines:
      what === 'lock'
        ? ['Also when they have nothing left to play. They leave the queues they wait in; a match they are in goes on.']
        : [
            'Also when they still have something to play. Nothing else changes: they stay in the tournament. Once a ' +
              'match of theirs is due they are kept out until it is played or forfeited.',
            ...(hasSomethingLeft(state, playerId)
              ? [
                  '⚠️ Should they be in a queue match when their next match is due, they can finish it; then they have ' +
                    'the usual time to get ready.',
                ]
              : []),
          ],
    undo: 'Undo restores what was decided before, or the rule. It ends with the tournament by itself.',
    fingerprint: `queue:${playerId}:${hold}`,
    execute: {
      kind: 'meta',
      action: { type: 'effect', effect },
      change: (current) => applyEffect(effect, current, ctx.rules, ctx.now),
    },
  });
}

function peopleScreen(ctx: FlowContext, path: readonly string[]): Screen {
  const { state, meta } = ctx;
  if (meta.phase === 'registration' || meta.phase === 'checkin') return signUpScreen(ctx, path);
  if (!meta.run || meta.phase === 'cancelled') return text('Nobody is playing.');
  const [teamId, action, detail] = path;
  if (teamId === undefined) {
    return menu(
      '**Players & teams** — which team?',
      [
        ...[...state.teams]
          .sort((a, b) => a.seed - b.seed)
          .map((team) => ({
            value: team.id,
            label: plainTeam(ctx, team.id),
            description: team.withdrawn
              ? 'withdrawn'
              : `${isShort(state, team.id) ? 'SHORT OF A PLAYER, ' : ''}${plural(team.players.length, 'player')}${team.formerPlayers.length > 0 ? `, ${team.formerPlayers.length} left` : ''}`,
          })),
        ...(state.standby.length > 0 || outsidersOf(ctx).length > 0
          ? [
              {
                value: 'standby',
                label: 'Standby players',
                description: `${state.standby.length} waiting; bring somebody in who is not part of it`,
              },
            ]
          : []),
        ...(meta.phase === 'running' && getPhase(state) !== 'completed'
          ? [
              {
                value: 'queues',
                label: 'Queues: lock or release a player',
                description: `${plural(keptOutOf(state, meta, ctx.now).players.length, 'player')} kept out of the queues right now`,
              },
            ]
          : []),
      ],
      'Pick a team',
    );
  }
  if (teamId === 'queues') return queuesScreen(ctx, path.slice(1));
  const team = state.teams.find((candidate) => candidate.id === teamId);
  if (!team && teamId !== 'standby') return text(STALE);
  const print = JSON.stringify([state.teams.map((t) => [t.id, t.players, t.withdrawn]), state.standby]);
  const name = team ? `**${teamLabel(state, team.id)}**` : 'The standby players';

  const short = team !== undefined && isShort(state, team.id);
  if (action === undefined) {
    return menu(
      team
        ? `${name}${team.withdrawn ? ' is withdrawn' : short ? ' is short of a player: who gets the place?' : ''}`
        : name,
      [
        ...(short ? state.standby : []).map((id) => ({
          value: `fill:${id}`,
          label: `Give the open place to ${nameOf(ctx, id)}`,
          description: 'on standby',
        })),
        ...(team?.players ?? state.standby).map((id) => ({ value: `p:${id}`, label: `${nameOf(ctx, id)}…` })),
        ...(team ? [] : outsidersOf(ctx)).map((id) => ({
          value: `admit:${id}`,
          label: `Bring ${nameOf(ctx, id)} in as a standby player`,
          description:
            meta.enrolments[id].status === 'removed' ? 'removed before the start' : 'signed up, but not part of it now',
        })),
        ...(team?.formerPlayers ?? []).map((id) => ({
          value: `back:${id}`,
          label: `Bring ${nameOf(ctx, id)} back`,
          description: 'left the team or was replaced',
        })),
        ...(team
          ? [
              team.withdrawn
                ? { value: 'reinstate', label: 'Bring the team back' }
                : { value: 'withdraw', label: 'Withdraw the whole team' },
            ]
          : []),
      ],
      'Pick a player or an action',
    );
  }
  if (team && action === 'withdraw') {
    return logProposal(ctx, {
      title: `Withdraw team ${name}`,
      lines: ['It forfeits what it is playing and is not paired again. Its players get a DM.'],
      undo: 'Undo brings the team back; what it forfeited by this is open again. Rounds paired in between stand.',
      fingerprint: `team:${team.id}:${team.withdrawn}`,
      danger: true,
      lead: ['teamWithdrawn'],
      run: run((batch, as, reason) => batch.run((s) => withdrawTeam(s, { teamId: team.id, reason }, as))),
    });
  }
  if (team && action === 'reinstate') {
    return logProposal(ctx, {
      title: `Bring team ${name} back`,
      lines: ['It is paired again from the next round. What it forfeited stays forfeited.'],
      fingerprint: `team:${team.id}:${team.withdrawn}`,
      lead: ['teamReinstated'],
      run: run((batch, as, reason) => batch.run((s) => reinstateTeam(s, { teamId: team.id, reason }, as))),
    });
  }
  const colon = action.indexOf(':');
  const playerId = action.slice(colon + 1);
  if (!team && action.startsWith('admit:')) {
    if (!outsidersOf(ctx).includes(playerId)) return text(STALE);
    const old = state.teams.find((candidate) => candidate.players.includes(playerId));
    return logProposal(ctx, {
      title: `Bring ${mention(playerId)} into the tournament as a standby player`,
      lines: [
        'They wait at the end of the standby list, cannot join queues meanwhile, and get a DM.',
        ...(old
          ? [`They leave **${teamLabel(state, old.id)}**, which is out: should it come back, it is without them.`]
          : []),
      ],
      undo:
        'Undo takes them out again. Should they have a place in a team by then, it is open again and you decide who ' +
        'gets it; who was replaced does not come back.',
      fingerprint: `people:${print}`,
      lead: ['standbyAdded'],
      run: run((batch, as, reason) => {
        const left = old ? batch.run((s) => withdrawPlayer(s, { playerId, reason }, as)) : null;
        return left && !left.ok ? left : batch.run((s) => admitToStandby(s, { playerId, reason }, as));
      }),
    });
  }
  if (team && action.startsWith('back:')) {
    if (!team.formerPlayers.includes(playerId)) return text(STALE);
    const free = team.players.length < resolveSettings(settingsLevels(state)).teamSize;
    // Whoever took the place gives it back; if that is not known (they left too), one who was not in the team at first.
    const swap = [...state.events]
      .reverse()
      .find((e) => e.type === 'playerSubstituted' && e.out === playerId && team.players.includes(e.in));
    const first = state.events
      .flatMap((e) => (e.type === 'teamsFinalised' ? e.teams : []))
      .filter((t) => t.id === team.id);
    const later = team.players.filter((id) => !first.some((t) => t.players.includes(id)));
    const out =
      swap?.type === 'playerSubstituted' ? swap.in : (later[later.length - 1] ?? team.players[team.players.length - 1]);
    return logProposal(ctx, {
      title: `Bring ${mention(playerId)} back into ${name}`,
      lines: [
        ...(free ? [] : [`The team is complete: ${mention(out)} leaves it (they do not go back to standby).`]),
        ...(team.withdrawn ? ['The team is brought back too.'] : []),
      ],
      fingerprint: `people:${print}`,
      lead: ['playerReinstated', 'playerSubstituted'],
      run: run(
        (batch, as, reason) =>
          batch.run((s) =>
            free
              ? reinstatePlayer(s, { playerId, teamId: team.id, reason }, as)
              : substitutePlayer(s, { teamId: team.id, out, in: playerId, reason }, as),
          ),
        (batch, as, reason) => {
          if (batch.state.teams.find((t) => t.id === team.id)?.withdrawn) {
            batch.run((s) => reinstateTeam(s, { teamId: team.id, reason }, as));
          }
        },
      ),
    });
  }
  if (team && action.startsWith('fill:')) {
    if (team.withdrawn) return text(`${name} is out of the tournament (withdrawn): there is no place to fill.`);
    if (!short) return text(`${name} is complete: the place is filled already.`);
    if (!state.standby.includes(playerId))
      return text(`${testPlayerName(playerId) ?? `<@${plainName(playerId, 20)}>`} is not on standby (any more).`);
    return logProposal(ctx, {
      title: `${mention(playerId)} gets the open place in ${name}`,
      lines: ['They leave the standby list and get a DM. What the team has to play starts right away if it is due.'],
      undo: 'Undo opens the place again; the player is on standby again. DMs cannot be taken back.',
      fingerprint: `people:${print}`,
      lead: ['placeFilled'],
      run: run((batch, as, reason) => batch.run((s) => fillPlace(s, { teamId: team.id, playerId, reason }, as))),
    });
  }
  if (!action.startsWith('p:') || !(team?.players ?? state.standby).includes(playerId)) return text(STALE);

  const noShows = state.noShows.filter((noShow) => noShow.playerId === playerId);
  const usesStandby = standbyInUse(state);
  if (detail === undefined) {
    return menu(
      `${mention(playerId)} ${team ? `plays in ${name}` : 'is on standby'}${noShows.length > 0 ? ` · ${noShows.length} no-show(s) recorded` : ''}.`,
      [
        { value: 'remove:noshow', label: 'Remove from the tournament: no-show' },
        { value: 'remove:banned', label: 'Remove from the tournament: banned' },
        { value: 'remove:other', label: 'Remove from the tournament: another reason…' },
        { value: 'noshow', label: 'Only record a no-show' },
        ...noShows.slice(-5).map((noShow) => ({
          value: `clear:${noShow.eventId}`,
          label: `Clear the no-show ${noShow.eventId}`,
          description: plainName(noShow.note ?? noShow.kind, 60),
        })),
        ...(team && !team.withdrawn ? state.standby : []).map((id) => ({
          value: `sub:${id}`,
          label: `Replace by ${nameOf(ctx, id)} (standby)`,
        })),
      ],
      'What should happen?',
    );
  }
  const [what, arg] = [detail.split(':')[0], detail.slice(detail.indexOf(':') + 1)];
  const live = [...ctx.live.entries()].find(([id, match]) => {
    const encounter = state.encounters[id];
    return team && match.state === 'in_progress' && [encounter?.teamA, encounter?.teamB].includes(team.id);
  });
  const goesOn =
    'The game that is being played goes on with the players who started it; who is out casts no more vote.';
  if (what === 'remove' && ['noshow', 'banned', 'other'].includes(arg)) {
    const { shortTeamWaitMinutes } = runSettingsOf(resolveSettings(settingsLevels(state)));
    return logProposal(ctx, {
      title: `Remove ${mention(playerId)} from the tournament`,
      lines:
        !team || team.withdrawn
          ? []
          : team.players.length === 1
            ? [`Nobody is left in the team then: **${name} is out** too.`]
            : [
                `Their place in ${name} is open then and **you decide who gets it** (you are asked right after this). To ` +
                  'replace them in one step, go back and pick the standby player.',
                `The next match of the team waits ${shortTeamWaitMinutes} min for that, then it is forfeited.`,
                ...(live ? [goesOn] : []),
              ],
      undo: 'Undo brings the player (and the team) back; who took the place is on standby again. DMs cannot be taken back.',
      fingerprint: `people:${print}`,
      danger: true,
      ...(arg === 'other' ? { needsReason: 'Why is the player removed?' } : { reason: REASONS[arg] }),
      lead: ['playerWithdrawn'],
      run: run(
        (batch, as, reason) => batch.run((s) => withdrawPlayer(s, { playerId, reason }, as)),
        (batch, as) => {
          if (arg !== 'noshow') return;
          batch.run((s) =>
            recordNoShow(
              s,
              { kind: 'other', playerId, ...(team ? { teamId: team.id } : {}), note: 'by the council' },
              as,
            ),
          );
        },
      ),
    });
  }
  if (what === 'sub' && team) {
    if (!state.standby.includes(arg)) return text(STALE);
    return logProposal(ctx, {
      title: `Replace ${mention(playerId)} by ${mention(arg)} in ${name}`,
      lines: [
        ...(live ? [goesOn] : []),
        ...(usesStandby
          ? []
          : ['The final is being played: a match that has not begun starts again with the new player.']),
      ],
      undo: 'Undo swaps them back; the standby player is on standby again. DMs cannot be taken back.',
      fingerprint: `people:${print}`,
      lead: ['playerSubstituted'],
      run: run((batch, as, reason) =>
        batch.run((s) => substitutePlayer(s, { teamId: team.id, out: playerId, in: arg, reason }, as)),
      ),
    });
  }
  if (what === 'noshow') {
    return logProposal(ctx, {
      title: `Record a no-show of ${mention(playerId)}`,
      lines: ['Nothing else changes.'],
      undo: 'Undo clears it.',
      fingerprint: `noshow:${playerId}:${noShows.length}`,
      lead: ['noShowRecorded'],
      run: run((batch, as, reason) =>
        batch.run((s) =>
          recordNoShow(
            s,
            { kind: 'other', playerId, ...(team ? { teamId: team.id } : {}), note: reason ?? 'by the council' },
            as,
          ),
        ),
      ),
    });
  }
  if (what === 'clear') {
    if (!noShows.some((noShow) => noShow.eventId === arg)) return text(STALE);
    return logProposal(ctx, {
      title: `Clear the no-show \`${arg}\` of ${mention(playerId)}`,
      lines: ['Only the record is cleared. A forfeit it came with stays (undo that forfeit instead).'],
      fingerprint: `noshow:${playerId}:${arg}`,
      lead: ['eventReverted'],
      run: run((batch, as, reason) => batch.run((s) => revertEvent(s, { eventId: arg, reason }, as))),
    });
  }
  return text(STALE);
}

// --- settings ----------------------------------------------------------------------------------------------------

interface SettingField {
  key: string;
  /** In `extra` instead of a setting of the core. */
  extra?: boolean;
  /** Fixed choices, or the range of a number. */
  choices?: Array<{ value: string; patch: unknown }>;
  range?: [number, number];
  /** The number can be left empty: no limit. */
  optional?: boolean;
  /** Means nothing for a stage or a kind. */
  baseOnly?: boolean;
  /** About what the players decide before the start. */
  untilStart?: boolean;
}

const numbers = (...values: number[]) => values.map((value) => ({ value: String(value), patch: value }));
const ON_OFF = [
  { value: 'on', patch: true },
  { value: 'off', patch: false },
];

const SETTING_FIELDS: readonly SettingField[] = [
  { key: 'mapTimeLimitMinutes', range: [1, 180] },
  { key: 'bestOf', choices: ['1', '3', '5'].map((value) => ({ value, patch: Number(value) })) },
  { key: 'breakMinutes', range: [0, 120] },
  { key: 'readyTimeoutSeconds', range: [30, 3600] },
  { key: 'mapSelection', choices: ['random', 'ban', 'vote'].map((value) => ({ value, patch: value })) },
  { key: 'onReadyTimeout', extra: true, choices: ['forfeit', 'council'].map((value) => ({ value, patch: value })) },
  { key: 'shortTeamWaitMinutes', extra: true, range: [0, 60], baseOnly: true },
  { key: 'maxMissedReadyUps', extra: true, range: [1, 9], baseOnly: true },
  { key: 'scoreEntryMinutes', extra: true, range: [0, 10] },
  { key: 'maxGameScore', extra: true, range: [1, MAX_SCORE], optional: true, baseOnly: true },
  { key: 'voteGraceMinutes', extra: true, range: [0, 120] },
  { key: 'maxParallelEncounters', range: [1, 50], optional: true, baseOnly: true },
  { key: 'maxDurationMinutes', range: [10, 1440], baseOnly: true },
  {
    key: 'autoMoveVoice',
    choices: ON_OFF,
  },
  { key: 'premadeTeams', extra: true, choices: ON_OFF, baseOnly: true, untilStart: true },
  { key: 'mapVoting', extra: true, choices: ON_OFF, baseOnly: true, untilStart: true },
  { key: 'mapPoolSize', extra: true, choices: numbers(3, 5, 7, 9), baseOnly: true, untilStart: true },
  { key: 'minVotedMaps', extra: true, range: [1, MAX_MAP_POOL], baseOnly: true, untilStart: true },
  { key: 'councilElection', extra: true, choices: ON_OFF, baseOnly: true, untilStart: true },
  { key: 'councilSeats', extra: true, choices: numbers(1, 2, 3, 4, 5), baseOnly: true, untilStart: true },
  { key: 'councilMinVotes', extra: true, range: [1, MAX_COUNCIL_MIN_VOTES], baseOnly: true, untilStart: true },
];

const TARGETS: Record<string, SettingsTarget> = {
  base: { level: 'base' },
  main: { level: 'stage', stage: 'main' },
  final: { level: 'stage', stage: 'final' },
  regular: { level: 'kind', kind: 'regular' },
  finalmatch: { level: 'kind', kind: 'final' },
};

const readSetting = (settings: TournamentSettings, field: SettingField): unknown =>
  field.extra
    ? runSettingsOf(settings)[field.key as keyof RunSettings]
    : settings[field.key as keyof TournamentSettings];

/** The value of a field as typed or picked; an error in plain words when it is not one. */
export function parseSetting(field: SettingField, raw: string): { value: unknown } | { error: string } {
  if (field.choices) {
    const choice = field.choices.find((candidate) => candidate.value === raw);
    return choice ? { value: choice.patch } : { error: 'this is not one of the choices' };
  }
  const typed = raw.trim();
  if (typed === '' && field.optional) return { value: null };
  const [min, max] = field.range as [number, number];
  if (!/^\d{1,6}$/.test(typed) || Number(typed) < min || Number(typed) > max) {
    return {
      error: `it has to be a whole number from ${min} to ${max}${field.optional ? ', or empty for no limit' : ''}`,
    };
  }
  return { value: Number(typed) };
}

/** How long after the advertised start check-in stays open: the deadline is with the tournament, not in its settings. */
function graceScreen(ctx: FlowContext, raw: string | undefined): Screen {
  const { meta, now } = ctx;
  if (!beforeStart(meta, now)) return text('Check-in is closed: this cannot be changed any more.');
  const from = graceMinutesOf(meta);
  if (raw === undefined) {
    return {
      kind: 'input',
      text:
        `The tournament starts ${discordTimeWithRelative(meta.startAt)}. Players can check in until ` +
        `${discordTime(closesAt(meta), 't')} (${plural(from, 'minute')} after that); then the teams are drawn and the ` +
        'first matches start.',
      label: `0 to ${MAX_START_GRACE_MINUTES} minutes`,
      button: 'Enter the minutes…',
      max: 2,
    };
  }
  const to = Number(raw.trim());
  if (!/^\d{1,2}$/.test(raw.trim()) || to > MAX_START_GRACE_MINUTES) {
    return text(`That does not work: it has to be a whole number from 0 to ${MAX_START_GRACE_MINUTES}.`);
  }
  if (to === from) return text('That changes nothing: it is like this already.');
  if (graceFrom(meta, to, now) !== to) return text('That does not work: check-in would close in less than a minute.');
  if (meta.checkinOpensAt >= closesAt({ ...meta, graceMinutes: to })) {
    return text('That does not work: check-in opens at the start, so there would be no time for it.');
  }
  return effectProposal(
    ctx,
    { kind: 'graceSet', from, to },
    {
      title: `Close check-in ${plural(to, 'minute')} after the start`,
      lines: [
        `Check-in closes ${discordTimeWithRelative(closesAt({ ...meta, graceMinutes: to }))} (before: ` +
          `${discordTime(closesAt(meta), 't')}); then the teams are drawn and the first matches start.`,
        'The start that is shown everywhere stays as it is. It is announced in the weekly channel.',
      ],
      undo: 'Undo restores the old end; if that has passed by then, check-in closes a minute later.',
    },
  );
}

function settingsScreen(ctx: FlowContext, path: readonly string[]): Screen {
  const { state, meta } = ctx;
  if (meta.phase === 'completed' || meta.phase === 'cancelled') return text('The tournament is over.');
  const [scope, key, raw] = path;
  // The size of the teams is not in the log before they are made.
  const sized = (settings: SettingsOverrides): SettingsOverrides => withSize(settings, ctx.record, meta);
  const levels = { ...settingsLevels(state), tournament: sized(state.settings) };
  const inRounds = state.layout !== null && getPhase(state) === 'rounds' && formatOf(state) === 'swiss';
  const resolved = (at: SettingsScope, from = levels): TournamentSettings => resolveSettings(from, at);
  const show = (field: SettingField, from = levels): string => {
    const [main, final] = [resolved({ stage: 'main' }, from), resolved({ stage: 'final' }, from)].map((settings) =>
      settingValueText(field.key, readSetting(settings, field)),
    );
    return main === final ? main : `${main}, final ${final}`;
  };
  if (scope === undefined) {
    return menu(
      `**Settings now**\n${SETTING_FIELDS.map((field) => `• ${settingName(field.key)}: **${show(field)}**`).join('\n')}\n` +
        'Changes apply to games that have not started; the number of games of an encounter to the next round. What do ' +
        'you want to change?',
      [
        ...Object.entries(TARGETS).map(([value, target]) => ({
          value,
          label: `For the ${targetName(target).replace(/^the /, '')}`,
          ...(value === 'base' ? { description: 'Unless a stage or a kind of match says otherwise' } : {}),
        })),
        ...(beforeStart(meta, ctx.now)
          ? [
              {
                value: 'grace',
                label: 'Time to check in after the start',
                description: `now ${plural(graceMinutesOf(meta), 'minute')}`,
              },
            ]
          : []),
        ...(inRounds
          ? [
              { value: 'addround', label: 'One more round', description: `now ${totalRounds(state)}` },
              { value: 'dropround', label: 'One round less', description: `now ${totalRounds(state)}` },
            ]
          : []),
      ],
      'Pick what to change',
    );
  }
  if (scope === 'grace') return graceScreen(ctx, key);
  if (scope === 'addround' || scope === 'dropround') {
    const add = scope === 'addround';
    return logProposal(ctx, {
      title: add ? 'Add a round' : 'Drop a round',
      undo: 'Undo restores the number of rounds. A round that was paired in between stays.',
      fingerprint: `rounds:${totalRounds(state)}`,
      lead: [add ? 'swissRoundAdded' : 'swissRoundDropped'],
      run: run((batch, as, reason) =>
        batch.run((s) => (add ? addSwissRound(s, { reason }, as) : dropSwissRound(s, { reason }, as))),
      ),
    });
  }
  const target = Object.prototype.hasOwnProperty.call(TARGETS, scope) ? TARGETS[scope] : undefined;
  if (!target) return text(STALE);
  const fields = SETTING_FIELDS.filter(
    (field) => (target.level === 'base' || !field.baseOnly) && !(field.untilStart && !beforeStart(ctx.meta, ctx.now)),
  );
  if (key === undefined) {
    return menu(
      `Settings for the ${targetName(target).replace(/^the /, '')} — which one?`,
      fields.map((field) => ({ value: field.key, label: settingName(field.key), description: `now ${show(field)}` })),
      'Pick a setting',
    );
  }
  const field = fields.find((candidate) => candidate.key === key);
  if (!field) return text(STALE);
  if (raw === undefined) {
    const heading = `**${settingName(key)}** (${targetName(target)}), now ${show(field)}`;
    if (field.choices) {
      return menu(
        heading,
        field.choices.map(({ value, patch }) => ({ value, label: settingValueText(key, patch) })),
        'Pick a value',
      );
    }
    const [min, max] = field.range as [number, number];
    return {
      kind: 'input',
      text: heading,
      label: `${min} to ${max}${field.optional ? ', empty: no limit' : ''}`,
      button: 'Enter a value…',
      max: 6,
      ...(field.optional ? { hint: 'empty: no limit' } : {}),
    };
  }
  const parsed = parseSetting(field, raw);
  if ('error' in parsed) return text(`**${settingName(key)}**: ${parsed.error}.`);
  // The bans and votes of the maps keep their other options, where there are any.
  const value =
    key === 'mapSelection' ? { ...resolved({ stage: 'main' }).mapSelection, mode: parsed.value } : parsed.value;
  const patch = (field.extra ? { extra: { [key]: value } } : { [key]: value }) as SettingsPatch;
  const after = { ...levels, tournament: sized(applySettingsPatch(state.settings, target, patch)) };
  const lines = [`${settingName(key)}: ${show(field)} → **${show(field, after)}**`];
  if (settingValueText(key, value) === show(field)) {
    lines.push('This is the value it has already: nothing changes for the matches.');
  } else if (show(field) === show(field, after)) {
    lines.push('⚠️ This makes no difference right now: a stage or a kind of match has a value of its own, which wins.');
  }
  if (!state.layout) {
    const count = Math.floor(activeEnrolments(meta).length / Math.max(1, resolved({}).teamSize));
    const teams = Math.max(count, resolved({}).minTeams);
    const [was, is] = [levels, after].map((from) => formatLayoutPreview(planLayout(teams, from), teams));
    lines.push(was === is ? `Schedule stays: ${is}` : `Schedule: ${was}\n→ ${is}`);
  } else {
    const end = getSchedule(state, ctx.now)?.estimatedEnd;
    if (end !== undefined) lines.push(`Expected end now: about ${discordTime(end, 't')}.`);
    if (key === 'bestOf') lines.push('Encounters that are paired already keep their number of games.');
  }
  return logProposal(ctx, {
    title: `Change settings (${targetName(target)})`,
    lines,
    undo: 'Undo restores the old value for games that start after it. Games played in between keep what they ran with.',
    fingerprint: `settings:${JSON.stringify(state.settings)}`,
    lead: ['settingsChanged'],
    run: run((batch, as, reason) => batch.run((s) => changeSettings(s, { target, patch, reason }, as))),
  });
}

// --- the course of the tournament --------------------------------------------------------------------------------

const started = (ctx: FlowContext): boolean => ctx.meta.phase === 'running';

function pauseScreen(ctx: FlowContext, on: boolean): Screen {
  const { state } = ctx;
  if (!started(ctx)) return text('The tournament is not being played.');
  if (on === (state.paused !== null)) return text(`The tournament is ${on ? 'paused' : 'not paused'} already.`);
  return logProposal(ctx, {
    title: on ? 'Pause the tournament' : 'Resume the tournament',
    lines: [
      on
        ? 'No new match starts. Matches that are running go on, and nobody forfeits for not being ready.'
        : 'The matches that are due start at once.',
    ],
    undo: on ? 'Undo resumes it.' : 'Undo pauses it again; matches that started in between go on.',
    fingerprint: `paused:${state.paused !== null}`,
    lead: [on ? 'paused' : 'resumed'],
    run: run((batch, as, reason) => batch.run((s) => (on ? pause(s, { reason }, as) : resume(s, { reason }, as)))),
  });
}

/** The least time between a decision to start earlier and that start. */
const MIN_START_AHEAD_MS = MINUTE;

/** "+30" or "-30" (minutes from the start as it is) or a date and time in the time zone of the tournament. */
export function parsePostponement(meta: ServiceMeta, raw: string, now: number): { at: number } | { error: string } {
  const typed = raw.trim();
  const minutes = /^([+-])?\s*(\d{1,5})$/.exec(typed);
  let at: number;
  if (minutes) at = meta.startAt + (minutes[1] === '-' ? -1 : 1) * Number(minutes[2]) * MINUTE;
  else {
    const parsed = parseLocalDateTime(typed, meta.timezone);
    if (!parsed.ok) return { error: parsed.error };
    at = parsed.at;
  }
  if (at === meta.startAt) return { error: `that is the start as it is, ${discordTime(meta.startAt)}` };
  if (at - now < MIN_START_AHEAD_MS) return { error: 'the new start has to be at least a minute from now' };
  if (at - now > MAX_START_AHEAD_MS) return { error: 'that is more than a year away' };
  return { at };
}

function postponeScreen(ctx: FlowContext, path: readonly string[]): Screen {
  const { meta, now } = ctx;
  if (!beforeStart(meta, now)) return text('The start cannot be moved any more.');
  if (path[0] === undefined) {
    return {
      kind: 'input',
      text: `The tournament starts ${discordTimeWithRelative(meta.startAt)}. When should it start instead?`,
      label: `+/-minutes, or ${START_FORMAT}`,
      button: 'Enter the new start…',
      hint: `+30, -15, or a time in ${meta.timezone}`,
      max: 30,
    };
  }
  const parsed = parsePostponement(meta, path[0], now);
  if ('error' in parsed) return text(`That does not work: ${parsed.error}.`);
  const open = meta.phase === 'checkin';
  const after = timesFor(meta, parsed.at, now);
  const moved = moveStart(meta, after, now);
  const closes = open && moved.phase === 'registration';
  const out = activeEnrolments(meta).filter(({ checkedInAt }) => checkedInAt != null);
  const { mapVoting } = runSettingsOf(resolveSettings(settingsLevels(ctx.state)));
  return confirm({
    title: `Move the start to ${discordTimeWithRelative(after.startAt)}`,
    lines: [
      `It was ${discordTime(meta.startAt)}.`,
      closes
        ? `**Check-in closes now** and opens again ${discordTime(after.checkinOpensAt, 'f')}: everybody has to check in then.`
        : open
          ? 'Check-in stays open; who has checked in stays checked in.'
          : after.checkinOpensAt <= now
            ? 'Check-in opens at once.'
            : `Check-in opens ${discordTime(after.checkinOpensAt, 'f')}.`,
      ...(closes && out.length > 0
        ? [
            `Checked in now, and not any more then: ${out
              .slice(0, 20)
              .map(({ playerId }) => mention(playerId))
              .join(' ')}${out.length > 20 ? ` and ${out.length - 20} more` : ''}`,
          ]
        : []),
      ...(closes && mapVoting
        ? ['The vote on the maps closes with it: the votes are cleared, and maps can be proposed until check-in opens.']
        : []),
      ...(graceMinutesOf(meta) > 0
        ? [
            `${closes ? 'Check-in then' : 'Check-in'} closes ${discordTime(closesAt({ ...after, graceMinutes: meta.graceMinutes }), 't')}, ` +
              `${plural(graceMinutesOf(meta), 'minute')} after the start: then the first matches start.`,
          ]
        : []),
      'It is announced in the weekly channel, and everybody who signed up gets a DM.',
    ],
    undo:
      `Undo restores the old start${closes ? ', the check-ins and the votes' : ''}; if that has passed by then, it ` +
      `starts ${plural(MIN_NOTICE_MINUTES, 'minute')} later.`,
    danger: closes && out.length > 0,
    fingerprint: `start:${meta.startAt}:${open}:${closes}`,
    execute: {
      kind: 'meta',
      action: { type: 'startMoved', before: startTimesOf(meta), after, ...closedBy(meta, moved) },
      change: (current, at) => (beforeStart(current, at) ? moveStart(current, after, at) : null),
    },
  });
}

/** Teams of another size, or a size that follows the number of players. */
function sizeScreen(ctx: FlowContext, [picked]: readonly string[]): Screen {
  const { meta, rules, sizes, now } = ctx;
  if (!beforeStart(meta, now)) return text('The teams are drawn: their size stays as it is.');
  const mode = modeOf(meta);
  const players = activeEnrolments(meta).length;
  const current = `${teamsOfSize(rules.teamSize)}, ${mode === 'auto' ? 'automatic' : 'fixed'}`;
  const teamsAt = (teamSize: number): number =>
    viewRoster(meta, { ...rules, teamSize, premadeTeams: false }).capacity.teamCount;
  const options = [
    ...sizes
      .filter(({ teamSize }) => teamSize !== rules.teamSize || mode === 'auto')
      .map(({ teamSize }) => ({
        value: String(teamSize),
        label:
          teamSize === rules.teamSize ? `Stay with ${teamsOfSize(teamSize)}` : `Convert to ${teamsOfSize(teamSize)}`,
        description:
          `${plural(players, 'player')} signed up: ${plural(teamsAt(teamSize), 'team')}` +
          `${teamsAt(teamSize) < rules.minTeams ? ` (at least ${rules.minTeams} needed)` : ''}`,
      })),
    ...(canBeAuto(sizes) && mode !== 'auto'
      ? [
          {
            value: 'auto',
            label: 'Automatic',
            description: `Teams of ${AUTO_LARGE} with ${rules.minTeams * AUTO_LARGE} or more players, else of ${AUTO_SMALL}`,
          },
        ]
      : []),
  ];
  if (picked === undefined) {
    if (options.length === 0) return text(`**Team size**: ${current}. This gamemode has no queue for another size.`);
    return menu(`**Team size**, now: ${current}. Which one instead?`, options, 'Pick a team size');
  }
  if (!options.some(({ value }) => value === picked)) return text(STALE);
  const wanted = picked === 'auto' ? 'auto' : Number(picked);
  const converted = convertByHand(meta, wanted, sizes, rules, now);
  if (!converted) return text(STALE);
  const { effect } = converted;
  const { teamSize = rules.teamSize } = effect.to;
  const [was, is] = [viewRoster(meta, rules), viewRoster(converted.meta, { ...rules, teamSize })];
  const { teamCount, canStart } = is.capacity;
  const changes = teamSize !== rules.teamSize;
  const names = (teams: ReadonlyArray<{ name: string }>): string =>
    teams
      .slice(0, 12)
      .map((team) => `**${inlineName(team.name, 40)}**`)
      .join(', ') + (teams.length > 12 ? ` and ${teams.length - 12} more` : '');
  const list = (from: readonly Enrolment[], to: readonly Enrolment[]): string => {
    const there = new Set(from.map(({ playerId }) => playerId));
    const moved = to.filter(({ playerId }) => !there.has(playerId)).map(({ playerId }) => mention(playerId));
    return moved.slice(0, 15).join(' ') + (moved.length > 15 ? ` and ${moved.length - 15} more` : '');
  };
  const [out, up] = [list(was.waitlist, is.waitlist), list(was.enrolled, is.enrolled)];
  const levels = {
    ...settingsLevels(ctx.state),
    tournament: withSize(ctx.state.settings, ctx.record, converted.meta),
  };
  const { chosen } = planLayout(teamCount, levels);
  const [dissolved, opened] = [dissolvedBy(converted.meta, effect), openedBy(converted.meta, effect)];
  const compared = [...new Set([rules.teamSize, teamSize])]
    .map((size) => `${plural(teamsAt(size), 'team')} of ${size}`)
    .join(', ');
  const places = rules.maxTeams === undefined ? '' : ` There are ${rules.maxTeams * teamSize} places.`;
  return confirm({
    title:
      wanted === 'auto'
        ? `Make the team size **automatic**${changes ? ` (${teamsOfSize(teamSize)} for now)` : ''}`
        : changes
          ? `Convert the tournament to **${teamsOfSize(teamSize)}**`
          : `Stay with **${teamsOfSize(teamSize)}**, whatever the number of players`,
    lines: [
      ...(wanted === 'auto'
        ? [
            meta.phase === 'registration'
              ? `When check-in opens, the bot converts to teams of ${AUTO_LARGE} if at least ` +
                `${rules.minTeams * AUTO_LARGE} players are signed up. If too few of them check in, it goes back to ` +
                `teams of ${AUTO_SMALL} when check-in closes.`
              : `Check-in is open: the number of players (${players}) decides now. Teams of ${AUTO_LARGE} become teams ` +
                `of ${AUTO_SMALL} when check-in closes and too few are there.`,
          ]
        : mode === 'auto'
          ? ['The bot does not change the size by itself any more.']
          : []),
      `${plural(players, 'player')} signed up: ${compared}.${places}`,
      ...(wanted === AUTO_LARGE
        ? [
            `**If fewer than ${rules.minTeams * AUTO_LARGE} check in** (${rules.minTeams} teams of ${AUTO_LARGE}), the ` +
              'tournament is cancelled when check-in closes.' +
              (canBeAuto(sizes) ? ` Only **Automatic** goes back to teams of ${AUTO_SMALL} then.` : ''),
          ]
        : []),
      ...(!canStart
        ? [
            `⚠️ **Too few players for now**: at least ${plural(rules.minTeams, 'team')} are needed, or it is cancelled when check-in closes.`,
          ]
        : chosen
          ? [`Schedule: ${formatLayoutPreview(chosen, teamCount)}`]
          : []),
      ...(out ? [`Onto the waitlist: ${out}`] : []),
      ...(up ? [`Get a place: ${up}`] : []),
      ...(opened.length > 0 ? [`Premade teams that stay, with a free place: ${names(opened)}`] : []),
      ...(dissolved.length > 0
        ? [`**Premade teams that are dissolved** (more than ${plural(teamSize, 'player')}): ${names(dissolved)}`]
        : []),
      ...(changes
        ? [
            `The maps are those of the queue with ${teamsOfSize(teamSize)}, unless the players vote for others.`,
            'It is announced in the weekly channel; the players of these premade teams get a DM.',
          ]
        : []),
    ],
    undo:
      'Undo brings back the size and the premade teams as they were, without players who withdrew or joined another ' +
      'team since. Not after the teams are drawn.',
    danger: dissolved.length > 0,
    fingerprint: `size:${JSON.stringify([rules.teamSize, mode, effect.to, dissolved.map(({ id }) => id)])}`,
    execute: {
      kind: 'meta',
      action: { type: 'effect', effect },
      change: (current, at) =>
        beforeStart(current, at) ? (convertByHand(current, wanted, sizes, rules, at)?.meta ?? null) : null,
    },
  });
}

function cancelScreen(ctx: FlowContext): Screen {
  const { meta } = ctx;
  if (meta.phase === 'cancelled') return text('The tournament is cancelled already.');
  if (meta.phase === 'completed') return text('The tournament is over: it was played to the end.');
  return confirm({
    title: `Cancel **${inlineName(ctx.record.name, 100)}**`,
    lines: [
      '**Everybody can read the reason**: it is in the announcement and in the DM to the players.',
      ...(started(ctx) ? ['Matches that are running end without a result.'] : []),
    ],
    undo:
      'Undo makes the tournament go on where it was, as long as no other tournament of this gamemode was created. It ' +
      'cannot restore the games that were running (they start again), the match channels, or DMs and announcements that ' +
      'were sent.',
    fingerprint: 'cancel',
    danger: true,
    needsReason: 'Why? Everybody can read this',
    execute: { kind: 'cancel' },
  });
}

function warningsScreen(ctx: FlowContext): Screen {
  const open = getWarnings(ctx.state).filter((warning) => !warning.acknowledged);
  if (open.length === 0) return text('There are no warnings.');
  return logProposal(ctx, {
    title: 'Acknowledge the warning and let the final stand',
    lines: warningLines(ctx.state),
    undo: 'Undo brings the warning back.',
    fingerprint: `warnings:${JSON.stringify(open)}`,
    lead: ['warningAcknowledged'],
    run: run((batch, as, reason) => batch.run((s) => acknowledgeWarning(s, { kind: open[0].kind, reason }, as))),
  });
}

// --- undo --------------------------------------------------------------------------------------------------------

const alreadyUndone = (decision: Decision): string =>
  `\`${decision.id}\` was undone already by <@${decision.undone?.by}> (\`${decision.undone?.id}\`). To bring it back, undo ` +
  `\`${decision.undone?.id}\`.`;

/** What the undo of a decision about a candidate does to the seats, once the votes are counted. */
function seatLines(ctx: FlowContext, after: ServiceMeta, effect: CouncilEffect | undefined): string[] {
  if (effect?.kind !== 'candidateOut' && effect?.kind !== 'candidateBack') return [];
  const view = electionViewOf(ctx.record.id, after, ctx.state);
  if (!view) return [];
  return changeLines(ctx.cycle, withElection(ctx.cycle, view, '', () => false) ?? ctx.cycle, effect.playerId);
}

function undoScreen(ctx: FlowContext, id: string): Screen {
  const { state, meta, rules, now } = ctx;
  const decision = findDecision(allDecisionsOf(ctx), id);
  if (!decision) return text(`There is no decision \`${inlineName(id, 20)}\` in this tournament that could be undone.`);
  if (decision.undone) return text(alreadyUndone(decision).replace('<@system>', 'the bot'));
  if (/^p\d/.test(decision.id))
    return text('This is undone (or done again) with the button on the message of the poll.');
  if (!decision.undoable) return text(`\`${decision.id}\` cannot be undone: the match it ended is gone.`);
  const who =
    decision.actor === 'system'
      ? 'the bot'
      : /^\d+$/.test(decision.actor)
        ? mention(decision.actor)
        : (testPlayerName(decision.actor) ?? 'somebody');
  const title = `Undo \`${decision.id}\`: ${who} ${decision.text}`;
  const fingerprint = `undo:${decision.id}`;

  if (decision.events.length > 0) {
    const cancellation = decision.events.some((event) => event.type === 'tournamentCancelled');
    return logProposal(ctx, {
      title,
      lines: [
        cancellation
          ? 'The tournament goes on where it was. Games that were running are played again from the start.'
          : 'Games that were played stay played; the standings and the pairings that are still to come follow.',
        ...(decision.events.some((event) => event.type === 'gameReported')
          ? ['The game is open again and gets a new match.']
          : []),
      ],
      undo: 'This undo can be undone itself, which brings the decision back.',
      fingerprint,
      danger: true,
      printEffects: true,
      lead: ['eventReverted'],
      run: (batch, as, reason) => {
        for (const event of [...decision.events].reverse()) {
          if (batch.state.reverted.includes(event.id)) continue;
          const result = batch.run((s) => revertEvent(s, { eventId: event.id, reason }, as));
          if (!result.ok) return result.error;
        }
        return null;
      },
    });
  }

  if (/^s\d/.test(decision.id)) {
    const back = takeSeatBack(ctx.cycle, decision.id);
    if ('refusal' in back) return text(back.refusal);
    return confirm({
      title,
      lines: back.lines,
      undo: 'This undo can be undone itself.',
      fingerprint,
      execute: { kind: 'seat', action: back.action },
    });
  }

  const inForce = currentElection(ctx);
  const taken = takeBack(meta, decision.id, rules, now, inForce, standbyInUse(state));
  if ('refusal' in taken) return text(taken.refusal);
  return confirm({
    title,
    lines: [...taken.lines, ...seatLines(ctx, taken.meta, taken.action.effect)],
    undo: 'This undo can be undone itself.',
    // What it does has to be what was shown; the minutes until the start are not.
    fingerprint: `${fingerprint}:${JSON.stringify([taken.print ?? [taken.lines.length, taken.action.effect], meta.startAt, taken.action.enrolment?.status])}`,
    execute: {
      kind: 'meta',
      action: { type: 'undo', target: decision.id, ...taken.action },
      change: (current, at) => {
        const fresh = takeBack(current, decision.id, rules, at, inForce, standbyInUse(state));
        return 'refusal' in fresh ? null : fresh.meta;
      },
      ...(inForce ? { whenOver: true } : {}),
    },
  });
}

/** What is shown for what was picked so far. */
export function screenOf(ctx: FlowContext, path: readonly string[]): Screen {
  const [root, ...rest] = path;
  switch (root) {
    case 'games':
      return gamesScreen(ctx, rest);
    case 'people':
      return peopleScreen(ctx, rest);
    case 'settings':
      return settingsScreen(ctx, rest);
    case 'pause':
      return pauseScreen(ctx, true);
    case 'resume':
      return pauseScreen(ctx, false);
    case 'postpone':
      return postponeScreen(ctx, rest);
    case 'size':
      return sizeScreen(ctx, rest);
    case 'cancel':
      return cancelScreen(ctx);
    case 'warnings':
      return warningsScreen(ctx);
    case 'votes':
      return votesScreen(ctx, rest);
    case 'undo':
      return undoScreen(ctx, rest[0] ?? '');
    default:
      return text(STALE);
  }
}
