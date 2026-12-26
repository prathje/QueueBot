import { Schema, model, Document } from 'mongoose';
import { IMatch, MatchState } from '../types';

interface IMatchDocument extends Omit<IMatch, 'id'>, Document {
  matchId: string;
}

const MatchSchema = new Schema<IMatchDocument>(
  {
    matchId: { type: String, required: true, unique: true },
    queueId: { type: String, required: true },
    gamemodeId: { type: String, required: true },
    players: [{ type: String, required: true }],
    teams: {
      team1: [{ type: String, required: true }],
      team2: [{ type: String, required: true }],
    },
    // Null until the map-selection phase has decided it; a match with a 'random' map selection has it from the start.
    map: { type: String, required: false, default: null },
    state: {
      type: String,
      enum: Object.values(MatchState),
      default: MatchState.INITIAL,
    },
    discordChannelId: { type: String, required: false, default: null },
    discordVoiceChannel1Id: { type: String, required: false, default: null },
    discordVoiceChannel2Id: { type: String, required: false, default: null },
    readyPlayers: [{ type: String, default: [] }],
    votes: {
      team1: [{ type: String, default: [] }],
      team2: [{ type: String, default: [] }],
      cancel: [{ type: String, default: [] }],
    },
    startedAt: { type: Date, default: null },
    outcome: { type: String, enum: ['completed', 'cancelled'], default: null },
    winningTeam: { type: Number, enum: [1, 2], default: null },
    resultSource: { type: String, enum: ['votes', 'forced'], default: null },
    // Tournament context. Deliberately without a default: a queue match does not get these fields at all.
    tournamentId: { type: String, required: false },
    encounterId: { type: String, required: false },
    gameNumber: { type: Number, required: false, min: 1 },
    // Map selection by ban or vote. Deliberately without a default (`default: undefined` keeps mongoose from adding
    // an empty array or object): a match whose map was picked at random does not get these fields at all.
    mapPool: { type: [String], default: undefined },
    mapSelection: {
      type: new Schema(
        {
          mode: { type: String, enum: ['ban', 'vote'], required: true },
          bans: [
            {
              _id: false,
              map: { type: String, required: true },
              team: { type: Number, enum: [1, 2], required: true },
              by: { type: String, default: null },
              at: { type: Date, required: true },
              auto: { type: Boolean, required: true },
            },
          ],
          votes: [
            {
              _id: false,
              player: { type: String, required: true },
              map: { type: String, required: true },
            },
          ],
          firstBanTeam: { type: Number, enum: [1, 2], required: false },
        },
        { _id: false },
      ),
      default: undefined,
    },
  },
  {
    timestamps: true,
  },
);

// "All matches of an encounter, in game order". Partial: queue matches (no encounterId) are not in the index.
// Not unique, so building it cannot fail on existing data.
MatchSchema.index({ encounterId: 1, gameNumber: 1 }, { partialFilterExpression: { encounterId: { $type: 'string' } } });

export const Match = model<IMatchDocument>('Match', MatchSchema);
