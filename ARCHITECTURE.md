

# Architecture
The queue system has a lot of moving parts.
At the same time, it is deeply integrated with Discord interactions and a database.

For now, the main logic:    
- index.ts: simply handles all the initialization and bootstrapping of the service, i.e., connecting to mongodb and discord using DiscordJs. Holds the gamemodes with their respective queue configurations.
- gamemode.ts: (instantiated by index.ts) handles discord interactions for the gamemode, e.g., creates the category
- queue.ts: (instantiated by gamemode.ts) handles the discord interaction for the queue, e.g., creates the channel and the join/leave message with buttons. Creates new match handlers for each new match. Calls the matchmaking service when players join/leave the queue.
- players.ts: (global service) handles the player state (e.g., which queue they are in, which match they are in), uses the discord id as identifier. Keeps the players in memory and stores them in the `Player` collection; no discord interactions. The changes of one player run one after the other; a change shows in memory right away and is undone if its write fails, so memory and database agree whenever a call has returned or thrown (the one exception is `forgetPlayerMatch`, the cache-only release of a player from a match that is gone when `clearPlayerMatch` failed).
- queue_penalties.ts: the configuration (`QUEUE_PENALTY_CONFIG`) and the pure logic of the queue penalties, see below.
- matchmaking.ts: (instantiated by queue.ts) Handles the matchmaking, i.e., creating matches from players in the queue (first come, first served: `PlayerService.getPlayersInQueue` lists the waiting players in the order they joined that queue, kept in memory as a restart empties the queues; the selected players are shuffled before the teams are made), does not handle any discord or db interactions. Is simply called by queue.ts when players join/leave the queue.
- match_handler.ts: (instantiated by queue.ts for EVERY ongoing match) Handles the match flow, i.e., ready up, voting, cancelling, directly handles discord and db interactions. Creates a text channel with the respective players and voice channels for the teams. Also handles the ready-up and vote timeouts. It does NOT recover matches after a restart, see below.
- match_votes.ts: pure function that evaluates the votes of a match (team 1 wins, team 2 wins, cancel, or undecided).
- map_selection.ts: the pure rules of the map selection (configuration and its validation, trimming the pool, ban turns and their timeout, map votes and the draw), see below.
- rating.ts: (one per gamemode, instantiated by gamemode.ts; matchmaking.ts creates its own to read ratings) computes and stores the ratings from match results.
- startup_reset.ts: (called once by index.ts on startup) cleans up what the previous run left behind.

## Admin alerts
`admin_alerts.ts` posts errors nobody expected to `#queuebot-alerts`, a text channel at the top level of the guild that only administrators and the bot see (created on startup if missing; the bot runs without it if that fails). `alertAdmins(summary, error?)` can be called from anywhere: it never throws, does nothing before the bot has attached the channel, posts at most one message per minute and puts the number of alerts it left out into the next one. A failed post is only logged.

Alerted so far: unhandled promise rejections and Discord client errors (`QueueBot.reportUnexpectedError`), `MATCH CREATION FAILED` (queue.ts), `RATINGS INCONSISTENT` / `RATINGS EMPTY` / `RATINGS INCOMPLETE` (rating.ts) and an `onMatchResult` that timed out (match_handler.ts).

## Restart
Matches do not survive a restart: no `MatchHandler` is re-created from the database. On startup `StartupResetService.performStartupReset` clears every player's queues and current match (but not their queue penalties, see below), then goes through all matches that are still active or still have a channel id stored: their channels are deleted and active matches are set to `cancelled` (only the state is written, no `outcome`, and no callback is called since there is no handler).

A graceful shutdown (`Queue.shutdown`) first marks the queue as shutting down: from then on join clicks are answered with a restart notice, auto-join puts nobody back and `checkForMatch` creates no match. Only then are the queued players removed and told by DM, and the active matches cancelled until none is left (including one that was still being set up).

## Match flow
States: `initial` -> `created` -> `ready_up` -> (`map_selection` ->) `in_progress` -> `completed` | `cancelled` -> `closed`. `map_selection` only exists for a match whose map is banned or voted, see "Map selection".

A `MatchHandler` is created with one config object (`MatchHandlerConfig`): `client`, `guild`, `category` and `match` are required; `resultsChannel`, the callbacks and `options` are optional.

`options` (`MatchHandlerOptions`, defaults in `DEFAULT_MATCH_HANDLER_OPTIONS` are what the queues use):
- `readyTimeoutMs` (3 min): time to ready up; the match is cancelled otherwise (`onReadyTimeout: 'cancel'` is the only behaviour so far).
- `voteTimeoutMs` (2 h): how long a started match may run without a result before it is cancelled.
- `closeDelayMs` (10 s): time between the end of a match and its channels being deleted.
- `onMatchResultTimeoutMs` (30 s): how long the end of a completed match waits for `onMatchResult`; after that the match is reported and closed without it (logged as an error).
- `allowCancelVote` (true): whether the players can vote to cancel.
- `createVoiceChannels` (true): whether a voice channel is created per team.
- `postCancelledToResultsChannel` (false): whether cancelled matches are posted to the results channel too. By default only completed matches are; a force-cancelled match is never posted.
- `mapSelection` (`{ mode: 'random', ... }`): how the match gets its map, see "Map selection".

Callbacks, in the order they are called for one match:
1. `onMatchResult(matchResult)`: completed matches only, and only if the `MatchResult` was stored. The gamemode uses it to update ratings and leaderboard.
2. `onMatchEnd(event)`: exactly once per match when it reaches `completed` or `cancelled`, whatever the reason. `event.reason` is one of `votes`, `forced_result`, `ready_timeout`, `vote_timeout`, `cancel_vote`, `force_cancel`; a completed match also carries `winningTeam`, `resultSource` and `resultSaved`. It is not awaited.
3. `onMatchClose(matchId)`: exactly once, when the match is closed (players released, channels deleted).
4. `onPlayersJoinQueue(playerIds, queueId)`: after the close, for the players who asked to auto-join. Without this callback the auto-join button is not shown.

Besides the players' votes there are two ways to end a match from the outside:
- `forceResult(winningTeam, reason?)`: sets the winner while the match is in `ready_up`, `map_selection` or `in_progress` (returns false otherwise). From there on it is an ordinary completed match (result stored, ratings updated, closed after `closeDelayMs`).
- `forceCancel(reason?)`: cancels the match and closes it right away. A match that is already decided keeps its outcome and is only closed early. If the end of the match is still being reported (result being saved, `onMatchResult` running), that is finished first, in the callback order above; the returned promise resolves once the match is closed.

Administrators reach both through slash commands that work in any channel: `/match_force_result match:<id> team:<Red|Blue> [reason]` and `/match_cancel match:<id> [reason]`. The id is the 8 characters of the match channel name (`match-xxxxxxxx`) or the full id; the match is looked up among the live matches of all gamemodes, and a match that is unknown or already decided is refused.

What is stored on the `Match` document when it ends, and kept when the state moves on to `closed`:
- `outcome`: `completed` | `cancelled` (null while undecided)
- `winningTeam`: 1 | 2 (completed matches only)
- `resultSource`: `votes` | `forced` (completed matches only)

A completed match additionally gets a `MatchResult` document (the input of the ratings), which also carries the `resultSource`. If saving it fails, the match still counts as completed, but there is no rating update and no webhook call (`resultSaved: false` in `onMatchEnd`).

When a match closes, its players are released with `PlayerService.clearPlayerMatch(playerId, matchId)`: it only clears a player whose current match still is that match, and it ignores players the service does not know.

## Map selection
How a match gets its map is a plain options object (`MapSelectionConfig`, map_selection.ts): `mode` (`random` | `ban` | `vote`), `turnTimeoutMs` (30 s), `voteWindowMs` (45 s), `poolSize` (5, at most 20: one button per map has to fit on one message), `firstBan` (`random` | `team1` | `team2` | `lowerRated`) and `voteResolution` (`weighted` | `plurality`). `resolveMapSelectionConfig` is the one place that validates it and fills in the defaults. A queue takes it from `QueueConfig.mapSelection` and passes it to every `MatchHandler` as `options.mapSelection`; the handler never looks at the queue, so a tournament can pass its own. In production (`DEFAULT_GAMEMODE_CONFIGS`) every queue whose pool has more than one map is on `ban`; a queue with a single map stays on `random` (the test queue `test-2` is on `ban` with one map, to try the selection out after `/queue_map_add`).

- `random` (default): the matchmaking picks the map when the match is created (avoiding the map each player played last), there is no extra phase. Nothing about a map selection is stored or sent.
- `ban` / `vote`: the matchmaking gives the match no map (`match.map` is null) but `match.mapPool`: the queue's pool, cut down at random to `poolSize`, with the maps the players played last being the first to go. After the ready-up the match is in `map_selection` until the map is decided; only then is it `in_progress` (`startedAt`, the two-hour vote timeout). A match that comes with a map, or with a pool of a single map, skips the phase.
  - `ban`: the teams take turns removing a map until one is left (with an even pool the first team bans once more). Any player of the team in turn may ban, the first click counts. A turn that runs out bans a random remaining map for that team; so does the turn of a team without players, at once. For `firstBan: 'lowerRated'` the queue passes the lower rated team as `options.mapSelection.lowerRatedTeam`; without it the first team is drawn.
  - `vote`: every player has one vote and can move it until the vote closes, after `voteWindowMs` or as soon as everyone has voted. The map is then drawn with a probability proportional to its votes (`weighted`), or the map with the most votes wins and ties are drawn (`plurality`); without any vote the draw is uniform over the pool.

The buttons are `map_pick_<match id>_<position in the pool>`. A click is checked like every other match button (deferred first, then one at a time): the player is in the match, the match is in `map_selection`, the map is still there and, for a ban, it is the turn of the player's team. As everywhere in `MatchHandler`, a step is decided synchronously (state, next timer) before anything is awaited, and whether that step started the match is read off in the same tick.

Stored on the `Match`: `mapPool` and `mapSelection` (`mode`, `bans` with `map`, `team`, `by`, `at`, `auto`, the `votes`, `firstBanTeam`); on the `MatchResult`: `map` as ever plus `mapSelection` (the same with the `pool`), which is also added to the webhook payload. A match with a random map has none of these fields, and its webhook payload is what it always was. A result that is forced before the map is decided is stored with the map `undecided` (`UNDECIDED_MAP`), as a result always names a map.

Nothing about the phase is penalised, and it always ends: after at most `poolSize - 1` turn timeouts or one vote window. `forceCancel` and `forceResult` work as during the ready-up. A restart during the phase is like any restart: the match is cancelled by the startup reset.

`/queue_set_map_selection mode:<Random|Ban|Vote>` (administrators, in the queue channel) switches a queue for its next matches. Like `/queue_set_algorithm` it is not stored: after a restart the queue is back on its configured mode.

## Queue penalties
A player can be blocked from joining queues for a while. The state is part of the `Player` document (`queueBlockedUntil`, `queueBlockReason`, `readyMisses`, `lastReadyMissAt`) and is changed through `PlayerService` like everything else of a player, so it survives a restart; `resetAllPlayers` does not touch it. A block keeps the player out of every queue of every gamemode: the Join button answers with the reason and the end of the block (a relative Discord timestamp), and auto-join skips the player and tells them by DM. Nothing else is restricted. A block simply runs out (`queueBlockedUntil` is compared with the clock); nothing has to clear it.

- Missed ready-up: when the ready timeout cancels a match, every player who had not readied up is banned for 1 minute, then 5, 30 and 60 minutes for every further miss in a row (`PlayerService.penalizeReadyMiss`, escalation in the pure `nextReadyMiss`). The count starts again 24 hours after the last miss. The players who were ready get nothing. The ban runs from the timeout, so its first seconds pass while the match channel is still open.

  The players who were ready are put back into the queue of that match when it closes (`Queue.requeueReadyPlayers`), at the place they had when the match was made, i.e. ahead of everybody who joined after them, and are told by DM. Nobody is put back into a disabled or shutting-down queue, nor while blocked.
- Cancel cooldown: after a match was cancelled by the players' cancel vote or by the vote timeout, every player of that match waits 1 minute (from the cancellation) before they can queue again (`PlayerService.applyCancelCooldown`). No escalation, and the count of missed ready-ups is not touched. It is what stops a cancel + auto-join loop: the auto-join of the cancelled match is skipped.

A new block never shortens one that already runs longer.

An administrator can lift a player's block and reset their count with `/queue_unban user:<player>` (`PlayerService.clearQueuePenalties`); the command works in any channel.

All durations are in `QUEUE_PENALTY_CONFIG` (queue_penalties.ts).

The penalties are applied by the queue, in the `onMatchEnd` callback it gives its match handlers (`Queue.penalizeAfterMatch`), going by `event.reason`: a force-cancelled match (admin, shutdown, failed setup) and a match that the startup reset cancels carry none. `MatchHandler` itself knows nothing about them, so a match that is run by something else than a queue (a tournament) never penalises anybody.

## Tournament context
A match can belong to a tournament encounter (team A vs team B, best of N, one match per game). `Match` and `MatchResult` then carry `tournamentId`, `encounterId` and `gameNumber` (1-based game within the encounter); the handler copies them from the match onto the result. Queue matches do not have these fields at all (no defaults), and both collections have partial indexes on them that only contain tournament documents.

`queueId` stays required. A tournament match has no queue and uses a synthetic id (`tournamentQueueId(tournamentId)`, i.e. `tournament:<id>`).

`MatchResult.edits` (`at`, `by`, `previousWinningTeam`, `reason?`) is the audit trail for results that are corrected later. It is schema only so far: nothing writes it.

The results webhook (`RESULTS_WEBHOOK_URL`) gets the `MatchResult` plus `server: 'queue'`. For a queue match the payload has exactly the fields it always had; `resultSource` and the context fields are only added for a tournament match, `edits` never.

## Ratings
All rating writes of a gamemode go through one lock (`RatingLock` in rating.ts, shared per gamemode id):
- `processMatchResult` (a live result) and `recomputeRatings` (full replay) are serialised, so they never interleave. `processMatchResult` skips a match that already has rating rows.
- `recomputeRatings` rebuilds every rating of the gamemode from the stored `MatchResult`s, e.g. after a past result was changed or removed. The replay happens in memory; the rows are only replaced at the end, and reads wait during that swap, so a reader never sees an empty or half-written table.
- `GamemodeService.recomputeRatings` does the same and then refreshes the leaderboard.

## Tournaments
Two layers:
- `src/tournament/` is the pure core (no Discord, no database, no clock): settings in levels (`settings.ts`), capacity (`capacity.ts`), layout planning (`planning.ts`), draft, commands that turn a state and an input into events, `replay`, queries and formatting.
- `src/tournament/service/` is the Discord-facing layer on top of it. It is built in stages; stage 1 (creation, registration, the transition into check-in, cancel) exists.

Rules: one active tournament per gamemode. Kinds are `manual` (an administrator, free name) and `weekly` ("<short name> Weekly #N", the number from the store's counter; the automatic cycle is stage 4). `rated: false` marks a test.

### Structure of the service layer
- `manager.ts` `TournamentManager`: one per bot, created by `QueueBot.initializeTournaments()` after the gamemodes. It owns the ONE `interactionCreate` listener for tournament buttons, the tick timer (every 30 s plus once at startup) and the routing of `/tournament_create`, `/tournament_cancel`, `/tournament_info` (`QueueBot.handleSlashCommand` hands them over). If the layer fails to start, the bot runs without it and alerts (`TOURNAMENTS UNAVAILABLE`).
- `service.ts` `TournamentService`: one per gamemode (channels, council and "one active tournament" are all per gamemode, so is the lock). Creation, cancel, sign-up, the tick, the status message, announcements, DMs.
- `channels.ts`: the permanent channels, `isCouncilMember`, and the per-tournament match category (`createMatchCategory` / `removeMatchCategory`).
- `enrolment.ts`: the sign-up list as a pure reducer (`applyEnrolment`) over the core's `computeCapacity`.
- `meta.ts`: the typed, versioned shape of the store's `meta` (`ServiceMetaV1`, `parseMeta` with migrations).
- `render.ts`: status embed, announcements and every text; `time.ts`: `YYYY-MM-DD HH:mm` in a time zone, Discord timestamps; `slash_commands.ts`: the command definitions; `limits.ts`.

### Channels and the council
Per gamemode, in its category, ensured at startup by name (and never looked up by name afterwards; the ids are in the meta): `<id>-weekly` (everyone reads, only the bot writes), `<id>-weekly-council` (hidden; the bot and whoever is given access), voice `Weekly Lounge` (everyone), voice `Weekly Council` (the overwrites of the council text channel, copied at startup and by every tick). A channel that is deleted is created again by the next tick (`TOURNAMENT CHANNEL RECREATED`). Startup repairs only the `@everyone` and bot overwrites of an existing council channel, so the access an administrator handed out survives restarts.

The council is whoever can view the council text channel, plus administrators, at the moment of the action: `TournamentService.isCouncil(interaction | member | userId)` / `TournamentManager.isCouncil(who, gamemodeId)`. There is no list. Administrators add and remove members (or roles) in the channel's permissions.

### Phases and the tick
`registration` -> `checkin` -> `running` -> `completed` | `cancelled`. The phase and the absolute deadlines (`startAt`, `checkinOpensAt`) are stored; no timer is a source of truth. The tick (`TournamentService.tick`, serialised with every other change of the gamemode's tournament) reads the active tournament from the store and performs what is due, each step idempotent: repair channels -> finish a decided cancellation -> store changed channel ids -> advance the phase -> ensure the status message -> post missing announcements -> sync the store's cached phase -> send due DMs -> render. A step that fails is retried by the next tick (`TOURNAMENT TICK FAILED`). Whatever became due while the bot was down happens in the tick at startup, once.

Sign-up (buttons `Enrol` / `Withdraw`) is open during `registration` and `checkin` until `startAt`; late sign-ups go to the end of the list. Capacity counts complete teams; who is beyond them waits in sign-up order and is promoted automatically; signing up again after a withdrawal goes to the back. `everEnrolled` on an enrolment stays true once the player had a place. Players sign up alone in stage 1; `Enrolment.teamId` and `signUpsOf()` are the seam for premade teams.

Changes with an outside effect store the intent first and then finish idempotently: a cancellation writes `meta.phase = 'cancelled'`, then edits the status message, announces, DMs (at most once), removes the match category and at last closes the record (`tournamentCancelled` event, status `cancelled`); the record is not closed before the cancellation is announced. Announcements are tracked per kind and channel in `meta.announcements` (message id, `null` = skipped, absent = to do).

### Buttons
Custom ids are `t:<tournamentId>:<action>[:<arg>]` (`buttonId()`); the tournament id is the only routing authority. The listener defers ephemerally, works, answers with `editReply` and never throws. Everything is validated server-side at the click: the tournament exists and is active, the phase and the clock allow it, the user is allowed. Buttons of finished tournaments get a polite answer. New actions are added with `TournamentService.registerAction(name, { councilOnly?, run })`.

### Where state lives
Only in the `TournamentStore` (`src/tournament/storage`): `MongoTournamentStore` in production (`init()` at startup), `InMemoryTournamentStore` in tests and for an embedded bot without a store (`QueueBotOptions.tournamentStore`). The service imports no mongoose and has no models. Per tournament the store keeps
- the record: identity, the core `config`, and the cached `status` / `phase` for lists;
- the event log of the core: `replay(record.config, events)` is the tournament; it is also the audit log. Appends are atomic and conditional on the log length;
- `meta`: what the Discord layer needs across restarts, opaque to the store, replaced as a whole under an optimistic `metaVersion`;
- and per gamemode a counter for the weekly number.

Only plain JSON crosses that boundary. The guarantees (atomic append, ordering, unique event ids, optimistic meta, uniqueness of ids / active slugs / weekly numbers, the counter, read-your-writes, isolation, fidelity) are listed in `storage/types.ts` and checked by `tests/tournament/storage_contract.ts`.

Service data (phase, deadlines, enrolments, channel and message ids, announcements, cancellation) is in `meta` (`meta.v = 1`). It is changed only through `TournamentService.mutate(id, change)` (from outside the class: `change(id, change)`, which takes the lock): load, change a copy, `updateMeta`, and on a conflict load again and retry. In-process the per-service lock serialises clicks in arrival order; the optimistic version protects against any other writer. What the service keeps in memory (`active`) is a copy for rendering and routing, never read before a decision. A player is told "enrolled" only after the write resolved.

`record.phase` is a cache of `meta.phase`: every `appendEvents` of the service layer must pass `phase: meta.phase`.

### Seams for the next stages
- Stage 2 (running the event): `TournamentService.onStartDue()` is called by every tick once `startAt` has passed in `checkin`; it is where check-in closes, the teams are drafted, the layout is frozen and `meta.phase` becomes `running`. Check-in buttons are `registerAction('checkin', ...)`; their state goes into the enrolments or a new optional meta key. Match channels go under `ensureMatchCategory(tournamentId)` (id in `meta.channels.matchCategoryId`, removed on cancel). A further tick step for the encounter runner belongs after `advancePhase` in `tickSteps()`. At the start, enrolled players may be in a queue or in a queue match (signing up does not touch the queues): take them out of the queues and decide what happens to those in a match.
- Stage 3 (council): `registerAction(name, { councilOnly: true, run })` and `isCouncil`; `applyEnrolment` already has `remove` / `reinstate` for council decisions; the council voice channel exists.
- Stage 4 (weekly cycle, votes, premade teams): `create({ kind: 'weekly', startAt, createdBy })`; "currently enrolled" is `status === 'enrolled'`, "was enrolled" is `everEnrolled`; premade teams set `Enrolment.teamId` and extend `signUpsOf()`.
- Extending the meta: a new optional top-level key needs no version bump (`parseMeta` keeps unknown keys); a change of shape is `v + 1` with a migration in `MIGRATIONS` (`meta.ts`). A tournament whose meta is newer than the bot is left alone (`TOURNAMENT NOT LOADED`).
