/**
 * Council members who press anything, in any order, while the tournament is played. Whatever they decide and undo: no
 * error, every decision has its post, two of them are never counted twice, the ratings are those of a computation from
 * scratch, and in the end the tournament can still be played to its end. On every second evening the database and
 * Discord fail now and then: a decision may be refused then, but what the log says still holds for everything else.
 */
import { InteractionResult, ScriptedPlayer, World } from '../emulator';
import { appoint, auditPosts, comparable, consoleOf, expectRatingsFollowLog, stateOf } from './council_helpers';
import { replay } from '../../src/tournament/reducer';
import { MESSAGE_UPDATE_MS } from './helpers';
import {
  CLOSE_MS,
  councilChannel,
  lastTournament,
  liveMatches,
  MINUTE,
  playMatch,
  playToEnd,
  runTournament,
} from './tournament_helpers';

let world: World;
afterEach(() => world.dispose());

/** Mulberry32: the same seed, the same evening. */
function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

/** Walks through a menu at random and confirms what it comes to. Returns what was pressed. */
async function wander(
  member: ScriptedPlayer,
  opened: InteractionResult,
  next: (below: number) => number,
): Promise<string> {
  let panel = opened;
  const path: string[] = [];
  for (let step = 0; step < 6 && panel.message; step++) {
    const [menu] = panel.message.selects;
    const confirm = panel.message.buttons.find((button) => button.label.startsWith('Confirm'));
    const enter = panel.message.buttons.find((button) => button.label.startsWith('Enter'));
    if (menu) {
      // How a map is voted for is another test's business.
      const options = menu.options.filter((option) => option.value !== 'vote');
      const option = options[next(options.length)];
      path.push(option.value);
      panel = await member.select(panel.message, option.value);
    } else if (enter) {
      const value = String(1 + next(15));
      path.push(value);
      panel = await member.submit(await member.click(panel.message, enter.label), { value });
    } else if (confirm) {
      const done = confirm.label.endsWith('…')
        ? await member.submit(await member.click(panel.message, confirm.label), { reason: 'because' })
        : await member.click(panel.message, confirm.label);
      return `${path.join(' > ')}: ${done.content.split('\n').slice(0, 2).join(' | ')}`;
    } else break;
  }
  return `${path.join(' > ')}: ${panel.content.split('\n')[0]}`;
}

/** One thing that fails once (the next time it is done). Returns what. */
function breakSomething(next: (below: number) => number): string {
  const store = ['appendEvents', 'updateMeta', 'load'] as const;
  const database = ['MatchResult.updateOne', 'MatchResult.aggregate', 'MatchResult.save', 'Rating.insertMany'];
  const discord = ['channel.send', 'message.edit', 'channels.create', 'channel.delete', 'permissionOverwrites.edit'];
  const which = next(store.length + database.length + discord.length);
  if (which < store.length) world.tournamentStore.failNext(store[which]);
  else if (which < store.length + database.length) world.db.failNext(database[which - store.length]);
  else world.discord.failNext(discord[which - store.length - database.length]);
  return [...store, ...database, ...discord][which];
}
/** Nothing fails any more that has not failed yet. */
function mend(): void {
  for (const part of [world.db, world.discord, world.tournamentStore]) {
    const { failures } = part as unknown as { failures: Map<string, Error[]> };
    failures.clear();
  }
}

const EVENINGS = Array.from({ length: Number(process.env.EVENINGS ?? 10) }, (_, index) => index + 1);
describe.each(
  EVENINGS.flatMap((seed) => [
    { seed, failing: false },
    { seed, failing: true },
  ]),
)('evening $seed, failures: $failing', ({ seed, failing }) => {
  it('ends well', async () => {
    const next = random(seed);
    world = await World.start();
    const solo = seed % 2 === 0;
    const count = solo ? 5 + next(6) : 8 + next(4);
    const players = world.players(...Array.from({ length: count }, (_, index) => `p${index + 1}`));
    const council = [appoint(world, 'judge'), appoint(world, 'deputy'), world.admin()];
    await runTournament(world, players, { options: { rated: true, ...(solo ? { team_size: 1 } : {}) } });
    const story: string[] = [];
    try {
      for (let step = 0; step < 30; step++) {
        const member = council[next(council.length)];
        const matches = liveMatches(world);
        const what = next(10);
        const broken = failing && next(2) === 0 ? breakSomething(next) : null;
        if (broken) story.push(`(${broken} fails)`);
        const act = async (): Promise<void> => {
          if (what < 3 && matches.length > 0) {
            const match = matches[next(matches.length)];
            story.push(`play ${match.encounterId}`);
            await playMatch(world, match, next(2) ? 'red' : 'blue');
            await world.advance(CLOSE_MS);
          } else if (what < 6) {
            const posts = auditPosts(world).filter((post) => post.buttons.some((button) => button.label === 'Undo'));
            if (posts.length === 0) return;
            const post = posts[next(posts.length)];
            story.push(
              `undo "${post.content.slice(0, 90)}" -> ${await wander(member, await member.click(post, 'Undo'), next)}`,
            );
          } else if (what < 9) {
            const buttons = consoleOf(world).buttons.filter(
              (button) => button.label !== 'Log' && (button.label !== 'Cancel the tournament' || next(6) === 0),
            );
            if (buttons.length === 0) return;
            const { label } = buttons[next(buttons.length)];
            story.push(`${label} ${await wander(member, await member.click(consoleOf(world), label), next)}`);
          } else if (next(3) === 0) {
            const kill = next(2) === 0;
            story.push(kill ? 'the bot dies and starts again' : 'the bot restarts');
            await world.restartBot({ kill });
            await world.advance(MINUTE);
          } else await world.advance((1 + next(7)) * MINUTE);
        };
        try {
          // Time passes while somebody waits for their answer: a post that is refused is tried again after a second.
          await world.drive(act());
        } catch (error) {
          // A player whose match could not be shown cannot press its buttons. Only then.
          if (!broken) throw error;
          story.push(`-> ${(error as Error).message.split('\n')[0]}`);
        }
        await world.advance(MESSAGE_UPDATE_MS);
        if (broken) {
          mend();
          // What a player does who sees that the message of their match is behind.
          for (const match of liveMatches(world)) {
            const behind = match.channel.history.some((message) =>
              message.buttons.some((b) => /Refresh/.test(b.label)),
            );
            if (behind) await match.players[0].tryClickIn(match.channel, /Refresh/);
          }
          await world.advance(MINUTE);
          world.logs.error.length = 0;
        }
        expect(world.logs.error).toEqual([]);
        const { record, events } = lastTournament(world);
        expect(comparable(replay(record.config, events))).toEqual(comparable(stateOf(world)));
      }

      // Take back whatever stands in the way, then play.
      const cancelled = stateOf(world).events.filter(
        (event) => event.type === 'tournamentCancelled' && !stateOf(world).reverted.includes(event.id),
      );
      for (const { id } of cancelled) {
        const panel = await council[0].slash('tournament_undo', {
          in: councilChannel(world),
          options: { event: id },
        });
        story.push(`end: ${await wander(council[0], panel, next)}`);
        await world.advance(MESSAGE_UPDATE_MS);
      }
      if (stateOf(world).paused && lastTournament(world).record.status === 'active') {
        story.push(await wander(council[0], await council[0].click(consoleOf(world), 'Resume'), next));
      }
      if (lastTournament(world).record.status === 'active') await playToEnd(world);
      await world.advance(CLOSE_MS);
      expect(lastTournament(world).record.status).toBe('completed');
      expect(world.logs.error).toEqual([]);
      await expectRatingsFollowLog(world);
    } catch (error) {
      const { rounds, final, encounters, paused } = stateOf(world);
      (error as Error).message +=
        `\n${JSON.stringify({ rounds, final, paused, encounters: Object.values(encounters).slice(-3) })}\n\nThe evening:\n${story.join('\n')}`;
      throw error;
    }
  }, 90_000);
});
