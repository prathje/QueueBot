/**
 * The council's decisions that belong to the gamemode and not to one tournament: closing the time poll early, and who
 * loses (or gets back) a seat in the council, and who may vote. In the same words, posts and log as all the others. Pure.
 */
import type { ActionRowBuilder, ButtonBuilder } from 'discord.js';
import { accessActionsOf, describeAccess } from './access_record';
import { Decision, undoRow } from './council_render';
import { ClosedPoll, CycleData, hasPostsLeft } from './cycle_data';
import { ELIGIBILITY_TEXT, RuleAction, ruleActionsOf } from './eligibility';
import { PostRecord, SeatAction, seatActionsOf, seatsOf } from './seat_record';
import { discordTimeWithRelative } from './time';
import { playersNeeded, undoRow as pollUndoRow } from './weekly_render';

export interface CycleDecision {
  decision: Decision;
  /** Unique in the gamemode. */
  key: string;
  post: PostRecord | undefined;
  row: ActionRowBuilder<ButtonBuilder> | null;
  /** It is about the poll or the election that counts now. */
  current: boolean;
  setPost(data: CycleData, post: PostRecord): CycleData;
}

const describeSeat = (action: SeatAction, actions: readonly SeatAction[]): string => {
  if (action.type === 'out')
    return `took <@${action.playerId}> out of the council election: they have no seat any more`;
  const target = actions.find((candidate) => candidate.id === action.target);
  if (target?.type === 'undo') return `undid \`${target.id}\` (the undo of \`${target.target}\`)`;
  return `undid \`${action.target}\`${target ? ` (<@${target.by}> ${describeSeat(target, actions)})` : ''}`;
};

function seatDecisions(data: CycleData): CycleDecision[] {
  const actions = seatActionsOf(data);
  const tournamentId = seatsOf(data)?.tournamentId;
  return actions.map((action) => ({
    key: `seat:${action.id}`,
    current: action.tournamentId === tournamentId,
    post: action.post,
    row: undoRow(action.tournamentId, action.id),
    decision: {
      id: action.id,
      at: action.at,
      actor: action.by,
      text: describeSeat(action, actions),
      ...(action.reason ? { reason: action.reason } : {}),
      ...(action.publicNote ? { publicNote: action.publicNote } : {}),
      undone: action.undoneBy
        ? {
            id: action.undoneBy,
            by: actions.find((candidate) => candidate.id === action.undoneBy)?.by ?? 'system',
          }
        : null,
      undoable: true,
      events: [],
    },
    setPost: (current, post) => ({
      ...current,
      seatActions: seatActionsOf(current).map((known) => (known.id === action.id ? { ...known, post } : known)),
    }),
  }));
}

const setPollPost =
  (pollId: string, actionId: string, key: 'post' | 'undoPost') =>
  (data: CycleData, post: PostRecord): CycleData => {
    const change = <T extends ClosedPoll>(poll: T): T =>
      poll.id !== pollId
        ? poll
        : {
            ...poll,
            actions: poll.actions.map((action) => (action.id === actionId ? { ...action, [key]: post } : action)),
          };
    const next = { ...data, poll: data.poll && change(data.poll) };
    if (!data.unposted) return next;
    const unposted = data.unposted.map(change).filter((poll) => hasPostsLeft(poll.actions));
    const { unposted: _all, ...rest } = next;
    return unposted.length > 0 ? { ...rest, unposted } : (rest as CycleData);
  };

/** `isOpen`: not decided yet, so that it can still be taken back. */
function pollDecisions(poll: ClosedPoll, isOpen: boolean): CycleDecision[] {
  return poll.actions.flatMap((action) => {
    const { undoneBy } = action;
    const undoId = `${action.id}-undo`;
    const closed: CycleDecision = {
      key: `poll:${poll.id}:${action.id}`,
      current: isOpen,
      post: action.post,
      row: isOpen ? pollUndoRow(poll.id, 'pu', action.id) : null,
      setPost: setPollPost(poll.id, action.id, 'post'),
      decision: {
        id: action.id,
        at: action.at,
        actor: action.by,
        text: 'closed the weekly poll early',
        said:
          `🗳️ <@${action.by}> closed the weekly poll early. The time is decided ` +
          `${discordTimeWithRelative(action.decidesAt ?? action.at)}; until then this can be undone. With too few votes ` +
          'the poll opens again until its regular end.',
        undone: undoneBy ? { id: undoId, by: undoneBy.by } : null,
        undoable: true,
        events: [],
      },
    };
    if (!undoneBy) return [closed];
    const until = discordTimeWithRelative(action.before.closesAt);
    const undone: CycleDecision = {
      key: `poll:${poll.id}:${undoId}`,
      current: isOpen,
      post: action.undoPost,
      row: null,
      setPost: setPollPost(poll.id, action.id, 'undoPost'),
      decision: {
        id: undoId,
        at: undoneBy.at,
        actor: undoneBy.by,
        text:
          undoneBy.by === 'system'
            ? 'opened the weekly poll again (too few votes)'
            : `took back that <@${action.by}> closed the weekly poll early`,
        said:
          undoneBy.by === 'system'
            ? `🗳️ Too few votes to fix the time of the weekly early (${undoneBy.best ?? 0} of ${playersNeeded(poll)}): the ` +
              `poll is open again until ${until}.`
            : `↩️ <@${undoneBy.by}> took back that <@${action.by}> closed the weekly poll early: it closes ${until}. An ` +
              'administrator can close it early again with `/tournament_close_poll`.',
        undone: null,
        undoable: false,
        events: [],
      },
    };
    return [closed, undone];
  });
}

const setRulePost =
  (id: string, key: 'post' | 'undoPost') =>
  (data: CycleData, post: PostRecord): CycleData => ({
    ...data,
    ruleActions: ruleActionsOf(data).map((action) => (action.id === id ? { ...action, [key]: post } : action)),
  });

export const describeRule = (action: RuleAction, actions: readonly RuleAction[]): string => {
  if (action.type !== 'undo') {
    const [now, before] = [ELIGIBILITY_TEXT.rule(action.after), ELIGIBILITY_TEXT.rule(action.before)];
    return `let ${action.after === 0 ? '' : 'only '}${now} vote and contribute (before: ${before})`;
  }
  const target = actions.find(({ id }) => id === action.target);
  if (target?.type === 'undo') return `undid \`${target.id}\` (the undo of \`${target.target}\`)`;
  return `undid \`${action.target}\`${target ? ` (<@${target.by}> ${describeRule(target, actions)})` : ''}`;
};

/** Who may vote, see eligibility.ts. */
function ruleDecisions(data: CycleData): CycleDecision[] {
  const actions = ruleActionsOf(data);
  return actions.flatMap((action) => {
    const { id, by, undoneBy } = action;
    const undoId = undoneBy?.id ?? `${id}-undo`;
    const said = describeRule(action, actions);
    const changed: CycleDecision = {
      key: `rule:${id}`,
      current: true,
      post: action.post,
      row: pollUndoRow(action.on, 'qu', id),
      setPost: setRulePost(id, 'post'),
      decision: {
        id,
        at: action.at,
        actor: by,
        text: said,
        undone: undoneBy ? { id: undoId, by: undoneBy.by } : null,
        undoable: true,
        events: [],
      },
    };
    // An undo is an action of its own, but for those from before that was so.
    if (!undoneBy || undoneBy.id) return [changed];
    const undone: CycleDecision = {
      key: `rule:${undoId}`,
      current: true,
      post: action.undoPost,
      row: null,
      setPost: setRulePost(id, 'undoPost'),
      decision: {
        id: undoId,
        at: undoneBy.at,
        actor: undoneBy.by,
        text: `undid \`${id}\` (<@${by}> ${said})`,
        undone: null,
        undoable: false,
        events: [],
      },
    };
    return [changed, undone];
  });
}

/** Who administrators added to the council or removed from it, see access_record.ts. Only they can undo it. */
function accessDecisions(data: CycleData): CycleDecision[] {
  const actions = accessActionsOf(data);
  return actions.map((action) => ({
    key: `access:${action.id}`,
    current: true,
    post: action.post,
    row: pollUndoRow(action.on, 'au', action.id),
    setPost: (current, post) => ({
      ...current,
      accessActions: accessActionsOf(current).map((known) => (known.id === action.id ? { ...known, post } : known)),
    }),
    decision: {
      id: action.id,
      at: action.at,
      actor: action.by,
      text: `${describeAccess(action, actions)}${action.type === 'undo' ? '' : ' (only an administrator can undo this)'}`,
      undone: action.undoneBy
        ? { id: action.undoneBy, by: actions.find(({ id }) => id === action.undoneBy)?.by ?? 'system' }
        : null,
      undoable: true,
      events: [],
    },
  }));
}

/** Oldest first. */
export function cycleDecisions(data: CycleData): CycleDecision[] {
  const { poll, unposted } = data;
  return [
    ...(unposted ?? []).flatMap((old) => pollDecisions(old, false)),
    ...(poll ? pollDecisions(poll, poll.state === 'open') : []),
    ...seatDecisions(data),
    ...ruleDecisions(data),
    ...accessDecisions(data),
  ].sort((a, b) => a.decision.at - b.decision.at);
}
