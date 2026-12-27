# Queue Bot

A Discord bot that integrates matchmaking queues into Discord channels written in TypeScript.
This project runs on Node.js and uses MongoDB for persistent storage. The discord library used is [discord.js](https://discord.js.org/).

## Features

- **Player Management**: Tracks players using Discord IDs with queue and match states
- **Gamemode Support**: Multiple gamemodes with dedicated Discord categories
- **Queue System**: Interactive Discord channels with join/leave buttons
- **Matchmaking**: Automatic match creation when enough players join
- **Match Flow**: Complete match lifecycle from ready-up to result voting
- **Voice Channels**: Automatic team voice channel creation
- **Startup Reset**: Automatically cancels all matches and clears player states on restart
- **Reasons reach the players**: `/match_force_result` posts the reason in the match channel, `/match_cancel` sends it by DM and tells the administrator whom it did not reach (reasons: up to 300 characters, map names: up to 64)
- **Database**: MongoDB integration for persistent state management
- **Tournaments**: created by administrators, or every week by a poll; with premade teams, a map vote and an elected council

## Setup

1. Copy the environment file:
   ```bash
   cp .env.example .env
   ```

2. Configure your Discord bot token and server ID in `.env`:
   ```
   DISCORD_TOKEN=your_discord_bot_token_here
   GUILD_ID=your_discord_server_id_here
   MONGODB_URI=mongodb://localhost:27017/teeworlds-league
   ```

3. Install dependencies:
   ```bash
   npm install
   ```

4. Build the project:
   ```bash
   npm run build
   ```

5. Start the bot:
   ```bash
   npm start
   ```

For development:
```bash
npm run dev
```

## Architecture

- **index.ts**: Main bot initialization and gamemode setup
- **gamemode.ts**: Discord category and queue management
- **queue.ts**: Channel creation and player interaction handling
- **match_handler.ts**: Complete match flow management
- **players.ts**: Player state management service
- **matchmaking.ts**: Match creation algorithms

## Tournaments

Tournaments are switched on per gamemode, in its config in `src/bot.ts`, and are **off by default**; at the moment only gCTF has them:

```ts
tournament: { enabled: true },
```

With that, the next start of the bot creates `<gamemode>-weekly`, `<gamemode>-weekly-council` and the voice channels Weekly Lounge and Weekly Council in the category of the gamemode, and the `/tournament_...` commands work there. To try it out on a trial server, switch it on for the `test` gamemode (there is a comment at its place).

Without it the bot does nothing about tournaments in that gamemode; commands say that they are not enabled. Switching a gamemode off again deletes nothing: channels and stored tournaments stay as they are, and buttons on old messages say that tournaments are not enabled. Remove the channels by hand if you do not want them any more. Switched on again, the bot goes on with what is stored, as after a restart.

### Weekly

A gamemode with tournaments runs one every week when its config also has a `weekly` block (without `tournament.enabled` that block does nothing, and the bot alerts the administrators). Everything but the two `enabled` is optional; these are the defaults:

```ts
tournament: {
  enabled: true, // off without this
  // Rated queue matches in this gamemode a player needs for every vote and contribution: time poll, map proposals and
  // votes, council candidacy and votes. 0: off. (weekly.minRatedMatchesToVote, its old name, is still read.)
  minRatedMatches: 0,
  teamSize: 2, // of a tournament created by hand; the weekly has the same
  teamSizeMode: 'fixed', // 'auto': 2v2, or 3v3 when enough players are there, see below
  checkinMinutes: 15, // check-in opens so long before the start; 0: at the start
  startGraceMinutes: 5, // and closes so long after it (0 to 30): then the teams are drawn and the first matches start
  reminders: { // DMs, in minutes from the start; an empty list: none
    everybody: [-60, -30, -15],
    notCheckedIn: [-5, 0, 2],
    beforeClose: [1], // minutes before check-in closes
  },
  weekly: {
    enabled: true, // off without this
    timezone: 'Europe/Berlin',
    pollClose: { weekday: 'monday', time: '20:00' },
    slots: [ // 1 to 25 start times
      { weekday: 'friday', time: '19:00' }, // ... 20:00 and 21:00, the same on saturday and sunday
    ],
    lockDelayMinutes: 0, // between the close of the poll and the decision
    minTeams: 4, // fewer players for the best time: no tournament this week
    matchCountPatienceMinutes: 60, // when they cannot be counted: wait this long, then every vote counts
    autoEnrolVoters: true, // who voted for the winning time is signed up
    checkInMinutes: 15, // these three: what is set above, unless the weekly has its own
    startGraceMinutes: 5,
    teamSizeMode: 'fixed',
    nameTemplate: '{mode} Weekly #{number}',
  },
  // What players decide before a tournament starts, for weekly and manual ones
  settings: {
    base: {
      extra: {
        premadeTeams: true,
        mapVoting: true,
        mapPoolSize: 5,
        minVotedMaps: 3, // fewer: the maps of the queue are played
        councilElection: true, // false: no election; the council is whoever has access to its channel
        councilSeats: 3,
        councilMinVotes: 3, // for a seat
        // While it is played
        shortTeamWaitMinutes: 5, // a team short of a player waits this long for the council, then it forfeits
        maxMissedReadyUps: 2, // so many forfeits and the team is out
        scoreEntryMinutes: 2, // to enter the score after a game; 0: not at all. The final is paired after it
        maxGameScore: null, // the most one team can score in a game (1 to 9999); null: no maximum
      },
    },
  },
}
```

The poll is in `<gamemode>-weekly`. When it closes, the tournament is created there and announced in the LFG channel; after the final, or a skipped week, the next poll opens. If the block has a mistake in it, the bot alerts the administrators and the poll is paused, not thrown away. There are no commands for players: they use the buttons on the poll and on the tournament message (**Enrol**, **Team**, **Maps**, **Council**).

The council (whoever can see `<gamemode>-weekly-council`, and administrators) uses the console in that channel, where every decision can be undone by any member. All settings above except those of the weekly block can be changed there too. Only the council puts standby players into teams: the bot asks it with one button for each of them. It also changes the team size, checks players in and out (**Players & teams**), moves the start, locks or releases single players for the queues, sets scores, and starts a game again with the current line-ups. Commands: `/tournament_create`, `/tournament_cancel`, `/tournament_info`, `/tournament_start_now`, `/tournament_log`, `/tournament_undo`, and for administrators only `/tournament_close_poll` (closes the time poll early) and `/tournament_council add | remove | list` (adds or removes council members by hand and shows who is in the council and why; only an administrator can undo that). Elected members get access to the council channel until the next election; administrators have the last word, with that command or by giving or removing access to that channel. A change of the number of matches needed to vote holds for polls and tournaments that open after it. The bot should have **View Audit Log**, so that it can tell access given by hand from its own. A manual tournament uses up no weekly number; while it is on, the weekly waits.

### Around the start

The time players see everywhere, and vote for in the poll, is the start. An example with the defaults and a start at 19:00:

| Time | What happens |
|---|---|
| from the sign-up on | Players enrol, make teams, propose maps (one each) |
| 18:00, 18:30 | A reminder by DM to everybody signed up |
| 18:45 | Check-in opens, with a DM to everybody. Map proposals close, the vote on them opens: only who has checked in can vote |
| 18:55, 19:00, 19:02, 19:04 | A DM to those who have not checked in yet |
| 19:00 | The start. Check-in stays open for five more minutes, and so do sign-up, teams and votes |
| 19:05 | Check-in closes: votes are counted, teams are drawn, the first matches start |

When the council moves the start while check-in is open, check-in closes and opens again 15 minutes before the new start: everybody checks in anew, and the vote on the maps starts anew (new maps can be proposed until then). The confirm step names who loses their check-in, and Undo brings everything back. Only when the new start is so near that check-in would be open already, it stays open.

Who has direct messages closed gets no reminder. A reminder is sent once; those that were due while the bot was down are left out.

### Team size

A tournament can be converted to every team size the gamemode has a queue for (gCTF: 1, 2 and 3). The maps and the map selection are those of that queue, e.g. `gctf_3v3`. Ratings are those of the gamemode, whatever the size.

- **By hand**: until the teams are drawn, the council converts the tournament with **Team size** on its console. The confirm step shows how many teams there would be, who moves to or from the waitlist, and what becomes of the premade teams. Premade teams stay together. From two to three, each has a free place and can invite somebody; from three to two, a team with three members is dissolved, and its players stay signed up. Everybody is told, and Undo brings size and teams back.
- **Automatic** (`teamSizeMode: 'auto'`, `team_size_mode` of `/tournament_create`, or on the console): sign-up is for 2v2. When check-in opens, the bot counts once: with enough players for `minTeams` teams of three (12), it becomes 3v3. When check-in closes and fewer than that are there, it goes back to 2v2, if there are enough for that. A decision of the council by hand ends the automatic.
- A team of three that has only two players there when check-in closes is filled up by the draft. Teams can be made, joined and left until then.

### Trying it alone

One Discord account is enough to play a whole tournament on a test server: simulated players fill the rest. They sign up, check in, vote, ready up and play their matches by themselves, are called "🤖 Sim 3" everywhere, and are never rated, exported, mentioned or sent anything.

1. Make an empty server and invite the bot with the permissions below (administrator is the easy way); in Discord's developer portal, the bot needs the **Message Content** intent switched on. You need to be an administrator there.
2. In `.env`: `DISCORD_TOKEN`, `GUILD_ID` (the test server), `MONGODB_URI` (a database of its own: the bot clears running matches at every start) and
   ```
   TOURNAMENT_TEST_PLAYERS=1
   ```
   Never set it on the real server. Without it the two commands below do not exist.
3. The gamemode needs `tournament: { enabled: true }` in `src/bot.ts`. gCTF has it already.
4. `npm start`. The bot creates its channels; go to `gctf-weekly`. All commands are given there.
5. `/tournament_create` with `start: 2030-01-01 20:00` (any time to come), `name: Trial Cup`, `team_size: 2`, `grace_minutes: 0` (or you wait five minutes more for the first match) and **`rated: False`**. In a rated tournament the bot refuses simulated players, so also in the weekly one that a poll creates.
6. Press **Enrol** on the tournament message. If you like, stand for the council there (**Council**): with 7 simulated players you have the votes for a seat.
7. `/tournament_test_fill` with `count: 7`: four teams of two, with one of them as your teammate. For 1v1 (`team_size: 1`) 3 are enough. For 3v3 (`team_size: 3`) it takes 11. One more (`count: 8`) is a spare, which the council can put into a team that is short of a player.
8. `/tournament_start_now` with `minutes: 1`, then press **Check in**.
9. When it starts you get a DM with the link to your match. Press **Ready Up!**, ban a map when it is your turn, and vote for the winner: the simulated players vote like you, so you decide whether you win or lose. Matches among them are over after 20 seconds, without a channel. Between the rounds there is a break of 5 minutes.
10. After the final (if you are in it, up to three games) the ranking is posted. That takes about 20 minutes.

`/tournament_test_fill` has more options: `scores` (matches among them get a made-up score), `game_seconds` (how long those take; with 300 there is time to change something in a running one), `premade` (they come in teams of their own), `decisions: False` (they vote on neither maps nor council).

As an administrator you can use the council's console in `gctf-weekly-council` as well: change a result, cancel the tournament, and undo each of it. To see what happens when somebody misbehaves, use `/tournament_test_sim`:

| `action` | What happens |
|---|---|
| `miss_ready`, `sim: 3` | Sim 3 does not ready up for its next match: a forfeit after the ready-up time, and the council is asked what to do |
| `refuse_vote` (all, or one `sim`) | They do not vote. Your vote alone is no majority, so the match waits until its time is up and the council decides it. In 2v2 one alone is outvoted: take two, or all |
| `vote_again` | They vote again, at once where a match waits for them |
| `withdraw`, `sim: 3` | It leaves like a player would. In a running tournament its team is short, and the council can fill the place |
| `remove` (one `sim`; all only before the start) | Before the start it is gone, with its votes and proposals. After that the same as `withdraw` |

The bot can be stopped and started at any time: your match is then played again, and the simulated players go on.

## Discord Bot Permissions

The bot requires the following permissions:
- Manage Channels
- Send Messages
- View Channels
- Manage Roles (to set channel permissions)
- Manage Messages
- Embed Links, Attach Files, Read Message History
- Create Public Threads, Create Private Threads
- Connect, Speak (Voice)
- Move Members (Voice; tournament players between the lounge and their match)
- View Audit Log (optional; names who changed the tournament council, and tells access given by hand from that of an election)
- Use Slash Commands

`Manage Roles` is also what lets the bot give elected council members access to the council channel.