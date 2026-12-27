/**
 * The weekly cycle of one gamemode in Discord: opens the time poll, takes the votes, and turns a poll that is over
 * into a tournament or a skipped week. The service owns it; everything here that changes something runs under the
 * service's lock, so votes, the council and the tick follow each other.
 *
 * `step()` is the tick: it looks at what is stored and at the clock and does what is due, so it is also what happens
 * after a restart at any point. What must not happen twice does not depend on what this class remembers:
 *  - the tournament of a poll has an id that is stored with the poll from its start, so it can only be created once;
 *  - its number is only consumed once the tournament exists (see TournamentService.createInLock);
 *  - a post whose id is not stored is looked for in the channel before it is made (own_posts.ts).
 */
import type { Client, Guild, GuildMember, Message, TextChannel } from 'discord.js';
import { v4 as uuidv4 } from 'uuid';
import { alertAdmins } from '../../services/admin_alerts';
import type { GamemodeConfig } from '../../types';
import type { TournamentStore } from '../storage';
import type { TournamentRecord } from '../storage/types';
import { inlineName } from '../format';
import { NOT_COUNCIL, Panel } from './council';
import { CycleData, emptyCycle, parseCycle, Poll, PollAction, pollIsDone, withPoll } from './cycle_data';
import { buttonId } from './ids';
import type { ServiceMeta } from './meta';
import { customIdsOf, OwnPosts } from './own_posts';
import type { StatusPayload } from './render';
import type { ButtonContext } from './service';
import { isGone, StatusMessage } from './status_message';
import { discordTime, discordTimeWithRelative } from './time';
import { forEachBounded, withTimeout } from './timeout';
import { countVoters, decidePoll, pollTimes, vote, weeklySetupOf, WeeklySettings } from './weekly';
import {
  closePanel,
  playersNeeded,
  POLL_TEXT,
  renderPoll,
  renderPollConsole,
  skippedPost,
  undoRow,
  votedDm,
  waitingPost,
} from './weekly_render';

/** The council has this long to take back that a poll was closed early, before the time is decided. */
export const EARLY_CLOSE_DELAY_MS = 10 * 60 * 1000;
/** From this long before a deadline (a poll is decided on, check-in opens) the tick has to come often. More than the long tick interval. */
export const WATCH_MS = 6 * 60 * 1000;
const MAX_WRITE_ATTEMPTS = 6;
/** What Discord keeps refusing is given up after this many ticks. */
const MAX_ATTEMPTS = 5;
const LOOKUPS = 8;
const LOOKUP_MS = 15 * 1000;
/** Counting the matches of all voters may take this long. The service's lock is held meanwhile. */
const COUNT_MS = 60 * 1000;
const DECIDED =
  'The time is decided and the tournament exists. To take that back, cancel the tournament on its console: a new poll ' +
  'opens then.';

export interface WeeklyOrder {
  tournamentId: string;
  startAt: number;
  voters: string[];
  settings: WeeklySettings;
  teamSize: number;
}

export interface CycleHost {
  client: Client;
  guild: Guild;
  gamemode: GamemodeConfig;
  /** The gamemode in texts. */
  mode: string;
  store: TournamentStore;
  now(): number;
  teamSize(): number;
  weeklyChannel(): TextChannel | null;
  councilChannel(): TextChannel | null;
  own: OwnPosts;
  /** Something the council decided is stored: its post is due. */
  postDecisions(): void;
  /** Whether whoever clicked is in the council at this moment. */
  mayDecide(interaction: ButtonContext['interaction']): boolean;
  /** Whether they are an administrator of the server at this moment. */
  isAdmin(interaction: ButtonContext['interaction']): boolean;
  locked<T>(work: () => Promise<T>): Promise<T>;
  detached<T>(start: () => T): T;
  lookUpMember(playerId: string): Promise<GuildMember | 'gone' | 'unknown'>;
  /** Creates the tournament of a poll (under the lock, which the caller holds). Rejects when that did not work. */
  createWeekly(order: WeeklyOrder): Promise<{ record: TournamentRecord; meta: ServiceMeta }>;
  /** How many rated queue matches the player played in this gamemode, counted up to `atMost`. */
  ratedQueueMatches(playerId: string, atMost: number): Promise<number>;
  loadTournament(id: string): Promise<{ record: TournamentRecord; meta: ServiceMeta } | null>;
  dmLater(playerIds: readonly string[], content: string): void;
  /** Something became due: the tick should come soon (and often). */
  kick(): void;
}

export class WeeklyCycle {
  /** What was last read or written. A copy for rendering and routing, never the truth. */
  private data: CycleData = emptyCycle();
  private readonly gone = new Set<string>();
  private readonly message: StatusMessage;
  private readonly console: StatusMessage;
  private readonly attempts = new Map<string, number>();
  private brokenReported = false;
  private newerReported = false;
  /** While the weekly is off: whether a poll from before was looked for. */
  private offChecked = false;
  private readonly rendered = new Map<string, { print: string; payload: StatusPayload }>();
  /** Posted, but the id is not stored yet: not posted again. */
  private readonly unsaved = new Map<string, string>();

  constructor(private readonly host: CycleHost) {
    const onGone = (id: string): void => {
      this.gone.add(id);
      host.detached(() => host.kick());
    };
    this.message = new StatusMessage(onGone);
    this.console = new StatusMessage(onGone);
  }

  /** Whether a custom id with this id is about a poll of this gamemode, the current one or one before. */
  knows(id: string): boolean {
    return this.data.poll?.id === id || this.data.past.includes(id);
  }

  getPoll(): Poll | null {
    return this.data.poll;
  }

  /** For the debug summary. */
  info(): string {
    const { poll } = this.data;
    if (!poll) return '';
    return ` Weekly poll \`${poll.id}\`: ${poll.state}, closes ${discordTime(poll.closesAt, 'f')}, ${countVoters(poll)} voted.`;
  }

  wantsFrequentTicks(): boolean {
    const { poll } = this.data;
    if (!poll || pollIsDone(poll)) return false;
    return poll.state !== 'open' || this.host.now() >= poll.decidesAt - WATCH_MS;
  }

  async shutdown(): Promise<void> {
    await this.message.shutdown();
    await this.console.shutdown();
  }

  /** The data of the gamemode as it is stored now. Rejects with a MetaVersionError when a newer bot wrote it. */
  async read(): Promise<CycleData> {
    return (await this.load()).data;
  }

  // --- the store ---------------------------------------------------------------------------------------------------

  private async load(): Promise<{ data: CycleData; version: number }> {
    const stored = await this.host.store.loadGamemodeData(this.host.gamemode.id);
    const loaded = { data: parseCycle(stored?.data ?? null), version: stored?.version ?? 0 };
    this.data = loaded.data;
    return loaded;
  }

  /** THE way the data of the gamemode is changed (under the lock). `change` may run more than once; null: no change. */
  async mutate(change: (data: CycleData) => CycleData | null): Promise<CycleData> {
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      const { data, version } = await this.load();
      const next = change(data);
      if (next === null) return data;
      const saved = await this.host.store.saveGamemodeData(this.host.gamemode.id, version, next);
      if (saved.ok) {
        this.data = next;
        return next;
      }
    }
    throw new Error(`the weekly data of ${this.host.gamemode.id} kept changing, gave up`);
  }

  private async mutatePoll(pollId: string, change: (poll: Poll) => Poll | null): Promise<Poll> {
    const data = await this.mutate((current) => {
      if (current.poll?.id !== pollId) return null;
      const next = change(current.poll);
      return next && { ...current, poll: next };
    });
    if (data.poll?.id !== pollId) throw new Error(`poll ${pollId} is not the current one any more`);
    return data.poll;
  }

  // --- the tick ----------------------------------------------------------------------------------------------------

  /**
   * One step, under the lock, after the tick of the tournament. Returns whether a tournament was created: its own
   * tick is due then.
   */
  async step(): Promise<boolean> {
    const setup = weeklySetupOf(this.host.gamemode);
    if (setup.state === 'broken' && !this.brokenReported) {
      this.brokenReported = true;
      const issues = setup.issues.join('; ');
      console.error(`The weekly settings of ${this.host.gamemode.id} do not work: ${issues}`);
      alertAdmins(`WEEKLY TOURNAMENT PAUSED: the settings of gamemode ${this.host.gamemode.id} do not work: ${issues}`);
    }
    if (setup.state === 'off' && this.offChecked) return false;
    if (!this.host.weeklyChannel()) return false;

    let data: CycleData;
    try {
      ({ data } = await this.load());
    } catch (error) {
      if ((error as Error).name !== 'MetaVersionError') throw error;
      if (!this.newerReported) {
        this.newerReported = true;
        alertAdmins(`WEEKLY TOURNAMENT OFF: the data of gamemode ${this.host.gamemode.id} is of a newer bot`, error);
      }
      return false;
    }

    let { poll } = data;
    if (setup.state === 'broken') {
      // Probably a typo: nothing is opened, decided or thrown away until it is corrected. The poll goes on.
      if (poll?.state === 'open') await this.show(poll);
      else if (poll && !pollIsDone(poll)) await this.finish(poll);
      return false;
    }
    if (setup.state === 'off') {
      if (poll?.state === 'open') {
        poll = await this.mutatePoll(poll.id, (current) => ({
          ...current,
          state: 'off',
          told: { players: true, channel: true },
        }));
      }
      if (poll && !pollIsDone(poll)) poll = await this.finish(poll);
      this.offChecked = !poll || pollIsDone(poll);
      return false;
    }

    let created = false;
    if (poll?.state === 'open' && this.host.now() >= poll.decidesAt) {
      poll = await this.decide(poll, setup.settings);
      created = poll.state === 'decided';
    }
    if (poll && poll.state !== 'open' && !pollIsDone(poll)) poll = await this.finish(poll);
    if (poll?.state === 'open') {
      await this.show(poll);
      return created;
    }
    if (created || (poll && !pollIsDone(poll))) return created;

    // The next poll: once the weekly is over (or there was none). A manual tournament does not matter here.
    const active = await this.host.store.findActiveByGamemode(this.host.gamemode.id);
    if (active?.kind === 'weekly') return false;
    await this.open(setup.settings);
    return false;
  }

  private async open(settings: WeeklySettings): Promise<void> {
    const now = this.host.now();
    const fresh: Poll = {
      id: uuidv4(),
      tournamentId: uuidv4(),
      state: 'open',
      openedAt: now,
      ...pollTimes(settings, now),
      timezone: settings.timezone,
      teamSize: this.host.teamSize(),
      minTeams: settings.minTeams,
      ...(settings.minMatches > 0 ? { minMatches: settings.minMatches } : {}),
      votes: {},
      nextSeq: 0,
      messageId: null,
      consoleId: null,
      actions: [],
    };
    const { poll } = await this.mutate((data) => (data.poll && !pollIsDone(data.poll) ? null : withPoll(data, fresh)));
    if (!poll) return;
    console.log(`Weekly poll of ${this.host.gamemode.id} opened (${poll.id}), closes ${poll.closesAt}`);
    await this.show(poll);
  }

  /** The poll is over: a tournament, a skipped week, or not yet. Returns the poll as stored afterwards. */
  private async decide(poll: Poll, settings: WeeklySettings): Promise<Poll> {
    const { host } = this;
    const now = host.now();
    const decided = (tournament: { record: TournamentRecord; meta: ServiceMeta }, voters: number): Promise<Poll> =>
      this.mutatePoll(poll.id, (current) =>
        current.state !== 'open'
          ? null
          : {
              ...current,
              state: 'decided',
              outcome: { startAt: tournament.meta.startAt, name: tournament.record.name, voters },
              told: { channel: true },
            },
      );

    // Created before, and the bot died before that was noted here.
    const existing = await host.loadTournament(poll.tournamentId);
    const voterCount = (startAt: number): number => {
      const slot = String(poll.slots.indexOf(startAt));
      return Object.values(poll.votes).filter((picks) => picks[slot] !== undefined).length;
    };
    if (existing) return decided(existing, voterCount(existing.meta.startAt));

    const earliest = now + settings.checkinMinutes * 60_000;
    const active = await host.store.findActiveByGamemode(host.gamemode.id);
    if (active && poll.slots.some((at) => at >= earliest)) {
      if (poll.waitingFor === active.id) return poll;
      const waiting = await this.mutatePoll(poll.id, (current) => ({ ...current, waitingFor: active.id }));
      await this.post(host.weeklyChannel(), waitingPost(host.mode, active.name), poll.decidesAt);
      return waiting;
    }

    // Votes of people who are not in the server any more do not count. Nobody is dropped because a lookup failed.
    const left = new Set<string>();
    await forEachBounded(
      Object.keys(poll.votes),
      { limit: LOOKUPS, ms: LOOKUP_MS, what: 'checking that the voters are still in the server' },
      async (playerId) => {
        if ((await host.lookUpMember(playerId)) === 'gone') left.add(playerId);
      },
    );
    const tooNew = await this.tooNewVoters(poll, settings, left);
    if (tooNew === 'wait') return this.data.poll?.id === poll.id ? this.data.poll : poll;
    const result = decidePoll(poll, poll.slots, {
      needed: playersNeeded(poll),
      earliest,
      isHere: (playerId) => !left.has(playerId) && !tooNew.has(playerId),
    });

    if (result.result === 'slot') {
      const tournament = await host.createWeekly({
        tournamentId: poll.tournamentId,
        startAt: poll.slots[result.slot],
        voters: result.voters,
        settings,
        teamSize: poll.teamSize,
      });
      return decided(tournament, result.voters.length);
    }

    // Closed early by the council, without enough votes: the poll goes on to its regular end. So closing it early can
    // fix a time sooner, but not take the week away from everybody.
    const early = poll.actions.find((action) => !action.undoneBy);
    if (early && early.before.closesAt > now) {
      const reopened = await this.mutatePoll(poll.id, (current) => ({
        ...current,
        ...early.before,
        actions: current.actions.map((action) =>
          action.id === early.id ? { ...action, undoneBy: { by: 'system', at: now, best: result.best } } : action,
        ),
      }));
      host.postDecisions();
      return reopened;
    }
    console.log(`Weekly poll of ${host.gamemode.id} (${poll.id}): skipped, ${JSON.stringify(result)}`);
    return this.mutatePoll(poll.id, (current) => ({
      ...current,
      state: 'skipped',
      outcome: { best: result.best, late: result.late },
      told: { players: true },
    }));
  }

  /**
   * Whose votes do not count because they played too few matches, see `minMatches`. While that cannot be looked up
   * nothing is decided ('wait'): the next tick asks again. Not for ever, a week without a tournament would be worse than
   * one new account that votes: after `countPatienceMs` every vote counts, and the administrators are told.
   */
  private async tooNewVoters(
    poll: Poll,
    settings: WeeklySettings,
    left: ReadonlySet<string>,
  ): Promise<Set<string> | 'wait'> {
    const { host } = this;
    const { minMatches = 0 } = poll;
    const tooNew = new Set<string>();
    if (minMatches === 0) return tooNew;
    const voters = Object.keys(poll.votes).filter((playerId) => !left.has(playerId));
    try {
      await withTimeout(
        (async () => {
          for (const playerId of voters) {
            if ((await host.ratedQueueMatches(playerId, minMatches)) < minMatches) tooNew.add(playerId);
          }
        })(),
        COUNT_MS,
        'counting the matches of the voters',
      );
      return tooNew;
    } catch (error) {
      const now = host.now();
      const known = poll.countFailedAt !== undefined && poll.countFailedAt >= poll.decidesAt;
      const since = known ? (poll.countFailedAt as number) : now;
      const until = since + settings.countPatienceMs;
      const what = `The matches of the voters in the weekly poll of ${host.gamemode.id} cannot be counted`;
      console.error(`${what}:`, error);
      if (now >= until) {
        alertAdmins(
          `WEEKLY DECIDED WITH EVERY VOTE: ${what}, so minRatedMatchesToVote was left aside this time`,
          error,
        );
        return new Set();
      }
      if (!known) {
        await this.mutatePoll(poll.id, (current) => ({ ...current, countFailedAt: now }));
        const minutes = Math.round(settings.countPatienceMs / 60_000);
        alertAdmins(`WEEKLY POLL WAITS: ${what}. It is tried again; in ${minutes} minutes every vote counts`, error);
      }
      return 'wait';
    }
  }

  /** What follows a poll that is over; every part once, and repeated by the tick until it worked. */
  private async finish(poll: Poll): Promise<Poll> {
    const { host } = this;
    let current = poll;
    const note = async (part: 'players' | 'channel' | 'message'): Promise<void> => {
      current = await this.mutatePoll(poll.id, (now) => ({ ...now, told: { ...now.told, [part]: true } }));
    };
    if (!current.told?.players) {
      const tournament = await host.loadTournament(poll.tournamentId);
      // At most once: noted before the DMs go out. Only who was enrolled by the vote has signed up at the creation.
      await note('players');
      if (tournament) {
        const { record, meta } = tournament;
        const enrolled = Object.values(meta.enrolments).filter(
          (enrolment) => enrolment.firstSignedUpAt === record.createdAt && enrolment.status === 'enrolled',
        );
        host.dmLater(
          enrolled.sort((a, b) => a.seq - b.seq).map((enrolment) => enrolment.playerId),
          votedDm(record.name, meta.startAt, meta.channels.weeklyChannelId),
        );
      }
    }
    if (!current.told?.channel) {
      const posted = await this.post(host.weeklyChannel(), skippedPost(current, host.mode), current.closesAt);
      if (posted || this.giveUp(`skip:${poll.id}`)) await note('channel');
    }
    if (!current.told?.message) {
      const view = (payload: StatusPayload) => ({ payload: () => payload, images: null });
      const now = host.now();
      let failed = false;
      for (const [message, id, channel, payload] of [
        [this.message, current.messageId, host.weeklyChannel(), renderPoll(current, host.mode, now)],
        [this.console, current.consoleId, host.councilChannel(), renderPollConsole(current, host.mode, now)],
      ] as const) {
        if ((await this.attach(message, id, channel)) === 'failed') failed = true;
        else if (message.messageId === id && (await message.finish(view(payload), null)) === 'failed') failed = true;
      }
      if (!failed || this.giveUp(`final:${poll.id}`)) {
        await note('message');
        this.message.detach();
        this.console.detach();
      }
    }
    return current;
  }

  private giveUp(key: string): boolean {
    const attempts = (this.attempts.get(key) ?? 0) + 1;
    this.attempts.set(key, attempts);
    return attempts >= MAX_ATTEMPTS;
  }

  // --- the messages ------------------------------------------------------------------------------------------------

  /** Best effort; returns whether it is there. Not made again when it was posted since `since`. */
  private async post(channel: TextChannel | null, content: string, since: number): Promise<boolean> {
    if (!channel) return false;
    try {
      const earlier = await this.host.own.find(channel, (message) => message.content === content, since);
      if (!earlier) await channel.send({ content, allowedMentions: { parse: [] } });
      return true;
    } catch (error) {
      console.error(`Could not post about the weekly of ${this.host.gamemode.id}:`, error);
      return false;
    }
  }

  private async attach(
    message: StatusMessage,
    id: string | null,
    channel: TextChannel | null,
  ): Promise<'attached' | 'gone' | 'failed'> {
    if (!id || !channel || this.gone.has(id)) return 'gone';
    try {
      // From the client's cache as a rule, so this is no request per tick; one that was deleted is not in there.
      message.attach(await channel.messages.fetch(id));
      return 'attached';
    } catch (error) {
      if (isGone(error)) return 'gone';
      console.error(`Could not fetch a message of the weekly poll of ${this.host.gamemode.id}:`, error);
      return message.messageId === id ? 'attached' : 'failed';
    }
  }

  /** Makes sure the messages of the open poll exist and show it. */
  private async show(poll: Poll): Promise<void> {
    const { host } = this;
    const ensure = async (
      key: 'messageId' | 'consoleId',
      message: StatusMessage,
      channel: TextChannel | null,
    ): Promise<void> => {
      const id = this.unsaved.get(`${poll.id}:${key}`) ?? poll[key];
      const found = await this.attach(message, id, channel);
      if (found === 'failed' || !channel) return;
      let stored = id;
      if (found === 'gone') {
        const prefix = buttonId(poll.id, '');
        const isIt = (post: Message): boolean =>
          post.embeds.length > 0 && customIdsOf(post).some((customId) => customId.startsWith(prefix));
        const payload = this.payloadOf(key, poll);
        const earlier = await host.own.find(channel, isIt, poll.openedAt);
        const posted = earlier ?? (await channel.send({ ...payload, allowedMentions: { parse: [] } }));
        message.attach(posted, earlier ? null : payload);
        stored = posted.id;
      }
      if (stored && stored !== poll[key]) {
        this.unsaved.set(`${poll.id}:${key}`, stored);
        const messageId = stored;
        await this.mutatePoll(poll.id, (current) => ({ ...current, [key]: messageId }));
        this.unsaved.delete(`${poll.id}:${key}`);
      }
    };
    await ensure('messageId', this.message, host.weeklyChannel());
    await ensure('consoleId', this.console, host.councilChannel());
    this.render();
  }

  /** Shows the poll as last seen (debounced). */
  private render(): void {
    const { poll } = this.data;
    if (poll?.state !== 'open') return;
    const { host } = this;
    host.detached(() => {
      const view = (payload: StatusPayload) => ({ payload: () => payload, images: null });
      if (this.message.messageId === poll.messageId) this.message.update(view(this.payloadOf('messageId', poll)));
      if (this.console.messageId === poll.consoleId) this.console.update(view(this.payloadOf('consoleId', poll)));
    });
  }

  /** The poll or its console. It is asked for with every tick and hardly ever changes, so the last one is kept. */
  private payloadOf(key: 'messageId' | 'consoleId', poll: Poll): StatusPayload {
    const now = this.host.now();
    const { mode } = this.host;
    // What the clock changes: whether the poll is open, and (by the hour is often enough) how a date is written.
    const print = JSON.stringify([poll, mode, now < poll.closesAt, Math.floor(now / 3_600_000)]);
    const last = this.rendered.get(key);
    if (last?.print === print) return last.payload;
    const payload = (key === 'messageId' ? renderPoll : renderPollConsole)(poll, mode, now);
    this.rendered.set(key, { print, payload });
    return payload;
  }

  // --- the players -------------------------------------------------------------------------------------------------

  /** A vote (`slots`), or a look at the own picks (null). Only ever for whoever clicked. */
  async handleVote(context: ButtonContext, slots: readonly number[] | null): Promise<string> {
    const { interaction, tournamentId: pollId } = context;
    const playerId = interaction.user.id;
    const found: { answer: string | null } = { answer: null };
    try {
      await this.host.locked(async () => {
        await this.mutate((data) => {
          found.answer = null;
          const { poll } = data;
          if (poll?.id !== pollId || poll.state !== 'open') {
            found.answer = POLL_TEXT.over;
            return null;
          }
          if (slots === null) return null;
          if (this.host.now() >= poll.closesAt) {
            found.answer = POLL_TEXT.closed;
            return null;
          }
          if (!interaction.member) {
            found.answer = POLL_TEXT.notMember;
            return null;
          }
          if (slots.some((slot) => !Number.isInteger(slot) || slot < 0 || slot >= poll.slots.length)) {
            found.answer = POLL_TEXT.malformed;
            return null;
          }
          const ballots = vote(poll, playerId, slots);
          return ballots && { ...data, poll: { ...poll, ...ballots } };
        });
      });
    } catch (error) {
      console.error(`Could not store the vote of ${playerId} in poll ${pollId}:`, error);
      return POLL_TEXT.notStored;
    }
    if (found.answer !== null) return found.answer;
    this.render();
    const { poll } = this.data;
    if (poll?.id !== pollId) return POLL_TEXT.over;
    return POLL_TEXT.picks(poll, playerId) + (await this.tooNewNote(poll, playerId));
  }

  /** Says so when the vote of the player does not count (yet), see `minMatches`. */
  private async tooNewNote({ votes, minMatches = 0 }: Poll, playerId: string): Promise<string> {
    if (minMatches === 0 || !Object.prototype.hasOwnProperty.call(votes, playerId)) return '';
    try {
      const played = await this.host.ratedQueueMatches(playerId, minMatches);
      return played < minMatches ? `\n${POLL_TEXT.tooNew(played, minMatches)}` : '';
    } catch (error) {
      console.error(`Could not count the matches of ${playerId}:`, error);
      return '';
    }
  }

  // --- the council -------------------------------------------------------------------------------------------------

  /** /tournament_undo with the id of a decision about the poll: the button that takes it back. */
  async undoPanel(id: string): Promise<Panel> {
    const { poll } = await this.read();
    const action = poll?.actions.find((candidate) => candidate.id === id);
    if (!poll || !action)
      return `There is no decision \`${inlineName(id, 20)}\` about the current poll that could be undone.`;
    if (action.undoneBy) return 'That was undone already.';
    if (poll.state !== 'open') return DECIDED;
    return {
      content: `Undo \`${action.id}\`: <@${action.by}> closed the weekly poll early. It then closes at its regular time.`,
      components: [undoRow(poll.id, 'pu', action.id)],
    };
  }

  /** /tournament_close_poll. The caller has checked who asks; it is checked again when they confirm. */
  async askToClose(): Promise<Panel> {
    const { poll } = await this.read();
    const now = this.host.now();
    if (poll?.state !== 'open') return 'There is no weekly poll that is open.';
    if (now >= poll.closesAt) return 'The poll is closed already.';
    return closePanel(poll, now + EARLY_CLOSE_DELAY_MS);
  }

  /** Closes the poll early: only for administrators. The council decides nothing about when the players can vote. */
  async handleClose(context: ButtonContext): Promise<string> {
    const { interaction, tournamentId: pollId } = context;
    const by = interaction.user.id;
    const refusal = (): string | null => (this.host.isAdmin(interaction) ? null : POLL_TEXT.adminOnly);
    return this.council(pollId, refusal, (poll, now) => {
      const decidesAt = now + EARLY_CLOSE_DELAY_MS;
      if (now >= poll.closesAt) return 'The poll is closed already.';
      const action: PollAction = {
        id: `p${poll.actions.length + 1}`,
        type: 'closed',
        at: now,
        by,
        before: { closesAt: poll.closesAt, decidesAt: poll.decidesAt },
        decidesAt,
      };
      return {
        poll: { ...poll, closesAt: now, decidesAt, actions: [...poll.actions, action] },
        answer: `The poll is closed. The time is decided ${discordTimeWithRelative(decidesAt)}.`,
      };
    });
  }

  async handleUndo(context: ButtonContext): Promise<string> {
    const { interaction, tournamentId: pollId, arg } = context;
    const by = interaction.user.id;
    const refusal = (): string | null => (this.host.mayDecide(interaction) ? null : NOT_COUNCIL);
    return this.council(pollId, refusal, (poll, now) => {
      const action = poll.actions.find((candidate) => candidate.id === arg);
      if (!action) return 'There is nothing to undo here.';
      if (action.undoneBy) return 'That was undone already.';
      return {
        poll: {
          ...poll,
          ...action.before,
          actions: poll.actions.map((candidate) =>
            candidate.id === action.id ? { ...candidate, undoneBy: { by, at: now } } : candidate,
          ),
        },
        answer: 'Undone: the poll closes at its regular time.',
      };
    });
  }

  /** Carries a decision about the poll out. Time and membership are those of the moment it is made, under the lock. */
  private async council(
    pollId: string,
    refusal: () => string | null,
    change: (poll: Poll, now: number) => string | { poll: Poll; answer: string },
  ): Promise<string> {
    const found: { outcome: ReturnType<typeof change> } = { outcome: POLL_TEXT.over };
    await this.host.locked(async () => {
      // Its tournament may exist although the poll does not say so yet: that note could not be stored.
      const { poll: current } = await this.read();
      const exists = current?.id === pollId && (await this.host.loadTournament(current.tournamentId)) !== null;
      await this.mutate((data) => {
        found.outcome = POLL_TEXT.over;
        const { poll } = data;
        const refused = refusal();
        if (refused !== null) {
          found.outcome = refused;
          return null;
        }
        if (poll?.id !== pollId) return null;
        if (poll.state !== 'open' || exists) {
          found.outcome = poll.state === 'decided' || exists ? DECIDED : POLL_TEXT.over;
          return null;
        }
        found.outcome = change(poll, this.host.now());
        return typeof found.outcome === 'string' ? null : { ...data, poll: found.outcome.poll };
      });
    });
    const { outcome } = found;
    if (typeof outcome === 'string') return outcome;
    this.host.postDecisions();
    this.render();
    this.host.detached(() => this.host.kick());
    return outcome.answer;
  }
}
