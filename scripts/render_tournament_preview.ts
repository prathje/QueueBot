/**
 * Renders sample tournament images, to look at the design without a Discord server.
 *
 *   npx ts-node scripts/render_tournament_preview.ts <output directory>
 *
 * Every sample is played with the real tournament core from a fixed seed, so the pictures are the same on every
 * run. Prints the fonts in use and how long each image took (wall clock and CPU time, mean of five renders).
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  advance,
  applyEvents,
  CommandContext,
  CommandResult,
  createRng,
  createTournament,
  encounterOutcome,
  EncounterState,
  finaliseTeams,
  forfeitEncounter,
  formatLayoutPreview,
  freezeLayout,
  getPhase,
  getSchedule,
  openEncounters,
  planLayout,
  reportGame,
  Rng,
  SettingsOverrides,
  startGame,
  TournamentState,
  withdrawTeam,
} from '../src/tournament';
import {
  buildPlanLayout,
  buildRegistrationLayout,
  buildTimeLabels,
  buildTournamentLayout,
  buildTreeLayout,
  EncounterModel,
  HeaderModel,
  ImageLayout,
  MeasureText,
  planDataFrom,
  RegistrationImageData,
  renderPlanImage,
  renderRegistrationImage,
  renderTournamentImage,
  renderTreeImage,
  RenderOptions,
  SideModel,
  TimeLabelInput,
  TimeLabels,
  timesFromSchedule,
  tournamentImageFonts,
  TournamentPlanData,
  TreeModel,
} from '../src/tournament/image';

const MINUTE = 60_000;
const TIME_ZONE = 'Europe/Berlin';
/** Fri 8 Jan 2027, 20:00 in Berlin. */
const FRIDAY = Date.UTC(2027, 0, 8, 19, 0);
/** Sat 9 Jan 2027, 18:00 in Berlin. */
const SATURDAY = Date.UTC(2027, 0, 9, 17, 0);
/** Sun 10 Jan 2027, 19:30 in Berlin. */
const SUNDAY = Date.UTC(2027, 0, 10, 18, 30);
/** Fri 2 Jul 2027, 20:00 in Berlin: summer time. */
const SUMMER = Date.UTC(2027, 6, 2, 18, 0);

const TEAM_NAMES = [
  'Grenade Grannies',
  'Hammer Time',
  'Laser Sharks',
  'Flag Runners',
  'Blue Screen',
  'No Scope Society',
  'Tee Party',
  'Rocket Rodeo',
  'Katana Kittens',
  'Midnight Riders',
  'Spawn Campers Anonymous',
  'Shotgun Wedding',
  'Double Jump',
  'Freeze Frame',
  'Null Pointers',
  'Ninja Turtlenecks',
];

const PLAYER_NAMES = [
  'nameless tee',
  'Sorah',
  'pwnz0r',
  'Ryozuki',
  'heinrich5991',
  'Learath2',
  'deen',
  'Chairn',
  'Zwelf',
  'Robyt3',
  'ChillerDragon',
  'fokkonaut',
  'Jupstar',
  'Patiga',
  'TsFreddie',
  'archimede67',
  'Voxel',
  'louis',
  'Cøke',
  'Ravie',
  'Skeith',
  'Pipou',
  'Ama',
  'trafalgar',
  'Freezestyler',
  'murpi',
];

const system = (now: number): CommandContext => ({ now, actor: 'system', role: 'system' });
const council = (now: number): CommandContext => ({ now, actor: 'council-1', role: 'council' });

function run(state: TournamentState, result: CommandResult): TournamentState {
  if (!result.ok) throw new Error(`command rejected: ${result.error.code} ${result.error.message}`);
  const applied = applyEvents(state, result.events);
  if (!applied.ok) throw new Error(`events rejected: ${applied.error.code} ${applied.error.message}`);
  return applied.state;
}

/** A sample tournament being played: the state, a clock and the dice. */
class Sample {
  state: TournamentState;
  now: number;
  private readonly rng: Rng;

  constructor(
    name: string,
    readonly startAt: number,
    teamCount: number,
    seed: number,
    settings: SettingsOverrides = {},
    names = TEAM_NAMES,
  ) {
    this.now = startAt;
    this.rng = createRng(seed);
    this.state = createTournament({ id: `sample-${seed}`, name, seed, settings });
    const teams = Array.from({ length: teamCount }, (_, index) => ({
      id: `T${index + 1}`,
      name: names[index % names.length],
      players: [`T${index + 1}a`, `T${index + 1}b`],
      rating: 1500 - index * 20,
      seed: index + 1,
    }));
    this.state = run(this.state, finaliseTeams(this.state, { teams }, system(this.now)));
    this.state = run(this.state, freezeLayout(this.state, system(this.now)));
    this.advance();
  }

  advance(): void {
    this.state = run(this.state, advance(this.state, system(this.now)));
  }

  /** The better seed wins two games out of three; capture the flag to ten. */
  private playGame(encounter: EncounterState, gameNumber: number, winner?: 'A' | 'B'): void {
    const seedOf = (id: string): number => this.state.teams.find((team) => team.id === id)!.seed;
    const favourite = seedOf(encounter.teamA) < seedOf(encounter.teamB!) ? 'A' : 'B';
    const underdog = favourite === 'A' ? 'B' : 'A';
    const won = winner ?? (this.rng() < 0.68 ? favourite : underdog);
    const loserScore = Math.floor(this.rng() * 10);
    const score = won === 'A' ? { a: 10, b: loserScore } : { a: loserScore, b: 10 };
    this.now += 2 * MINUTE;
    this.state = run(
      this.state,
      reportGame(this.state, { encounterId: encounter.id, gameNumber, winner: won, score }, system(this.now)),
    );
  }

  /** Plays an encounter to its end. `winners` fixes who wins game by game. */
  finish(encounterId: string, winners: Array<'A' | 'B'> = []): void {
    for (let game = 0; game < 9; game++) {
      const encounter = this.state.encounters[encounterId];
      if (encounterOutcome(encounter).decided) return;
      this.playGame(encounter, encounter.games.filter((entry) => entry.result).length + 1, winners[game]);
    }
  }

  /** Plays exactly these games of an encounter and leaves it at that. */
  play(encounterId: string, winners: Array<'A' | 'B'>): void {
    for (const winner of winners) {
      const encounter = this.state.encounters[encounterId];
      this.playGame(encounter, encounter.games.filter((entry) => entry.result).length + 1, winner);
    }
  }

  open(): EncounterState[] {
    return openEncounters(this.state);
  }

  /** Plays everything that is open, then pairs what comes next. */
  finishRound(): void {
    for (const encounter of this.open()) this.finish(encounter.id);
    this.now += 3 * MINUTE;
    this.advance();
  }

  /** The break is over: the open encounters of the new round are due. */
  skipBreak(): void {
    this.now += 6 * MINUTE;
  }

  start(encounterId: string): void {
    this.state = run(this.state, startGame(this.state, { encounterId }, system(this.now)));
  }

  /** What the service layer would pass: all times come from the core's schedule. */
  times(): TimeLabels {
    const schedule = getSchedule(this.state, this.now);
    return buildTimeLabels({
      timeZone: TIME_ZONE,
      now: this.now,
      startAt: this.startAt,
      ...(schedule ? timesFromSchedule(schedule) : {}),
    });
  }
}

function knockoutTree(): TreeModel {
  const side = (teamId: string, name: string, total: string, maps: string[], won: boolean): SideModel => ({
    teamId,
    name,
    total,
    maps,
    mapWon: maps.map(() => won),
    winner: won,
    forfeits: false,
  });
  const done = (id: string, a: SideModel, b: SideModel): EncounterModel => ({
    id,
    final: false,
    round: null,
    status: 'done',
    bestOf: 1,
    a,
    b,
    hasTotals: true,
  });
  return {
    stages: [
      {
        id: 'knockout',
        title: 'KNOCKOUT STAGE',
        kind: 'main',
        rounds: [
          {
            id: 'semi',
            title: 'Semi-finals',
            status: { text: 'DONE', tone: 'muted' },
            nodes: [
              {
                id: 'sf1',
                encounter: done(
                  'sf1',
                  side('a', 'Grenade Grannies', '1', ['10'], true),
                  side('d', 'Flag Runners', '0', ['6'], false),
                ),
              },
              {
                id: 'sf2',
                encounter: done(
                  'sf2',
                  side('b', 'Hammer Time', '0', ['8'], false),
                  side('c', 'Laser Sharks', '1', ['10'], true),
                ),
              },
            ],
          },
          {
            id: 'third',
            title: 'Final',
            status: { text: 'UP NEXT', tone: 'normal' },
            nodes: [
              {
                id: 'f',
                encounter: {
                  id: 'f',
                  final: true,
                  round: null,
                  status: 'open',
                  bestOf: 3,
                  a: side('a', 'Grenade Grannies', '', [], false),
                  b: side('c', 'Laser Sharks', '', [], false),
                  hasTotals: false,
                },
              },
            ],
          },
        ],
      },
    ],
    edges: [
      { from: { node: 'sf1' }, to: { node: 'f', slot: 0 }, resolved: true },
      { from: { node: 'sf2' }, to: { node: 'f', slot: 1 }, resolved: true },
    ],
  };
}

export interface PreviewSample {
  file: string;
  /** The only source of clock times in the picture. */
  times: TimeLabels | null;
  /** The layout without a canvas, for the tests. */
  layout: (measure: MeasureText) => ImageLayout[];
  render: () => Promise<Buffer[] | Buffer | null>;
}

export function previewSamples(): PreviewSample[] {
  const outputs: PreviewSample[] = [];
  const add = (file: string, sample: Sample, extra: Partial<RenderOptions> = {}): void => {
    const times = sample.times();
    const options: RenderOptions = { now: sample.now, labels: times.labels, ...extra };
    const { state } = sample;
    outputs.push({
      file,
      times,
      layout: (measure) => buildTournamentLayout(state, { ...options, measure }),
      render: () => renderTournamentImage(state, options),
    });
  };
  const levels = { tournament: {} };
  const layoutPreview = (teamCount: number): string =>
    formatLayoutPreview(planLayout(teamCount, levels), teamCount).replace('->', '·');
  const addRegistration = (
    file: string,
    time: TimeLabelInput,
    data: Omit<RegistrationImageData, 'startText' | 'footer'>,
  ): void => {
    const times = buildTimeLabels(time);
    const all: RegistrationImageData = { ...data, ...times.registration };
    outputs.push({
      file,
      times,
      layout: (measure) => [buildRegistrationLayout(all, { measure })],
      render: () => renderRegistrationImage(all),
    });
  };

  // Registration, full: at most 8 teams of 2, so 16 players are in and the rest wait
  addRegistration(
    '01-registration',
    {
      timeZone: TIME_ZONE,
      now: FRIDAY - 48 * MINUTE,
      startAt: FRIDAY,
      checkinOpensAt: FRIDAY - 15 * MINUTE,
      footerNote: 'teams of 2 are drafted at the start',
    },
    {
      title: 'Friday Night gCTF Cup',
      layoutPreview: layoutPreview(8),
      enrolledTitle: 'ENROLLED PLAYERS',
      enrolled: PLAYER_NAMES.slice(0, 16),
      waitlist: PLAYER_NAMES.slice(16, 20),
      hint: 'All 8 teams are full, new sign-ups wait',
    },
  );

  // The planned bracket during the registration: 8 teams would play Swiss
  {
    const plan = planLayout(8, levels).chosen!;
    const times = buildTimeLabels({
      timeZone: TIME_ZONE,
      now: FRIDAY - 48 * MINUTE,
      startAt: FRIDAY,
      roundStarts: { 1: FRIDAY },
      expectedEnd: FRIDAY + plan.estimatedMinutes * MINUTE,
      footerNote: 'the bracket follows the number of teams that are signed up',
    });
    const data: TournamentPlanData = planDataFrom(plan, {
      title: 'Friday Night gCTF Cup',
      status: 'REGISTRATION OPEN',
      labels: times.labels,
    });
    outputs.push({
      file: '02-tree-planned-swiss-8',
      times,
      layout: (measure) => buildPlanLayout(data, { measure }),
      render: () => renderPlanImage(data),
    });
  }

  // 8 teams Swiss, rounds 1 and 2 done, round 3 live
  {
    const sample = new Sample('Friday Night gCTF Cup', FRIDAY, 8, 5);
    sample.finishRound();
    sample.finishRound();
    sample.skipBreak();
    const [first, second, third] = sample.open();
    sample.finish(first.id);
    sample.start(second.id);
    sample.start(third.id);
    add('03-tree-swiss-8-round-3-live', sample);
  }

  // 8 teams Swiss, the final is being played
  {
    const sample = new Sample('Friday Night gCTF Cup', FRIDAY, 8, 5);
    while (getPhase(sample.state) === 'rounds') sample.finishRound();
    sample.skipBreak();
    sample.play(sample.state.final!.encounterId, ['A']);
    sample.start(sample.state.final!.encounterId);
    add('04-tree-swiss-8-final-live', sample);
  }

  // 8 teams Swiss, completed, the final ends 2:1
  {
    const sample = new Sample('Friday Night gCTF Cup', FRIDAY, 8, 5);
    while (getPhase(sample.state) === 'rounds') sample.finishRound();
    sample.skipBreak();
    sample.finish(sample.state.final!.encounterId, ['A', 'B', 'B']);
    add('05-tree-swiss-8-completed', sample);
  }

  // 4 teams, round robin, in the middle of round 2, in summer (CEST)
  {
    const sample = new Sample('Summer Cup 2027', SUMMER, 4, 11);
    sample.finishRound();
    sample.skipBreak();
    const [first, second] = sample.open();
    sample.finish(first.id);
    sample.start(second.id);
    add('06-tree-round-robin-4-mid', sample);
  }

  // 5 teams, round robin: all rounds are known from the start, with a bye in each
  {
    const sample = new Sample('Sunday Round Robin', SUNDAY, 5, 31);
    sample.finishRound();
    sample.skipBreak();
    const [first, second] = sample.open();
    sample.finish(first.id);
    sample.start(second.id);
    add('07-tree-round-robin-5', sample);
  }

  // 6 teams, round robin: the tree (the default) and the cross table
  {
    const sample = new Sample('Sunday Round Robin', SUNDAY, 6, 23);
    sample.finishRound();
    sample.finishRound();
    sample.finishRound();
    sample.skipBreak();
    const [first, second] = sample.open();
    sample.finish(first.id);
    sample.start(second.id);
    add('08-tree-round-robin-6', sample);
    add('09-cross-table-round-robin-6', sample, { view: 'crossTable' });
  }

  // 16 teams Swiss in the middle
  {
    const sample = new Sample('Winter Open 2027', SATURDAY, 16, 42);
    sample.finishRound();
    sample.finishRound();
    sample.skipBreak();
    const open = sample.open();
    open.slice(0, 3).forEach((encounter) => sample.finish(encounter.id));
    open.slice(3).forEach((encounter) => sample.start(encounter.id));
    add('10-tree-swiss-16-mid', sample);
  }

  // 16 teams Swiss, completed
  {
    const sample = new Sample('Winter Open 2027', SATURDAY, 16, 42);
    while (getPhase(sample.state) === 'rounds') sample.finishRound();
    sample.skipBreak();
    sample.finish(sample.state.final!.encounterId, ['B', 'B']);
    add('11-tree-swiss-16-completed', sample);
  }

  // 7 teams: a bye every round, a forfeit, a team that leaves
  {
    const sample = new Sample('Friday Night gCTF Cup', FRIDAY, 7, 77);
    const [first] = sample.open();
    sample.state = run(
      sample.state,
      forfeitEncounter(sample.state, { encounterId: first.id, by: 'B', reason: 'no show' }, council(sample.now)),
    );
    sample.finishRound();
    sample.finishRound();
    sample.state = run(
      sample.state,
      withdrawTeam(sample.state, { teamId: 'T6', reason: 'had to leave' }, council(sample.now)),
    );
    sample.advance();
    sample.skipBreak();
    const open = sample.open();
    if (open[0]) sample.finish(open[0].id);
    if (open[1]) sample.start(open[1].id);
    add('12-tree-swiss-7-bye-forfeit-withdrawn', sample);
  }

  // No public API builds this yet: a knockout stage, to show that the tree is not tied to "rounds + final"
  {
    const header: HeaderModel = {
      title: 'Knockout (synthetic)',
      summary: 'Single elimination · 4 teams',
      status: { text: 'FINAL · UP NEXT', tone: 'gold' },
    };
    outputs.push({
      file: '13-tree-synthetic-knockout',
      times: null,
      layout: (measure) => buildTreeLayout(knockoutTree(), header, { measure }),
      render: () => renderTreeImage(knockoutTree(), header),
    });
  }

  // Names nobody asked for
  {
    const hostile = [
      'The Extraordinarily Long-Winded Gentlemen of the Flag Capturing Society',
      '🔥🔥 Fire Squad 🔥🔥',
      'WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWW',
      'ウィークリー杯チーム',
      '`code` @everyone',
      'Z̸̢̛͓a̷̛͔l̶͉̈́g̵̱̈o̴̧͝',
      'i',
      'مرحبا بالعالم',
    ];
    const sample = new Sample(
      'A Tournament With A Name That Is Much Longer Than Any Sensible Person Would Pick',
      SATURDAY,
      8,
      9,
      {},
      hostile,
    );
    sample.finishRound();
    sample.finishRound();
    add('14-hostile-names', sample);
  }

  // Registration without a cap, in summer, days ahead: 17 players are 8 teams of 2 and one who waits for a partner
  addRegistration(
    '15-registration-one-waiting',
    {
      timeZone: TIME_ZONE,
      now: SUMMER - 3 * 24 * 60 * MINUTE,
      startAt: SUMMER,
      checkinOpensAt: SUMMER - 30 * MINUTE,
    },
    {
      title: 'Summer Cup 2027',
      layoutPreview: layoutPreview(8),
      enrolledTitle: 'ENROLLED PLAYERS',
      enrolled: PLAYER_NAMES.slice(0, 16),
      waitlist: PLAYER_NAMES.slice(16, 17),
      hint: '1 more player unlocks another team',
    },
  );
  // Check-in is open: who has confirmed is marked
  addRegistration(
    '16-registration-check-in',
    {
      timeZone: TIME_ZONE,
      now: FRIDAY - 12 * MINUTE,
      startAt: FRIDAY,
      footerNote: 'who has not checked in at the start is out',
    },
    {
      title: 'Friday Night gCTF Cup',
      status: 'CHECK-IN OPEN',
      layoutPreview: layoutPreview(5),
      enrolledTitle: 'ENROLLED PLAYERS',
      enrolled: PLAYER_NAMES.slice(0, 10).map((name, index) => ({
        name,
        checkedIn: index % 3 !== 2,
        detail: index % 3 !== 2 ? 'checked in' : 'not checked in yet',
      })),
      waitlist: PLAYER_NAMES.slice(10, 11).map((name) => ({ name, checkedIn: true, detail: 'checked in' })),
      hint: '8 of 11 checked in · 1 more player unlocks another team',
    },
  );

  return outputs;
}

async function main(): Promise<void> {
  const directory = process.argv[2];
  if (!directory) {
    console.error('usage: ts-node scripts/render_tournament_preview.ts <output directory>');
    process.exit(1);
  }
  fs.mkdirSync(directory, { recursive: true });
  const fonts = tournamentImageFonts();
  if (!fonts) {
    console.error('The canvas module could not be loaded: no images.');
    process.exit(1);
  }
  console.log(`Fonts installed: ${fonts.available.join(', ') || '(none of the candidates)'}`);
  console.log(`Font stack: ${fonts.stack}`);

  for (const output of previewSamples()) {
    await output.render(); // warm-up: fills the cache of text widths, as a second update of the same message would
    const started = process.hrtime.bigint();
    const cpuBefore = process.cpuUsage();
    const runs = 5;
    let result: Buffer[] | Buffer | null = null;
    for (let i = 0; i < runs; i++) result = await output.render();
    const milliseconds = Number(process.hrtime.bigint() - started) / 1e6 / runs;
    const cpu = process.cpuUsage(cpuBefore);
    const cpuMilliseconds = (cpu.user + cpu.system) / 1000 / runs;
    const buffers = result === null ? [] : Array.isArray(result) ? result : [result];
    buffers.forEach((buffer, index) => {
      const name = buffers.length > 1 ? `${output.file}-${index + 1}.png` : `${output.file}.png`;
      const target = path.join(directory, name);
      fs.writeFileSync(target, buffer);
      const size = `${buffer.readUInt32BE(16)}x${buffer.readUInt32BE(20)}`;
      console.log(
        `${target}  ${size}  ${(buffer.length / 1024).toFixed(0)} kB  ${milliseconds.toFixed(0)} ms (cpu ${cpuMilliseconds.toFixed(0)} ms)`,
      );
    });
  }
}

// The tests import the samples; only running the file renders them.
if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
