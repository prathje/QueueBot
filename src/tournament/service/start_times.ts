/** Moving the start of a tournament, as the council can. Pure. */
import { checkinState, withCheckinState } from './check_ins';
import { activeEnrolments } from './enrolment';
import { closesAt, graceMinutesOf, ServiceMeta, StartTimes } from './meta';
import { decideAgain } from './team_size';

const MINUTE = 60_000;
/** Who gets their start back, or a tournament that goes on, has at least this long to check in. */
export const MIN_NOTICE_MINUTES = 10;

export const startTimesOf = (meta: ServiceMeta): StartTimes => ({
  startAt: meta.startAt,
  checkinOpensAt: meta.checkinOpensAt,
  checkinMinutes: meta.checkinMinutes,
});

/** Before the teams are drawn, which is a little after the advertised start: see closesAt. */
export const beforeStart = (meta: ServiceMeta, now: number): boolean =>
  (meta.phase === 'registration' || meta.phase === 'checkin') && now < closesAt(meta);

/** The state of the check-in (check_ins.ts) of each signed-up player who has one. */
export const checkinsOf = (meta: ServiceMeta): Record<string, number> =>
  Object.fromEntries(
    activeEnrolments(meta).flatMap((enrolment) => {
      const state = checkinState(enrolment);
      return state !== 0 ? [[enrolment.playerId, state]] : [];
    }),
  );

/** The check-ins of those who are signed up and have none. */
export function withCheckins(meta: ServiceMeta, checkins: Record<string, number>): ServiceMeta {
  const enrolments = { ...meta.enrolments };
  for (const enrolment of activeEnrolments(meta)) {
    const { playerId } = enrolment;
    if (checkinState(enrolment) !== 0 || !Object.prototype.hasOwnProperty.call(checkins, playerId)) continue;
    enrolments[playerId] = withCheckinState(enrolment, checkins[playerId]);
  }
  return { ...meta, enrolments };
}

function withoutCheckins(meta: ServiceMeta): ServiceMeta {
  const { checkin: _checkin, ...rest } = meta;
  const enrolments = Object.fromEntries(
    Object.entries(meta.enrolments).map(([playerId, enrolment]) => [playerId, withCheckinState(enrolment, 0)]),
  );
  const { mapVote } = meta;
  const size = meta.size ? { size: decideAgain(meta).size } : {};
  const reopened = meta.phase === 'checkin' && mapVote ? { mapVote: { ...mapVote, votes: {} } } : {};
  return { ...rest, ...reopened, ...size, enrolments };
}

/**
 * The meta with another start. Check-in that is open stays open unless it would open later than now again: then nobody
 * is checked in any more, maps can be proposed again, and the votes for them are gone (voting is part of
 * check-in). A time that has passed becomes one with a last chance to check in.
 */
export function moveStart(meta: ServiceMeta, to: StartTimes, now: number): ServiceMeta {
  const late = to.startAt <= now;
  const startAt = late ? now + MIN_NOTICE_MINUTES * MINUTE : to.startAt;
  const open = to.checkinOpensAt <= now || late;
  const checkinOpensAt = open ? Math.min(to.checkinOpensAt, now) : to.checkinOpensAt;
  const { checkin: _announced, ...announcements } = meta.announcements;
  return {
    ...(open ? meta : withoutCheckins(meta)),
    startAt,
    timesSetAt: now,
    checkinOpensAt,
    checkinMinutes: Math.max(0, Math.round((startAt - checkinOpensAt) / MINUTE)),
    phase: open ? 'checkin' : 'registration',
    checkinNotified: open,
    // The council decided on this time: it is not postponed again for being short of check-in.
    ...(open
      ? {
          checkin: {
            ...(meta.phase === 'checkin' && meta.checkin ? meta.checkin : { openedAt: now, seenAt: now, downMs: 0 }),
            shortenedTo: Math.max(1, Math.round((startAt - now) / MINUTE) + graceMinutesOf(meta)),
          },
        }
      : { announcements }),
  };
}

/** The least time between a decision about when check-in closes and that moment. */
export const MIN_LEFT_MS = MINUTE;

/** The grace that comes as close to `wanted` as is still possible: check-in never closes at once. */
export const graceFrom = (meta: ServiceMeta, wanted: number, now: number): number =>
  Math.max(wanted, Math.ceil((now + MIN_LEFT_MS - meta.startAt) / MINUTE), 0);

/** The meta with check-in that closes this long after the start. Decided on purpose: that is no lack of check-in. */
export function withGrace(meta: ServiceMeta, minutes: number, now: number): ServiceMeta {
  const next: ServiceMeta = { ...meta, graceMinutes: minutes };
  if (meta.phase !== 'checkin' || !meta.checkin || minutes >= graceMinutesOf(meta)) return next;
  const left = Math.max(1, Math.round((closesAt(next) - meta.checkin.openedAt) / MINUTE));
  return {
    ...next,
    checkin: { ...meta.checkin, shortenedTo: Math.min(left, meta.checkin.shortenedTo ?? Infinity) },
  };
}
