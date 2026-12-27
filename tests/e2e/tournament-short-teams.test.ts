/**
 * Substitution is a decision of the council: what a team with an open place costs the evening, the buttons that fill it,
 * and players who try to press them, to get a friend in, or to hold the round up.
 */
import { InteractionResult, ScriptedPlayer, TEST_GAMEMODES, World } from '../emulator';
import {
  appoint,
  comparable,
  confirmMenu,
  consoleOf,
  decide,
  dismiss,
  fillOpenPlace,
  openMenu,
  placeQuestion,
  postWith,
  stateOf,
  undo,
} from './council_helpers';
import { MESSAGE_UPDATE_MS } from './helpers';
import {
  activeTournament,
  CLOSE_MS,
  councilNotes,
  dmTexts,
  lastTournament,
  liveMatches,
  liveMatchOf,
  MINUTE,
  playMatch,
  playToEnd,
  queueBlockOf,
  readyMatch,
  runTournament,
  statusMessage,
  TICK_MS,
  TOURNAMENT_READY_MS,
} from './tournament_helpers';

let world: World;
let players: ScriptedPlayer[];
let judge: ScriptedPlayer;
let deputy: ScriptedPlayer;

/** Between two rounds. */
const BREAK_MS = 5 * MINUTE;

const names = (count: number): string[] => Array.from({ length: count }, (_, index) => `p${index + 1}`);
const withExtra = (extra: Record<string, unknown>) => [
  { ...TEST_GAMEMODES[0], tournament: { settings: { base: { maxTeams: 4, extra } } } },
];
const events = (type: string) => lastTournament(world).events.filter((event) => event.type === type);
const council = (text: string): string[] => councilNotes(world).filter((note) => note.includes(text));
const teamNow = (teamId: string) => stateOf(world).teams.find((team) => team.id === teamId)!;
const teamIdOf = (player: ScriptedPlayer): string =>
  stateOf(world).teams.find((team) => team.players.includes(player.id))!.id;
const isLive = (encounterId: string): boolean => liveMatches(world).some((match) => match.encounterId === encounterId);

async function run(count: number, extra: Record<string, unknown> = {}): Promise<void> {
  world = await World.start({ gamemodes: withExtra(extra) });
  players = world.players(...names(count));
  await runTournament(world, players, { options: { rated: false } });
  judge = appoint(world, 'judge');
  deputy = appoint(world, 'deputy');
}

async function drop(player: ScriptedPlayer): Promise<InteractionResult> {
  const asked = await player.click(statusMessage(world), 'Withdraw');
  return player.click(asked.message!, asked.message!.buttons[0].label);
}

/** Somebody leaves before the first match has begun. */
async function shortTeam() {
  const quitter = players[0];
  const match = liveMatchOf(world, quitter);
  const teamId = teamIdOf(quitter);
  const mate = world.playerById(teamNow(teamId).players.find((id) => id !== quitter.id)!);
  await drop(quitter);
  await world.advance(TICK_MS);
  return { quitter, match, teamId, mate };
}

/** A click with a custom id that no button of this player shows. */
const forge = (player: ScriptedPlayer, action: string): Promise<InteractionResult> =>
  player.sendClick(statusMessage(world), `t:${activeTournament(world).record.id}:${action}`);

describe('the council fills a place', () => {
  it('with one click and a confirmation; in the log, with a post and an Undo; the match starts at once', async () => {
    await run(11);
    const { match, teamId, mate } = await shortTeam();
    expect(stateOf(world).standby).toEqual([players[8], players[9], players[10]].map(({ id }) => id));
    expect(placeQuestion(world).content).toContain(
      `The standby players in their order: ${players[8].mention} ${players[9].mention} ${players[10].mention}`,
    );
    expect(placeQuestion(world).buttons.map(({ label }) => label)).toEqual([
      'Replace with p9',
      'Replace with p10',
      'Replace with p11',
    ]);
    const before = comparable(stateOf(world));
    // The council is free in its choice.
    const panel = await judge.click(placeQuestion(world), 'Replace with p10');
    expect(panel.text).toContain('gets the open place');
    expect(comparable(stateOf(world))).toEqual(before);
    await confirmMenu(world, judge, panel);

    expect(teamNow(teamId).players).toEqual([mate.id, players[9].id]);
    expect(stateOf(world).standby).toEqual([players[8].id, players[10].id]);
    expect(liveMatchOf(world, players[9]).encounterId).toBe(match.encounterId);
    expect(postWith(world, 'the open place in').content).toContain(judge.mention);
    expect(queueBlockOf(world, players[9])).not.toBeNull();

    // Another council member takes it back: the place is open, the place in the list is the old one.
    await undo(world, deputy, postWith(world, 'the open place in'));
    expect(comparable(stateOf(world))).toEqual(before);
    expect(isLive(match.encounterId)).toBe(false);
    await fillOpenPlace(world, deputy, 'p9');
    expect(teamNow(teamId).players).toEqual([mate.id, players[8].id]);
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
  });

  it('the same from the console; two members who click at once fill it once', async () => {
    await run(10);
    const { teamId, mate } = await shortTeam();
    const one = await openMenu(world, judge, 'Players & teams', teamId, `fill:${players[8].id}`);
    const other = await openMenu(world, deputy, 'Players & teams', teamId, `fill:${players[9].id}`);
    const [first, second] = await Promise.all([
      judge.click(one.message!, 'Confirm'),
      deputy.click(other.message!, 'Confirm'),
    ]);
    expect(first.content).toMatch(/^✅/);
    expect(second.content).toContain('Nothing was changed');
    expect(teamNow(teamId).players).toEqual([mate.id, players[8].id]);
    expect(events('placeFilled')).toHaveLength(1);
  });

  it('a running game stands: who gets the place plays from the next match on', async () => {
    await run(9);
    const match = liveMatches(world)[0];
    for (const other of liveMatches(world).slice(1)) await playMatch(world, other, 'red');
    await readyMatch(world, match);
    const teamId = teamIdOf(match.red[0]);
    await drop(match.red[0]);
    await world.advance(TICK_MS);
    await fillOpenPlace(world, judge);
    expect(match.doc().state).toBe('in_progress');
    for (const player of [match.red[1], ...match.blue]) await player.clickIn(match.channel, 'Red Wins');
    await world.advance(CLOSE_MS + TICK_MS);
    expect(stateOf(world).encounters[match.encounterId].games).toMatchObject([{ result: { winner: 'A' } }]);
    await world.advance(CLOSE_MS + BREAK_MS + MESSAGE_UPDATE_MS);
    expect(teamNow(teamId).players).toContain(players[8].id);
    expect(liveMatchOf(world, players[8]).players).toContain(match.red[1]);
  });
});

describe('the council starts a running game again', () => {
  it('with the substitution made since it began; who left has no part in the new match', async () => {
    await run(9);
    const match = liveMatches(world)[0];
    const [quitter, mate] = match.red;
    await readyMatch(world, match);
    await drop(quitter);
    await world.advance(TICK_MS);
    await fillOpenPlace(world, judge);
    const panel = await openMenu(world, judge, 'Matches & results', match.encounterId, 'restart');
    expect(panel.text).toContain('teams as they are now');
    expect(panel.text).toContain(players[8].mention);
    expect(panel.text).not.toContain(quitter.mention);
    await confirmMenu(world, judge, panel);
    const again = liveMatchOf(world, players[8]);
    expect(again.encounterId).toBe(match.encounterId);
    expect(again.id).not.toBe(match.id);
    expect(again.red.map(({ id }) => id).sort()).toEqual([mate.id, players[8].id].sort());
    expect(match.doc()).toMatchObject({ outcome: 'cancelled' });
    // The result of the old one cannot count any more.
    await playMatch(world, again, 'red');
    await world.advance(CLOSE_MS + TICK_MS);
    expect(stateOf(world).encounters[match.encounterId].games).toMatchObject([
      { matchId: again.id, result: { winner: 'A' } },
    ]);
  });

  it('the same for a player who was replaced while the game was running', async () => {
    await run(9);
    const match = liveMatches(world)[0];
    const [out, mate] = match.blue;
    await readyMatch(world, match);
    await decide(world, judge, 'Players & teams', [teamIdOf(out), `p:${out.id}`, `sub:${players[8].id}`]);
    expect(match.doc().state).toBe('in_progress');
    await decide(world, deputy, 'Matches & results', [match.encounterId, 'restart']);
    const again = liveMatchOf(world, players[8]);
    expect(again.blue.map(({ id }) => id).sort()).toEqual([mate.id, players[8].id].sort());
  });

  it('with a place still open: it says so, waits the whole time from then on, and starts when the place is filled', async () => {
    await run(9);
    const match = liveMatches(world)[0];
    await readyMatch(world, match);
    await drop(match.red[0]);
    await world.advance(10 * MINUTE);
    const panel = await openMenu(world, judge, 'Matches & results', match.encounterId, 'restart');
    expect(panel.text).toContain('before you have filled the open place');
    await confirmMenu(world, judge, panel);
    await world.advance(4 * MINUTE);
    expect(stateOf(world).encounters[match.encounterId].forfeit).toBeNull();
    await fillOpenPlace(world, judge);
    expect(liveMatchOf(world, players[8]).encounterId).toBe(match.encounterId);
  });
});

describe('a team that stays short', () => {
  it('its match waits five minutes, is forfeited, and an undo of that gives the council the time again', async () => {
    await run(9);
    const { match, teamId } = await shortTeam();
    const encounter = () => stateOf(world).encounters[match.encounterId];
    await world.advance(4 * MINUTE);
    expect(encounter().forfeit).toBeNull();
    await world.advance(MINUTE);
    expect(encounter().forfeit).not.toBeNull();
    expect(teamNow(teamId).withdrawn).toBe(false);

    await undo(world, judge, postWith(world, 'the place in the team was still open'));
    await world.advance(4 * MINUTE);
    expect(encounter().forfeit).toBeNull();
    expect(
      stateOf(world).noShows.filter((noShow) => noShow.teamId === teamId && noShow.kind === 'missedReadyUp'),
    ).toEqual([]);
    await fillOpenPlace(world, judge);
    expect(isLive(match.encounterId)).toBe(true);
  });

  it('a pause stops the clock', async () => {
    await run(9);
    const { match } = await shortTeam();
    await decide(world, judge, 'Pause');
    await world.advance(20 * MINUTE);
    expect(stateOf(world).encounters[match.encounterId].forfeit).toBeNull();
    await decide(world, judge, 'Resume');
    await world.advance(4 * MINUTE);
    expect(stateOf(world).encounters[match.encounterId].forfeit).toBeNull();
    await world.advance(MINUTE + TICK_MS);
    expect(stateOf(world).encounters[match.encounterId].forfeit).not.toBeNull();
  });

  it('a restart of the bot does not ask twice, and gives the time again', async () => {
    await run(9);
    const { match, teamId } = await shortTeam();
    await world.advance(4 * MINUTE);
    await world.restartBot({ kill: true });
    await world.advance(2 * MINUTE);
    expect(stateOf(world).encounters[match.encounterId].forfeit).toBeNull();
    expect(council('is short of a player (left:')).toHaveLength(1);
    // The old button still works.
    await fillOpenPlace(world, judge);
    expect(teamNow(teamId).players).toContain(players[8].id);
  });

  it('the council changes how long: 1 minute from the console, with Undo', async () => {
    await run(9);
    await decide(world, judge, 'Settings', ['base', 'shortTeamWaitMinutes', '=1']);
    const { match } = await shortTeam();
    await world.advance(MINUTE);
    expect(stateOf(world).encounters[match.encounterId].forfeit).not.toBeNull();
    await undo(world, deputy, postWith(world, 'the place in the team was still open'));
    await undo(world, deputy, postWith(world, 'changed'));
    await world.advance(3 * MINUTE);
    expect(stateOf(world).encounters[match.encounterId].forfeit).toBeNull();
  });

  it('where the council decides about timeouts nothing is forfeited', async () => {
    await run(9, { onReadyTimeout: 'council' });
    const { match } = await shortTeam();
    await world.advance(30 * MINUTE);
    expect(stateOf(world).encounters[match.encounterId].forfeit).toBeNull();
    expect(placeQuestion(world).content).toContain('Its matches wait until then');
    await fillOpenPlace(world, judge);
    expect(isLive(match.encounterId)).toBe(true);
  });

  it('attack: a short team cannot stall the round: at most one wait, then the others go on to the end', async () => {
    await run(8);
    const { teamId } = await shortTeam();
    const from = Date.now();
    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    await world.advance(5 * MINUTE + 2 * TICK_MS);
    expect(stateOf(world).rounds.length).toBeGreaterThan(1);
    expect(Date.now() - from).toBeLessThan(8 * MINUTE);
    // The second one was due after the break, and did not wait.
    await world.advance(BREAK_MS + TICK_MS);
    expect(teamNow(teamId).withdrawn).toBe(true);
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
  });
});

describe('who does not turn up', () => {
  it('keeps the place; at the limit the team is out, also with standby players waiting', async () => {
    await run(9);
    const match = liveMatches(world)[0];
    const ghost = match.red[0];
    const teamId = teamIdOf(ghost);
    for (const other of liveMatches(world).slice(1)) await playMatch(world, other, 'red');
    for (const player of [match.red[1], ...match.blue]) await player.clickIn(match.channel, 'Ready');
    await world.advance(TOURNAMENT_READY_MS + CLOSE_MS + TICK_MS);
    expect(teamNow(teamId).players).toContain(ghost.id);
    expect(stateOf(world).standby).toEqual([players[8].id]);

    await world.advance(BREAK_MS);
    const next = liveMatchOf(world, ghost);
    for (const player of next.players) if (player !== ghost) await player.clickIn(next.channel, 'Ready');
    await world.advance(TOURNAMENT_READY_MS + CLOSE_MS + TICK_MS);
    expect(teamNow(teamId).withdrawn).toBe(true);
    expect(council('is out: it missed 2 ready-ups')).toHaveLength(1);
    expect(events('playerSubstituted')).toEqual([]);
    expect(events('placeFilled')).toEqual([]);
  });

  it('is replaced with the button, or not when they left meanwhile; the button says so', async () => {
    await run(10);
    const match = liveMatches(world)[0];
    const ghost = match.red[0];
    for (const other of liveMatches(world).slice(1)) await playMatch(world, other, 'red');
    for (const player of match.players) if (player !== ghost) await player.clickIn(match.channel, 'Ready');
    await world.advance(TOURNAMENT_READY_MS + CLOSE_MS + TICK_MS);
    const proposal = postWith(world, `${ghost.mention} stays in the team`);
    await drop(players[8]);
    // Who is not on standby any more cannot be picked.
    const late = await judge.click(proposal, /with p9$/);
    expect(late.message?.buttons.map(({ label }) => label) ?? []).not.toContain('Confirm');
    await drop(ghost);
    await world.advance(TICK_MS);
    expect((await judge.click(proposal, /with p10$/)).text).toContain('nobody to replace');
    await fillOpenPlace(world, judge);
    expect(teamIdOf(players[9])).toBe(teamIdOf(match.red[1]));
  });
});

describe('attack: players and the buttons of the council', () => {
  it('nobody outside the council gets a friend in: forged, stale and copied clicks change nothing', async () => {
    await run(10);
    const { teamId, mate, quitter } = await shortTeam();
    const before = lastTournament(world).events.length;
    const mallory = players[8];
    const [first] = placeQuestion(world).buttons;
    for (const player of [mallory, mate, quitter]) {
      expect((await player.sendClick(statusMessage(world), first.customId)).text).toContain('council');
      for (const arg of [`${teamId}..${mallory.id}`, `.${players[2].id}.${mallory.id}`, '', '..', 'x.y.z', ':::']) {
        const reply = await forge(player, `c_place:${arg}`);
        expect(reply.message?.buttons ?? []).toEqual([]);
      }
    }
    // A member who was one when the menu was opened, but is not when it is confirmed.
    const panel = await deputy.click(placeQuestion(world), 'Replace with p9');
    dismiss(world, deputy);
    const confirmId = panel.message!.button('Confirm').customId;
    expect((await deputy.sendClick(statusMessage(world), confirmId)).text).toContain('council');
    // The menu of a member in the hands of somebody else.
    const theirs = await judge.click(placeQuestion(world), 'Replace with p9');
    await mallory.sendClick(statusMessage(world), theirs.message!.button('Confirm').customId);
    expect(lastTournament(world).events).toHaveLength(before);
    expect(teamNow(teamId).players).toEqual([mate.id]);
  });

  it('the council itself cannot bring in who is not waiting, or fill a full team', async () => {
    await run(10);
    const { teamId, quitter } = await shortTeam();
    const before = lastTournament(world).events.length;
    const full = teamIdOf(players[2]) === teamId ? teamIdOf(players[3]) : teamIdOf(players[2]);
    for (const arg of [`${teamId}..${quitter.id}`, `${teamId}..${players[2].id}`, `${full}..${players[8].id}`]) {
      const panel = await forge(judge, `c_place:${arg}`);
      expect(panel.message?.buttons.map(({ label }) => label) ?? []).not.toContain('Confirm');
    }
    expect(lastTournament(world).events).toHaveLength(before);
  });

  it('leaving and nobody coming gives the quitter no way back, whatever they press', async () => {
    await run(8);
    const { quitter, teamId } = await shortTeam();
    for (const action of ['e', 'c', 'w', 'wy', 'mm']) await forge(quitter, action);
    await world.advance(MINUTE);
    expect(teamNow(teamId).players).not.toContain(quitter.id);
    expect(stateOf(world).standby).toEqual([]);
    expect(dmTexts(quitter).join('\n')).not.toContain('put you into');
    expect(consoleOf(world)).toBeTruthy();
  });
});
