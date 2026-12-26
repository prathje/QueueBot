/**
 * The optional tournament context of a match (tournamentId, encounterId, gameNumber) and what ends up in the
 * MatchResult and in the results webhook.
 *
 * Unlike match_handler.test.ts this file uses the REAL MatchResult mongoose model (only save() is stubbed, there is
 * no database), so that schema defaults are part of what is pinned: a queue match must be stored and posted to the
 * webhook exactly as before the context fields existed.
 */
import { DEFAULT_MATCH_HANDLER_OPTIONS, MatchHandler } from '../src/services/match_handler';
import { Match } from '../src/models/Match';
import { MatchResult } from '../src/models/MatchResult';
import { PlayerService } from '../src/services/players';
import { IMatch, MatchState, tournamentQueueId } from '../src/types';
import {
  advanceTime,
  createFakeCategory,
  createFakeChannel,
  createFakeClient,
  createFakeGuild,
  silenceConsole,
  useFakeTimersKeepingImmediate,
} from './helpers/discord_fakes';
import { asFakeModel } from './helpers/model_fakes';
import { createFakePlayerService } from './helpers/player_service_fake';

jest.mock('../src/models/Match', () => ({ Match: require('./helpers/model_fakes').createFakeModel() }));
jest.mock('../src/services/players', () => ({ PlayerService: { getInstance: jest.fn() } }));
jest.mock('../src/config/environment', () => ({
  config: { api: { resultsWebhookUrl: 'https://results.example/hook' } },
}));

const MatchModel = asFakeModel(Match);
const RealMatch = jest.requireActual('../src/models/Match').Match;

const MATCH_ID = 'match-0001-aaaa-bbbb';
const NOW = new Date('2026-01-10T20:00:00.000Z');
const CONTEXT_FIELDS = ['tournamentId', 'encounterId', 'gameNumber'] as const;

/** The keys of a queue match's webhook payload, in order. An external consumer depends on them: do not change. */
const QUEUE_WEBHOOK_KEYS = [
  'matchId',
  'queueId',
  'gamemodeId',
  'winningTeam',
  'map',
  'teams',
  'players',
  'displayNames',
  'startedAt',
  'completedAt',
  'server',
];

/** The fields of a stored queue match result, as they were before the tournament context was added. */
const LEGACY_RESULT_KEYS = [
  '_id',
  'completedAt',
  'displayNames',
  'gamemodeId',
  'map',
  'matchId',
  'players',
  'queueId',
  'startedAt',
  'teams',
  'winningTeam',
];

function createMatch(overrides: Partial<IMatch> = {}): IMatch {
  return {
    id: MATCH_ID,
    queueId: 'queue-1',
    gamemodeId: 'gamemode-1',
    players: ['p1', 'p2', 'p3', 'p4'],
    teams: { team1: ['p1', 'p2'], team2: ['p3', 'p4'] },
    map: 'ctf_test',
    state: MatchState.INITIAL,
    discordChannelId: null,
    discordVoiceChannel1Id: null,
    discordVoiceChannel2Id: null,
    readyPlayers: [],
    votes: { team1: [], team2: [], cancel: [] },
    createdAt: NOW,
    startedAt: null,
    updatedAt: NOW,
    ...overrides,
  };
}

let fetchMock: jest.Mock;
let saveSpy: jest.SpyInstance;

async function setup(overrides: Partial<IMatch> = {}) {
  const onMatchResult = jest.fn(async (_result: any) => {});
  const handler = new MatchHandler({
    client: createFakeClient() as any,
    guild: createFakeGuild() as any,
    category: createFakeCategory() as any,
    match: createMatch(overrides),
    resultsChannel: createFakeChannel('results-channel') as any,
    onMatchResult,
  });
  await handler.initialize();
  return { handler, onMatchResult };
}

/** The MatchResult document the handler saved. */
const savedResult = () => saveSpy.mock.instances[0] as any;
const webhookBody = (): string => fetchMock.mock.calls[0][1].body;
const persistedMatch = () => MatchModel.fake.docs.find((doc) => doc.matchId === MATCH_ID)!;

beforeEach(() => {
  useFakeTimersKeepingImmediate();
  jest.setSystemTime(NOW);
  silenceConsole();
  MatchModel.fake.reset();
  (PlayerService.getInstance as jest.Mock).mockReturnValue(createFakePlayerService());
  saveSpy = jest.spyOn(MatchResult.prototype, 'save').mockImplementation(async function (this: any) {
    return this;
  });
  fetchMock = jest.fn(async () => ({ ok: true, status: 200, statusText: 'OK' }));
  (global as any).fetch = fetchMock;
});

afterEach(() => {
  jest.clearAllTimers();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('a queue match (no tournament context)', () => {
  it('posts exactly the same webhook payload as before the context fields existed', async () => {
    const { handler } = await setup();
    await handler.forceResult(1);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, request] = fetchMock.mock.calls[0];
    expect(url).toBe('https://results.example/hook');
    expect(request.method).toBe('POST');

    expect(Object.keys(JSON.parse(webhookBody()))).toEqual(QUEUE_WEBHOOK_KEYS);
    expect(webhookBody()).toBe(
      JSON.stringify({
        matchId: MATCH_ID,
        queueId: 'queue-1',
        gamemodeId: 'gamemode-1',
        winningTeam: 1,
        map: 'ctf_test',
        teams: { team1: ['p1', 'p2'], team2: ['p3', 'p4'] },
        players: ['p1', 'p2', 'p3', 'p4'],
        displayNames: JSON.parse(webhookBody()).displayNames,
        startedAt: NOW.toISOString(),
        completedAt: NOW.toISOString(),
        server: 'queue',
      }),
    );
    expect(Object.keys(JSON.parse(webhookBody()).displayNames).sort()).toEqual(['p1', 'p2', 'p3', 'p4']);
  });

  it('stores the result with the result source as its only new field', async () => {
    const { handler, onMatchResult } = await setup();
    await handler.forceResult(2);

    const stored = savedResult().toObject();
    expect(Object.keys(stored).sort()).toEqual([...LEGACY_RESULT_KEYS, 'resultSource'].sort());
    expect(stored.resultSource).toBe('forced');
    for (const field of CONTEXT_FIELDS) {
      expect(stored).not.toHaveProperty(field);
    }
    expect(stored).not.toHaveProperty('edits');
    expect(savedResult().validateSync()).toBeUndefined();

    const reported = onMatchResult.mock.calls[0][0].toObject();
    expect(reported).toEqual(stored);
  });

  it('stores the match without any context field, through save and every update', async () => {
    const { handler } = await setup();
    await handler.forceResult(1);
    await advanceTime(DEFAULT_MATCH_HANDLER_OPTIONS.closeDelayMs);

    expect(persistedMatch().state).toBe(MatchState.CLOSED);
    for (const field of CONTEXT_FIELDS) {
      expect(persistedMatch()).not.toHaveProperty(field);
      expect(MatchModel.mock.calls[0][0]).not.toHaveProperty(field);
      for (const [, update] of MatchModel.updateOne.mock.calls) {
        expect(update).not.toHaveProperty(field);
      }
    }
  });

  it('treats a context of nulls like no context', async () => {
    const { handler } = await setup({ tournamentId: null, encounterId: null, gameNumber: null });
    await handler.forceResult(1);

    expect(Object.keys(JSON.parse(webhookBody()))).toEqual(QUEUE_WEBHOOK_KEYS);
    expect(Object.keys(savedResult().toObject()).sort()).toEqual([...LEGACY_RESULT_KEYS, 'resultSource'].sort());
    for (const field of CONTEXT_FIELDS) {
      expect(persistedMatch()).not.toHaveProperty(field);
    }
  });
});

describe('a tournament match (with context)', () => {
  const context = { tournamentId: 'tournament-1', encounterId: 'encounter-7', gameNumber: 2 };
  const tournamentMatch = { ...context, queueId: tournamentQueueId('tournament-1') };

  it('persists the context when the match is saved and keeps it through every update', async () => {
    const { handler } = await setup(tournamentMatch);

    expect(MatchModel.mock.calls[0][0]).toMatchObject(context);
    expect(persistedMatch()).toMatchObject({ ...context, queueId: 'tournament:tournament-1' });

    await handler.forceResult(1);
    await advanceTime(DEFAULT_MATCH_HANDLER_OPTIONS.closeDelayMs);

    expect(MatchModel.updateOne.mock.calls.length).toBeGreaterThan(2);
    for (const [, update] of MatchModel.updateOne.mock.calls) {
      expect(update).toMatchObject(context);
    }
    expect(persistedMatch()).toMatchObject({ ...context, state: MatchState.CLOSED, resultSource: 'forced' });
  });

  it('copies the context and the result source onto the MatchResult', async () => {
    const { handler, onMatchResult } = await setup(tournamentMatch);
    await handler.forceResult(2, 'Red did not show up');

    const stored = savedResult().toObject();
    expect(stored).toMatchObject({
      ...context,
      matchId: MATCH_ID,
      queueId: 'tournament:tournament-1',
      winningTeam: 2,
      resultSource: 'forced',
    });
    expect(stored).not.toHaveProperty('edits');
    expect(savedResult().validateSync()).toBeUndefined();
    expect(onMatchResult.mock.calls[0][0]).toMatchObject({ ...context, resultSource: 'forced' });
  });

  it('adds the context and the result source to the webhook payload, after the usual fields', async () => {
    const { handler } = await setup(tournamentMatch);
    await handler.forceResult(2);

    const payload = JSON.parse(webhookBody());
    expect(Object.keys(payload)).toEqual([
      ...QUEUE_WEBHOOK_KEYS.slice(0, -1),
      'resultSource',
      'tournamentId',
      'encounterId',
      'gameNumber',
      'server',
    ]);
    expect(payload).toMatchObject({
      ...context,
      resultSource: 'forced',
      queueId: 'tournament:tournament-1',
      server: 'tournament',
    });
  });

  it('never sends the audit trail to the webhook', async () => {
    saveSpy.mockImplementation(async function (this: any) {
      this.edits = [{ at: NOW, by: 'admin-1', previousWinningTeam: 1 }];
      return this;
    });
    const { handler } = await setup(tournamentMatch);
    await handler.forceResult(2);

    expect(savedResult().toObject().edits).toHaveLength(1);
    expect(JSON.parse(webhookBody())).not.toHaveProperty('edits');
  });
});

describe('schemas', () => {
  const resultFields = {
    matchId: MATCH_ID,
    queueId: 'queue-1',
    gamemodeId: 'gamemode-1',
    winningTeam: 1,
    map: 'ctf_test',
    teams: { team1: ['p1'], team2: ['p2'] },
    players: ['p1', 'p2'],
    displayNames: { p1: 'one', p2: 'two' },
    startedAt: NOW,
  };

  it('MatchResult: no default for the context, the result source or the audit trail', () => {
    const stored = new MatchResult(resultFields).toObject();

    expect(Object.keys(stored).sort()).toEqual(LEGACY_RESULT_KEYS);
  });

  it('MatchResult: accepts an audit trail entry and rejects an incomplete one', () => {
    const edited = new MatchResult({
      ...resultFields,
      edits: [{ at: NOW, by: 'admin-1', previousWinningTeam: 2, reason: 'wrong button' }],
    });
    expect(edited.validateSync()).toBeUndefined();
    expect(edited.toObject().edits).toEqual([
      { at: NOW, by: 'admin-1', previousWinningTeam: 2, reason: 'wrong button' },
    ]);

    const invalid = new MatchResult({ ...resultFields, edits: [{ at: NOW, previousWinningTeam: 3 }] });
    expect(Object.keys(invalid.validateSync()!.errors).sort()).toEqual(['edits.0.by', 'edits.0.previousWinningTeam']);
  });

  it('MatchResult and Match: queueId is still required, gameNumber is 1-based', () => {
    const { queueId: _queueId, ...withoutQueue } = resultFields;
    expect(Object.keys(new MatchResult(withoutQueue).validateSync()!.errors)).toEqual(['queueId']);
    expect(Object.keys(new MatchResult({ ...resultFields, gameNumber: 0 }).validateSync()!.errors)).toEqual([
      'gameNumber',
    ]);

    const matchFields = { ...resultFields, winningTeam: undefined };
    expect(Object.keys(new RealMatch({ ...matchFields, queueId: undefined }).validateSync()!.errors)).toEqual([
      'queueId',
    ]);
    expect(Object.keys(new RealMatch({ ...matchFields, gameNumber: 0 }).validateSync()!.errors)).toEqual([
      'gameNumber',
    ]);
  });

  it('Match: a queue match gets no context fields, a tournament match keeps them', () => {
    const queueMatch = new RealMatch({ ...resultFields, winningTeam: undefined }).toObject();
    for (const field of CONTEXT_FIELDS) {
      expect(queueMatch).not.toHaveProperty(field);
    }

    const context = { tournamentId: 't1', encounterId: 'e1', gameNumber: 3 };
    const tournamentMatch = new RealMatch({ ...resultFields, winningTeam: undefined, ...context });
    expect(tournamentMatch.validateSync()).toBeUndefined();
    expect(tournamentMatch.toObject()).toMatchObject(context);
  });

  it('indexes for the context are partial and not unique', () => {
    const contextIndexes = (schema: any) =>
      schema
        .indexes()
        .filter(([fields]: [Record<string, number>]) => 'encounterId' in fields || 'tournamentId' in fields);

    expect(contextIndexes(RealMatch.schema)).toEqual([
      [{ encounterId: 1, gameNumber: 1 }, expect.objectContaining({ partialFilterExpression: expect.anything() })],
    ]);
    expect(contextIndexes(MatchResult.schema)).toEqual([
      [{ encounterId: 1, gameNumber: 1 }, expect.objectContaining({ partialFilterExpression: expect.anything() })],
      [{ tournamentId: 1, completedAt: 1 }, expect.objectContaining({ partialFilterExpression: expect.anything() })],
    ]);
    for (const [, options] of [...contextIndexes(RealMatch.schema), ...contextIndexes(MatchResult.schema)]) {
      expect(options.unique).toBeUndefined();
    }
  });
});
