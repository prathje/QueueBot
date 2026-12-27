/**
 * What the players decide themselves before the start, behind buttons of the status message: premade teams, the map vote and the council election. Every step
 * is answered with the player's own panel, which only they see.
 *
 * Nothing in a click is trusted but who clicked: whether something is allowed is decided from the stored tournament,
 * under the service's lock, by the pure rules of teams.ts, map_vote.ts and election.ts. A button of an old message or a made-up one can therefore
 * do nothing its sender could not do on the current panel.
 */
import { Guild, GuildMember, PermissionFlagsBits } from 'discord.js';
import type { TournamentRecord } from '../storage/types';
import { elect, stand, standDown } from './election';
import { Eligibility, ELIGIBILITY_TEXT } from './eligibility';
import { isActive, markNotified } from './enrolment';
import { mapMenus, proposeMap, voteMaps } from './map_vote';
import type { ServiceMeta } from './meta';
import { candidatePage, electionPanel, mapPanel, PLAYER_TEXT, teamNameForm, teamPanel } from './player_render';
import { capacityRulesOf, settingsOf, signUpOpen, TEXT } from './render';
import { RunSettings, runSettingsOf } from './running';
import type { ButtonAction, ButtonContext, ButtonReply } from './service';
import {
  acceptInvite,
  createTeam,
  declineInvite,
  disbandTeam,
  dismissMember,
  invite,
  leaveTeam,
  membersOf,
  revokeInvite,
  teamOfPlayer,
  TeamResult,
} from './teams';

const PLAYER_ID = /^\d{1,20}$/;

/** What was picked in a menu; null for a click on anything else (a made-up request). */
const picked = ({ interaction }: ButtonContext): string[] | null =>
  interaction.isStringSelectMenu() ? interaction.values : null;

/** Whom or what a click is about: what its button carries, or the one thing picked in a menu. */
const chosen = (context: ButtonContext): string => context.arg ?? picked(context)?.[0] ?? '';

export interface PlayerDeskHost {
  guild: Guild;
  knownMaps(teamSize: number): string[];
  now(): number;
  /** Changes the meta under the lock and shows the result on the status message. */
  change(
    tournamentId: string,
    change: (meta: ServiceMeta, record: TournamentRecord) => ServiceMeta | null,
  ): Promise<{ record: TournamentRecord; meta: ServiceMeta }>;
  read(tournamentId: string): Promise<{ record: TournamentRecord; meta: ServiceMeta } | null>;
  lookUpMember(playerId: string): Promise<GuildMember | 'gone' | 'unknown'>;
  /** Who may vote and contribute. */
  eligibility: Eligibility;
  /** The rated queue matches that takes in this tournament. */
  minimumIn(tournamentId: string): number;
  lookUpNames(playerIds: readonly string[]): Promise<Record<string, string>>;
  dmLater(playerIds: readonly string[], content: string): void;
}

type Feature = keyof Pick<RunSettings, 'premadeTeams' | 'mapVoting' | 'councilElection'>;

export class PlayerDesk {
  constructor(private readonly host: PlayerDeskHost) {}

  /** The actions by name, for the service's table: `t…` teams, `m…` maps, `e…` the election. */
  actions(): Record<string, ButtonAction> {
    const any = (run: ButtonAction['run'], form?: ButtonAction['form']): ButtonAction => ({
      anyComponent: true,
      ownPanel: true,
      run,
      ...(form ? { form } : {}),
    });
    const team = (step: (context: ButtonContext, playerId: string) => Promise<string | null>): ButtonAction =>
      any(async (context) => {
        const notice = await step(context, context.interaction.user.id);
        return this.teamPanel(context, notice);
      });
    const maps = (step: (context: ButtonContext, playerId: string) => Promise<string | null>): ButtonAction =>
      any(async (context) => this.mapPanel(context, await step(context, context.interaction.user.id)));
    const election = (step: (context: ButtonContext, playerId: string) => Promise<string | null>): ButtonAction =>
      any(async (context) => {
        const notice = await step(context, context.interaction.user.id);
        return this.electionPanel(context, notice, /^\d{1,4}$/.test(context.arg ?? '') ? Number(context.arg) : 0);
      });
    return {
      mm: maps(async () => null),
      mp: maps(async (context, playerId) => {
        const [map] = picked(context) ?? [];
        if (map === undefined) return TEXT.unknownAction;
        return this.decide(
          context,
          'mapVoting',
          (meta, record) =>
            proposeMap(meta, playerId, map, this.host.knownMaps(settingsOf(record).teamSize), context.clickedAt),
          PLAYER_TEXT.mapRefusal,
          PLAYER_TEXT.proposed(map),
          true,
        );
      }),
      mv: maps(async (context, playerId) => {
        const wanted = picked(context);
        if (!wanted) return TEXT.unknownAction;
        const change = (meta: ServiceMeta) => {
          const menus = mapMenus(meta);
          const offered =
            menus.length > 1 ? menus.find(({ from }) => String(from) === (context.arg ?? '0')) : undefined;
          return voteMaps(meta, playerId, wanted, context.clickedAt, offered?.maps);
        };
        return this.decide(
          context,
          'mapVoting',
          change,
          PLAYER_TEXT.mapRefusal,
          PLAYER_TEXT.votedMaps(wanted.length),
          wanted.length > 0,
        );
      }),
      em: election(async () => null),
      es: election((context, playerId) => {
        const change = (meta: ServiceMeta) => stand(meta, playerId, this.host.now());
        return this.decide(context, 'councilElection', change, PLAYER_TEXT.electionRefusal, PLAYER_TEXT.stands, true);
      }),
      ew: election((context, playerId) => {
        const change = (meta: ServiceMeta) => standDown(meta, playerId);
        return this.decide(context, 'councilElection', change, PLAYER_TEXT.electionRefusal, PLAYER_TEXT.standsDown);
      }),
      ev: election(async (context, playerId) => {
        const wanted = picked(context);
        if (!wanted || wanted.length > 1) return TEXT.unknownAction;
        const change = (meta: ServiceMeta) => elect(meta, playerId, wanted[0] ?? null);
        const done = wanted.length > 0 ? PLAYER_TEXT.voted : PLAYER_TEXT.votedNobody;
        return this.decide(context, 'councilElection', change, PLAYER_TEXT.electionRefusal, done, wanted.length > 0);
      }),
      tm: team(async () => null),
      // Opens the form; run() is only reached when that did not work.
      tc: any(
        async () => TEXT.failed,
        (tournamentId) => teamNameForm(tournamentId),
      ),
      tn: team(async (context, playerId) => {
        const { interaction } = context;
        if (!interaction.isModalSubmit()) return TEXT.unknownAction;
        const name = interaction.fields.getTextInputValue('name');
        return this.changeTeam(context, (meta) => createTeam(meta, playerId, name, this.host.now()), PLAYER_TEXT.made);
      }),
      ti: team((context, playerId) => this.invite(context, playerId)),
      ta: team(async (context, playerId) => {
        if (!context.interaction.member) return TEXT.notMember;
        let captain: string | null = null;
        const answer = await this.changeTeam(
          context,
          (meta, record) => {
            const wasIn = isActive(meta.enrolments[playerId]);
            const result = acceptInvite(meta, playerId, chosen(context), capacityRulesOf(record), this.host.now());
            captain = result.ok ? result.team.captain : null;
            // The answer tells them their status, as for a click on Enrol.
            return result.ok && !wasIn
              ? { ...result, meta: { ...result.meta, ...markNotified(result.meta, [playerId]) } }
              : result;
          },
          (joined) => {
            if (captain) this.host.dmLater([captain], PLAYER_TEXT.joinedDm(playerId, joined));
            return PLAYER_TEXT.joinedTeam(joined);
          },
        );
        return answer;
      }),
      td: team((context, playerId) =>
        this.changeTeam(
          context,
          (meta) => declineInvite(meta, playerId, context.arg ?? ''),
          PLAYER_TEXT.declinedInvite,
        ),
      ),
      tr: team((context, playerId) => {
        const invited = chosen(context);
        return this.changeTeam(
          context,
          (meta) => revokeInvite(meta, playerId, invited),
          () => PLAYER_TEXT.revoked(invited),
        );
      }),
      tl: team((context, playerId) =>
        this.changeTeam(context, (meta) => leaveTeam(meta, playerId), PLAYER_TEXT.leftTeam),
      ),
      tk: team((context, playerId) => {
        const member = chosen(context);
        return this.changeTeam(
          context,
          (meta) => dismissMember(meta, playerId, member),
          (from, record) => {
            this.host.dmLater([member], PLAYER_TEXT.takenOutDm(from, record.name));
            return PLAYER_TEXT.tookOut(member);
          },
        );
      }),
      tx: team((context, playerId) => {
        let others: string[] = [];
        return this.changeTeam(
          context,
          (meta) => {
            const own = teamOfPlayer(meta, playerId);
            others = own ? membersOf(meta, own.id).map((member) => member.playerId) : [];
            return disbandTeam(meta, playerId);
          },
          (from, record) => {
            this.host.dmLater(
              others.filter((other) => other !== playerId),
              PLAYER_TEXT.takenOutDm(from, record.name),
            );
            return PLAYER_TEXT.disbanded(from);
          },
        );
      }),
    };
  }

  /** Why nothing can be changed (any more), null when it can. */
  private refusal(
    { clickedAt }: ButtonContext,
    meta: ServiceMeta,
    record: TournamentRecord,
    feature: Feature,
  ): string | null {
    if (record.status !== 'active' || meta.phase === 'cancelled' || meta.phase === 'completed') {
      return TEXT.over(record.name, record.status === 'active' ? meta.phase : record.status);
    }
    if (!signUpOpen(meta, clickedAt)) return PLAYER_TEXT.closed;
    const settings = settingsOf(record);
    if (!runSettingsOf(settings)[feature]) return PLAYER_TEXT.off;
    return feature === 'premadeTeams' && settings.teamSize < 2 ? PLAYER_TEXT.off : null;
  }

  /** One change by a player, checked and stored under the lock. Returns what to tell them. */
  private async store(
    context: ButtonContext,
    feature: Feature,
    change: (meta: ServiceMeta, record: TournamentRecord) => ServiceMeta | string,
  ): Promise<{ refusal: string } | { record: TournamentRecord; meta: ServiceMeta }> {
    const found: { refusal: string | null } = { refusal: null };
    try {
      const stored = await this.host.change(context.tournamentId, (meta, record) => {
        found.refusal = this.refusal(context, meta, record, feature);
        if (found.refusal) return null;
        const next = change(meta, record);
        if (typeof next !== 'string') return next;
        found.refusal = next;
        return null;
      });
      return found.refusal === null ? stored : { refusal: found.refusal };
    } catch (error) {
      if ((error as Error).name === 'TournamentGoneError') return { refusal: TEXT.unknownTournament };
      console.error(`Could not store a change of ${context.interaction.user.id} (${context.tournamentId}):`, error);
      return { refusal: TEXT.notStored };
    }
  }

  /** One change of the maps or the election; returns what to tell the player. */
  private async decide<R extends string>(
    context: ButtonContext,
    feature: Feature,
    change: (
      meta: ServiceMeta,
      record: TournamentRecord,
    ) => { ok: true; meta: ServiceMeta } | { ok: false; refusal: R },
    refused: (refusal: R) => string,
    done: string,
    /** Only for who may vote and contribute; taking something back is for everybody. */
    restricted = false,
  ): Promise<string> {
    const asked = restricted
      ? this.host.eligibility.ask(context.interaction.user.id, this.host.minimumIn(context.tournamentId))
      : null;
    const tooNew = asked && (await asked);
    if (tooNew) return ELIGIBILITY_TEXT.refused(tooNew);
    const stored = await this.store(context, feature, (meta, record) => {
      const result = change(meta, record);
      return result.ok ? result.meta : refused(result.refusal);
    });
    return 'refusal' in stored ? stored.refusal : done;
  }

  /** The answer to a step, and what somebody needs who wants to vote. */
  private async lead(context: ButtonContext, notice: string | null): Promise<string | null> {
    const line = await this.host.eligibility.line(
      context.interaction.user.id,
      this.host.minimumIn(context.tournamentId),
    );
    return [notice, line].filter((part) => part !== null).join('\n') || null;
  }

  private async mapPanel(context: ButtonContext, notice: string | null): Promise<ButtonReply> {
    const found = await this.host.read(context.tournamentId);
    if (!found) return TEXT.unknownTournament;
    const refusal = this.refusal(context, found.meta, found.record, 'mapVoting');
    if (refusal) return refusal;
    const settings = settingsOf(found.record);
    const known = this.host.knownMaps(settings.teamSize);
    const lead = await this.lead(context, notice);
    return mapPanel(
      context.tournamentId,
      found.meta,
      context.interaction.user.id,
      known,
      runSettingsOf(settings),
      lead,
      context.clickedAt,
    );
  }

  private async electionPanel(context: ButtonContext, notice: string | null, page: number): Promise<ButtonReply> {
    const found = await this.host.read(context.tournamentId);
    if (!found) return TEXT.unknownTournament;
    const refusal = this.refusal(context, found.meta, found.record, 'councilElection');
    if (refusal) return refusal;
    const { shown } = candidatePage(found.meta, page);
    const names = new Map(Object.entries(await this.host.lookUpNames(shown)));
    const rules = runSettingsOf(settingsOf(found.record));
    const playerId = context.interaction.user.id;
    const lead = await this.lead(context, notice);
    return electionPanel(context.tournamentId, found.meta, playerId, rules, lead, names, page);
  }

  private async changeTeam(
    context: ButtonContext,
    change: (meta: ServiceMeta, record: TournamentRecord) => TeamResult,
    done: (team: Extract<TeamResult, { ok: true }>['team'], record: TournamentRecord) => string,
  ): Promise<string> {
    let team: Extract<TeamResult, { ok: true }>['team'] | null = null;
    const stored = await this.store(context, 'premadeTeams', (meta, record) => {
      const result = change(meta, record);
      team = result.ok ? result.team : null;
      return result.ok ? result.meta : PLAYER_TEXT.teamRefusal(result.refusal);
    });
    if ('refusal' in stored) return stored.refusal;
    return team ? done(team, stored.record) : TEXT.failed;
  }

  private async invite(context: ButtonContext, playerId: string): Promise<string> {
    const { interaction, tournamentId } = context;
    if (!interaction.isUserSelectMenu()) return TEXT.unknownAction;
    const [target] = interaction.values;
    if (!PLAYER_ID.test(target ?? '')) return PLAYER_TEXT.unknownPlayer;
    // Looked up first: Discord is not asked while others wait for the lock. A player without a team asks for nothing.
    const before = await this.host.read(tournamentId);
    if (!before) return TEXT.unknownTournament;
    if (teamOfPlayer(before.meta, playerId)?.captain !== playerId) return PLAYER_TEXT.teamRefusal('notCaptain');
    const member = await this.host.lookUpMember(target);
    if (member === 'gone') return PLAYER_TEXT.notInServer;
    if (member === 'unknown') return PLAYER_TEXT.unknownPlayer;
    if (member.user.bot) return PLAYER_TEXT.isBot;
    const channel = this.host.guild.channels.cache.get(before.meta.channels.weeklyChannelId);
    if (!channel?.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel)) return PLAYER_TEXT.cannotSee;

    let tell = false;
    return this.changeTeam(
      context,
      (meta, record) => {
        const result = invite(meta, playerId, target, settingsOf(record).teamSize, this.host.now());
        tell = result.tell === true;
        return result;
      },
      (team, record) => {
        if (tell) {
          const text = PLAYER_TEXT.inviteDm(playerId, team, record.name, before.meta.channels.weeklyChannelId);
          this.host.dmLater([target], text);
        }
        return PLAYER_TEXT.invited(target, tell);
      },
    );
  }

  private async teamPanel(context: ButtonContext, notice: string | null): Promise<ButtonReply> {
    const { interaction, tournamentId } = context;
    const playerId = interaction.user.id;
    const found = await this.host.read(tournamentId);
    if (!found) return TEXT.unknownTournament;
    const refusal = this.refusal(context, found.meta, found.record, 'premadeTeams');
    if (refusal) return refusal;
    const team = teamOfPlayer(found.meta, playerId);
    const others = team
      ? [...membersOf(found.meta, team.id).map((member) => member.playerId), ...Object.keys(team.invites)]
      : [];
    const names = new Map(Object.entries(await this.host.lookUpNames(others)));
    return teamPanel(tournamentId, found.meta, playerId, settingsOf(found.record).teamSize, notice, names);
  }
}
