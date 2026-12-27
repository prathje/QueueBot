/**
 * Premade teams before the start: who is in which, the invitations, and the pure rules that change them. No Discord, no
 * store, no clock.
 *
 * Membership is `teamId` on the sign-up records (enrolment.ts), so a player is in one team at most, and who is not
 * signed up any more is in none. The team itself only has its name, its captain and the open invitations. Capacity and
 * waitlist know nothing about teams except one thing: a team is not torn apart because the number of players does not
 * divide evenly, see `placesOf` in enrolment.ts.
 *
 * When check-in closes, the members of a team who checked in and have a place stay together. If they are fewer than
 * `teamSize`, but at least two, the draft gives them the players they miss, as far as there are enough. Everybody else
 * goes into the draft on their own.
 */
import { plainName } from '../format';
import {
  activeEnrolments,
  applyEnrolment,
  CapacityRules,
  Enrolment,
  isActive,
  resettle,
  restoreEnrolment,
} from './enrolment';
import type { ServiceMeta } from './meta';

export interface PremadeTeam {
  id: string;
  name: string;
  /** Invites, removes and disbands. When the captain leaves, the member who signed up first takes over. */
  captain: string;
  createdAt: number;
  /** Invitations that were not answered yet, by player id. */
  invites: Record<string, { by: string; at: number }>;
}

/** What somebody did with teams in this tournament. Outlives their teams, so that starting over resets no limit. */
export interface TeamRecord {
  made: number;
  /** The DMs about their invitations. (An older bot counted the invitations, which is as good.) */
  sent: number;
  /** Everybody they ever invited, and how often. An older bot wrote a word instead: once. */
  invited: Record<string, number | 'sent' | 'declined'>;
}

export interface TeamsMeta {
  teams: Record<string, PremadeTeam>;
  nextTeam: number;
  records: Record<string, TeamRecord>;
}

export const MAX_TEAM_NAME = 32;
/** Per player and tournament. */
export const MAX_TEAMS_MADE = 5;
/** Whoever says no (or is not asked any more) can be asked again, but nobody is asked without end by the same captain. */
export const MAX_INVITES_TO_ONE = 3;
/** The bot sends one player at most this many DMs about invitations per tournament; the others wait in the panel. */
export const MAX_INVITE_DMS = 5;
/** ... and so many for one captain: inviting and taking back is no way to write to the whole server. */
export const MAX_DMS_FOR_ONE = 15;

const has = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);
export const teamsOf = (meta: ServiceMeta): TeamsMeta => meta.premade ?? { teams: {}, nextTeam: 1, records: {} };
const recordOf = (teams: TeamsMeta, playerId: string): TeamRecord =>
  has(teams.records, playerId) ? teams.records[playerId] : { made: 0, sent: 0, invited: {} };

const timesInvited = (record: TeamRecord, playerId: string): number => {
  const times = has(record.invited, playerId) ? record.invited[playerId] : 0;
  return typeof times === 'number' ? times : 1;
};

export const teamById = (meta: ServiceMeta, teamId: string | undefined): PremadeTeam | null =>
  teamId !== undefined && has(teamsOf(meta).teams, teamId) ? teamsOf(meta).teams[teamId] : null;

/** The members in sign-up order. */
export const membersOf = (meta: ServiceMeta, teamId: string): Enrolment[] =>
  activeEnrolments(meta).filter((enrolment) => enrolment.teamId === teamId);

export function teamOfPlayer(meta: ServiceMeta, playerId: string): PremadeTeam | null {
  const enrolment = has(meta.enrolments, playerId) ? meta.enrolments[playerId] : undefined;
  return isActive(enrolment) ? teamById(meta, enrolment?.teamId) : null;
}

export const allTeams = (meta: ServiceMeta): PremadeTeam[] =>
  Object.values(teamsOf(meta).teams).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));

/** The open invitations of a player, newest first. */
export const invitationsOf = (meta: ServiceMeta, playerId: string): PremadeTeam[] =>
  allTeams(meta)
    .filter((team) => has(team.invites, playerId))
    .sort((a, b) => b.invites[playerId].at - a.invites[playerId].at);

/**
 * Brings teams and sign-ups in line after any change of either: who is not signed up (or whose team is gone) is in no
 * team, a team without members is gone, one whose captain left gets another. Returns the same object when nothing is
 * out of line.
 */
export function settleTeams(meta: ServiceMeta): ServiceMeta {
  if (!meta.premade) return meta;
  const { premade } = meta;
  const loose = Object.values(meta.enrolments).filter(
    (enrolment) => enrolment.teamId !== undefined && (!isActive(enrolment) || !has(premade.teams, enrolment.teamId)),
  );
  const enrolments = { ...meta.enrolments };
  for (const { teamId: _teamId, ...rest } of loose) enrolments[rest.playerId] = rest;
  const next: ServiceMeta = { ...meta, enrolments };
  const teams: Record<string, PremadeTeam> = {};
  let changed = loose.length > 0;
  for (const team of Object.values(premade.teams)) {
    const members = membersOf(next, team.id).map((member) => member.playerId);
    if (members.length === 0) changed = true;
    else if (members.includes(team.captain)) teams[team.id] = team;
    else {
      teams[team.id] = { ...team, captain: members[0] };
      changed = true;
    }
  }
  return changed ? { ...next, premade: { ...premade, teams } } : meta;
}

const withTeam = (meta: ServiceMeta, team: PremadeTeam): ServiceMeta => {
  const current = teamsOf(meta);
  return { ...meta, premade: { ...current, teams: { ...current.teams, [team.id]: team } } };
};
const withRecord = (meta: ServiceMeta, playerId: string, record: TeamRecord): ServiceMeta => {
  const current = teamsOf(meta);
  return { ...meta, premade: { ...current, records: { ...current.records, [playerId]: record } } };
};
const joined = (meta: ServiceMeta, playerId: string, teamId: string): ServiceMeta => ({
  ...meta,
  enrolments: { ...meta.enrolments, [playerId]: { ...meta.enrolments[playerId], teamId } },
});
/** Players leave the teams they are in. */
export const takeOut = (meta: ServiceMeta, playerIds: readonly string[]): ServiceMeta => {
  const enrolments = { ...meta.enrolments };
  for (const playerId of playerIds) {
    const { teamId: _teamId, ...rest } = enrolments[playerId];
    enrolments[playerId] = rest;
  }
  return settleTeams({ ...meta, enrolments });
};

/** A team that ended by no fault of its captain does not count for how many they may make: `by` -1, and 1 to count it again. */
export function refundTeam(meta: ServiceMeta, captainId: string, by: 1 | -1): ServiceMeta {
  const record = recordOf(teamsOf(meta), captainId);
  return withRecord(meta, captainId, { ...record, made: Math.max(0, record.made + by) });
}

export type TeamRefusal =
  | 'notEnrolled'
  | 'inTeam'
  | 'noTeam'
  | 'notCaptain'
  | 'badName'
  | 'nameTaken'
  | 'tooManyTeams'
  | 'tooManyInvitations'
  | 'tooOften'
  | 'self'
  | 'barred'
  | 'alreadyMember'
  | 'alreadyInvited'
  | 'notInvited'
  | 'full'
  | 'noRoom'
  | 'tooManySignUps'
  | 'notMember';
export type TeamResult = { ok: true; meta: ServiceMeta; team: PremadeTeam } | { ok: false; refusal: TeamRefusal };
const refuse = (refusal: TeamRefusal): TeamResult => ({ ok: false, refusal });

/** A team name as it is stored: visible, on one line, without tricks. Null when it is none, or too long. */
export function teamNameFrom(typed: string): string | null {
  const name = plainName(typed, MAX_TEAM_NAME + 1);
  if (!/[\p{L}\p{N}]/u.test(name) || Array.from(name).length > MAX_TEAM_NAME) return null;
  return name;
}
/** The names of the teams, and of those the council dissolved: nobody makes such a team again under its name. */
function namesInUse(meta: ServiceMeta): string[] {
  const dissolved = (meta.council?.actions ?? []).flatMap(({ type, effect, undoneBy }) =>
    type === 'effect' && !undoneBy && effect?.kind === 'teamDissolved' ? [effect.team.name] : [],
  );
  return [...Object.values(teamsOf(meta).teams).map((team) => team.name), ...dissolved].map(sameName);
}

/** The name with a number behind it if another team has it by now ("Night Shift (2)"). */
function freeName(meta: ServiceMeta, team: PremadeTeam): string {
  const taken = Object.values(teamsOf(meta).teams)
    .filter((other) => other.id !== team.id)
    .map((other) => sameName(other.name));
  let { name } = team;
  for (let n = 2; taken.includes(sameName(name)); n++) {
    const suffix = ` (${n})`;
    name = `${Array.from(team.name)
      .slice(0, MAX_TEAM_NAME - suffix.length)
      .join('')
      .trimEnd()}${suffix}`;
  }
  return name;
}
const sameName = (name: string): string => name.normalize('NFKC').toLowerCase().replace(/\s/g, '');

export function createTeam(meta: ServiceMeta, playerId: string, typed: string, at: number): TeamResult {
  if (!has(meta.enrolments, playerId) || !isActive(meta.enrolments[playerId])) return refuse('notEnrolled');
  if (teamOfPlayer(meta, playerId)) return refuse('inTeam');
  const current = teamsOf(meta);
  const record = recordOf(current, playerId);
  if (record.made >= MAX_TEAMS_MADE) return refuse('tooManyTeams');
  const name = teamNameFrom(typed);
  if (!name) return refuse('badName');
  if (namesInUse(meta).includes(sameName(name))) return refuse('nameTaken');
  const team: PremadeTeam = { id: `p${current.nextTeam}`, name, captain: playerId, createdAt: at, invites: {} };
  let next = withRecord(meta, playerId, { ...record, made: record.made + 1 });
  next = withTeam({ ...next, premade: { ...teamsOf(next), nextTeam: current.nextTeam + 1 } }, team);
  return { ok: true, meta: joined(next, playerId, team.id), team };
}

/** `tell`: whether the invited player should hear of it by DM. */
export function invite(
  meta: ServiceMeta,
  captainId: string,
  playerId: string,
  teamSize: number,
  at: number,
): TeamResult & { tell?: boolean } {
  const team = teamOfPlayer(meta, captainId);
  if (!team) return refuse('noTeam');
  if (team.captain !== captainId) return refuse('notCaptain');
  if (playerId === captainId) return refuse('self');
  const target = has(meta.enrolments, playerId) ? meta.enrolments[playerId] : undefined;
  if (target?.status === 'removed') return refuse('barred');
  if (isActive(target) && target?.teamId === team.id) return refuse('alreadyMember');
  if (membersOf(meta, team.id).length >= teamSize) return refuse('full');
  if (has(team.invites, playerId)) return refuse('alreadyInvited');
  const { records } = teamsOf(meta);
  const record = recordOf(teamsOf(meta), captainId);
  const before = timesInvited(record, playerId);
  if (before >= MAX_INVITES_TO_ONE) return refuse('tooOften');
  if (Object.keys(team.invites).length >= teamSize) return refuse('tooManyInvitations');
  const heard = Object.values(records).reduce((sum, other) => sum + timesInvited(other, playerId), 0);
  const tell = heard < MAX_INVITE_DMS && record.sent < MAX_DMS_FOR_ONE;
  const invited: PremadeTeam = { ...team, invites: { ...team.invites, [playerId]: { by: captainId, at } } };
  const next = withRecord(withTeam(meta, invited), captainId, {
    ...record,
    sent: record.sent + (tell ? 1 : 0),
    invited: { ...record.invited, [playerId]: before + 1 },
  });
  return { ok: true, meta: next, team: invited, tell };
}

const withoutInvite = (team: PremadeTeam, playerId: string): PremadeTeam => {
  const { [playerId]: _invite, ...invites } = team.invites;
  return { ...team, invites };
};

/** Takes the invitation; who is not signed up is, provided the tournament has a place for them. */
export function acceptInvite(
  meta: ServiceMeta,
  playerId: string,
  teamId: string,
  rules: CapacityRules,
  at: number,
): TeamResult {
  const team = teamById(meta, teamId);
  if (!team || !has(team.invites, playerId)) return refuse('notInvited');
  if (teamOfPlayer(meta, playerId)) return refuse('inTeam');
  if (membersOf(meta, teamId).length >= rules.teamSize) return refuse('full');
  let next = meta;
  if (!isActive(meta.enrolments[playerId])) {
    const places = rules.maxTeams === undefined ? Infinity : rules.maxTeams * rules.teamSize;
    if (activeEnrolments(meta).length >= places) return refuse('noRoom');
    const enrolled = applyEnrolment(meta, { type: 'enrol', playerId, at }, rules);
    if (!enrolled.changed) return refuse(enrolled.outcome === 'barred' ? 'barred' : 'tooManySignUps');
    next = { ...meta, enrolments: enrolled.roster.enrolments, nextSeq: enrolled.roster.nextSeq };
  }
  next = resettle(joined(withTeam(next, withoutInvite(team, playerId)), playerId, teamId), rules, at);
  return { ok: true, meta: next, team: teamsOf(next).teams[teamId] };
}

export function declineInvite(meta: ServiceMeta, playerId: string, teamId: string): TeamResult {
  const team = teamById(meta, teamId);
  if (!team || !has(team.invites, playerId)) return refuse('notInvited');
  return { ok: true, meta: withTeam(meta, withoutInvite(team, playerId)), team };
}

/** The captain takes an invitation back that was not answered yet, whoever was captain when it was sent. */
export function revokeInvite(meta: ServiceMeta, captainId: string, playerId: string): TeamResult {
  const team = teamOfPlayer(meta, captainId);
  if (!team) return refuse('noTeam');
  if (team.captain !== captainId) return refuse('notCaptain');
  if (!has(team.invites, playerId)) return refuse('notInvited');
  return { ok: true, meta: withTeam(meta, withoutInvite(team, playerId)), team };
}

/** The player stays signed up, on their own. */
export function leaveTeam(meta: ServiceMeta, playerId: string): TeamResult {
  const team = teamOfPlayer(meta, playerId);
  return team ? { ok: true, meta: takeOut(meta, [playerId]), team } : refuse('noTeam');
}

/** The captain takes somebody out, e.g. who does not check in. */
export function dismissMember(meta: ServiceMeta, captainId: string, playerId: string): TeamResult {
  const team = teamOfPlayer(meta, captainId);
  if (!team) return refuse('noTeam');
  if (team.captain !== captainId) return refuse('notCaptain');
  if (playerId === captainId || teamOfPlayer(meta, playerId)?.id !== team.id) return refuse('notMember');
  return { ok: true, meta: takeOut(meta, [playerId]), team };
}

export function disbandTeam(meta: ServiceMeta, captainId: string): TeamResult {
  const team = teamOfPlayer(meta, captainId);
  if (!team) return refuse('noTeam');
  if (team.captain !== captainId) return refuse('notCaptain');
  return { ok: true, meta: dissolveTeam(meta, team.id) as ServiceMeta, team };
}

/** All members are on their own again. Null: there is no such team. */
export function dissolveTeam(meta: ServiceMeta, teamId: string): ServiceMeta | null {
  if (!teamById(meta, teamId)) return null;
  return takeOut(
    meta,
    membersOf(meta, teamId).map((member) => member.playerId),
  );
}

/**
 * Puts a team back as it was (with another name if that is taken by now): those of its members who are signed up and in
 * no other team, as far as there is room. Null when nobody is left to be in it.
 */
export function restoreTeam(
  meta: ServiceMeta,
  team: PremadeTeam,
  members: readonly string[],
  teamSize: number,
): ServiceMeta | null {
  let next = teamById(meta, team.id) ? meta : withTeam(meta, { ...team, name: freeName(meta, team) });
  let back = 0;
  for (const playerId of members) {
    const enrolment = has(next.enrolments, playerId) ? next.enrolments[playerId] : undefined;
    if (!isActive(enrolment) || enrolment?.teamId === team.id) continue;
    if (enrolment?.teamId !== undefined && teamById(next, enrolment.teamId)) continue;
    if (membersOf(next, team.id).length >= teamSize) break;
    next = joined(next, playerId, team.id);
    back++;
  }
  if (back === 0) return null;
  const captainBack = members.includes(team.captain) && teamOfPlayer(next, team.captain)?.id === team.id;
  if (captainBack) next = withTeam(next, { ...teamsOf(next).teams[team.id], captain: team.captain });
  return settleTeams(next);
}

/** `restoreEnrolment` (the council undoes a removal) with the team the player was in, if it still has room. */
export function restoreWithTeam(
  meta: ServiceMeta,
  playerId: string,
  before: Enrolment | null,
  team: PremadeTeam | undefined,
  rules: CapacityRules,
  at: number,
): ServiceMeta {
  const { teamId: _teamId, ...plain } = before ?? ({} as Partial<Enrolment>);
  const roster = restoreEnrolment(meta, playerId, before && (plain as Enrolment), rules, at);
  const next = { ...meta, enrolments: roster.enrolments, nextSeq: roster.nextSeq };
  return (team && restoreTeam(next, team, [playerId], rules.teamSize)) ?? settleTeams(next);
}
