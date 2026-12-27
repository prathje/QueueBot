/** A TournamentImageRenderer for the tests: records its inputs and returns a few bytes instead of a picture. */
import type { RegistrationImageData, RenderOptions, TournamentPlanData } from '../../src/tournament/image';
import type { TournamentImageRenderer } from '../../src/tournament/service/images';
import type { TournamentState } from '../../src/tournament/types';

export class RecordingImages implements TournamentImageRenderer {
  /** False: like a machine without node-canvas. */
  enabled = true;
  /** What drawing does: 'null' and 'throw' are the two ways the real thing fails, 'hang' never answers. */
  mode: 'ok' | 'null' | 'throw' | 'hang' = 'ok';
  readonly registrations: RegistrationImageData[] = [];
  readonly plans: TournamentPlanData[] = [];
  readonly overviews: Array<{ state: TournamentState; options: RenderOptions }> = [];

  available(): boolean {
    return this.enabled;
  }

  async registration(data: RegistrationImageData): Promise<Buffer | null> {
    this.registrations.push(structuredClone(data));
    return this.draw(`registration ${this.registrations.length}`);
  }

  async plan(data: TournamentPlanData): Promise<Buffer[] | null> {
    this.plans.push(structuredClone(data));
    const page = await this.draw(`plan ${this.plans.length}`);
    return page && [page];
  }

  async tournament(state: TournamentState, options: RenderOptions): Promise<Buffer[] | null> {
    this.overviews.push(structuredClone({ state, options }));
    const page = await this.draw(`overview ${this.overviews.length}`);
    return page && [page];
  }

  private async draw(what: string): Promise<Buffer | null> {
    if (this.mode === 'null') return null;
    if (this.mode === 'throw') throw new Error('the fake canvas is broken');
    if (this.mode === 'hang') return new Promise(() => undefined);
    return Buffer.from(what);
  }
}
