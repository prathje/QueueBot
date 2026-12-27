/**
 * Random decisions of the council about players, undone in any order: who was removed (and nobody took that back, or
 * brought them in again) is not in the tournament, whatever else is undone. BANS_SEEDS=n for more of them.
 */
import {
  admitToStandby,
  advance,
  revertEvent,
  substitutePlayer,
  withdrawPlayer,
  withdrawTeam,
} from '../../src/tournament/commands';
import { createTournament, finaliseTeams, freezeLayout, getPhase, replay, TournamentState } from '../../src/tournament';
import { isRevertible } from '../../src/tournament/reducer';
import { createRng } from '../../src/tournament/rng';
import { bundle, EventBatch } from '../../src/tournament/service/core_log';
import { participantsOf } from '../../src/tournament/service/running';
import type { EventType } from '../../src/tournament/types';
import { council, makeConfig, makeTeams, run, system, T0 } from './helpers';

interface Decided {
  id: string;
  kind: 'remove' | 'admit' | 'undo';
  player: string;
  ids: string[];
  target?: Decided;
}

/** Without which revert a forfeit goes back to: the last one that led to it. */
const comparable = ({ events: _e, reverted: _r, skipped: _s, ...rest }: TournamentState): unknown =>
  JSON.parse(JSON.stringify(rest, (key, value) => (key === 'forfeit' && value ? { by: value.by } : value)));

const SEEDS = Number(process.env.BANS_SEEDS ?? 300);
it.each(Array.from({ length: SEEDS }, (_, i) => i + 1))('seed %i', (seed) => {
  const rng = createRng(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rng() * list.length)];
  let state = createTournament(makeConfig());
  state = run(state, finaliseTeams(state, { teams: makeTeams(4), standby: ['s1', 's2'] }, system()));
  state = run(state, freezeLayout(state, system()));
  state = run(state, advance(state, system()));
  const decisions: Decided[] = [];
  const story: string[] = [];
  const problem = (what: string): Error => new Error(`${what}\n${story.join('\n')}`);

  const commit = (batch: EventBatch, kind: Decided['kind'], player: string, lead: EventType[]): void => {
    if (batch.refused.length > 0) return;
    const id = bundle(batch.events, lead);
    state = batch.state;
    if (!id) return;
    decisions.push({ id, kind, player, ids: batch.events.filter(isRevertible).map((event) => event.id) });
    story.push(`${id} ${kind} ${player}`);
  };
  /** Undone by an undo that is not undone itself. */
  const isUndone = (decision: Decided): boolean =>
    decisions.some((other) => other.target === decision && !isUndone(other));
  const undo = (decision: Decided, at: number): void => {
    const batch = new EventBatch(state);
    for (const id of [...decision.ids].reverse()) {
      if (!batch.state.reverted.includes(id)) batch.run((s) => revertEvent(s, { eventId: id }, council(at)));
    }
    if (batch.refused.length > 0) return;
    state = batch.state;
    const ids = batch.events.map((event) => event.id);
    decisions.push({ id: ids[0], kind: 'undo', player: decision.player, ids, target: decision });
    story.push(`${ids[0]} undo ${decision.id}`);
  };

  for (let step = 0; step < 9; step++) {
    const batch = new EventBatch(state);
    const as = council(T0 + step);
    const what = rng();
    if (what < 0.4) {
      const player = pick(participantsOf(state));
      const team = state.teams.find((candidate) => candidate.players.includes(player));
      const substitute = state.standby[0];
      if (team && substitute) {
        batch.run((s) => substitutePlayer(s, { teamId: team.id, out: player, in: substitute }, as));
      } else {
        batch.run((s) => withdrawPlayer(s, { playerId: player }, as));
        const now = batch.state.teams.find((candidate) => candidate.id === team?.id);
        if (now && !now.withdrawn) batch.run((s) => withdrawTeam(s, { teamId: now.id, shortOf: player }, as));
      }
      commit(batch, 'remove', player, ['playerSubstituted', 'playerWithdrawn']);
    } else if (what < 0.6) {
      const player = pick(['x1', 'x2', 'T1a']);
      batch.run((s) => admitToStandby(s, { playerId: player }, as));
      commit(batch, 'admit', player, ['standbyAdded']);
    } else {
      const decision = pick(decisions.filter((candidate) => !isUndone(candidate)));
      if (!decision) continue;
      const before = comparable(state);
      undo(decision, T0 + step);
      if (rng() < 0.4 && isUndone(decision)) {
        undo(decisions[decisions.length - 1], T0 + step);
        if (JSON.stringify(comparable(state)) !== JSON.stringify(before)) {
          throw problem(`the undo of the undo of ${decision.id} left something behind`);
        }
      }
    }
    const inIt = participantsOf(state);
    if (new Set(inIt).size !== inIt.length) throw problem('somebody is in it twice');
    // With nothing left to play a place stays empty.
    for (const team of getPhase(state) === 'completed' ? [] : state.teams) {
      if (!team.withdrawn && team.players.length !== 2) throw problem(`${team.id} is short of a player`);
    }
    for (const player of new Set(decisions.map((decision) => decision.player))) {
      const last = decisions.filter((d) => d.player === player && d.kind !== 'undo' && !isUndone(d)).pop();
      if (last?.kind === 'remove' && inIt.includes(player)) throw problem(`${player} is back`);
    }
    expect(comparable(replay(state.config, state.events))).toEqual(comparable(state));
  }
});
