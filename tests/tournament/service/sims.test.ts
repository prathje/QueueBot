/** Simulated players without a bot: their ids, what they do before the start, and the matches they play. */
import { PermissionFlagsBits } from 'discord.js';
import { commandsToDeploy, commands } from '../../../src/commands';
import { testPlayerCommands, TOURNAMENT_COMMAND_NAMES } from '../../../src/tournament/service/slash_commands';
import type { LiveMatch, SimPlan, TournamentMatchSpec, TournamentPorts } from '../../../src/tournament/service/ports';
import { isSimMatch, simMatchId, withSimPorts } from '../../../src/tournament/service/sim_ports';
import { missesNext, orderMiss, simPlanOf, simScore } from '../../../src/tournament/service/sims';
import { isTestPlayer, mention, testPlayerId, testPlayerName } from '../../../src/utils/test_players';

describe('the ids', () => {
  it('are no snowflakes, and nothing but what the bot gave out is one', () => {
    expect(testPlayerId(3)).toBe('sim-3');
    expect(testPlayerName('sim-3')).toBe('🤖 Sim 3');
    expect(mention('sim-3')).toBe('🤖 Sim 3');
    const others = [
      '100000000000000019',
      'sim-0',
      'sim-01',
      'sim-',
      'sim-1 ',
      'sim-1\n',
      'SIM-1',
      'xsim-1',
      'sim-12345',
      '',
    ];
    for (const id of others) {
      expect([id, isTestPlayer(id)]).toEqual([id, false]);
      expect(mention(id)).toBe(`<@${id}>`);
    }
  });
});

describe('the commands', () => {
  it('are not among the ordinary ones, and only administrators are offered them', () => {
    const names = testPlayerCommands.map((command) => command.toJSON().name);
    expect(names).toEqual(['tournament_test_fill', 'tournament_test_sim']);
    // Without the switch, as here.
    expect(commandsToDeploy().map((command) => command.name)).toEqual(commands.map((command) => command.name));
    for (const command of testPlayerCommands) {
      expect(command.toJSON().default_member_permissions).toBe(PermissionFlagsBits.Administrator.toString());
      expect([...TOURNAMENT_COMMAND_NAMES]).toContain(command.toJSON().name);
      expect(command.toJSON().description.length).toBeLessThanOrEqual(100);
    }
  });
});

describe('what they do follows from what is stored', () => {
  const state = (events: unknown[]) => ({ events }) as never;
  const sims = { gameSeconds: 20, scores: false, decisions: true };
  const miss = (playerId: string) => ({ type: 'noShowRecorded', kind: 'missedReadyUp', playerId });

  it('a missed ready-up is carried out once', () => {
    const told = orderMiss(sims, state([miss('sim-1')]), 'sim-1');
    expect(missesNext(sims, state([]), 'sim-1')).toBe(false);
    expect(missesNext(told, state([miss('sim-1'), miss('sim-2')]), 'sim-1')).toBe(true);
    expect(missesNext(told, state([miss('sim-1'), miss('sim-1')]), 'sim-1')).toBe(false);
    expect(missesNext(told, state([miss('sim-1')]), 'sim-2')).toBe(false);
  });

  it('a game has the same winner every time, both sides win, and a score names that winner', () => {
    const plan = (gameNumber: number): SimPlan =>
      simPlanOf({ sims } as never, state([]), 7, { encounterId: 'R1M1', gameNumber, players: ['1', 'sim-1'] })!;
    const winners = Array.from({ length: 40 }, (_, index) => plan(index).winner);
    expect(winners).toEqual(Array.from({ length: 40 }, (_, index) => plan(index).winner));
    expect(new Set(winners)).toEqual(new Set([1, 2]));
    expect(simPlanOf({} as never, state([]), 7, { encounterId: 'x', gameNumber: 1, players: ['1'] })).toBeUndefined();
    for (let game = 0; game < 200; game++) {
      const a = simScore(7, 'R1M1', game, 'A');
      const b = simScore(7, 'R1M1', game, 'B');
      expect(a.a).toBeGreaterThan(a.b);
      expect(b.b).toBeGreaterThan(b.a);
      expect(Math.min(a.b, b.a)).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('the layer around the ports', () => {
  const PLAN: SimPlan = { notReady: [], notVoting: [], winner: 2, gameMs: 20_000 };
  const inner = () => {
    const ports: Record<string, jest.Mock> = {};
    for (const name of ['syncQueueBlock', 'ratingOrdinals', 'settleResult', 'restoreResults', 'createMatch'])
      ports[name] = jest.fn(async () => undefined);
    ports.isInMatch = jest.fn(() => true);
    ports.ratedQueueMatches = jest.fn(async () => 9);
    ports.correctResults = jest.fn(async () => 1);
    return { ports, wrapped: withSimPorts(ports as unknown as TournamentPorts) };
  };
  const spec = (extra: Partial<TournamentMatchSpec>): TournamentMatchSpec =>
    ({
      matchId: simMatchId('abc'),
      teamA: ['sim-1', 'sim-2'],
      teamB: ['sim-3', 'sim-4'],
      readyTimeoutMs: 60_000,
      voteTimeoutMs: 600_000,
      onReadyTimeout: 'cancel',
      rated: true,
      sims: PLAN,
      onEnd: jest.fn(),
      onStalled: jest.fn(),
      onClose: jest.fn(),
      ...extra,
    }) as unknown as TournamentMatchSpec;

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('hands a match without sims on as it is', async () => {
    const { ports, wrapped } = inner();
    const match = { getId: () => 'm' } as LiveMatch;
    ports.createMatch.mockResolvedValue(match);
    const given = spec({ matchId: 'm', teamA: ['1'], teamB: ['2'], sims: undefined });
    expect(await wrapped.createMatch(given)).toBe(match);
    expect(ports.createMatch.mock.calls[0][0]).toBe(given);
  });

  it('a mixed match: the real players, the sims as stand-ins, never rated', async () => {
    const { ports, wrapped } = inner();
    ports.createMatch.mockResolvedValue({ getId: () => 'm' });
    await wrapped.createMatch(
      spec({ matchId: 'm', teamA: ['1', 'sim-1'], sims: { ...PLAN, notReady: ['sim-3'], notVoting: ['sim-1'] } }),
    );
    expect(ports.createMatch.mock.calls[0][0]).toMatchObject({
      teamA: ['1'],
      teamB: [],
      rated: false,
      standIns: [
        { id: 'sim-1', team: 1, ready: true, votes: false },
        { id: 'sim-3', team: 2, ready: false, votes: true },
        { id: 'sim-4', team: 2, ready: true, votes: true },
      ],
    });
  });

  it('nobody outside is asked about a sim or a simulated match', async () => {
    const { ports, wrapped } = inner();
    expect(wrapped.isInMatch('sim-1')).toBe(false);
    expect(await wrapped.ratedQueueMatches('sim-1', 5)).toBe(0);
    await wrapped.ratingOrdinals(['1', 'sim-1']);
    expect(ports.ratingOrdinals).toHaveBeenCalledWith(['1']);
    await wrapped.syncQueueBlock('t' as never, ['sim-1', '1'], ['sim-1']);
    expect(ports.syncQueueBlock).toHaveBeenCalledWith('t', ['1'], []);
    await wrapped.settleResult(simMatchId('x'), {} as never);
    expect(await wrapped.correctResults('t', [{ matchId: simMatchId('x') }] as never)).toBe(0);
    await wrapped.restoreResults('t', [{ matchId: simMatchId('x') }] as never);
    for (const name of ['settleResult', 'correctResults', 'restoreResults', 'isInMatch', 'ratedQueueMatches'])
      expect(ports[name]).not.toHaveBeenCalled();
    // "None at all" is a statement of its own.
    await wrapped.restoreResults('t', []);
    expect(ports.restoreResults).toHaveBeenCalledWith('t', []);
    expect(isSimMatch('0b5c7f3a-1111-4222-8333-444455556666')).toBe(false);
  });

  it('a simulated game is decided when its time is up, and closes', async () => {
    const given = spec({});
    const match = await inner().wrapped.createMatch(given);
    jest.advanceTimersByTime(19_999);
    expect(given.onEnd).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(given.onEnd).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'completed', winningTeam: 2 }));
    expect(await match.forceResult(1, 'late', 'judge')).toBe(false);
    jest.advanceTimersByTime(10_000);
    expect(given.onClose).toHaveBeenCalledTimes(1);
    match.closeSoon();
    await match.forceCancel('again');
    expect(given.onClose).toHaveBeenCalledTimes(1);
    expect(given.onEnd).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('not ready: cancelled, or left to the council', async () => {
    const sims = { ...PLAN, notReady: ['sim-3'] };
    const cancelled = spec({ sims });
    await inner().wrapped.createMatch(cancelled);
    const waiting = spec({ sims, onReadyTimeout: 'wait' });
    const match = await inner().wrapped.createMatch(waiting);
    jest.advanceTimersByTime(60_000);
    expect(cancelled.onEnd).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'cancelled', reason: 'ready_timeout', notReadyPlayers: ['sim-3'] }),
    );
    expect(waiting.onEnd).not.toHaveBeenCalled();
    expect(waiting.onStalled).toHaveBeenCalledWith(expect.objectContaining({ kind: 'ready_timeout' }));
    expect(await match.forceResult(1, 'because', 'judge')).toBe(true);
    expect(waiting.onEnd).toHaveBeenCalledWith(expect.objectContaining({ winningTeam: 1, forcedBy: 'judge' }));
  });

  it('too few votes: told after the vote timeout, decided when they vote again', async () => {
    const given = spec({ sims: { ...PLAN, notVoting: ['sim-1'] } });
    const match = await inner().wrapped.createMatch(given);
    expect(match.retirePlayer('sim-2')).toBe(true);
    jest.advanceTimersByTime(600_000);
    expect(given.onStalled).toHaveBeenCalledWith(expect.objectContaining({ kind: 'vote_timeout' }));
    await match.setStandInVotes!('sim-1', true);
    expect(given.onEnd).toHaveBeenCalledWith(expect.objectContaining({ winningTeam: 2, resultSource: 'votes' }));
  });
});
