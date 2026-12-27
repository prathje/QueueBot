/**
 * The council's desk of one gamemode: the console message in the council channel, the menus behind its buttons, the
 * audit log of posts with their Undo buttons, and the note when somebody joins or leaves the council.
 *
 * A flow (one opened menu) lives in memory only, belongs to whoever opened it, and changes nothing until it is
 * confirmed; after a restart its buttons answer that it has expired. A confirmed decision is computed again from the
 * tournament as it is at that moment, inside the lock, and carried out only if it is still the one that was shown:
 * that is what makes a double click, and two council members deciding the same thing, one decision.
 *
 * The audit log is derived: the core's log (and the meta, for the few decisions the core does not know) says what was
 * decided and undone; `sync()` posts what has no post yet and brings the others in line. It runs outside the lock,
 * after every decision and with every tick, and repeats what failed. So a post that is lost or deleted costs nothing
 * but the post: /tournament_log and /tournament_undo work from the same data.
 */
import {
  ActionRowBuilder,
  AuditLogEvent,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  Guild,
  GuildMember,
  Message,
  ModalBuilder,
  ModalSubmitInteraction,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
  UserSelectMenuInteraction,
  TextChannel,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import { randomBytes } from 'node:crypto';
import type { MatchExtraAccess } from '../../services/match_handler';
import { inlineName, plainName } from '../format';
import { replay } from '../reducer';
import type { TournamentStore } from '../storage/types';
import type { TournamentEvent, TournamentState } from '../types';
import { bundle, EventBatch, loadLog } from './core_log';
import {
  auditText,
  Decision,
  decisionsOf,
  findDecision,
  logPage,
  markedText,
  renderConsole,
  UNDONE_MARK,
  undoRow,
} from './council_render';
import { allDecisionsOf, FlowContext, outsidersOf, pageOf, Proposal, Screen, screenOf } from './council_screens';
import { cycleDecisions } from './cycle_decisions';
import type { CycleData } from './cycle_data';
import { activeEnrolments } from './enrolment';
import { buttonId } from './ids';
import { CouncilMeta, parseMeta, ServiceMeta, toStoredMeta } from './meta';
import { customIdsOf, OwnPosts } from './own_posts';
import type { LiveMatch } from './ports';
import { capacityRulesOf, TEXT } from './render';
import type { PlaceProposal, RunnerSnapshot } from './runner';
import { PostRecord, seatActionsOf, seatsOf, withSeatAction } from './seat_record';
import { isGone } from './status_message';
import type { SizeChoice } from './team_size';
import { testPlayerName } from '../../utils/test_players';
import { withTimeout } from '../../utils/timeout';
import { withAction } from './undo';
import { linesInParts, safeCut, wholeLines } from '../../utils/text';

/** A menu that was not touched for this long has expired. */
export const FLOW_TTL_MS = 15 * 60 * 1000;
/** So many menus one person has open at most; their oldest go first, never those of somebody else. */
const MAX_FLOWS_EACH = 10;
/** A post that keeps failing is tried again with every sync, but only every so often mentioned in the log of the bot. */
const LOG_EVERY = 20;
/** Posts sent in one go at most; the rest follows with the next sync. */
const POSTS_AT_ONCE = 10;
/** A change of the council channel this long ago can still be the reason for what the diff found. */
const AUDIT_WINDOW_MS = 10 * 60 * 1000;
const FORCE_MS = 20 * 1000;
/**
 * A request of a sync that takes longer is given up and repeated with the next one: the audit log must not end because
 * one answer never comes. Longer than discord.js itself waits for an answer, so nothing is posted twice.
 */
const REQUEST_MS = 60 * 1000;
const STOP_MS = 10 * 1000;

export type CouncilInteraction =
  | ButtonInteraction
  | StringSelectMenuInteraction
  | UserSelectMenuInteraction
  | ModalSubmitInteraction;
type Row = ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>;
export type Panel = string | { content: string; components: Row[] };

export const NOT_COUNCIL = 'You are not in the council (any more).';

/** Who clicked. discord.js keeps the member current, so what they may do can be asked again later. */
export const memberOf = (guild: Guild, interaction: CouncilInteraction): GuildMember | null =>
  interaction.member && 'displayName' in interaction.member
    ? interaction.member
    : (guild.members.cache.get(interaction.user.id) ?? null);

/** Nothing was changed; the message says why. */
export class RefusedError extends Error {}

/** What carries a decision out inside the lock. Throws RefusedError when it is not possible after all. */
export interface LogDecision {
  tournamentId: string;
  /** The events for this state; runs again on a fresh one when somebody else was faster. */
  change(state: TournamentState): TournamentEvent[];
  by: string;
  reason?: string;
  /** Only a detail of a result: while it leaves the final ranking as it is, a tournament that is over stays over. */
  detail?: boolean;
}

export interface MetaDecision {
  tournamentId: string;
  change(meta: ServiceMeta): ServiceMeta;
  /** It still matters when the tournament is over. */
  whenOver: boolean;
}

export interface DeskHost {
  guild: Guild;
  store: TournamentStore;
  now(): number;
  channel(): TextChannel | null;
  own: OwnPosts;
  /** The data of the gamemode as it is stored: the poll and the seats of the council. */
  readCycle(): Promise<CycleData>;
  /** Changes it under the lock; null: no change. */
  changeCycle(change: (data: CycleData) => CycleData | null): Promise<CycleData>;
  /** The same for a decision about a seat, which takes effect right away. */
  decideAboutSeats(change: (data: CycleData) => CycleData): Promise<void>;
  access(): MatchExtraAccess[];
  /** Whether this member is in the council at this moment. */
  mayDecide(member: GuildMember | null): boolean;
  lookUpNames(playerIds: readonly string[]): Promise<Record<string, string>>;
  /** The team sizes a tournament can be converted to. */
  sizes(): SizeChoice[];
  undecidedMatches(tournamentId: string): FlowContext['live'];
  undecidedMatch(matchId: string): LiveMatch | null;
  /** Why somebody forces a result (for the council) and what everybody may read; it goes into the log with the result. */
  noteForced(matchId: string, by: string, note: { reason?: string; publicNote?: string }): void;
  /** Changes the meta under the lock. */
  change(tournamentId: string, change: (meta: ServiceMeta) => ServiceMeta | null): Promise<RunnerSnapshot>;
  /** Both run under the lock, store the decision and bring matches, messages and players in line with it. */
  decideInLog(decision: LogDecision): Promise<void>;
  decideInMeta(decision: MetaDecision): Promise<void>;
  cancel(input: {
    by: string;
    reason: string;
    allowed: () => boolean;
  }): Promise<{ ok: true } | { ok: false; error: string }>;
  detached<T>(start: () => T): T;
}

interface Flow {
  token: string;
  userId: string;
  tournamentId: string;
  path: string[];
  page: number;
  /** Counts what was shown: a click on anything but the newest is refused. */
  revision: number;
  screen: Screen | null;
  /** The length of the log and the number of actions when the screen was shown. */
  seen: { events: number; actions: number; seats: string | undefined };
  /** The state of a confirm step: it is being carried out, or done. */
  state: 'open' | 'busy' | 'done';
  touchedAt: number;
  /** Who clicked last, for asking again whether they are in the council when it is their turn. */
  member: GuildMember | null;
  /** The step that is being taken, or was taken last: what the menu shows then. A second click gets the same. */
  taken: Promise<Panel> | null;
}

/** The longest answer; Discord takes 2000 characters. */
const MAX_ANSWER = 1990;
const TOO_LATE = 'The match was decided a moment ago.';
const EXPIRED =
  'This menu has expired (it was left open too long, or the bot was restarted). Nothing was changed. Open it again from ' +
  'the console.';
export const CONSOLE_ROOTS = [
  'games',
  'people',
  'settings',
  'pause',
  'resume',
  'postpone',
  'size',
  'cancel',
  'warnings',
  'votes',
];

/** The buttons that propose a standby player for a place: `<team>..<in>`, or `.<out>.<in>` for replacing somebody. */
export const PLACE_ACTION = 'c_place';
/** Discord: five rows of five buttons; one row is for Undo. */
const MAX_PLACE_BUTTONS = 20;

/** What `request` calls the sync of the decisions that belong to the gamemode. */
const CYCLE = 'cycle';
const lastSeatAction = (data: CycleData): string | undefined => seatActionsOf(data).slice(-1)[0]?.id;

/** A decision and the post about it. */
interface PostEntry {
  key: string;
  decision: Decision;
  known: PostRecord | undefined;
  /** Whether it gets a post if it has none. */
  wanted: boolean;
  row: Row | null;
}

const answer = <T>(request: Promise<T>): Promise<T> => withTimeout(request, REQUEST_MS, 'a request to Discord');

export class CouncilDesk {
  private readonly flows = new Map<string, Flow>();
  /** The running sync, and whether another one was asked for meanwhile. */
  private syncing: Promise<void> | null = null;
  private again = new Set<string>();
  private stopped = false;
  /** The tournaments whose last sync did not get everything done: it has to be repeated. */
  private readonly behind = new Set<string>();
  /** The length of the log at the last sync that got everything done. */
  private readonly synced = new Map<string, number>();

  /** What is posted but not stored yet: by tournament (or gamemode) and decision. */
  private readonly posted = new Map<string, { id: string | null; undone?: boolean }>();
  private readonly attempts = new Map<string, number>();
  private readonly unsavedConsole = new Map<string, string>();
  private readonly shownConsole = new Map<string, string>();
  private readonly goneConsoles = new Set<string>();
  /** The members of the council as last posted, while that is not stored. */
  private readonly unsavedMembers = new Map<string, string[]>();
  private readonly voiceAlerted = new Set<string>();

  constructor(private readonly host: DeskHost) {}

  // --- flows --------------------------------------------------------------------------------------------------------

  private open(userId: string, tournamentId: string, path: string[]): Flow {
    const now = this.host.now();
    for (const [token, flow] of this.flows) {
      if (now - flow.touchedAt > FLOW_TTL_MS) this.flows.delete(token);
    }
    const own = [...this.flows.values()].filter((flow) => flow.userId === userId);
    for (const flow of own.slice(0, Math.max(0, own.length - MAX_FLOWS_EACH + 1))) this.flows.delete(flow.token);
    const flow: Flow = {
      token: randomBytes(8).toString('hex'),
      userId,
      tournamentId,
      path,
      page: 0,
      revision: 0,
      screen: null,
      seen: { events: 0, actions: 0, seats: undefined },
      state: 'open',
      touchedAt: now,
      member: null,
      taken: null,
    };
    this.flows.set(flow.token, flow);
    return flow;
  }

  /**
   * The flow a custom id belongs to, if it is this user's, about this tournament, and has not expired. `stale`: it was
   * clicked on something the menu has shown before (a double click, as a rule).
   */
  private flowOf(
    userId: string,
    tournamentId: string,
    arg: string | undefined,
  ): { flow: Flow; step: string; stale: boolean } | null {
    const [token, step, revision] = (arg ?? '').split(':');
    const flow = this.flows.get(token);
    if (!flow || flow.userId !== userId || flow.tournamentId !== tournamentId) return null;
    if (this.host.now() - flow.touchedAt > FLOW_TTL_MS || !/^\d{1,6}$/.test(revision ?? '')) return null;
    if (Number(revision) > flow.revision) return null;
    return { flow, step: step ?? '', stale: Number(revision) !== flow.revision };
  }

  /** Whether the click comes from the menu it belongs to, which is then edited instead of answered. */
  owns(userId: string, tournamentId: string, arg: string | undefined): boolean {
    return this.flowOf(userId, tournamentId, arg) !== null;
  }

  /**
   * The form a click opens, null when it opens none. Discord wants a form as the very first answer, so this works from
   * memory only; everything is checked again when the form is sent.
   */
  modalFor(userId: string, tournamentId: string, arg: string | undefined): ModalBuilder | null {
    const found = this.flowOf(userId, tournamentId, arg);
    if (!found || found.stale || found.flow.state !== 'open') return null;
    const { flow, step } = found;
    const { screen } = flow;
    const field = (id: string, label: string, max: number, required: boolean): TextInputBuilder =>
      new TextInputBuilder()
        .setCustomId(id)
        .setLabel(label.slice(0, 45))
        .setStyle(TextInputStyle.Short)
        .setMaxLength(max)
        .setRequired(required);
    const modal = (title: string, ...fields: TextInputBuilder[]): ModalBuilder =>
      new ModalBuilder()
        .setCustomId(this.stepId(flow, 'form'))
        .setTitle(title.slice(0, 45))
        .addComponents(...fields.map((input) => new ActionRowBuilder<TextInputBuilder>().addComponents(input)));
    if (step === 'value' && screen?.kind === 'input') {
      const input = field('value', screen.label, screen.max, !screen.hint?.startsWith('empty:'));
      if (screen.hint) input.setPlaceholder(screen.hint.slice(0, 100));
      return modal('New value', input);
    }
    if (step === 'why' && screen?.kind === 'confirm') {
      const { needsReason, execute } = screen.proposal;
      return modal(
        'Confirm',
        field('reason', needsReason ?? 'Reason (for the council)', 300, needsReason !== undefined),
        ...(execute.kind === 'cancel' ? [] : [field('note', 'Public note (everybody can read this)', 200, false)]),
      );
    }
    return null;
  }

  private stepId(flow: Flow, step: string): string {
    return buttonId(flow.tournamentId, 'cf', `${flow.token}:${step}:${flow.revision}`);
  }

  /** A button of the console. */
  async start(userId: string, tournamentId: string, root: string): Promise<Panel> {
    if (!CONSOLE_ROOTS.includes(root)) return TEXT.unknownAction;
    return this.begin(this.open(userId, tournamentId, [root]));
  }

  /** An Undo button, or /tournament_undo. */
  async startUndo(userId: string, tournamentId: string, id: string | undefined): Promise<Panel> {
    return this.begin(this.open(userId, tournamentId, ['undo', (id ?? '').trim().slice(0, 20)]));
  }

  /**
   * A button under a message about a team that is short of a player: opens the console where the decision is confirmed.
   * Whether it is still possible is decided there, as with every other step of a menu.
   */
  async startPlace(userId: string, tournamentId: string, arg: string | undefined): Promise<Panel> {
    const [team = '', out = '', substitute = ''] = (arg ?? '').split('.');
    const loaded = await loadLog(this.host.store, tournamentId);
    if (!loaded) return TEXT.unknownTournament;
    const teamId = out ? loaded.state.teams.find(({ players }) => players.includes(out))?.id : team;
    if (!teamId)
      return `${testPlayerName(out) ?? `<@${inlineName(out, 20)}>`} is not in a team (any more): there is nobody to replace.`;
    const step = out ? [`p:${out}`, `sub:${substitute}`] : [`fill:${substitute}`];
    return this.begin(this.open(userId, tournamentId, ['people', teamId, ...step]));
  }

  /** The first screen of a menu. */
  private begin(flow: Flow): Promise<Panel> {
    return (flow.taken = this.show(flow));
  }

  /**
   * Something was pressed, picked or sent in an opened menu. One step at a time: the click takes the step it was made
   * for before anything is awaited, and another click on the same screen (a double click) or on one before only gets
   * what the menu shows then. So nobody goes two steps back, and no pick is applied to a screen it was not made on.
   */
  async step(interaction: CouncilInteraction, tournamentId: string, arg: string | undefined): Promise<Panel> {
    const found = this.flowOf(interaction.user.id, tournamentId, arg);
    if (!found) return EXPIRED;
    const { flow, step, stale } = found;
    if (stale || flow.state !== 'open') return (await flow.taken) ?? EXPIRED;
    flow.touchedAt = this.host.now();
    flow.member = memberOf(this.host.guild, interaction);
    flow.revision++;
    flow.taken = this.take(flow, step, interaction);
    return flow.taken;
  }

  private async take(flow: Flow, step: string, interaction: CouncilInteraction): Promise<Panel> {
    const { screen } = flow;

    if (step === 'pick' && interaction.isStringSelectMenu() && screen?.kind === 'menu') {
      const [value] = interaction.values;
      const page = /^page:(\d{1,4})$/.exec(value ?? '');
      if (page) flow.page = Number(page[1]);
      // Only what was offered.
      else if (screen.options.some((option) => option.value === value)) {
        flow.path = [...flow.path, value];
        flow.page = 0;
      } else return EXPIRED;
      return this.show(flow);
    }
    if (step === 'back') {
      if (flow.path.length > 1 && flow.path[0] !== 'undo') flow.path = flow.path.slice(0, -1);
      flow.page = 0;
      return this.show(flow);
    }
    if (step === 'close') {
      this.flows.delete(flow.token);
      return 'Closed. Nothing was changed.';
    }
    if (step === 'form' && interaction.isModalSubmit()) {
      if (screen?.kind === 'input') {
        flow.path = [...flow.path, interaction.fields.getTextInputValue('value').slice(0, 100)];
        return this.show(flow);
      }
      if (screen?.kind !== 'confirm') return EXPIRED;
      const typed = (name: string, max: number): string | undefined => {
        const value = interaction.fields.getTextInputValue(name).trim().slice(0, max);
        return /[\p{L}\p{N}\p{P}\p{S}]/u.test(plainName(value, max).replace(/^\?$/, '')) ? value : undefined;
      };
      const reason = typed('reason', 300);
      if (screen.proposal.needsReason && reason === undefined) return this.show(flow, '⚠️ A reason is needed.');
      return this.confirm(
        flow,
        screen.proposal,
        reason,
        screen.proposal.execute.kind === 'cancel' ? undefined : typed('note', 200),
      );
    }
    if (step === 'ok' && screen?.kind === 'confirm' && !screen.proposal.needsReason) {
      return this.confirm(flow, screen.proposal);
    }
    return EXPIRED;
  }

  /** The tournament as the menus see it. */
  private async contextOf(
    tournamentId: string,
    withNames: boolean,
    outsiders = false,
    seats = false,
  ): Promise<FlowContext | null> {
    const loaded = await loadLog(this.host.store, tournamentId);
    if (!loaded) return null;
    const { record, state } = loaded;
    const meta = parseMeta(record.meta);
    const cycle = await this.host.readCycle();
    const names = new Map(Object.entries(meta.run?.names ?? {}));
    if (withNames) {
      const wanted = meta.run
        ? [
            ...state.standby,
            ...state.teams.flatMap((team) => [...team.players, ...team.formerPlayers]),
            ...(outsiders ? outsidersOf({ meta, state }) : []),
            ...(seats ? (seatsOf(cycle)?.ranking ?? []) : []),
          ]
        : [
            ...activeEnrolments(meta).map((enrolment) => enrolment.playerId),
            ...Object.values(meta.enrolments)
              .filter((enrolment) => enrolment.status === 'removed')
              .map((enrolment) => enrolment.playerId),
            ...(seats ? (seatsOf(cycle)?.ranking ?? []) : []),
          ];
      const unknown = wanted.filter((playerId) => !names.get(playerId));
      if (unknown.length > 0) {
        for (const [playerId, name] of Object.entries(await this.host.lookUpNames(unknown))) names.set(playerId, name);
      }
    }
    return {
      record,
      meta,
      state,
      rules: capacityRulesOf(record),
      sizes: this.host.sizes(),
      now: this.host.now(),
      live: this.host.undecidedMatches(tournamentId),
      names,
      cycle,
    };
  }

  private async show(flow: Flow, notice?: string): Promise<Panel> {
    const ctx = await this.contextOf(
      flow.tournamentId,
      ['people', 'votes'].includes(flow.path[0]),
      flow.path[1] === 'standby',
      flow.path[0] === 'votes',
    );
    if (!ctx) return TEXT.unknownTournament;
    const screen = screenOf(ctx, flow.path);
    flow.screen = screen;
    flow.seen = {
      events: ctx.state.events.length,
      actions: ctx.meta.council?.actions?.length ?? 0,
      seats: lastSeatAction(ctx.cycle),
    };
    const button = (step: string, label: string, style = ButtonStyle.Secondary): ButtonBuilder =>
      new ButtonBuilder().setCustomId(this.stepId(flow, step)).setLabel(label).setStyle(style);
    const back = flow.path.length > 1 && flow.path[0] !== 'undo' ? [button('back', '◀ Back')] : [];
    const row = (...buttons: ButtonBuilder[]): Row =>
      new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons, ...back, button('close', 'Close'));
    const lead = notice ? `${notice}\n\n` : '';
    const reply = (content: string, ...components: Row[]): Panel => ({
      content: safeCut(`${lead}${content}`, MAX_ANSWER),
      components,
    });

    if (screen.kind === 'text') return back.length > 0 ? reply(screen.text, row()) : reply(screen.text);
    if (screen.kind === 'input') return reply(screen.text, row(button('value', screen.button, ButtonStyle.Primary)));
    if (screen.kind === 'menu') {
      const select = new StringSelectMenuBuilder()
        .setCustomId(this.stepId(flow, 'pick'))
        .setPlaceholder(screen.placeholder)
        .addOptions(
          pageOf(screen.options, flow.page).map((option) => ({
            value: option.value,
            label: option.label.slice(0, 100),
            ...(option.description ? { description: option.description.slice(0, 100) } : {}),
          })),
        );
      return reply(screen.text, new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select), row());
    }
    const { proposal } = screen;
    const style = proposal.danger ? ButtonStyle.Danger : ButtonStyle.Success;
    const head = `**Confirm:** ${proposal.title}`;
    const last = [`↩️ ${proposal.undo}`, ...(proposal.needsReason ? ['A reason is needed.'] : [])];
    // What it does may be a long list; that it can be undone, and how, is always there.
    const room = MAX_ANSWER - [lead, head, ...last].join('\n').length - 2;
    const list = proposal.lines.map((line) => `• ${line}`);
    const what = list.length > 0 ? [wholeLines(list, room, (left) => `• … +${left} more`)] : [];
    return reply(
      [head, ...what, ...last].join('\n'),
      row(
        ...(proposal.needsReason ? [] : [button('ok', 'Confirm', style)]),
        button(
          'why',
          proposal.needsReason ? 'Confirm…' : 'Confirm with a reason…',
          proposal.needsReason ? style : undefined,
        ),
      ),
    );
  }

  // --- carrying a decision out --------------------------------------------------------------------------------------

  private async confirm(flow: Flow, shown: Proposal, typed?: string, note?: string): Promise<Panel> {
    // Set before anything is awaited: a second click finds it.
    flow.state = 'busy';
    const reason = typed ?? shown.reason;
    try {
      const done = await this.carryOut(flow, shown, reason, note);
      flow.state = 'done';
      this.request(flow.tournamentId);
      return safeCut(`✅ ${shown.title}\n${done}`, MAX_ANSWER);
    } catch (error) {
      if (error instanceof RefusedError) {
        flow.state = 'done';
        return safeCut(`Nothing was changed. ${error.message}`, MAX_ANSWER);
      }
      console.error(`Could not carry out a council decision for tournament ${flow.tournamentId}:`, error);
      flow.state = 'done';
      this.request(flow.tournamentId);
      return (
        '⚠️ That may not have been saved (the storage failed). Look at the log (**Log** on the console) in a moment: ' +
        'if it is not there, please try again.'
      );
    }
  }

  /** The proposal as it is for this state; refused, with who was faster, when it is not the one that was shown. */
  private recheck(flow: Flow, shown: Proposal, ctx: FlowContext): Proposal {
    const screen = screenOf(ctx, flow.path);
    if (screen.kind === 'confirm' && screen.proposal.fingerprint === shown.fingerprint) return screen.proposal;
    const who = this.whoChanged(flow, shown, ctx);
    const now = screen.kind === 'text' ? ` ${screen.text}` : '';
    throw new RefusedError(
      who
        ? `This was decided already by ${who.by}: ${who.text}.${flow.path[0] === 'undo' ? now : ''}`
        : `The tournament has changed since this was shown.${now || ' Open the menu again to see how it is now.'}`,
    );
  }

  /** The council member whose decision made the shown one void, if it was one. */
  private whoChanged(flow: Flow, shown: Proposal, ctx: FlowContext): { by: string; text: string } | null {
    const { events } = ctx.state;
    let culprit: string | undefined;
    for (let length = flow.seen.events + 1; length <= events.length; length++) {
      const state = replay(ctx.record.config, events.slice(0, length));
      const screen = screenOf({ ...ctx, state }, flow.path);
      if (screen.kind === 'confirm' && screen.proposal.fingerprint === shown.fingerprint) continue;
      culprit = events[length - 1].id;
      break;
    }
    const later = (ctx.meta.council?.actions ?? []).slice(flow.seen.actions);
    culprit ??= later[later.length - 1]?.id;
    const lastSeat = lastSeatAction(ctx.cycle);
    if (lastSeat !== flow.seen.seats) culprit ??= lastSeat;
    const decision = culprit ? findDecision(allDecisionsOf(ctx), culprit) : undefined;
    if (!decision || !/^\d+$/.test(decision.actor)) return null;
    return { by: `<@${decision.actor}>`, text: decision.text };
  }

  /** Asked when it is their turn: their click may have waited for the lock, or their menu been open for a while. */
  private requireCouncil(flow: Flow): void {
    if (!this.host.mayDecide(flow.member)) throw new RefusedError(NOT_COUNCIL);
  }

  /** Carries a confirmed proposal out. Returns what to add to the answer. */
  private async carryOut(flow: Flow, shown: Proposal, reason?: string, note?: string): Promise<string> {
    const { tournamentId, userId } = flow;
    const ctx = await this.contextOf(tournamentId, false);
    if (!ctx) throw new RefusedError(TEXT.unknownTournament);
    const { execute } = this.recheck(flow, shown, ctx);
    const posted = 'It is posted in this channel with an **Undo** button.';

    if (execute.kind === 'force') {
      // Not under the lock: ending a match takes as long as Discord takes. The match itself is the judge of who is
      // first; its result reaches the log like any other.
      const match = this.host.undecidedMatch(execute.matchId);
      this.requireCouncil(flow);
      // The reason is for the council alone: the match, which tells its players, does not get it.
      if (note || reason) this.host.noteForced(execute.matchId, userId, { reason, publicNote: note });
      const forced = match
        ? await withTimeout(match.forceResult(execute.team, undefined, userId), FORCE_MS, 'setting the result').catch(
            (error) => {
              // The result stands as soon as the match has it; what is slow is telling everybody.
              if (match.getMatch().outcome !== 'completed') throw error;
              return true;
            },
          )
        : false;
      if (!forced) throw new RefusedError(TOO_LATE);
      return posted;
    }
    if (execute.kind === 'restart') {
      const match = this.host.undecidedMatch(execute.matchId);
      const decided = (): boolean => !match || ['completed', 'cancelled'].includes(match.getState());
      const at = this.host.now();
      const recorded = await this.host.change(tournamentId, (meta) => {
        this.requireCouncil(flow);
        if (decided()) throw new RefusedError(TOO_LATE);
        return withAction(meta, {
          at,
          by: userId,
          type: 'restarted',
          title: execute.title,
          ...(reason ? { reason } : {}),
          ...(note ? { publicNote: note } : {}),
        });
      });
      if (match)
        await withTimeout(match.forceCancel('The council starts the game again'), FORCE_MS, 'ending the match');
      if (match?.getMatch().outcome === 'completed') {
        // The last vote came in while the decision was being stored: it did not happen.
        const id = recorded.meta.council?.actions?.find((action) => action.at === at && action.by === userId)?.id;
        await this.host.change(tournamentId, (meta) => {
          const actions = meta.council?.actions ?? [];
          if (actions[actions.length - 1]?.id !== id) return null;
          return { ...meta, council: { ...meta.council, actions: actions.slice(0, -1) } };
        });
        throw new RefusedError(TOO_LATE);
      }
      return 'The new match follows in a moment. The players find it in the tournament message.';
    }
    if (execute.kind === 'cancel') {
      const cancelled = await this.host.cancel({
        by: userId,
        reason: reason ?? '',
        allowed: () => this.host.mayDecide(flow.member),
      });
      if (!cancelled.ok) throw new RefusedError(cancelled.error);
      return posted;
    }
    if (execute.kind === 'seat') {
      await this.host.decideAboutSeats((cycle) => {
        this.requireCouncil(flow);
        const now = this.host.now();
        const fresh = this.recheck(flow, shown, { ...ctx, cycle, now });
        if (fresh.execute.kind !== 'seat') throw new RefusedError('That is not possible any more.');
        return withSeatAction(cycle, {
          ...fresh.execute.action,
          at: now,
          by: userId,
          ...(reason ? { reason } : {}),
          ...(note ? { publicNote: note } : {}),
        });
      });
      this.request(CYCLE);
      return posted;
    }
    if (execute.kind === 'meta') {
      await this.host.decideInMeta({
        tournamentId,
        whenOver: execute.whenOver === true,
        change: (meta) => {
          this.requireCouncil(flow);
          const now = this.host.now();
          const record = { ...ctx.record, meta: toStoredMeta(meta) };
          const fresh = this.recheck(flow, shown, { ...ctx, record, rules: capacityRulesOf(record), meta, now });
          const changed = fresh.execute.kind === 'meta' ? fresh.execute.change(meta, now) : null;
          if (!changed || fresh.execute.kind !== 'meta') throw new RefusedError('That is not possible any more.');
          return withAction(changed, {
            ...fresh.execute.action,
            at: now,
            by: userId,
            ...(reason ? { reason } : {}),
            ...(note ? { publicNote: note } : {}),
          });
        },
      });
      return posted;
    }
    await this.host.decideInLog({
      tournamentId,
      by: userId,
      ...(reason ? { reason } : {}),
      change: (state) => {
        this.requireCouncil(flow);
        const now = this.host.now();
        const live = this.host.undecidedMatches(tournamentId);
        const { execute: fresh } = this.recheck(flow, shown, { ...ctx, state, live, now });
        // A match was made in between: its result has to come from the match.
        if (fresh.kind !== 'log') throw new RefusedError('A match for this game has just started. Please try again.');
        const batch = new EventBatch(state);
        const error = fresh.run(batch, { now, actor: userId, role: 'council' }, reason);
        if (error) throw new RefusedError(`That is not possible: ${error.message}.`);
        const lead = bundle(batch.events, fresh.lead);
        const event = batch.events.find((candidate) => candidate.id === lead);
        if (event && note) event.publicNote = note;
        batch.advance(now);
        return batch.events;
      },
    });
    return posted;
  }

  // --- the log ------------------------------------------------------------------------------------------------------

  /** /tournament_log and the Log button. `id`: a tournament, or the poll when there was no tournament yet. */
  async log(id: string, page = 0): Promise<Panel> {
    const ctx = await this.contextOf(id, false);
    const cycle = ctx?.cycle ?? (await this.host.readCycle());
    const decisions = ctx ? allDecisionsOf(ctx) : cycleDecisions(cycle).map(({ decision }) => decision);
    if (!ctx && cycle.poll?.id !== id) return TEXT.unknownTournament;
    const shown = logPage(decisions, page);
    const turn = (to: number, label: string): ButtonBuilder =>
      new ButtonBuilder()
        .setCustomId(buttonId(id, 'c_log', String(to)))
        .setLabel(label)
        .setStyle(ButtonStyle.Secondary);
    const buttons = [
      ...(shown.page > 0 ? [turn(shown.page - 1, '◀ Newer')] : []),
      ...(shown.page < shown.pages - 1 ? [turn(shown.page + 1, 'Older ▶')] : []),
    ];
    const about = ctx ? `in ${inlineName(ctx.record.name, 80)}` : 'about the weekly';
    const heading = `**Decisions ${about}** (page ${shown.page + 1} of ${shown.pages}, newest first)`;
    const hint = 'Undo one with its button above, or with `/tournament_undo event:<id>`.';
    return {
      content: `${heading}\n${shown.text}\n${hint}`,
      components: buttons.length > 0 ? [new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons)] : [],
    };
  }

  // --- posting ------------------------------------------------------------------------------------------------------

  /**
   * A note of the bot to the council. With `undo` it is the post about that decision and gets the button; if it does not
   * go out, `sync` posts a plain one later. `places`: with a button for each standby player who could play for these
   * teams. Never throws.
   */
  async tell(
    tournamentId: string,
    content: string,
    undo?: string,
    places: readonly PlaceProposal[] = [],
  ): Promise<void> {
    const channel = this.host.channel();
    if (!channel) {
      console.log(`[tournament council] ${content}`);
      return;
    }
    try {
      const components = [
        ...(places.length > 0 ? await this.placeRows(tournamentId, places) : []),
        ...(undo ? [undoRow(tournamentId, undo)] : []),
      ];
      const message = await channel.send({
        content: safeCut(content, 1800),
        allowedMentions: { parse: [] },
        ...(components.length > 0 ? { components } : {}),
      });
      if (undo) this.posted.set(`${tournamentId}:${undo}`, { id: message.id, undone: false });
    } catch (error) {
      console.error('Could not post to the tournament council channel:', error);
    }
  }

  /** "Replace with <standby>" for each standby player, in their order; as many as fit, the console has them all. */
  private async placeRows(
    tournamentId: string,
    places: readonly PlaceProposal[],
  ): Promise<ActionRowBuilder<ButtonBuilder>[]> {
    try {
      const ctx = await this.contextOf(tournamentId, true);
      const name = (playerId: string): string => plainName(ctx?.names.get(playerId) || playerId, 30);
      const buttons = (ctx?.state.standby ?? []).flatMap((substitute) =>
        places.flatMap(({ teamId, out }) =>
          out.length === 0
            ? [{ arg: `${teamId}..${substitute}`, label: `Replace with ${name(substitute)}` }]
            : out.map((playerId) => ({
                arg: `.${playerId}.${substitute}`,
                label: `Replace ${name(playerId)} with ${name(substitute)}`,
              })),
        ),
      );
      const rows: ActionRowBuilder<ButtonBuilder>[] = [];
      for (let index = 0; index < Math.min(buttons.length, MAX_PLACE_BUTTONS); index += 5) {
        rows.push(
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            buttons.slice(index, Math.min(index + 5, MAX_PLACE_BUTTONS)).map(({ arg, label }) =>
              new ButtonBuilder()
                .setCustomId(buttonId(tournamentId, PLACE_ACTION, arg))
                .setLabel(label)
                .setStyle(ButtonStyle.Primary),
            ),
          ),
        );
      }
      return rows;
    } catch (error) {
      // The message matters more than its buttons.
      console.error('Could not propose the standby players to the council:', error);
      return [];
    }
  }

  /** Tells the council once per tournament that players cannot be moved. */
  voiceProblem(tournamentId: string, missingPermission: boolean): void {
    if (this.voiceAlerted.has(tournamentId)) return;
    this.voiceAlerted.add(tournamentId);
    this.host.detached(() => {
      void (async () => {
        let first = false;
        await this.host.change(tournamentId, (meta) => {
          first = !meta.council?.voiceAlerted;
          return first ? { ...meta, council: { ...meta.council, voiceAlerted: true } } : null;
        });
        if (!first) return;
        await this.tell(
          tournamentId,
          '🔇 Players could not be moved between the lounge and their match in voice' +
            (missingPermission ? ': the bot needs the permissions **Move Members** and **Connect** there.' : '.') +
            ' The matches are not affected: everybody can join by hand. You will not be told again. (**Settings** → move ' +
            'players in voice turns it off.)',
        );
      })().catch((error) => {
        this.voiceAlerted.delete(tournamentId);
        console.error('Could not tell the council about a failed voice move:', error);
      });
    });
  }

  /** Whether everything about a tournament is posted that its log said when it had this length. */
  hasPosted(tournamentId: string, events: number): boolean {
    return this.host.channel() === null || (this.synced.get(tournamentId) ?? -1) >= events;
  }

  /** Asks again for everything the last sync could not do. */
  requestBehind(): void {
    for (const id of this.behind) this.request(id);
  }

  /** Whether something in the council channel has to be tried again. */
  isBehind(): boolean {
    return this.behind.size > 0;
  }

  /** Asks for a sync of the decisions that belong to the gamemode. */
  requestCycle(): void {
    this.request(CYCLE);
  }

  /** Whether the post about such a decision has to be tried again. */
  isCycleBehind(): boolean {
    return this.behind.has(CYCLE);
  }

  /** Asks for a sync of this tournament soon. Never throws; one runs at a time. */
  request(tournamentId: string): void {
    if (this.stopped) return;
    this.again.add(tournamentId);
    if (this.syncing) return;
    this.host.detached(() => {
      this.syncing = (async () => {
        while (this.again.size > 0 && !this.stopped) {
          const ids = [...this.again];
          this.again.clear();
          for (const id of ids) await (id === CYCLE ? this.syncCycle() : this.sync(id));
        }
      })().finally(() => {
        this.syncing = null;
      });
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (!this.syncing) return;
    await withTimeout(this.syncing, STOP_MS, 'finishing the posts to the council').catch((error) =>
      console.error('The council channel may not be up to date:', error),
    );
  }

  private async sync(tournamentId: string): Promise<void> {
    const channel = this.host.channel();
    if (!channel) return;
    try {
      // Read under the lock: whoever adds a decision and posts it by themselves (the runner) does both in there.
      let snapshot = await this.host.change(tournamentId, (meta) =>
        meta.council?.audited === undefined
          ? { ...meta, council: { ...meta.council, audited: meta.run ? Number.MAX_SAFE_INTEGER : 0 } }
          : null,
      );
      const loaded = await this.host.store.load(tournamentId);
      if (!loaded) return;
      if (snapshot.meta.council?.audited === Number.MAX_SAFE_INTEGER) {
        // A tournament from before there was an audit log: what was decided so far is not posted now.
        const from = loaded.events.length;
        snapshot = await this.host.change(tournamentId, (meta) => ({
          ...meta,
          council: { ...meta.council, audited: from },
        }));
      }
      // Only what the lock's holder had finished when `snapshot` was read; the rest is the next sync's.
      const events = loaded.events.slice(0, snapshot.record.eventCount);
      const state = replay(loaded.record.config, events);
      const console = await this.syncConsole(channel, snapshot, state);
      const posts = await this.syncPosts(channel, snapshot, state);
      await this.syncMembers(channel, snapshot);
      if (console && posts) {
        this.behind.delete(tournamentId);
        this.synced.set(tournamentId, events.length);
      } else this.behind.add(tournamentId);
    } catch (error) {
      this.behind.add(tournamentId);
      console.error(`Could not bring the council channel in line for tournament ${tournamentId}:`, error);
    }
  }

  private async syncConsole(channel: TextChannel, snapshot: RunnerSnapshot, state: TournamentState): Promise<boolean> {
    const { record, meta } = snapshot;
    const over = record.status !== 'active';
    const payload = renderConsole(record, meta, state, seatsOf(await this.host.readCycle()) !== null);
    const text = JSON.stringify(payload);
    let id = this.unsavedConsole.get(record.id) ?? meta.council?.consoleMessageId ?? null;
    if (id !== null && this.goneConsoles.has(id)) id = null;
    if (id !== null) {
      try {
        // Asked every time: somebody may have deleted it.
        const message = await answer(channel.messages.fetch({ message: id, force: true }));
        if (this.shownConsole.get(id) !== text) {
          await answer(message.edit(payload));
          this.shownConsole.set(id, text);
        }
      } catch (error) {
        if (!isGone(error)) {
          console.error(`Could not update the council console of tournament ${record.id}:`, error);
          return false;
        }
        this.goneConsoles.add(id);
        id = null;
      }
    }
    if (id === null) {
      if (over) return true;
      const prefix = buttonId(record.id, 'c_');
      const before = (message: Message): boolean =>
        message.embeds.length > 0 && customIdsOf(message).some((customId) => customId.startsWith(prefix));
      const earlier = await answer(this.host.own.find(channel, before));
      const message = await answer(earlier ? earlier.edit(payload) : channel.send({ ...payload }));
      id = message.id;
      this.unsavedConsole.set(record.id, id);
      this.shownConsole.set(id, text);
    }
    if (meta.council?.consoleMessageId !== id) {
      const consoleMessageId = id;
      await this.host.change(record.id, (current) => ({
        ...current,
        council: { ...current.council, consoleMessageId },
      }));
    }
    this.unsavedConsole.delete(record.id);
    return true;
  }

  /** Whether this decision gets a post of its own accord (the no-shows at the start, say, do not). */
  private wantsPost(decision: Decision, audited: number): boolean {
    const lead = decision.events.find((event) => event.id === decision.id);
    if (!lead) return true;
    return lead.role !== 'system' && Number(lead.id.slice(1)) > audited;
  }

  /** Returns whether every decision has its post, as it should be. */
  private async syncPosts(channel: TextChannel, snapshot: RunnerSnapshot, state: TournamentState): Promise<boolean> {
    const { record, meta } = snapshot;
    const stored = meta.council?.posts ?? {};
    const audited = meta.council?.audited ?? 0;
    const entries = decisionsOf(state, meta).map((decision) => ({
      key: `${record.id}:${decision.id}`,
      decision,
      known: stored[decision.id],
      wanted: this.wantsPost(decision, audited),
      row: undoRow(record.id, decision.id),
    }));
    return this.bringPosts(channel, entries, async (changed) => {
      const posts = Object.fromEntries([...changed].map(([{ decision }, post]) => [decision.id, post]));
      await this.host.change(record.id, (current) => ({
        ...current,
        council: { ...current.council, posts: { ...current.council?.posts, ...posts } },
      }));
    });
  }

  /** The posts about the decisions that belong to the gamemode, see cycle_decisions.ts. */
  private async syncCycle(): Promise<void> {
    const channel = this.host.channel();
    if (!channel) return;
    try {
      const decisions = cycleDecisions(await this.host.readCycle());
      const entries = decisions.map(({ key, decision, post, row }) => ({
        key: `${CYCLE}:${key}`,
        decision,
        known: post,
        wanted: true,
        row,
      }));
      const complete = await this.bringPosts(channel, entries, async (changed) => {
        await this.host.changeCycle((data) =>
          [...changed].reduce((next, [entry, post]) => decisions[entries.indexOf(entry)].setPost(next, post), data),
        );
      });
      if (complete) this.behind.delete(CYCLE);
      else this.behind.add(CYCLE);
    } catch (error) {
      this.behind.add(CYCLE);
      console.error('Could not post the decisions about the weekly to the council channel:', error);
    }
  }

  /** A post for each decision that wants one, and the mark on those that were undone. Returns whether all is done. */
  private async bringPosts<E extends PostEntry>(
    channel: TextChannel,
    entries: readonly E[],
    save: (changed: ReadonlyMap<E, PostRecord>) => Promise<void>,
  ): Promise<boolean> {
    const changed = new Map<E, PostRecord>();
    let sent = 0;
    let complete = true;
    for (const entry of entries) {
      const { key, decision, row } = entry;
      const known = this.posted.get(key) ?? entry.known;
      const undone = decision.undone !== null;
      const components = row && decision.undoable && !undone ? [row] : [];
      const note = (post: PostRecord): void => {
        this.posted.set(key, post);
        changed.set(entry, post);
      };
      try {
        if (!known) {
          if (!entry.wanted) continue;
          if (sent >= POSTS_AT_ONCE) {
            complete = false;
            continue;
          }
          sent++;
          const earlier = await this.earlierPost(channel, entry);
          if (earlier) {
            // What it says about an undo is looked at next time.
            note({ id: earlier.id, undone: earlier.content.includes(UNDONE_MARK) });
            if (undone) complete = false;
            continue;
          }
          const message = await answer(
            channel.send({
              content: markedText(auditText(decision), decision.undone),
              allowedMentions: { parse: [] },
              ...(components.length > 0 ? { components } : {}),
            }),
          );
          note({ id: message.id, undone });
          continue;
        }
        if (known.id !== null && (known.undone ?? false) !== undone) {
          const message: Message = await answer(channel.messages.fetch(known.id));
          await answer(
            message.edit({
              content: markedText(message.content, decision.undone),
              components,
              allowedMentions: { parse: [] },
            }),
          );
          note({ id: known.id, undone });
        } else if (this.posted.has(key)) {
          changed.set(entry, known);
        }
      } catch (error) {
        const attempts = (this.attempts.get(key) ?? 0) + 1;
        this.attempts.set(key, attempts);
        // Only a post that was deleted is given up: a decision without a post would be missing from the audit log.
        if (known && isGone(error)) {
          note({ id: null, undone });
          continue;
        }
        complete = false;
        if (attempts % LOG_EVERY === 1) {
          console.error(`Could not post decision ${decision.id} (${key}), tried again:`, error);
        }
      }
    }
    if (changed.size === 0) return complete;
    await save(changed);
    for (const [{ key }, post] of changed) {
      if (this.posted.get(key) === post) this.posted.delete(key);
    }
    return complete;
  }

  /** The post about a decision that was made before the bot went down, if its id was not stored any more. */
  private earlierPost(channel: TextChannel, { decision, row }: PostEntry): Promise<Message | null> {
    const wanted = row ? customIdsOf({ components: [row] } as unknown as Message) : [];
    const text = auditText(decision);
    return answer(
      this.host.own.find(
        channel,
        (message) =>
          message.embeds.length === 0 &&
          (message.content.startsWith(text) || customIdsOf(message).some((id) => wanted.includes(id))),
        decision.at,
      ),
    );
  }

  // --- who is in the council ----------------------------------------------------------------------------------------

  /** Posts who was given or lost access to the council channel since the last look. */
  private async syncMembers(channel: TextChannel, snapshot: RunnerSnapshot): Promise<void> {
    const { record, meta } = snapshot;
    const now = this.host.access().map(({ type, id }) => `${type}:${id}`);
    const before = this.unsavedMembers.get(record.id) ?? meta.council?.members;
    const same = before !== undefined && now.length === before.length && now.every((entry) => before.includes(entry));
    if (!same && before) {
      const who = (entry: string): string => {
        const [type, id] = entry.split(':');
        return type === 'role' ? `Everybody with the role <@&${id}>` : `<@${id}>`;
      };
      const lines: string[] = [];
      const executors = await this.executors(channel);
      const by = (entry: string): string => {
        const executor = executors.get(entry.split(':')[1]);
        return executor ? ` by <@${executor}>` : '';
      };
      for (const entry of now) {
        if (!before.includes(entry)) lines.push(`➕ ${who(entry)} was added to the council${by(entry)}.`);
      }
      for (const entry of before) {
        if (!now.includes(entry)) lines.push(`➖ ${who(entry)} was removed from the council${by(entry)}.`);
      }
      for (const content of linesInParts(lines, MAX_ANSWER)) {
        await answer(channel.send({ content, allowedMentions: { parse: [] } }));
      }
    }
    if (same && meta.council?.members !== undefined && !this.unsavedMembers.has(record.id)) return;
    this.unsavedMembers.set(record.id, now);
    await this.host.change(record.id, (current) => ({ ...current, council: { ...current.council, members: now } }));
    this.unsavedMembers.delete(record.id);
  }

  /** Who last changed the access of each member or role, as far as the bot may read the audit log. Never throws. */
  private async executors(channel: TextChannel): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    const { guild } = this.host;
    if (!guild.members.me?.permissions.has(PermissionFlagsBits.ViewAuditLog)) return found;
    for (const type of [
      AuditLogEvent.ChannelOverwriteCreate,
      AuditLogEvent.ChannelOverwriteUpdate,
      AuditLogEvent.ChannelOverwriteDelete,
    ]) {
      try {
        const { entries } = await answer(guild.fetchAuditLogs({ type, limit: 20 }));
        const newestLast = [...entries.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
        for (const entry of newestLast) {
          const about = (entry.extra as { id?: string } | null)?.id;
          if (entry.targetId !== channel.id || !about || !entry.executorId) continue;
          if (this.host.now() - entry.createdTimestamp > AUDIT_WINDOW_MS) continue;
          found.set(about, entry.executorId);
        }
      } catch (error) {
        console.error('Could not read the audit log of the server:', error);
      }
    }
    return found;
  }
}
