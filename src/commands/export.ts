import {
  AttachmentBuilder,
  ChatInputCommandInteraction,
  Guild,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import { ordinal, rate, rating } from 'openskill';
import { MatchResult } from '../models/MatchResult';
import { Player } from '../models/Player';
import { RATING_DISPLAY_BASE, RATING_DISPLAY_SCALE } from '../services/rating';
import { plural } from '../utils/text';

export const exportCommands = [
  new SlashCommandBuilder()
    .setName('export_matches')
    .setDescription('Export all matches for this gamemode as CSV (Admin only, leaderboard channel)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder()
    .setName('export_players')
    .setDescription('Export per-player rating summary for this gamemode as CSV (Admin only, leaderboard channel)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
];

/** A number that was formatted by the export itself (toFixed): written as it is, a leading minus included. */
interface CsvNumber {
  formatted: string;
}

type CsvCell = string | number | CsvNumber | undefined | null;

function formatted(value: string): CsvNumber {
  return { formatted: value };
}

/**
 * Keeps a spreadsheet from evaluating a text as a formula (CSV injection): a text that starts with `=`, `+`, `-`,
 * `@`, tab or carriage return gets a single quote in front. Players choose their names, so every text goes through
 * this; numbers do not (a negative rating has to stay a number).
 */
function neutraliseFormula(text: string): string {
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

function csvEscape(value: CsvCell): string {
  if (value == null) return '';
  const s =
    typeof value === 'string' ? neutraliseFormula(value) : typeof value === 'number' ? String(value) : value.formatted;
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function csvRow(values: CsvCell[]): string {
  return values.map(csvEscape).join(',');
}

/** Several texts in one cell, separated by `;`: each one is neutralised, not only the first. */
function csvList(values: string[]): string {
  return values.map(neutraliseFormula).join(';');
}

// Resolves a Discord display name (server nickname → global name → username) for
// each player id. Reads cached values from the Player collection first; only
// hits the Discord API for ids that don't have a cached displayName yet, then
// writes that fetched value back so subsequent exports skip the API.
async function resolveDisplayNames(guild: Guild, playerIds: string[]): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (playerIds.length === 0) return result;

  const cached = await Player.find({ discordId: { $in: playerIds } }).lean();
  const cachedById = new Map<string, { displayName?: string; username: string }>();
  for (const p of cached) {
    cachedById.set(p.discordId, { displayName: p.displayName, username: p.username });
  }

  for (const id of playerIds) {
    const c = cachedById.get(id);
    if (c?.displayName) {
      result.set(id, c.displayName);
      continue;
    }
    let name: string;
    try {
      const member = await guild.members.fetch(id);
      name = member.displayName;
    } catch {
      result.set(id, c?.username ?? id);
      continue;
    }
    result.set(id, name);
    try {
      await Player.updateOne({ discordId: id }, { $set: { displayName: name } });
    } catch (error) {
      // Only the cache for the next export is lost; the fetched name is still used for this one.
      console.error(`Error storing the display name of player ${id}:`, error);
    }
  }

  return result;
}

function buildMatchesCsv(
  matches: Array<{
    matchId: string;
    gamemodeId: string;
    queueId: string;
    map: string;
    winningTeam: 1 | 2;
    completedAt: Date | string;
    teams: { team1: string[]; team2: string[] };
    rated?: boolean | null;
    tournamentId?: string | null;
  }>,
  nameMap: Map<string, string>,
): string {
  const header = csvRow([
    'matchId',
    'gamemodeId',
    'queueId',
    'map',
    'winningTeam',
    'completedAt',
    'team1Count',
    'team2Count',
    'team1Ids',
    'team2Ids',
    'team1Names',
    'team2Names',
    'rated',
    'tournamentId',
  ]);
  const rows = matches.map((m) => {
    const t1 = m.teams.team1;
    const t2 = m.teams.team2;
    return csvRow([
      m.matchId,
      m.gamemodeId,
      m.queueId,
      m.map,
      m.winningTeam,
      new Date(m.completedAt).toISOString(),
      t1.length,
      t2.length,
      csvList(t1),
      csvList(t2),
      csvList(t1.map((p) => nameMap.get(p) ?? p)),
      csvList(t2.map((p) => nameMap.get(p) ?? p)),
      m.rated === false ? 'false' : 'true',
      m.tournamentId,
    ]);
  });
  return [header, ...rows].join('\n') + '\n';
}

// Replays all rated gamemode matches in memory from the default OpenSkill prior with
// no decay applied — the displayed rating reflects in-match results only.
function buildPlayersCsv(
  matches: Array<{
    winningTeam: 1 | 2;
    teams: { team1: string[]; team2: string[] };
  }>,
  nameMap: Map<string, string>,
): string {
  const BASE = rating();
  const ratings = new Map<string, { mu: number; sigma: number }>();
  const matchCounts = new Map<string, number>();
  const winCounts = new Map<string, number>();

  for (const m of matches) {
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

  const header = csvRow([
    'discordId',
    'displayName',
    'matches',
    'wins',
    'winratePercent',
    'mu',
    'sigma',
    'ordinal',
    'displayedRating',
  ]);
  const entries = [...ratings.entries()]
    .map(([id, r]) => {
      const matchesPlayed = matchCounts.get(id) ?? 0;
      const wins = winCounts.get(id) ?? 0;
      const winrate = matchesPlayed > 0 ? (wins / matchesPlayed) * 100 : 0;
      const ord = ordinal(r);
      return {
        id,
        name: nameMap.get(id) ?? id,
        matchesPlayed,
        wins,
        winrate,
        mu: r.mu,
        sigma: r.sigma,
        ordinal: ord,
        displayed: RATING_DISPLAY_BASE + (r.mu - 3 * r.sigma) * RATING_DISPLAY_SCALE,
      };
    })
    .sort((a, b) => b.ordinal - a.ordinal);
  const rows = entries.map((e) =>
    csvRow([
      e.id,
      e.name,
      e.matchesPlayed,
      e.wins,
      formatted(e.winrate.toFixed(1)),
      formatted(e.mu.toFixed(4)),
      formatted(e.sigma.toFixed(4)),
      formatted(e.ordinal.toFixed(4)),
      formatted(e.displayed.toFixed(0)),
    ]),
  );
  return [header, ...rows].join('\n') + '\n';
}

export async function handleExportCommand(
  interaction: ChatInputCommandInteraction,
  gamemodeId: string,
  guild: Guild,
): Promise<void> {
  if (!interaction.deferred) await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    // The rating summary only knows rated games (like the ratings themselves); the match list shows every game, with
    // a column that tells them apart.
    const ratedOnly = interaction.commandName !== 'export_matches';
    const matches = await MatchResult.find({ gamemodeId, ...(ratedOnly ? { rated: { $ne: false } } : {}) })
      .sort({ completedAt: 1 })
      .lean();

    if (matches.length === 0) {
      await interaction.editReply({ content: `No matches found for **${gamemodeId}**.` });
      return;
    }

    const playerIds = Array.from(new Set(matches.flatMap((m) => m.players)));
    const nameMap = await resolveDisplayNames(guild, playerIds);

    const today = new Date().toISOString().slice(0, 10);
    let csv: string;
    let filename: string;

    if (interaction.commandName === 'export_matches') {
      csv = buildMatchesCsv(matches, nameMap);
      filename = `matches-${gamemodeId}-${today}.csv`;
    } else {
      csv = buildPlayersCsv(matches, nameMap);
      filename = `players-${gamemodeId}-${today}.csv`;
    }

    const attachment = new AttachmentBuilder(Buffer.from(csv, 'utf-8'), {
      name: filename,
    });
    await interaction.editReply({
      content: `Exported ${plural(matches.length, 'match')} · ${plural(playerIds.length, 'player')} for **${gamemodeId}**.`,
      files: [attachment],
    });
  } catch (error) {
    console.error('Error handling export command:', error);
    await interaction.editReply({
      content: 'An error occurred while exporting. Check logs for details.',
    });
  }
}
