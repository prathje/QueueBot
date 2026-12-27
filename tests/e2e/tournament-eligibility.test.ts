/** Who may vote and contribute: one minimum of rated queue matches for every vote before the start. */
import { closesAt } from '../../src/tournament/service/meta';
import { InteractionResult, ScriptedPlayer, TEST_GAMEMODES, World } from '../emulator';
import { appoint, auditPosts, dismiss, postWith } from './council_helpers';
import { minimumOf } from '../../src/tournament/service/eligibility';
import {
  activeTournament,
  checkIn,
  councilChannel,
  createTournament,
  enrol,
  lastTournament,
  MINUTE,
  passStart,
  startNow,
  statusMessage,
  TICK_MS,
  withdraw,
} from './tournament_helpers';
import {
  advanceTo,
  closePoll,
  cycle,
  pickAll,
  POLL_CLOSE,
  pollConsole,
  pollMessage,
  pollOf,
  startWithOneVote,
  weeklyGamemodes,
} from './weekly_helpers';

let world: World;
let players: ScriptedPlayer[];
let judge: ScriptedPlayer;
let deputy: ScriptedPlayer;
const NAMES = ['ann', 'bob', 'cat', 'dan', 'eve'];

afterEach(() => world.dispose());

const models = () => (world as any).db.models;
let serial = 0;
async function played(player: ScriptedPlayer, count: number, extra = {}): Promise<void> {
  for (let n = 0; n < count; n++) {
    await models().MatchResult.insertMany([
      {
        matchId: `queue-${++serial}`,
        queueId: 'q',
        gamemodeId: 'duel',
        winningTeam: 1,
        map: 'dm_one',
        teams: { team1: [player.id], team2: ['x'] },
        players: [player.id, 'x'],
        startedAt: new Date(),
        completedAt: new Date(),
        ...extra,
      },
    ]);
  }
}
/** Counting matches fails; returns what repairs it. */
function breakCount(): () => void {
  const { MatchResult } = models();
  const real = MatchResult.find;
  MatchResult.find = (filter: any, ...rest: any[]) => {
    if (filter?.players) throw new Error('away');
    return real.call(MatchResult, filter, ...rest);
  };
  return () => void (MatchResult.find = real);
}

async function begin(tournament: Record<string, unknown> = {}, names = NAMES): Promise<void> {
  world = await startWithOneVote({
    gamemodes: TEST_GAMEMODES.map((mode) => (mode.id === 'duel' ? { ...mode, tournament } : mode)),
  });
  players = world.players(...names);
  [judge, deputy] = [appoint(world, 'judge'), appoint(world, 'deputy')];
  await createTournament(world, { name: 'Test Cup', team_size: 1 });
  await enrol(world, players);
}
const id = (): string => activeTournament(world).record.id;
/** The tournament makes room for one that opens now, by the rule as it is now. */
async function nextCup(): Promise<void> {
  await world.admin().slash('tournament_cancel', { in: councilChannel(world), options: { reason: 'next' } });
  await world.advance(TICK_MS);
  await createTournament(world, { name: 'Next Cup', team_size: 1 });
  await enrol(world, players);
}
const start = async (): Promise<void> => {
  await startNow(world);
  await checkIn(world, players);
  await passStart(world);
};
const send = (player: ScriptedPlayer, action: string, ...values: string[]): Promise<InteractionResult> =>
  player.sendSelect(statusMessage(world), `t:${id()}:${action}`, values);
const stand = (player: ScriptedPlayer): Promise<InteractionResult> =>
  player.sendClick(statusMessage(world), `t:${id()}:es`);
const consoleMessage = () =>
  councilChannel(world).history.find((message) => message.buttons.some(({ label }) => label === 'Who may vote'))!;
/** The council sets the minimum, by the button, the form and the confirm step. */
async function setMinimum(by: ScriptedPlayer, matches: number | string): Promise<InteractionResult> {
  const preview = await by.submit(await by.click(consoleMessage(), 'Who may vote'), { matches: String(matches) });
  if (!preview.message || preview.message.buttons.length === 0) return preview;
  return by.click(preview.message, 'Confirm');
}
/** An administrator changes the config, and the bot starts again. */
async function configure(minRatedMatches: number): Promise<void> {
  (world as any).gamemodes = (world as any).gamemodes.map((mode: any) =>
    mode.id === 'duel' ? { ...mode, tournament: { ...mode.tournament, minRatedMatches } } : mode,
  );
  await world.restartBot();
}
const alerts = (): string[] => world.channel('queuebot-alerts').history.map((message) => message.content);

describe('the rule', () => {
  it('is off by default: an account without a match takes part in everything', async () => {
    await begin();
    expect((await send(players[0], 'mp', 'ctf_one')).content).toContain('You proposed');
    expect((await stand(players[0])).content).toContain('You stand');
    expect((await players[0].click(statusMessage(world), '🗺️ Maps')).content).not.toContain('rated queue match');
  });

  it('refuses every vote and contribution alike, privately, with the count and the minimum', async () => {
    await begin({ minRatedMatches: 3 });
    const [ann, bob] = players;
    await played(ann, 3);
    await send(ann, 'mp', 'ctf_one');
    await stand(ann);
    await played(bob, 1);
    await played(bob, 5, { rated: false });
    await played(bob, 5, { tournamentId: 't', encounterId: 'e', gameNumber: 1 });
    await played(bob, 5, { gamemodeId: 'arena' });
    const before = JSON.stringify(activeTournament(world).meta);
    for (const answer of [await send(bob, 'mp', 'dm_two'), await stand(bob), await send(bob, 'ev', ann.id)]) {
      expect(answer.content).toContain('you have played 1 of the 3 rated queue matches');
      expect(answer.message!.ephemeral).toBe(true);
    }
    expect(JSON.stringify(activeTournament(world).meta)).toBe(before);
    expect((await bob.click(statusMessage(world), '🗳️ Council')).content).toContain('you have 1');

    await startNow(world);
    await checkIn(world, [bob]);
    expect((await send(bob, 'mv', 'ctf_one')).content).toContain('you have played 1 of the 3 rated queue matches');
    expect(activeTournament(world).meta.mapVote?.votes).toEqual({});
    await played(bob, 2);
    expect((await send(bob, 'mv', 'ctf_one')).content).toContain('Your votes are stored');
    expect((await send(bob, 'ev', ann.id)).content).toContain('Your vote is stored');
  });

  it('reads the older name of the setting, for every vote', async () => {
    await begin({ weekly: { enabled: false, minRatedMatchesToVote: 1 } });
    expect((await stand(players[0])).content).toContain('0 of the 1 rated queue match ');
  });

  it('lets everybody take back what they did', async () => {
    await begin();
    const [ann, bob] = players;
    await stand(ann);
    await send(bob, 'ev', ann.id);
    await send(bob, 'mp', 'ctf_one');
    await startNow(world, 30);
    await checkIn(world, [bob]);
    await send(bob, 'mv', 'ctf_one');
    // The administrator raises it, which holds at once after the restart.
    await configure(2);
    expect((await stand(players[2])).content).toContain('0 of the 2');
    expect((await send(bob, 'ev')).content).toContain('You vote for nobody now');
    expect((await send(bob, 'mv')).content).toContain('You vote for no map now');
    expect((await ann.sendClick(statusMessage(world), `t:${id()}:ew`)).content).toContain('do not stand any more');
  });

  it('two quick clicks of one player are carried out in their order', async () => {
    await begin({ minRatedMatches: 1 });
    await played(players[0], 1);
    await send(players[0], 'mp', 'ctf_one');
    await startNow(world);
    await checkIn(world, players);
    await Promise.all([send(players[0], 'mv'), send(players[0], 'mv', 'ctf_one')]);
    expect(activeTournament(world).meta.mapVote?.votes[players[0].id]).toEqual(['ctf_one']);
  });
});

describe('the council changes it', () => {
  it('with a post that another member can undo; the last decision that stands counts', async () => {
    await begin({ minRatedMatches: 1 });
    expect((await setMinimum(judge, 1)).content).toContain('like this already');
    expect((await setMinimum(judge, 'many')).content).toContain('whole number');
    expect((await setMinimum(judge, 1001)).content).toContain('whole number');
    expect((await setMinimum(judge, 4)).content).toContain('players with at least 4 rated queue matches');
    await world.advance(TICK_MS);
    const first = postWith(world, 'at least 4 rated queue matches');
    expect(first.content).toContain(judge.mention);
    await nextCup();
    expect((await stand(players[0])).content).toContain('0 of the 4');
    await setMinimum(deputy, 0);
    await nextCup();
    expect((await stand(players[0])).content).toContain('You stand');
    // The older one is undone first: the newer one still holds.
    await deputy.click(first, 'Undo');
    await nextCup();
    expect((await stand(players[1])).content).toContain('You stand');
    await judge.click(postWith(world, 'let everybody vote'), 'Undo');
    await nextCup();
    expect((await stand(players[2])).content).toContain('0 of the 1');
    await world.advance(TICK_MS);
    expect(auditPosts(world).filter((post) => post.content.includes('undid `q'))).toHaveLength(2);
    expect((await judge.slash('tournament_log', { in: councilChannel(world) })).content).toContain('`q2`');
  });

  it('with /tournament_undo, also after a restart', async () => {
    await begin();
    await setMinimum(judge, 4);
    await world.restartBot({ kill: true });
    await world.advance(TICK_MS);
    await nextCup();
    expect((await stand(players[0])).content).toContain('0 of the 4');
    const options = { in: councilChannel(world), options: { event: 'q1' } };
    await deputy.click((await deputy.slash('tournament_undo', options)).message!, 'Undo');
    await nextCup();
    expect((await stand(players[0])).content).toContain('You stand');
    expect((await deputy.slash('tournament_undo', options)).content).toContain('undone already');
  });

  it('not with a menu from before somebody else changed it', async () => {
    await begin();
    const preview = await judge.submit(await judge.click(consoleMessage(), 'Who may vote'), { matches: '5' });
    await setMinimum(deputy, 2);
    expect((await judge.click(preview.message!, 'Confirm')).content).toContain('Somebody changed it');
    expect(cycle(world)?.ruleActions).toHaveLength(1);
  });

  it('undoing it, and undoing that, in any order, each with a post of its own', async () => {
    await begin({ minRatedMatches: 1 });
    await setMinimum(judge, 4);
    const now = () => minimumOf(cycle(world)! as any, { tournament: { minRatedMatches: 1 } } as any);
    await setMinimum(deputy, 7);
    await world.advance(TICK_MS);
    const [four, seven] = ['at least 4 rated queue matches vote', 'at least 7 rated'].map((text) =>
      postWith(world, text),
    );
    const undo = async (by: ScriptedPlayer, post = postWith(world, 'undid `q')) => {
      const { content } = await by.click(post, 'Undo');
      await world.advance(TICK_MS);
      return content;
    };
    await undo(judge, seven);
    expect(now()).toBe(4);
    const undoneSeven = postWith(world, 'undid `q2`');
    await undo(deputy, four);
    expect(now()).toBe(1);
    // The undo of the newer one is taken back first; then that one is undone again.
    await undo(world.admin(), undoneSeven);
    expect(now()).toBe(7);
    await undo(judge, postWith(world, 'the undo of `q2`'));
    expect(now()).toBe(1);
    await undo(judge, postWith(world, 'undid `q1`'));
    expect(now()).toBe(4);
    await world.restartBot({ kill: true });
    expect(now()).toBe(4);
    const log = await judge.slash('tournament_log', { in: councilChannel(world) });
    expect(log.content).toContain('the undo of `q2`');
    const { ruleActions } = cycle(world)!;
    expect(ruleActions!.map(({ id }) => id)).toEqual(['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7']);
    // Two at once: one undo.
    const { customId } = four.button('Undo');
    const both = await Promise.all([judge.sendClick(four, customId), deputy.sendClick(four, customId)]);
    expect(both.filter(({ content }) => content.startsWith('Undone'))).toHaveLength(1);
    expect(now()).toBe(1);
  });

  it('D5 nothing about what is open already: the poll and the tournament keep their rule, the next ones have it', async () => {
    await begin();
    const [ann, bob] = players;
    await stand(ann);
    await send(bob, 'ev', ann.id);
    const preview = await judge.submit(await judge.click(consoleMessage(), 'Who may vote'), { matches: '1000' });
    expect(preview.content).toContain('keep the rule they opened with');
    await judge.click(preview.message!, 'Confirm');
    await world.restartBot({ kill: true });
    expect((await stand(bob)).content).toContain('You stand');
    expect((await bob.click(statusMessage(world), '🗳️ Council')).content).not.toContain('rated queue match');
    await start();
    expect(lastTournament(world).meta.election?.result?.winners.map(({ playerId }) => playerId)).toEqual([ann.id]);
  });

  it('for the polls after the one that is open, which shows both rules on its console', async () => {
    world = await World.start({ gamemodes: weeklyGamemodes() });
    players = world.players(...NAMES);
    judge = appoint(world, 'judge');
    await pickAll(world, players, 1);
    await setMinimum(judge, 1);
    await world.advance(TICK_MS);
    expect(pollMessage(world).text).not.toContain('rated queue match');
    expect(pollConsole(world).embed?.description).toContain('**everybody**');
    expect(pollConsole(world).embed?.description).toContain('at least 1 rated queue match');
    const { id: first } = pollOf(world);
    await advanceTo(world, POLL_CLOSE + 2 * MINUTE);
    expect(world.tournamentData.tournaments.size).toBe(1);
    // The tournament the poll led to opened after the change.
    expect((await stand(players[0])).content).toContain('0 of the 1');
    await world.admin().slash('tournament_cancel', { in: councilChannel(world), options: { reason: 'rain' } });
    await world.advance(2 * TICK_MS);
    expect(pollOf(world).id).not.toBe(first);
    expect(pollMessage(world).text).toContain('at least 1 rated queue match here count');
    await pickAll(world, players, 1);
    expect(pollOf(world).votes).toEqual({});
  });
});

describe('when the votes are counted', () => {
  it('attack: votes and candidacies from before the config had a higher minimum do not count', async () => {
    await begin();
    const [ann, bob, cat, dan, mallory] = players;
    for (const player of [ann, bob, cat, dan]) await played(player, 2);
    await stand(mallory);
    await stand(ann);
    for (const voter of [mallory, bob]) await send(voter, 'ev', mallory.id);
    await send(cat, 'ev', ann.id);
    await send(mallory, 'mp', 'ctf_one');
    await send(ann, 'mp', 'dm_two');
    await send(bob, 'mp', 'ctf_two');
    await send(cat, 'mp', 'ctf_three');
    await startNow(world, 30);
    await checkIn(world, players);
    await send(mallory, 'mv', 'ctf_one');
    for (const voter of [ann, bob, cat]) await send(voter, 'mv', 'dm_two', 'ctf_two', 'ctf_three');
    await configure(2);
    await passStart(world, 30);
    const { meta } = lastTournament(world);
    expect(meta.election?.result?.winners.map(({ playerId }) => playerId)).toEqual([ann.id]);
    expect(meta.run?.mapPool?.slice().sort()).toEqual(['ctf_three', 'ctf_two', 'dm_two']);
    expect(mallory.canSee(councilChannel(world))).toBe(false);
  });

  it('the map of a player who withdrew can still be voted for and played, their vote is gone', async () => {
    await begin({ minRatedMatches: 1 }, [...NAMES, 'fay']);
    for (const player of players) await played(player, 1);
    const fay = players[5];
    await send(players[0], 'mp', 'ctf_one');
    await send(players[1], 'mp', 'dm_two');
    await send(fay, 'mp', 'ctf_two');
    await startNow(world);
    await checkIn(world, players);
    await send(fay, 'mv', 'ctf_two', 'dm_two');
    await withdraw(world, fay);
    await send(players[0], 'mv', 'ctf_one', 'ctf_two');
    await send(players[1], 'mv', 'ctf_one', 'dm_two');
    await send(players[2], 'mv', 'ctf_one', 'ctf_two');
    await passStart(world);
    // With the votes of fay it would be a tie at the second place, won by dm_two, which was proposed first.
    expect(lastTournament(world).meta.run?.mapPool).toEqual(['ctf_one', 'ctf_two', 'dm_two']);
  });

  it('the start waits when it cannot be looked up, and not longer than five minutes', async () => {
    await begin({ minRatedMatches: 1 });
    breakCount();
    await stand(players[0]);
    await send(players[1], 'ev', players[0].id);
    await start();
    expect(activeTournament(world).meta.phase).toBe('checkin');
    await world.restartBot({ kill: true });
    await world.advance(3 * MINUTE);
    expect(activeTournament(world).meta.phase).toBe('checkin');
    await world.advance(3 * MINUTE);
    const { meta } = activeTournament(world);
    expect(meta.phase).toBe('running');
    expect(meta.run!.startedAt - closesAt(meta)).toBeLessThanOrEqual(6 * MINUTE);
    // Then every vote counts, and the administrators know.
    expect(meta.election?.result?.winners).toHaveLength(1);
    expect(alerts().filter((text) => text.includes('TOURNAMENT START WAITS'))).toHaveLength(1);
    expect(alerts().filter((text) => text.includes('WITHOUT THE MINIMUM OF MATCHES'))).toHaveLength(1);
  });

  it('it starts as soon as it can be looked up, and who has too few does not count', async () => {
    await begin({ minRatedMatches: 1 });
    const repair = breakCount();
    await stand(players[0]);
    await send(players[1], 'ev', players[0].id);
    await start();
    repair();
    await world.advance(2 * MINUTE);
    const { meta } = activeTournament(world);
    expect(meta.phase).toBe('running');
    expect(meta.election?.result?.winners).toEqual([]);
  });

  it('nobody waits for a failing database when nobody voted, or when there is no minimum', async () => {
    await begin({ minRatedMatches: 1 });
    breakCount();
    await start();
    expect(activeTournament(world).meta.phase).toBe('running');
  });
});

describe('attacks', () => {
  it('leaving and signing up again, or leaving the server and coming back, makes nobody eligible', async () => {
    await begin({ minRatedMatches: 2 });
    const [mallory] = players;
    await played(mallory, 1);
    await withdraw(world, mallory);
    await enrol(world, [mallory]);
    expect((await stand(mallory)).content).toContain('1 of the 2');
    expect((await send(mallory, 'mp', 'ctf_one')).content).toContain('1 of the 2');
    expect(activeTournament(world).meta.mapVote).toBeUndefined();
  });

  it('players change nothing about the rule, whatever they send', async () => {
    await begin({ minRatedMatches: 2 });
    const [mallory] = players;
    await setMinimum(judge, 3);
    const before = JSON.stringify(cycle(world)?.ruleActions);
    const message = statusMessage(world);
    for (const action of ['qs', 'qv', 'qc:0.3', 'qu:q1', 'qc:0.2', 'qu:__proto__']) {
      const forged = `t:${id()}:${action}`;
      const answers = [
        await mallory.sendClick(message, forged),
        await mallory.sendSelect(message, forged, ['0']),
        await mallory.sendModal(message.channel as any, forged, { matches: '0' }),
      ];
      for (const answer of answers) {
        expect(answer.modal).toBeNull();
        expect(answer.content).toMatch(/council/i);
      }
    }
    expect(JSON.stringify(cycle(world)?.ruleActions)).toBe(before);
    // Nor does a made-up number of a council member.
    for (const arg of ['-1.3', '9999.3', '1e3.3', '', '0']) {
      await judge.sendClick(consoleMessage(), `t:${id()}:qc:${arg}`);
    }
    expect(JSON.stringify(cycle(world)?.ruleActions)).toBe(before);
  });

  it('who is dismissed with the confirm step open decides nothing', async () => {
    await begin();
    const preview = await judge.submit(await judge.click(consoleMessage(), 'Who may vote'), { matches: '5' });
    const { customId } = preview.message!.button('Confirm');
    dismiss(world, judge);
    expect((await judge.sendClick(statusMessage(world), customId)).content).toMatch(/council/i);
    expect(cycle(world)?.ruleActions ?? []).toEqual([]);
  });

  it('an early close does not let votes through that do not count', async () => {
    world = await World.start({ gamemodes: weeklyGamemodes({}, { teamSize: 1, minRatedMatches: 1 }) });
    const socks = world.players('s1', 's2', 's3', 's4', 's5');
    const repair = breakCount();
    await pickAll(world, socks, 1);
    repair();
    expect(Object.keys(pollOf(world).votes)).toHaveLength(5);
    await closePoll(world);
    await world.advance(12 * MINUTE);
    expect(pollOf(world)).toMatchObject({ state: 'open', closesAt: POLL_CLOSE });
    expect(world.tournamentData.tournaments.size).toBe(0);
  });
});
