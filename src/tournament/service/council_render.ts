/**
 * The council's decisions in words. Pure: what a tournament's log (and the few decisions kept in its meta, see
 * CouncilAction) says about who decided what, whether it was taken back, and what a decision changes. The posts in the
 * council channel, /tournament_log and the public lines of the status message are all made from this.
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import { encounterOutcome } from '../encounter';
import { formatDuration, inlineName } from '../format';
import { getFinalRanking, getPhase, getStandings, getWarnings, isShort, totalRounds } from '../queries';
import { isRevertible } from '../reducer';
import { getSchedule } from '../schedule';
import type { TournamentRecord } from '../storage/types';
import type { GameWinner, SettingsPatch, SettingsTarget, TournamentEvent, TournamentState } from '../types';
import { describeEffect } from './effects';
import type { CouncilAction, ServiceMeta } from './meta';
import { buttonId } from './ids';
import { placeOf } from './running';
import { discordTime, discordTimeWithRelative } from './time';
import { settingsOf } from './render';
import { runSettingsOf } from './running';
import { testPlayerName } from '../../utils/test_players';
import { safeCut, titleName } from '../../utils/text';

const mention = (id: string): string =>
  /^\d+$/.test(id) ? `<@${id}>` : id === 'system' ? 'the bot' : (testPlayerName(id) ?? inlineName(id, 40));

export const teamLabel = (state: TournamentState, teamId: string | null, max = 60): string =>
  inlineName(state.teams.find((team) => team.id === teamId)?.name ?? '?', max);

/** "R2 M1", "the final". */
export function placeLabel(state: TournamentState, encounterId: string): string {
  const encounter = state.encounters[encounterId];
  if (!encounter) return 'a match';
  const place = placeOf(state, encounter);
  return place.round === null ? 'the final' : `R${place.round} M${place.match}`;
}

/** "R2 M1", with the game when the encounter has several: "game 2 of the final". */
export function gameLabel(state: TournamentState, encounterId: string, gameNumber: number): string {
  const place = placeLabel(state, encounterId);
  return (state.encounters[encounterId]?.settings.bestOf ?? 1) > 1 ? `game ${gameNumber} of ${place}` : place;
}

const versus = (state: TournamentState, encounterId: string): string => {
  const encounter = state.encounters[encounterId];
  return encounter ? `**${teamLabel(state, encounter.teamA)}** vs **${teamLabel(state, encounter.teamB)}**` : '?';
};

const SETTING_NAMES: Record<string, string> = {
  mapTimeLimitMinutes: 'map time limit',
  breakMinutes: 'break between rounds',
  bestOf: 'best of',
  readyTimeoutSeconds: 'time to ready up',
  mapSelection: 'map selection',
  onReadyTimeout: 'when a team is not ready',
  shortTeamWaitMinutes: 'wait for a team that is short of a player',
  maxMissedReadyUps: 'missed ready-ups until a team is out',
  scoreEntryMinutes: 'time to enter a score after a game',
  maxGameScore: 'highest score a game can have',
  voteGraceMinutes: 'grace after the time limit',
  maxParallelEncounters: 'matches at the same time',
  maxDurationMinutes: 'time cap',
  autoMoveVoice: 'move players in voice',
  premadeTeams: 'premade teams',
  mapVoting: 'maps chosen by the players',
  mapPoolSize: 'maps in the chosen pool',
  minVotedMaps: 'maps with votes needed for a chosen pool',
  councilElection: 'council election',
  councilSeats: 'seats in the election',
  councilMinVotes: 'votes needed for a seat',
};
export const settingName = (key: string): string => SETTING_NAMES[key] ?? key;

const TARGET_NAMES: Record<string, string> = {
  base: 'whole tournament',
  main: 'main stage',
  final: 'final stage',
  'kind:regular': 'regular matches',
  'kind:final': 'the final match',
};
export const targetName = (target: SettingsTarget): string =>
  TARGET_NAMES[target.level === 'base' ? 'base' : target.level === 'stage' ? target.stage : `kind:${target.kind}`];

export function settingValueText(key: string, value: unknown): string {
  if (value === undefined || value === null) return 'no limit';
  // In the config it is a mode or a whole configuration with one.
  if (key === 'mapSelection')
    return String((typeof value === 'object' ? (value as { mode?: unknown }).mode : value) ?? '?');
  if (key === 'readyTimeoutSeconds') return `${value} s`;
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (key === 'onReadyTimeout') return value === 'council' ? 'the council decides' : 'the team forfeits';
  if (key.endsWith('Minutes')) return `${value} min`;
  return String(value).slice(0, 60);
}

/** "map time limit: 15 min". */
export function patchText(patch: SettingsPatch): string {
  return Object.entries(patch)
    .flatMap(([key, value]) =>
      key === 'extra' && value ? Object.entries(value as Record<string, unknown>) : [[key, value] as [string, unknown]],
    )
    .map(([key, value]) => `${settingName(key)}: ${settingValueText(key, value)}`)
    .join(', ');
}

/** Who had won a game right before the council changed it, by what still stands. */
function winnerBefore(
  state: TournamentState,
  { id, encounterId, gameNumber }: Extract<TournamentEvent, { type: 'gameOverridden' }>,
): GameWinner | undefined {
  let winner: GameWinner | undefined;
  for (const event of state.events) {
    if (event.id === id) break;
    if (event.type !== 'gameReported' && event.type !== 'gameOverridden') continue;
    if (event.encounterId !== encounterId || event.gameNumber !== gameNumber) continue;
    if (!state.reverted.includes(event.id)) winner = event.winner;
  }
  return winner;
}

/** One event as something that somebody did ("withdrew team X"). */
export function describeEvent(state: TournamentState, event: TournamentEvent): string {
  switch (event.type) {
    case 'gameStarted':
    case 'gameReported':
    case 'gameOverridden': {
      const encounter = state.encounters[event.encounterId];
      const label = gameLabel(state, event.encounterId, event.gameNumber);
      if (event.type === 'gameStarted' || !encounter) return `started ${label}`;
      const score = event.score ? ` ${event.score.a}:${event.score.b}` : '';
      if (event.type === 'gameOverridden' && winnerBefore(state, event) === event.winner) {
        const what = score ? `set the score of ${label} to **${score.trim()}**` : `removed the score of ${label}`;
        return `${what} (${versus(state, encounter.id)})`;
      }
      const verb = event.type === 'gameOverridden' ? 'changed the result' : 'set the result';
      if (event.winner === 'draw') return `${verb} of ${label} to a draw${score} (${versus(state, encounter.id)})`;
      const [won, lost] =
        event.winner === 'A' ? [encounter.teamA, encounter.teamB] : [encounter.teamB, encounter.teamA];
      return `${verb} of ${label}: **${teamLabel(state, won)}** wins against **${teamLabel(state, lost)}**${score ? ` (Red:Blue${score})` : ''}`;
    }
    case 'scoreSet': {
      const label = gameLabel(state, event.encounterId, event.gameNumber);
      const what = event.score
        ? `set the score of ${label} to **${event.score.a}:${event.score.b}**`
        : `removed the score of ${label}`;
      return `${what} (${versus(state, event.encounterId)})`;
    }
    case 'encounterForfeited': {
      const encounter = state.encounters[event.encounterId];
      const who =
        event.by === 'both'
          ? 'both teams forfeit'
          : `**${teamLabel(state, event.by === 'A' ? encounter?.teamA : (encounter?.teamB ?? null))}** forfeits`;
      return `decided ${placeLabel(state, event.encounterId)} by forfeit: ${who} (${versus(state, event.encounterId)})`;
    }
    case 'teamWithdrawn':
      return `withdrew team **${teamLabel(state, event.teamId)}** from the tournament`;
    case 'teamReinstated':
      return `brought team **${teamLabel(state, event.teamId)}** back`;
    case 'playerWithdrawn':
      return event.actor === event.playerId
        ? 'left the tournament'
        : `removed ${mention(event.playerId)} from the tournament`;
    case 'playerSubstituted':
      return `replaced ${mention(event.out)} by ${mention(event.in)} in **${teamLabel(state, event.teamId)}**`;
    case 'playerReinstated':
      return `brought ${mention(event.playerId)} back into **${teamLabel(state, event.teamId)}**`;
    case 'placeFilled':
      return `gave ${mention(event.playerId)} the open place in **${teamLabel(state, event.teamId)}**`;
    case 'standbyAdded':
      return `brought ${mention(event.playerId)} in as a standby player`;
    case 'settingsChanged':
      return `changed settings (${targetName(event.target)}): ${patchText(event.patch)}`;
    case 'swissRoundAdded':
      return 'added a round';
    case 'swissRoundDropped':
      return 'dropped a round';
    case 'paused':
      return 'paused the tournament';
    case 'resumed':
      return 'resumed the tournament';
    case 'tournamentCancelled':
      return 'cancelled the tournament';
    case 'noShowRecorded':
      return `recorded a no-show of ${event.playerId ? mention(event.playerId) : `**${teamLabel(state, event.teamId ?? null)}**`}`;
    case 'warningAcknowledged':
      return 'acknowledged the warning about the final';
    case 'eventReverted': {
      const target = state.events.find((candidate) => candidate.id === event.targetId);
      // An undo of an undo of an undo: the ids are in the log, one step of the story is enough.
      if (target?.type === 'eventReverted') return `undid \`${target.id}\` (the undo of \`${target.targetId}\`)`;
      return target
        ? `undid \`${target.id}\` (${mention(target.actor)} ${describeEvent(state, target)})`
        : `undid \`${event.targetId}\``;
    }
    default:
      return event.type;
  }
}

/** One decision of the council, of a player (leaving) or of the bot on the council's behalf. */
export interface Decision {
  /** Id of its leading event (`e12`), or of the CouncilAction (`m3`). */
  id: string;
  at: number;
  actor: string;
  text: string;
  /** The whole text of its post, if that says more. */
  said?: string;
  reason?: string;
  publicNote?: string;
  undone: { id: string; by: string } | null;
  /** false: there is nothing that could take it back. */
  undoable: boolean;
  /** The events of the log it consists of; empty for a CouncilAction. */
  events: TournamentEvent[];
}

const reasonOf = (event: TournamentEvent): string | undefined =>
  'reason' in event && event.reason ? event.reason : 'note' in event && event.note ? event.note : undefined;

/** Every decision in the log that can be taken back (or was), oldest first. */
export function logDecisions(state: TournamentState): Decision[] {
  const groups = new Map<string, TournamentEvent[]>();
  for (const event of state.events) {
    if (!isRevertible(event)) continue;
    const id = event.group ?? event.id;
    groups.set(id, [...(groups.get(id) ?? []), event]);
  }
  const off = new Set(state.reverted);
  const decisions: Decision[] = [];
  for (const [id, events] of groups) {
    const lead = events.find((event) => event.id === id) ?? events[0];
    const undo = off.has(lead.id)
      ? state.events.find((event) => event.type === 'eventReverted' && event.targetId === lead.id && !off.has(event.id))
      : undefined;
    const reason = reasonOf(lead);
    decisions.push({
      id: lead.id,
      at: lead.at,
      actor: lead.actor,
      text: describeEvent(state, lead),
      ...(reason ? { reason } : {}),
      ...(lead.publicNote ? { publicNote: lead.publicNote } : {}),
      undone: undo ? { id: undo.group ?? undo.id, by: undo.actor } : null,
      undoable: true,
      events,
    });
  }
  return decisions;
}

function describeAction(action: CouncilAction, actions: readonly CouncilAction[]): string {
  switch (action.type) {
    case 'removed':
      return `removed ${mention(action.playerId ?? '')} from the sign-up list`;
    case 'readmitted':
      return `allowed ${mention(action.playerId ?? '')} to sign up again`;
    case 'startMoved':
      return (
        `moved the start to ${action.after ? discordTimeWithRelative(action.after.startAt) : '?'}` +
        (action.before ? ` (it was ${discordTime(action.before.startAt, 'f')})` : '')
      );
    case 'effect':
      return action.effect ? describeEffect(action.effect) : 'changed something';
    case 'restarted':
      return `started ${inlineName(action.title ?? 'a game', 100)} again with a new match`;
    case 'undo': {
      const target = actions.find((candidate) => candidate.id === action.target);
      if (target?.type === 'undo') return `undid \`${target.id}\` (the undo of \`${target.target}\`)`;
      return `undid \`${action.target}\`${target ? ` (${mention(target.by)} ${describeAction(target, actions)})` : ''}`;
    }
  }
}

export function metaDecisions(meta: ServiceMeta): Decision[] {
  const actions = meta.council?.actions ?? [];
  return actions.map((action) => ({
    id: action.id,
    at: action.at,
    actor: action.by,
    text: describeAction(action, actions),
    ...(action.reason ? { reason: action.reason } : {}),
    ...(action.publicNote ? { publicNote: action.publicNote } : {}),
    undone: action.undoneBy
      ? { id: action.undoneBy, by: actions.find((candidate) => candidate.id === action.undoneBy)?.by ?? 'system' }
      : null,
    undoable: action.type !== 'restarted',
    events: [],
  }));
}

export const decisionsOf = (state: TournamentState, meta: ServiceMeta): Decision[] =>
  [...logDecisions(state), ...metaDecisions(meta)].sort((a, b) => a.at - b.at);

/** The decision an id belongs to: its own, or that of the event with this id. */
export const findDecision = (decisions: readonly Decision[], id: string): Decision | undefined =>
  decisions.find((decision) => decision.id === id || decision.events.some((event) => event.id === id));

// --- the posts in the council channel ----------------------------------------------------------------------------

export const UNDONE_MARK = '\n↩️ **Undone** by ';

/** The post about a decision that nobody has posted yet. */
export function auditText(decision: Decision): string {
  if (decision.said) return safeCut(decision.said, 1800);
  const lines = [`🛠️ ${mention(decision.actor)} ${decision.text}. \`${decision.id}\``];
  if (decision.reason) lines.push(`**Reason:** ${inlineName(decision.reason, 300)}`);
  if (decision.publicNote) lines.push(`**Public note:** ${inlineName(decision.publicNote, 200)}`);
  if (!decision.undoable) lines.push('This cannot be undone.');
  return safeCut(lines.join('\n'), 1800);
}

/** The text of a post (whoever wrote it) with what became of the decision. */
export function markedText(content: string, undone: Decision['undone']): string {
  const at = content.indexOf(UNDONE_MARK);
  const plain = at < 0 ? content : content.slice(0, at);
  return undone ? `${safeCut(plain, 1900)}${UNDONE_MARK}${mention(undone.by)} (\`${undone.id}\`).` : plain;
}

export function undoRow(tournamentId: string, decisionId: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(buttonId(tournamentId, 'undo', decisionId))
      .setLabel('Undo')
      .setEmoji('↩️')
      .setStyle(ButtonStyle.Secondary),
  );
}

/** Decisions on one page of the log at most; with long names and reasons fewer. */
export const LOG_PAGE_SIZE = 10;
/** The entries of a page together; heading and hint come on top. */
const LOG_PAGE_LENGTH = 1700;

/** One entry of the log. Only the text in the middle is ever cut: its id is what an undo needs. */
function logEntry(decision: Decision): string {
  const status = decision.undone ? ` — ↩️ undone by ${mention(decision.undone.by)} (\`${decision.undone.id}\`)` : '';
  const reason = decision.reason ? ` · ${inlineName(decision.reason, 50)}` : '';
  const line = `\`${decision.id}\` ${discordTime(decision.at, 'f')} ${mention(decision.actor)} ${decision.text}`;
  return `${safeCut(line, 300)}${reason}${status}`;
}

/**
 * /tournament_log: the decisions, newest first. A page holds as many entries as fit, so every decision is on one, and
 * none is cut in two.
 */
export function logPage(decisions: readonly Decision[], page: number): { text: string; page: number; pages: number } {
  const pages: string[][] = [[]];
  let used = 0;
  for (const entry of [...decisions].reverse().map(logEntry)) {
    const current = pages[pages.length - 1];
    if (current.length > 0 && (current.length >= LOG_PAGE_SIZE || used + entry.length + 1 > LOG_PAGE_LENGTH)) {
      pages.push([entry]);
      used = entry.length;
    } else {
      current.push(entry);
      used += entry.length + 1;
    }
  }
  const shown = Math.min(Math.max(0, page), pages.length - 1);
  return { text: pages[shown].join('\n') || 'Nothing has been decided yet.', page: shown, pages: pages.length };
}

// --- what a decision changes -------------------------------------------------------------------------------------

/** What is different after a decision, in lines for the confirm step. */
export function effectLines(before: TournamentState, after: TournamentState, now: number): string[] {
  const lines: string[] = [];
  for (const encounter of Object.values(after.encounters)) {
    const old = before.encounters[encounter.id];
    if (!old) continue;
    const [was, is] = [encounterOutcome(old), encounterOutcome(encounter)];
    if (was.decided && !is.decided)
      lines.push(`${placeLabel(after, encounter.id)} is open again and has to be played.`);
    else if (!was.decided && is.decided) lines.push(`${placeLabel(after, encounter.id)} is decided.`);
  }
  const phases = [getPhase(before), getPhase(after)];
  if (phases[0] === 'completed' && phases[1] !== 'completed' && phases[1] !== 'cancelled') {
    lines.push('The tournament is not over any more: it goes on.');
  }
  if (phases[0] !== 'completed' && phases[1] === 'completed') lines.push('**The tournament is over with this.**');
  const top = (state: TournamentState): string =>
    getStandings(state)
      .slice(0, 4)
      .map((row, index) => `${index + 1}. ${teamLabel(state, row.teamId, 30)}`)
      .join(' · ');
  if (before.rounds.length > 0 && top(before) !== top(after)) lines.push(`Standings then: ${top(after)}`);
  const winner = (state: TournamentState): string | undefined => getFinalRanking(state)?.[0]?.teamId;
  const winners = [winner(before), winner(after)];
  if (winners[0] && winners[1] && winners[0] !== winners[1]) {
    lines.push(`The winner of the tournament is then **${teamLabel(after, winners[1])}**.`);
  }
  if (before.layout && totalRounds(before) !== totalRounds(after)) {
    lines.push(`Rounds: ${totalRounds(before)} → ${totalRounds(after)} (and the final).`);
  }
  const [endBefore, endAfter] = [before, after].map((state) =>
    state.cancelled ? undefined : getSchedule(state, now)?.estimatedEnd,
  );
  if (endBefore !== undefined && endAfter !== undefined && Math.abs(endAfter - endBefore) >= 60_000) {
    const minutes = Math.round(Math.abs(endAfter - endBefore) / 60_000);
    lines.push(
      `Expected end: about ${discordTime(endAfter, 't')} (${formatDuration(minutes)} ${endAfter > endBefore ? 'later' : 'earlier'}).`,
    );
  }
  if (getWarnings(after).some((warning) => !warning.acknowledged) && getWarnings(before).length === 0) {
    lines.push('⚠️ The teams of the final are then not the top two any more. The final stands, with a warning.');
  }
  const skipped = after.skipped.length - before.skipped.length;
  if (skipped > 0) {
    lines.push(
      `⚠️ ${skipped} later ${skipped === 1 ? 'entry of the log does' : 'entries of the log do'} not apply any more.`,
    );
  }
  return lines;
}

/** Who gets into a team or leaves one by an undo, and which teams are out or back. For the confirm step. */
export function teamLines(before: TournamentState, after: TournamentState): string[] {
  const list = (playerIds: readonly string[]): string => playerIds.map(mention).join(', ');
  return after.teams.flatMap((team) => {
    const old = before.teams.find((candidate) => candidate.id === team.id);
    if (!old) return [];
    const name = `**${teamLabel(after, team.id)}**`;
    const comes = team.players.filter((playerId) => !old.players.includes(playerId));
    const goes = old.players.filter((playerId) => !team.players.includes(playerId));
    return [
      ...(goes.length > 0 ? [`${list(goes)} ${goes.length === 1 ? 'leaves' : 'leave'} ${name}.`] : []),
      ...(comes.length > 0 ? [`${list(comes)} ${comes.length === 1 ? 'plays' : 'play'} for ${name} then.`] : []),
      ...(isShort(after, team.id) && !isShort(before, team.id)
        ? [`${name} is short of a player then: you decide who gets the place.`]
        : []),
      ...(team.withdrawn && !old.withdrawn ? [`${name} is out then.`] : []),
      ...(!team.withdrawn && old.withdrawn ? [`${name} is back in the tournament.`] : []),
    ];
  });
}

/**
 * What a decision leads to beyond itself, for telling whether it still leads to what was shown. Without what changes by
 * itself while the tournament is played (the expected end, the standings).
 */
export function consequencePrint(before: TournamentState, after: TournamentState): string {
  const decided = (state: TournamentState): string[] =>
    Object.values(state.encounters)
      .filter((encounter) => encounterOutcome(encounter).decided)
      .map((encounter) => encounter.id);
  const [was, is] = [new Set(decided(before)), new Set(decided(after))];
  return JSON.stringify([
    [...was].filter((id) => !is.has(id)),
    [...is].filter((id) => !was.has(id)),
    getPhase(before),
    getPhase(after),
    getFinalRanking(after)?.[0]?.teamId,
    getWarnings(after).length > getWarnings(before).length,
    after.skipped.length - before.skipped.length,
    teamLines(before, after),
  ]);
}

/** What the console shows at the top: warnings that wait for the council. */
export function warningLines(state: TournamentState): string[] {
  return getWarnings(state)
    .filter((warning) => !warning.acknowledged)
    .map(
      (warning) =>
        `⚠️ The final ${state.encounters[state.final!.encounterId].games.length > 0 ? 'was played by' : 'is between'} ${warning.finalists.map((id) => `**${teamLabel(state, id)}**`).join(' and ')}, but the ` +
        `top two of the standings are now ${warning.topTwo.map((id) => `**${teamLabel(state, id)}**`).join(' and ')}. The final stands ` +
        'unless you change a result.',
    );
}

// --- the public line ----------------------------------------------------------------------------------------------

/** What everybody may read of an event: no reason, no name of a council member. null: not for the public. */
function publicText(state: TournamentState, event: TournamentEvent): string | null {
  switch (event.type) {
    case 'gameReported':
      return `Result of ${gameLabel(state, event.encounterId, event.gameNumber)} set by the council`;
    case 'gameOverridden': {
      const label = gameLabel(state, event.encounterId, event.gameNumber);
      if (winnerBefore(state, event) !== event.winner) return `Result of ${label} changed by the council`;
      const { score } = event;
      return score ? `Score of ${label}: ${score.a}:${score.b}` : `Score of ${label} removed by the council`;
    }
    case 'scoreSet': {
      const label = gameLabel(state, event.encounterId, event.gameNumber);
      const { score } = event;
      return score ? `Score of ${label}: ${score.a}:${score.b}` : `Score of ${label} removed by the council`;
    }
    case 'encounterForfeited':
      return `${placeLabel(state, event.encounterId)} decided by forfeit by the council`;
    case 'teamWithdrawn':
      return `Team **${teamLabel(state, event.teamId, 40)}** withdrawn by the council`;
    case 'teamReinstated':
      return `Team **${teamLabel(state, event.teamId, 40)}** is back`;
    case 'playerWithdrawn':
      return `${mention(event.playerId)} removed by the council`;
    case 'playerSubstituted':
      return `${mention(event.in)} plays for ${mention(event.out)} in **${teamLabel(state, event.teamId, 40)}**`;
    case 'playerReinstated':
      return `${mention(event.playerId)} is back in **${teamLabel(state, event.teamId, 40)}**`;
    case 'placeFilled':
      return `${mention(event.playerId)} plays for **${teamLabel(state, event.teamId, 40)}** now`;
    case 'standbyAdded':
      return `${mention(event.playerId)} is a standby player now`;
    case 'settingsChanged':
      return `Changed by the council (${targetName(event.target)}): ${patchText(event.patch)}`;
    case 'swissRoundAdded':
      return 'One more round';
    case 'swissRoundDropped':
      return 'One round less';
    default:
      return null;
  }
}

export const PUBLIC_LINES = 3;

/** The newest decisions of the council that stand and concern the players, for the status message. */
export function publicLines(state: TournamentState): string[] {
  const lines: string[] = [];
  for (const decision of logDecisions(state).reverse()) {
    const lead = decision.events.find((event) => event.id === decision.id);
    if (!lead || decision.undone || lead.role !== 'council' || lead.actor === 'system') continue;
    const text = publicText(state, lead);
    const note = decision.publicNote ? inlineName(decision.publicNote, 200) : null;
    if (text) lines.push(`• ${text}${note ? ` — ${note}` : ''}`);
    else if (note) lines.push(`• ${note}`);
    if (lines.length === PUBLIC_LINES) break;
  }
  return lines;
}

// --- the console --------------------------------------------------------------------------------------------------

/** The persistent message in the council channel. Its buttons open flows that only the one who pressed sees. */
export function renderConsole(
  record: TournamentRecord,
  meta: ServiceMeta,
  state: TournamentState | null,
  /** Whether somebody has a seat by an election: it lasts beyond its tournament. */
  hasSeats = false,
): { embeds: EmbedBuilder[]; components: ActionRowBuilder<ButtonBuilder>[] } {
  const over = meta.phase === 'completed' || meta.phase === 'cancelled';
  const paused = !over && state?.paused != null;
  const warnings = state ? warningLines(state) : [];
  const phase = {
    registration: 'Registration is open',
    checkin: 'Check-in is open',
    running: paused ? '⏸️ Paused' : 'Running',
    completed: 'Completed',
    cancelled: 'Cancelled',
  }[meta.phase];
  const started = meta.phase === 'running' || over;
  const embed = new EmbedBuilder()
    .setTitle(`🛠️ Council console: ${titleName(record.name)}`)
    .setDescription(
      [
        `**${phase}**${started ? '' : ` · start ${discordTimeWithRelative(meta.startAt)}`}`,
        ...warnings,
        over
          ? 'The tournament is over. Its decisions can still be undone.'
          : 'Only the council sees this. A button opens a menu just for you; nothing happens before you confirm. Every ' +
            'decision is posted here with an **Undo** button that any council member can use.',
      ].join('\n'),
    )
    .setColor(paused ? 0xf1c40f : over ? 0x95a5a6 : 0x9b59b6);
  const button = (action: string, label: string, style = ButtonStyle.Secondary): ButtonBuilder =>
    new ButtonBuilder().setCustomId(buttonId(record.id, action)).setLabel(label).setStyle(style);
  const row = (...buttons: ButtonBuilder[]): ActionRowBuilder<ButtonBuilder> =>
    new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons);
  const seats = hasSeats ? [button('c_votes', 'Council seats')] : [];
  const votes = runSettingsOf(settingsOf(record)).councilElection
    ? 'Maps & election'
    : started
      ? 'Council seats'
      : 'Maps';
  if (meta.phase === 'cancelled') return { embeds: [embed], components: [row(...seats, button('c_log', 'Log'))] };
  if (over) {
    return {
      embeds: [embed],
      components: [
        row(
          button('c_games', 'Matches & results'),
          ...(warnings.length > 0 ? [button('c_warnings', 'Warnings')] : []),
          ...seats,
          button('c_log', 'Log'),
        ),
      ],
    };
  }
  return {
    embeds: [embed],
    components: [
      row(
        ...(started ? [button('c_games', 'Matches & results', ButtonStyle.Primary)] : []),
        button('c_people', 'Players & teams', ButtonStyle.Primary),
        button('c_settings', 'Settings', ButtonStyle.Primary),
        ...(started ? [] : [button('c_size', 'Team size')]),
        ...(started && !hasSeats ? [] : [button('c_votes', votes)]),
      ),
      row(
        ...(started ? [paused ? button('c_resume', 'Resume', ButtonStyle.Success) : button('c_pause', 'Pause')] : []),
        ...(started ? [] : [button('c_postpone', 'Move the start'), button('qs', 'Who may vote')]),
        ...(warnings.length > 0 ? [button('c_warnings', 'Warnings')] : []),
        button('c_log', 'Log'),
        button('c_cancel', 'Cancel the tournament', ButtonStyle.Danger),
      ),
    ],
  };
}
