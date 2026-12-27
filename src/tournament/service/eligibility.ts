/**
 * Who may vote and contribute: one rule for the time poll, the maps, the council election and whatever is voted on
 * later. A player needs a number of rated queue matches in the gamemode (games of tournaments are none); 0, the
 * default, lets everybody. Against accounts that are only there to vote. No Discord, no store.
 *
 * The number comes from the config, and the council can change it for the gamemode (`RuleAction`, kept in the data of the
 * gamemode: the poll is there before the tournament is). It is asked twice: who has too few is refused when they press
 * something, and when votes are counted everybody is looked up again (`count`), so a vote that was cast before the
 * number was raised does not count either. A new kind of vote needs those two calls and nothing else.
 */
import type { GamemodeConfig } from '../../types';
import type { CycleData } from './cycle_data';
import type { PostRecord } from './seat_record';
import { withTimeout } from './timeout';

export const MAX_MIN_MATCHES = 1000;
/** Looking one player up may take this long before they are let through; the count looks again. */
const ASK_MS = 5 * 1000;
/** Looking up everybody who voted may take this long. The service's lock is held meanwhile. */
const COUNT_MS = 60 * 1000;
/** Decisions that are kept. The newest that stands always is. */
const KEPT_ACTIONS = 40;

/** The council changed the number. Taking it back sets `undoneBy`. */
export interface RuleAction {
  /** `q1`, `q2`, ...: counted per gamemode, never used twice. */
  id: string;
  at: number;
  by: string;
  before: number;
  after: number;
  /** The tournament or poll on whose console it was decided: the Undo button leads there. */
  on: string;
  undoneBy?: { by: string; at: number };
  post?: PostRecord;
  undoPost?: PostRecord;
}

export const ruleActionsOf = (data: CycleData): RuleAction[] => (data.ruleActions as RuleAction[] | undefined) ?? [];

/** What the config says, usable or not. `weekly.minRatedMatchesToVote` is the older name, for the poll alone. */
export const configuredMinimum = ({ tournament }: Pick<GamemodeConfig, 'tournament'>): number =>
  tournament?.minRatedMatches ?? tournament?.weekly?.minRatedMatchesToVote ?? 0;

export const isMinimum = (value: number): boolean => Number.isInteger(value) && value >= 0 && value <= MAX_MIN_MATCHES;

/** The number that holds now: of the newest decision that stands, else of the config. */
export function minimumOf(data: CycleData, gamemode: Pick<GamemodeConfig, 'tournament'>): number {
  const standing = ruleActionsOf(data).filter((action) => !action.undoneBy);
  if (standing.length > 0) return standing[standing.length - 1].after;
  const configured = configuredMinimum(gamemode);
  return isMinimum(configured) ? configured : 0;
}

export function withRule(data: CycleData, action: Omit<RuleAction, 'id'>): CycleData {
  const actions = ruleActionsOf(data);
  const last = Number(actions[actions.length - 1]?.id.slice(1) ?? 0);
  const next = [...actions, { id: `q${last + 1}`, ...action }];
  const standing = next.filter((known) => !known.undoneBy).slice(-1)[0];
  const old = next.slice(0, -KEPT_ACTIONS).filter((known) => known === standing || !known.post);
  return { ...data, ruleActions: [...old, ...next.slice(-KEPT_ACTIONS)] };
}

/** Null: there is no such decision, or it was taken back already. */
export function withoutRule(data: CycleData, id: string | undefined, by: string, at: number): CycleData | null {
  const actions = ruleActionsOf(data);
  if (!actions.some((action) => action.id === id && !action.undoneBy)) return null;
  return {
    ...data,
    ruleActions: actions.map((action) => (action.id === id ? { ...action, undoneBy: { by, at } } : action)),
  };
}

const matches = (needed: number): string => `${needed} rated queue match${needed === 1 ? '' : 'es'}`;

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
  /** The number that holds now, as last read. */
  minimum(): number;
  ratedQueueMatches(playerId: string, atMost: number): Promise<number>;
}

export class Eligibility {
  private readonly turns = new Map<string, Promise<unknown>>();

  constructor(private readonly host: EligibilityHost) {}

  /**
   * Whether a player may vote or contribute: null when they may (or when it cannot be found out: the count looks
   * again). Without a rule the answer is there at once. The answers to one player come in the order they were asked,
   * so two quick clicks are carried out in their order.
   */
  ask(playerId: string): Promise<TooNew | null> | null {
    const needed = this.host.minimum();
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
  async line(playerId: string): Promise<string | null> {
    const needed = this.host.minimum();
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
