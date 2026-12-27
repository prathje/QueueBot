/**
 * Taking back the council's decisions that are not in the core's log (CouncilAction). Pure.
 *
 * The decisions can be undone in any order, and an undo is a decision like any other. So an undo does not simply put
 * back what its decision replaced (that may hold what another decision did): what applies follows from the decisions
 * that still stand after it, and what the players did themselves in the meantime stays.
 */
import {
  checkinState,
  countsNow,
  decidedState,
  setCheckin,
  settleCheckins,
  checkinEffect,
  withCheckinState,
} from './check_ins';
import { applyEffect, CouncilEffect, describeEffect, inverseOf, isBeforeStartOnly } from './effects';
import { electionOf } from './election';
import { activeEnrolments, applyEnrolment, CapacityRules, Enrolment, isActive, resettle } from './enrolment';
import { mapVoteOf } from './map_vote';
import { closesAt, CouncilAction, graceMinutesOf, ServiceMeta, StartTimes } from './meta';
import { holdOf } from './queue_hold';
import { beforeStart, checkinsOf, closedBy, graceFrom, moveStart, startTimesOf, withGrace } from './start_times';
import { modeOf, sizeTakenBack } from './team_size';
import {
  membersOf,
  PremadeTeam,
  refundTeam,
  restoreTeam,
  restoreWithTeam,
  teamById,
  teamOfPlayer,
  teamsOf,
} from './teams';
import { discordTimeWithRelative } from './time';
import { markUndone, undoneIn } from './undo_marks';
import { inlineName } from '../format';
import { mention } from '../../utils/test_players';
import { plural } from '../../utils/text';

const afterUndo = (actions: readonly CouncilAction[], undo: CouncilAction): CouncilAction[] =>
  markUndone(actions, undo, ({ id }) => id);

/** The meta with one more action in its record. */
export function withAction(meta: ServiceMeta, action: Omit<CouncilAction, 'id'>): ServiceMeta {
  const actions = meta.council?.actions ?? [];
  const added: CouncilAction = { id: `m${actions.length + 1}`, ...action };
  const marked = action.type === 'undo' ? afterUndo(actions, added) : actions;
  return { ...meta, council: { ...meta.council, actions: [...marked, added] } };
}

export type TakenBack =
  | {
      /** Without the record of the undo itself. */
      meta: ServiceMeta;
      /** What the record needs so that this undo can be undone. */
      action: Pick<
        CouncilAction,
        'playerId' | 'enrolment' | 'team' | 'before' | 'after' | 'effect' | 'checkins' | 'mapVotes' | 'joined'
      >;
      lines: string[];
      /** What it leads to, where `lines` and `action` do not tell: the confirm step is shown again when it changes. */
      print?: string;
    }
  /** Why not, and what to do instead. */
  | { refusal: string };

/** Why it is too late, and what the council can do instead: `running` while it is played. Without that there is no way. */
function tooLate(meta: ServiceMeta, running: string | null, otherwise = 'There is no other way either.'): TakenBack {
  if (meta.phase === 'cancelled' && !meta.run) {
    return {
      refusal:
        'The tournament is cancelled. While it is, this cannot be undone: undo the cancellation first (possible as ' +
        'long as no other tournament of this gamemode is active).',
    };
  }
  const over = meta.phase === 'completed' || meta.phase === 'cancelled';
  return {
    refusal:
      `The tournament ${over ? 'is over' : 'has started'}: this cannot be undone any more. ` +
      ((over ? null : running) ?? otherwise),
  };
}

/**
 * `inForce`: the votes for the council are counted, and the seats go by this election: who is in it still matters.
 * `canJoin`: standby players are still of use, so somebody can be brought in.
 */
export function takeBack(
  meta: ServiceMeta,
  id: string,
  rules: CapacityRules,
  now: number,
  inForce = false,
  canJoin = true,
): TakenBack {
  const actions = [...(meta.council?.actions ?? [])];
  const target = actions.find((action) => action.id === id);
  if (!target || target.undoneBy) return { refusal: 'There is nothing to undo here (any more).' };
  let root = target;
  while (root.type === 'undo') {
    const next = actions.find((action) => action.id === root.target);
    if (!next) {
      return { refusal: 'What this took back is not known any more. Decide what you want anew on the console.' };
    }
    root = next;
  }
  const after = afterUndo(actions, { id: 'next', at: now, by: '', type: 'undo', target: id });
  const about = root.effect?.kind;
  if (root.playerId !== undefined || about === 'teamDissolved' || about === 'sizeSet') {
    const taken = root.effect
      ? takeBackEffect(meta, root.effect, after, rules, now, inForce)
      : takeBackRemoval(meta, target, root, after, rules, now, canJoin);
    return 'refusal' in taken || !beforeStart(meta, now) ? taken : withRejoined(meta, taken, after, rules, now);
  }
  if (root.effect) return takeBackEffect(meta, root.effect, after, rules, now, inForce);
  if (root.before) return takeBackMove(meta, actions, after, now);
  return { refusal: 'This cannot be undone: the match it ended is gone.' };
}

const stillStands = (action: CouncilAction | undefined): string =>
  action
    ? `Nothing changes by this alone: \`${action.id}\` still stands.`
    : 'Nothing changes: it is like this already.';

// --- maps, teams, the election -----------------------------------------------------------------------------------

const keyOf = (effect: CouncilEffect): string => {
  switch (effect.kind) {
    case 'teamDissolved':
    case 'teamRestored':
      return `team:${effect.team.id}`;
    case 'mapRemoved':
    case 'mapRestored':
      return `map:${effect.map}`;
    case 'electionClosed':
    case 'electionReopened':
      return 'election';
    case 'candidateOut':
    case 'candidateBack':
      return `candidate:${effect.playerId}`;
    case 'queueLocked':
    case 'queueReleased':
      return `queue:${effect.playerId}`;
    case 'graceSet':
      return 'grace';
    case 'checkedIn':
    case 'checkedOut':
      return `checkin:${effect.playerId}`;
    case 'sizeSet':
      return 'size';
  }
};

/** Whether the tournament is as the decision wants it. */
function applies(meta: ServiceMeta, effect: CouncilEffect): boolean {
  switch (effect.kind) {
    case 'teamDissolved':
    case 'teamRestored':
      return teamById(meta, effect.team.id) === null;
    case 'mapRemoved':
    case 'mapRestored':
      return mapVoteOf(meta).proposals.some((proposal) => proposal.map === effect.map && proposal.removed === true);
    case 'electionClosed':
    case 'electionReopened':
      return electionOf(meta).closed === true;
    case 'candidateOut':
    case 'candidateBack':
      return electionOf(meta).barred?.includes(effect.playerId) === true;
    case 'queueLocked':
    case 'queueReleased':
      return holdOf(meta.council?.actions ?? [], effect.playerId) !== null;
    case 'graceSet':
      return graceMinutesOf(meta) === effect.to;
    case 'checkedIn':
    case 'checkedOut':
      return checkinState(meta.enrolments[effect.playerId]) === effect.now;
    case 'sizeSet':
      return meta.size?.teamSize === effect.to.teamSize;
  }
}

const BY_HAND = 'An administrator can give somebody access to this channel, which the bot leaves alone.';

/** An effect that is settled by now. */
function settled(meta: ServiceMeta, effect: CouncilEffect): TakenBack {
  switch (effect.kind) {
    case 'teamDissolved':
    case 'teamRestored':
      return tooLate(meta, 'The teams are made: change them with **Players & teams** on the console.');
    case 'mapRemoved':
    case 'mapRestored':
      return tooLate(meta, null, 'There is no other way either: the maps were fixed at the start.');
    case 'electionClosed':
    case 'electionReopened':
      return tooLate(meta, null, `The votes are counted. ${BY_HAND}`);
    case 'candidateOut':
    case 'candidateBack':
      return tooLate(
        meta,
        null,
        `${electionOf(meta).result ? 'Another election has replaced this one' : 'The votes were never counted'}, so it ` +
          `would change nothing about who has a seat. ${BY_HAND}`,
      );
    case 'queueLocked':
    case 'queueReleased':
      return tooLate(meta, null, 'It keeps nobody out of the queues any more.');
    case 'graceSet':
      return tooLate(meta, null, 'Check-in is closed.');
    case 'checkedIn':
    case 'checkedOut':
      return tooLate(
        meta,
        'Check-in is closed: who plays is changed with **Players & teams** → **Standby players** on the console.',
      );
    case 'sizeSet':
      return tooLate(meta, null, 'The teams are drawn: their size stays as it is.');
  }
}

function takeBackEffect(
  meta: ServiceMeta,
  decided: CouncilEffect,
  after: readonly CouncilAction[],
  rules: CapacityRules,
  now: number,
  inForce: boolean,
): TakenBack {
  const key = keyOf(decided);
  if (decided.kind === 'queueLocked' || decided.kind === 'queueReleased') return takeBackHold(meta, decided, after);
  const early = beforeStart(meta, now);
  if (!early && (isBeforeStartOnly(decided) || !(inForce || meta.phase === 'checkin'))) {
    return settled(meta, decided);
  }
  const standing = after.filter(
    (action) => action.type === 'effect' && !action.undoneBy && action.effect && keyOf(action.effect) === key,
  );
  if (decided.kind === 'graceSet') return takeBackGrace(meta, standing, after, now);
  if (decided.kind === 'sizeSet') return takeBackSize(meta, standing, after, rules, now);
  if (decided.kind === 'checkedIn' || decided.kind === 'checkedOut') {
    return takeBackCheckin(meta, decided.playerId, standing, after);
  }
  const wanted = standing.length > 0;
  if (applies(meta, decided) === wanted) {
    return { meta, action: {}, lines: [stillStands(standing[standing.length - 1])] };
  }
  let effect: CouncilEffect = wanted ? decided : inverseOf(decided, meta);
  if (decided.kind === 'teamDissolved') {
    const team = teamById(meta, decided.team.id);
    if (wanted && team) {
      const members = membersOf(meta, team.id).map((member) => member.playerId);
      effect = { kind: 'teamDissolved', team, members };
    } else {
      effect = teamToRestore(meta, decided, after);
    }
  }
  if (effect.kind === 'teamRestored') {
    const free = effect.members.filter((id) => isActive(meta.enrolments[id]) && !teamOfPlayer(meta, id));
    if (free.length > rules.teamSize) {
      return {
        meta,
        action: {},
        lines: [
          `Nothing changes for now: the team has ${plural(free.length, 'player')}, and a team has ${rules.teamSize} ` +
            'now. It comes back when the conversion to this size is undone.',
        ],
        print: 'too big',
      };
    }
  }
  const applied = applyEffect(effect, meta, rules, now);
  const changed =
    applied && effect.kind === 'teamRestored' ? withFirstCaptain(applied, effect.team.id, after) : applied;
  if (!changed && effect.kind === 'teamRestored') {
    // Its players are off the list by other decisions: each comes back into the team when theirs is undone.
    const { members } = effect;
    const away = after.filter(
      ({ type, playerId, undoneBy }) => type === 'removed' && !undoneBy && members.includes(playerId as string),
    );
    if (away.length > 0) {
      const ids = away.map((action) => `\`${action.id}\``).join(', ');
      return {
        meta,
        action: {},
        lines: [`None of its players is signed up: they come back into it when ${ids} is undone.`],
      };
    }
  }
  if (!changed) {
    return {
      refusal:
        decided.kind === 'teamDissolved'
          ? 'None of its players is free: they are in other teams by now, or not signed up any more. When they are ' +
            'free this can be undone; they can also make the team again themselves.'
          : 'That is not possible (any more): the tournament has changed.',
    };
  }
  return { meta: changed, action: { effect }, lines: [`With this the council ${describeEffect(effect)}.`] };
}

/** The grace of the last decision about it that stands, else the one the tournament had before the first. */
function takeBackGrace(
  meta: ServiceMeta,
  standing: readonly CouncilAction[],
  after: readonly CouncilAction[],
  now: number,
): TakenBack {
  const graceIn = (action: CouncilAction | undefined) => (action?.effect?.kind === 'graceSet' ? action.effect : null);
  const last = standing[standing.length - 1];
  const wanted = graceIn(last)?.to ?? graceIn(after.find((action) => graceIn(action)))?.from ?? graceMinutesOf(meta);
  const from = graceMinutesOf(meta);
  const to = graceFrom(meta, wanted, now);
  if (to === from) return { meta, action: {}, lines: [stillStands(last)] };
  const next = withGrace(meta, to, now);
  return {
    meta: next,
    action: { effect: { kind: 'graceSet', from, to } },
    lines: [
      `Check-in then closes ${discordTimeWithRelative(closesAt(next))}` +
        (to !== wanted ? ' (the old end has passed).' : '.'),
    ],
    // The old end may pass while somebody reads this: that is no other decision.
    print: `grace:${wanted}`,
  };
}

/** The team size (and who decides it) as the decisions that stand leave it, with the teams as they were, see team_size.ts. */
function takeBackSize(
  meta: ServiceMeta,
  standing: readonly CouncilAction[],
  after: readonly CouncilAction[],
  rules: CapacityRules,
  now: number,
): TakenBack {
  const back = sizeTakenBack(meta, after, rules, now);
  if (!back) return { meta, action: {}, lines: [stillStands(standing[standing.length - 1])], print: 'nothing' };
  const size = back.effect.to.teamSize ?? rules.teamSize;
  const { meta: next, teams: restored } = rejoin(back.meta, after, { ...rules, teamSize: size }, now);
  const effect = { ...back.effect, ...(restored.length > 0 ? { restored } : {}) };
  const { broken } = effect;
  const missing = lossesOf(after)
    .filter(({ playerId, team }) => restored.includes(team.id) && teamOfPlayer(next, playerId)?.id !== team.id)
    .map(({ playerId }) => playerId);
  const teamNames = (ids: readonly string[], from: ServiceMeta): string =>
    ids.map((id) => `**${inlineName(teamById(from, id)?.name ?? id, 40)}**`).join(', ');
  const isDissolved = ({ team }: { team: PremadeTeam }): boolean => teamById(next, team.id) === null;
  const dissolved = broken.filter(isDissolved).map(({ team }) => team.id);
  const smaller = broken.filter((entry) => !isDissolved(entry)).flatMap(({ members }) => members);
  return {
    meta: next,
    action: { effect },
    lines: [
      `With this the council ${describeEffect(effect)}.`,
      ...(restored.length > 0 ? [`Premade teams that are back: ${teamNames(restored, next)}.`] : []),
      ...(missing.length > 0
        ? [
            `Not back in their team, because they withdrew or are in another one: ${missing.slice(0, 20).map(mention).join(' ')}` +
              `${missing.length > 20 ? ' …' : ''}.`,
          ]
        : []),
      ...(smaller.length > 0
        ? [`Joined after the conversion, and on their own again: ${smaller.slice(0, 20).map(mention).join(' ')}.`]
        : []),
      ...(dissolved.length > 0 ? [`Too big then, and dissolved: ${teamNames(dissolved, meta)}.`] : []),
      ...(modeOf(next) === 'auto' && next.phase === 'checkin' && next.size?.decidedAt === undefined
        ? ['The size is automatic again: the bot looks at once whether there are enough players for teams of three.']
        : []),
    ],
    print: `size:${JSON.stringify([effect.to, [...restored], missing, broken.map(({ team, members }) => [team.id, members])])}`,
  };
}

/** The check-in as the decisions that stand leave it; what the player did themselves since then stays. */
function takeBackCheckin(
  meta: ServiceMeta,
  playerId: string,
  standing: readonly CouncilAction[],
  after: readonly CouncilAction[],
): TakenBack {
  const enrolment = Object.prototype.hasOwnProperty.call(meta.enrolments, playerId) ? meta.enrolments[playerId] : null;
  const nothing = (line: string): TakenBack => ({ meta, action: {}, lines: [line], print: 'nothing' });
  if (meta.phase !== 'checkin') return nothing('Nothing changes: check-in is not open, everybody checks in again.');
  if (!enrolment || !isActive(enrolment)) {
    return nothing(`Nothing changes for now: ${mention(playerId)} is not signed up.`);
  }
  const from = checkinState(enrolment);
  const to = checkinState(settleCheckins(meta, after, (id) => id === playerId).enrolments[playerId]);
  const changed = setCheckin(meta, playerId, to);
  if (!changed) {
    const last = standing[standing.length - 1];
    return nothing(last ? stillStands(last) : 'Nothing changes: what the player did themselves in the meantime stays.');
  }
  const isEarlier = to !== 0 && to !== decidedState(from, playerId, after);
  return {
    meta: changed,
    action: { effect: { ...checkinEffect(playerId, from, to), ...(isEarlier ? { earlier: true } : {}) } },
    lines: [`${mention(playerId)} is ${to > 0 ? 'checked in' : 'not checked in'} then, and gets a DM.`],
  };
}

/** What stands about the queues of a player after an undo: another decision of the council, or the rule again. */
function takeBackHold(
  meta: ServiceMeta,
  decided: Extract<CouncilEffect, { kind: 'queueLocked' | 'queueReleased' }>,
  after: readonly CouncilAction[],
): TakenBack {
  if (meta.phase !== 'running') return settled(meta, decided);
  const { playerId } = decided;
  const [was, is] = [holdOf(meta.council?.actions ?? [], playerId), holdOf(after, playerId)];
  const who = mention(playerId);
  const standing = after.filter(
    ({ type, undoneBy, effect }) => type === 'effect' && !undoneBy && effect && keyOf(effect) === keyOf(decided),
  );
  const line =
    was === is
      ? stillStands(standing[standing.length - 1])
      : is === 'locked'
        ? `${who} is locked out of the queues then, until the tournament is over.`
        : is === 'released'
          ? `${who} is free to join queues then.`
          : `The rule decides about ${who} again: kept out of the queues while they have something to play.`;
  return { meta, action: {}, lines: [line], print: `${is}` };
}

type Dissolved = Extract<CouncilEffect, { kind: 'teamDissolved' | 'teamRestored' }>;

const dissolves = (action: CouncilAction, teamId: string): boolean =>
  action.effect?.kind === 'teamDissolved' && action.effect.team.id === teamId;

/** The team a player was in when a decision last took them out of one, as far as these decisions tell. */
function lastTeamOf(actions: readonly CouncilAction[], playerId: string): string | undefined {
  for (const { playerId: about, team, effect } of [...actions].reverse()) {
    if (about === playerId && team) return team.id;
    if (effect?.kind === 'teamDissolved' && effect.members.includes(playerId)) return effect.team.id;
  }
  return undefined;
}

/**
 * The team as it was when it was dissolved the last time, and with those of its players who were removed before that
 * and are back since.
 */
function teamToRestore(meta: ServiceMeta, decided: Dissolved, actions: readonly CouncilAction[]): CouncilEffect {
  const teamId = decided.team.id;
  let index = actions.length - 1;
  while (index >= 0 && !dissolves(actions[index], teamId)) index--;
  const last = (actions[index]?.effect ?? decided) as Dissolved;
  const back = activeEnrolments(meta)
    .map((enrolment) => enrolment.playerId)
    .filter((playerId) => {
      const about = (from: number, to: number) =>
        actions.slice(from, to).some((action) => action.playerId === playerId);
      const removed = actions.some(
        (action) => action.playerId === playerId && action.type === 'removed' && !action.undoneBy,
      );
      return (
        !removed &&
        lastTeamOf(actions.slice(0, index), playerId) === teamId &&
        about(0, index) &&
        about(index, Infinity)
      );
    });
  return { kind: 'teamRestored', team: last.team, members: [...new Set([...last.members, ...back])] };
}

/** The captain a team had before the council had anything to do with it leads it again, if they are back in it. */
function withFirstCaptain(meta: ServiceMeta, teamId: string, actions: readonly CouncilAction[]): ServiceMeta {
  const team = teamById(meta, teamId);
  const captain = actions
    .map(({ team: known, effect }) =>
      known?.id === teamId
        ? known
        : effect && 'team' in effect
          ? effect.team
          : effect?.kind === 'sizeSet'
            ? effect.broken.map(({ team: t }) => t).find(({ id }) => id === teamId)
            : null,
    )
    .find((known) => known?.id === teamId)?.captain;
  if (!team || !captain || team.captain === captain) return meta;
  if (!membersOf(meta, teamId).some((member) => member.playerId === captain)) return meta;
  return { ...meta, premade: { ...teamsOf(meta), teams: { ...teamsOf(meta).teams, [teamId]: { ...team, captain } } } };
}

/** That a decision took a player out of a premade team, which they have not been in since. */
interface Loss {
  playerId: string;
  team: PremadeTeam;
  at: number;
  /** It was a conversion, to teams of this size: over once there are more players per team. */
  size?: number;
  /** Whether that decision is taken back by now (or the undo that did it is). */
  released: boolean;
}

function lossesOf(actions: readonly CouncilAction[]): Loss[] {
  const byId = new Map(actions.map((action) => [action.id, action]));
  const losses = new Map<string, Loss>();
  for (const [index, action] of actions.entries()) {
    // An undo of an undo does what the decision itself did, unless another undo of it stands: what counts is whether
    // the decision applied then, and does now.
    let root: CouncilAction | undefined = action;
    while (root?.type === 'undo') root = byId.get(root.target as string);
    const appliedAfter = (count: number): boolean =>
      root !== undefined && !undoneIn(actions.slice(0, count)).has(root.id);
    const applied = appliedAfter(index + 1);
    const changed = root === action || applied !== appliedAfter(index);
    const released = !root || (root.undoneBy === undefined) !== applied;
    const { effect, team, playerId, at } = action;
    const lose = (who: string, from: PremadeTeam, size?: number): void => {
      losses.set(who, { playerId: who, team: from, at, size, released });
    };
    // removed, or let back in and barred again.
    if (playerId !== undefined && team && changed && (root?.type === 'removed') === applied) lose(playerId, team);
    if (effect?.kind === 'teamDissolved') effect.members.forEach((who) => lose(who, effect.team));
    if (effect?.kind === 'sizeSet') {
      for (const broken of effect.broken) broken.members.forEach((who) => lose(who, broken.team, effect.to.teamSize));
    }
    // An undo from before they were listed: the team it brought back.
    const joined = action.joined ?? (effect?.kind === 'teamRestored' ? effect.members : []);
    joined.forEach((who) => losses.delete(who));
  }
  return [...losses.values()];
}

/**
 * Whoever lost their place in a premade team by a decision that does not stand any more gets it back as soon as that is
 * possible: they are signed up (still, not anew) and in no other team, the team is not dissolved by another decision,
 * and it fits. A team that is gone comes back with all of them or not at all.
 */
function rejoin(
  meta: ServiceMeta,
  after: readonly CouncilAction[],
  rules: CapacityRules,
  now: number,
): { meta: ServiceMeta; teams: string[] } {
  const barred = new Set(
    after.flatMap(({ type, effect, undoneBy }) =>
      type === 'effect' && !undoneBy && effect?.kind === 'teamDissolved' ? [effect.team.id] : [],
    ),
  );
  const free = lossesOf(after).filter(({ playerId, team, at, size, released }) => {
    const enrolment = meta.enrolments[playerId];
    return (
      (size === undefined ? released : rules.teamSize > size) &&
      isActive(enrolment) &&
      enrolment.signedUpAt <= at &&
      !barred.has(team.id) &&
      !teamOfPlayer(meta, playerId)
    );
  });
  let next = meta;
  const teams: string[] = [];
  for (const id of new Set(free.map(({ team }) => team.id))) {
    const about = free
      .filter(({ team }) => team.id === id)
      .sort((a, b) => meta.enrolments[a.playerId].seq - meta.enrolments[b.playerId].seq);
    const { team, size } = about[about.length - 1];
    const gone = teamById(next, id) === null;
    if (gone && about.length > rules.teamSize) continue;
    const back = restoreTeam(
      next,
      team,
      about.map(({ playerId }) => playerId),
      rules.teamSize,
    );
    if (!back) continue;
    next = withFirstCaptain(gone && size !== undefined ? refundTeam(back, team.captain, 1) : back, id, after);
    teams.push(id);
  }
  return { meta: teams.length > 0 ? resettle(next, rules, now) : meta, teams };
}

function withRejoined(
  meta: ServiceMeta,
  taken: Exclude<TakenBack, { refusal: string }>,
  after: readonly CouncilAction[],
  rules: CapacityRules,
  now: number,
): TakenBack {
  const teamSize = taken.meta.size?.teamSize ?? rules.teamSize;
  const { meta: next, teams } = rejoin(taken.meta, after, { ...rules, teamSize }, now);
  const joined = activeEnrolments(next)
    .map(({ playerId }) => playerId)
    .filter((playerId) => teamOfPlayer(next, playerId) && !teamOfPlayer(meta, playerId));
  const names = teams.map((id) => `**${inlineName(teamById(next, id)?.name ?? id, 40)}**`).join(', ');
  return {
    ...taken,
    meta: next,
    action: { ...taken.action, joined },
    lines: [...taken.lines, ...(teams.length > 0 ? [`Players who were in ${names} before are back in it.`] : [])],
  };
}

// --- the sign-up list ---------------------------------------------------------------------------------------------

/** How a player's sign-up was at some moment: before the action with this index, or now. */
interface Known {
  index: number;
  enrolment: Enrolment | null;
  team: PremadeTeam | undefined;
}

function takeBackRemoval(
  meta: ServiceMeta,
  target: CouncilAction,
  root: CouncilAction,
  after: readonly CouncilAction[],
  rules: CapacityRules,
  now: number,
  canJoin: boolean,
): TakenBack {
  const playerId = root.playerId as string;
  if (!beforeStart(meta, now)) {
    if (root.type !== 'removed') {
      return tooLate(meta, 'Who plays (or waits for a place) is removed with **Players & teams** on the console.');
    }
    return canJoin
      ? tooLate(
          meta,
          `To let ${mention(playerId)} play after all, use **Players & teams** → **Standby players** on the console.`,
        )
      : tooLate(
          meta,
          null,
          'There is no other way either: nobody can join any more, only the final is left (or nothing).',
        );
  }
  const current = Object.prototype.hasOwnProperty.call(meta.enrolments, playerId) ? meta.enrolments[playerId] : null;
  const currentTeam = teamById(meta, current?.teamId) ?? undefined;
  const action = { playerId, enrolment: current, ...(currentTeam ? { team: currentTeam } : {}) };
  const about = after.map((entry, index) => ({ entry, index })).filter(({ entry }) => entry.playerId === playerId);
  const standing = about.filter(({ entry }) => entry.type !== 'undo' && !entry.undoneBy);
  const last = standing[standing.length - 1]?.entry;
  const enrolment = (type: 'remove' | 'reinstate', line: string): TakenBack => {
    const result = applyEnrolment(meta, { type, playerId, at: now }, rules);
    if (!result.changed) return { meta, action, lines: [stillStands(last)] };
    const { enrolments, nextSeq } = result.roster;
    return { meta: { ...meta, enrolments, nextSeq }, action, lines: [line] };
  };
  if (last?.type === 'removed') return enrolment('remove', 'They are barred from the tournament again.');

  // Not barred. The newest sign-up (or withdrawal) of their own counts: not one that a decision made.
  const byCouncil = (record: Enrolment): boolean =>
    record.status === 'removed' ||
    (record.status === 'withdrawn' && about.some(({ entry }) => entry.at === record.statusSince));
  const history: Known[] = [
    ...about.map(({ entry, index }) => ({ index, enrolment: entry.enrolment ?? null, team: entry.team })),
    { index: after.length, enrolment: current, team: currentTeam },
  ];
  const own = history.reverse().find((known) => known.enrolment && !byCouncil(known.enrolment));
  const removal = standing.reverse().find(({ entry }) => entry.type === 'removed');
  if (!own?.enrolment || (removal && own.index <= removal.index)) {
    return enrolment('reinstate', 'They can sign up again.');
  }
  let restored = own.enrolment;
  if (own.index === after.length) {
    // They signed up again meanwhile: they only get back their place in the list.
    const had = target.enrolment;
    if (root.type !== 'removed' || !had || !isActive(had) || !isActive(restored) || had.seq >= restored.seq) {
      return { meta, action, lines: ['Nothing changes: what they did themselves in the meantime stays.'] };
    }
    restored = { ...restored, seq: had.seq, signedUpAt: had.signedUpAt };
  }
  // Not a check-in for a start that was moved away.
  restored = withCheckinState(restored, countsNow(meta, checkinState(restored), after));
  const team = teamToRejoin(meta, playerId, own, after);
  const back = restoreWithTeam(meta, playerId, restored, team, rules, now);
  const anew = own.index === after.length;
  return {
    meta: settleCheckins(team ? withFirstCaptain(back, team.id, after) : back, after, (id) => id === playerId && !anew),
    action,
    lines: [isActive(restored) ? 'They get back the place in the list that they had.' : 'They can sign up again.'],
  };
}

/** The premade team they were in, unless the council dissolved it (and that stands). */
function teamToRejoin(
  meta: ServiceMeta,
  playerId: string,
  own: Known,
  actions: readonly CouncilAction[],
): PremadeTeam | undefined {
  const dissolved = (teamId: string): boolean =>
    actions.some(
      ({ type, effect, undoneBy }) =>
        type === 'effect' && !undoneBy && effect?.kind === 'teamDissolved' && effect.team.id === teamId,
    );
  if (own.team) return dissolved(own.team.id) ? undefined : own.team;
  // They were in none because it was dissolved, which was taken back only after this: then it is back without them. It
  // may not list them, if they were off the list themselves when it was dissolved.
  const at = (id: string | undefined): number => actions.findIndex((action) => action.id === id);
  for (let index = own.index - 1; index >= 0; index--) {
    const { effect, undoneBy } = actions[index];
    if (effect?.kind !== 'teamDissolved' || dissolved(effect.team.id) || at(undoneBy) < own.index) continue;
    const wasAway =
      lastTeamOf(actions.slice(0, index), playerId) === effect.team.id &&
      actions.slice(index + 1, own.index).some((action) => action.playerId === playerId);
    if (effect.members.includes(playerId) || wasAway) return teamById(meta, effect.team.id) ?? effect.team;
  }
  return undefined;
}

// --- the start -------------------------------------------------------------------------------------------------------

function takeBackMove(
  meta: ServiceMeta,
  before: readonly CouncilAction[],
  after: readonly CouncilAction[],
  now: number,
): TakenBack {
  if (!beforeStart(meta, now)) {
    return tooLate(meta, 'If it must not be played now, use **Cancel the tournament** on the console.');
  }
  const moves = (actions: readonly CouncilAction[]) => actions.filter((action) => action.type === 'startMoved');
  const lastOf = (actions: readonly CouncilAction[]) =>
    moves(actions)
      .filter((action) => !action.undoneBy)
      .pop();
  const startBy = (actions: readonly CouncilAction[]): StartTimes | undefined =>
    lastOf(actions)?.after ?? moves(actions)[0]?.before;
  const [was, is] = [startBy(before), startBy(after)];
  if (!is) return { refusal: 'The start before that is not known any more.' };
  if (was && was.startAt === is.startAt && was.checkinOpensAt === is.checkinOpensAt) {
    return { meta, action: {}, lines: [stillStands(lastOf(after))] };
  }
  let moved = moveStart(meta, is, now);
  const closed = closedBy(meta, moved);
  const cleared = Object.values(closed.checkins ?? {}).some((state) => state > 0);
  const opensAgain =
    moved.phase === 'checkin' && (meta.phase !== 'checkin' || meta.checkinOpensAt !== is.checkinOpensAt);
  if (opensAgain) {
    // Whichever decision closed it: the moves can be undone in any order.
    const closings = before.filter((known) => known.checkins && known.before?.checkinOpensAt === is.checkinOpensAt);
    const votes = { ...closings[closings.length - 1]?.mapVotes, ...mapVoteOf(moved).votes };
    moved = settleCheckins(moved, after, () => true);
    if (Object.keys(votes).length > 0) moved = { ...moved, mapVote: { ...mapVoteOf(moved), votes } };
  }
  const restored = Object.keys(checkinsOf(moved)).length > 0;
  return {
    meta: moved,
    action: {
      before: startTimesOf(meta),
      after: startTimesOf(moved),
      ...closed,
    },
    lines: [
      `The start is then ${discordTimeWithRelative(moved.startAt)}` +
        (moved.startAt !== is.startAt ? ' (the old time has passed).' : '.'),
      ...(cleared
        ? ['Check-in closes until then: everybody has to check in again, and the votes for the maps start anew.']
        : []),
      ...(restored && meta.phase !== 'checkin'
        ? ['Check-in is open again then, with the check-ins and the votes for the maps that were there.']
        : []),
      'It is announced in the weekly channel, and everybody who signed up gets a DM.',
    ],
  };
}
