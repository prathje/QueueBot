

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

Setting a match up ends with the message that has the Ready button. If Discord refuses it, it is sent again after 1 s and 3 s; if that fails too, `initialize()` rejects and the owner rolls the match back (nobody is penalised). The time to ready up starts when the message exists, and the "Match Found" DMs go out after that.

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
1. `onMatchResult(matchResult)`: completed matches only, and only if the `MatchResult` was stored. The gamemode uses it to update ratings and leaderboard. Not called with `resultNeedsAcceptance`, see "Tournament context".
2. `onMatchEnd(event)`: exactly once per match when it reaches `completed` or `cancelled`, whatever the reason. `event.reason` is one of `votes`, `forced_result`, `ready_timeout`, `vote_timeout`, `cancel_vote`, `force_cancel`; a completed match also carries `winningTeam`, `resultSource` and `resultSaved`. It is not awaited.
3. `onMatchClose(matchId)`: exactly once, when the match is closed (players released, channels deleted).
4. `onPlayersJoinQueue(playerIds, queueId)`: after the close, for the players who asked to auto-join. Without this callback the auto-join button is not shown.

Besides the players' votes there are two ways to end a match from the outside:
- `forceResult(winningTeam, reason?, by?)`: sets the winner while the match is in `ready_up`, `map_selection` or `in_progress` (returns false otherwise). From there on it is an ordinary completed match (result stored, ratings updated, closed after `closeDelayMs`).
- `forceCancel(reason?)`: cancels the match and closes it right away. A match that is already decided keeps its outcome and is only closed early. If the end of the match is still being reported (result being saved, `onMatchResult` running), that is finished first, in the callback order above; the returned promise resolves once the match is closed.

Administrators reach both through slash commands that work in any channel: `/match_force_result match:<id> team:<Red|Blue> [reason]` and `/match_cancel match:<id> [reason]`. The id is the 8 characters of the match channel name (`match-xxxxxxxx`) or the full id; the match is looked up among the live matches of all gamemodes, and a match that is unknown or already decided is refused.

What is stored on the `Match` document when it ends, and kept when the state moves on to `closed`:
- `outcome`: `completed` | `cancelled` (null while undecided)
- `winningTeam`: 1 | 2 (completed matches only)
- `resultSource`: `votes` | `forced` (completed matches only)

A completed match additionally gets a `MatchResult` document (the input of the ratings), which also carries the `resultSource`. If saving it fails, the match still counts as completed, but there is no rating update and no webhook call (`resultSaved: false` in `onMatchEnd`). A tournament match hands the unsaved result over (`onResultNotStored`): the bridge saves it when the result is settled.

The results webhook (`results_webhook.ts`) is called right after the result is stored and nobody waits for it; a request is given up after 5 s.

`Queue.checkForMatch` leaves out who is in a match or kept out by a tournament, and looks again right before and right after it marks the chosen players (choosing them takes a while): if one was taken meanwhile, the match is dropped and the others keep their places.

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

`MatchResult.edits` (`at`, `by`, `previousWinningTeam`, `reason?`) is the audit trail for results that are corrected later. `TournamentBridge.correctResults` writes it when the council changes a tournament result.

The results webhook (`RESULTS_WEBHOOK_URL`) gets the `MatchResult` plus `server: 'queue'` (`'tournament'` for a tournament match). For a queue match the payload has exactly the fields it always had; `resultSource`, the context fields and `rated: false` (unrated tournaments only) are only added for a tournament match, `edits` never.

`/export_matches` has the columns `rated` and `tournamentId`; `/export_players` leaves unrated results out.

`MatchResult.rated` exists only as `false`: on the results of an unrated tournament (a test event), and on tournament results that are not accepted (yet), see `acceptance` below; absent means rated, so queue results are stored exactly as before. Everything that reads results for ratings filters with `{ rated: { $ne: false } }` (`RATED_ONLY` in rating.ts): the live update returns early, `recomputeRatings`, the tier list and the win counts skip them. Matchmaking's recent-map lookup goes by `queueId`, which a tournament match never shares with a queue.

What a tournament needs from `MatchHandler` beyond a queue match are options and config, not a subclass: `onReadyTimeout` / `onVoteTimeout: 'wait'` (the match stays open and `onStalled` fires once instead of a cancel), `allowCancelVote: false`, `display` (title, channel names, team names), `extraAccess` + `setExtraAccess()` (the council in the text channel and both voice channels; a channel whose permissions could not be written is written by the next call), `rated`, `notifyPlayers: false` (the tournament sends its own DM), `retirePlayer(id)` (a player left while the game is played: a vote they cast stands, they cast no other, and the majority is still counted over all players of the match), and `resultNeedsAcceptance`: the result is stored with `rated: false, acceptance: 'pending'` and goes neither to the ratings nor to the webhook until its owner decides.

## Ratings
All rating writes of a gamemode go through one lock (`RatingLock` in rating.ts, shared per gamemode id):
- `processMatchResult` (a live result) and `recomputeRatings` (full replay) are serialised, so they never interleave. `processMatchResult` skips a match that already has rating rows.
- `recomputeRatings` rebuilds every rating of the gamemode from the stored `MatchResult`s, e.g. after a past result was changed or removed. The replay happens in memory; the rows are only replaced at the end, and reads wait during that swap, so a reader never sees an empty or half-written table.
- `GamemodeService.recomputeRatings` does the same and then refreshes the leaderboard.

## Tournaments
Two layers:
- `src/tournament/` is the pure core (no Discord, no database, no clock): settings in levels (`settings.ts`), capacity (`capacity.ts`), layout planning (`planning.ts`), draft, commands that turn a state and an input into events, `replay`, queries and formatting.
- `src/tournament/service/` is the Discord-facing layer on top of it. It is built in stages; stage 1 (creation, registration, the transition into check-in, cancel), stage 2 (check-in, the draft, running the encounters, results, withdrawal, completion, restart recovery), stage 3 (the council's tools, voice moves) and stage 4 (the weekly cycle, premade teams, map vote, council election) exist.

Rules: one active tournament per gamemode. Kinds are `manual` (an administrator, free name) and `weekly` ("<short name> Weekly #N", the number from the store's counter; made by the weekly cycle only). `rated: false` marks a test.

### Structure of the service layer
- `manager.ts` `TournamentManager`: one per bot, created by `QueueBot.initializeTournaments()` after the gamemodes. It owns the ONE `interactionCreate` listener for tournament buttons, select menus and forms, the `voiceStateUpdate` listener, the tick timer (every 30 s plus once at startup; every 5 minutes while no gamemode has an active tournament, or only ones whose check-in is far away and which nobody changed for 10 minutes: `TournamentService.wantsFrequentTicks`) and the routing of `/tournament_create`, `/tournament_cancel`, `/tournament_info`, `/tournament_start_now`, `/tournament_log`, `/tournament_undo` (`QueueBot.handleSlashCommand` hands them over). If the layer fails to start, the bot runs without it and alerts (`TOURNAMENTS UNAVAILABLE`).
- `service.ts` `TournamentService`: one per gamemode (channels, council and "one active tournament" are all per gamemode, so is the lock). Creation, cancel, sign-up, the tick, the status message, announcements, DMs.
- `channels.ts`: the permanent channels, `isCouncilMember`, and the per-tournament match category (`createMatchCategory` / `removeMatchCategory`).
- `enrolment.ts`: the sign-up list as a pure reducer (`applyEnrolment`) over the core's `computeCapacity`.
- `meta.ts`: the typed, versioned shape of the store's `meta` (`ServiceMetaV1`, `parseMeta` with migrations).
- `runner.ts` `TournamentRunner`: the encounter runner (one live match per due game, outcomes into the log, forfeits, withdrawal); `core_log.ts`: `appendToLog` / `EventBatch`, THE way the core's log is extended; `running.ts`: the pure helpers of a run (closing check-in, the draft, names, map pool, run settings); `ports.ts`: `TournamentPorts`, what a run needs from the queue side (implemented by `src/services/tournament_bridge.ts`); `lock.ts`: the per-gamemode lock.
- `council.ts` `CouncilDesk`: console, menus, audit posts, council membership; `council_screens.ts`: every menu and confirm step as a pure function of the tournament and the path of picks (`screenOf`); `council_render.ts`: console, audit texts, the log; `voice.ts` `VoiceMover`; `ids.ts`: custom ids.
- `render.ts`: status embed, announcements and every text (`renderOverview` is the running overview as text; with `withImages` the lists and tables are left out); `time.ts`: `YYYY-MM-DD HH:mm` in a time zone, Discord timestamps; `slash_commands.ts`: the command definitions; `limits.ts`.

- `weekly.ts` (pure: times, counting, the decision), `cycle_data.ts` (what is stored per gamemode), `weekly_cycle.ts` `WeeklyCycle`, `weekly_render.ts`: the weekly cycle.
- `player_desk.ts` `PlayerDesk` and `player_render.ts`: what players decide before the start; the rules are the pure `teams.ts`, `map_vote.ts` and `election.ts`. `effects.ts`: what the council can do about it, each effect with its inverse; `undo.ts`: taking back any decision that is stored in the meta; `start_times.ts`: moving the start. `seats.ts`: the access of elected council members.
- `restore_block.ts`: the queue block of running tournaments at the start of the bot, see "The queue block".
- `images.ts`: the pictures of the status message as `ImageSet`s (inputs, change key, `render()`), drawn through the port `TournamentImageRenderer` (default node-canvas; `QueueBotOptions.tournamentImages` replaces it); `status_message.ts` `StatusMessage`: the edits and uploads of the status message; `timeout.ts`: bounded waiting.

### The status message
One embed with buttons plus pictures: the sign-ups and (from the minimum number of teams on) the planned bracket before the start, the bracket with standings from the start on. A cancelled tournament has none. With pictures the text keeps the live timestamps, counts, match links and what to do next; when nothing can be drawn or uploaded the full text stands alone, until the next change. Every time in a picture comes from `buildTimeLabels()` (zone always, date in header and footer).

Text is edited at most every 750 ms. A picture is uploaded only when its key changes (what it shows, without the "Updated" time, the players' nicknames and estimates; the expected end counts once it is 10 minutes off): 2 s after the first change, at least 5 s after the previous upload, at most 6 uploads in any 2 minutes. Only a change of phase skips the wait. Drawing runs outside the lock and does not hold up the text. What is shown is only believed after the edit succeeded; a failed text is repeated by the next tick, an edit that finds the message gone (10008/10003) makes the tick post a new one. Refresh forces an edit (at most one per 5 s) and says when it failed.

### Channels and the council
Per gamemode, in its category, ensured at startup by the ids in the meta of the newest stored tournament (whatever its status; so a channel can be renamed), and by name only when there is no such channel (a channel renamed before the first tournament ever is therefore created again): `<id>-weekly` (everyone reads, only the bot writes), `<id>-weekly-council` (hidden; the bot and whoever is given access), voice `Weekly Lounge` (everyone), voice `Weekly Council` (the overwrites of the council text channel, copied at startup and by every tick). A channel that is deleted is created again by the next tick (`TOURNAMENT CHANNEL RECREATED`). Startup and every tick repair only the `@everyone` (`TOURNAMENT COUNCIL CHANNEL WAS OPEN TO EVERYONE`) and bot overwrites of an existing council channel, so the access an administrator handed out survives restarts. The overwrites of members and roles on the lounge survive too: who is banned there stays banned.

The council is whoever has access to the council text channel through an overwrite of their own or of one of their roles, plus administrators, at the moment of the action; what `@everyone` may see never counts, and a check by user id asks Discord instead of the cache: `TournamentService.isCouncil(interaction | member | userId)` / `TournamentManager.isCouncil(who, gamemodeId)`. There is no list. Administrators add and remove members (or roles) in the channel's permissions.

### Phases and the tick
`registration` -> `checkin` -> `running` -> `completed` | `cancelled`. The phase and the absolute deadlines (`startAt`, `checkinOpensAt`) are stored; no timer is a source of truth. The tick (`TournamentService.tick`, serialised with every other change of the gamemode's tournament) reads the active tournament from the store and performs what is due, each step idempotent: repair channels -> finish a decided cancellation -> store changed channel ids -> advance the phase -> ensure the status message -> post missing announcements -> sync the store's cached phase -> send due DMs -> render. Every step stands on its own: one that fails does not stop the others and is retried by the next tick (`TOURNAMENT TICK FAILED`; `TOURNAMENT CHANNEL PROBLEM` for channels). The same holds for the steps of a cancellation, a completion and the runner (one encounter that cannot get its match does not stop the others). Whatever became due while the bot was down happens in the tick at startup, once.

Sign-up (buttons `Enrol` / `Withdraw`) is open during `registration` and `checkin` until `startAt`; late sign-ups go to the end of the list. Capacity counts complete teams; who is beyond them waits in sign-up order and is promoted automatically; signing up again after a withdrawal goes to the back. `everEnrolled` on an enrolment stays true once the player had a place. Places are per player, also for premade teams.

Changes with an outside effect store the intent first and then finish idempotently: a cancellation writes `meta.phase = 'cancelled'`, then edits the status message, announces, DMs (at most once), removes the match category and at last closes the record (`tournamentCancelled` event, status `cancelled`); the record is not closed before the status message shows it and it is announced (what Discord refuses five times is given up with an alert). Announcements are tracked per kind and channel in `meta.announcements` (message id, `null` = skipped, absent = to do). An id that cannot be stored is kept in memory and stored later, the post is not repeated. Calls to sign up or check in are only posted before the start.

### Running a tournament (stage 2)
**Check-in.** In `checkin` the status message has `Check in` / `Undo check-in`; the flag is `Enrolment.checkedInAt`. Only the clicker's own id is ever used, and only before `startAt`. Signed-up players get one DM when check-in opens (`meta.checkinNotified`). `/tournament_start_now [minutes]` (administrators) opens check-in at once and moves the start (1 to 120 minutes from now), for trial runs; every change is told by DM.

**A downtime during check-in** (`postponeStart`). `meta.checkin` records when check-in really opened, when the bot was last there (written once a minute; more than 2 minutes without it is time the bot was away) and so how much check-in time the players had. If at the start that is less than `settings.extra.minCheckinMinutes` (default 10; less if less was planned, or an administrator chose a shorter time with `/tournament_start_now`), the start moves to now + that many minutes, rounded up to full five minutes: posted in the weekly and LFG channels without a ping, one DM each, check-ins are kept. At most twice, then it starts (or is cancelled) with who is there. Only the clock of the bot counts, no player can cause it.

**The start** (`onStartDue`, in the tick, under the lock): `closeCheckIn` splits the active enrolments into admitted (checked in, complete teams in list order, list and waitlist alike), standby (the rest of the checked-in) and dropped (no-show `missedCheckIn`, recorded only). Who checked in but left the server is dropped too (no-show `other`): Discord is asked for each of them, and only its error 10007 counts, never a failed lookup. Fewer than `minTeams` teams: cancelled by `system` through the normal cancellation path. Otherwise ONE append: the no-shows, `teamsFinalised` (teams from `buildTeams`: the core's `draftTeams`, 'fair' by the gamemode rating ordinal or 'random', deterministic from `config.seed`, named after the players), `layoutFrozen`, the first `roundPaired`; then `meta.phase = 'running'` with `meta.run`. The log is the witness: if the phase change is lost, the next tick sees `state.layout` and only changes the phase. Premade teams (stage 4) go into `buildTeams`.

**The queue block.** `TournamentPorts.syncQueueBlock(tournament, queueBlockedOf(state))` at the start and in every step: who still has something to play or to wait for is taken out of all queues and refused at Join (`PlayerService` tournament block, in memory). During the main stage that is every player of a team still in and the standby players; during the final only the finalists. Everybody else is released, and blocked again if the council reopens the main stage. Who is in a queue match at that moment finishes it: their encounter waits as long as it takes, without a no-show, and the council is told. The start of the bot restores the block before the queues come up (`restoreQueueBlocks`, from the logs), and lifts it again if the tournament layer of the gamemode does not come up. A tournament match sets `currentMatch` like a queue match.

**The runner** (`TournamentRunner.step`, called by the tick for a running tournament and "kicked" at once when a match ends or closes): asks the core for `activeEncounters(state, now)` (which honours breaks) and makes each have exactly one live match for its current game. Matches are in memory only (`live`), a means to get results; the log says what is due. A match is created through `TournamentPorts.createMatch` (the bridge builds a `MatchHandler` in the tournament's match category: team A is Red, team B Blue, names from `matchNamesOf`, map pool from `mapPoolFor`, map selection from the settings (a new tournament inherits the map selection of the gamemode's queue of the same team size), ready timeout `readyTimeoutSeconds` (default 300), no cancel vote, no auto-join, no queue penalties, council access from the council channel's overwrites, refreshed every step). A match the log no longer wants (encounter decided, team changed, channel deleted) is force-cancelled; a game that is being played is not, only because a player of a team was replaced. A player who is still in another match makes the encounter wait; after the time of a ready-up they count as not ready. Each round and the final is announced once in the weekly channel (`meta.run.announced`), each player gets the match link by DM, once per game even if it starts again.

**A match that cannot be created** leaves nothing behind and calls nothing back (the bridge holds the callbacks of the handler back until it is set up). The next attempt for that encounter waits 30 s, then 1, 2 and 5 minutes; the council and the administrators are told about the first failure only. A category holds 50 channels and a match has 3: when the match category is full, another one is created (`meta.channels.extraMatchCategoryIds`), and all are removed at the end. A category whose id could not be stored is remembered and used the next time. `maxParallelEncounters` limits the matches at a time.

**Results, exactly once.** A match that ends puts its outcome into the runner's queue; a step turns it into `reportGame(..., matchId)` + `advance` through `appendToLog` (optimistic, reload-and-retry). The outcome is only dropped once the append succeeded; a report that arrived although the reply was lost repeats as nothing because the game carries the match id. `startGame` is deliberately not used (a match recreated after a restart has another id). A forced result (`/match_force_result`, which finds tournament matches too) is reported with the administrator's user id as actor, role council. `/match_cancel` on a tournament match just makes the runner start the game again. At startup `recover()` reports stored `MatchResult`s of the tournament that are missing in the log (the process died in between).

**The log decides whether a result counts.** A tournament `MatchResult` is stored with `acceptance: 'pending'` and `rated: false`. After the append the runner settles it (`TournamentPorts.settleResult`): `accepted` (`rated: false` is removed in a rated tournament, then ratings and webhook follow in the background) or `refused` with `refusedReason` (never rated, never offered to the log again, also not when the council reverts something). A crash leaves it pending, so unrated; the next start settles it. The mark is written before the ratings, and the start of the bot computes the ratings from the results anyway, so a crash in between loses nothing. Before a tournament is closed every result is settled.

**Timeouts.** Ready-up: a no-show (`missedReadyUp`) per late player and `forfeitEncounter` by A, B or both, posted to the council channel; never a queue penalty. During the main stage each late player is then replaced by the next standby player for the rest of the tournament; without one the team is withdrawn once its present players have missed `settings.extra.maxMissedReadyUps` (default 2) ready-ups. Neither applies to a player who was held up in another match (its other players could cause that by not voting): that costs the encounter only. These are ordinary core events, so each can be reverted (their posts have an Undo button). With `settings.extra.onReadyTimeout: 'council'` the match waits and the council is alerted instead. No result after map time + `settings.extra.voteGraceMinutes` (default 5): the match stays open, the council is alerted with a link and the votes, and reminded every 10 minutes, at most 6 times; the council decides on the console.

**What the council hears.** Every result with the votes and how long the game took; a game shorter than `settings.extra.suspiciousGameMinutes` (default 3, 0 = never) is flagged. Every withdrawal with the votes and the running time at that moment, every substitution, no-show and forfeit.

**Withdrawal.** `Withdraw` asks for confirmation (an ephemeral button). With a standby player during the main stage: `substitutePlayer(out, in: standby[0])`. If the match has not begun (ready-up, map bans) it starts again with the new player. If the game is being played it goes on and is decided by the players who started it (`retirePlayer`); the substitute plays from the next game on. Otherwise one player leaving could void a game the team is losing. The majority is still more than half of ALL players of the match, so leaving never makes a result easier; it can make one impossible (`canStillBeDecided`). Then nothing is decided automatically: the council is told at once in the post about the withdrawal, and the time limit and its reminders apply. Without a standby player, and always in the final, `withdrawPlayer` + `withdrawTeam` (the core forfeits the open encounter). A standby player just leaves. A `midEventDrop` no-show, except for somebody who has nothing left to play: they are told that there is nothing to withdraw from.

**Completion and cancel.** When `getPhase(state)` is `completed`: `meta.phase = 'completed'`, then (idempotent, repeated by the tick until through) final status message, ranking in the weekly, results and LFG channel without pings, DMs once, queue block released, match category removed once the last match has closed, record closed. A cancel while running additionally force-cancels the live matches.

**Restart.** Nothing but the store is needed: the startup reset cancels all matches, the first tick's `step` recreates a match for every due game (the same game, never a decided one), re-attaches the status message; breaks run by the stored `scheduledStart`.

**The lock.** `ServiceLock` is not reentrant and says so: a `runExclusive` from inside it rejects with `LockReentryError` instead of hanging. Code inside the lock uses the inner methods (`mutate`, `ensureCategoryLocked`, `runTick`, `play`); work that outlives the locked section (a match, background DMs via `dmLater`, the kick) is started with `lock.detached()`. It is first come, first served (unlike `utils/mutex`), and a click takes its place before it is acknowledged (`TournamentService.arrive`), so clicks count in the order they arrive. The shutdown waits for clicks and commands in progress, at most 10 s. No DM loop is awaited under the lock. Gamemodes tick independently.

### The council's tools (stage 3)
**Console.** One message per tournament in the council channel (`meta.council.consoleMessageId`; found again after a restart, posted again when deleted, edited only when it changes). Its buttons open menus only the clicker sees: `Matches & results`, `Players & teams`, `Settings`, `Maps & election`, `Pause` / `Resume`, `Postpone the start`, `Warnings`, `Log`, `Cancel the tournament`.

**A menu** (`Flow`) is a path of picks in memory, bound to one person and one tournament, valid for 15 minutes and gone after a restart (its buttons then say so); at most 10 per person. Custom ids are `t:<tournamentId>:cf:<token>:<step>:<revision>`; council membership is checked at every step, only offered options are accepted, and only the newest state of the menu. Whoever loses the council while their decision waits for the lock decides nothing: membership is checked again under the lock (the same holds for closing the weekly poll). A form must be the first answer to a click, so `modalFor` works from memory; everything is checked when it is sent. Nothing changes before the confirm step.

**Confirming** computes the same screen again from the tournament as it is under the lock and compares the `fingerprint` with what was shown. Different: nothing is changed, and the answer names whose decision was faster. So a double click or two members deciding the same thing make one decision. An append whose answer was lost is looked up in the log before anything is reported. Afterwards `runTick` / the runner's `step` bring the matches in line.

A decision is one of four kinds (`Execution`):
- `log`: events of the core with `{ actor: <user id>, role: 'council' }`. Events that belong together (`playerWithdrawn` + `teamWithdrawn` + `noShowRecorded`) carry the same `group`, the id of the leading event: that is the id of the decision, and they are undone together.
- `meta`: what the core does not know (before the start: removing players, moving the start) is a `CouncilAction` `mN` in `meta.council.actions`. `takeBack` in `undo.ts` works out what applies from *all decisions still standing*, not from the state before the one that is undone. So two moves of the start, or a removal and a re-admission, can be undone in either order, and a premade team gets its members and its captain back. A check-in belongs to one start time: moving back to registration clears them, undoing that brings them back.
- `force`: the result of a live match, through `LiveMatch.forceResult`, not under the lock. The match is the judge of who is first; the result reaches the log like any other. The reason goes into the log only (`noteForced`), never to the match, which would tell its players. A public note is posted; what the bot posts from typed text pings nobody.
- `restart`, `cancel`.

`meta.settings` mirrors `state.settings` for what is drawn from the record alone; the tick repairs it from the log.

**Audit posts** are derived: `CouncilDesk.sync` compares the decisions in the log and the meta with `meta.council.posts` after every decision and with every tick, posts what is missing, and marks what was undone. It runs outside the lock. A request to Discord that does not come back is given up after 60 s and tried again. A post that fails is tried again until it is there; a post that was deleted is not posted again, `/tournament_log` and `/tournament_undo event:<id>` (council and administrators) do not need it. The posts about automatic decisions come from the runner (`tellCouncil(..., undo)`); no-shows that are only recorded (`onReadyTimeout: 'council'`) have an Undo, too.

**Undo** is a decision of its own (`eventReverted` / an action `undo`) and can be undone. It restores the state as if the decision had not been made. It cannot unplay: games that were played meanwhile count, rounds that were paired stay, only later pairings and the standings follow. A final whose teams are no longer the top two stands and raises a warning (`getWarnings`); one that has not started is paired again. The confirm step shows these effects. Not undoable: starting a game again (a new match is a new match); a result the players voted for is overridden, not undone; decisions from before the start once the tournament runs. The refusal names the alternative: a player who was removed before the start is brought in with `Players & teams` → `Standby players` (event `standbyAdded`), as long as standby players are used.
- A forced result that is undone opens the game again with a new match, unless a later game of the encounter exists; then it is overridden instead.
- A cancellation that is undone (also the automatic one for too few teams) goes on where it was, as long as no other tournament is active: match category, matches and queue blocks are made anew, players and the weekly channel are told. The matches that ran at the cancel are played from the start. Before the start there are at least 10 minutes to check in.
- A tournament that is over is opened again when a changed result makes it so; otherwise it completes again at once with a corrected ranking (posted, no second DM). While another tournament is active, only changes that leave it completed are possible.
- A substitute who left or was removed since does not come back when an earlier substitution is undone.
- A cancellation first stores the results of games that are decided already, so that undoing it finds them; it is refused while a result cannot be stored, and when the last game of the final was just decided.
- DMs, posts and pings that went out stay; a correcting one follows where players are affected.

**Decisions about a tournament that is over** have consequences outside the log: results, ratings, the corrected ranking, reopening. So that a crash or a failure in between loses none of them:
- one that stays over is noted *before* the append in the document of the gamemode (`CycleData.followUps`: tournament and length of the log). Every tick, also the first after a start and also while another tournament is active, works through the notes (`followUp`) and removes one only when all of it is done. A ranking the channel keeps refusing is given up after 5 attempts.
- one that is open again gets the cached phase `reopened` with the append; `finishReopening` brings the meta after it, before anything else is done with the tournament.

**Ratings.** At the end of every step `TournamentPorts.correctResults` compares the stored `MatchResult`s with the log: a changed winner, a result that was taken back (`acceptance: 'refused'`, `refusedReason: 'taken back by the council'`) or is back, each with an `edits` entry. If one of them is rated, the ratings are computed again from all results, in the background. Unrated tournaments never cause that. The bridge remembers that the ratings are outdated from before the first changed result until a computation succeeded, and tries again with every tick (`refreshRatings`); `RATINGS NOT UPDATED` is alerted once. After a crash the start of the bot does it. A live result whose rating update failed, or that arrives after a later one, is handled the same way. So the ratings are always those of a full computation from the results the log accepts.

**The public** sees `Paused by the council` and up to three lines about council decisions in the status message, without names of council members or reasons; the optional public note of the form is added.

**Membership.** Each tick compares who has access to the council channel with `meta.council.members` and posts who was added or removed; by whom only if the bot has View Audit Log. Roles are reported as roles.

### The weekly cycle (stage 4)
Per gamemode, `tournament.weekly` in its config, off by default. Exactly one poll is current (`CycleData.poll`), and it always ends in one of: `decided` (its tournament exists), `skipped`, `off`. `WeeklyCycle.step` runs in every tick after the steps of the tournament and does what is due from what is stored, so a restart needs nothing special:
- **Open** when there is no current poll and no active weekly: after a final, a cancellation, a skipped week, or when the weekly is switched on. A poll is open for at least 12 hours; if the next close is nearer, it closes a week later.
- **Decide** after the close (plus `lockDelayMinutes`): the time with the most voters among those still ahead, the earliest where equal. Who left the server does not count. Not enough for `minTeams`: skipped, with a post. While another tournament is active the decision waits, with a post, and the votes are kept.
- **Create**: the id of the tournament is fixed when the poll opens, so a poll leads to one tournament however often the bot dies. The number is read, the tournament created, then the number used up; a number that is taken already is skipped. So only a weekly that exists uses one.
- **Council**: closes a poll early (decided 10 minutes later, so that another member can undo it, under the post or on the message of the poll in the council channel); with too few votes it goes on to its regular end. After the decision the way back is cancelling the tournament; the next poll opens then.

### What the players decide before the start (stage 4)
Three buttons on the status message open a panel only the player sees. Settings (`settings.extra`, base level, also on the console until the start): `premadeTeams`, `mapVoting`, `mapPoolSize` (5), `councilElection`, `councilSeats` (3). Everything closes at `startAt`, checked under the lock, not by the tick.

**Premade teams** (`teams.ts`, `meta.premade`). A team is a name, a captain and open invitations; membership is `Enrolment.teamId`. Invitations go to members who can see the weekly channel; accepting signs up if there is a place. Limits per player and tournament: 5 teams made, 10 invitations sent, 5 DMs received about invitations; a declined invitation is final for that captain. At the start a team stays together if `teamSize` of its members checked in and have a place; everybody else is drafted.
- *Places*: with `maxTeams` they go by sign-up order, so a team is no way past the waitlist. When the players do not divide into teams, the last player *without a complete team* is left over (`placesOf`).
- *Seeding*: all teams are in one list, by the summed rating of their players, premade or drafted. A strong premade team is a high seed and gets no other advantage or handicap. With the random draft the seeds are drawn.

**Maps** (`map_vote.ts`, `meta.mapVote`). One proposal per player, from all maps of the gamemode; votes for any number of proposals. At the start the first `mapPoolSize` by votes (then by age) are frozen in `meta.run.mapPool`; with fewer than 3 the pool of the queue is played. Votes of players who withdrew count, those of removed players and of accounts that left the server do not.

**Election** (`election.ts`, `meta.election`). One vote each, counted at the start among voters and candidates who checked in and are still in the server; a candidate needs a vote of somebody else. `seats.ts` then gives the winners an overwrite (View Channel) on the council channel, which makes them council members like any other. `CycleData.seats` remembers the overwrites of the bot, stored before they are written. They last until the next election that elects somebody; a seat ends earlier when its holder withdraws from the running tournament, leaves the server (looked up every 5 minutes) or is taken out by the council. Whoever has access already is not remembered and never loses it; an overwrite an administrator changed is theirs from then on, one they deleted is not put back for this election.

### Voice moves
Setting `autoMoveVoice` (default on; every level, `Settings` on the console). When the voice channels of a match are ready, its players who are in the lounge are moved to their team; who joins the lounge later is moved at once (`voiceStateUpdate`), and the tick catches what was missed. Before the channels are deleted (`onVoiceClosing`, bounded to 15 s) the players in them are moved back. If the encounter goes on at once (best of N, a game started again), the voice channels are kept for the next match and nobody moves; if it does not follow within 60 s they are released, and a match that could not be created leaves them kept for the next attempt. Switched off, the bot moves nobody at all, also not out of channels that were kept before.

Checked before each move: only players of that match, into it only out of the lounge, back only out of its own channels and only into a lounge the player may join. At most 3 moves into a match per player, so joining and leaving the lounge causes no more. Everybody else (council, spectators) is never moved. A failed move is told to the council once per tournament and never affects a match. After a crash the startup reset deletes the old match channels without moving anybody: who was in them has to join the lounge again.

### Permissions and intents
Intents: Guilds, GuildMessages, GuildVoiceStates, MessageContent (only the last is privileged; stage 3 needs no new one). Permissions of the bot, server-wide:
- View Channels, Send Messages, Embed Links, Attach Files, Read Message History, Manage Messages
- Manage Channels, Manage Roles (Discord's name for setting channel permissions)
- Connect, Speak, Move Members (Speak because a bot can only grant in a channel what it has itself)
- Create Public Threads, Create Private Threads (denied to players in read-only channels, so it must have them)
- optional: View Audit Log (who changed the council), Mention Everyone (to ping roles that are not mentionable)

Without Move Members everything but the voice moves works; the council is told once per tournament.

### Buttons
Custom ids are `t:<tournamentId>:<action>[:<arg>]` (`buttonId()`); the tournament id is the only routing authority. The listener defers ephemerally, works, answers with `editReply` and never throws. Everything is validated server-side at the click: the tournament exists and is active, the phase and the clock allow it, the user is allowed. Buttons of finished tournaments get a polite answer; so do buttons and commands while the tournament layer is starting (`QueueBot.tournamentLayer`). New actions are added with `TournamentService.registerAction(name, { councilOnly?, run, whenOver?, anyComponent? })` (`whenOver`: also for a tournament that is over; `anyComponent`: also from menus and forms).

### Where state lives
Only in the `TournamentStore` (`src/tournament/storage`): `MongoTournamentStore` in production (`init()` at startup), `InMemoryTournamentStore` in tests and for an embedded bot without a store (`QueueBotOptions.tournamentStore`). The service imports no mongoose and has no models. Per tournament the store keeps
- the record: identity, the core `config`, and the cached `status` / `phase` for lists;
- the event log of the core: `replay(record.config, events)` is the tournament; it is also the audit log. Appends are atomic and conditional on the log length;
- `meta`: what the Discord layer needs across restarts, opaque to the store, replaced as a whole under an optimistic `metaVersion`;
- and per gamemode a counter for the weekly number and one versioned document (`loadGamemodeData` / `saveGamemodeData`): the current poll and the seats of the council.

Only plain JSON crosses that boundary. The guarantees (atomic append, ordering, unique event ids, optimistic meta, uniqueness of ids / active slugs / weekly numbers, the counter, read-your-writes, isolation, fidelity) are listed in `storage/types.ts` and checked by `tests/tournament/storage_contract.ts`.

Service data (phase, deadlines, enrolments, channel and message ids, announcements, cancellation) is in `meta` (`meta.v = 1`). It is changed only through `TournamentService.mutate(id, change)` (from outside the class: `change(id, change)`, which takes the lock): load, change a copy, `updateMeta`, and on a conflict load again and retry. In-process the per-service lock serialises clicks in arrival order; the optimistic version protects against any other writer. What the service keeps in memory (`active`) is a copy for rendering and routing, never read before a decision. A player is told "enrolled" only after the write resolved.

`record.phase` is a cache of `meta.phase`: every `appendEvents` of the service layer must pass `phase: meta.phase`.

### Seams for the next stages
- A vote on the team size (not built): the poll carries `teamSize` and `minTeams` from its opening (`Poll`), `decidePoll` counts the players needed from them, and the weekly tournament is created with them. A vote would be a second menu on the poll whose winner replaces `Poll.teamSize` before `decidePoll` runs. To settle first: which of the two votes goes first when a time has enough players for one size only.
- Optional score entry is not built (winner only): it would be a second step on the match result feeding `reportGame`'s score.
- Another decision for the players before the start: a pure module like `map_vote.ts` with an optional key in the meta, actions in `PlayerDesk`, a panel in `player_render.ts`, and for the council a `CouncilEffect` with its inverse (audit post and undo follow).
- Extending the meta: a new optional top-level key needs no version bump (`parseMeta` keeps unknown keys); a change of shape is `v + 1` with a migration in `MIGRATIONS` (`meta.ts`). A tournament whose meta is newer than the bot is left alone (`TOURNAMENT NOT LOADED`).
