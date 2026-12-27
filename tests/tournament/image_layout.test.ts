import {
  advance,
  allEncounters,
  createTournament,
  finaliseTeams,
  forfeitEncounter,
  freezeLayout,
  getFinalRanking,
  getPhase,
  openEncounters,
  reportGame,
  startGame,
  TournamentState,
  withdrawTeam,
} from '../../src/tournament';
import {
  buildPlanLayout,
  buildRegistrationLayout,
  buildTournamentLayout,
  buildTreeLayout,
  buildViewModel,
  DARK_THEME,
  EncounterModel,
  fitText,
  ImageLayout,
  LayoutOptions,
  MAX_OUTPUT_WIDTH,
  MAX_PIXELS,
  MIN_OUTPUT_WIDTH,
  SideModel,
  TreeModel,
} from '../../src/tournament/image';
import { council, makeTeams, run, started } from './helpers';
import { at, begun, checkLayout, fakeMeasure, isRect, isText, MINUTE, playRound, T0, textBox } from './image_helpers';

const layoutsOf = (state: TournamentState, options: Partial<LayoutOptions> = {}): ImageLayout[] =>
  buildTournamentLayout(state, { now: T0 + 60 * MINUTE, measure: fakeMeasure, ...options });

const single = (state: TournamentState, options: Partial<LayoutOptions> = {}): ImageLayout => {
  const layouts = layoutsOf(state, options);
  expect(layouts).toHaveLength(1);
  return layouts[0];
};

/** Without a tight time cap the core plays a round robin whatever the number of teams. */
const ROUND_ROBIN = { base: { maxDurationMinutes: 1440 } };

const cardsOf = (layout: ImageLayout) => layout.nodes.filter(isRect).filter((node) => node.role === 'card');
const textsOf = (layout: ImageLayout): string[] => layout.nodes.filter(isText).map((node) => node.text);

/** Every encounter of the state has exactly one box, and every team exactly one row in the table. */
function expectComplete(state: TournamentState, layout: ImageLayout): void {
  const ids = cardsOf(layout)
    .map((card) => card.encounterId)
    .filter((id): id is string => id !== undefined);
  expect([...ids].sort()).toEqual(
    allEncounters(state)
      .map((encounter) => encounter.id)
      .sort(),
  );
  const rows = layout.nodes.filter(isRect).filter((node) => node.role === 'row' || node.role === 'podium');
  expect(rows.map((row) => row.teamId).sort()).toEqual(state.teams.map((team) => team.id).sort());
}

function playUntilFinal(state: TournamentState): TournamentState {
  let next = state;
  for (let round = 0; round < 20 && getPhase(next) === 'rounds'; round++) next = playRound(next, T0 + round * MINUTE);
  return next;
}

function withNames(names: string[], tournamentName: string = 'Weekly'): TournamentState {
  let state = createTournament({ id: 'weekly', name: tournamentName, seed: 1 });
  const teams = makeTeams(names.length).map((team, index) => ({ ...team, name: names[index] }));
  state = run(state, finaliseTeams(state, { teams }, at(T0)));
  state = run(state, freezeLayout(state, at(T0)));
  return run(state, advance(state, at(T0)));
}

describe('tournament image layout', () => {
  it.each([4, 5, 8, 16])('%i teams: one image, nothing overlaps, everything is there', (count) => {
    let state = begun(count);
    for (const [label, snapshot] of [
      ['round 1 paired', state],
      ['after round 1', (state = playRound(state, T0 + MINUTE))],
      ['after round 2', (state = playRound(state, T0 + 2 * MINUTE))],
    ] as Array<[string, TournamentState]>) {
      const layout = single(snapshot);
      expect(() => checkLayout(layout)).not.toThrow();
      expectComplete(snapshot, layout);
      expect(layout.width).toBe(1200);
      expect(layout.height).toBeLessThanOrEqual(2200);
      expect(label).toBeTruthy();
    }
  });

  it('16 teams in the middle of the event stay under 2000 pixels', () => {
    const state = playRound(playRound(begun(16), T0 + MINUTE), T0 + 2 * MINUTE);
    expect(single(state).height).toBeLessThan(2000);
  });

  it('shows a box for every encounter to come: placeholders for Swiss, the real pairings for a round robin', () => {
    const swiss = begun(8);
    const swissLayout = single(swiss);
    // 4 rounds of 4 encounters and the final
    expect(cardsOf(swissLayout)).toHaveLength(4 * 4 + 1);
    expect(textsOf(swissLayout)).toContain('paired after round 1');
    expect(textsOf(swissLayout)).toEqual(expect.arrayContaining(['1st seed', '2nd seed']));

    const roundRobin = begun(5);
    const layout = single(roundRobin);
    // 5 rounds of 2 encounters and a bye, and the final
    expect(cardsOf(layout)).toHaveLength(5 * 3 + 1);
    expect(textsOf(layout).filter((text) => text === 'BYE')).toHaveLength(5);
    expect(textsOf(layout)).not.toContain('TBD');
    // Every team plays every other exactly once over the five rounds.
    const names = layout.nodes.filter(isText).filter((node) => node.role === 'name' && node.font.size <= 22);
    expect(names.length).toBeGreaterThanOrEqual(5 * 5);
  });

  it('a bye box for an odd Swiss field, also in the rounds that are not paired yet', () => {
    const state = begun(7);
    const layout = single(state);
    expect(() => checkLayout(layout)).not.toThrow();
    const rounds = buildViewModel(state, { now: T0 }).rounds;
    expect(rounds.length).toBeGreaterThan(1);
    expect(textsOf(layout).filter((text) => text === 'BYE')).toHaveLength(rounds.length);
    expect(cardsOf(layout)).toHaveLength(rounds.length * 4 + 1);
  });

  it.each([5, 8, 16])('%i teams: scores of four digits fit, in the matches and in the table', (count) => {
    let state = begun(count);
    for (let round = 0; round < 20 && getPhase(state) === 'rounds'; round++) {
      for (const encounter of Object.values(state.encounters)) {
        if (!encounter.teamB || encounter.games[0]?.result) continue;
        const score = { a: 9999, b: 1000 + round };
        const input = { encounterId: encounter.id, gameNumber: 1, winner: 'A' as const, score };
        state = run(state, reportGame(state, input, at(T0 + round * MINUTE)));
      }
      state = run(state, advance(state, at(T0 + round * MINUTE)));
      const layout = single(state);
      expect(() => checkLayout(layout)).not.toThrow();
      expectComplete(state, layout);
    }
    expect(textsOf(single(state)).join(' ')).toMatch(/9999|[+]\d{4,}/);
  });

  it('marks what is being played, a forfeit and a team that has left', () => {
    let state = begun(7);
    const [first, second] = openEncounters(state);
    state = run(state, forfeitEncounter(state, { encounterId: first.id, by: 'B' }, council(T0)));
    state = run(state, startGame(state, { encounterId: second.id }, at(T0)));
    const live = single(state, { now: T0 });
    expect(textsOf(live)).toContain('FF');
    expect(textsOf(live)).toContain('W');
    expect(textsOf(live)).toContain('ROUND 1 OF 4 · LIVE');
    const liveCard = cardsOf(live).find((card) => card.encounterId === second.id);
    expect(liveCard?.strokeWidth).toBe(2);
    expect(cardsOf(live).find((card) => card.encounterId === first.id)?.strokeWidth).toBe(1);

    state = playRound(state, T0 + MINUTE);
    state = run(state, withdrawTeam(state, { teamId: 'T6' }, council(T0 + MINUTE)));
    state = run(state, advance(state, at(T0 + MINUTE)));
    const layout = single(state);
    expect(() => checkLayout(layout)).not.toThrow();
    expectComplete(state, layout);
    expect(textsOf(layout)).toContain('OUT');
    const struck = layout.nodes.filter(isText).filter((node) => node.strike);
    expect(struck.map((node) => node.teamId)).toEqual(['T6']);
  });

  it('highlights the top two once there are results, and the finalists once the final is paired', () => {
    const fresh = buildViewModel(begun(8), { now: T0 });
    expect(fresh.table?.rows.filter((row) => row.finalist)).toHaveLength(0);
    const played = playRound(begun(8), T0 + MINUTE);
    const model = buildViewModel(played, { now: T0 + MINUTE });
    expect(model.table?.rows.filter((row) => row.finalist).map((row) => row.rank)).toEqual([1, 2]);
    const layout = single(played);
    expect(layout.nodes.filter(isRect).filter((node) => node.role === 'bar' && node.w === 5)).toHaveLength(3);
  });

  it('a best-of-3 final: every game has its score, the champion is marked', () => {
    let state = playUntilFinal(begun(8));
    expect(getPhase(state)).toBe('final');
    const final = state.final!.encounterId;
    const report = (game: number, winner: 'A' | 'B', a: number, b: number): void => {
      state = run(state, reportGame(state, { encounterId: final, gameNumber: game, winner, score: { a, b } }, at(T0)));
    };
    report(1, 'A', 10, 7);
    const running = single(state);
    expect(() => checkLayout(running)).not.toThrow();
    expect(textsOf(running)).toContain('FINAL · LIVE');
    report(2, 'B', 4, 10);
    report(3, 'B', 9, 10);
    expect(getPhase(state)).toBe('completed');

    const layout = single(state);
    expect(() => checkLayout(layout)).not.toThrow();
    expectComplete(state, layout);
    const texts = textsOf(layout);
    expect(texts).toContain('COMPLETED');
    expect(texts).toContain('BEST OF 3');
    expect(texts).toContain('GAMES  10:7  4:10  9:10');
    // The podium: three boxes, the champion's first in the ranking, the rest in the table.
    const podium = layout.nodes.filter(isRect).filter((node) => node.role === 'podium');
    const ranking = getFinalRanking(state)!;
    expect(podium.map((node) => node.teamId).sort()).toEqual(
      ranking
        .slice(0, 3)
        .map((entry) => entry.teamId)
        .sort(),
    );
    expect(texts).toEqual(expect.arrayContaining(['CHAMPION', 'RUNNER-UP', 'THIRD PLACE', 'PLACES 4 TO 8']));
    // The champion's row in the final is inverted.
    expect(layout.nodes.filter(isRect).filter((node) => node.role === 'highlight')).toHaveLength(1);
    const model = buildViewModel(state, { now: T0 });
    expect(model.final?.champion).toBe(ranking[0].teamId);
  });

  it('draws the two connectors from the standings into the final, and none between Swiss rounds', () => {
    const state = playUntilFinal(begun(8));
    const layout = single(state);
    const paths = layout.nodes.filter((node) => node.type === 'path');
    const final = state.final!.encounterId;
    expect(paths.map((node) => (node.type === 'path' ? node.edge : '')).sort()).toEqual(
      [`main>${final}:0`, `main>${final}:1`, 'main>'].sort(),
    );
    const card = cardsOf(layout).find((node) => node.encounterId === final)!;
    for (const path of paths) {
      if (path.type !== 'path' || path.edge === 'main>') continue;
      const [x, y] = path.points[path.points.length - 1];
      expect(x).toBeCloseTo(card.x, 5);
      expect(y).toBeGreaterThan(card.y);
      expect(y).toBeLessThan(card.y + card.h);
      expect(path.dash).toBeUndefined();
    }
    expect(textsOf(layout)).toEqual(expect.arrayContaining(['1st', '2nd', 'MAIN STAGE · SWISS', 'FINAL']));
  });

  it('truncates long and hostile names by measured width', () => {
    const names = [
      'The Extraordinarily Long-Winded Gentlemen of the Flag Capturing Society',
      '🔥🔥 Fire Squad 🔥🔥',
      'WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWW',
      'ウィークリー杯チームウィークリー杯チームウィークリー杯チーム',
      '`code` @everyone\n\u202eevil',
      'Z\u0336\u0322\u031b\u0353a\u0337\u031b\u0354l\u0336\u0349\u0308\u0301g\u0335\u0331\u0308o\u0334\u0327\u035d',
      '\u200b\u200b',
      'مرحبا بالعالم',
    ];
    let state = withNames(names, 'A Tournament With A Name That Is Much Longer Than Any Sensible Person Would Pick');
    state = playRound(state, T0 + MINUTE);
    const layout = single(state);
    expect(() => checkLayout(layout)).not.toThrow();
    expectComplete(state, layout);
    const drawn = layout.nodes.filter(isText).filter((node) => node.role === 'name');
    expect(drawn.some((node) => node.text.endsWith('…'))).toBe(true);
    for (const node of drawn) {
      expect(node.text).not.toMatch(/[`\n\u202e\u200b]/);
      expect(node.width).toBeLessThanOrEqual(node.maxWidth! + 0.01);
    }
    // A name with nothing visible in it is shown as "?".
    expect(drawn.some((node) => node.text === '?')).toBe(true);
    expect(textsOf(layout).some((text) => text.startsWith('A Tournament With') && text.endsWith('…'))).toBe(true);
  });

  it('fitText keeps what fits, cuts the rest with an ellipsis and never splits an emoji', () => {
    const font = { size: 20, weight: 'normal' as const };
    expect(fitText(fakeMeasure, 'short', font, 500)).toEqual({ text: 'short', width: fakeMeasure('short', font) });
    const cut = fitText(fakeMeasure, 'a rather long team name', font, 120);
    expect(cut.text.endsWith('…')).toBe(true);
    expect(cut.width).toBeLessThanOrEqual(120);
    expect(fitText(fakeMeasure, '👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦', font, 60).text).toMatch(/^(👨‍👩‍👧‍👦)*…$/u);
    expect(fitText(fakeMeasure, 'anything', font, 1)).toEqual({ text: '', width: 0 });
  });

  it('offers the cross table for a round robin: every encounter once from each side', () => {
    let state = playRound(begun(6), T0 + MINUTE);
    state = playRound(state, T0 + 2 * MINUTE);
    const layout = single(state, { view: 'crossTable' });
    expect(() => checkLayout(layout)).not.toThrow();
    const cells = layout.nodes.filter(isRect).filter((node) => node.role === 'cell');
    const played = allEncounters(state).filter((encounter) => encounter.teamB !== null);
    for (const side of ['A', 'B']) {
      expect(
        cells
          .filter((cell) => cell.side === side)
          .map((cell) => cell.encounterId)
          .sort(),
      ).toEqual(played.map((encounter) => encounter.id).sort());
    }
    expect(textsOf(layout)).toContain('CROSS TABLE');
    // The tree is the default, and a Swiss tournament has no cross table.
    expect(textsOf(single(state))).not.toContain('CROSS TABLE');
    expect(textsOf(single(begun(8), { view: 'crossTable' }))).not.toContain('CROSS TABLE');
  });

  it.each([12, 20, 24, 30])('cross table of %i teams: sane geometry, or the tree where it cannot fit', (count) => {
    let state = begun(count, ROUND_ROBIN);
    state = playRound(state, T0 + MINUTE);
    const layouts = layoutsOf(state, { view: 'crossTable' });
    for (const layout of layouts) {
      expect(() => checkLayout(layout)).not.toThrow();
      for (const rect of layout.nodes.filter(isRect)) {
        expect(rect.w).toBeGreaterThan(0);
        expect(rect.h).toBeGreaterThan(0);
      }
    }
    const texts = layouts.flatMap(textsOf);
    expect(texts.includes('CROSS TABLE')).toBe(count <= 20);
    if (count <= 20) {
      const names = layouts.flatMap((layout) => layout.nodes.filter(isRect)).filter((node) => node.role === 'cell');
      expect(names.length).toBeGreaterThan(0);
      const [first] = layouts[0].nodes.filter(isRect).filter((node) => node.role === 'row');
      expect(first.w).toBeGreaterThanOrEqual(150);
    } else {
      // Every encounter that is paired has its box in the tree.
      const ids = layouts.flatMap((layout) => cardsOf(layout).map((card) => card.encounterId)).filter(Boolean);
      expect(ids.sort()).toEqual(
        allEncounters(state)
          .map((encounter) => encounter.id)
          .sort(),
      );
    }
  });

  it('the small cells of a big cross table still say LIVE in full', () => {
    const state = begun(20, ROUND_ROBIN);
    const texts = layoutsOf(state, { view: 'crossTable', now: T0 }).flatMap(textsOf);
    expect(texts.filter((text) => text === 'LIVE').length).toBeGreaterThanOrEqual(20);
  });

  it('splits a field that does not fit into several images, each with the header', () => {
    const state = playRound(begun(16), T0 + MINUTE);
    const layouts = layoutsOf(state, { maxHeight: 1000 });
    expect(layouts.length).toBeGreaterThan(1);
    for (const layout of layouts) {
      expect(() => checkLayout(layout)).not.toThrow();
      expect(textsOf(layout).some((text) => text.includes(`of ${layouts.length}`))).toBe(true);
    }
    const ids = layouts.flatMap((layout) => cardsOf(layout).map((card) => card.encounterId)).filter(Boolean);
    expect(ids.sort()).toEqual(
      allEncounters(state)
        .map((encounter) => encounter.id)
        .sort(),
    );
  });

  it('uses the labels of the caller and never the clock', () => {
    const state = begun(8);
    const options: Partial<LayoutOptions> = {
      labels: {
        start: 'Starts Sat 2 Jan, 20:00 CET',
        expectedEnd: 'about 21:45 CET',
        footer: 'Updated 20:31 CET',
        rounds: { 1: '20:00 CET', 2: '~20:20 CET' },
        final: '~21:20 CET',
      },
    };
    const texts = textsOf(single(state, options));
    expect(texts).toEqual(
      expect.arrayContaining([
        'about 21:45 CET',
        'EXPECTED END',
        'Updated 20:31 CET',
        '20:00 CET',
        '~20:20 CET',
        '~21:20 CET',
      ]),
    );
    // The date is for the time before the start; then the round and the expected end are what matters.
    expect(texts).not.toContain('Starts Sat 2 Jan, 20:00 CET');
    expect(textsOf(single(started(8), options))).toContain('Starts Sat 2 Jan, 20:00 CET');
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('the clock was read');
    });
    try {
      expect(JSON.stringify(layoutsOf(state, options))).toBe(JSON.stringify(layoutsOf(state, options)));
    } finally {
      spy.mockRestore();
    }
  });

  it('scales to the requested width and takes another theme', () => {
    const state = begun(4);
    expect(single(state).scale).toBe(1);
    expect(single(state, { width: 2400 }).scale).toBe(2);
    const dark = single(state, { theme: DARK_THEME });
    expect(dark.background).toBe(DARK_THEME.colors.paper);
    expect(dark.theme).toBe('dark');
    expect(() => checkLayout(dark)).not.toThrow();
  });

  it('clamps the width and never asks for more than MAX_PIXELS, whatever the height', () => {
    const scaleOf = (width: number): number => single(begun(4), { width }).scale;
    expect(scaleOf(4000)).toBe(MAX_OUTPUT_WIDTH / 1200);
    expect(scaleOf(1)).toBe(MIN_OUTPUT_WIDTH / 1200);
    expect(scaleOf(Number.NaN)).toBe(1);
    expect(scaleOf(Number.POSITIVE_INFINITY)).toBe(1);

    // 256 teams: a round is one block of 128 boxes that cannot be split.
    const plan = { title: 'Cup', format: 'swiss' as const, rounds: 4, teamCount: 256 };
    const pixels = (layout: ImageLayout): number =>
      Math.round(layout.width * layout.scale) * Math.round(layout.height * layout.scale);
    const [tall] = buildPlanLayout(plan, { measure: fakeMeasure, width: 4000 });
    expect(tall.height).toBeGreaterThan(5000);
    expect(pixels(tall)).toBeLessThanOrEqual(MAX_PIXELS);
    expect(pixels(tall)).toBeGreaterThan(MAX_PIXELS * 0.99);
    // A page of the default height is not affected at any width.
    expect(1200 * 2200 * (MAX_OUTPUT_WIDTH / 1200) ** 2).toBeLessThan(MAX_PIXELS);
  });

  it('shows the teams before the layout is frozen', () => {
    let state = createTournament({ id: 'weekly', name: 'Weekly', seed: 1 });
    state = run(state, finaliseTeams(state, { teams: makeTeams(6) }, at(T0)));
    const layout = single(state);
    expect(() => checkLayout(layout)).not.toThrow();
    expect(textsOf(layout)).toEqual(expect.arrayContaining(['STARTING SOON', 'TEAMS', 'Team 6']));
    expect(cardsOf(layout)).toHaveLength(0);
    expect(() => checkLayout(single(started(6)))).not.toThrow();
  });
});

/**
 * A round robin shows its later rounds before the core pairs them. What the image says must be what the core then
 * does, also after teams have left: their opponents get a bye, and a pairing of two teams that left is gone.
 */
describe('planned rounds of a round robin with withdrawn teams', () => {
  type Pair = [string, string | null];
  const byTeam = (a: Pair, b: Pair): number => a[0].localeCompare(b[0]);
  const plannedRounds = (state: TournamentState): Map<number, Pair[]> =>
    new Map(
      buildViewModel(state, { now: T0 })
        .rounds.filter((round) => round.status === 'upcoming')
        .map((round) => [
          round.number,
          round.nodes.map((node): Pair => [node.encounter!.a.teamId, node.encounter!.b?.teamId ?? null]).sort(byTeam),
        ]),
    );
  const combinations: Array<[number, string[]]> = [4, 5, 6].flatMap((count) => {
    const ids = Array.from({ length: count }, (_, index) => `T${index + 1}`);
    const pairs = ids.flatMap((first, index) => ids.slice(index + 1).map((second) => [first, second]));
    return [...ids.map((id) => [id]), ...pairs].map((out): [number, string[]] => [count, out]);
  });

  it.each(combinations)('%i teams without %j', (count, out) => {
    let state = begun(count, ROUND_ROBIN);
    for (const teamId of out) state = run(state, withdrawTeam(state, { teamId }, council(T0)));
    const planned = plannedRounds(state);
    const total = count % 2 === 0 ? count - 1 : count;
    expect([...planned.keys()]).toEqual(Array.from({ length: total - 1 }, (_, index) => index + 2));

    // As drawn: a box per pairing, BYE where the opponent has left.
    const layout = single(state);
    expect(() => checkLayout(layout)).not.toThrow();
    const plannedCards = cardsOf(layout).filter((card) => card.encounterId === undefined);
    expect(plannedCards).toHaveLength([...planned.values()].flat().length + 1); // and the final
    const byes = [...planned.values()].flat().filter(([, opponent]) => opponent === null).length;
    const firstRoundByes = allEncounters(state).filter((encounter) => encounter.teamB === null).length;
    expect(textsOf(layout).filter((text) => text === 'BYE')).toHaveLength(byes + firstRoundByes);

    for (let step = 1; step <= 2 * total && getPhase(state) === 'rounds'; step++) {
      state = playRound(state, T0 + step * MINUTE);
    }
    expect(state.rounds).toHaveLength(total);
    for (const [number, pairs] of planned) {
      const actual = state.rounds[number - 1].encounterIds
        .map((id): Pair => [state.encounters[id].teamA, state.encounters[id].teamB])
        .sort(byTeam);
      expect(pairs).toEqual(actual);
    }
    // Both cases really occur in what was compared.
    const teamsPerRound = [...planned.values()].map((pairs) => pairs.flat().filter(Boolean).length);
    expect(teamsPerRound.every((teams) => teams === count - out.length)).toBe(true);
  });

  it('two teams that have left and would meet: their pairing is dropped, nobody gets a bye for it', () => {
    let state = begun(4, ROUND_ROBIN);
    for (const teamId of ['T1', 'T2']) state = run(state, withdrawTeam(state, { teamId }, council(T0)));
    const planned = [...plannedRounds(state).values()];
    expect(planned).toContainEqual([['T3', 'T4']]);
    expect(planned.flat().some(([, opponent]) => opponent === null)).toBe(true);
  });
});

describe('planned tree', () => {
  it('draws the empty bracket from a plan: a box per encounter, a bye for an odd field, the final', () => {
    const [layout] = buildPlanLayout(
      { title: 'Friday Cup', format: 'swiss', rounds: 4, teamCount: 9, labels: { rounds: { 1: '20:00 CET' } } },
      { measure: fakeMeasure },
    );
    expect(() => checkLayout(layout)).not.toThrow();
    expect(cardsOf(layout)).toHaveLength(4 * 5 + 1);
    const texts = textsOf(layout);
    expect(texts.filter((text) => text === 'BYE')).toHaveLength(4);
    expect(texts).toEqual(
      expect.arrayContaining([
        'PLANNED',
        'Swiss · 4 rounds + final · 9 teams',
        '20:00 CET',
        'paired after round 3',
        'BEST OF 3',
      ]),
    );
    const dashed = layout.nodes.filter((node) => node.type === 'path' && node.dash !== undefined);
    expect(dashed).toHaveLength(3);
  });

  it('follows the number of teams', () => {
    const cards = (teamCount: number, rounds: number): number =>
      cardsOf(buildPlanLayout({ title: 'Cup', format: 'roundRobin', rounds, teamCount }, { measure: fakeMeasure })[0])
        .length;
    expect(cards(4, 3)).toBe(3 * 2 + 1);
    expect(cards(6, 5)).toBe(5 * 3 + 1);
  });
});

describe('generic tree', () => {
  const side = (teamId: string, total: string, winner: boolean): SideModel => ({
    teamId,
    name: `Team ${teamId}`,
    total,
    maps: [],
    mapWon: [],
    winner,
    forfeits: false,
  });
  const encounter = (id: string, a: SideModel, b: SideModel, status: EncounterModel['status']): EncounterModel => ({
    id,
    final: false,
    round: null,
    status,
    bestOf: 1,
    a,
    b,
    hasTotals: status === 'done',
  });
  const knockout: TreeModel = {
    stages: [
      {
        id: 'knockout',
        title: 'KNOCKOUT',
        kind: 'main',
        rounds: [
          {
            id: 'semi',
            title: 'Semi-finals',
            nodes: [
              { id: 'sf1', encounter: encounter('sf1', side('a', '1', true), side('d', '0', false), 'done') },
              { id: 'sf2', encounter: encounter('sf2', side('b', '0', false), side('c', '1', true), 'done') },
            ],
          },
          {
            id: 'final',
            title: 'Final',
            nodes: [{ id: 'f', encounter: encounter('f', side('a', '', false), side('c', '', false), 'open') }],
          },
        ],
      },
    ],
    edges: [
      { from: { node: 'sf1' }, to: { node: 'f', slot: 0 }, resolved: true },
      { from: { node: 'sf2' }, to: { node: 'f', slot: 1 } },
    ],
  };

  it('lays out a single-elimination stage: the final between its semi-finals, joined by winner edges', () => {
    const [layout] = buildTreeLayout(
      knockout,
      { title: 'Knockout', summary: '4 teams', status: { text: 'RUNNING', tone: 'live' } },
      { measure: fakeMeasure },
    );
    expect(() => checkLayout(layout)).not.toThrow();
    const card = (id: string) => cardsOf(layout).find((node) => node.encounterId === id)!;
    const [sf1, sf2, final] = [card('sf1'), card('sf2'), card('f')];
    const centre = (box: { y: number; h: number }): number => box.y + box.h / 2;
    // The semi-finals are stacked in one column, the final is to their right and vertically between them.
    expect(sf1.x).toBe(sf2.x);
    expect(sf2.y).toBeGreaterThanOrEqual(sf1.y + sf1.h);
    expect(final.x).toBeGreaterThan(sf1.x + sf1.w);
    expect(centre(final)).toBeCloseTo((centre(sf1) + centre(sf2)) / 2, 0);

    const paths = layout.nodes.flatMap((node) => (node.type === 'path' ? [node] : []));
    expect(paths.map((path) => path.edge).sort()).toEqual(['sf1>f:0', 'sf2>f:1']);
    const rows = layout.nodes
      .filter(isText)
      .filter((node) => node.role === 'name' && textBox(node).x >= final.x)
      .map((node) => node.y);
    paths.forEach((path, index) => {
      const source = index === 0 ? sf1 : sf2;
      const [start, ...rest] = path.points;
      const end = rest[rest.length - 1];
      // From the middle of the right edge of the semi-final to the row of the final the winner goes into.
      expect(start).toEqual([source.x + source.w, centre(source)]);
      expect(end[0]).toBe(final.x);
      expect(end[1]).toBeCloseTo(rows[index], 5);
      // Elbow connector: only horizontal and vertical segments.
      path.points.slice(1).forEach(([x, y], position) => {
        const [px, py] = path.points[position];
        expect(x === px || y === py).toBe(true);
      });
    });
    // A decided edge is solid, an open one dashed.
    expect(paths[0].dash).toBeUndefined();
    expect(paths[1].dash).toBeDefined();
  });

  it('centres a later round on what feeds it, also over three rounds', () => {
    const leaf = (id: string) => ({ id, slots: ['TBD', 'TBD'] as [string, string] });
    const tree: TreeModel = {
      stages: [
        {
          id: 'ko',
          title: 'KNOCKOUT',
          kind: 'main',
          rounds: [
            { id: 'q', title: 'Quarter-finals', nodes: ['q1', 'q2', 'q3', 'q4'].map(leaf) },
            { id: 's', title: 'Semi-finals', nodes: ['s1', 's2'].map(leaf) },
            { id: 'f', title: 'Final', nodes: [leaf('f')] },
          ],
        },
      ],
      edges: [
        { from: { node: 'q1' }, to: { node: 's1', slot: 0 } },
        { from: { node: 'q2' }, to: { node: 's1', slot: 1 } },
        { from: { node: 'q3' }, to: { node: 's2', slot: 0 } },
        { from: { node: 'q4' }, to: { node: 's2', slot: 1 } },
        { from: { node: 's1' }, to: { node: 'f', slot: 0 } },
        { from: { node: 's2' }, to: { node: 'f', slot: 1 } },
      ],
    };
    const [layout] = buildTreeLayout(
      tree,
      { title: 'Knockout', summary: '8 teams', status: { text: 'PLANNED', tone: 'neutral' } },
      { measure: fakeMeasure },
    );
    expect(() => checkLayout(layout)).not.toThrow();
    const cards = cardsOf(layout);
    expect(cards).toHaveLength(7);
    const columns = [...new Set(cards.map((node) => node.x))].sort((a, b) => a - b);
    expect(columns).toHaveLength(3);
    const centres = columns.map((x) => cards.filter((node) => node.x === x).map((node) => node.y + node.h / 2));
    expect(centres[1][0]).toBeCloseTo((centres[0][0] + centres[0][1]) / 2, 0);
    expect(centres[1][1]).toBeCloseTo((centres[0][2] + centres[0][3]) / 2, 0);
    expect(centres[2][0]).toBeCloseTo((centres[1][0] + centres[1][1]) / 2, 0);
    expect(layout.nodes.filter((node) => node.type === 'path')).toHaveLength(6);
  });
});

describe('registration image layout', () => {
  const players = Array.from({ length: 23 }, (_, index) => `Player ${index + 1}`);

  it('lists the enrolled and the waitlist in columns', () => {
    const layout = buildRegistrationLayout(
      {
        title: 'Friday Cup',
        startText: 'Starts Sat 2 Jan, 20:00 CET',
        hint: '2 more players unlock another team',
        layoutPreview: '8 teams -> Swiss, 4 rounds + final, about 1 h 50',
        enrolled: players.slice(0, 16),
        waitlist: players.slice(16),
        footer: 'Updated 19:12 CET',
      },
      { measure: fakeMeasure },
    );
    expect(() => checkLayout(layout)).not.toThrow();
    const entries = layout.nodes.filter(isRect).filter((node) => node.role === 'entry');
    expect(entries).toHaveLength(23);
    expect(new Set(entries.map((node) => node.x)).size).toBe(3);
    const texts = textsOf(layout);
    for (const name of players) expect(texts).toContain(name);
    expect(texts).toEqual(
      expect.arrayContaining([
        'REGISTRATION OPEN',
        'Starts Sat 2 Jan, 20:00 CET',
        '2 MORE PLAYERS UNLOCK ANOTHER TEAM',
        'ENROLLED · 16',
        'WAITLIST · 7',
        'Updated 19:12 CET',
      ]),
    );
  });

  it('counts what does not fit, takes teams with their players, and survives an empty list', () => {
    const many = Array.from({ length: 400 }, (_, index) => `Player ${index + 1}`);
    const crowded = buildRegistrationLayout(
      { title: 'Cup', enrolled: many, waitlist: many },
      { measure: fakeMeasure, maxHeight: 2200 },
    );
    expect(() => checkLayout(crowded)).not.toThrow();
    expect(crowded.height).toBeLessThanOrEqual(2200);
    expect(textsOf(crowded).filter((text) => /^\+\d+ MORE$/.test(text))).toHaveLength(2);

    const teams = buildRegistrationLayout(
      {
        title: 'Cup',
        enrolledTitle: 'TEAMS',
        enrolled: [{ name: 'Laser Sharks', detail: 'deen, heinrich5991' }, { name: 'x'.repeat(300) }],
      },
      { measure: fakeMeasure },
    );
    expect(() => checkLayout(teams)).not.toThrow();
    expect(textsOf(teams)).toEqual(expect.arrayContaining(['TEAMS · 2', 'deen, heinrich5991']));

    const empty = buildRegistrationLayout({ title: 'Cup', enrolled: [] }, { measure: fakeMeasure });
    expect(() => checkLayout(empty)).not.toThrow();
    expect(textsOf(empty)).toContain('Nobody yet.');
  });

  it('shows all teams and all players, however many: the picture gets longer', () => {
    const players = Array.from({ length: 200 }, (_, index) => `Player ${index + 1}`);
    const teams = Array.from({ length: 100 }, (_, index) => ({ name: `Team ${index + 1}`, detail: 'Ann & Bob' }));
    const layout = buildRegistrationLayout({ title: 'Cup', teams, enrolled: players }, { measure: fakeMeasure });
    expect(() => checkLayout(layout)).not.toThrow();
    const texts = textsOf(layout);
    expect(texts).toEqual(expect.arrayContaining([...players, ...teams.map(({ name }) => name), 'TEAMS · 100']));
    expect(texts.filter((text) => text.includes('MORE'))).toEqual([]);
    expect(texts.indexOf('TEAMS · 100')).toBeLessThan(texts.indexOf('ENROLLED · 200'));
  });

  it('after the draft every team is in the first pictures of the message, with the largest fields too', () => {
    for (const count of [4, 8, 16, 32, 64]) {
      const state = run(started(count), advance(started(count), { now: T0, actor: 'system', role: 'system' }));
      const shown = layoutsOf(state)
        .slice(0, 10)
        .flatMap((layout) => layout.nodes.filter(isText))
        .filter((node) => node.role === 'name')
        .map((node) => node.teamId);
      expect(new Set(shown)).toEqual(new Set(state.teams.map(({ id }) => id)));
    }
  });
});
