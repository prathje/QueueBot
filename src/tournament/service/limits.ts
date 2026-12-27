/** Limits of what an administrator can ask for, shared by the slash command definitions and the service. */
/** Check-in opens this long before the advertised start ("early check-in") ... */
export const DEFAULT_CHECKIN_MINUTES = 15;
export const MAX_CHECKIN_MINUTES = 24 * 60;
/** ... and closes this long after it: then the teams are drawn and the first matches start. */
export const DEFAULT_START_GRACE_MINUTES = 5;
export const MAX_START_GRACE_MINUTES = 30;
export const MAX_TEAM_SIZE = 8;
export const MAX_NAME_LENGTH = 80;
/** A start further away than this is a typo (2062 instead of 2026). */
export const MAX_START_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;
/** /tournament_start_now: at most this many minutes from now. */
export const MAX_START_NOW_MINUTES = 120;
