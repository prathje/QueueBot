import {
  acknowledgeWarning,
  activeEncounters,
  activeTeams,
  addSwissRound,
  advance,
  allEncounters,
  applyEvents,
  cancelTournament,
  changeSettings,
  CommandResult,
  createRng,
  currentSettings,
  dropSwissRound,
  encounterOutcome,
  EventOf,
  expectedFinalists,
  finalUntouched,
  forfeitEncounter,
  getFinalRanking,
  getPhase,
  getSchedule,
  getStandings,
  getWarnings,
  isComplete,
  isShort,
  nextGameNumber,
  openEncounters,
  overrideGame,
  pairKey,
  pause,
  planLayout,
  recordNoShow,
  reinstatePlayer,
  reinstateTeam,
  replay,
  reportGame,
  resume,
  REVERTIBLE_EVENT_TYPES,
  revertEvent,
  Rng,
  SettingsOverrides,
  SettingsPatch,
  settingsLevels,
  Side,
  startGame,
  substitutePlayer,
  TournamentState,
  withdrawPlayer,
  withdrawTeam,
} from '../../src/tournament';
import { formatCurrentEncounters, formatRounds, formatStandings } from '../../src/tournament/format';
import { council, deepFreeze, MINUTE, player, run, settleShort, started, system, T0 } from './helpers';

const pick = <T>(rng: Rng, items: readonly T[]): T =>
  items[Math.min(items.length - 1, Math.floor(rng() * items.length))];
const json = (value: unknown): string => JSON.stringify(value);
/** The state without the log and the list of reverted events: what a revert of a revert must restore. */
const derived = (state: TournamentState): string => json({ ...state, events: undefined, reverted: undefined });

/** A plain check for the hot paths: jest's expect is too slow to call thousands of times per run. */
function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`invariant violated: ${message}`);
}

/** Fewest rematches of any complete pairing of `teams`, by dynamic programming over subsets. */
function fewestRematches(teams: string[], played: Set<string>): number {
  const memo = new Map<number, number>();
  const go = (mask: number): number => {
    if (mask === 0) return 0;
    const known = memo.get(mask);
    if (known !== undefined) return known;
    let i = 0;
    while (!(mask & (1 << i))) i++;
    let best = Infinity;
    for (let j = i + 1; j < teams.length; j++) {
      if (!(mask & (1 << j))) continue;
      const cost = played.has(pairKey(teams[i], teams[j])) ? 1 : 0;
      best = Math.min(best, cost + go(mask & ~(1 << i) & ~(1 << j)));
    }
    memo.set(mask, best);
    return best;
  };
  return go((1 << teams.length) - 1);
}

interface Stats {
  rejections: Map<string, number>;
  rematchRounds: number;
  swissRounds: number;
  revertRoundTrips: number;
  finalsUnpaired: number;
  warnings: number;
  cancellations: number;
}

const newStats = (): Stats => ({
  rejections: new Map(),
  rematchRounds: 0,
  swissRounds: 0,
  revertRoundTrips: 0,
  finalsUnpaired: 0,
  warnings: 0,
  cancellations: 0,
});

/** Checks a freshly paired round against the state it was paired from. */
function checkPairing(before: TournamentState, event: EventOf<'roundPaired'>, stats: Stats): void {
  const active = activeTeams(before).map((team) => team.id);
  const seen = event.encounters.flatMap((encounter) =>
    encounter.teamB === null ? [encounter.teamA] : [encounter.teamA, encounter.teamB],
  );
  // Nobody plays twice, nobody who left is paired.
  expect(new Set(seen).size).toBe(seen.length);
  check(
    seen.every((teamId) => active.includes(teamId)),
    'a withdrawn team was paired',
  );

  if (before.layout!.plan.format !== 'swiss') return;
  stats.swissRounds++;
  // Every active team plays or has the bye.
  expect([...seen].sort()).toEqual([...active].sort());

  const played = new Set<string>();
  const byes = new Map<string, number>();
  for (const encounter of allEncounters(before)) {
    if (encounter.teamB === null) byes.set(encounter.teamA, (byes.get(encounter.teamA) ?? 0) + 1);
    else played.add(pairKey(encounter.teamA, encounter.teamB));
  }
  const byeEncounters = event.encounters.filter((encounter) => encounter.teamB === null);
  expect(byeEncounters).toHaveLength(active.length % 2);
  const fewestByes = Math.min(...active.map((id) => byes.get(id) ?? 0));
  const mayHaveBye = active.filter((id) => (byes.get(id) ?? 0) === fewestByes);
  // Nobody gets a second bye before everybody has had one.
  check(
    byeEncounters.every((encounter) => mayHaveBye.includes(encounter.teamA)),
    'a second bye before everybody had one',
  );

  const rematches = event.encounters.filter(
    (encounter) => encounter.teamB !== null && played.has(pairKey(encounter.teamA, encounter.teamB)),
  ).length;
  if (rematches > 0) stats.rematchRounds++;
  if (rematches > 0 || active.length <= 10) {
    const optimum =
      active.length % 2 === 0
        ? fewestRematches(active, played)
        : Math.min(
            ...mayHaveBye.map((bye) =>
              fewestRematches(
                active.filter((id) => id !== bye),
                played,
              ),
            ),
          );
    // A rematch only when there is no pairing without one.
    expect(rematches).toBe(optimum);
  }
}

class Simulation {
  state: TournamentState;
  now = T0;
  private readonly pairings = new Map<string, string>();
  private substitutes = 0;
  private checks = 0;
  private inHostile = false;
  private readonly unpaired = new Set<string>();

  constructor(
    teamCount: number,
    private readonly rng: Rng,
    private readonly stats: Stats,
    settings: SettingsOverrides,
    seed: number,
  ) {
    this.state = started(teamCount, settings, seed);
    const plan = planLayout(teamCount, settingsLevels(this.state));
    // The frozen plan is within the cap whenever any candidate is.
    expect(this.state.layout!.plan).toEqual(plan.chosen);
    expect(plan.chosen!.overCap).toBe(!plan.candidates.some((candidate) => candidate.fitsCap));
  }

  /** Applies a command: either its events apply, or it is a typed rejection and nothing changes. */
  attempt(result: CommandResult): boolean {
    if (!result.ok) {
      check(typeof result.error.code === 'string' && result.error.message.length > 0, 'untyped rejection');
      this.stats.rejections.set(result.error.code, (this.stats.rejections.get(result.error.code) ?? 0) + 1);
      return false;
    }
    if (result.events.length === 0) return false;
    const before = this.state;
    const applied = applyEvents(before, result.events);
    if (!applied.ok) throw new Error(`events of an accepted command do not apply: ${applied.error.code}`);
    this.state = deepFreeze(applied.state);
    for (const event of result.events) {
      if (event.type === 'roundPaired') checkPairing(before, event, this.stats);
      if (event.type === 'finalUnpaired') {
        check(before.encounters[event.encounterId].games.length === 0, 'a final that had started was taken back');
        this.unpaired.add(event.encounterId);
        this.stats.finalsUnpaired++;
      }
    }
    this.checkInvariants(this.inHostile);
    return true;
  }

  private checkInvariants(thorough: boolean): void {
    const { state } = this;
    // What is stored and loaded again replays to the very same state. (Checked on every hostile step and on
    // every tenth step otherwise: the check replays the whole log.)
    if (thorough || ++this.checks % 10 === 0) {
      const stored = JSON.parse(json({ config: state.config, events: state.events }));
      check(json(replay(stored.config, stored.events)) === json(state), 'replay differs from the state');
    }

    // The pairings of a round that was paired never change.
    for (const round of state.rounds) {
      const snapshot = round.encounterIds
        .map((id) => `${id}=${state.encounters[id].teamA}/${state.encounters[id].teamB}`)
        .join();
      const key = `round ${round.number}`;
      if (!this.pairings.has(key)) this.pairings.set(key, snapshot);
      check(snapshot === this.pairings.get(key), `the pairings of ${key} changed`);
    }
    if (state.final) {
      const final = state.encounters[state.final.encounterId];
      const snapshot = `${final.teamA}/${final.teamB}`;
      // A final that is paired again (possible until it starts) is a new encounter with a new id.
      if (!this.pairings.has(final.id)) this.pairings.set(final.id, snapshot);
      check(snapshot === this.pairings.get(final.id), 'the pairing of the final changed');
      check(final.games.length === 0 || !this.unpaired.has(final.id), 'a final that had started was taken back');
    }

    // Complete means complete: nothing is open, in the main stage or the final.
    if (isComplete(state)) check(openEncounters(state).length === 0, 'complete with an open encounter');
    // A team that left never has an open encounter.
    const withdrawn = new Set(state.teams.filter((team) => team.withdrawn).map((team) => team.id));
    for (const encounter of openEncounters(state)) {
      check(!withdrawn.has(encounter.teamA) && !withdrawn.has(encounter.teamB as string), 'a withdrawn team plays');
    }
    // A team that is short of a player starts nothing.
    for (const { encounter } of activeEncounters(state)) {
      check(!isShort(state, encounter.teamA) && !isShort(state, encounter.teamB), 'a team that is short plays');
    }
    // Nobody is asked to play two encounters at once.
    const busy = activeEncounters(state).flatMap((entry) => [entry.encounter.teamA, entry.encounter.teamB]);
    check(new Set(busy).size === busy.length, 'a team is in two running encounters');
    // The standings always list every team once.
    const listed = getStandings(state).map((row) => row.teamId);
    check(listed.length === state.teams.length && new Set(listed).size === listed.length, 'standings incomplete');
  }

  private randomEncounterId(): string | undefined {
    const ids = Object.keys(this.state.encounters);
    return ids.length > 0 ? pick(this.rng, ids) : undefined;
  }

  /** Something a council member, a player or a buggy caller might do at a bad moment. */
  hostile(): void {
    const { state, rng } = this;
    const c = council(this.now, `council-${1 + Math.floor(rng() * 3)}`);
    const teams = state.teams;
    const encounterId = this.randomEncounterId();
    const actions: Array<() => void> = [
      () => {
        const team = pick(rng, teams);
        const ctx = rng() < 0.5 && team.players.length > 0 ? player(team.players[0], this.now) : c;
        this.attempt(withdrawTeam(state, { teamId: team.id, reason: 'left' }, ctx));
      },
      () => this.attempt(reinstateTeam(state, { teamId: pick(rng, teams).id }, c)),
      () => {
        if (encounterId) {
          this.attempt(forfeitEncounter(state, { encounterId, by: pick(rng, ['A', 'B', 'both'] as const) }, c));
        }
      },
      () => {
        // Override an old result.
        const reported = allEncounters(state).filter((encounter) => encounter.games.some((game) => game.result));
        if (reported.length === 0) return;
        const encounter = pick(rng, reported);
        const game = pick(
          rng,
          encounter.games.filter((candidate) => candidate.result),
        );
        const winner: Side = game.result!.winner === 'A' ? 'B' : 'A';
        this.attempt(overrideGame(state, { encounterId: encounter.id, gameNumber: game.number, winner }, c));
      },
      () => {
        const team = pick(rng, teams);
        if (team.players.length === 0) return;
        const substitute = `sub-${++this.substitutes}`;
        this.attempt(substitutePlayer(state, { teamId: team.id, out: pick(rng, team.players), in: substitute }, c));
      },
      () => {
        const team = pick(rng, teams);
        if (team.players.length > 0) this.attempt(withdrawPlayer(state, { playerId: team.players[0] }, c));
      },
      () => {
        const patches: SettingsPatch[] = [
          { bestOf: 3 },
          { bestOf: 1 },
          { mapTimeLimitMinutes: 15 },
          { maxParallelEncounters: 1 },
          { maxParallelEncounters: 2 },
          { maxParallelEncounters: null },
          { breakMinutes: 0 },
          { bestOf: 2 },
          { allowDraws: true },
          { allowDraws: false },
        ];
        const target = rng() < 0.3 ? ({ level: 'kind', kind: 'final' } as const) : ({ level: 'base' } as const);
        this.attempt(changeSettings(state, { target, patch: pick(rng, patches) }, c));
      },
      () => this.attempt(rng() < 0.5 ? addSwissRound(state, {}, c) : dropSwissRound(state, {}, c)),
      () => this.attempt(state.paused ? resume(state, {}, c) : pause(state, {}, c)),
      () => this.attempt(recordNoShow(state, { kind: 'missedReadyUp', teamId: pick(rng, teams).id }, system(this.now))),
      () => {
        // Cancelled: nothing goes any more but a revert, which continues the tournament exactly where it was.
        if (!this.attempt(cancelTournament(state, { reason: 'enough' }, c))) return;
        expect(getPhase(this.state)).toBe('cancelled');
        expect(activeEncounters(this.state)).toEqual([]);
        expect(advance(this.state, system(this.now))).toEqual({ ok: true, events: [] });
        expect(recordNoShow(this.state, { kind: 'other', teamId: teams[0].id }, system(this.now))).toMatchObject({
          ok: false,
          error: { code: 'cancelled' },
        });
        const cancellation = this.state.events[this.state.events.length - 1].id;
        this.attempt(revertEvent(this.state, { eventId: cancellation }, c));
        expect(derived(this.state)).toBe(derived(state));
        this.stats.cancellations++;
      },
      () => {
        const former = teams.filter((candidate) => candidate.formerPlayers.length > 0);
        if (former.length === 0) return;
        const team = pick(rng, former);
        this.attempt(reinstatePlayer(state, { playerId: pick(rng, team.formerPlayers), teamId: team.id }, c));
      },
      () => this.revertSomething(c),
      () => this.revertSomething(c),
      () => {
        const warnings = getWarnings(state).filter((warning) => !warning.acknowledged);
        const acknowledged = this.attempt(acknowledgeWarning(state, { reason: 'seen' }, c));
        expect(acknowledged).toBe(warnings.length > 0);
        if (acknowledged) expect(getWarnings(this.state).every((warning) => warning.acknowledged)).toBe(true);
      },
      () => {
        // A duplicate report: the same result is a no-op, a different one is refused.
        const reported = allEncounters(state).filter((encounter) => encounter.games.some((game) => game.result));
        if (reported.length === 0) return;
        const encounter = pick(rng, reported);
        const game = encounter.games.find((candidate) => candidate.result)!;
        const same = reportGame(
          state,
          { encounterId: encounter.id, gameNumber: game.number, winner: game.result!.winner },
          system(this.now),
        );
        expect(same).toEqual({ ok: true, events: [] });
        const other: Side = game.result!.winner === 'A' ? 'B' : 'A';
        const different = reportGame(
          state,
          { encounterId: encounter.id, gameNumber: game.number, winner: other },
          system(this.now),
        );
        expect(different).toMatchObject({ ok: false, error: { code: 'conflictingResult' } });
        this.attempt(different);
      },
      () => {
        // Reports out of order, for unknown encounters and for encounters that are over.
        const unknown = reportGame(
          state,
          { encounterId: 'no-such-encounter', gameNumber: 1, winner: 'A' },
          system(this.now),
        );
        expect(unknown).toMatchObject({ ok: false, error: { code: 'unknownEncounter' } });
        this.attempt(unknown);
        if (!encounterId) return;
        const encounter = state.encounters[encounterId];
        const ahead = reportGame(
          state,
          { encounterId, gameNumber: nextGameNumber(encounter) + 1, winner: 'A' },
          system(this.now),
        );
        expect(ahead.ok).toBe(false);
        this.attempt(ahead);
        if (encounterOutcome(encounter).decided) {
          const late = reportGame(
            state,
            { encounterId, gameNumber: nextGameNumber(encounter), winner: 'B' },
            system(this.now),
          );
          expect(late.ok).toBe(false);
          this.attempt(late);
        }
      },
      () => {
        if (encounterId) this.attempt(startGame(state, { encounterId }, system(this.now)));
      },
    ];
    pick(rng, actions)();
  }

  /** Reverts a random council action, then reverts the revert and expects exactly the state from before. */
  private revertSomething(c: ReturnType<typeof council>): void {
    const { rng } = this;
    const candidates = this.state.events.filter((event) => REVERTIBLE_EVENT_TYPES.includes(event.type));
    if (candidates.length === 0) return;
    const before = this.state;
    if (!this.attempt(revertEvent(before, { eventId: pick(rng, candidates).id, reason: 'undo' }, c))) return;
    const reverted = this.state;
    const revertId = reverted.events[reverted.events.length - 1].id;
    if (!this.attempt(revertEvent(reverted, { eventId: revertId }, council(this.now, 'council-9')))) {
      throw new Error('a fresh revert must be revertible');
    }
    expect(derived(this.state)).toBe(derived(before));
    this.stats.revertRoundTrips++;
    // Half of the time the first revert stays in force: revert the revert of the revert.
    if (rng() < 0.5) {
      const again = this.state.events[this.state.events.length - 1].id;
      this.attempt(revertEvent(this.state, { eventId: again }, c));
      expect(derived(this.state)).toBe(derived(reverted));
    }
  }

  /** Council actions at the worst moment: whenever, also after the end. */
  disturb(actions: number): void {
    this.inHostile = true;
    for (let i = 0; i < actions; i++) {
      this.now += MINUTE;
      this.hostile();
    }
    this.inHostile = false;
  }

  /**
   * Plays until the tournament is complete; hostile actions are mixed in while the budget lasts, and `lateBudget`
   * more of them once the final is paired.
   */
  play(hostileBudget: number, lateBudget: number = 0): void {
    const { rng } = this;
    let budget = hostileBudget;
    let late = lateBudget;
    for (let step = 0; !isComplete(this.state); step++) {
      if (step > 3000) throw new Error(`no end in sight in phase ${getPhase(this.state)}`);
      this.now += MINUTE;
      // Late actions come while the final waits to start (it can still be paired again then) and during it.
      const duringFinal =
        late > 0 && this.state.final !== null && (finalUntouched(this.state) ? late > 3 : rng() < 0.5);
      if (duringFinal) late--;
      if (duringFinal || (budget > 0 && rng() < 0.35)) {
        if (!duringFinal) budget--;
        this.inHostile = true;
        this.hostile();
        this.inHostile = false;
        continue;
      }
      if (this.state.cancelled) {
        // A revert of a revert has cancelled the tournament again: the council takes the cancellation back.
        const taken = this.attempt(
          revertEvent(this.state, { eventId: this.state.cancelled.eventId }, council(this.now)),
        );
        expect(taken).toBe(true);
        continue;
      }
      const next = advance(this.state, system(this.now));
      if (!next.ok) {
        expect(next.error.code).toBe('paused');
        this.attempt(resume(this.state, {}, council(this.now)));
        continue;
      }
      if (this.attempt(next)) continue;
      // advance has nothing to do: a final that has not started is between the top two as they are now.
      if (getPhase(this.state) === 'final' && finalUntouched(this.state)) {
        const final = this.state.encounters[this.state.final!.encounterId];
        expect([final.teamA, final.teamB].sort()).toEqual([...expectedFinalists(this.state)!].sort());
      }

      const active = activeEncounters(this.state);
      if (active.length === 0) {
        if (this.state.paused) {
          this.attempt(resume(this.state, {}, council(this.now)));
          continue;
        }
        if (isComplete(this.state)) break;
        this.attempt(settleShort(this.state, `filler-${++this.substitutes}`, rng() < 0.6));
        continue;
      }
      const { encounter, gameNumber } = pick(rng, active);
      // Now and then somebody reports a draw: accepted only where draws are allowed, never in the final.
      if (rng() < 0.2) {
        const draw = reportGame(
          this.state,
          { encounterId: encounter.id, gameNumber, winner: 'draw' },
          system(this.now),
        );
        const allowed = encounter.kind !== 'final' && currentSettings(this.state).allowDraws;
        expect(draw.ok).toBe(allowed);
        if (this.attempt(draw)) continue;
      }
      const winner: Side = rng() < 0.5 ? 'A' : 'B';
      const loserScore = Math.floor(rng() * 10);
      const score = rng() < 0.6 ? (winner === 'A' ? { a: 10, b: loserScore } : { a: loserScore, b: 10 }) : undefined;
      const reported = this.attempt(
        reportGame(this.state, { encounterId: encounter.id, gameNumber, winner, score }, system(this.now)),
      );
      expect(reported).toBe(true);
    }
  }

  checkEnd(): void {
    const { state } = this;
    expect(isComplete(state)).toBe(true);
    const ranking = getFinalRanking(state)!;
    // Every admitted team exactly once, ranks 1..n.
    expect(ranking.map((entry) => entry.teamId).sort()).toEqual(state.teams.map((team) => team.id).sort());
    expect(ranking.map((entry) => entry.rank)).toEqual(ranking.map((_, index) => index + 1));
    if (state.final) {
      const final = state.encounters[state.final.encounterId];
      const outcome = encounterOutcome(final);
      if (outcome.winner) {
        expect(ranking[0].teamId).toBe(outcome.winner === 'A' ? final.teamA : final.teamB);
        expect(ranking[1].teamId).toBe(outcome.winner === 'A' ? final.teamB : final.teamA);
      }
    }
    expect(advance(state, system(this.now))).toEqual({ ok: true, events: [] });
    expect(openEncounters(state)).toEqual([]);
    this.stats.warnings += getWarnings(state).length;
    // Replaying the stored log is deterministic and deep-equal.
    const stored = JSON.parse(json({ config: state.config, events: state.events }));
    const replayed = replay(stored.config, stored.events);
    expect(replayed).toEqual(state);
    expect(replay(stored.config, stored.events)).toEqual(replayed);
    // The read side works on whatever state came out.
    expect(getSchedule(state, this.now)).not.toBeNull();
    for (const chunk of [...formatStandings(state), ...formatRounds(state), ...formatCurrentEncounters(state)]) {
      expect(chunk.length).toBeLessThanOrEqual(1900);
    }
  }
}

function simulate(
  teamCount: number,
  seed: number,
  hostileBudget: number,
  settings: SettingsOverrides,
  stats: Stats,
  lateBudget: number = 0,
) {
  const simulation = new Simulation(teamCount, createRng(seed * 1000 + teamCount), stats, settings, seed);
  simulation.play(hostileBudget, lateBudget);
  simulation.checkEnd();
  return simulation.state;
}

const SETTINGS: SettingsOverrides[] = [
  {},
  { base: { bestOf: 3, maxDurationMinutes: 240, allowDraws: true } },
  { base: { maxParallelEncounters: 2 }, kind: { final: { bestOf: 5 } } },
  { base: { mapTimeLimitMinutes: 15, drawRule: 'higherSeed', allowDraws: true } },
];

describe('whole tournaments, 4 to 16 teams', () => {
  it('run to a complete ranking with random results', () => {
    const stats = newStats();
    for (let teams = 4; teams <= 16; teams++) {
      for (let seed = 1; seed <= 2; seed++) {
        const state = simulate(teams, seed, 0, SETTINGS[seed - 1], stats);
        const plan = state.layout!.plan;
        expect(state.rounds).toHaveLength(plan.rounds);
        expect(state.final).not.toBeNull();
        expect(state.skipped).toEqual([]);

        const met = new Map<string, number>();
        const byes = new Map<string, number>();
        for (const encounter of allEncounters(state)) {
          if (encounter.stage !== 'main') continue;
          if (encounter.teamB === null) byes.set(encounter.teamA, (byes.get(encounter.teamA) ?? 0) + 1);
          else
            met.set(
              pairKey(encounter.teamA, encounter.teamB),
              (met.get(pairKey(encounter.teamA, encounter.teamB)) ?? 0) + 1,
            );
        }
        if (plan.format === 'roundRobin') {
          // Everybody met everybody once, and with an odd count everybody sat out once.
          expect(met.size).toBe((teams * (teams - 1)) / 2);
          expect([...met.values()].every((count) => count === 1)).toBe(true);
          expect([...byes.values()]).toEqual(teams % 2 === 1 ? new Array(teams).fill(1) : []);
        } else {
          // Fewer rounds than a round robin: never a rematch, never a second bye.
          expect([...met.values()].every((count) => count === 1)).toBe(true);
          expect([...byes.values()].every((count) => count === 1)).toBe(true);
        }
        // The final is between the top two of the standings.
        const final = state.encounters[state.final!.encounterId];
        expect([final.teamA, final.teamB]).toEqual(
          getStandings(state)
            .slice(0, 2)
            .map((row) => row.teamId),
        );
      }
    }
    expect(stats.swissRounds).toBeGreaterThan(50);
  });

  it('survive hostile sequences: withdrawals, forfeits, overrides, substitutions, settings changes, reverts, bad reports', () => {
    const stats = newStats();
    let events = 0;
    let drawnGames = 0;
    for (let teams = 4; teams <= 16; teams++) {
      for (let seed = 1; seed <= 4; seed++) {
        const state = simulate(teams, seed, 30, SETTINGS[seed % SETTINGS.length], stats);
        events += state.events.length;
        drawnGames += state.events.filter((event) => event.type === 'gameReported' && event.winner === 'draw').length;
      }
    }
    // The run really exercised the hostile paths.
    expect(events).toBeGreaterThan(2000);
    expect(stats.revertRoundTrips).toBeGreaterThan(50);
    expect(stats.cancellations).toBeGreaterThan(10);
    expect(drawnGames).toBeGreaterThan(20);
    expect(stats.rejections.get('drawNotAllowed') ?? 0).toBeGreaterThan(0);
    for (const code of [
      'conflictingResult',
      'unknownEncounter',
      'encounterDecided',
      'alreadyWithdrawn',
      'notWithdrawn',
      'invalidSettings',
    ]) {
      expect(stats.rejections.get(code) ?? 0).toBeGreaterThan(0);
    }
  });

  it('survive council actions during and after the final: it is paired again or stands with a warning', () => {
    const stats = newStats();
    for (let teams = 4; teams <= 12; teams++) {
      for (let seed = 1; seed <= 3; seed++) {
        const settings = SETTINGS[seed % SETTINGS.length];
        const simulation = new Simulation(teams, createRng(seed * 77 + teams), stats, settings, seed);
        simulation.play(8, 8);
        for (let round = 0; round < 3; round++) {
          // The tournament is over; the council keeps correcting things, and it is played to its end again.
          simulation.disturb(5);
          simulation.play(0, 4);
        }
        simulation.checkEnd();
      }
    }
    expect(stats.finalsUnpaired).toBeGreaterThan(1);
    expect(stats.warnings).toBeGreaterThan(3);
    expect(stats.rejections.get('noWarning') ?? 0).toBeGreaterThan(0);
  });

  it('are deterministic: the same seed gives the same log', () => {
    for (const teams of [5, 8, 13]) {
      const a = simulate(teams, 7, 20, SETTINGS[1], newStats());
      const b = simulate(teams, 7, 20, SETTINGS[1], newStats());
      expect(json(a.events)).toBe(json(b.events));
      expect(a).toEqual(b);
      const c = simulate(teams, 8, 20, SETTINGS[1], newStats());
      expect(json(c.events)).not.toBe(json(a.events));
    }
  });
});
