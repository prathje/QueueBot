import { v4 as uuidv4 } from 'uuid';
import { IMatch, IQueue, MatchState, RatingValue } from '../types';
import { PlayerService } from './players';
import { RatingService } from './rating';
import { shuffled, randomElement, generateCombinations } from '../utils';
import { ordinal } from 'openskill';
import { MatchResult } from '../models/MatchResult';
import { resolveMapSelectionConfig, trimMapPool } from './map_selection';

export enum MatchmakingAlgorithm {
  RANDOM_TEAMS = 'random teams',
  FAIR_TEAMS = 'fair teams',
  FAIR_TOP_2 = 'fair top 2',
  FAIR_TOP_3 = 'fair top 3',
  FAIR_TOP_4 = 'fair top 4',
}

/** What people read: in the queue message, in the choices of /queue_set_algorithm and in its answer. */
export const ALGORITHM_NAMES: Record<MatchmakingAlgorithm, string> = {
  [MatchmakingAlgorithm.RANDOM_TEAMS]: 'Random Teams',
  [MatchmakingAlgorithm.FAIR_TEAMS]: 'Fairest',
  [MatchmakingAlgorithm.FAIR_TOP_2]: 'Fair (Top 2)',
  [MatchmakingAlgorithm.FAIR_TOP_3]: 'Fair (Top 3)',
  [MatchmakingAlgorithm.FAIR_TOP_4]: 'Fair (Top 4)',
};

const FAIR_ALGORITHM_TOP_K: Partial<Record<MatchmakingAlgorithm, number>> = {
  [MatchmakingAlgorithm.FAIR_TEAMS]: 1,
  [MatchmakingAlgorithm.FAIR_TOP_2]: 2,
  [MatchmakingAlgorithm.FAIR_TOP_3]: 3,
  [MatchmakingAlgorithm.FAIR_TOP_4]: 4,
};

export class MatchmakingService {
  private playerService: PlayerService;
  private ratingService: RatingService;

  constructor(gamemodeId: string) {
    this.playerService = PlayerService.getInstance();
    this.ratingService = new RatingService(gamemodeId);
  }

  async processQueue(queue: IQueue): Promise<IMatch | null> {
    const playersInQueue = this.playerService.getPlayersInQueue(queue.id);

    if (playersInQueue.length < queue.playerCount) {
      return null;
    }

    const selectedPlayers = this.selectPlayersForMatch(playersInQueue, queue.playerCount);
    const teams = await this.createTeams(selectedPlayers, queue.matchmakingAlgorithm as MatchmakingAlgorithm);
    // 'random': the map is picked here, as ever. 'ban' / 'vote': the match gets the pool its players select from
    // after the ready-up (see MatchHandler), and no map yet - unless there is nothing to select from.
    const mapSelection = resolveMapSelectionConfig(queue.mapSelection);
    let map: string | null;
    let mapPool: string[] | undefined;
    if (mapSelection.mode === 'random') {
      map = await this.selectMap(queue.mapPool, queue.id, selectedPlayers);
    } else {
      mapPool = await this.selectMapPool(queue.mapPool, mapSelection.poolSize, queue.id, selectedPlayers);
      // Like the random pick: a queue without maps cannot produce a match.
      if (mapPool.length === 0) throw new Error('Cannot select a map from an empty map pool');
      map = mapPool.length === 1 ? mapPool[0] : null;
    }

    const match: IMatch = {
      id: uuidv4(),
      queueId: queue.id,
      gamemodeId: queue.gamemodeId,
      players: selectedPlayers,
      teams,
      map,
      ...(mapPool && map === null ? { mapPool } : {}),
      state: MatchState.INITIAL,
      discordChannelId: null,
      discordVoiceChannel1Id: null,
      discordVoiceChannel2Id: null,
      readyPlayers: [],
      votes: {
        team1: [],
        team2: [],
        cancel: [],
      },
      createdAt: new Date(),
      startedAt: null,
      updatedAt: new Date(),
    };

    return match;
  }

  /**
   * First come, first served: `playersInQueue` is in the order of joining (see PlayerService.getPlayersInQueue), and
   * the players who have waited longest get the match. The selected players are then shuffled, so that the order
   * of joining has no influence on the teams (the team algorithms go by the order of this list).
   */
  private selectPlayersForMatch(playersInQueue: string[], playerCount: number): string[] {
    return shuffled(playersInQueue.slice(0, playerCount));
  }

  private async createTeams(
    players: string[],
    algorithm: MatchmakingAlgorithm,
  ): Promise<{ team1: string[]; team2: string[] }> {
    const topK = FAIR_ALGORITHM_TOP_K[algorithm];
    if (topK !== undefined) {
      try {
        return await this.createTeamsFair(players, topK);
      } catch (error) {
        console.error('Error creating fair teams, falling back to random teams:', error);
      }
    }
    // random teams by default
    return this.createTeamsRandom(players);
  }

  private createTeamsRandom(players: string[]): { team1: string[]; team2: string[] } {
    const shuffledPlayers = shuffled(players);
    const teamSize = Math.ceil(players.length / 2); // this was floor, but ceil makes sense for our test queue for a single player

    return {
      team1: shuffledPlayers.slice(0, teamSize),
      team2: shuffledPlayers.slice(teamSize, teamSize * 2),
    };
  }

  private async createTeamsFair(
    players: string[],
    topK: number,
  ): Promise<{ team1: string[]; team2: string[] }> {
    if (players.length <= 2) {
      // For 2 or fewer players, just assign them randomly
      return this.createTeamsRandom(players);
    }

    // Fair team creation algorithm
    // Generate all possible team combinations
    const teamSize = Math.ceil(players.length / 2);

    const combinations: Array<{ team1: string[]; team2: string[]; probDiff: number }> = [];

    // Fetch all player ratings once
    const playerRatings = new Map<string, RatingValue>();
    for (const playerId of players) {
      const rating = await this.ratingService.getPlayerRating(playerId);
      playerRatings.set(playerId, rating);
    }

    // Fix the first player to team1 and generate combinations for the remaining slots
    // This avoids duplicate combinations that are just team swaps
    const firstPlayer = players[0];
    const remainingPlayers = players.slice(1);
    const candidateTeams = generateCombinations(remainingPlayers, teamSize - 1).map((rest) => [firstPlayer, ...rest]);

    // With an odd number of players the teams differ in size, and the above only covers the splits that have the
    // first player on the larger team. The splits that have them on the smaller one are no team swaps of those.
    if (players.length % 2 === 1) {
      candidateTeams.push(...generateCombinations(remainingPlayers, teamSize));
    }

    // Calculate rating differences for each combination
    for (const team1 of candidateTeams) {
      const team2 = players.filter((player) => !team1.includes(player));

      const team1Ratings = team1.map((playerId) => playerRatings.get(playerId)!);
      const team2Ratings = team2.map((playerId) => playerRatings.get(playerId)!);

      const winProbs: number[] = await this.ratingService.predictWin([team1Ratings, team2Ratings]);

      const probDiff = Math.abs(winProbs[0] - winProbs[1]); // Closer to 0.5 is more fair, i.e. smaller difference

      combinations.push({
        team1: team1,
        team2: team2,
        probDiff: probDiff,
      });
    }

    // log the team combinations and their win probabilities
    console.log(combinations);

    if (combinations.length === 0) {
      console.log('No valid team combinations found, falling back to random teams.');
      // Fallback to random teams if something goes wrong
      return this.createTeamsRandom(players);
    }

    // Sort by fairness (smallest probability difference first) and pick randomly from the top K
    combinations.sort((a, b) => a.probDiff - b.probDiff);
    const topCombinations = combinations.slice(0, Math.max(1, topK));
    const selected = randomElement(topCombinations);

    console.log(
      `Selected one of the top ${topCombinations.length} fairest combinations (out of ${combinations.length}):`,
      selected,
    );

    // Randomly assign which team is team1 and which is team2
    const shouldSwap = Math.random() < 0.5;
    return shouldSwap
      ? { team1: selected.team2, team2: selected.team1 }
      : { team1: selected.team1, team2: selected.team2 };
  }

  /**
   * Which of the two teams is rated lower, going by the predicted outcome (the hint for the map selection's
   * `firstBan: 'lowerRated'`). Null if that cannot be told: an empty team, even odds, or ratings that cannot be read.
   */
  async lowerRatedTeam(teams: { team1: string[]; team2: string[] }): Promise<1 | 2 | null> {
    try {
      if (teams.team1.length === 0 || teams.team2.length === 0) return null;
      const ratings = async (players: string[]) =>
        Promise.all(players.map((playerId) => this.ratingService.getPlayerRating(playerId)));
      const [team1Wins, team2Wins] = await this.ratingService.predictWin([
        await ratings(teams.team1),
        await ratings(teams.team2),
      ]);
      if (!Number.isFinite(team1Wins) || !Number.isFinite(team2Wins) || team1Wins === team2Wins) return null;
      return team1Wins < team2Wins ? 1 : 2;
    } catch (error) {
      console.error('Error comparing the team ratings, the first map ban is drawn at random:', error);
      return null;
    }
  }

  /** The maps that were the last map of one of these players in this queue. */
  private async recentlyPlayedMaps(queueId: string, players: string[]): Promise<Set<string>> {
    // For each player, find their most recent completed match in this queue
    const lastMatches = await MatchResult.aggregate([
      { $match: { queueId, players: { $in: players } } },
      { $sort: { completedAt: -1 } },
      { $unwind: '$players' },
      { $match: { players: { $in: players } } },
      { $group: { _id: '$players', map: { $first: '$map' } } },
    ]);

    return new Set(lastMatches.map((r: { map: string }) => r.map));
  }

  private async selectMap(mapPool: string[], queueId: string, players: string[]): Promise<string> {
    const playedMaps = await this.recentlyPlayedMaps(queueId, players);
    const filteredPool = mapPool.filter((m) => !playedMaps.has(m));

    return randomElement(filteredPool.length > 0 ? filteredPool : mapPool);
  }

  /**
   * The pool a match bans or votes its map from: the queue's pool, cut down at random to `size` maps if it is
   * larger. Like selectMap it avoids what the players played last: those maps are only kept if the others do not
   * fill the pool. If the last maps cannot be read, the pool is cut without that preference.
   */
  private async selectMapPool(mapPool: string[], size: number, queueId: string, players: string[]): Promise<string[]> {
    let playedMaps = new Set<string>();
    try {
      playedMaps = await this.recentlyPlayedMaps(queueId, players);
    } catch (error) {
      console.error('Error reading the recently played maps, trimming the map pool without them:', error);
    }
    return trimMapPool(mapPool, size, playedMaps, Math.random);
  }
}
