/**
 * Who is signed up for a tournament: the records and the pure rules that change them. No Discord, no store, no
 * clock (times are passed in).
 *
 * One record per player per tournament, kept for good (a withdrawal changes the status, it does not delete the
 * record). The status of everybody who is signed up is derived from the sign-up order by the core's
 * `computeCapacity` and written back after every change: `enrolled` for the players that fill complete teams,
 * `waitlisted` for the rest. So a change by one player can promote or demote others; `applyEnrolment` says whom.
 *
 * Stage 1 knows free agents only. A premade team (stage 4) sets the same `teamId` on its players' records;
 * `signUpsOf` is the one place that has to turn those into `{ kind: 'team' }` sign-ups for the capacity rules.
 */
import { CapacityResult, computeCapacity, SignUp } from '../capacity';

export type EnrolmentStatus = 'enrolled' | 'waitlisted' | 'withdrawn' | 'removed';
/** The two statuses of a player who is signed up. */
export type ActiveStatus = 'enrolled' | 'waitlisted';

export interface Enrolment {
  playerId: string;
  status: EnrolmentStatus;
  /** Place in the sign-up order. Every sign-up gets a new one, so signing up again means going to the back. */
  seq: number;
  /** When the player signed up for the first time. */
  firstSignedUpAt: number;
  /** When the player signed up the last time (the sign-up `seq` belongs to). */
  signedUpAt: number;
  /** Since when the record has its current status. */
  statusSince: number;
  /**
   * True once the player has had the status `enrolled` (a place in a complete team), and for good: it survives a
   * withdrawal, a removal and a demotion to the waitlist. A player who only ever waited has a record with
   * `everEnrolled: false`.
   */
  everEnrolled: boolean;
  /** How often the player has signed up for this tournament, see MAX_SIGN_UPS. */
  signUps: number;
  /** The status the player was last told about (by the answer to their own click or by DM). */
  notified?: ActiveStatus;
  /**
   * When the player confirmed, during check-in, that they are there. Absent: not checked in. Belongs to the current
   * sign-up: signing up again starts without it.
   */
  checkedInAt?: number;
  /** Stage 4: the premade team the player signed up with. Absent for a free agent. */
  teamId?: string;
}

export interface Roster {
  enrolments: Record<string, Enrolment>;
  /** The `seq` of the next sign-up. */
  nextSeq: number;
}

export interface CapacityRules {
  teamSize: number;
  minTeams: number;
  maxTeams?: number;
}

/**
 * A player can sign up this often for one tournament. Signing up and withdrawing moves other players between the
 * list and the waitlist (and has them told about it), so it is not free; ten times is far more than anybody needs.
 */
export const MAX_SIGN_UPS = 10;

export type EnrolmentAction =
  | { type: 'enrol'; playerId: string; at: number }
  | { type: 'withdraw'; playerId: string; at: number }
  /** By the council: the player is out and cannot sign up again. */
  | { type: 'remove'; playerId: string; at: number }
  /** By the council: a removed player may sign up again (they are not signed up by this). */
  | { type: 'reinstate'; playerId: string; at: number };

export type EnrolmentOutcome =
  /** The action was applied. */
  | 'enrolled'
  | 'waitlisted'
  | 'withdrawn'
  | 'removed'
  | 'reinstated'
  /** Nothing changed: */
  | 'alreadySignedUp'
  | 'notSignedUp'
  | 'barred'
  | 'tooManySignUps'
  | 'notRemoved';

export interface EnrolmentResult {
  /** The roster after the action; the very object that was passed in when nothing changed. */
  roster: Roster;
  changed: boolean;
  outcome: EnrolmentOutcome;
  /** The record of the player the action was about, after the action. */
  enrolment: Enrolment | null;
  /** 1-based place on the waitlist, when the player is on it. */
  waitlistPosition: number | null;
  /** Other players that went from the waitlist to the list, in sign-up order. */
  promoted: string[];
  /** Other players that went from the list back to the waitlist, in sign-up order. */
  demoted: string[];
}

/** Whether the player of this record is signed up right now (on the list or on the waitlist). */
export const isActive = (enrolment: Enrolment | undefined): boolean =>
  enrolment !== undefined && (enrolment.status === 'enrolled' || enrolment.status === 'waitlisted');

/** The records of the players who are signed up, in sign-up order. */
export function activeEnrolments(roster: Roster): Enrolment[] {
  return Object.values(roster.enrolments)
    .filter((enrolment) => isActive(enrolment))
    .sort((a, b) => a.seq - b.seq || a.playerId.localeCompare(b.playerId));
}

/** The sign-ups as the core's capacity rules take them. Stage 4 groups records with the same `teamId` here. */
export function signUpsOf(roster: Roster): SignUp[] {
  return activeEnrolments(roster).map((enrolment) => ({ kind: 'player', id: enrolment.playerId }));
}

export interface RosterView {
  capacity: CapacityResult;
  /** Players with a place in a complete team, in sign-up order. */
  enrolled: Enrolment[];
  /** Everybody else who is signed up, in sign-up order. */
  waitlist: Enrolment[];
}

export function viewRoster(roster: Roster, rules: CapacityRules): RosterView {
  const capacity = computeCapacity({ signUps: signUpsOf(roster), ...rules });
  const admitted = new Set(capacity.admittedFreeAgents);
  const active = activeEnrolments(roster);
  return {
    capacity,
    enrolled: active.filter((enrolment) => admitted.has(enrolment.playerId)),
    waitlist: active.filter((enrolment) => !admitted.has(enrolment.playerId)),
  };
}

/** 1-based place of a player on the waitlist, null when they are not on it. */
export function waitlistPositionOf(roster: Roster, rules: CapacityRules, playerId: string): number | null {
  const index = viewRoster(roster, rules).waitlist.findIndex((enrolment) => enrolment.playerId === playerId);
  return index < 0 ? null : index + 1;
}

/**
 * Writes the status the capacity rules give everybody who is signed up into (copies of) their records. Returns who
 * changed sides.
 */
function settle(
  enrolments: Record<string, Enrolment>,
  nextSeq: number,
  rules: CapacityRules,
  at: number,
): { roster: Roster; promoted: string[]; demoted: string[] } {
  const roster: Roster = { enrolments, nextSeq };
  const view = viewRoster(roster, rules);
  const promoted: string[] = [];
  const demoted: string[] = [];
  const set = (list: Enrolment[], status: ActiveStatus, changed: string[]): void => {
    for (const enrolment of list) {
      if (enrolment.status === status && (status !== 'enrolled' || enrolment.everEnrolled)) continue;
      if (enrolment.status !== status) changed.push(enrolment.playerId);
      enrolments[enrolment.playerId] = {
        ...enrolment,
        status,
        statusSince: enrolment.status === status ? enrolment.statusSince : at,
        everEnrolled: enrolment.everEnrolled || status === 'enrolled',
      };
    }
  };
  set(view.enrolled, 'enrolled', promoted);
  set(view.waitlist, 'waitlisted', demoted);
  return { roster, promoted, demoted };
}

/** Applies one action. Never throws and never modifies its input. */
export function applyEnrolment(roster: Roster, action: EnrolmentAction, rules: CapacityRules): EnrolmentResult {
  const { playerId, at } = action;
  const current = roster.enrolments[playerId];
  const unchanged = (outcome: EnrolmentOutcome): EnrolmentResult => ({
    roster,
    changed: false,
    outcome,
    enrolment: current ?? null,
    waitlistPosition: current?.status === 'waitlisted' ? waitlistPositionOf(roster, rules, playerId) : null,
    promoted: [],
    demoted: [],
  });

  const enrolments = { ...roster.enrolments };
  let nextSeq = roster.nextSeq;
  let outcome: EnrolmentOutcome;

  switch (action.type) {
    case 'enrol': {
      if (current?.status === 'removed') return unchanged('barred');
      if (isActive(current)) return unchanged('alreadySignedUp');
      if ((current?.signUps ?? 0) >= MAX_SIGN_UPS) return unchanged('tooManySignUps');
      enrolments[playerId] = {
        playerId,
        // settle() decides between the list and the waitlist.
        status: 'waitlisted',
        seq: nextSeq++,
        firstSignedUpAt: current?.firstSignedUpAt ?? at,
        signedUpAt: at,
        statusSince: at,
        everEnrolled: current?.everEnrolled ?? false,
        signUps: (current?.signUps ?? 0) + 1,
        ...(current?.teamId !== undefined ? { teamId: current.teamId } : {}),
      };
      outcome = 'enrolled';
      break;
    }
    case 'withdraw': {
      if (current === undefined || !isActive(current)) return unchanged('notSignedUp');
      const { notified: _notified, ...rest } = current;
      enrolments[playerId] = { ...rest, status: 'withdrawn', statusSince: at };
      outcome = 'withdrawn';
      break;
    }
    case 'remove': {
      if (current?.status === 'removed') return unchanged('removed');
      const base: Enrolment = current ?? {
        playerId,
        status: 'removed',
        seq: -1,
        firstSignedUpAt: at,
        signedUpAt: at,
        statusSince: at,
        everEnrolled: false,
        signUps: 0,
      };
      const { notified: _notified, ...rest } = base;
      enrolments[playerId] = { ...rest, status: 'removed', statusSince: at };
      outcome = 'removed';
      break;
    }
    case 'reinstate': {
      if (current?.status !== 'removed') return unchanged('notRemoved');
      enrolments[playerId] = { ...current, status: 'withdrawn', statusSince: at };
      outcome = 'reinstated';
      break;
    }
  }

  const settled = settle(enrolments, nextSeq, rules, at);
  const enrolment = settled.roster.enrolments[playerId];
  if (outcome === 'enrolled' && enrolment.status === 'waitlisted') outcome = 'waitlisted';
  return {
    roster: settled.roster,
    changed: true,
    outcome,
    enrolment,
    waitlistPosition: enrolment.status === 'waitlisted' ? waitlistPositionOf(settled.roster, rules, playerId) : null,
    promoted: settled.promoted.filter((id) => id !== playerId),
    demoted: settled.demoted.filter((id) => id !== playerId),
  };
}

/**
 * Puts the record of a player back to what it was (the council undoes a removal): the same place in the sign-up order,
 * the same check-in. `before` null: the player had not signed up.
 */
export function restoreEnrolment(
  roster: Roster,
  playerId: string,
  before: Enrolment | null,
  rules: CapacityRules,
  at: number,
): Roster {
  const enrolments = { ...roster.enrolments };
  if (before) enrolments[playerId] = { ...before, statusSince: at };
  else delete enrolments[playerId];
  return settle(enrolments, roster.nextSeq, rules, at).roster;
}

/** The roster with `notified` set to the current status for these players (those who are signed up). */
export function markNotified(roster: Roster, playerIds: readonly string[]): Roster {
  const enrolments = { ...roster.enrolments };
  for (const playerId of playerIds) {
    const enrolment = enrolments[playerId];
    if (enrolment !== undefined && isActive(enrolment)) {
      enrolments[playerId] = { ...enrolment, notified: enrolment.status as ActiveStatus };
    }
  }
  return { ...roster, enrolments };
}

export interface PendingNotice {
  playerId: string;
  status: ActiveStatus;
  waitlistPosition: number | null;
}

/**
 * The players whose status is not the one they were last told and has been stable for `settleMs`: they are due a
 * message. Somebody who is moved to and fro within that time is told once at most, and not at all when they end
 * up where they were.
 */
export function pendingNotices(roster: Roster, rules: CapacityRules, now: number, settleMs: number): PendingNotice[] {
  const view = viewRoster(roster, rules);
  const due = (enrolment: Enrolment): boolean =>
    enrolment.notified !== enrolment.status && now - enrolment.statusSince >= settleMs;
  return [
    ...view.enrolled.filter(due).map((enrolment) => ({
      playerId: enrolment.playerId,
      status: 'enrolled' as const,
      waitlistPosition: null,
    })),
    ...view.waitlist
      .map((enrolment, index) => ({ enrolment, position: index + 1 }))
      .filter(({ enrolment }) => due(enrolment))
      .map(({ enrolment, position }) => ({
        playerId: enrolment.playerId,
        status: 'waitlisted' as const,
        waitlistPosition: position,
      })),
  ];
}
