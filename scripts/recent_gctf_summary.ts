/**
 * Summarise gctf activity since a cutoff date:
 *   1. number of matches played per player in the window,
 *   2. ordinal (and displayed rating) for every player, derived purely from
 *      games inside the window — no decay, no carry-over from earlier matches.
 *
 * Run: npx ts-node scripts/recent_gctf_summary.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { ordinal, rate, rating } from 'openskill';
import { RATING_DISPLAY_BASE, RATING_DISPLAY_SCALE } from '../src/services/rating';

const CUTOFF = new Date('2026-03-01T00:00:00Z');
const BASE = rating();

interface Match {
  matchId: string;
  gamemodeId: string;
  winningTeam: 1 | 2;
  teams: { team1: string[]; team2: string[] };
  players: string[];
  displayNames?: Record<string, string>;
  completedAt: { $date: string } | string;
}

function parseDate(value: { $date: string } | string): Date {
  if (typeof value === 'string') return new Date(value);
  if (value && '$date' in value) return new Date(value.$date);
  throw new Error('Unrecognized completedAt');
}

function main() {
  const dataPath = path.join(__dirname, '..', 'data', 'teeworlds-league.matchresults.json');
  const all: Match[] = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));

  const matches = all
    .filter((m) => m.gamemodeId === 'gctf')
    .filter((m) => m.teams.team1.length > 0 && m.teams.team2.length > 0)
    .filter((m) => parseDate(m.completedAt) >= CUTOFF)
    .sort((a, b) => parseDate(a.completedAt).getTime() - parseDate(b.completedAt).getTime());

  console.log(
    `Matches in gctf since ${CUTOFF.toISOString().slice(0, 10)}: ${matches.length}`,
  );
  if (matches.length === 0) {
    console.log('No matches in window — nothing to summarise.');
    return;
  }
  console.log(
    `Window: ${parseDate(matches[0].completedAt).toISOString()} → ${parseDate(
      matches[matches.length - 1].completedAt,
    ).toISOString()}`,
  );

  const ratings = new Map<string, { mu: number; sigma: number }>();
  const matchCounts = new Map<string, number>();
  const winCounts = new Map<string, number>();
  const displayNames = new Map<string, string>();

  for (const m of matches) {
    if (m.displayNames) {
      for (const [id, name] of Object.entries(m.displayNames)) {
        displayNames.set(id, name);
      }
    }

    const t1 = m.teams.team1.map((p) => {
      const r = ratings.get(p) ?? { mu: BASE.mu, sigma: BASE.sigma };
      return rating({ mu: r.mu, sigma: r.sigma });
    });
    const t2 = m.teams.team2.map((p) => {
      const r = ratings.get(p) ?? { mu: BASE.mu, sigma: BASE.sigma };
      return rating({ mu: r.mu, sigma: r.sigma });
    });
    const ranks = m.winningTeam === 1 ? [1, 2] : [2, 1];
    const [[...newT1], [...newT2]] = rate([t1, t2], { rank: ranks });

    m.teams.team1.forEach((p, i) => {
      ratings.set(p, { mu: newT1[i].mu, sigma: newT1[i].sigma });
      matchCounts.set(p, (matchCounts.get(p) ?? 0) + 1);
      if (m.winningTeam === 1) winCounts.set(p, (winCounts.get(p) ?? 0) + 1);
    });
    m.teams.team2.forEach((p, i) => {
      ratings.set(p, { mu: newT2[i].mu, sigma: newT2[i].sigma });
      matchCounts.set(p, (matchCounts.get(p) ?? 0) + 1);
      if (m.winningTeam === 2) winCounts.set(p, (winCounts.get(p) ?? 0) + 1);
    });
  }

  const entries = [...ratings.entries()]
    .map(([player, r]) => ({
      player,
      name: displayNames.get(player) ?? player,
      mu: r.mu,
      sigma: r.sigma,
      ordinal: ordinal(r),
      displayed: RATING_DISPLAY_BASE + (r.mu - 3 * r.sigma) * RATING_DISPLAY_SCALE,
      matches: matchCounts.get(player) ?? 0,
      wins: winCounts.get(player) ?? 0,
    }))
    .sort((a, b) => b.matches - a.matches);

  console.log(`\nTotal distinct players in window: ${entries.length}\n`);

  // === Section 1: match counts ===
  console.log('=== Match counts (most → least active) ===');
  const nameW = Math.min(28, Math.max(...entries.map((e) => e.name.length)));
  for (const e of entries) {
    const wr = e.matches > 0 ? Math.round((e.wins / e.matches) * 100) : 0;
    console.log(
      `  ${e.name.padEnd(nameW)}  ${String(e.matches).padStart(3)} matches  (${String(wr).padStart(3)}% won, ${e.wins} W)`,
    );
  }

  // === Section 2: ordinal summary ===
  console.log('\n=== Ordinal summary (best → worst, derived from window only) ===');
  const byOrd = [...entries].sort((a, b) => b.ordinal - a.ordinal);
  console.log(
    `  ${'#'.padStart(3)}  ${'name'.padEnd(nameW)}  ${'ord'.padStart(6)}  ${'disp'.padStart(5)}  ${'μ'.padStart(5)} ${'σ'.padStart(5)}  matches`,
  );
  byOrd.forEach((e, i) => {
    console.log(
      `  ${String(i + 1).padStart(3)}  ${e.name.padEnd(nameW)}  ${e.ordinal.toFixed(2).padStart(6)}  ${e.displayed.toFixed(0).padStart(5)}  ${e.mu.toFixed(2).padStart(5)} ${e.sigma.toFixed(2).padStart(5)}  ${e.matches}`,
    );
  });
}

main();
