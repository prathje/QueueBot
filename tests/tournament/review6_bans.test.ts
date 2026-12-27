/** Review 6: random decisions with the manual substitutions, reinstatements, fills, withdrawals; undone in any order. */
import {
  admitToStandby,
  advance,
  fillPlace,
  reinstatePlayer,
  revertEvent,
  substitutePlayer,
  withdrawPlayer,
  reportGame,
  withdrawTeam,
  reinstateTeam,
} from '../../src/tournament/commands';
import {
  activeEncounters,
  createTournament,
  finaliseTeams,
  freezeLayout,
  replay,
  TournamentState,
} from '../../src/tournament';
import { isRevertible } from '../../src/tournament/reducer';
import { createRng } from '../../src/tournament/rng';
import { bundle, EventBatch } from '../../src/tournament/service/core_log';
import { participantsOf } from '../../src/tournament/service/running';
import type { EventType } from '../../src/tournament/types';
import { council, makeConfig, makeTeams, run, system, T0 } from './helpers';

interface D {
  id: string;
  ids: string[];
  outs: string[];
  ins: string[];
  target?: D;
  text: string;
}
const strip = (s: TournamentState) => JSON.parse(JSON.stringify({ ...s, events: 0 }));
const comparable = ({ events: _e, reverted: _r, skipped: _s, ...rest }: TournamentState): string =>
  JSON.stringify(rest, (key, value) =>
    key === 'forfeit' && value ? { by: value.by } : key === 'shortSince' ? true : value,
  );
const FROM = Number(process.env.R6_FROM ?? 1),
  N = Number(process.env.R6_SEEDS ?? 300),
  STEPS = Number(process.env.R6_STEPS ?? 12);

it('who is out by the newest decision that stands is out; replay equals the incremental state; undo of undo is exact', () => {
  const problems: Record<string, string[]> = {};
  const count: Record<string, number> = {};
  for (let seed = FROM; seed < FROM + N; seed++) {
    const rng = createRng(seed);
    const pick = <T>(l: readonly T[]): T => l[Math.floor(rng() * l.length)];
    let state = createTournament(makeConfig());
    state = run(state, finaliseTeams(state, { teams: makeTeams(4), standby: ['s1', 's2'] }, system()));
    state = run(state, freezeLayout(state, system()));
    state = run(state, advance(state, system()));
    const ds: D[] = [];
    const story: string[] = [];
    let bad = false;
    const problem = (what: string) => {
      bad = true;
      const k = what.split(':')[0];
      count[k] = (count[k] ?? 0) + 1;
      if ((problems[k] ??= []).length < 2) problems[k].push(`seed ${seed} ${what}\n${story.join('\n')}`);
    };
    const undone = (d: D): boolean => ds.some((o) => o.target === d && !undone(o));
    const commit = (b: EventBatch, lead: EventType[], outs: string[], ins: string[], text: string) => {
      if (b.refused.length > 0) return;
      const id = bundle(b.events, lead);
      state = b.state;
      if (!id) return;
      ds.push({ id, ids: b.events.filter(isRevertible).map((e) => e.id), outs, ins, text });
      story.push(`${id} ${text}`);
    };
    const undo = (d: D, at: number): boolean => {
      const b = new EventBatch(state);
      for (const id of [...d.ids].reverse())
        if (!b.state.reverted.includes(id)) b.run((s) => revertEvent(s, { eventId: id }, council(at)));
      if (b.refused.length > 0) return false;
      state = b.state;
      const ids = b.events.map((e) => e.id);
      ds.push({ id: ids[0], ids, outs: [], ins: [], target: d, text: 'undo' });
      story.push(`${ids[0]} undo ${d.id}`);
      return true;
    };
    for (let step = 0; step < STEPS && !bad; step++) {
      const b = new EventBatch(state);
      const as = council(T0 + step);
      const w = rng();
      const inTeams = state.teams.filter((t) => !t.withdrawn && t.players.length);
      if (w < 0.17) {
        const p = pick(participantsOf(state));
        if (!p) continue;
        b.run((s) => withdrawPlayer(s, { playerId: p }, as));
        commit(b, ['playerWithdrawn'], [p], [], `withdraw ${p}`);
      } else if (w < 0.34 && inTeams.length && state.standby.length) {
        const t = pick(inTeams);
        const out = pick(t.players);
        const inn = pick(state.standby);
        b.run((s) => substitutePlayer(s, { teamId: t.id, out, in: inn }, as));
        commit(b, ['playerSubstituted'], [out], [inn], `sub ${t.id} ${out} -> ${inn}`);
      } else if (w < 0.42) {
        const ts = state.teams.filter((t) => !t.withdrawn && t.players.length < 2);
        if (!ts.length || !state.standby.length) continue;
        const t = pick(ts);
        const p = pick(state.standby);
        b.run((s) => fillPlace(s, { teamId: t.id, playerId: p }, as));
        commit(b, ['placeFilled'], [], [p], `fill ${t.id} ${p}`);
      } else if (w < 0.5) {
        const p = pick(['x1', 'x2', 'T1a', 'T2a', 's1']);
        b.run((s) => admitToStandby(s, { playerId: p }, as));
        commit(b, ['standbyAdded'], [], [p], `admit ${p}`);
      } else if (w < 0.58) {
        const ts = state.teams.filter((t) => t.formerPlayers.length && !t.withdrawn);
        if (!ts.length) continue;
        const t = pick(ts);
        const p = pick(t.formerPlayers);
        if (t.players.length < 2) {
          b.run((s) => reinstatePlayer(s, { teamId: t.id, playerId: p }, as));
          commit(b, ['playerReinstated'], [], [p], `back ${t.id} ${p}`);
        } else {
          const out = pick(t.players);
          b.run((s) => substitutePlayer(s, { teamId: t.id, out, in: p }, as));
          commit(b, ['playerSubstituted'], [out], [p], `backsub ${t.id} ${out} -> ${p}`);
        }
      } else if (w < 0.62) {
        const t = pick(state.teams);
        if (t.withdrawn) {
          b.run((s) => reinstateTeam(s, { teamId: t.id }, as));
          commit(b, ['teamReinstated'], [], [], `teamback ${t.id}`);
        } else {
          b.run((s) => withdrawTeam(s, { teamId: t.id }, as));
          commit(b, ['teamWithdrawn'], [], [], `teamout ${t.id}`);
        }
      } else if (w < 0.68) {
        const [a] = activeEncounters(state);
        if (!a) continue;
        b.run((s) =>
          reportGame(
            s,
            { encounterId: a.encounter.id, gameNumber: a.gameNumber, winner: 'A', matchId: `m${step}` },
            system(T0 + step),
          ),
        );
        b.advance(T0 + step);
        if (!b.refused.length) {
          state = b.state;
          story.push(`game ${a.encounter.id}`);
        }
      } else {
        const c = ds.filter((d) => !undone(d));
        if (!c.length) continue;
        const d = pick(c);
        const before = comparable(state);
        if (undo(d, T0 + step) && rng() < 0.4) {
          if (undo(ds[ds.length - 1], T0 + step) && comparable(state) !== before) problem(`undoundo: of ${d.id}`);
        }
      }
      const all = [...state.teams.flatMap((t) => t.players), ...state.standby];
      if (new Set(all).size !== all.length) problem('twice: ' + all.join());
      if (state.teams.some((t) => t.players.length > 2)) problem('overfull: ');
      const names = new Set(ds.flatMap((d) => [...d.outs, ...d.ins]));
      for (const p of names) {
        const last = ds.filter((d) => !d.target && !undone(d) && (d.outs.includes(p) || d.ins.includes(p))).pop();
        if (last?.outs.includes(p) && all.includes(p)) problem(`returned: ${p} is back, out by ${last.id}`);
      }
      for (const t of state.teams)
        if (!t.withdrawn && t.players.length < 2 && !t.shortSince) problem(`stuck: ${t.id} short without shortSince`);
      if (JSON.stringify(strip(replay(state.config, state.events))) !== JSON.stringify(strip(state)))
        problem('replay: differs from incremental');
    }
  }
  if (Object.keys(problems).length)
    throw new Error(JSON.stringify(count) + '\n' + Object.values(problems).flat().join('\n\n'));
});
