/** From the eighth review: decisions of the council around check-in, and 3v3 teams that are short when it closes. */
import { DEFAULT_GAMEMODE_CONFIGS } from '../../src/bot';
import { GamemodeConfig } from '../../src/types';
import { InteractionResult, ScriptedPlayer, World } from '../emulator';
import { appoint, decide, postWith, undo } from './council_helpers';
import { MESSAGE_UPDATE_MS } from './helpers';
import {
  checkIn,
  CHECKIN_AT,
  coreState,
  createTournament,
  enrol,
  FIRST_MATCHES_AT,
  lastTournament,
  liveMatches,
  startNow,
  statusMessage,
  TICK_MS,
} from './tournament_helpers';
import { advanceTo } from './weekly_helpers';

const GCTF = DEFAULT_GAMEMODE_CONFIGS.find(({ id }) => id === 'gctf') as GamemodeConfig;
const gctf = (tournament: GamemodeConfig['tournament'] = {}): GamemodeConfig[] => [
  { ...GCTF, id: 'duel', pingRole: 'duel-lfg', tournament: { enabled: true, ...tournament } },
];
let world: World;
let players: ScriptedPlayer[];
let judge: ScriptedPlayer;
const begin = async (count: number, options = {}, tournament: GamemodeConfig['tournament'] = {}) => {
  world = await World.start({ gamemodes: gctf(tournament) });
  players = world.players(...Array.from({ length: count }, (_, i) => `n${String(i + 1).padStart(2, '0')}`));
  await createTournament(world, { name: 'Test Cup', ...options });
  await enrol(world, players);
  judge = appoint(world, 'judge');
};
const meta = () => lastTournament(world).meta;
const state = () => coreState(lastTournament(world));
const inTeams = () => state().teams.flatMap((t) => t.players);
const open = (p: ScriptedPlayer): Promise<InteractionResult> => p.click(statusMessage(world), '👥 Team');
const teamUp = async (name: string, captain: ScriptedPlayer, ...mates: ScriptedPlayer[]) => {
  await captain.submit(await captain.click((await open(captain)).message!, 'Make a team'), { name });
  for (const mate of mates) {
    await captain.selectUser((await open(captain)).message!, mate);
    await mate.click((await open(mate)).message!, `Join ${name}`);
  }
};
const team = (p: ScriptedPlayer) => state().teams.find((t) => t.players.includes(p.id));
afterEach(() => world.dispose());

describe('a check-in belongs to one start', () => {
  /** Check-in is opened early by mistake, everybody checks in, and the start goes back to where it was. */
  const early = async (remove: boolean) => {
    await begin(5, { team_size: 1 });
    await startNow(world, 30);
    expect(meta().phase).toBe('checkin');
    await checkIn(world, players);
    if (remove) await decide(world, judge, 'Players & teams', [players[0].id, 'banned']);
    await undo(world, judge, postWith(world, 'moved the start'));
    expect(meta().phase).toBe('registration');
    for (const p of players.slice(1)) expect(meta().enrolments[p.id].checkedInAt).toBeUndefined();
  };
  it('the undo of a removal does not bring back the check-in for a start that was moved away', async () => {
    await early(true);
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    expect(meta().phase).toBe('checkin');
    await undo(world, judge, postWith(world, /removed .* from the sign-up list/));
    expect(meta().enrolments[players[0].id].status).toBe('enrolled');
    expect(meta().enrolments[players[1].id].checkedInAt).toBeUndefined();
    expect(meta().enrolments[players[0].id].checkedInAt).toBeUndefined();
  });
  it('control: undone while check-in is closed, it does not', async () => {
    await early(true);
    await undo(world, judge, postWith(world, /removed .* from the sign-up list/));
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    expect(meta().enrolments[players[0].id].checkedInAt).toBeUndefined();
  });
  it('undo of the undo brings the check-ins back', async () => {
    await early(false);
    await undo(world, judge, postWith(world, /undid/));
    expect(meta().phase).toBe('checkin');
    for (const p of players) expect(meta().enrolments[p.id].checkedInAt).toBeDefined();
  });
});

it('a start that is moved to the next day while check-in is open: check-in is 15 minutes before that start again', async () => {
  await begin(5, { team_size: 1 });
  await advanceTo(world, CHECKIN_AT + TICK_MS);
  await checkIn(world, players);
  await decide(world, judge, 'Move the start', ['=2026-01-18 19:30']);
  await world.advance(12 * 60 * 60_000);
  expect(meta().phase).toBe('registration');
  expect(meta().enrolments[players[0].id].checkedInAt).toBeUndefined();
});

describe('auto', () => {
  it('fallback: a team of three with two there stays a pair; three there are dissolved', async () => {
    await begin(12, {}, { teamSizeMode: 'auto' });
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    await teamUp('Trio', players[0], players[1], players[2]);
    await teamUp('Full', players[3], players[4], players[5]);
    await checkIn(
      world,
      [0, 1, 3, 4, 5, 6, 7, 8].map((i) => players[i]),
    );
    await advanceTo(world, FIRST_MATCHES_AT + TICK_MS + MESSAGE_UPDATE_MS);
    expect(meta().phase).toBe('running');
    expect(state().teams.map((t) => t.players.length)).toEqual([2, 2, 2, 2]);
    expect(team(players[0])).toEqual(team(players[1]));
    expect(team(players[0])!.name).toBe('Trio');
    expect(world.logs.error).toEqual([]);
  });
  it('three: a team with two of three at the close is completed; the late one is not a standby in its place', async () => {
    await begin(14, { team_size: 3 });
    await teamUp('Trio', players[0], players[1], players[2]);
    await advanceTo(world, CHECKIN_AT + TICK_MS);
    await checkIn(
      world,
      players.filter((_, i) => i !== 2),
    );
    await advanceTo(world, FIRST_MATCHES_AT + TICK_MS + MESSAGE_UPDATE_MS);
    expect(state().teams.map((t) => t.players.length)).toEqual([3, 3, 3, 3]);
    expect(team(players[0])).toEqual(team(players[1]));
    expect(inTeams()).not.toContain(players[2].id);
    expect(state().standby.map((id) => world.playerById(id).name)).toEqual(['n14']);
    expect(liveMatches(world)).toHaveLength(2);
    expect(liveMatches(world)[0].players).toHaveLength(6);
  });
});
