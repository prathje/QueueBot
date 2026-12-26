import { encounterOutcome } from './encounter';
import { encounterMinutes, roundMinutes } from './planning';
import { activeTeams, currentSettings, getPhase, previewLayout, totalRounds } from './queries';
import { EncounterState, Format, Timestamp, TournamentState } from './types';

export interface ScheduleEntry {
  kind: 'round' | 'final';
  /** 1-based round, null for the final. */
  round: number | null;
  status: 'done' | 'running' | 'upcoming';
  /** Scheduled start for what is paired, an estimate for what is not. */
  start: Timestamp;
  /** When it ended ('done') or is expected to end at the latest. */
  end: Timestamp;
}

export interface Schedule {
  format: Format;
  rounds: number;
  entries: ScheduleEntry[];
  /** End of the last entry: the final, unless there is none to play. */
  estimatedEnd: Timestamp;
}

const MINUTE = 60_000;

function lastActivity(encounters: EncounterState[], fallback: Timestamp): Timestamp {
  let last = fallback;
  for (const encounter of encounters) {
    if (encounter.forfeit) last = Math.max(last, encounter.forfeit.at);
    for (const game of encounter.games) {
      if (game.result) last = Math.max(last, game.result.reportedAt);
    }
  }
  return last;
}

/**
 * When each round and the final start and end.
 *
 * What was played has its real times. A running round is expected to take its maximum length (best-of-N at the
 * map time limit plus overhead, times the waves needed with limited servers) and at least until `now`. Rounds
 * that are not paired yet follow one break after the previous end, with the settings as they are now. Before the
 * layout is frozen the previewed layout is used, starting at `now`. null while there is no layout to show (too
 * few teams). A cancelled tournament only has what was played.
 */
export function getSchedule(state: TournamentState, now: Timestamp): Schedule | null {
  const plan = state.layout?.plan ?? previewLayout(state).chosen;
  if (!plan) return null;
  const rounds = state.layout ? totalRounds(state) : plan.rounds;
  const main = currentSettings(state, { stage: 'main' });
  const final = currentSettings(state, { stage: 'final' });
  const entries: ScheduleEntry[] = [];
  let cursor = now;
  let started = false;

  const addPlayed = (kind: 'round' | 'final', round: number | null, start: Timestamp, encounters: EncounterState[]) => {
    const real = encounters.filter((encounter) => encounter.teamB !== null);
    const done = real.every((encounter) => encounterOutcome(encounter).decided);
    const settings = real[0]?.settings ?? (kind === 'final' ? final : main);
    const expected = start + roundMinutes(real.length, settings) * MINUTE;
    const end = done ? lastActivity(real, start) : Math.max(now, expected);
    entries.push({ kind, round, status: done ? 'done' : 'running', start, end });
    cursor = end;
    started = true;
  };

  for (const round of state.rounds) {
    addPlayed(
      'round',
      round.number,
      round.scheduledStart,
      round.encounterIds.map((id) => state.encounters[id]),
    );
  }
  const encountersPerRound = Math.floor(activeTeams(state).length / 2);
  if (!state.final && !state.cancelled) {
    for (let round = state.rounds.length + 1; round <= rounds; round++) {
      const start = started ? Math.max(now, cursor + main.breakMinutes * MINUTE) : now;
      const end = start + roundMinutes(encountersPerRound, main) * MINUTE;
      entries.push({ kind: 'round', round, status: 'upcoming', start, end });
      cursor = end;
      started = true;
    }
  }

  if (state.final) {
    addPlayed('final', null, state.final.scheduledStart, [state.encounters[state.final.encounterId]]);
  } else if (getPhase(state) !== 'completed' && !state.cancelled) {
    const start = started ? Math.max(now, cursor + final.breakMinutes * MINUTE) : now;
    const end = start + encounterMinutes(final) * MINUTE;
    entries.push({ kind: 'final', round: null, status: 'upcoming', start, end });
    cursor = end;
  }

  return {
    format: plan.format,
    rounds,
    entries,
    estimatedEnd: entries.length > 0 ? entries[entries.length - 1].end : now,
  };
}
