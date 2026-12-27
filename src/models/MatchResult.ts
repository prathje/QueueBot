import { Schema, model, Document } from 'mongoose';
import { IMatchResult } from '../types';

interface IMatchResultDocument extends IMatchResult, Document {}

const MatchResultSchema = new Schema<IMatchResultDocument>({
  matchId: { type: String, required: true, unique: true },
  queueId: { type: String, required: true },
  gamemodeId: { type: String, required: true },
  winningTeam: { type: Number, enum: [1, 2], required: true },
  map: { type: String, required: true },
  teams: {
    team1: [{ type: String, required: true }],
    team2: [{ type: String, required: true }],
  },
  players: [{ type: String, required: true }],
  displayNames: { type: Object, default: {} },
  startedAt: { type: Date, required: true },
  completedAt: { type: Date, default: Date.now },
  // Everything below is optional and deliberately without a default, so that a queue match result is stored (and
  // sent to the results webhook) without the tournament fields. `edits` needs `default: undefined`, mongoose would
  // otherwise add an empty array to every document.
  resultSource: { type: String, enum: ['votes', 'forced'], required: false },
  tournamentId: { type: String, required: false },
  encounterId: { type: String, required: false },
  gameNumber: { type: Number, required: false, min: 1 },
  // Only ever stored as `false` (a game of an unrated tournament): absent means rated, which is every queue result.
  rated: { type: Boolean, required: false },
  // Only on tournament results: whether the tournament's log took the result. A 'pending' or 'refused' one is stored
  // with `rated: false`; what is rated once it is accepted loses that flag (see TournamentBridge.settleResult).
  acceptance: { type: String, enum: ['pending', 'accepted', 'refused'], required: false },
  refusedReason: { type: String, required: false },
  // Discord id of who forced the result. Only on tournament results.
  forcedBy: { type: String, required: false },
  // Audit trail of corrections to this result. Schema only so far, nothing writes it yet.
  edits: {
    type: [
      {
        _id: false,
        at: { type: Date, required: true },
        by: { type: String, required: true },
        previousWinningTeam: { type: Number, enum: [1, 2], required: true },
        reason: { type: String, required: false },
      },
    ],
    default: undefined,
  },
  // The map ban or vote that decided `map`. Only on results of matches that had one; not sent to the results
  // webhook as such (see postMatchResultToWebhook).
  mapSelection: {
    type: new Schema(
      {
        mode: { type: String, enum: ['ban', 'vote'], required: true },
        pool: { type: [String], default: [] },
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
});

// Partial and not unique: queue results are not in these indexes, and building them cannot fail on existing data.
// "All results of an encounter, in game order".
MatchResultSchema.index(
  { encounterId: 1, gameNumber: 1 },
  { partialFilterExpression: { encounterId: { $type: 'string' } } },
);
// "All results of a tournament, in the order they were played".
MatchResultSchema.index(
  { tournamentId: 1, completedAt: 1 },
  { partialFilterExpression: { tournamentId: { $type: 'string' } } },
);

export const MatchResult = model<IMatchResultDocument>('MatchResult', MatchResultSchema);
