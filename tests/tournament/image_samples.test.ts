import { previewSamples } from '../../scripts/render_tournament_preview';
import type { TimeLabels } from '../../src/tournament/image';
import { checkLayout, checkTimes, fakeMeasure } from './image_helpers';

const textsIn = ({ labels, registration }: TimeLabels): string[] =>
  [
    labels.start,
    labels.expectedEnd,
    labels.final,
    labels.footer,
    ...Object.values(labels.rounds ?? {}),
    registration.startText,
    registration.footer,
  ].filter((text): text is string => text !== undefined);

describe('sample images of scripts/render_tournament_preview.ts', () => {
  it.each(previewSamples().map((sample) => [sample.file, sample] as const))(
    '%s: a sound layout, and every clock time in it has its zone',
    (_, sample) => {
      const allowed = new Set(sample.times ? textsIn(sample.times) : []);
      const times = sample.layout(fakeMeasure).flatMap((layout) => {
        expect(() => checkLayout(layout)).not.toThrow();
        return checkTimes(layout);
      });
      // The builder is the only source: what is drawn as a time is one of its texts, uncut.
      for (const text of times) expect(allowed).toContain(text);
      expect(times.length).toBeGreaterThanOrEqual(sample.times ? 2 : 0);
    },
  );
});
