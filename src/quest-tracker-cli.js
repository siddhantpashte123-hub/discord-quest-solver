#!/usr/bin/env node
'use strict';

/**
 * Discord Quest Tracker & Helper CLI
 * ---------------------------------------------------------------------------
 * A single-file, zero-dependency Node.js CLI that lists your Discord quests
 * and (optionally) replays the same enroll / heartbeat / video-progress calls
 * the Discord desktop client sends, so a quest can reach 100%.
 *
 *   ⚠️  DISCLAIMER
 *   Automating a user account (a "self-bot") violates Discord's Terms of
 *   Service and Discord actively restricts accounts that automate quests.
 *   This tool exists for education and personal experimentation. Use a
 *   throwaway account, at your own risk. The author is not responsible for
 *   any account action taken against you.
 *
 *   Your token is only ever sent to discord.com. Nothing is logged to disk
 *   except the .env file you explicitly ask the CLI to write.
 *
 * Endpoints used (discord.com/api/v10, undocumented — may change):
 *   GET  /users/@me                            → validate token, show user
 *   GET  /quests/@me                           → quest list + progress
 *   POST /quests/{id}/enroll                   → accept a quest   {location:11}
 *   POST /quests/{id}/heartbeat                → play/stream/activity tick
 *   POST /quests/{id}/video-progress           → video quest tick {timestamp}
 *   POST /quests/{id}/claim-reward             → claim a finished reward
 *   GET  /users/@me/channels                   → DM channel (stream key)
 *   GET  /users/@me/guilds, /guilds/{id}/channels → fallback voice channel
 *
 * Works on Node.js >= 16 (Linux, macOS, Windows). No npm packages required.
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');

/* ==========================================================================
 * 1. CONSTANTS & GLOBAL STATE
 * ========================================================================== */

const VERSION = '1.0.0';
const CLI_NAME = 'quest-tracker';

const SCRIPT_DIR = __dirname;
const SCRIPT_PATH = __filename;

const API_PROTOCOL = (process.env.DISCORD_API_PROTOCOL || 'https').toLowerCase();
const API_HOST_RAW = process.env.DISCORD_API_HOST || 'discord.com';
const API_VERSION = process.env.DISCORD_API_VERSION || 'v10';
const API_PREFIX = process.env.DISCORD_API_PREFIX || `/api/${API_VERSION}`;

const DEFAULT_TIMEOUT_MS = Number(process.env.QUEST_HTTP_TIMEOUT_MS || 20000);
const MIN_REQUEST_GAP_MS = Number(process.env.QUEST_MIN_REQUEST_GAP_MS || 400);
/** Discord credits a heartbeat only if consecutive beats are < ~120 s apart. */
const MAX_SAFE_HEARTBEAT_SECONDS = 100;
/** How far ahead of wall-clock time the client may report video progress. */
const VIDEO_MAX_FUTURE_SECONDS = 10;

const STATE = {
  color: false,
  ascii: false,
  debug: false,
  demo: false,
  demoSpeed: 60,
  quiet: false,
  /** Called once when the user presses Ctrl+C, so long loops can wind down. */
  onInterrupt: null,
};

/* ==========================================================================
 * 2. TERMINAL STYLING (no chalk, no dependencies)
 * ========================================================================== */

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  italic: '\x1b[3m',
  underline: '\x1b[4m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
  white: '\x1b[37m',
};

/** Wrap `text` in an ANSI code, or return it untouched when colour is off. */
function paint(code, text) {
  if (!STATE.color) return String(text);
  return `${code}${text}${ANSI.reset}`;
}

const c = {
  bold: (t) => paint(ANSI.bold, t),
  dim: (t) => paint(ANSI.dim, t),
  red: (t) => paint(ANSI.red, t),
  green: (t) => paint(ANSI.green, t),
  yellow: (t) => paint(ANSI.yellow, t),
  blue: (t) => paint(ANSI.blue, t),
  magenta: (t) => paint(ANSI.magenta, t),
  cyan: (t) => paint(ANSI.cyan, t),
  gray: (t) => paint(ANSI.gray, t),
};

/** Fallback glyphs for dumb terminals, piped output and `--ascii`. */
function glyphs() {
  return STATE.ascii
    ? { full: '#', empty: '-', rule: '=', dot: '*', ok: 'OK', bad: 'x', arrow: '>' }
    : { full: '█', empty: '░', rule: '━', dot: '●', ok: '✓', bad: '✗', arrow: '▶' };
}

// Writing to a closed pipe (e.g. `| head`) must not crash the CLI.
process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') process.exit(0);
});
process.stderr.on('error', () => {});

/**
 * Decorative emoji / box-drawing replacements used by `--ascii` and when the
 * terminal reports `TERM=dumb`. Emoji that come from Discord data (quest
 * names, usernames) are left alone unless they match this table.
 */
const ASCII_MAP = [
  ['🎮', '[GAME]'], ['📺', '[VIDEO]'], ['📱', '[MOBILE]'], ['📡', '[STREAM]'],
  ['🎯', '[ACT]'], ['🏆', '[ACH]'], ['📋', '[TASK]'], ['📊', '[SUM]'],
  ['🗂', '[ALL]'], ['🔑', '[KEY]'], ['💡', '[TIP]'], ['⚠️', '[!]'],
  ['⚠', '[!]'], ['ℹ️', '[i]'], ['ℹ', '[i]'], ['▶', '>'], ['❯', '>'],
  ['·', '-'], ['•', '*'], ['━', '='], ['█', '#'], ['░', '-'],
  ['✓', 'OK'], ['✗', 'X'], ['●', '*'], ['○', 'o'], ['…', '...'],
];

function decorate(text) {
  if (!STATE.ascii) return String(text);
  let result = String(text);
  for (const [from, to] of ASCII_MAP) {
    if (result.includes(from)) result = result.split(from).join(to);
  }
  return result;
}

const OUT = {
  /** Print a line to stdout. */
  line(text = '') {
    process.stdout.write(`${decorate(text)}\n`);
  },
  /** Print a line to stderr. */
  error(text = '') {
    process.stderr.write(`${decorate(text)}\n`);
  },
  /** Overwrite the current line (TTY) or start a new one (piped). */
  redraw(text) {
    const line = decorate(text);
    if (process.stdout.isTTY) {
      process.stdout.write(`\r\x1b[2K${line}`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  },
  endRedraw() {
    if (process.stdout.isTTY) process.stdout.write('\n');
  },
};

const RULE_WIDTH = 78;

function rule() {
  return c.gray(glyphs().rule.repeat(RULE_WIDTH));
}

function banner() {
  OUT.line('');
  OUT.line(rule());
  OUT.line(`  ${c.bold(c.cyan('🎮  DISCORD QUEST TRACKER & HELPER'))}   ${c.gray(`v${VERSION}`)}`);
  OUT.line(rule());
}

function section(title, icon = '') {
  OUT.line('');
  OUT.line(`${icon ? `${icon}  ` : ''}${c.bold(c.yellow(title))}`);
  OUT.line(c.gray(glyphs().rule.repeat(RULE_WIDTH)));
}

/** Visible width of a string, ignoring ANSI escapes and surrogate pairs. */
function visibleLength(str) {
  // eslint-disable-next-line no-control-regex
  return String(str).replace(/\x1b\[[0-9;]*m/g, '').replace(/[\uD800-\uDFFF]/g, ' ').length;
}

function padEnd(str, width) {
  const len = visibleLength(str);
  return len >= width ? str : str + ' '.repeat(width - len);
}

function padStart(str, width) {
  const len = visibleLength(str);
  return len >= width ? str : ' '.repeat(width - len) + str;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ==========================================================================
 * 3. FORMATTING HELPERS
 * ========================================================================== */

function fmtDuration(totalSeconds, { compact = false } = {}) {
  const s = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const seconds = s % 60;
  if (hours > 0) return compact ? `${hours}h ${padStart(String(minutes), 2)}m` : `${hours}h ${minutes}m ${padStart(String(seconds), 2)}s`;
  if (minutes > 0) return compact ? `${minutes}m` : `${minutes}m ${padStart(String(seconds), 2)}s`;
  return compact ? `${seconds}s` : `${seconds}s`;
}

function fmtDate(iso) {
  if (!iso) return 'unknown';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'unknown';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function fmtRelative(iso) {
  if (!iso) return '';
  const ms = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(ms)) return '';
  if (ms <= 0) return 'expired';
  const days = Math.floor(ms / 86400000);
  const hours = Math.floor((ms % 86400000) / 3600000);
  const minutes = Math.floor((ms % 3600000) / 60000);
  if (days > 0) return `in ${days}d ${hours}h`;
  if (hours > 0) return `in ${hours}h ${minutes}m`;
  return `in ${Math.max(1, minutes)}m`;
}

function progressBar(current, total, width = 22) {
  const g = glyphs();
  const ratio = total > 0 ? Math.max(0, Math.min(1, current / total)) : 0;
  const pct = ratio * 100;
  const filled = Math.round(ratio * width);
  const bar = g.full.repeat(filled) + g.empty.repeat(Math.max(0, width - filled));
  const colorFn = pct >= 100 ? c.green : pct >= 50 ? c.cyan : c.yellow;
  return `${colorFn(bar)} ${padStart(`${pct.toFixed(0)}%`, 4)}`;
}

function taskIcon(taskType) {
  const icons = {
    WATCH_VIDEO: '📺',
    WATCH_VIDEO_ON_MOBILE: '📱',
    PLAY_ON_DESKTOP: '🎮',
    STREAM_ON_DESKTOP: '📡',
    PLAY_ACTIVITY: '🎯',
    ACHIEVEMENT_IN_ACTIVITY: '🏆',
    PLAY_ON_XBOX: '🎮',
    PLAY_ON_PLAYSTATION: '🎮',
  };
  return icons[taskType] || '📋';
}

function taskLabel(taskType) {
  const labels = {
    WATCH_VIDEO: 'Watch Video',
    WATCH_VIDEO_ON_MOBILE: 'Watch Video (mobile)',
    PLAY_ON_DESKTOP: 'Play Game',
    STREAM_ON_DESKTOP: 'Stream Game',
    PLAY_ACTIVITY: 'Play Activity',
    ACHIEVEMENT_IN_ACTIVITY: 'Earn an Achievement',
    PLAY_ON_XBOX: 'Play on Xbox',
    PLAY_ON_PLAYSTATION: 'Play on PlayStation',
  };
  return labels[taskType] || String(taskType || 'Unknown').replace(/_/g, ' ');
}

function statusBadge(status) {
  switch (status) {
    case 'in_progress':
      return c.cyan(`${glyphs().dot} In Progress`);
    case 'ready':
      return c.green(`${glyphs().ok} Ready to claim`);
    case 'completed':
      return c.green(`${glyphs().ok} Completed`);
    case 'claimed':
      return c.green(`${glyphs().ok} Claimed`);
    case 'expired':
      return c.red(`${glyphs().bad} Expired`);
    case 'available':
    default:
      return c.yellow(`○ Not Started`);
  }
}

function isVideoTask(taskType) {
  return taskType === 'WATCH_VIDEO' || taskType === 'WATCH_VIDEO_ON_MOBILE';
}

function isHeartbeatTask(taskType) {
  return ['PLAY_ON_DESKTOP', 'STREAM_ON_DESKTOP', 'PLAY_ACTIVITY'].includes(taskType);
}

/* ==========================================================================
 * 4. CLI ARGUMENT PARSER
 * ========================================================================== */

function printHelp() {
  const g = glyphs();
  const rows = [
    ['node src/quest-tracker-cli.js <TOKEN>', 'Run with a token (token is optional if .env exists)'],
    ['', ''],
    ['--token <token>, -t', 'Pass the token explicitly'],
    ['--env <file>', 'Load a specific .env file (default: ./.env then ./src/.env)'],
    ['--list', 'Print the quest list and exit (no prompt)'],
    ['--json', 'Print a machine-readable JSON snapshot and exit'],
    ['--complete <sel>', 'Complete quests non-interactively: 1,3 / 2-4 / all / <quest id>'],
    ['--interval <sec>', 'Seconds between heartbeats (default 60, max 100)'],
    ['--video-tick <sec>', 'Seconds between video-progress calls (default 3)'],
    ['--claim', 'Try to claim the reward when a quest hits 100%'],
    ['--demo', 'Run offline with fake quests (no token needed)'],
    ['--demo-speed <n>', 'Demo time compression, 1 = real time (default 60)'],
    ['--no-color', 'Disable ANSI colours'],
    ['--ascii', 'Use ASCII-only output (dumb terminals)'],
    ['--debug', 'Log every request and Discord rate-limit headers'],
    ['--yes, -y', 'Do not ask for confirmation'],
    ['--help, -h', 'Show this help'],
    ['--version, -v', 'Show the version'],
  ];

  banner();
  OUT.line(`  ${c.bold('USAGE')}`);
  OUT.line('');
  for (const [flag, desc] of rows) {
    if (!flag && !desc) {
      OUT.line('');
      continue;
    }
    OUT.line(`  ${padEnd(c.cyan(flag), 44)}${c.gray(desc)}`);
  }

  section('TOKEN RESOLUTION ORDER', '🔑');
  OUT.line('  1. CLI argument            node src/quest-tracker-cli.js <TOKEN>');
  OUT.line('  2. --token <TOKEN>');
  OUT.line('  3. DISCORD_TOKEN env var');
  OUT.line('  4. DISCORD_TOKEN from .env  (auto-saved for you on first run)');
  OUT.line('  5. Interactive hidden prompt (offers to save to .env)');

  section('QUICK EXAMPLES', '💡');
  OUT.line(`  ${c.gray('$')} node src/quest-tracker-cli.js ${c.dim('<TOKEN>')}`);
  OUT.line(`  ${c.gray('$')} node src/quest-tracker-cli.js --demo ${c.dim('# offline preview')}`);
  OUT.line(`  ${c.gray('$')} node src/quest-tracker-cli.js --list`);
  OUT.line(`  ${c.gray('$')} node src/quest-tracker-cli.js --complete all --claim`);
  OUT.line(`  ${c.gray('$')} node src/quest-tracker-cli.js --json | jq`);

  section('DISCLAIMER', '⚠️');
  OUT.line(c.yellow('  Automating a user account violates Discord\'s Terms of Service.'));
  OUT.line(c.yellow('  Discord restricts accounts that automate quests. Prefer a spare'));
  OUT.line(c.yellow('  account, and never share your token with anyone.'));
  OUT.line('');
  OUT.line(c.gray(`  ${g.arrow} Documentation: README.md   ·   Version: v${VERSION}`));
  OUT.line('');
}

/** Read a positive number from the environment, with a fallback. */
function envNumber(name, fallback, min, max) {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(min, Math.min(max, value));
}

function parseArgs(argv) {
  const args = {
    _: [],
    token: null,
    envFile: null,
    list: false,
    json: false,
    complete: null,
    // QUEST_* env vars act as defaults; CLI flags override them.
    interval: envNumber('QUEST_INTERVAL', 60, 5, MAX_SAFE_HEARTBEAT_SECONDS),
    videoTick: envNumber('QUEST_VIDEO_TICK', 3, 1, 60),
    claim: false,
    demo: false,
    demoSpeed: 60,
    noColor: false,
    ascii: false,
    debug: false,
    yes: false,
    help: false,
    version: false,
  };

  const numeric = {
    '--interval': ['interval', 5, MAX_SAFE_HEARTBEAT_SECONDS],
    '--video-tick': ['videoTick', 1, 60],
    '--demo-speed': ['demoSpeed', 1, 3600],
  };

  const boolean = {
    '--list': 'list',
    '--json': 'json',
    '--claim': 'claim',
    '--demo': 'demo',
    '--no-color': 'noColor',
    '--ascii': 'ascii',
    '--debug': 'debug',
    '--yes': 'yes',
    '--help': 'help',
    '--version': 'version',
  };

  const valued = {
    '--token': 'token',
    '--env': 'envFile',
    '--complete': 'complete',
  };

  const shortMap = { '-t': '--token', '-h': '--help', '-v': '--version', '-y': '--yes' };

  const warnings = [];

  for (let i = 0; i < argv.length; i += 1) {
    let arg = argv[i];
    if (!arg) continue;

    if (shortMap[arg]) arg = shortMap[arg];

    if (arg === '--') {
      args._.push(...argv.slice(i + 1));
      break;
    }

    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      let key = eq === -1 ? arg : arg.slice(0, eq);
      let inlineValue = eq === -1 ? null : arg.slice(eq + 1);

      // Normalise --video_tick / --video-tick
      key = key.replace(/_/g, '-');

      if (boolean[key]) {
        args[boolean[key]] = true;
        continue;
      }

      if (valued[key]) {
        let value = inlineValue;
        if (value === null) {
          value = argv[i + 1];
          i += 1;
        }
        if (value === undefined) {
          warnings.push(`Missing value for ${key}`);
          continue;
        }
        args[valued[key]] = value;
        continue;
      }

      if (numeric[key]) {
        const [prop, min, max] = numeric[key];
        let value = inlineValue;
        if (value === null) {
          value = argv[i + 1];
          i += 1;
        }
        const parsed = Number(value);
        if (!Number.isFinite(parsed)) {
          warnings.push(`Invalid number for ${key}: ${value} (using default)`);
        } else {
          const clamped = Math.max(min, Math.min(max, parsed));
          if (clamped !== parsed) warnings.push(`${key} clamped to ${clamped}`);
          args[prop] = clamped;
        }
        continue;
      }

      warnings.push(`Unknown option ignored: ${key}`);
      continue;
    }

    args._.push(arg);
  }

  if (!args.token && args._.length > 0) args.token = args._[0];
  if (!args.token && args._.length > 1) {
    warnings.push('Only one token argument is used; extra arguments ignored');
  }
  if (args.interval > MAX_SAFE_HEARTBEAT_SECONDS) args.interval = MAX_SAFE_HEARTBEAT_SECONDS;

  return { args, warnings };
}

/* ==========================================================================
 * 5. .env HANDLING
 * ========================================================================== */

const ENV_HEADER = `# Discord Quest Tracker & Helper CLI
# ⚠️  Never commit this file. It is listed in .gitignore.
# Get your token: Discord in the browser → F12 → Network → any /api request →
# copy the "authorization" request header value.
`;

/** Parse a .env file without any dependency. Returns a plain object. */
function parseEnvFile(filePath) {
  const result = {};
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    return result;
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    value = value.replace(/\s+#.*$/, '');
    result[match[1]] = value;
  }
  return result;
}

function candidateEnvFiles(args) {
  const list = [];
  if (args.envFile) list.push(path.resolve(process.cwd(), args.envFile));
  if (process.env.DISCORD_ENV_FILE) list.push(path.resolve(process.cwd(), process.env.DISCORD_ENV_FILE));
  list.push(path.resolve(process.cwd(), '.env'));
  if (path.resolve(SCRIPT_DIR) !== path.resolve(process.cwd())) {
    list.push(path.resolve(SCRIPT_DIR, '.env'));
  }
  list.push(path.resolve(SCRIPT_DIR, '..', '.env'));
  return [...new Set(list)];
}

/** Token keys are handled separately, so they are not injected into process.env. */
const TOKEN_ENV_KEYS = new Set(['DISCORD_TOKEN', 'TOKEN', 'DISCORD_USER_TOKEN']);

/**
 * Load the first .env file we can find and mirror its keys into process.env
 * (without overwriting variables the shell already set), so options such as
 * QUEST_INTERVAL / DISCORD_API_* work from .env too.
 */
function loadEnv(args) {
  for (const file of candidateEnvFiles(args)) {
    if (!fs.existsSync(file)) continue;
    const parsed = parseEnvFile(file);
    for (const [key, value] of Object.entries(parsed)) {
      if (TOKEN_ENV_KEYS.has(key)) continue;
      if (process.env[key] === undefined) process.env[key] = value;
    }
    const token = parsed.DISCORD_TOKEN || parsed.TOKEN || parsed.DISCORD_USER_TOKEN;
    if (token) {
      if (STATE.debug) OUT.line(c.gray(`  · token loaded from ${file}`));
      return { token, file };
    }
  }
  return { token: null, file: null };
}

/** Find `--env <file>` / `--env=<file>` before full argument parsing. */
function scanEnvArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--env') return argv[i + 1] || null;
    if (arg.startsWith('--env=')) return arg.slice('--env='.length) || null;
  }
  return null;
}

/** Write/update DISCORD_TOKEN inside a .env file with mode 0600. */
function saveTokenToEnv(token, filePath) {
  const line = `DISCORD_TOKEN=${token}`;
  let content = '';
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    content = ENV_HEADER;
  }

  if (/^DISCORD_TOKEN=.*$/m.test(content)) {
    content = content.replace(/^DISCORD_TOKEN=.*$/m, line);
  } else {
    if (content.length > 0 && !content.endsWith('\n')) content += '\n';
    content += `${line}\n`;
  }

  fs.writeFileSync(filePath, content, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch (err) {
    /* Windows may not support chmod; ignore. */
  }
}

/* ==========================================================================
 * 6. TOKEN ACQUISITION (arg → env → .env → hidden prompt)
 * ========================================================================== */

function sanitizeToken(value) {
  if (!value) return null;
  let token = String(value).trim();
  if (!token) return null;
  token = token.replace(/^['"]|['"]$/g, '').trim();
  token = token.replace(/^(Authorization|Bearer|Bot)\s*[:=]?\s*/i, '').trim();
  token = token.replace(/^['"]|['"]$/g, '').trim();
  return token || null;
}

/** Simple one-line prompt (used by the .env save question). */
function promptLine(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(String(answer).trim());
    });
  });
}

/**
 * Read a secret from the terminal without echoing it.
 * Falls back to a plain prompt when stdin is not a TTY (pipes / CI).
 */
function promptSecret(question) {
  if (!process.stdin.isTTY) {
    OUT.error(c.gray('  (stdin is not a terminal — the token will be visible)'));
    return promptLine(question);
  }

  return new Promise((resolve) => {
    const stdin = process.stdin;
    let value = '';
    let escapeState = 0;
    let finished = false;

    const cleanup = () => {
      if (finished) return;
      finished = true;
      stdin.removeListener('data', onData);
      try {
        stdin.setRawMode(false);
      } catch (err) {
        /* ignore */
      }
      stdin.pause();
    };

    const onData = (chunk) => {
      const text = String(chunk);
      for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (escapeState === 1) {
          escapeState = ch === '[' ? 2 : 0;
          continue;
        }
        if (escapeState === 2) {
          if (ch >= '@' && ch <= '~') escapeState = 0;
          continue;
        }
        if (ch === '\u001b') {
          escapeState = 1;
          continue;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stdout.write('\n');
          // Hand any remaining buffered input (fast paste / scripted feeds)
          // back to the stream for the next prompt.
          const rest = text.slice(i + 1);
          if (rest && typeof stdin.unshift === 'function' && !stdin.destroyed) {
            try {
              stdin.unshift(rest);
            } catch (err) {
              /* ignore */
            }
          }
          resolve(sanitizeToken(value) || '');
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          process.stdout.write('\n');
          OUT.error(c.yellow('Cancelled.'));
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        if (ch === '\u0016') continue; // Ctrl+V — the paste itself arrives separately
        if (ch >= ' ') {
          value += ch;
          process.stdout.write('•');
        }
      }
    };

    process.stdout.write(question);
    try {
      stdin.setRawMode(true);
      stdin.resume();
      stdin.setEncoding('utf8');
      stdin.on('data', onData);
    } catch (err) {
      cleanup();
      promptLine('').then(resolve);
    }
  });
}

async function resolveToken(args) {
  const fromFlag = sanitizeToken(args.token);
  if (fromFlag) return { token: fromFlag, source: 'CLI argument' };

  const fromEnvVar = sanitizeToken(process.env.DISCORD_TOKEN) || sanitizeToken(process.env.DISCORD_USER_TOKEN);
  if (fromEnvVar) return { token: fromEnvVar, source: 'environment variable' };

  const env = loadEnv(args);
  if (env.token) return { token: sanitizeToken(env.token), source: `.env (${env.file})` };

  if (!process.stdin.isTTY) {
    throw new CliError(
      'No Discord token found.\n' +
        '  Pass it as an argument, set DISCORD_TOKEN, or create a .env file:\n' +
        '    DISCORD_TOKEN=your_token_here',
      { exitCode: 2, hint: 'cp .env.example .env  # then edit it' },
    );
  }

  section('TOKEN REQUIRED', '🔑');
  OUT.line(c.gray('  How to get it: open Discord in your browser → F12 → Network tab →'));
  OUT.line(c.gray('  click any request to /api → copy the "authorization" header value.'));
  OUT.line('');
  OUT.line(c.yellow('  ⚠️  A token grants full access to your account. Never share it.'));
  OUT.line('');

  const token = await promptSecret('  Paste your Discord token (hidden): ');
  if (!token) {
    throw new CliError('No token provided.', { exitCode: 2 });
  }

  const envPath = path.resolve(process.cwd(), '.env');
  const answer = (await promptLine(`  Save it to ${envPath} for next time? [Y/n] `)).toLowerCase();
  if (answer === '' || answer === 'y' || answer === 'yes') {
    try {
      saveTokenToEnv(token, envPath);
      OUT.line(c.green(`  ${glyphs().ok} Saved to ${envPath} (permissions 600, git-ignored)`));
    } catch (err) {
      OUT.line(c.yellow(`  ! Could not write ${envPath}: ${err.message}`));
    }
  }
  OUT.line('');
  return { token, source: 'interactive prompt' };
}

/* ==========================================================================
 * 7. ERRORS
 * ========================================================================== */

class CliError extends Error {
  constructor(message, { exitCode = 1, hint = null, cause = null } = {}) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
    this.hint = hint;
    this.cause = cause;
  }
}

class HttpError extends CliError {
  constructor(message, { status, method, path: reqPath, code = null, body = null, retryAfter = null, retryable = false } = {}) {
    super(message, { exitCode: status === 401 || status === 403 ? 3 : 1 });
    this.name = 'HttpError';
    this.status = status;
    this.method = method;
    this.path = reqPath;
    this.code = code;
    this.body = body;
    this.retryAfter = retryAfter;
    this.retryable = retryable;
  }
}

function describeRequestError(err) {
  if (err instanceof HttpError) {
    if (err.status === 401) {
      return {
        message: 'Discord rejected the token (401 Unauthorized).',
        hint: 'The token is invalid, expired, or was copied incompletely. Copy it again; it changes when you log out.',
      };
    }
    if (err.status === 403) {
      return {
        message: `Discord refused the request (403 Forbidden) for ${err.method} ${err.path}.`,
        hint: err.code === 40001
          ? 'This session was rejected — Discord requires a real client session for this call.'
          : 'Your account may not have access to this resource.',
      };
    }
    if (err.status === 404) {
      return {
        message: `Not found (404) for ${err.method} ${err.path}.`,
        hint: 'The quest may have expired, or the API version changed. Try updating the tool.',
      };
    }
    if (err.status === 429) {
      return { message: 'Still rate limited after several retries.', hint: 'Wait a few minutes and try again.' };
    }
    if (err.status >= 500) {
      return { message: `Discord server error (${err.status}).`, hint: 'This is usually temporary — try again shortly.' };
    }
    return { message: err.message, hint: null };
  }

  const code = err && err.code;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return { message: 'Cannot resolve discord.com — DNS problem.', hint: 'Check your internet connection or DNS settings.' };
  }
  if (code === 'ECONNREFUSED') {
    return { message: 'Connection refused by discord.com.', hint: 'A firewall or proxy is blocking the request.' };
  }
  if (code === 'ETIMEDOUT' || code === 'QUEST_TIMEOUT') {
    return { message: 'The request timed out.', hint: 'Your network is slow or unstable — try again.' };
  }
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED') {
    return {
      message: 'The connection to discord.com was closed before the response finished.',
      hint: 'A firewall, VPN, proxy or antivirus is interfering with HTTPS — try again or switch network.',
    };
  }
  if (code === 'CERT_HAS_EXPIRED' || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
    return { message: 'TLS certificate validation failed.', hint: 'A proxy or antivirus is intercepting HTTPS traffic.' };
  }
  return { message: err && err.message ? err.message : String(err), hint: null };
}

/* ==========================================================================
 * 8. HTTP TRANSPORT (https.request, retries, 429, timeouts)
 * ========================================================================== */

let lastRequestAt = 0;

function buildSuperProperties() {
  const platform = process.platform;
  const osName = platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'Mac OS X' : 'Linux';
  const props = {
    os: osName,
    browser: 'Discord Client',
    device: '',
    system_locale: 'en-US',
    client_version: '1.0.9175',
    release_channel: 'stable',
    os_version:
      platform === 'win32'
        ? '10.0.22631'
        : platform === 'darwin'
          ? '14.5.0'
          : os.release(),
    os_arch: process.arch === 'arm64' ? 'arm64' : 'x64',
    app_build_number: '392699',
    client_build_number: 392699,
    native_build_number: 53412,
    client_launch_id: `${Math.random().toString(36).slice(2)}-launch`,
    client_heartbeat_session_id: `${Math.random().toString(36).slice(2)}-session`,
  };
  // A client_launch_id must look like a UUID to the client; this is cosmetic.
  props.client_launch_id = `00000000-0000-4000-8000-${Date.now().toString(16).slice(-12).padStart(12, '0')}`;
  return Buffer.from(JSON.stringify(props), 'utf8').toString('base64');
}

function defaultUserAgent() {
  const platform = process.platform;
  const osPart =
    platform === 'win32'
      ? 'Windows NT 10.0; Win64; x64'
      : platform === 'darwin'
        ? 'Macintosh; Intel Mac OS X 10_15_7'
        : 'X11; Linux x86_64';
  return (
    process.env.DISCORD_USER_AGENT ||
    `Mozilla/5.0 (${osPart}) AppleWebKit/537.36 (KHTML, like Gecko) ` +
      'discord/1.0.9175 Chrome/128.0.6613.186 Electron/32.2.7 Safari/537.36'
  );
}

const SUPER_PROPERTIES = buildSuperProperties();
const USER_AGENT = defaultUserAgent();
const timezone = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch (err) {
    return 'UTC';
  }
})();

/** Enforce a minimum gap between requests so we never sprint into a 429. */
async function throttle() {
  const wait = lastRequestAt + MIN_REQUEST_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();
}

function parseJsonSafe(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    return null;
  }
}

/**
 * Perform a single HTTPS request to the Discord API.
 * Resolves with the parsed JSON body (or raw text when the body isn't JSON).
 */
function rawRequest(method, apiPath, { token, body = null, timeout = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null || body === undefined ? null : JSON.stringify(body);

    const headers = {
      Accept: '*/*',
      'Accept-Language': 'en-US,en;q=0.9',
      'User-Agent': USER_AGENT,
      'X-Super-Properties': SUPER_PROPERTIES,
      'X-Discord-Locale': 'en-US',
      'X-Discord-Timezone': timezone,
      'X-Debug-Options': 'bugReporterEnabled',
    };
    if (token) headers.Authorization = token;
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const [host, portPart] = API_HOST_RAW.split(':');
    const isHttps = API_PROTOCOL !== 'http';
    const options = {
      host,
      port: portPart ? Number(portPart) : isHttps ? 443 : 80,
      path: `${API_PREFIX}${apiPath}`,
      method,
      headers,
      agent: isHttps ? httpsAgent : httpAgent,
    };

    if (STATE.debug) {
      const safeHeaders = { ...headers, Authorization: headers.Authorization ? '<redacted>' : '(none)' };
      OUT.line(c.gray(`  · → ${method} ${options.path}`));
      if (payload) OUT.line(c.gray(`    body: ${payload.slice(0, 400)}`));
      OUT.line(c.gray(`    headers: ${JSON.stringify(safeHeaders).slice(0, 400)}`));
    }

    const transport = isHttps ? https : http;
    let settled = false;

    const req = transport.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        if (settled) return;
        settled = true;

        const text = Buffer.concat(chunks).toString('utf8');
        const parsed = parseJsonSafe(text);
        const status = res.statusCode || 0;

        if (STATE.debug) {
          OUT.line(
            c.gray(
              `  · ← ${status} ${method} ${apiPath}  rl-remaining=${res.headers['x-ratelimit-remaining'] || '?'} ` +
                `rl-reset-after=${res.headers['x-ratelimit-reset-after'] || '?'}`,
            ),
          );
        }

        if (status >= 200 && status < 300) {
          resolve(parsed === null ? text : parsed);
          return;
        }

        const retryAfterHeader = Number(res.headers['x-ratelimit-reset-after']);
        const retryAfterBody = parsed && Number(parsed.retry_after);
        const retryAfter = Number.isFinite(retryAfterBody) && retryAfterBody > 0
          ? retryAfterBody
          : Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
            ? retryAfterHeader
            : 1;

        const discordMessage = parsed && parsed.message ? parsed.message : text.slice(0, 200);
        reject(
          new HttpError(`${status} ${discordMessage || 'Unknown error'} (${method} ${apiPath})`, {
            status,
            method,
            path: apiPath,
            code: parsed && parsed.code ? parsed.code : null,
            body: parsed || text,
            retryAfter,
            retryable: status >= 500,
          }),
        );
      });
      res.on('error', (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
    });

    req.setTimeout(timeout, () => {
      if (settled) return;
      settled = true;
      const err = new Error(`Request timed out after ${timeout} ms`);
      err.code = 'QUEST_TIMEOUT';
      req.destroy(err);
      reject(err);
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });

    if (payload !== null) req.write(payload);
    req.end();
  });
}

const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 4 });
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });

/**
 * Request with retry handling:
 *  - 429 → honour retry_after with a visible countdown (up to 5 tries)
 *  - 5xx / network errors → exponential backoff (up to 3 tries)
 */
async function request(method, apiPath, options = {}) {
  if (STATE.demo) return demoRequest(method, apiPath, options.body);

  const maxRateLimitRetries = 5;
  const maxTransientRetries = 3;
  let rlAttempts = 0;
  let transientAttempts = 0;

  for (;;) {
    await throttle();
    try {
      return await rawRequest(method, apiPath, options);
    } catch (err) {
      if (err instanceof HttpError && err.status === 429 && rlAttempts < maxRateLimitRetries) {
        rlAttempts += 1;
        const waitMs = Math.ceil((err.retryAfter || 1) * 1000) + 250;
        await countdown(
          `Rate limited (429) on ${method} ${apiPath} — retrying in ${Math.ceil(waitMs / 1000)}s ` +
            `(${rlAttempts}/${maxRateLimitRetries})`,
          waitMs,
        );
        continue;
      }

      const isTransient =
        (err instanceof HttpError && err.status >= 500) ||
        (!(err instanceof HttpError) && err && !['ENOTFOUND', 'CERT_HAS_EXPIRED'].includes(err.code));

      if (isTransient && transientAttempts < maxTransientRetries) {
        transientAttempts += 1;
        const waitMs = Math.min(8000, 500 * 2 ** (transientAttempts - 1));
        OUT.error(
          c.yellow(
            `  ! ${err.message} — retrying in ${(waitMs / 1000).toFixed(1)}s ` +
              `(${transientAttempts}/${maxTransientRetries})`,
          ),
        );
        await sleep(waitMs);
        continue;
      }

      throw err;
    }
  }
}

/** Sleep while showing a live countdown on the current line. */
async function countdown(label, ms) {
  const totalSeconds = Math.ceil(ms / 1000);

  // Piped / CI output gets a single line; terminals get a live countdown.
  if (!process.stdout.isTTY) {
    OUT.error(c.yellow(`  ${label}`));
    await sleep(ms);
    return;
  }

  for (let remaining = totalSeconds; remaining > 0; remaining -= 1) {
    OUT.redraw(c.yellow(`  ${label.replace(/retrying in \d+s/, `retrying in ${remaining}s`)} `));
    await sleep(1000);
  }
  OUT.endRedraw();
}

/* ==========================================================================
 * 9. DISCORD QUEST API WRAPPER
 * ========================================================================== */

function createApi(token) {
  return {
    token,

    getMe() {
      return request('GET', '/users/@me', { token });
    },

    getQuests() {
      return request('GET', '/quests/@me', { token });
    },

    enroll(questId, extra = null) {
      const body = { location: 11 };
      if (extra && extra.trafficMetadataSealed) body.traffic_metadata_sealed = extra.trafficMetadataSealed;
      return request('POST', `/quests/${questId}/enroll`, { token, body });
    },

    heartbeat(questId, { streamKey = null, applicationId = null, terminal = false }) {
      const body = { terminal };
      if (streamKey) body.stream_key = streamKey;
      if (applicationId) body.application_id = applicationId;
      return request('POST', `/quests/${questId}/heartbeat`, { token, body });
    },

    videoProgress(questId, timestamp) {
      return request('POST', `/quests/${questId}/video-progress`, { token, body: { timestamp } });
    },

    claimReward(questId) {
      return request('POST', `/quests/${questId}/claim-reward`, { token, body: { platform: 0, location: 11 } });
    },

    /** Resolve a stream key (`call:<channelId>:1`) from a DM or voice channel. */
    async resolveStreamKey() {
      if (this._streamKey !== undefined) return this._streamKey;
      this._streamKey = null;

      try {
        const channels = await request('GET', '/users/@me/channels', { token });
        const dm = Array.isArray(channels) ? channels.find((ch) => ch && ch.type === 1) : null;
        if (dm) {
          this._streamKey = `call:${dm.id}:1`;
          return this._streamKey;
        }
      } catch (err) {
        if (err instanceof HttpError && (err.status === 401 || err.status === 403)) throw err;
        if (STATE.debug) OUT.line(c.gray(`  · DM lookup failed: ${err.message}`));
      }

      try {
        const guilds = await request('GET', '/users/@me/guilds', { token });
        const guildList = Array.isArray(guilds) ? guilds.slice(0, 5) : [];
        for (const guild of guildList) {
          let channels = null;
          try {
            channels = await request('GET', `/guilds/${guild.id}/channels`, { token });
          } catch (err) {
            continue;
          }
          const voice = Array.isArray(channels) ? channels.find((ch) => ch && ch.type === 2) : null;
          if (voice) {
            this._streamKey = `guild:${guild.id}:${voice.id}:1`;
            return this._streamKey;
          }
        }
      } catch (err) {
        if (STATE.debug) OUT.line(c.gray(`  · guild lookup failed: ${err.message}`));
      }

      return this._streamKey;
    },
  };
}

/* ==========================================================================
 * 10. QUEST MODEL (normalising snake_case API + camelCase client objects)
 * ========================================================================== */

function pick(obj, ...keys) {
  if (!obj) return undefined;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
}

const TASK_PRIORITY = [
  'WATCH_VIDEO',
  'PLAY_ON_DESKTOP',
  'PLAY_ACTIVITY',
  'STREAM_ON_DESKTOP',
  'WATCH_VIDEO_ON_MOBILE',
  'ACHIEVEMENT_IN_ACTIVITY',
  'PLAY_ON_XBOX',
  'PLAY_ON_PLAYSTATION',
];

function getTaskMap(config) {
  const v2 = pick(config, 'task_config_v2', 'taskConfigV2');
  const v1 = pick(config, 'task_config', 'taskConfig');
  if (v2 && v2.tasks && Object.keys(v2.tasks).length > 0) return v2.tasks;
  if (v1 && v1.tasks) return v1.tasks;
  return {};
}

function readProgressValue(userStatus, taskType) {
  if (!userStatus) return 0;
  const progress = pick(userStatus, 'progress') || {};
  // Only fall back to "any task" when the caller did not name one — otherwise a
  // quest with two tasks would report the wrong task's progress.
  const entry = taskType ? progress[taskType] : Object.values(progress)[0];
  const value = entry && pick(entry, 'value');
  if (typeof value === 'number' && Number.isFinite(value)) return value;

  const streamSeconds = pick(userStatus, 'stream_progress_seconds', 'streamProgressSeconds');
  if (typeof streamSeconds === 'number' && Number.isFinite(streamSeconds)) return streamSeconds;
  return 0;
}

function pickTaskType(tasks, userStatus) {
  const keys = Object.keys(tasks || {});
  if (keys.length === 0) return null;
  const withProgress = keys.filter((key) => readProgressValue(userStatus, key) > 0);
  const pool = withProgress.length > 0 ? withProgress : keys;
  for (const candidate of TASK_PRIORITY) {
    if (pool.includes(candidate)) return candidate;
  }
  return pool[0];
}

function readReward(config) {
  const rewardsConfig = pick(config, 'rewards_config', 'rewardsConfig') || {};
  const rewards = pick(rewardsConfig, 'rewards') || [];
  const names = [];
  for (const reward of rewards) {
    const messages = pick(reward, 'messages') || {};
    const orbs = pick(reward, 'orb_quantity', 'orbQuantity');
    const name =
      pick(messages, 'name', 'name_short', 'nameShort') ||
      (orbs ? `${orbs} Orbs` : null);
    if (name && !names.includes(name)) names.push(name);
  }
  return names.join(' + ');
}

function normalizeQuest(raw) {
  const config = pick(raw, 'config') || {};
  const userStatus = pick(raw, 'user_status', 'userStatus') || null;
  const tasks = getTaskMap(config);
  const taskType = pickTaskType(tasks, userStatus) || 'UNKNOWN';
  const task = tasks[taskType] || {};

  let target = Number(pick(task, 'target') || 0);
  if (!target) {
    const legacyMinutes = Number(pick(config, 'stream_duration_requirement_minutes') || 0);
    if (legacyMinutes > 0) target = legacyMinutes * 60;
  }

  let progress = readProgressValue(userStatus, taskType);
  if (target > 0) progress = Math.min(progress, target);

  const enrolledAt = pick(userStatus, 'enrolled_at', 'enrolledAt') || null;
  const completedAt = pick(userStatus, 'completed_at', 'completedAt') || null;
  const claimedAt = pick(userStatus, 'claimed_at', 'claimedAt') || null;
  const dismissedAt = pick(userStatus, 'dismissed_at', 'dismissedAt') || null;
  const expiresAt = pick(config, 'expires_at', 'expiresAt') || null;
  const expired = expiresAt ? new Date(expiresAt).getTime() <= Date.now() : false;

  const application = pick(config, 'application') || {};
  const messages = pick(config, 'messages') || {};
  const applicationId = pick(application, 'id') ? String(pick(application, 'id')) : pick(raw, 'application_id', 'applicationId') || null;

  let status;
  if (completedAt) status = claimedAt ? 'claimed' : 'completed';
  else if (!userStatus) status = 'available';
  else if (expired) status = 'expired';
  else if (target > 0 && progress >= target) status = 'ready';
  else if (enrolledAt) status = 'in_progress';
  else status = 'available';

  return {
    id: String(pick(raw, 'id') || ''),
    name:
      pick(messages, 'quest_name', 'questName') ||
      pick(messages, 'name') ||
      pick(application, 'name') ||
      'Unknown quest',
    applicationName: pick(application, 'name') || 'Unknown app',
    applicationId,
    taskType,
    target,
    progress,
    percent: target > 0 ? Math.min(100, (progress / target) * 100) : 0,
    status,
    enrolledAt,
    completedAt,
    claimedAt,
    dismissedAt,
    expiresAt,
    expired,
    reward: readReward(config),
    configVersion: Number(pick(config, 'config_version', 'configVersion') || 1),
    trafficMetadataSealed: pick(raw, 'traffic_metadata_sealed', 'trafficMetadataSealed') || null,
    raw,
  };
}

function sortQuests(quests) {
  const rank = { ready: 0, in_progress: 1, available: 2, completed: 3, claimed: 4, expired: 5 };
  return [...quests].sort((a, b) => {
    const diff = (rank[a.status] ?? 9) - (rank[b.status] ?? 9);
    if (diff !== 0) return diff;
    const aExp = a.expiresAt ? new Date(a.expiresAt).getTime() : Infinity;
    const bExp = b.expiresAt ? new Date(b.expiresAt).getTime() : Infinity;
    return aExp - bExp;
  });
}

function isActionable(quest) {
  return quest.status === 'in_progress' || quest.status === 'ready' || quest.status === 'available';
}

function countByStatus(quests) {
  return quests.reduce(
    (acc, quest) => {
      acc[quest.status] = (acc[quest.status] || 0) + 1;
      return acc;
    },
    { in_progress: 0, ready: 0, available: 0, completed: 0, claimed: 0, expired: 0 },
  );
}

/* ==========================================================================
 * 11. RENDERING
 * ========================================================================== */

function renderUser(user) {
  const name = user.global_name || user.username || 'unknown';
  const discriminator = user.discriminator && user.discriminator !== '0' ? `#${user.discriminator}` : '';
  const verified = user.verified ? c.green(` ${glyphs().ok} verified`) : '';
  OUT.line(
    `  ${c.green(glyphs().ok)} Signed in as ${c.bold(`${name}${discriminator}`)}` +
      `${c.gray(` (${user.id})`)}${verified}`,
  );
}

function renderSummary(quests) {
  const counts = countByStatus(quests);
  section('SUMMARY', '📊');
  const cells = [
    `${c.cyan(String(counts.in_progress).padStart(2))}  in progress`,
    `${c.green(String(counts.ready).padStart(2))}  ready to claim`,
    `${c.yellow(String(counts.available).padStart(2))}  not started`,
    `${c.green(String(counts.completed + counts.claimed).padStart(2))}  completed`,
    `${c.red(String(counts.expired).padStart(2))}  expired`,
  ];
  OUT.line(`  ${cells.join(c.gray('   ·   '))}`);
  OUT.line(c.gray(`  ${quests.length} quest${quests.length === 1 ? '' : 's'} on this account`));
}

function renderQuestBlock(quest, index) {
  const number = index === null ? c.gray('   ') : c.bold(c.cyan(`[${String(index).padStart(2)}]`));
  const expiry = quest.expiresAt
    ? `${c.gray(fmtDate(quest.expiresAt))} ${c.gray(`(${fmtRelative(quest.expiresAt)})`)}`
    : c.gray('no expiry');

  OUT.line('');
  OUT.line(`${number} ${taskIcon(quest.taskType)}  ${c.bold(quest.name)}    ${statusBadge(quest.status)}`);

  const rows = [];
  rows.push(['App', c.cyan(quest.applicationName)]);
  rows.push(['Task', `${taskLabel(quest.taskType)}${quest.target ? c.gray(` · ${fmtDuration(quest.target, { compact: true })} required`) : ''}`]);
  if (quest.target > 0) {
    rows.push([
      'Progress',
      `${progressBar(quest.progress, quest.target)}  ${c.gray(
        `${fmtDuration(quest.progress, { compact: true })} / ${fmtDuration(quest.target, { compact: true })}`,
      )}`,
    ]);
  }
  if (quest.reward) rows.push(['Reward', c.magenta(quest.reward)]);
  rows.push(['Expires', expiry]);

  for (const [label, value] of rows) {
    OUT.line(`     ${c.gray(padEnd(label, 9))}${value}`);
  }

  if (quest.completedAt) {
    OUT.line(`     ${c.gray(padEnd('Done', 9))}${c.green(fmtDate(quest.completedAt))}`);
  }
}

function renderQuestList(quests) {
  const actionable = quests.filter(isActionable);
  const finished = quests.filter((q) => !isActionable(q));

  section('QUESTS YOU CAN COMPLETE', '🎯');
  if (actionable.length === 0) {
    OUT.line(c.gray('  Nothing to do — no active or available quests right now.'));
  } else {
    actionable.forEach((quest, i) => renderQuestBlock(quest, i + 1));
  }

  if (finished.length > 0) {
    section('FINISHED / EXPIRED', '🗂');
    for (const quest of finished) renderQuestBlock(quest, null);
  }

  if (actionable.length > 0) {
    OUT.line('');
    OUT.line(
      c.gray(
        '  Pick by number in the menu below. Video quests advance in real time;',
      ),
    );
    OUT.line(
      c.gray('  play/stream quests need heartbeats to stay inside Discord\'s credit window.'),
    );
  }
}

function buildActionIndex(quests) {
  return quests.filter(isActionable);
}

function warnIfEnrollmentBlocked(response) {
  const blockedUntil = response && pick(response, 'quest_enrollment_blocked_until', 'questEnrollmentBlockedUntil');
  if (!blockedUntil) return;
  const when = new Date(blockedUntil).getTime();
  if (Number.isNaN(when) || when <= Date.now()) return;
  OUT.line('');
  OUT.line(c.yellow(`  ! Discord has blocked quest enrollment on this account until ${fmtDate(blockedUntil)}.`));
  OUT.line(c.gray('    Existing quests can still progress; new ones cannot be accepted yet.'));
}

function renderOverview(user, quests, { withBanner = false } = {}) {
  if (withBanner) banner();
  if (user) renderUser(user);
  renderSummary(quests);
  renderQuestList(quests);
  OUT.line('');
  OUT.line(rule());
}

/* ==========================================================================
 * 12. INTERACTIVE MENU
 * ========================================================================== */

function interactive() {
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

function makePrompter() {
  let rl = null;
  return {
    ask(question) {
      if (!rl) {
        rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      }
      if (rl.closed) return Promise.resolve('q');
      return new Promise((resolve) => {
        let settled = false;
        const done = (value) => {
          if (settled) return;
          settled = true;
          resolve(String(value).trim());
        };
        rl.question(question, done);
        // Ctrl+D / end of input should quit the menu instead of hanging.
        rl.once('close', () => done('q'));
      });
    },
    close() {
      if (rl) {
        try {
          rl.close();
        } catch (err) {
          /* ignore */
        }
        rl = null;
      }
    },
  };
}

function parseSelection(spec, quests) {
  const actionable = buildActionIndex(quests);
  const raw = String(spec || '').trim();
  if (!raw) return [];

  if (/^all$/i.test(raw)) return actionable;

  const chosen = [];
  const seen = new Set();
  const push = (quest) => {
    if (quest && !seen.has(quest.id)) {
      seen.add(quest.id);
      chosen.push(quest);
    }
  };

  for (const part of raw.split(/[\s,]+/).filter(Boolean)) {
    const range = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      for (let i = Math.min(start, end); i <= Math.max(start, end); i += 1) push(actionable[i - 1]);
      continue;
    }

    // An exact quest id wins over the numeric index (snowflake ids are digits).
    const byId = quests.find((quest) => quest.id === part);
    if (byId) {
      push(byId);
      continue;
    }

    if (/^\d+$/.test(part)) {
      const index = Number(part);
      if (index >= 1 && index <= actionable.length) push(actionable[index - 1]);
      else OUT.line(c.yellow(`  ! No quest numbered ${index} in the list above`));
      continue;
    }
    const lower = part.toLowerCase();
    const byName = quests.filter((quest) => quest.name.toLowerCase().includes(lower));
    if (byName.length > 0) byName.forEach(push);
    else OUT.line(c.yellow(`  ! Nothing matched "${part}"`));
  }

  return chosen;
}

function menuPrompt() {
  return (
    `\n${c.bold('Commands')} ${c.gray('·')} ${c.cyan('1,3')} ${c.gray('complete quests')} ` +
    `${c.gray('·')} ${c.cyan('all')} ${c.gray('everything')} ` +
    `${c.gray('·')} ${c.cyan('r')} ${c.gray('refresh')} ` +
    `${c.gray('·')} ${c.cyan('i')} ${c.gray('info')} ` +
    `${c.gray('·')} ${c.cyan('q')} ${c.gray('quit')}\n` +
    `${c.bold('❯')} `
  );
}

/* ==========================================================================
 * 13. COMPLETION ENGINE
 * ========================================================================== */

class QuestRunner {
  constructor(api, args) {
    this.api = api;
    this.args = args;
    this.stopped = false;
    this.sessionActive = false;
    this.terminateActive = null;
    this.completedThisRun = [];
  }

  /** Called on Ctrl+C: let the current session close cleanly. */
  interrupt() {
    this.stopped = true;
    if (typeof this.terminateActive === 'function') {
      const fn = this.terminateActive;
      this.terminateActive = null;
      Promise.resolve()
        .then(fn)
        .catch(() => {});
    }
  }

  async runMany(quests) {
    this.sessionActive = true;
    try {
      return await this.runManyInner(quests);
    } finally {
      this.sessionActive = false;
    }
  }

  async runManyInner(quests) {
    for (const quest of quests) {
      if (this.stopped) {
        OUT.line(c.yellow('\n  Stopped — remaining quests were not touched.'));
        break;
      }
      try {
        await this.runOne(quest);
      } catch (err) {
        const info = describeRequestError(err);
        OUT.line('');
        OUT.line(c.red(`  ${glyphs().bad} ${quest.name}: ${info.message}`));
        if (info.hint) OUT.line(c.gray(`    ${info.hint}`));
        if (err instanceof HttpError && (err.status === 401 || err.status === 403)) {
          throw new CliError(info.message, { exitCode: 3, hint: info.hint });
        }
      }
    }
    return this.completedThisRun;
  }

  async runOne(quest) {
    this._lastDecile = -1;
    OUT.line('');
    OUT.line(rule());
    OUT.line(`${taskIcon(quest.taskType)}  ${c.bold(quest.name)}   ${c.gray(`(${quest.applicationName})`)}`);

    if (quest.status === 'completed' || quest.status === 'claimed') {
      OUT.line(c.green(`  ${glyphs().ok} Already completed — nothing to do.`));
      return null;
    }
    if (quest.status === 'expired') {
      OUT.line(c.red(`  ${glyphs().bad} This quest expired on ${fmtDate(quest.expiresAt)}.`));
      return null;
    }
    if (!quest.target || quest.target <= 0) {
      OUT.line(c.yellow(`  ! Could not read the task target for ${quest.taskType}.`));
      OUT.line(c.gray('    The quest config format may have changed (config v1 / v2).'));
      return null;
    }
    if (!isVideoTask(quest.taskType) && !isHeartbeatTask(quest.taskType)) {
      OUT.line(c.yellow(`  ! ${taskLabel(quest.taskType)} quests cannot be completed from the CLI.`));
      OUT.line(
        c.gray(
          quest.taskType === 'ACHIEVEMENT_IN_ACTIVITY'
            ? '    Achievement quests are validated by the app itself — open it in Discord.'
            : '    Console quests need a linked Xbox/PlayStation account playing the game.',
        ),
      );
      return null;
    }

    OUT.line(
      `  ${c.gray(padEnd('Task', 10))}${taskLabel(quest.taskType)}  ${c.gray('·')} ` +
        `${fmtDuration(quest.target, { compact: true })} required`,
    );
    OUT.line(
      `  ${c.gray(padEnd('Progress', 10))}${fmtDuration(quest.progress, { compact: true })} done ` +
        `(${quest.percent.toFixed(0)}%)`,
    );

    if (!quest.enrolledAt) {
      OUT.line(`  ${c.gray(padEnd('Enrolling', 10))}sending POST /quests/${quest.id}/enroll …`);
      try {
        await this.api.enroll(quest.id, quest);
        OUT.line(`  ${c.gray(padEnd('', 10))}${c.green(`${glyphs().ok} quest accepted`)}`);
        quest.enrolledAt = new Date().toISOString();
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) {
          OUT.line(c.red(`  ${glyphs().bad} Could not enroll: quest not found or expired.`));
          return null;
        }
        throw err;
      }
    }

    const result = isVideoTask(quest.taskType)
      ? await this.runVideoQuest(quest)
      : await this.runHeartbeatQuest(quest);

    if (result && result.completed) {
      this.completedThisRun.push(quest);
      OUT.endRedraw();
      OUT.line('');
      OUT.line(
        c.green(`  ${glyphs().ok} Quest complete!`) +
          (quest.reward ? c.green(`  ${c.bold(quest.reward)}`) : ''),
      );
      OUT.line(
        c.gray('    Delivery: Discord → Settings → Gift Inventory (or the Quests tab → Claim).'),
      );
      if (this.args.claim) await this.claimReward(quest);
      return result;
    }

    OUT.endRedraw();
    if (this.stopped) {
      OUT.line(c.yellow(`  ${glyphs().dot} Session closed at ${quest.percent.toFixed(0)}%.`));
      OUT.line(c.gray('    Progress is stored on Discord — run the tool again to continue.'));
    }
    return result;
  }

  /** WATCH_VIDEO / WATCH_VIDEO_ON_MOBILE — POST /quests/{id}/video-progress. */
  async runVideoQuest(quest) {
    const target = quest.target;
    let done = quest.progress;
    const enrolledAtMs = quest.enrolledAt ? new Date(quest.enrolledAt).getTime() : Date.now();
    const tickSeconds = this.args.videoTick;
    const speedScale = STATE.demo ? STATE.demoSpeed : 1;
    let lastSent = done;
    let failures = 0;

    OUT.line(`  ${c.gray(padEnd('Method', 10))}video-progress · 1 call every ~${tickSeconds}s (real-time pacing)`);
    OUT.line('');

    while (done < target) {
      if (this.stopped) return { completed: false };

      const elapsed = ((Date.now() - enrolledAtMs) / 1000) * speedScale;
      const maxAllowed = Math.floor(elapsed) + VIDEO_MAX_FUTURE_SECONDS;
      let nextTimestamp = Math.min(target, maxAllowed);
      // In demo mode the fake clock runs faster; animate a few steps anyway.
      if (STATE.demo) {
        const maxStep = Math.max(Math.ceil(target / 12), Math.ceil((STATE.demoSpeed * tickSeconds) / 2));
        nextTimestamp = Math.min(nextTimestamp, done + maxStep);
      }

      if (nextTimestamp <= done + 0.001) {
        this.renderProgress(quest, done, target);
        await sleep(Math.min(tickSeconds, 2) * 1000);
        continue;
      }

      let response;
      try {
        response = await this.api.videoProgress(quest.id, Math.round(nextTimestamp * 100) / 100);
        failures = 0;
      } catch (err) {
        failures += 1;
        if (failures >= 3) {
          OUT.endRedraw();
          OUT.line(c.yellow(`\n  ! video-progress was rejected ${failures} times (${err.message}).`));
          OUT.line(c.gray('    Falling back to heartbeats.'));
          return this.runHeartbeatQuest(quest);
        }
        await sleep(2000);
        continue;
      }

      const serverProgress = readServerProgress(response, quest.taskType);
      const serverCompleted = Boolean(pick(response || {}, 'completed_at', 'completedAt'));
      done = Math.max(done, serverProgress > 0 ? serverProgress : Math.round(nextTimestamp));
      lastSent = nextTimestamp;
      quest.progress = done;
      quest.percent = Math.min(100, (done / target) * 100);
      this.renderProgress(quest, done, target);

      if (serverCompleted || done >= target) {
        // One final call at the exact target closes the task cleanly.
        if (lastSent < target) {
          try {
            await this.api.videoProgress(quest.id, target);
          } catch (err) {
            /* the quest is already complete; ignore */
          }
        }
        quest.progress = target;
        quest.percent = 100;
        this.renderProgress(quest, target, target);
        return { completed: true };
      }

      await sleep(tickSeconds * 1000);
    }

    this.renderProgress(quest, target, target);
    return { completed: true };
  }

  /** PLAY_ON_DESKTOP / STREAM_ON_DESKTOP / PLAY_ACTIVITY — POST /quests/{id}/heartbeat. */
  async runHeartbeatQuest(quest) {
    const target = quest.target;
    let done = quest.progress;
    const intervalSeconds = STATE.demo ? Math.min(this.args.interval, 2) : this.args.interval;
    const speedScale = STATE.demo ? STATE.demoSpeed : 1;
    let staleBeats = 0;
    let beats = 0;

    const streamKey = await this.api.resolveStreamKey();
    OUT.line(
      `  ${c.gray(padEnd('Method', 10))}heartbeat · 1 call every ${intervalSeconds}s ` +
        `${streamKey ? c.gray(`(stream key ${streamKey.replace(/:\d+$/, ':<user>')})`) : c.gray('(no stream key found)')}`,
    );

    const sendBeat = async (terminal) => {
      const response = await this.api.heartbeat(quest.id, {
        streamKey,
        applicationId: quest.applicationId,
        terminal,
      });
      const value = readServerProgress(response, quest.taskType);
      const completed = Boolean(pick(response || {}, 'completed_at', 'completedAt'));
      return { value, completed };
    };

    let terminalSent = false;
    this.terminateActive = async () => {
      if (terminalSent) return;
      terminalSent = true;
      try {
        await sendBeat(true);
        OUT.line(c.gray(`\n  · terminal heartbeat sent — session closed at ${quest.percent.toFixed(0)}%`));
      } catch (err) {
        /* best effort */
      }
    };

    try {
      // Opening beat
      let response;
      try {
        response = await sendBeat(false);
      } catch (err) {
        if (err instanceof HttpError && (err.status === 401 || err.status === 403)) {
          throw new CliError(
            `Discord rejected the heartbeat (${err.status}). Raw-HTTP heartbeats are not always accepted.`,
            {
              exitCode: 3,
              hint:
                'Use the Discord desktop app and its DevTools console, or a client mod that replays heartbeats ' +
                'from the real session. Some accounts simply cannot use this endpoint from outside the client.',
            },
          );
        }
        throw err;
      }
      beats += 1;
      if (response.value > 0) done = Math.max(done, Math.min(response.value, target));
      if (response.completed) {
        // Close the session so Discord stops waiting for beats.
        terminalSent = true;
        try {
          await sendBeat(true);
        } catch (err) {
          if (STATE.debug) OUT.line(c.gray(`  · terminal heartbeat failed: ${err.message}`));
        }
        quest.progress = target;
        quest.percent = 100;
        this.renderProgress(quest, target, target);
        return { completed: true };
      }
      this.renderProgress(quest, done, target);

      while (done < target) {
        if (this.stopped) return { completed: false };
        await sleep(intervalSeconds * 1000);
        if (this.stopped) return { completed: false };

        let beat;
        try {
          beat = await sendBeat(false);
          beats += 1;
        } catch (err) {
          OUT.endRedraw();
          throw err;
        }

        const advanced = beat.value > done;
        done = Math.max(done, Math.min(beat.value, target));
        quest.progress = done;
        quest.percent = Math.min(100, (done / target) * 100);
        this.renderProgress(quest, done, target);

        if (beat.completed || done >= target) break;

        staleBeats = advanced ? 0 : staleBeats + 1;
        if (staleBeats >= 3) {
          OUT.endRedraw();
          OUT.line('');
          OUT.line(c.yellow(`  ! Progress stopped moving after ${beats} heartbeats (Discord is not crediting them).`));
          OUT.line(c.gray('    Tips: keep the Discord desktop client running, or accept the quest in-app first.'));
          return { completed: false };
        }
      }

      // Closing beat at 100% (skipped if Ctrl+C already closed the session)
      this.terminateActive = null;
      if (!terminalSent) {
        terminalSent = true;
        try {
          await sendBeat(true);
        } catch (err) {
          if (STATE.debug) OUT.line(c.gray(`  · terminal heartbeat failed: ${err.message}`));
        }
      }

      quest.progress = target;
      quest.percent = 100;
      this.renderProgress(quest, target, target);
      return { completed: true };
    } finally {
      this.terminateActive = null;
    }
  }

  renderProgress(quest, done, target) {
    const elapsedRatio = target > 0 ? done / target : 0;
    const remaining = Math.max(0, target - done);
    const text =
      `  ${c.gray(padEnd('Progress', 10))}${progressBar(done, target)} ` +
      `${fmtDuration(done, { compact: true })} / ${fmtDuration(target, { compact: true })}` +
      `${remaining > 0 ? c.gray(`   ${fmtDuration(remaining, { compact: true })} left`) : c.green('   done')}`;

    if (process.stdout.isTTY) {
      OUT.redraw(text);
    } else {
      // Piped output: one line per 10 % so logs stay readable.
      const decile = Math.floor(elapsedRatio * 10);
      const finished = done >= target;
      if (this._lastDecile !== decile && !(finished && this._lastDecile === 10)) {
        this._lastDecile = decile;
        OUT.line(text);
      }
    }
  }

  async claimReward(quest) {
    OUT.line(`  ${c.gray(padEnd('Claiming', 10))}sending POST /quests/${quest.id}/claim-reward …`);
    try {
      const response = await this.api.claimReward(quest.id);
      const code = pick(response || {}, 'code') || '';
      OUT.line(
        `  ${c.gray(padEnd('', 10))}${c.green(`${glyphs().ok} claimed${code ? ` — code: ${code}` : ''}`)}`,
      );
    } catch (err) {
      OUT.endRedraw();
      const status = err instanceof HttpError ? err.status : null;
      const body = err instanceof HttpError && err.body ? JSON.stringify(err.body).slice(0, 160) : '';
      OUT.line(`  ${c.gray(padEnd('', 10))}${c.yellow(`! Could not claim automatically (${status || 'error'})`)}`);
      if (body) OUT.line(c.gray(`    ${body}`));
      OUT.line(c.gray('    Claims are usually captcha-gated — open Discord → Quests → Claim.'));
    }
  }
}

/** Read progress from any of the shapes Discord returns. */
function readServerProgress(response, taskType) {
  if (!response || typeof response !== 'object') return 0;
  const userStatus = pick(response, 'user_status', 'userStatus');
  if (userStatus) {
    const value = readProgressValue(userStatus, taskType);
    if (value > 0) return value;
  }
  const progress = pick(response, 'progress');
  if (progress && typeof progress === 'object') {
    const entry = progress[taskType] || Object.values(progress)[0];
    const value = entry && pick(entry, 'value');
    if (typeof value === 'number') return value;
  }
  return 0;
}

/* ==========================================================================
 * 14. DEMO MODE (offline, no token, no network)
 * ========================================================================== */

const demoState = {
  quests: [],
  enrolled: new Map(),
  lastBeatAt: new Map(),
};

function buildDemoQuests() {
  const now = Date.now();
  const iso = (offsetMs) => new Date(now + offsetMs).toISOString();

  return [
    {
      id: '1412491570820812933',
      config: {
        config_version: 2,
        expires_at: iso(4 * 86400000),
        application: { id: '1001', name: 'Netflix' },
        messages: { quest_name: 'Watch 15 minutes of Netflix' },
        task_config_v2: { tasks: { WATCH_VIDEO: { type: 'WATCH_VIDEO', target: 900 } } },
        rewards_config: { rewards: [{ messages: { name: 'Netflix reward' } }] },
      },
      user_status: {
        user_id: '1',
        enrolled_at: iso(-10 * 60000),
        progress: { WATCH_VIDEO: { value: 540 } },
      },
    },
    {
      id: '1412491570820812934',
      config: {
        config_version: 2,
        expires_at: iso(9 * 86400000),
        application: { id: '1002', name: 'Valorant' },
        messages: { quest_name: 'Play Valorant for 30 minutes' },
        task_config_v2: { tasks: { PLAY_ON_DESKTOP: { type: 'PLAY_ON_DESKTOP', target: 1800 } } },
        rewards_config: { rewards: [{ orb_quantity: 150 }] },
      },
      user_status: { user_id: '1', enrolled_at: iso(-2 * 60000), progress: { PLAY_ON_DESKTOP: { value: 120 } } },
    },
    {
      id: '1412491570820812935',
      config: {
        config_version: 2,
        expires_at: iso(6 * 86400000),
        application: { id: '1003', name: 'YouTube' },
        messages: { quest_name: 'Watch a YouTube video' },
        task_config_v2: { tasks: { WATCH_VIDEO_ON_MOBILE: { type: 'WATCH_VIDEO_ON_MOBILE', target: 600 } } },
        rewards_config: { rewards: [{ messages: { name: 'YouTube reward' } }] },
      },
      user_status: null,
    },
    {
      id: '1412491570820812936',
      config: {
        config_version: 2,
        expires_at: iso(12 * 86400000),
        application: { id: '1004', name: 'Fortnite' },
        messages: { quest_name: 'Stream Fortnite for 15 minutes' },
        task_config_v2: { tasks: { STREAM_ON_DESKTOP: { type: 'STREAM_ON_DESKTOP', target: 900 } } },
        rewards_config: { rewards: [{ messages: { name: 'Fortnite emote' } }] },
      },
      user_status: { user_id: '1', enrolled_at: iso(-60000), progress: { STREAM_ON_DESKTOP: { value: 60 } } },
    },
    {
      id: '1412491570820812937',
      config: {
        config_version: 2,
        expires_at: iso(30 * 86400000),
        application: { id: '1005', name: 'Minecraft' },
        messages: { quest_name: 'Play Minecraft for 15 minutes' },
        task_config_v2: { tasks: { PLAY_ON_DESKTOP: { type: 'PLAY_ON_DESKTOP', target: 900 } } },
        rewards_config: { rewards: [{ messages: { name: 'Minecraft cape' } }] },
      },
      user_status: {
        user_id: '1',
        enrolled_at: iso(-3 * 86400000),
        completed_at: iso(-2 * 86400000),
        progress: { PLAY_ON_DESKTOP: { value: 900 } },
      },
    },
    {
      id: '1412491570820812938',
      config: {
        config_version: 2,
        expires_at: iso(-86400000),
        application: { id: '1006', name: 'Spotify' },
        messages: { quest_name: 'Listen on Spotify for 10 minutes' },
        task_config_v2: { tasks: { PLAY_ACTIVITY: { type: 'PLAY_ACTIVITY', target: 600 } } },
      },
      user_status: { user_id: '1', enrolled_at: iso(-3 * 86400000), progress: { PLAY_ACTIVITY: { value: 120 } } },
    },
  ];
}

/** A tiny in-memory Discord that behaves like the real quest endpoints. */
async function demoRequest(method, apiPath, body) {
  await sleep(80);

  if (method === 'GET' && apiPath === '/users/@me') {
    return { id: '100000000000000001', username: 'demo_user', discriminator: '0', global_name: 'Demo User', verified: true };
  }

  if (method === 'GET' && apiPath === '/quests/@me') {
    return { quests: demoState.quests, excluded_quests: [], quest_enrollment_blocked_until: null };
  }

  if (method === 'GET' && (apiPath === '/users/@me/channels' || apiPath === '/users/@me/guilds')) {
    return apiPath.endsWith('channels') ? [{ id: '900000000000000001', type: 1 }] : [];
  }

  const enroll = apiPath.match(/^\/quests\/(\d+)\/enroll$/);
  if (method === 'POST' && enroll) {
    const quest = demoState.quests.find((q) => q.id === enroll[1]);
    if (!quest) throw new HttpError('404 Unknown Quest', { status: 404, method, path: apiPath, code: 100110 });
    quest.user_status = quest.user_status || { user_id: '1', progress: {} };
    quest.user_status.enrolled_at = new Date().toISOString();
    demoState.enrolled.set(quest.id, Date.now());
    return { user_status: quest.user_status };
  }

  const video = apiPath.match(/^\/quests\/(\d+)\/video-progress$/);
  if (method === 'POST' && video) {
    const quest = demoState.quests.find((q) => q.id === video[1]);
    if (!quest) throw new HttpError('404 Unknown Quest', { status: 404, method, path: apiPath });
    const taskType = Object.keys(quest.config.task_config_v2.tasks)[0];
    const target = quest.config.task_config_v2.tasks[taskType].target;
    const timestamp = Number(body && body.timestamp);
    quest.user_status = quest.user_status || { user_id: '1', enrolled_at: new Date().toISOString(), progress: {} };
    quest.user_status.progress = quest.user_status.progress || {};
    const current = quest.user_status.progress[taskType] || { value: 0 };
    current.value = Math.min(target, Math.max(current.value, timestamp));
    quest.user_status.progress[taskType] = current;
    if (current.value >= target) quest.user_status.completed_at = new Date().toISOString();
    return {
      user_status: quest.user_status,
      completed_at: quest.user_status.completed_at || null,
    };
  }

  const beat = apiPath.match(/^\/quests\/(\d+)\/heartbeat$/);
  if (method === 'POST' && beat) {
    const quest = demoState.quests.find((q) => q.id === beat[1]);
    if (!quest) throw new HttpError('404 Unknown Quest', { status: 404, method, path: apiPath });
    const taskType = Object.keys(quest.config.task_config_v2.tasks)[0];
    const target = quest.config.task_config_v2.tasks[taskType].target;
    const now = Date.now();
    const last = demoState.lastBeatAt.get(quest.id) || now;
    demoState.lastBeatAt.set(quest.id, now);
    const delta = ((now - last) / 1000) * STATE.demoSpeed;

    quest.user_status = quest.user_status || { user_id: '1', enrolled_at: new Date().toISOString(), progress: {} };
    quest.user_status.progress = quest.user_status.progress || {};
    const current = quest.user_status.progress[taskType] || { value: 0 };
    current.value = Math.min(target, current.value + (body && body.terminal ? 0 : delta));
    quest.user_status.progress[taskType] = current;
    if (current.value >= target) quest.user_status.completed_at = new Date().toISOString();

    return {
      progress: { [taskType]: { value: current.value } },
      completed_at: quest.user_status.completed_at || null,
      stream_key: body && body.stream_key ? body.stream_key : null,
    };
  }

  const claim = apiPath.match(/^\/quests\/(\d+)\/claim-reward$/);
  if (method === 'POST' && claim) {
    return { claimed_at: new Date().toISOString() };
  }

  throw new HttpError(`Demo mode has no handler for ${method} ${apiPath}`, {
    status: 404,
    method,
    path: apiPath,
  });
}

/* ==========================================================================
 * 15. MAIN
 * ========================================================================== */

function configureStyle(args) {
  const force = process.env.FORCE_COLOR;
  let color;
  if (args.noColor || process.env.NO_COLOR) color = false;
  else if (force === '0') color = false;
  else if (force) color = true;
  else color = process.stdout.isTTY === true;

  STATE.color = color;
  STATE.ascii =
    args.ascii ||
    process.env.QUEST_ASCII === '1' ||
    process.env.TERM === 'dumb' ||
    // Windows cmd.exe before Windows 10 struggles with these glyphs
    (process.platform === 'win32' && process.env.WT_SESSION === undefined && !process.env.TERM);
  STATE.debug = args.debug;
  STATE.quiet = args.json;
  STATE.demo = args.demo;
  STATE.demoSpeed = args.demoSpeed;

  // Demo mode builds its fake quest list once, before the first request.
  if (args.demo && demoState.quests.length === 0) {
    demoState.quests = buildDemoQuests();
    demoState.quests.forEach((quest) => demoState.lastBeatAt.set(quest.id, Date.now()));
  }
}

async function fetchQuestSnapshot(api) {
  const [me, response] = await Promise.all([api.getMe(), api.getQuests()]);
  const rawQuests = Array.isArray(response) ? response : (response && response.quests) || [];
  const quests = sortQuests(rawQuests.map(normalizeQuest));
  return { me, quests, response };
}

function jsonSnapshot(me, quests, response) {
  return JSON.stringify(
    {
      tool: { name: 'discord-quest-tracker-cli', version: VERSION },
      user: me ? { id: me.id, username: me.username, global_name: me.global_name || null } : null,
      quest_enrollment_blocked_until: (response && response.quest_enrollment_blocked_until) || null,
      quests: quests.map((quest) => ({
        id: quest.id,
        name: quest.name,
        application: quest.applicationName,
        application_id: quest.applicationId,
        task_type: quest.taskType,
        status: quest.status,
        progress_seconds: Math.round(quest.progress),
        target_seconds: Math.round(quest.target),
        percent: Number(quest.percent.toFixed(1)),
        reward: quest.reward || null,
        enrolled_at: quest.enrolledAt,
        completed_at: quest.completedAt,
        expires_at: quest.expiresAt,
      })),
    },
    null,
    2,
  );
}

async function runInteractiveMenu(runner, api, me, quests) {
  const prompter = makePrompter();
  let currentQuests = quests;

  try {
    for (;;) {
      const answer = await prompter.ask(menuPrompt());
      const command = answer.toLowerCase();

      if (command === 'q' || command === 'quit' || command === 'exit') {
        OUT.line(c.gray('\n  Bye. Progress stays on Discord — run again anytime.'));
        return;
      }

      if (command === 'r' || command === 'refresh' || command === '') {
        OUT.line(c.gray('\n  Refreshing quests…'));
        const snapshot = await fetchQuestSnapshot(api);
        currentQuests = snapshot.quests;
        renderOverview(me, currentQuests);
        warnIfEnrollmentBlocked(snapshot.response);
        continue;
      }

      if (command === 'i' || command === 'info') {
        section('HOW THIS WORKS', 'ℹ️');
        OUT.line('  · Video quests: POST /quests/{id}/video-progress, paced in real time.');
        OUT.line('  · Play/stream/activity quests: POST /quests/{id}/heartbeat every 60 s.');
        OUT.line('  · Discord credits a heartbeat only when beats are < ~2 minutes apart.');
        OUT.line('  · Rewards: Discord → Settings → Gift Inventory (claim may need a captcha).');
        OUT.line('  · Ctrl+C closes the current session with a terminal heartbeat.');
        continue;
      }

      if (command === 'h' || command === 'help' || command === '?') {
        OUT.line('');
        OUT.line(`  ${c.cyan('1,3')}  numbers / ranges   ${c.cyan('all')}  every actionable quest`);
        OUT.line(`  ${c.cyan('r')}    refresh list       ${c.cyan('i')}    how it works`);
        OUT.line(`  ${c.cyan('q')}    quit`);
        continue;
      }

      const picked = parseSelection(answer, currentQuests);
      if (picked.length === 0) {
        OUT.line(c.yellow('  ! Nothing selected. Type a number from the list above.'));
        continue;
      }

      const unsupported = picked.filter(
        (quest) => !isVideoTask(quest.taskType) && !isHeartbeatTask(quest.taskType),
      );
      for (const quest of unsupported) {
        OUT.line(
          c.yellow(`  ! Skipping "${quest.name}" — ${taskLabel(quest.taskType)} cannot be done from the CLI.`),
        );
      }
      const runnable = picked.filter(
        (quest) => isVideoTask(quest.taskType) || isHeartbeatTask(quest.taskType),
      );
      if (runnable.length === 0) continue;

      if (!STATE.demo) {
        OUT.line('');
        OUT.line(
          c.yellow(
            `  ⚠  This sends ${runnable.length} automated quest session(s) to Discord using your token.`,
          ),
        );
        OUT.line(c.gray('     Automating quests violates Discord ToS and can restrict your account.'));
        const confirm = runner.args.yes ? 'y' : (await prompter.ask('  Continue? [y/N] ')).toLowerCase();
        if (confirm !== 'y' && confirm !== 'yes') {
          OUT.line(c.gray('  Cancelled.'));
          continue;
        }
      }

      await runner.runMany(runnable);

      if (runner.stopped) {
        OUT.line(c.gray('\n  Interrupted — exiting. Progress stays on Discord.'));
        return;
      }

      OUT.line(c.gray('\n  Refreshing quests…'));
      try {
        const snapshot = await fetchQuestSnapshot(api);
        currentQuests = snapshot.quests;
        renderOverview(me, currentQuests);
        warnIfEnrollmentBlocked(snapshot.response);
      } catch (err) {
        const info = describeRequestError(err);
        OUT.line(c.red(`  ${glyphs().bad} Refresh failed: ${info.message}`));
      }
    }
  } finally {
    prompter.close();
  }
}

async function main() {
  const rawArgs = process.argv.slice(2);

  // .env first: its values become defaults for the flags parsed next.
  loadEnv({ envFile: scanEnvArg(rawArgs) });

  const { args, warnings } = parseArgs(rawArgs);
  configureStyle(args);

  if (args.help) {
    printHelp();
    return 0;
  }
  if (args.version) {
    OUT.line(`discord-quest-tracker-cli v${VERSION}`);
    return 0;
  }

  for (const warning of warnings) OUT.error(c.yellow(`! ${warning}`));

  if (!process.versions.node || Number(process.versions.node.split('.')[0]) < 16) {
    OUT.error(c.red(`✗ Node.js 16+ is required (found ${process.versions.node}).`));
    OUT.error(c.gray('  Ubuntu/Debian: curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt install -y nodejs'));
    return 1;
  }

  let token = null;
  let tokenSource = 'demo mode';

  if (!args.demo) {
    const resolved = await resolveToken(args);
    token = resolved.token;
    tokenSource = resolved.source;
  }

  const api = createApi(token || 'DEMO');
  const engine = new QuestRunner(api, args);

  let interrupted = false;
  process.on('SIGINT', () => {
    if (interrupted) {
      OUT.line('');
      process.exit(130);
    }
    interrupted = true;

    // Nothing running → just quit. A session in flight → close it first so
    // Discord gets its terminal heartbeat.
    if (!engine.sessionActive) {
      OUT.endRedraw();
      OUT.error(c.yellow('\n  Cancelled. Progress on Discord stays untouched.'));
      process.exit(130);
    }

    OUT.endRedraw();
    OUT.error(c.yellow('\n  Stopping cleanly… (Ctrl+C again to force quit)'));
    if (typeof STATE.onInterrupt === 'function') STATE.onInterrupt();
    else engine.interrupt();
  });

  // `--json` stays pure JSON on stdout: no banner, no board, errors to stderr.
  const quiet = args.json;
  const say = quiet ? OUT.error : OUT.line;

  if (!quiet) {
    banner();
    OUT.line(
      c.gray(`  ${glyphs().dot} Token: ${tokenSource}${args.demo ? ' · simulated Discord, no network' : ''}`),
    );
    OUT.line(c.gray('  · Fetching your quests…'));
  }

  let snapshot;
  try {
    snapshot = await fetchQuestSnapshot(api);
  } catch (err) {
    const info = describeRequestError(err);
    say('');
    say(c.red(`✗ ${info.message}`));
    if (info.hint) say(c.yellow(`  ${info.hint}`));
    if (err instanceof HttpError && err.status === 401) {
      say(c.gray(`  Token source: ${tokenSource}`));
      say(c.gray('  Re-run the tool to paste a fresh token (the old .env entry will be updated).'));
    }
    return err instanceof CliError ? err.exitCode : 1;
  }

  const { me, quests } = snapshot;

  if (quiet) {
    OUT.line(jsonSnapshot(me, quests, snapshot.response));
    return 0;
  }

  renderOverview(me, quests);
  warnIfEnrollmentBlocked(snapshot.response);

  if (args.complete) {
    const picks = parseSelection(args.complete, quests);
    for (const quest of picks) {
      if (!isVideoTask(quest.taskType) && !isHeartbeatTask(quest.taskType)) {
        OUT.line(
          c.yellow(`  ! Skipping "${quest.name}" — ${taskLabel(quest.taskType)} cannot be done from the CLI.`),
        );
      }
    }
    const runnable = picks.filter((quest) => isVideoTask(quest.taskType) || isHeartbeatTask(quest.taskType));
    if (runnable.length === 0) {
      OUT.line(c.yellow('  ! Nothing to complete for that selection.'));
      return 1;
    }
    if (!args.demo && !args.yes) {
      if (interactive()) {
        const answer = (await promptLine(c.yellow('  Send automated quest session(s) now? [y/N] '))).toLowerCase();
        if (answer !== 'y' && answer !== 'yes') {
          OUT.line(c.gray('  Cancelled.'));
          return 0;
        }
      } else {
        // Non-interactive runs must opt in explicitly; --yes is the opt-in.
        OUT.line(c.yellow('  ! Refusing to automate without confirmation. Re-run with --yes to proceed.'));
        OUT.line(
          c.gray(
            `    Example: node ${path.relative(process.cwd(), SCRIPT_PATH) || 'src/quest-tracker-cli.js'} --complete ${args.complete} --yes`,
          ),
        );
        return 2;
      }
    }
    STATE.onInterrupt = () => engine.interrupt();
    const done = await engine.runMany(runnable);
    OUT.line('');
    OUT.line(rule());
    OUT.line(
      c.green(`${glyphs().ok} Finished ${done.length}/${runnable.length} quest(s) this run.`),
    );
    OUT.line(c.gray('  Rewards: Discord → Settings → Gift Inventory.'));
    return 0;
  }

  if (args.list || !interactive()) {
    OUT.line('');
    OUT.line(
      c.gray('  Run without --list to get the interactive menu, or use --complete 1 --yes.'),
    );
    return 0;
  }

  STATE.onInterrupt = () => engine.interrupt();
  await runInteractiveMenu(engine, api, me, quests);
  return interrupted ? 130 : 0;
}

main()
  .then((code) => {
    process.exitCode = typeof code === 'number' ? code : 0;
    if (!process.stdin.isTTY) process.stdin.pause();
  })
  .catch((err) => {
    const info = describeRequestError(err);
    const say = STATE.quiet ? OUT.error : OUT.line;
    say('');
    if (err instanceof CliError) {
      say(c.red(`✗ ${info.message}`));
      if (err.hint || info.hint) say(c.yellow(`  ${err.hint || info.hint}`));
      process.exitCode = err.exitCode;
    } else {
      say(c.red(`✗ Unexpected error: ${err && err.stack ? err.stack : err}`));
      process.exitCode = 1;
    }
    if (STATE.debug && err && err.stack) say(c.gray(err.stack));
  });
