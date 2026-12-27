/**
 * Who may vote and contribute: one rule for the time poll, the maps, the council election and whatever is voted on
 * later. A player needs a number of rated queue matches in the gamemode (games of tournaments are none); 0, the
 * default, lets everybody. Against accounts that are only there to vote. No Discord, no store.
 *
 * The number comes from the config, and the council can change it for the gamemode (`RuleAction`, kept in the data of the
 * gamemode: the poll is there before the tournament is). What the council decides is for votes that open after it: a
 * poll and a tournament keep the rule they opened with (`Opened`), so nobody can void votes that are cast already.
 * A change of the config by an administrator holds from the restart on, unless the council had decided. The number is
 * asked for twice: who has too few is refused when they press something, and when votes are counted everybody is looked
 * up again (`count`). A new kind of vote needs those two calls and nothing else.
 */
import type { GamemodeConfig } from '../../types';
import type { CycleData } from './cycle_data';
import type { PostRecord } from './seat_record';
import { withTimeout } from '../../utils/timeout';
import { plural } from '../../utils/text';

export const MAX_MIN_MATCHES = 1000;
/** Looking one player up may take this long before they are let through; the count looks again. */
const ASK_MS = 5 * 1000;
/** Looking up everybody who voted may take this long. The service's lock is held meanwhile. */
const COUNT_MS = 60 * 1000;
/** Decisions that are kept. The newest that stands always is, and the one that held before these. */
const KEPT_ACTIONS = 40;

/** The council changed the number. Undoing that is an action, too, and can be undone. */
export interface RuleAction {
  /** `q1`, `q2`, ...: counted per gamemode, never used twice. */
  id: string;
  /** Absent: a change. */
  type?: 'undo';
  /** undo: the action it takes back. */
  target?: string;
  at: number;
  by: string;
  before: number;
  after: number;
  /** The tournament or poll on whose console it was decided: the Undo button leads there. */
  on: string;
  /** `id`: the undo. Without one it is from before an undo was an action, and stays as it is. */
  undoneBy?: { by: string; at: number; id?: string };
  post?: PostRecord;
  /** The post about an undo without an id. */
  undoPost?: PostRecord;
}

export const ruleActionsOf = (data: CycleData): RuleAction[] => (data.ruleActions as RuleAction[] | undefined) ?? [];

/** What the config says, usable or not. `weekly.minRatedMatchesToVote` is the older name, for the poll alone. */
export const configuredMinimum = ({ tournament }: Pick<GamemodeConfig, 'tournament'>): number =>
  tournament?.minRatedMatches ?? tournament?.weekly?.minRatedMatchesToVote ?? 0;

export const isMinimum = (value: number): boolean => Number.isInteger(value) && value >= 0 && value <= MAX_MIN_MATCHES;

const standingOf = (actions: readonly RuleAction[]): RuleAction | undefined =>
  actions.filter(({ type, undoneBy }) => type !== 'undo' && !undoneBy).slice(-1)[0];

/** What the council decided: the newest decision that stands; null: nothing, the config holds. */
export const councilRule = (data: CycleData): number | null => standingOf(ruleActionsOf(data))?.after ?? null;

const orConfigured = (rule: number | null, gamemode: Pick<GamemodeConfig, 'tournament'>): number => {
  if (rule !== null) return rule;
  const configured = configuredMinimum(gamemode);
  return isMinimum(configured) ? configured : 0;
};

/** The number for votes that open now. */
export const minimumOf = (data: CycleData, gamemode: Pick<GamemodeConfig, 'tournament'>): number =>
  orConfigured(councilRule(data), gamemode);

/** Something that is voted on: when that was opened, and what the council had decided then (see councilRule). */
export interface Opened {
  at: number;
  /** Absent: from before this was noted. It follows from the decisions and their times. */
  rule?: number | null;
}

/** The number for votes that are open already. */
export function minimumFor(data: CycleData, gamemode: Pick<GamemodeConfig, 'tournament'>, opened: Opened): number {
  if (opened.rule !== undefined) return orConfigured(opened.rule, gamemode);
  // Those are from before an undo could be undone: what was undone stayed so.
  const then = ruleActionsOf(data)
    .filter(({ at }) => at <= opened.at)
    .map(({ undoneBy, ...action }) => (undoneBy && undoneBy.at <= opened.at ? { ...action, undoneBy } : action));
  return orConfigured(standingOf(then)?.after ?? null, gamemode);
}

const nextId = (actions: readonly RuleAction[]): string =>
  `q${Number(actions[actions.length - 1]?.id.slice(1) ?? 0) + 1}`;

function withAction(data: CycleData, next: readonly RuleAction[]): CycleData {
  const old = next.slice(0, -KEPT_ACTIONS);
  // The one that holds when everything after it is undone.
  const standing = standingOf(old);
  const kept = old.filter((known) => known === standing || !known.post);
  return { ...data, ruleActions: [...kept, ...next.slice(-KEPT_ACTIONS)] };
}

export function withRule(data: CycleData, action: Omit<RuleAction, 'id'>): CycleData {
  const actions = ruleActionsOf(data);
  return withAction(data, [...actions, { id: nextId(actions), ...action }]);
}

/** Marks an action as undone (or as standing again); an undo that is undone brings its own target back. */
function toggle(actions: RuleAction[], id: string | undefined, undoneBy: RuleAction['undoneBy']): void {
  const index = actions.findIndex((action) => action.id === id);
  if (index < 0) return;
  const { undoneBy: _old, ...rest } = actions[index];
  actions[index] = { ...rest, ...(undoneBy ? { undoneBy } : {}) };
  if (rest.type === 'undo')
    toggle(actions, rest.target, undoneBy ? undefined : { by: rest.by, at: rest.at, id: rest.id });
}

/**
 * Takes a decision back, also one that took another one back. Null: there is no such decision, or it was taken back
 * already.
 */
export function withoutRule(
  data: CycleData,
  id: string | undefined,
  by: string,
  at: number,
  gamemode: Pick<GamemodeConfig, 'tournament'>,
): CycleData | null {
  const actions = [...ruleActionsOf(data)];
  const target = actions.find((action) => action.id === id && !action.undoneBy);
  if (!target) return null;
  const undo = nextId(actions);
  toggle(actions, target.id, { by, at, id: undo });
  const before = minimumOf(data, gamemode);
  const after = minimumOf({ ...data, ruleActions: actions }, gamemode);
  return withAction(data, [
    ...actions,
    { id: undo, type: 'undo', target: target.id, at, by, before, after, on: target.on },
  ]);
}

const matches = (needed: number): string => plural(needed, 'rated queue match');

export const ELIGIBILITY_TEXT = {
  rule: (needed: number): string => (needed === 0 ? 'everybody' : `players with at least ${matches(needed)}`),
  refused: ({ played, needed }: TooNew): string =>
    `❌ You cannot vote or contribute yet: you have played ${played} of the ${matches(needed)} in this gamemode that are ` +
    'needed for that. Games of tournaments do not count. Come back when you have them; you can play in the tournament ' +
    'all the same.',
  /** On a panel; `played` null: not known. */
  line: (needed: number, played: number | null): string =>
    `ℹ️ To vote and contribute you need ${matches(needed)} in this gamemode${
      played === null || played >= needed ? '' : `; **you have ${played}**, so your votes do not count yet`
    }.`,
};

export interface TooNew {
  played: number;
  needed: number;
}

export type Count =
  | { kind: 'known'; tooNew: Set<string> }
  /** Cannot be read; to be tried again. `since`: when that began. */
  | { kind: 'wait'; since: number; first: boolean; error: unknown }
  /** Cannot be read for longer than the patience lasts: everybody counts. */
  | { kind: 'everybody'; error: unknown };

export interface EligibilityHost {
  ratedQueueMatches(playerId: string, atMost: number): Promise<number>;
}

export class Eligibility {
  private readonly turns = new Map<string, Promise<unknown>>();

  constructor(private readonly host: EligibilityHost) {}

  /**
   * Whether a player may vote or contribute where `needed` matches are asked for: null when they may (or when it cannot be found out: the count looks
   * again). Without a rule the answer is there at once. The answers to one player come in the order they were asked,
   * so two quick clicks are carried out in their order.
   */
  ask(playerId: string, needed: number): Promise<TooNew | null> | null {
    if (needed === 0) return null;
    const turn = (this.turns.get(playerId) ?? Promise.resolve()).then(async () => {
      const played = await this.played(playerId, needed);
      return played !== null && played < needed ? { played, needed } : null;
    });
    this.turns.set(playerId, turn);
    return turn.finally(() => {
      if (this.turns.get(playerId) === turn) this.turns.delete(playerId);
    });
  }

  /** What to say on a panel of this player; null without a rule. */
  async line(playerId: string, needed: number): Promise<string | null> {
    return needed === 0 ? null : ELIGIBILITY_TEXT.line(needed, await this.played(playerId, needed));
  }

  private async played(playerId: string, needed: number): Promise<number | null> {
    try {
      return await withTimeout(
        this.host.ratedQueueMatches(playerId, needed),
        ASK_MS,
        'counting the matches of a player',
      );
    } catch (error) {
      console.error(`Could not count the matches of ${playerId}:`, error);
      return null;
    }
  }

  /**
   * Who of these has too few matches, for counting votes. While that cannot be read nothing is counted ('wait'), but not
   * for ever: after `patienceMs` everybody counts. `failedAt`: since when it fails, as stored; about this count only if
   * it is not from before `dueAt`.
   */
  async count(
    playerIds: readonly string[],
    needed: number,
    { failedAt, dueAt, patienceMs, now }: { failedAt?: number; dueAt: number; patienceMs: number; now: () => number },
  ): Promise<Count> {
    const tooNew = new Set<string>();
    if (needed === 0) return { kind: 'known', tooNew };
    try {
      await withTimeout(
        (async () => {
          for (const playerId of playerIds) {
            if ((await this.host.ratedQueueMatches(playerId, needed)) < needed) tooNew.add(playerId);
          }
        })(),
        COUNT_MS,
        'counting the matches of the voters',
      );
      return { kind: 'known', tooNew };
    } catch (error) {
      const known = failedAt !== undefined && failedAt >= dueAt;
      const since = known ? failedAt : now();
      if (now() >= since + patienceMs) return { kind: 'everybody', error };
      return { kind: 'wait', since, first: !known, error };
    }
  }
}
