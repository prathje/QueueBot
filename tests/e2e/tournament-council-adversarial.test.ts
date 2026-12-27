/**
 * The council's tools under attack. "mallory" is a player of the tournament without any rights, who has seen
 * screenshots of the council channel (custom ids are not secret) and sends whatever a modified client can send. Last:
 * a council member who does harm, whose every decision another one must be able to take back.
 */
import { EmulatedMessage, InteractionResult, ScriptedPlayer, World } from '../emulator';
import {
  appoint,
  auditPosts,
  comparable,
  confirmMenu,
  consoleOf,
  decide,
  dismiss,
  lastPost,
  openMenu,
  postWith,
  stateOf,
  undo,
} from './council_helpers';
import { MESSAGE_UPDATE_MS } from './helpers';
import {
  activeTournament,
  CLOSE_MS,
  councilChannel,
  createTournament,
  enrol,
  lastTournament,
  liveMatches,
  playMatch,
  playToEnd,
  runTournament,
  service,
  statusFields,
  statusMessage,
  TICK_MS,
  weeklyChannel,
} from './tournament_helpers';

const names = (count: number): string[] => Array.from({ length: count }, (_, index) => `p${index + 1}`);
const COUNCIL_ONLY = /Only the tournament council/;
const EXPIRED = /has expired/;

let world: World;
let players: ScriptedPlayer[];
let mallory: ScriptedPlayer;
let judge: ScriptedPlayer;

async function begin(count = 8, start: Parameters<typeof runTournament>[2] = { options: { rated: false } }) {
  world = await World.start();
  players = world.players('mallory', ...names(count - 1));
  mallory = players[0];
  judge = appoint(world, 'judge');
  await runTournament(world, players, start);
  await world.advance(TICK_MS);
}

/** Everything that must not change by an attack: log, meta, and what is posted. */
const snapshot = (): string => {
  const { events, meta } = lastTournament(world);
  const posts = councilChannel(world).history.map((message) => [message.content, message.embed, message.editCount]);
  return JSON.stringify([events, meta, posts, statusMessage(world).embed]);
};

afterEach(() => world.dispose());

describe('a player without rights', () => {
  it('gets nothing from any council button, menu or form, wherever they send it from', async () => {
    await begin();
    await decide(world, judge, 'Pause');
    await undo(world, judge, lastPost(world));
    const id = activeTournament(world).record.id;
    const before = snapshot();
    const status = statusMessage(world);
    const actions = [...(service(world) as any).actions.keys()].filter(
      (name: string) => (service(world) as any).actions.get(name).councilOnly,
    );
    expect(actions).toEqual(expect.arrayContaining(['c_games', 'c_cancel', 'c_log', 'undo', 'cf']));
    for (const action of actions) {
      for (const arg of ['', ':e4', ':m1', ':0', ':abc:ok:1']) {
        const customId = `t:${id}:${action}${arg}`;
        for (const sent of [
          await mallory.sendClick(status, customId),
          await mallory.sendSelect(status, customId, ['e1']),
          await mallory.sendModal(weeklyChannel(world), customId, { reason: 'x', note: 'y', value: '1' }, status),
        ]) {
          expect(sent.content).toMatch(COUNCIL_ONLY);
          expect(sent.modal).toBeNull();
        }
      }
    }
    await world.advance(TICK_MS);
    expect(snapshot()).toBe(before);
    expect(world.logs.error).toEqual([]);
  });

  it('cannot use a menu a council member has open: not its confirm button, not its form', async () => {
    await begin();
    const panel = await openMenu(world, judge, 'Pause');
    const form = await judge.click(panel.message!, 'Confirm with a reason…');
    const before = snapshot();
    const ok = panel.message!.buttons.find((button) => button.label === 'Confirm')!.customId!;
    expect((await mallory.sendClick(statusMessage(world), ok)).content).toMatch(COUNCIL_ONLY);
    const why = panel.message!.buttons.find((button) => button.label.startsWith('Confirm with'))!.customId!;
    expect((await mallory.sendClick(statusMessage(world), why)).modal).toBeNull();
    expect(
      (await mallory.sendModal(weeklyChannel(world), form.modal!.customId, { reason: 'x', note: 'y' })).content,
    ).toMatch(COUNCIL_ONLY);
    expect(snapshot()).toBe(before);
    // Another council member cannot use it either: every decision carries the name of who made it.
    const deputy = appoint(world, 'deputy');
    expect((await deputy.sendClick(consoleOf(world), ok)).content).toMatch(EXPIRED);
    // It still works for its owner.
    expect((await judge.submit(form, { reason: 'dinner' })).content).toMatch(/^✅/);
  });

  it('cannot read or undo anything with the slash commands', async () => {
    await begin();
    await decide(world, judge, 'Pause', [], { reason: 'secret reason' });
    for (const [command, options] of [
      ['tournament_log', {}],
      ['tournament_undo', { event: 'e4' }],
    ] as const) {
      const reply = await mallory.slash(command, { in: weeklyChannel(world), options });
      expect(reply.content).toMatch(COUNCIL_ONLY);
      expect(reply.text).not.toContain('secret');
    }
    expect(stateOf(world).paused).not.toBeNull();
    expect(JSON.stringify(statusMessage(world).embed)).not.toContain('secret');
  });

  it('is no council member any more once the channel is closed to them: open menu, open form, old Undo button', async () => {
    await begin();
    await decide(world, judge, 'Pause');
    const post = lastPost(world);
    const former = appoint(world, 'former');
    const panel = await openMenu(world, former, 'Cancel the tournament');
    const form = await former.click(panel.message!, 'Confirm…');
    const another = await openMenu(world, former, 'Cancel the tournament');
    dismiss(world, former);
    expect((await former.trySubmit(form, { reason: 'revenge' })).content).toMatch(COUNCIL_ONLY);
    expect((await former.tryClick(another.message!, 'Confirm…', { force: true })).content).toMatch(COUNCIL_ONLY);
    expect((await former.tryClick(post, 'Undo', { force: true })).content).toMatch(COUNCIL_ONLY);
    expect(lastTournament(world).record.status).toBe('active');
    expect(stateOf(world).paused).not.toBeNull();
  });

  it('puts no mention and no markdown into the public line or the council channel with a name', async () => {
    world = await World.start();
    players = world.players('@everyone **x** <@&1>', ...names(7));
    judge = appoint(world, 'judge');
    await runTournament(world, players, { options: { rated: false } });
    const team = stateOf(world).teams.find((candidate) => candidate.players.includes(players[0].id))!;
    await decide(world, judge, 'Players & teams', [team.id, 'withdraw'], {
      note: '@here [free](http://evil.example) **b**',
    });
    const line = statusFields(statusMessage(world)).Council;
    expect(line).toContain('withdrawn by the council');
    for (const text of [line, lastPost(world).content]) {
      expect(text).not.toMatch(/@(everyone|here)\b/);
      expect(text).not.toContain('<@&1>');
      expect(text).not.toContain('[free](http');
    }
    for (const post of auditPosts(world)) expect((post as any).pings ?? []).toEqual([]);
  });

  it('does not flood the council channel by withdrawing and coming back, or with refused clicks', async () => {
    await begin(9);
    const before = auditPosts(world).length;
    for (let index = 0; index < 30; index++) {
      await mallory.sendClick(statusMessage(world), `t:${activeTournament(world).record.id}:c_cancel`);
      await mallory.click(statusMessage(world), 'My match');
    }
    await world.advance(5 * TICK_MS);
    expect(auditPosts(world)).toHaveLength(before);
  });
});

describe('a council member with a modified client', () => {
  it('cannot pick what was not offered, use a menu twice, or undo what is no decision', async () => {
    await begin();
    const panel = await openMenu(world, judge, 'Matches & results');
    const menu = panel.message!.selects[0].customId!;
    const before = lastTournament(world).events.length;
    for (const value of ['e999', '__proto__', 'page:x', 'constructor', '']) {
      expect((await judge.sendSelect(consoleOf(world), menu, [value])).content).toMatch(EXPIRED);
    }
    // An old step of the same menu.
    await judge.select(panel.message!, 'R1 M1');
    expect((await judge.sendSelect(consoleOf(world), menu, ['e1'])).content).toMatch(EXPIRED);
    const id = activeTournament(world).record.id;
    for (const event of ['e1', 'e2', 'e999', 'm9', '__proto__', 'constructor']) {
      const reply = await judge.sendClick(consoleOf(world), `t:${id}:undo:${event}`);
      expect(reply.ephemeral).toBe(true);
      expect(reply.message?.buttons.some((button) => button.label.startsWith('Confirm')) ?? false).toBe(false);
    }
    expect(lastTournament(world).events).toHaveLength(before);
  });

  it('does not make the bot edit a public message with a made-up click', async () => {
    await begin();
    const panel = await openMenu(world, judge, 'Pause');
    const status = statusMessage(world);
    const text = JSON.stringify(status.embed);
    const close = panel.message!.buttons.find((button) => button.label === 'Close')!.customId!;
    const reply = await judge.sendClick(status, close);
    expect(reply.ephemeral).toBe(true);
    expect(JSON.stringify(status.embed)).toBe(text);
    expect(status.buttons.length).toBeGreaterThan(0);
  });

  it('cannot use a menu for another tournament', async () => {
    await begin();
    const panel = await openMenu(world, judge, 'Pause');
    const customId = panel.message!.buttons.find((button) => button.label === 'Confirm')!.customId!;
    const own = activeTournament(world).record.id;
    await decide(world, judge, 'Cancel the tournament', [], { reason: 'x' });
    await createTournament(world, { name: 'Next Cup' });
    const next = activeTournament(world).record.id;
    expect((await judge.sendClick(consoleOf(world), customId.replace(own, next))).content).toMatch(EXPIRED);
    expect(activeTournament(world).events).toEqual([]);
  });

  it('the council of one gamemode has no say in another one', async () => {
    world = await World.start({ gamemodes: (await import('./tournament_helpers')).TWO_GAMEMODES });
    const outsider = appoint(world, 'outsider', 'solo');
    await createTournament(world, { name: 'Test Cup' });
    const id = activeTournament(world).record.id;
    for (const action of ['c_cancel', 'c_log', 'undo:m1']) {
      expect((await outsider.sendClick(statusMessage(world), `t:${id}:${action}`)).content).toMatch(COUNCIL_ONLY);
    }
  });
});

describe('a council member who does harm', () => {
  it('everything they do in one evening is taken back by another one, newest first', async () => {
    await begin(9, { options: { rated: false } });
    for (const match of liveMatches(world)) await playMatch(world, match, 'red');
    await world.advance(CLOSE_MS + MESSAGE_UPDATE_MS);
    const before = comparable(stateOf(world));
    const [teamOne, teamTwo] = stateOf(world).teams;

    const harm: Array<[string, string[]]> = [
      ['Matches & results', ['R1 M1', 'over:1:B']],
      ['Players & teams', [teamOne.id, `p:${teamOne.players[0]}`, 'remove:banned']],
      ['Players & teams', [teamTwo.id, 'withdraw']],
      ['Settings', ['base', 'mapTimeLimitMinutes', '=180']],
      ['Pause', []],
    ];
    for (const [button, picks] of harm) await decide(world, judge, button, picks);
    await decide(world, judge, 'Cancel the tournament', [], { reason: 'chaos' });
    expect(lastTournament(world).record.status).toBe('cancelled');

    const admin = world.admin();
    const harmful = auditPosts(world).filter(
      (post) => post.content.includes(`<@${judge.id}>`) && post.buttons.length > 0,
    );
    expect(harmful).toHaveLength(harm.length + 1);
    // The council channel is closed to the culprit; what they did stays undoable.
    dismiss(world, judge);
    for (const post of harmful.reverse()) await undo(world, admin, post, { reason: 'abuse' });
    expect(comparable(stateOf(world))).toEqual(before);
    await playToEnd(world);
    expect(lastTournament(world).record.status).toBe('completed');
  });

  it('results of a tournament that is over: changed, and changed back, with the ranking', async () => {
    await begin(4, { options: { team_size: 1 } });
    await playToEnd(world);
    await world.advance(CLOSE_MS);
    const before = comparable(stateOf(world));
    const first = Object.values(stateOf(world).encounters)[0];
    const other = first.games[0].result!.winner === 'A' ? 'B' : 'A';
    await decide(world, judge, 'Matches & results', [first.id, `over:1:${other}`]);
    await undo(world, world.admin(), lastPost(world));
    await world.advance(TICK_MS);
    expect(comparable(stateOf(world))).toEqual(before);
    expect(lastTournament(world).record.status).toBe('completed');
    const corrected = weeklyChannel(world).history.filter((m: EmulatedMessage) =>
      m.content.includes('Corrected ranking'),
    );
    expect(corrected.length).toBeGreaterThan(0);
  });

  it('deleting their own audit post hides nothing', async () => {
    await begin();
    await decide(world, judge, 'Pause');
    await postWith(world, 'paused').delete();
    await world.advance(2 * TICK_MS);
    const log: InteractionResult = await world.admin().slash('tournament_log', { in: councilChannel(world) });
    expect(log.content).toContain('paused the tournament');
    const id = /`(e\d+)`/.exec(log.content)![1];
    const panel = await world.admin().slash('tournament_undo', { in: councilChannel(world), options: { event: id } });
    await confirmMenu(world, world.admin(), panel);
    expect(stateOf(world).paused).toBeNull();
  });

  it('spamming menus costs nothing: they are bounded, and the open ones of others keep working', async () => {
    await begin();
    const deputy = appoint(world, 'deputy');
    for (let index = 0; index < 250; index++) await judge.click(consoleOf(world), 'Pause');
    expect((service(world) as any).desk.flows.size).toBeLessThanOrEqual(10);
    const mine = await openMenu(world, deputy, 'Pause');
    for (let index = 0; index < 250; index++) await judge.click(consoleOf(world), 'Pause');
    expect((await confirmMenu(world, deputy, mine)).content).toMatch(/^✅/);
  });
});

it('before the start: a removed player cannot sneak back, also not after another one was put back', async () => {
  world = await World.start();
  players = world.players('mallory', ...names(3));
  judge = appoint(world, 'judge');
  await createTournament(world, { name: 'Test Cup' });
  await enrol(world, players);
  await decide(world, judge, 'Players & teams', [players[0].id, 'banned']);
  await decide(world, judge, 'Players & teams', [players[1].id, 'other'], { reason: 'by mistake' });
  await undo(world, judge, lastPost(world));
  await players[0].click(statusMessage(world), 'Withdraw');
  expect((await players[0].click(statusMessage(world), 'Enrol')).content).toContain('You were removed');
});
