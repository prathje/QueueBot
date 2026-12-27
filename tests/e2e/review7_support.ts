/** For the tests of review 7: slow storage, a slow Discord, many clicks in the same instant. */
import type { InteractionResult, ScriptedPlayer, World } from '../emulator';

/** What a test saw, for whoever is looking into a failure: only printed with REVIEW7_VERBOSE set. */
export const say = (what: string, value: unknown): void => {
  if (!process.env.REVIEW7_VERBOSE) return;
  process.stdout.write(`\n[${what}] ${typeof value === 'string' ? value : JSON.stringify(value)}\n`);
};

/** Every matching call of the bot to Discord takes `ms` of fake time. */
export function slowDiscord(world: World, ms: number, only: RegExp): () => void {
  const target = world.discord as any;
  const run = target.rest;
  target.rest = async (call: string, about: unknown) => {
    if (only.test(call)) await new Promise((resolve) => setTimeout(resolve, ms));
    return run.call(target, call, about);
  };
  return () => delete target.rest;
}

/** Every call `call` about something that matches waits until the returned function is called. */
export function hang(world: World, call: string, where: (about: any) => boolean): () => void {
  const target = world.discord as any;
  const run = target.rest;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  target.rest = async (name: string, about: unknown) => {
    if (name === call && where(about)) await released;
    return run.call(target, name, about);
  };
  return release;
}

/** Every database and store operation that matches takes `ms` of fake time. */
export function slow(world: World, ms: number, only: RegExp = /./): () => void {
  const undo: Array<() => void> = [];
  for (const target of [world.db as any, world.tournamentStore as any]) {
    if (!target) continue;
    const own = Object.prototype.hasOwnProperty.call(target, 'run');
    const run = target.run;
    target.run = async (op: string, access: () => unknown) => {
      if (only.test(op)) await new Promise((resolve) => setTimeout(resolve, ms));
      return run.call(target, op, access);
    };
    undo.push(() => (own ? (target.run = run) : delete target.run));
  }
  return () => undo.forEach((call) => call());
}

/** Starts all of them in the same instant and lets the clock run until every one is answered. */
export async function together(
  world: World,
  acts: Array<() => Promise<InteractionResult>>,
  limitMs = 120_000,
): Promise<{ results: InteractionResult[]; tookMs: number }> {
  const from = Date.now();
  const results = await world.drive(Promise.all(acts.map((act) => act())), limitMs);
  return { results, tookMs: Date.now() - from };
}

export const bad = (results: InteractionResult[]): string[] =>
  results
    .filter((r) => !r.acknowledged || r.thinking || r.errors.length > 0 || /error occurred|went wrong/i.test(r.text))
    .map(
      (r) =>
        `${r.interaction.user.username}: ack=${r.acknowledged} thinking=${r.thinking} errors=${r.errors.length} "${r.text}"`,
    );

export const crowd = (world: World, count: number, prefix = 'p'): ScriptedPlayer[] =>
  world.players(...Array.from({ length: count }, (_, i) => `${prefix}${i + 1}`));
