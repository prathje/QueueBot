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

## Weekly Tournaments

A gamemode runs a tournament every week when its config (`src/bot.ts`) has a `weekly` block. Everything but `enabled` is optional; these are the defaults:

```ts
tournament: {
  // Rated queue matches in this gamemode a player needs for every vote and contribution: time poll, map proposals and
  // votes, council candidacy and votes. 0: off. (weekly.minRatedMatchesToVote, its old name, is still read.)
  minRatedMatches: 0,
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
    checkInMinutes: 30,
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

The council (whoever can see `<gamemode>-weekly-council`, and administrators) uses the console in that channel, where every decision can be undone by any member. All settings above except those of the weekly block can be changed there too. Only the council puts standby players into teams: the bot asks it with one button for each of them. It also locks or releases single players for the queues, sets scores, and starts a game again with the current line-ups. Commands: `/tournament_create`, `/tournament_cancel`, `/tournament_info`, `/tournament_start_now`, `/tournament_log`, `/tournament_undo`, and for administrators only `/tournament_close_poll` (closes the time poll early) and `/tournament_council add | remove | list` (adds or removes council members by hand and shows who is in the council and why; only an administrator can undo that). Elected members get access to the council channel until the next election; administrators have the last word, with that command or by giving or removing access to that channel. A change of the number of matches needed to vote holds for polls and tournaments that open after it. The bot should have **View Audit Log**, so that it can tell access given by hand from its own. A manual tournament uses up no weekly number; while it is on, the weekly waits.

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