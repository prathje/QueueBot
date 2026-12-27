import {
  buildTournamentLayout,
  renderPlanImage,
  renderRegistrationImage,
  renderTournamentImage,
  renderTreeImage,
  tournamentImageFonts,
  tournamentImagesAvailable,
} from '../../src/tournament/image';
import { loadCanvasModule } from '../../src/tournament/image/canvas_loader';
import { getTools, paintLayout } from '../../src/tournament/image/painter';
import { begun, checkLayout, MINUTE, playRound, T0 } from './image_helpers';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const sizeOf = (png: Buffer): { width: number; height: number } => ({
  width: png.readUInt32BE(16),
  height: png.readUInt32BE(20),
});

// Where the native canvas module cannot be loaded (no cairo) there is nothing to smoke-test.
const withCanvas = tournamentImagesAvailable() ? describe : describe.skip;

withCanvas('tournament image rendering (needs the native canvas module)', () => {
  const state = playRound(begun(8), T0 + MINUTE);
  const options = { now: T0 + 2 * MINUTE, labels: { expectedEnd: 'about 21:45 CET' } };

  it('renders a PNG with the dimensions of the layout', async () => {
    const images = await renderTournamentImage(state, options);
    expect(images).not.toBeNull();
    expect(images).toHaveLength(1);
    const [png] = images!;
    expect(png.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    const { measure } = getTools(loadCanvasModule()!);
    const [layout] = buildTournamentLayout(state, { ...options, measure });
    expect(sizeOf(png)).toEqual({ width: 1200, height: layout.height });
    // The layout holds with the real fonts as well as with the fake measurer of the unit tests.
    expect(() => checkLayout(layout)).not.toThrow();
  });

  it('scales to the requested width', async () => {
    const [small] = (await renderTournamentImage(state, { ...options, width: 600 }))!;
    const [normal] = (await renderTournamentImage(state, options))!;
    expect(sizeOf(small).width).toBe(600);
    expect(sizeOf(small).height).toBe(Math.round(sizeOf(normal).height / 2));
  });

  it('refuses an image that is over the limits even when scaled down, before allocating it', async () => {
    const createCanvas = jest.fn();
    const layout = { width: 1200, scale: 1, theme: 'light', background: '#fff', nodes: [] };
    const module = loadCanvasModule()!;
    const guarded = { ...module, createCanvas: createCanvas.mockImplementation(module.createCanvas) };
    getTools(guarded);
    createCanvas.mockClear();
    try {
      expect(() => paintLayout(guarded, { ...layout, height: 10_001 })).toThrow('does not fit into one image');
      expect(() => paintLayout(guarded, { ...layout, height: 100_000, scale: 0.1 })).toThrow('does not fit');
      expect(createCanvas).not.toHaveBeenCalled();
    } finally {
      getTools(module);
    }
    // A bracket nobody could read: no image instead of gigabytes, and no exception.
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const nodes = Array.from({ length: 3000 }, (_, index) => ({ id: `n${index}` }));
    await expect(
      renderTreeImage(
        { stages: [{ id: 's', title: 'S', kind: 'main', rounds: [{ id: 'r', title: 'R', nodes }] }], edges: [] },
        { title: 'Tree', summary: '', status: { text: 'X', tone: 'neutral' } },
        { width: 4000 },
      ),
    ).resolves.toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('is deterministic and safe to call repeatedly', async () => {
    const first = (await renderTournamentImage(state, options))!;
    for (let i = 0; i < 10; i++) {
      const again = (await renderTournamentImage(state, options))!;
      expect(again[0].equals(first[0])).toBe(true);
    }
  });

  it('renders the registration, the plan and a bare tree', async () => {
    const registration = await renderRegistrationImage({ title: 'Cup', enrolled: ['a', 'b', 'c'], waitlist: ['d'] });
    expect(registration?.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    const plan = await renderPlanImage({ title: 'Cup', format: 'swiss', rounds: 4, teamCount: 8 });
    expect(plan?.[0].subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    const tree = await renderTreeImage(
      {
        stages: [
          { id: 's', title: 'STAGE', kind: 'main', rounds: [{ id: 'r', title: 'Round', nodes: [{ id: 'n' }] }] },
        ],
        edges: [],
      },
      { title: 'Tree', summary: '', status: { text: 'X', tone: 'neutral' } },
    );
    expect(tree?.[0].subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
  });

  it('draws with installed fonts only', () => {
    const fonts = tournamentImageFonts()!;
    expect(fonts.stack.endsWith('sans-serif')).toBe(true);
    expect(fonts.monoStack.endsWith('monospace')).toBe(true);
  });

  it('renders 16 teams well under a second', async () => {
    let big = begun(16);
    for (let round = 1; round <= 3; round++) big = playRound(big, T0 + round * MINUTE);
    await renderTournamentImage(big, options);
    const before = process.cpuUsage();
    await renderTournamentImage(big, options);
    const used = process.cpuUsage(before);
    // CPU time, so a busy machine does not fail the test: about 0.1 s here.
    expect((used.user + used.system) / 1000).toBeLessThan(1000);
  });
});
