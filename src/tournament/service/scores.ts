/**
 * The score of a game that is decided, entered by its players: optional, in the channel of their match while that is
 * there. This is what the bot has to remember for that (which games can get one, and where the button stands), the texts
 * and the form. What an entry means is the core's `enterScore`; a restart ends the matches and with them this.
 *
 * Nothing waits for a score. The channel stays a little longer than the result needs to be read, and goes at once when
 * one of its players has to play again; the game before of the same encounter can then get its score in the channel of
 * the next one.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import { enterScore } from '../commands';
import { inlineName, plainName } from '../format';
import type { CommandResult, GameScore, Side, TournamentState } from '../types';
import { plural } from '../../utils/text';
import { CLICK_WAIT_MS } from '../../utils/clicks';
import { buttonId } from './ids';
import { MAX_SCORE } from './running';

/** A decided game whose score can be entered. */
export interface ScorableGame {
  tournamentId: string;
  matchId: string;
  encounterId: string;
  gameNumber: number;
  title: string;
  /** Red, Blue: as they played this game. */
  teams: [ScorableTeam, ScorableTeam];
  /** The match in whose channel the button stands; null between two games of an encounter. */
  shownIn: string | null;
}
export interface ScorableTeam {
  id: string;
  name: string;
  players: string[];
}

export class ScorableGames {
  private readonly games = new Map<string, ScorableGame>();
  /** Games that cannot get a score any more, and since when: for a form that was sent before that, see get(). */
  private readonly past = new Map<string, { game: ScorableGame; until: number }>();

  constructor(private readonly now: () => number) {}

  /** `sentAt`: also a game that could still get a score then. */
  get(tournamentId: string, matchId: string | undefined, sentAt?: number): ScorableGame | null {
    let game = matchId === undefined ? undefined : this.games.get(matchId);
    const past = matchId === undefined ? undefined : this.past.get(matchId);
    if (!game && past && sentAt !== undefined && sentAt < past.until) game = past.game;
    return game?.tournamentId === tournamentId ? game : null;
  }

  open(game: ScorableGame): void {
    this.games.set(game.matchId, game);
  }

  /** A match closed. Its game keeps its chance when the encounter goes on, any other whose button stood there not. */
  closed(matchId: string, goesOn: boolean): void {
    for (const game of [...this.games.values()]) {
      if (game.shownIn !== matchId) continue;
      if (goesOn && game.matchId === matchId) game.shownIn = null;
      else this.end(game);
    }
  }

  private end(game: ScorableGame): void {
    const now = this.now();
    this.games.delete(game.matchId);
    for (const [matchId, { until }] of this.past) if (now - until > CLICK_WAIT_MS) this.past.delete(matchId);
    this.past.set(game.matchId, { game, until: now });
  }

  /** The next game of an encounter has its match: the game right before it, if that can still get a score. */
  moveOn(encounterId: string, gameNumber: number, matchId: string): ScorableGame | null {
    let found: ScorableGame | null = null;
    for (const game of [...this.games.values()]) {
      if (game.encounterId !== encounterId || game.matchId === matchId) continue;
      if (game.gameNumber === gameNumber - 1) (found = game).shownIn = matchId;
      else this.end(game);
    }
    return found;
  }

  forget(tournamentId: string): void {
    for (const game of [...this.games.values()])
      if (game.tournamentId === tournamentId) this.games.delete(game.matchId);
  }
}

const refusals = {
  gone: 'The score of this game cannot be entered any more: its match channel is closed. The council can still set it.',
  notYours: 'Only the players of this match can enter its score.',
  contradicts: 'This score does not fit to who won. If the result is wrong, tell the council. Nothing was changed.',
  settled: 'The score of this game is entered already (or the council decides it). If it is wrong, tell the council.',
  changed: 'The council has changed this game since. Nothing was changed.',
};

const name = (team: ScorableTeam): string => `**${inlineName(team.name, 60)}**`;
const versus = ({ teams: [red, blue] }: ScorableGame, { a, b }: GameScore): string =>
  `${name(red)} **${a}:${b}** ${name(blue)}`;

export const SCORE_TEXT = {
  ...refusals,
  malformed: (most: number | null): string =>
    `A score is two whole numbers from 0 to ${most ?? MAX_SCORE}. Nothing was changed.`,
  offer: (game: ScorableGame, minutes: number | null): string =>
    `📝 ${game.shownIn === game.matchId ? 'If you like, enter the score' : `If you like, enter the score of **game ${game.gameNumber}**`}` +
    ` (${name(game.teams[0])} : ${name(game.teams[1])}). Nobody has to: it only breaks ties in the standings and is shown with the ` +
    `result. ${minutes === null ? 'This is possible until this channel closes' : `The channel stays up to ${minutes === 1 ? 'one minute' : plural(minutes, 'minute')} for that`}.`,
  entered: (game: ScorableGame, score: GameScore, by: string): string =>
    `📝 <@${by}> entered the score: ${versus(game, score)}. If that is wrong, somebody of the other team can enter another ` +
    'one while this channel is there: then none is stored, and the council decides.',
  disputed: '📝 The teams entered different scores: none is stored. The council can set it.',
  stored: 'Thanks, the score is stored.',
  agreed: 'Thanks, that is the score that was entered already.',
  storedNone: 'The other team entered a different score. None is stored now, and the council is told.',
  council: (game: ScorableGame, first: GameScore, firstBy: string, second: GameScore, by: string): string =>
    `📝 The teams entered different scores for **${inlineName(game.title, 100)}**: <@${firstBy}> says ` +
    `${versus(game, first)}, <@${by}> says ${versus(game, second)}. None is stored; who won stands. You can set it: ` +
    '**Matches & results** → the match → **Set the score**.',
  unusual: (game: ScorableGame, score: GameScore, by: string): string =>
    `📝 <@${by}> entered an unusual score for **${inlineName(game.title, 100)}**: ${versus(game, score)}. Nobody has ` +
    'contradicted it so far. If it is wrong: **Matches & results** → the match → **Set the score**.',
};

/**
 * So one-sided that the council should look at it: more than half of what is possible lies between the teams. Without a
 * maximum (`maxGameScore` null) nothing says what is possible, and no score is unusual.
 */
export const isUnusual = ({ a, b }: GameScore, most: number | null): boolean =>
  most !== null && Math.abs(a - b) > most / 2;

export const scoreRow = (game: ScorableGame): ActionRowBuilder<ButtonBuilder> =>
  new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(buttonId(game.tournamentId, 'sc', game.matchId))
      .setLabel('Enter the score')
      .setStyle(ButtonStyle.Secondary),
  );

export function scoreForm(game: ScorableGame): ModalBuilder {
  const field = (id: string, colour: string, team: ScorableTeam) =>
    new ActionRowBuilder<TextInputBuilder>().addComponents(
      new TextInputBuilder()
        .setCustomId(id)
        .setLabel(`${colour}: ${plainName(team.name, 36)}`.slice(0, 45))
        .setPlaceholder('for example 10')
        .setStyle(TextInputStyle.Short)
        .setMinLength(1)
        .setMaxLength(String(MAX_SCORE).length),
    );
  return new ModalBuilder()
    .setCustomId(buttonId(game.tournamentId, 'sf', game.matchId))
    .setTitle('Enter the score')
    .addComponents(field('a', 'Red', game.teams[0]), field('b', 'Blue', game.teams[1]));
}

/** What was typed; null when it is no score, or higher than `most` (setting `maxGameScore`; null: any that fits). */
export function typedScore(red: string, blue: string, most: number | null): GameScore | null {
  const [a, b] = [red, blue].map((typed) => (/^\d{1,6}$/.test(typed.trim()) ? Number(typed.trim()) : NaN));
  const highest = most ?? MAX_SCORE;
  return a <= highest && b <= highest ? { a, b } : null;
}

/** Whose side somebody is on: they played this game and are still in that team. */
export function sideOf(game: ScorableGame, state: TournamentState | null, playerId: string): Side | null {
  const index = game.teams.findIndex(({ players }) => players.includes(playerId));
  if (index < 0) return null;
  const team = state?.teams.find(({ id }) => id === game.teams[index].id);
  if (state && !team?.players.includes(playerId)) return null;
  return index === 0 ? 'A' : 'B';
}

/** The entry of a player for the state as it is; a text when it is refused. */
export function scoreEntry(
  state: TournamentState,
  game: ScorableGame,
  playerId: string,
  score: GameScore,
  now: number,
): Extract<CommandResult, { ok: true }> | string {
  const side = sideOf(game, state, playerId);
  if (!side) return refusals.notYours;
  const { encounterId, gameNumber } = game;
  if (state.encounters[encounterId]?.games[gameNumber - 1]?.matchId !== game.matchId) return refusals.changed;
  const result = enterScore(state, { encounterId, gameNumber, side, score }, { now, actor: playerId, role: 'player' });
  if (result.ok) return result;
  switch (result.error.code) {
    case 'scoreContradictsWinner':
      return refusals.contradicts;
    case 'scoreSettled':
      return refusals.settled;
    default:
      return refusals.changed;
  }
}
