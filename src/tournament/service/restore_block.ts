/**
 * The queue block of tournaments that are being played, put back BEFORE the queues accept joins after a start of the
 * bot. The block is in memory only; the first step of the runner sets it too, but that comes after the queues are up,
 * and a participant could join one in between.
 */
import { withoutTestPlayers } from '../../utils/test_players';
import { replay } from '../reducer';
import type { TournamentStore } from '../storage/types';
import { parseMeta, ServiceMeta } from './meta';
import { keptOutOf } from './queue_hold';

export interface RestoredBlock {
  tournamentId: string;
  gamemodeId: string;
}

const ATTEMPTS = 3;
const RETRY_MS = 1000;

async function blockOf(
  store: TournamentStore,
  gamemodeId: string,
  now: number,
): Promise<{ id: string; name: string; players: string[]; byCouncil: string[] } | null> {
  const record = await store.findActiveByGamemode(gamemodeId);
  if (!record) return null;
  let meta: ServiceMeta;
  try {
    meta = parseMeta(record.meta);
  } catch (error) {
    // Written by a newer bot, or damaged: this bot leaves the tournament alone (and the first tick says so).
    console.log(`Tournament ${record.id}: no queue block, its data cannot be read: ${String(error)}`);
    return null;
  }
  if (meta.phase === 'cancelled' || meta.phase === 'completed') return null;
  const loaded = await store.load(record.id);
  if (!loaded) return null;
  const state = replay(loaded.record.config, loaded.events);
  // The layout is in the log from the start on, also when the bot died before the phase said so.
  if (!state.layout) return null;
  const { players, byCouncil } = keptOutOf(state, meta, now);
  return {
    id: record.id,
    name: record.name,
    players: withoutTestPlayers(players),
    byCouncil: withoutTestPlayers(byCouncil),
  };
}

/**
 * Sets the block for the active tournament of every gamemode. Never throws: one that cannot be read (after a few
 * attempts) is reported, and its players are blocked by the first step of the runner that can read it.
 */
export async function restoreQueueBlocks(
  store: TournamentStore,
  gamemodeIds: readonly string[],
  setBlock: (
    playerIds: string[],
    block: { tournamentId: string; tournamentName: string; byCouncil?: boolean },
  ) => Promise<void>,
  onFailure: (gamemodeId: string, error: unknown) => void,
): Promise<RestoredBlock[]> {
  const restored: RestoredBlock[] = [];
  for (const gamemodeId of gamemodeIds) {
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      try {
        const block = await blockOf(store, gamemodeId, Date.now());
        if (block) {
          const about = { tournamentId: block.id, tournamentName: block.name };
          const { byCouncil } = block;
          await setBlock(
            block.players.filter((playerId) => !byCouncil.includes(playerId)),
            about,
          );
          if (byCouncil.length > 0) await setBlock(byCouncil, { ...about, byCouncil: true });
          restored.push({ tournamentId: block.id, gamemodeId });
        }
        break;
      } catch (error) {
        if (attempt === ATTEMPTS) onFailure(gamemodeId, error);
        else await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      }
    }
  }
  return restored;
}
