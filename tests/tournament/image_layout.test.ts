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
        expectedEnd: '21:45',
        footer: 'Updated 20:31',
        rounds: { 1: '20:00', 2: 'about 20:20' },
        final: '21:20',
      },
    };
    const texts = textsOf(single(state, options));
    expect(texts).toEqual(
      expect.arrayContaining(['21:45', 'EXPECTED END', 'Updated 20:31', '20:00', 'about 20:20', '21:20']),
    );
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

describe('planned tree', () => {
  it('draws the empty bracket from a plan: a box per encounter, a bye for an odd field, the final', () => {
    const [layout] = buildPlanLayout(
      { title: 'Friday Cup', format: 'swiss', rounds: 4, teamCount: 9, labels: { rounds: { 1: '20:00' } } },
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
        '20:00',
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
        startText: 'Starts at 20:00',
        layoutPreview: '8 teams -> Swiss, 4 rounds + final, about 1 h 50',
        enrolled: players.slice(0, 16),
        waitlist: players.slice(16),
        footer: 'Updated 19:12',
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
        'Starts at 20:00',
        'ENROLLED · 16',
        'WAITLIST · 7',
        'Updated 19:12',
      ]),
    );
  });

  it('counts what does not fit, takes teams with their players, and survives an empty list', () => {
    const many = Array.from({ length: 400 }, (_, index) => `Player ${index + 1}`);
    const crowded = buildRegistrationLayout({ title: 'Cup', enrolled: many, waitlist: many }, { measure: fakeMeasure });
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
});
