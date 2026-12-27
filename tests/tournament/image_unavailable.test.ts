import { begun, T0 } from './image_helpers';

jest.mock('../../src/tournament/image/canvas_loader', () => ({
  loadCanvasModule: jest.fn(() => null),
}));

import {
  renderPlanImage,
  renderRegistrationImage,
  renderTournamentImage,
  renderTreeImage,
  tournamentImageFonts,
  tournamentImagesAvailable,
} from '../../src/tournament/image';
import { loadCanvasModule } from '../../src/tournament/image/canvas_loader';

describe('tournament images without the canvas module', () => {
  it('returns null instead of throwing, so the caller can fall back to text', async () => {
    expect(tournamentImagesAvailable()).toBe(false);
    expect(tournamentImageFonts()).toBeNull();
    await expect(renderTournamentImage(begun(8), { now: T0 })).resolves.toBeNull();
    await expect(renderRegistrationImage({ title: 'Cup', enrolled: ['a'] })).resolves.toBeNull();
    await expect(renderPlanImage({ title: 'Cup', format: 'swiss', rounds: 3, teamCount: 8 })).resolves.toBeNull();
    await expect(
      renderTreeImage({ stages: [], edges: [] }, { title: 'x', summary: '', status: { text: 'x', tone: 'neutral' } }),
    ).resolves.toBeNull();
    expect(loadCanvasModule).toHaveBeenCalled();
  });

  it('returns null when drawing fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    (loadCanvasModule as jest.Mock).mockReturnValue({
      createCanvas: () => {
        throw new Error('out of memory');
      },
    });
    try {
      await expect(renderTournamentImage(begun(8), { now: T0 })).resolves.toBeNull();
      await expect(renderRegistrationImage({ title: 'Cup', enrolled: ['a'] })).resolves.toBeNull();
      expect(tournamentImageFonts()).toBeNull();
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      (loadCanvasModule as jest.Mock).mockReturnValue(null);
    }
  });
});
