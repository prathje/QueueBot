import {
  enrolmentOf,
  META_VERSION,
  MetaVersionError,
  MIGRATIONS,
  newMeta,
  parseMeta,
  ServiceMeta,
  toStoredMeta,
} from '../../../src/tournament/service/meta';
import { applyEnrolment } from '../../../src/tournament/service/enrolment';
import { InMemoryTournamentStore, toJson } from '../../../src/tournament/storage';

const CHANNELS = {
  weeklyChannelId: '1',
  councilChannelId: '2',
  loungeVoiceId: '3',
  councilVoiceId: '4',
  lfgChannelId: null,
  matchCategoryId: null,
};

const START = Date.UTC(2026, 0, 17, 18, 30);

const fresh = (): ServiceMeta =>
  newMeta({ startAt: START, checkinMinutes: 30, timezone: 'Europe/Berlin', createdBy: 'admin', channels: CHANNELS });

describe('newMeta', () => {
  it('opens registration with nobody signed up and the check-in deadline as an absolute time', () => {
    expect(fresh()).toEqual({
      v: 1,
      phase: 'registration',
      startAt: START,
      checkinOpensAt: START - 30 * 60 * 1000,
      checkinMinutes: 30,
      plannedCheckinMinutes: 30,
      timezone: 'Europe/Berlin',
      createdBy: 'admin',
      channels: CHANNELS,
      statusMessageId: null,
      announcements: {},
      enrolments: {},
      nextSeq: 0,
    });
    expect(META_VERSION).toBe(1);
  });

  it('is plain JSON the store takes as it is', () => {
    const meta = fresh();
    expect(toJson(toStoredMeta(meta))).toEqual(meta);
  });

  it('does not share the channel ids object with its input', () => {
    const channels = { ...CHANNELS };
    const meta = newMeta({ startAt: START, checkinMinutes: 30, timezone: 'UTC', createdBy: 'a', channels });
    channels.weeklyChannelId = 'changed';
    expect(meta.channels.weeklyChannelId).toBe('1');
  });
});

describe('parseMeta', () => {
  it('returns the current layout unchanged, as a copy', () => {
    const stored = toStoredMeta(fresh());

    const parsed = parseMeta(stored);
    parsed.phase = 'checkin';
    parsed.channels.weeklyChannelId = 'changed';

    expect(parseMeta(stored)).toEqual(fresh());
    expect(stored.phase).toBe('registration');
  });

  it('survives the store: what was written is what is read', async () => {
    const store = new InMemoryTournamentStore();
    let meta = fresh();
    const roster = applyEnrolment(meta, { type: 'enrol', playerId: '42', at: 1 }, { teamSize: 1, minTeams: 4 }).roster;
    meta = { ...meta, ...roster, statusMessageId: '99', announcements: { created: { lfgMessageId: null } } };
    await store.create({
      id: 't1',
      gamemodeId: 'duel',
      name: 'Cup',
      slug: 'cup',
      kind: 'manual',
      config: { id: 't1', name: 'Cup', seed: 1 },
      meta: toStoredMeta(meta),
      createdAt: 0,
    });

    const loaded = await store.load('t1');

    expect(parseMeta(loaded!.record.meta)).toEqual(meta);
    expect(enrolmentOf(parseMeta(loaded!.record.meta), '42')).toMatchObject({ status: 'enrolled', everEnrolled: true });
  });

  it('keeps keys it does not know: a later stage can add its own', () => {
    const stored = { ...toStoredMeta(fresh()), checkin: { confirmed: ['a'] }, polls: [] };

    expect(parseMeta(stored)).toMatchObject({ v: 1, checkin: { confirmed: ['a'] }, polls: [] });
  });

  it('refuses a layout from a newer bot', () => {
    expect(() => parseMeta({ ...toStoredMeta(fresh()), v: 2 })).toThrow(MetaVersionError);
    expect(() => parseMeta({ ...toStoredMeta(fresh()), v: 2 })).toThrow('layout version 2, this bot knows up to 1');
  });

  it.each([['1'], [1.5], [-1], [null], [true]])('refuses the layout version %p', (v) => {
    expect(() => parseMeta({ ...toStoredMeta(fresh()), v } as never)).toThrow(MetaVersionError);
  });

  it.each([
    ['phase', { phase: 'paused' }],
    ['startAt', { startAt: '2026-01-17' }],
    ['checkinOpensAt', { checkinOpensAt: null }],
    ['enrolments', { enrolments: [] }],
    ['nextSeq', { nextSeq: 'x' }],
    ['channels', { channels: null }],
    ['announcements', { announcements: 'none' }],
    ['enrolment of 7', { enrolments: { '7': { playerId: '8', status: 'enrolled' } } }],
  ])('refuses damaged data: %s', (what, patch) => {
    expect(() => parseMeta({ ...toStoredMeta(fresh()), ...patch } as never)).toThrow(
      `tournament meta is damaged: ${what}`,
    );
  });

  it('refuses something that is not an object', () => {
    expect(() => parseMeta([] as never)).toThrow('not an object');
    expect(() => parseMeta(null as never)).toThrow('not an object');
  });

  it('fills in what is optional', () => {
    const stored = toStoredMeta(fresh()) as Record<string, any>;
    delete stored.statusMessageId;
    delete stored.timezone;
    delete stored.createdBy;
    stored.channels = { weeklyChannelId: '1', councilChannelId: '2', loungeVoiceId: '3', councilVoiceId: '4' };

    expect(parseMeta(stored)).toEqual({ ...fresh(), createdBy: 'system' });
  });

  it('does not find an enrolment under a name every object has', () => {
    expect(enrolmentOf(fresh(), 'constructor')).toBeUndefined();
    expect(enrolmentOf(fresh(), 'toString')).toBeUndefined();
  });
});

describe('migrations', () => {
  it('has one step for every older layout', () => {
    expect(Object.keys(MIGRATIONS).map(Number)).toEqual(Array.from({ length: META_VERSION }, (_, index) => index));
  });

  it('turns a meta without a version (layout 0) into the current layout', () => {
    // What a tournament has that was put into the store by a script: times, but nothing of the Discord layer.
    const parsed = parseMeta({ startAt: START, checkinMinutes: 45 });

    expect(parsed).toEqual({
      v: 1,
      phase: 'registration',
      startAt: START,
      checkinMinutes: 45,
      checkinOpensAt: START - 45 * 60 * 1000,
      timezone: 'Europe/Berlin',
      createdBy: 'system',
      enrolments: {},
      nextSeq: 0,
      channels: { lfgChannelId: null, matchCategoryId: null },
      statusMessageId: null,
      announcements: {},
    });
  });

  it('keeps what a layout 0 meta already has', () => {
    const parsed = parseMeta({
      startAt: START,
      checkinOpensAt: START - 5,
      phase: 'checkin',
      timezone: 'UTC',
      createdBy: 'admin',
      nextSeq: 3,
      statusMessageId: '77',
      custom: { kept: true },
    });

    expect(parsed).toMatchObject({
      v: 1,
      phase: 'checkin',
      checkinOpensAt: START - 5,
      checkinMinutes: 30,
      timezone: 'UTC',
      createdBy: 'admin',
      nextSeq: 3,
      statusMessageId: '77',
      custom: { kept: true },
    });
  });

  it('migrates an empty meta to something that is refused as damaged only where it has to be', () => {
    // No start time: the migration puts 0 there, which is a valid (long past) time; the phase is registration.
    expect(parseMeta({})).toMatchObject({ v: 1, startAt: 0, phase: 'registration' });
    expect(() => parseMeta({ phase: 'nonsense' })).toThrow('damaged: phase');
  });

  it('does not change the stored object', () => {
    const stored = { startAt: START };
    parseMeta(stored);
    expect(stored).toEqual({ startAt: START });
  });
});
