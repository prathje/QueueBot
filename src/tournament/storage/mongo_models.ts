/**
 * The mongoose side of MongoTournamentStore. Nothing outside the storage folder imports this file: the rest of the
 * bot only knows the TournamentStore interface.
 *
 * One document per tournament in `tournaments`:
 *
 *   tournamentId, gamemodeId, name, slug, kind, number?    identity (strict, typed)
 *   status, phase, createdAt, updatedAt                    cache and times (numbers: epoch milliseconds, no Dates)
 *   config                                                 Mixed: the core's TournamentConfig, as given
 *   meta, metaVersion                                      Mixed: service metadata, and its optimistic counter
 *   eventLog, eventCount                                   [Mixed]: the events in log order, and their number
 *
 * The log is inside the document because MongoDB applies one update to one document atomically, also without a
 * replica set: the append is a single updateOne filtered on `eventCount`. With one document per event it would
 * need a multi-document transaction.
 *
 * Size (measured with real tournaments played by the core, council interventions included; BSON bytes of the whole
 * document, scripts/verify_tournament_store.ts repeats the measurement on a real server):
 *   64 teams, Swiss, 10 rounds, best of 3:        1,641 events, 0.66 MB =  3.9% of MongoDB's 16 MB document limit
 *   64 teams, Swiss, 20 rounds, best of 3:        3,123 events, 1.25 MB =  7.4%
 *   64 teams, full round robin (63 rounds), bo3:  7,636 events, 3.24 MB = 19.3%
 * About 400 bytes per event on average; most of it is the settings snapshot in every gameStarted and roundPaired
 * event. Even the absurd case leaves a factor of five, so one document is enough. If that ever changes, the log
 * moves to its own collection behind the same interface (and needs a transaction or a commit marker then).
 *
 * And one document per counter in `tournament_counters`: { _id: 'weekly:<gamemodeId>', value }, and one per gamemode in
 * `tournament_gamemodes`: { _id: <gamemodeId>, version, data }.
 */
import { Model, Schema, model, models } from 'mongoose';

const TournamentSchema = new Schema(
  {
    tournamentId: { type: String, required: true, unique: true },
    gamemodeId: { type: String, required: true },
    name: { type: String, default: '' },
    slug: { type: String, required: true },
    kind: { type: String, required: true, enum: ['weekly', 'manual'] },
    number: { type: Number, required: false },
    status: { type: String, required: true, enum: ['active', 'completed', 'cancelled'] },
    phase: { type: String, default: '' },
    config: { type: Schema.Types.Mixed, required: true },
    meta: { type: Schema.Types.Mixed, required: true },
    metaVersion: { type: Number, required: true },
    eventLog: { type: [Schema.Types.Mixed], default: [] },
    eventCount: { type: Number, required: true },
    createdAt: { type: Number, required: true },
    updatedAt: { type: Number, required: true },
  },
  {
    collection: 'tournaments',
    strict: true,
    // Keep empty objects inside config, meta and events: `{}` must come back as `{}`.
    minimize: false,
    // The append filters on `eventLog.id`, which is not a schema path. A global `strictQuery: true` would silently
    // drop that condition, so it is pinned here.
    strictQuery: false,
    versionKey: false,
  },
);

// At most one ACTIVE tournament per slug; finished ones keep their slug without blocking it.
TournamentSchema.index({ slug: 1 }, { unique: true, partialFilterExpression: { status: 'active' } });
// A weekly number once per gamemode. Partial: manual tournaments have no number and are not in the index.
TournamentSchema.index(
  { gamemodeId: 1, number: 1 },
  { unique: true, partialFilterExpression: { number: { $type: 'number' } } },
);
TournamentSchema.index({ gamemodeId: 1, createdAt: -1 });

const TournamentCounterSchema = new Schema(
  {
    _id: { type: String, required: true },
    value: { type: Number, required: true, default: 0 },
  },
  { collection: 'tournament_counters', strict: true, versionKey: false },
);

const TournamentGamemodeSchema = new Schema(
  {
    _id: { type: String, required: true },
    version: { type: Number, required: true },
    data: { type: Schema.Types.Mixed, required: true },
  },
  { collection: 'tournament_gamemodes', strict: true, minimize: false, versionKey: false },
);

// `models.X ??`: the file may be loaded twice (ts-node and jest module registries), a model only defined once.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const TournamentModel: Model<any> = models.Tournament ?? model('Tournament', TournamentSchema);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const TournamentCounterModel: Model<any> =
  models.TournamentCounter ?? model('TournamentCounter', TournamentCounterSchema);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const TournamentGamemodeModel: Model<any> =
  models.TournamentGamemode ?? model('TournamentGamemode', TournamentGamemodeSchema);
