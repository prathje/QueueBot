/**
 * The council election is a setting: per gamemode in the config, and for one tournament on the console until the start.
 */
import { InteractionResult, ScriptedPlayer, TEST_GAMEMODES, World } from '../emulator';
import { appoint, consoleOf, decide, openMenu } from './council_helpers';
import {
  activeTournament,
  checkIn,
  councilChannel,
  createTournament,
  enrol,
  lastTournament,
  MINUTE,
  passStart,
  playToEnd,
  startNow,
  statusMessage,
  weeklyChannel,
} from './tournament_helpers';
import { passClose, pickAll, startWithOneVote, weeklyGamemodes } from './weekly_helpers';

let world: World;
let players: ScriptedPlayer[];
const NAMES = ['ann', 'bob', 'cat', 'dan', 'eve'];

afterEach(() => world?.dispose());

const inCouncil = (player: ScriptedPlayer): boolean => player.canSee(councilChannel(world));
const act = (player: ScriptedPlayer, action: string, ...values: string[]): Promise<InteractionResult> =>
  player.sendSelect(statusMessage(world), `t:${activeTournament(world).record.id}:${action}`, values);
const stand = (player: ScriptedPlayer): Promise<InteractionResult> => act(player, 'es');
const start = async (): Promise<void> => {
  await startNow(world);
  await checkIn(world, players);
  await passStart(world);
  await world.advance(2 * MINUTE);
};
async function begin(): Promise<void> {
  world = await startWithOneVote();
  players = world.players(...NAMES);
}
async function cup(votes: Array<[voter: number, candidate: number]>, options = {}): Promise<void> {
  await createTournament(world, { name: 'Test Cup', team_size: 1, ...options });
  await enrol(world, players);
  for (const candidate of new Set(votes.map(([, index]) => index))) await stand(players[candidate]);
  for (const [voter, candidate] of votes) await act(players[voter], 'ev', players[candidate].id);
}
const NEXT = { name: 'Next Cup', start: '2026-01-24 19:30' };

describe('the council election is a setting', () => {
  const modes = (councilElection?: boolean) =>
    TEST_GAMEMODES.map((mode) =>
      mode.id === 'duel'
        ? { ...mode, tournament: { settings: { base: { extra: { councilElection, councilMinVotes: 1 } } } } }
        : mode,
    );
  const WORDS = /elect|candidate|council\b(?! of)/i;
  /** Everything the players read, but what names the council itself. */
  const said = (): string => {
    const texts = weeklyChannel(world).history.map((message) => message.text);
    return [...texts, ...players.flatMap((player) => player.dms().map(({ content }) => content))].join('\n');
  };
  const labels = (): string[] => statusMessage(world).buttons.map(({ label }) => label ?? '');
  const setElection = (by: ScriptedPlayer, value: 'on' | 'off') =>
    decide(world, by, 'Settings', ['base', 'councilElection', value]);

  it('off in the config: no button, no field, no word about it, and nobody gets a seat', async () => {
    world = await World.start({ gamemodes: modes(false) });
    players = world.players(...NAMES);
    await createTournament(world, { name: 'Test Cup', team_size: 1 });
    await enrol(world, players);
    expect(labels().join()).not.toMatch(/council/i);
    expect((await stand(players[0])).content).toMatch(/switched off|off/i);
    await start();
    await playToEnd(world);
    expect(said()).not.toMatch(/elect|candidate/i);
    expect(lastTournament(world).meta.election).toBeUndefined();
  });

  it('for one tournament on where the config says off', async () => {
    world = await World.start({ gamemodes: modes(false) });
    players = world.players(...NAMES);
    const judge = appoint(world, 'judge');
    await createTournament(world, { name: 'Test Cup', team_size: 1 });
    await enrol(world, players);
    await setElection(judge, 'on');
    expect(labels().join()).toMatch(/council/i);
    expect((await stand(players[0])).content).toContain('You stand');
    await act(players[1], 'ev', players[0].id);
    await start();
    expect(inCouncil(players[0])).toBe(true);
    // The next one has the default of the gamemode again; the seat stays.
    await playToEnd(world);
    await createTournament(world, NEXT);
    expect(labels().join()).not.toMatch(/council/i);
    expect(inCouncil(players[0])).toBe(true);
  });

  it('switched off when players stand already: hidden and not counted; switched on again they are back', async () => {
    await begin();
    const judge = appoint(world, 'judge');
    await cup([[1, 0]]);
    await setElection(judge, 'off');
    expect(labels().join()).not.toMatch(/council/i);
    expect(statusMessage(world).text).not.toMatch(WORDS);
    expect((await act(players[2], 'ev', players[0].id)).content).not.toContain('stored');
    const menu = await openMenu(world, judge, 'Maps');
    expect(menu.message?.selects[0]?.options.map(({ label }) => label).join() ?? '').not.toMatch(/ann|election/);
    await setElection(judge, 'on');
    expect(statusMessage(world).text).toContain(players[0].mention);
    expect(activeTournament(world).meta.election?.votes?.[players[1].id]).toBe(players[0].id);
    await setElection(judge, 'off');
    await start();
    expect(inCouncil(players[0])).toBe(false);
    expect(consoleOf(world).buttons.map(({ label }) => label)).not.toContain('Maps & election');
    expect(lastTournament(world).meta.election?.result).toBeUndefined();
  });

  it('the weekly has the same default', async () => {
    const [mode, ...others] = weeklyGamemodes();
    const off = {
      ...mode,
      tournament: { ...mode.tournament, settings: { base: { extra: { councilElection: false } } } },
    };
    world = await World.start({ gamemodes: [off, ...others] as never });
    players = world.players(...NAMES);
    await pickAll(world, players, 1);
    await passClose(world);
    expect(labels().join()).not.toMatch(/council/i);
  });
});
