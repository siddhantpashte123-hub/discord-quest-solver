# 🎮 Discord Quest Tracker & Helper CLI

**Track every Discord quest from your terminal — and, if you want, let the CLI replay the same progress calls the desktop client sends.**

A single-file, **zero-dependency** Node.js CLI that works on a Linux VPS (Ubuntu/Debian), Windows and macOS.
No `npm install`, no build step, no telemetry: one `git clone` and you're running.

![Node.js](https://img.shields.io/badge/Node.js-%3E%3D16-3c873a?logo=nodedotjs&logoColor=white)
![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
![License](https://img.shields.io/badge/license-MIT-blue)
![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20Windows-5865F2)

---

## ⚠️ READ THIS FIRST

> **Automating a Discord user account ("self-botting") violates Discord's Terms of Service.**
> Discord has been actively restricting accounts caught automating quests — quest access
> removed, 14-day enrolments blocks, and account-standing strikes.
>
> * Use a **throwaway / spare account** if you experiment at all.
> * **Never share your token.** Anyone with it owns your account.
> * The **tracker** (read-only) part of this tool is low risk; the **helper** (`--complete`, menu
>   completion) is the part that breaks the rules.
> * This project is published for educational purposes. You are responsible for what you do
>   with it, and the author is not liable for any account action taken against you.

The tool only ever talks to `discord.com`. It does not scrape, proxy, or send your token
anywhere else.

---

## ✨ Features

| | |
|---|---|
| 🪶 **Zero dependencies** | Built 100% on Node core modules (`https`, `fs`, `path`, `readline`, `os`). Download the repo, run it. |
| 🔐 **Flexible auth** | Token as a CLI argument, `--token`, `DISCORD_TOKEN` env var, `.env` file, or a hidden interactive prompt that offers to save your token for you (file mode `600`). |
| 📊 **Clean quest board** | Status (Not Started / In Progress / Ready / Completed / Claimed / Expired), task type, app, reward, exact progress and expiry countdown — colour-coded, with ASCII fallback. |
| ⏯ **Interactive menu** | Pick quests by number (`1,3`, `2-4`, `all`), refresh, or read the "how it works" panel. |
| 🎯 **Real completion engine** | Enrols unaccepted quests, then drives `video-progress` / `heartbeat` at the *same cadence as the real client* until Discord reports 100 %. |
| 📈 **Live progress** | Real-time progress bar with ETA, server-authoritative progress read from every response. |
| 🚦 **Rate-limit aware** | Global request pacing, `429` handling with live `retry_after` countdown, exponential backoff on `5xx`/network errors, request timeouts. |
| 🧯 **Graceful shutdown** | `Ctrl+C` sends the closing (terminal) heartbeat so Discord doesn't leave the session dangling. |
| 🎛 **Scriptable** | `--list`, `--json`, `--complete all --yes` for cron/systemd, plus meaningful exit codes. |
| 🧪 **Offline demo** | `--demo` runs the whole UI and engine against a simulated Discord — no token, no network. |
| 🖥 **Cross-platform** | Windows Terminal, iTerm2, Termux, and dumb terminals (`--ascii`). |

---

## 🚀 Installation

### ⚡ All-in-one installer (Linux, macOS, Windows via WSL/Git Bash)

One command checks for Node.js 16+, installs Node 20 LTS if it is missing, downloads the
tool, links a `quest-tracker` command and starts it:

```bash
curl -fsSL https://raw.githubusercontent.com/siddhantpashte123-hub/discord-quest-solver/main/install.sh | bash
```

Prefer to see what it does first? It is a plain, commented shell script:

```bash
curl -fsSLO https://raw.githubusercontent.com/siddhantpashte123-hub/discord-quest-solver/main/install.sh
less install.sh && bash install.sh
```

Installer options — everything else is passed straight to the CLI:

```bash
# try the offline demo first (no token needed)
curl -fsSL https://raw.githubusercontent.com/siddhantpashte123-hub/discord-quest-solver/main/install.sh | bash -s -- --demo

# install somewhere specific, without starting it
curl -fsSL https://raw.githubusercontent.com/siddhantpashte123-hub/discord-quest-solver/main/install.sh | bash -s -- --dir /opt/discord-quests --no-run

# install AND complete every quest that can be completed
curl -fsSL https://raw.githubusercontent.com/siddhantpashte123-hub/discord-quest-solver/main/install.sh | bash -s -- --complete all --yes
```

| Installer flag | Meaning |
|---|---|
| `--dir <path>`, `--install-dir <path>` | Where to install (default `~/discord-quest-solver`) |
| `--branch <name>` | Branch or tag to use (default `main`) |
| `--update` | Force a fresh `git pull` / re-download |
| `--no-link` | Do not create `/usr/local/bin/quest-tracker` |
| `--no-run` | Install only, do not start the CLI |
| `-h`, `--help` | Installer help |

After installing, `quest-tracker` (or `node ~/discord-quest-solver/src/quest-tracker-cli.js`)
runs the tool at any time.

### 🧰 Or the plain git clone one-liner

```bash
git clone https://github.com/siddhantpashte123-hub/discord-quest-solver.git && cd discord-quest-solver && node src/quest-tracker-cli.js
```

### Manual / other options

```bash
# 1. Direct download (single file, nothing else needed)
curl -fsSLO https://raw.githubusercontent.com/siddhantpashte123-hub/discord-quest-solver/main/src/quest-tracker-cli.js
node quest-tracker-cli.js

# 2. Make it executable
chmod +x src/quest-tracker-cli.js
./src/quest-tracker-cli.js

# 3. Install the `quest-tracker` command globally (no dependencies installed)
npm install -g .
quest-tracker --help
```

> **Node.js 16 or newer is required** (18+ recommended). Check with `node --version`.
> No `npm install` is needed — `package.json` declares zero dependencies.

### Keep a long session alive on a VPS

Quest completion is real time (a 15-minute quest takes 15 minutes), so run it inside
`tmux`, `screen`, or `pm2` if you plan to disconnect:

```bash
tmux new -s quests
node src/quest-tracker-cli.js --complete all --yes
# detach with Ctrl+B then D — the session keeps running
```

---

## 🔑 Getting your token

A **user token**, not a bot token. Any of these methods works:

**Method 1 — Network tab (recommended)**

1. Open <https://discord.com/app> in a browser and log in.
2. Press `F12` → **Network** tab → refresh the page (`F5`).
3. Click any request whose name starts with `api/` (for example `api/v9/users/@me`).
4. Open **Request Headers** and copy the value of **`authorization`**.

**Method 2 — Application tab**

1. `F12` → **Application** → **Local Storage** → `https://discord.com`.
2. Copy the `token` value (without the surrounding quotes).

**Method 3 — Console**

```js
(webpackChunkdiscord_app.push([[''],{},e=>{m=[];for(let c in e.c)m.push(e.c[c])}]),m).find(m=>m?.exports?.default?.getToken!==void 0).exports.default.getToken()
```

> Copy the token exactly — no quotes, no `Bearer`, no spaces. The CLI cleans up the usual
> copy-paste mistakes, but an incomplete token can't be recovered.

### Give the token to the CLI

```bash
# 1) argument
node src/quest-tracker-cli.js MTIzNDU2Nzg5MDEyMzQ1Njc4.AbCdEf.GhIjKlMnOpQrStUvWxYz

# 2) flag
node src/quest-tracker-cli.js --token "MTIzNDU2..."

# 3) environment
DISCORD_TOKEN="MTIzNDU2..." node src/quest-tracker-cli.js

# 4) .env file (recommended)
cp .env.example .env && nano .env       # DISCORD_TOKEN=...
node src/quest-tracker-cli.js

# 5) nothing at all — the CLI asks, hides your input, and offers to save it to .env
node src/quest-tracker-cli.js
```

Resolution order: **argument → `--token` → `DISCORD_TOKEN` env var → `.env`
(./.env then ./src/.env then ../.env) → interactive prompt.**

---

## 💻 Usage

```text
node src/quest-tracker-cli.js [TOKEN] [options]
```

| Option | Description |
|---|---|
| `--token <token>`, `-t` | Pass the token explicitly. |
| `--env <file>` | Use a specific `.env` file. |
| `--list` | Print the quest board and exit (no prompt, ideal for cron). |
| `--json` | Print a machine-readable snapshot and exit. |
| `--complete <sel>` | Complete without the menu: `1`, `1,3`, `2-4`, `all`, or a quest id/name. |
| `--interval <sec>` | Seconds between heartbeats (default `60`, clamped to `100`). |
| `--video-tick <sec>` | Seconds between video-progress calls (default `3`). |
| `--claim` | Try to claim the reward automatically when a quest hits 100 %. |
| `--demo` | Offline mode with fake quests (no token, no network). |
| `--demo-speed <n>` | Demo time compression (`1` = real time, default `60`). |
| `--no-color` | Disable ANSI colours (also honours `NO_COLOR`). |
| `--ascii` | ASCII-only output for dumb terminals / old Windows consoles. |
| `--debug` | Log every request, response status and rate-limit header (token redacted). |
| `--yes`, `-y` | Skip the confirmation prompt (required for non-interactive runs). |
| `--help`, `-h` | Full help. |
| `--version`, `-v` | Print the version. |

### Interactive menu

```
Commands · 1,3 complete quests · all everything · r refresh · i info · q quit
❯ 1
```

* `1` / `1,3` / `2-4` — complete those quest numbers (not-started quests are enrolled first)
* `all` — every quest that can be completed
* `r` — re-fetch the quest board
* `i` — how the engine works
* `q` — quit (progress already banked on Discord's side is kept)
* `Ctrl+C` during a session sends the terminal heartbeat and closes it cleanly

### Example session

```text
$ node src/quest-tracker-cli.js --demo

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  🎮  DISCORD QUEST TRACKER & HELPER   v1.0.0
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  ● Token: demo mode · simulated Discord, no network
  ✓ Signed in as Demo User (100000000000000001) ✓ verified

📊  SUMMARY
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   3  in progress   ·    0  ready to claim   ·    1  not started   ·    1  completed   ·    1  expired

🎯  QUESTS YOU CAN COMPLETE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

[ 1] 📺  Watch 15 minutes of Netflix    ● In Progress
     App      Netflix
     Task     Watch Video · 15m required
     Progress █████████████░░░░░░░░░  60%  9m / 15m
     Reward   Netflix reward
     Expires  Dec 29, 7:02 AM (in 3d 23h)

[ 2] 🎮  Play Valorant for 30 minutes    ● In Progress
     App      Valorant
     Task     Play Game · 30m required
     Progress █░░░░░░░░░░░░░░░░░░░░░   7%  2m / 30m
     Reward   150 Orbs
     Expires  Jan 3, 7:02 AM (in 8d 23h)

[ 3] 📡  Stream Fortnite for 15 minutes    ● In Progress
     App      Fortnite
     Task     Stream Game · 15m required
     Progress █░░░░░░░░░░░░░░░░░░░░░   7%  1m / 15m
     Reward   Fortnite emote
     Expires  Jan 6, 7:02 AM (in 11d 23h)

[ 4] 📱  Watch a YouTube video    ○ Not Started
     App      YouTube
     Task     Watch Video (mobile) · 10m required
     Progress ░░░░░░░░░░░░░░░░░░░░░░   0%  0s / 10m
     Reward   YouTube reward
     Expires  Dec 31, 7:02 AM (in 5d 23h)

Commands · 1,3 complete quests · all everything · r refresh · i info · q quit
❯ 1

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📺  Watch 15 minutes of Netflix   (Netflix)
  Task      Watch Video  · 15m required
  Progress  9m done (60%)
  Method    video-progress · 1 call every ~3s (real-time pacing)

  Progress  ███████████████░░░░░░░  68% 10m / 15m   4m left
  Progress  █████████████████░░░░░  77% 11m / 15m   3m left
  Progress  ███████████████████░░░  85% 12m / 15m   2m left
  Progress  ██████████████████████ 100% 15m / 15m   done

  ✓ Quest complete!  Netflix reward
    Delivery: Discord → Settings → Gift Inventory (or the Quests tab → Claim).
```

### Automation

```bash
# Non-interactive: finish everything that can be finished, then exit
node src/quest-tracker-cli.js --complete all --yes

# Machine-readable snapshot (great for dashboards / bots)
node src/quest-tracker-cli.js --json | jq '.quests[] | {name, status, percent}'

# Cron: check every 6 hours (the CLI reads .env from its own directory)
0 */6 * * * cd /opt/discord-quest-solver && /usr/bin/node src/quest-tracker-cli.js --list >> quest.log 2>&1
```

**Exit codes:** `0` success · `1` generic/API error · `2` usage (no token, bad selection,
refused without `--yes`) · `3` authentication/authorisation failure · `130` interrupted.

---

## 🧠 How it works

Everything is reverse-engineered from Discord's own client traffic. Endpoints (undocumented,
they can change at any time):

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/v10/users/@me` | Validate the token, print the signed-in user |
| `GET` | `/api/v10/quests/@me` | Quest list, task config (`task_config_v2`) and real progress (`user_status.progress.<TASK>.value`) |
| `POST` | `/api/v10/quests/{id}/enroll` | Accept a quest — body `{"location": 11}` (Quest Home, desktop) |
| `POST` | `/api/v10/quests/{id}/heartbeat` | Play/stream/activity tick — body `{"stream_key": "call:<channelId>:1", "application_id": "<appId>", "terminal": false}` |
| `POST` | `/api/v10/quests/{id}/video-progress` | Video tick — body `{"timestamp": <seconds watched>}` |
| `POST` | `/api/v10/quests/{id}/claim-reward` | Claim — body `{"platform": 0, "location": 11}` |
| `GET` | `/api/v10/users/@me/channels` | Find a DM channel id for the stream key |
| `GET` | `/api/v10/guilds/{id}/channels` | Fallback: a voice channel for the stream key |

Request headers mimic the desktop client: a desktop `User-Agent`, `X-Super-Properties`
(base64 client metadata), `X-Discord-Locale`, `X-Discord-Timezone`, `X-Debug-Options`.

### Pacing rules the engine respects

* **Video quests** are capped by wall-clock time: the tool never reports more than
  `elapsed_since_enrolment + 10s` of watched video, so a 15-minute quest takes 15 minutes and
  Discord never sees an impossible jump. Progress is read back from every response.
* **Heartbeats** are sent every 60 s by default. Discord credits the elapsed time between two
  beats only if the gap is **under ~2 minutes** — longer gaps are credited as zero. The interval
  is clamped to 100 s for that reason. A **terminal** heartbeat (`terminal: true`) closes the
  session at 100 %.
* **Progress is server-authoritative.** If three consecutive beats do not advance the quest, the
  engine stops and tells you instead of hammering a rejected endpoint.
* Unsupported task types are detected and explained instead of silently failing:
  `ACHIEVEMENT_IN_ACTIVITY` (validated by the app itself), `PLAY_ON_XBOX` and
  `PLAY_ON_PLAYSTATION` (need a linked console that is actually playing).

### Rate limits & errors

* A minimum gap of 400 ms between requests.
* `429 Too Many Requests` → waits for the `retry_after` Discord sends (shown as a live
  countdown) and retries up to 5 times.
* `5xx` and network errors → exponential backoff, 3 attempts.
* `20 s` request timeout, so a dead connection never hangs the CLI.
* `401/403` → a clear explanation and exit code `3`, instead of a stack trace.
* `ENOTFOUND` / `ETIMEDOUT` / TLS errors → plain-English hints.

---

## 🧪 Offline demo

Want to see the tool without touching a real account?

```bash
node src/quest-tracker-cli.js --demo                 # simulated Discord, no token
node src/quest-tracker-cli.js --demo --demo-speed 300 # finish fast
```

The demo implements a tiny fake Discord (same request/response shapes) so the menu, progress
bars, rate-limit path and completion engine can be exercised end-to-end.

---

## 🔒 Security

* The token is stored **only** where you put it: `--token`, an environment variable, or `.env`.
  Files the CLI creates for you are written with mode `600`.
* `.env` and `.env.*` are ignored by git; `.env.example` contains a placeholder only.
* The token is never printed, never sent anywhere except `discord.com`, and is redacted in
  `--debug` output.
* There is no analytics, no auto-update, no third-party host.

If a token ever leaks, **change your Discord password** — that invalidates every existing
token immediately.

---

## 🧯 Troubleshooting

| Symptom | Meaning / fix |
|---|---|
| `401 Unauthorized` | Token invalid, expired, or truncated. Copy it again (logging out invalidates it). |
| `403` / code `40001` on heartbeat | Discord refused a heartbeat from outside the real client session. This path does not work on every account. Try the Discord desktop app's DevTools console, or a client mod that replays heartbeats from the real session. |
| Progress stuck at the same % | Beats are not being credited — keep the desktop client open, make sure the quest is accepted in-app, and keep beats under 2 minutes apart. |
| `Could not read the task target` | The quest config format changed (`task_config` v1 vs `task_config_v2`). Open an issue with the quest shape. |
| `! Discord has blocked quest enrollment…` | Your account is temporarily restricted from accepting new quests. Existing quests still progress; wait it out. |
| Cannot claim automatically | Claims are usually captcha-gated. Claim in Discord: **Quests → Claim** or **Settings → Gift Inventory**. |
| Garbled characters | Use `--ascii`, or switch to Windows Terminal / iTerm2 / a UTF-8 capable terminal. |
| `No Discord token found` | Pass a token, set `DISCORD_TOKEN`, or create `.env`. |
| Hangs with no prompt | stdin is not a TTY (cron, CI). Use `--list` or `--complete … --yes`. |
| `install.sh` stops at "Node.js 16+" | No supported package manager / no sudo. Install Node 20 from nodejs.org, then re-run. |
| `Cannot find module 'https'` | Your Node.js is ancient or broken. Install Node 18+ from nodejs.org. |

---

## 📁 Repository structure

```
discord-quest-solver/
├── 📄 README.md                  # This file
├── 📄 LICENSE                    # MIT
├── 📄 package.json               # zero dependencies, bin entries
├── 📄 install.sh                 # one-command installer (Node + download + run)
├── 📄 .env.example               # copy to .env and paste your token
├── 📄 .gitignore                 # .env, node_modules, logs
└── 📁 src/
    └── 📄 quest-tracker-cli.js   # the entire CLI (single file)
```

---

## ❓ FAQ

**Do I need the Discord desktop app?**
For the *tracker*, no. For *completing* quests, Discord's heartbeat endpoint is more reliable
when the desktop client is running and the quest is accepted in-app — some accounts get a
`401` otherwise.

**Can it finish a 15-minute quest instantly?**
No, and it shouldn't: Discord only credits real elapsed time for heartbeats, and video progress
is capped at wall-clock time. The tool matches that pacing instead of trying to cheat it.

**Does it claim rewards for me?**
Only with `--claim`, and claims are usually captcha-gated, in which case the CLI says so and
leaves it to you.

**Will this get my account banned?**
Automating a user account breaks Discord's ToS and Discord does enforce against quest
automation. That risk is yours; use a spare account.

**Does it work on Windows?**
Yes — PowerShell, Windows Terminal and cmd.exe all work (`--ascii` if glyphs look wrong).

---

## 📜 License

MIT — see [LICENSE](LICENSE).

**Disclaimer:** this project is not affiliated with, endorsed by, or supported by Discord Inc.
"Discord" is a trademark of Discord Inc. The software is provided "as is", without warranty of
any kind. You accept all risk for how you use it, including any action Discord takes against
your account.
