import { resolveSettings } from './settings';
import { LayoutCandidate, LayoutPlan, LayoutResult, SettingsLevels, TournamentSettings } from './types';

/** Rounds of a full round robin: everybody meets everybody once; with an odd count one team sits out per round. */
export function roundRobinRounds(teamCount: number): number {
  if (teamCount < 2) return 0;
  return teamCount % 2 === 0 ? teamCount - 1 : teamCount;
}

/** The fewest Swiss rounds that still separate the field: ceil(log2(teams)). */
export function minSwissRounds(teamCount: number): number {
  return teamCount < 2 ? 0 : Math.ceil(Math.log2(teamCount));
}

/** One encounter at its maximum length: every game of the best-of-N at the map time limit, plus the overhead. */
export function encounterMinutes(settings: TournamentSettings): number {
  return settings.bestOf * settings.mapTimeLimitMinutes + settings.overheadMinutes;
}

export function wavesFor(encounters: number, maxParallel: number | undefined): number {
  if (encounters <= 0) return 0;
  if (!maxParallel || maxParallel >= encounters) return 1;
  return Math.ceil(encounters / maxParallel);
}

/** A round with more encounters than servers is played in waves, each as long as one encounter. */
export function roundMinutes(encounters: number, settings: TournamentSettings): number {
  return wavesFor(encounters, settings.maxParallelEncounters) * encounterMinutes(settings);
}

export interface LayoutEstimate {
  totalMinutes: number;
  encountersPerRound: number;
  wavesPerRound: number;
  roundMinutes: number;
  breakMinutes: number;
  finalMinutes: number;
}

/**
 * rounds x round + a break after every round (between rounds, and before the final) + the final. There is no
 * break before the first round and none after the final.
 */
export function estimateLayout(
  teamCount: number,
  rounds: number,
  main: TournamentSettings,
  final: TournamentSettings,
): LayoutEstimate {
  const encountersPerRound = Math.floor(teamCount / 2);
  const perRound = roundMinutes(encountersPerRound, main);
  const finalMinutes = encounterMinutes(final);
  const breaks = Math.max(0, rounds - 1) * main.breakMinutes + (rounds > 0 ? final.breakMinutes : 0);
  return {
    totalMinutes: rounds * perRound + breaks + finalMinutes,
    encountersPerRound,
    wavesPerRound: wavesFor(encountersPerRound, main.maxParallelEncounters),
    roundMinutes: perRound,
    breakMinutes: main.breakMinutes,
    finalMinutes,
  };
}

/**
 * Chooses the layout for a number of teams.
 *
 * A full round robin if its estimate fits the time cap. Otherwise Swiss with as many rounds as fit: at most one
 * less than the round robin would have, at least ceil(log2(teams)). If not even the minimum fits, the minimum is
 * returned anyway and flagged `overCap`. The estimate always includes the final.
 */
export function planLayout(teamCount: number, levels: SettingsLevels = {}): LayoutResult {
  const main = resolveSettings(levels, { stage: 'main' });
  const final = resolveSettings(levels, { stage: 'final' });
  const cap = main.maxDurationMinutes;

  if (!Number.isInteger(teamCount) || teamCount < main.minTeams || teamCount < 2) {
    return { chosen: null, candidates: [], reason: `${teamCount} teams, at least ${main.minTeams} are needed` };
  }

  const toPlan = (format: LayoutPlan['format'], rounds: number): LayoutPlan => {
    const estimate = estimateLayout(teamCount, rounds, main, final);
    return {
      format,
      rounds,
      teamCount,
      estimatedMinutes: estimate.totalMinutes,
      capMinutes: cap,
      overCap: estimate.totalMinutes > cap,
      breakdown: {
        encountersPerRound: estimate.encountersPerRound,
        wavesPerRound: estimate.wavesPerRound,
        roundMinutes: estimate.roundMinutes,
        breakMinutes: estimate.breakMinutes,
        finalMinutes: estimate.finalMinutes,
      },
    };
  };

  const candidates: LayoutCandidate[] = [];
  const rrRounds = roundRobinRounds(teamCount);
  const roundRobin = toPlan('roundRobin', rrRounds);
  const swissMax = rrRounds - 1;
  const swissMin = Math.min(minSwissRounds(teamCount), swissMax);

  if (!roundRobin.overCap || swissMax < 1) {
    candidates.push({
      format: 'roundRobin',
      rounds: rrRounds,
      estimatedMinutes: roundRobin.estimatedMinutes,
      fitsCap: !roundRobin.overCap,
      chosen: true,
      reason: roundRobin.overCap
        ? `no shorter layout exists, although ${roundRobin.estimatedMinutes} min exceed the cap of ${cap} min`
        : `everybody plays everybody within the cap of ${cap} min`,
    });
    return { chosen: roundRobin, candidates };
  }

  candidates.push({
    format: 'roundRobin',
    rounds: rrRounds,
    estimatedMinutes: roundRobin.estimatedMinutes,
    fitsCap: false,
    chosen: false,
    reason: `${roundRobin.estimatedMinutes} min exceed the cap of ${cap} min`,
  });

  let chosen: LayoutPlan | null = null;
  for (let rounds = swissMax; rounds >= swissMin; rounds--) {
    const plan = toPlan('swiss', rounds);
    const isMinimum = rounds === swissMin;
    if (chosen) {
      candidates.push({
        format: 'swiss',
        rounds,
        estimatedMinutes: plan.estimatedMinutes,
        fitsCap: !plan.overCap,
        chosen: false,
        reason: `more rounds fit the cap`,
      });
    } else if (!plan.overCap) {
      chosen = plan;
      candidates.push({
        format: 'swiss',
        rounds,
        estimatedMinutes: plan.estimatedMinutes,
        fitsCap: true,
        chosen: true,
        reason: `most rounds that fit the cap of ${cap} min`,
      });
    } else if (isMinimum) {
      chosen = plan;
      candidates.push({
        format: 'swiss',
        rounds,
        estimatedMinutes: plan.estimatedMinutes,
        fitsCap: false,
        chosen: true,
        reason: `minimum of ${swissMin} rounds, although ${plan.estimatedMinutes} min exceed the cap of ${cap} min`,
      });
    } else {
      candidates.push({
        format: 'swiss',
        rounds,
        estimatedMinutes: plan.estimatedMinutes,
        fitsCap: false,
        chosen: false,
        reason: `${plan.estimatedMinutes} min exceed the cap of ${cap} min`,
      });
    }
  }
  return { chosen, candidates };
}
