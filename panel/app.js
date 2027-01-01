// ================================================
// Minecraft Server Panel - Consolidated App.js
// ================================================
// Load environment variables from .env
require('dotenv').config();

// ================================================
// PANEL VERSION CONFIGURATION
// ================================================

const panel_version = process.env.PANEL_VERSION || '1.1.0';
const PANEL_VERSION = panel_version;
const NODE_PANEL_VERSION = panel_version;
// The node agent ships in this same repo (daemon/), so the panel always knows
// which agent build a healthy fleet runs. Every heartbeat reports the agent's
// daemon_version; a mismatch means the node was not updated/restarted.
const EXPECTED_AGENT_VERSION = (() => {
    try { return require(__dirname + '/../daemon/package.json').version; }
    catch { return null; }
})();

// Dependencies
const express = require('express');
const session = require('express-session');
const sqlite3 = require('sqlite3').verbose();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns');
const bcrypt = require('bcryptjs');
const { exec, execFile } = require('child_process');
const util = require('util');
const execAsync = util.promisify(exec);
const execFileAsync = util.promisify(execFile);
const multer = require('multer');
const archiver = require('archiver');
const unzipper = require('unzipper');
const axios = require('axios');
const pidusage = require('pidusage');
const sanitize = require('sanitize-filename');
const zlib = require('zlib');
const prismarineNbt = require('prismarine-nbt');
const { promisify } = require('util');
const http = require('http');
const socketIo = require('socket.io');
const os = require('os');
const net = require('net'); // Added for IP validation
const flash = require('connect-flash');
const terminalColorParser = require('./utilities/terminal-color-parser');
const eggsLib = require('./eggs-lib');
// RCON removed - remote-only architecture uses remote node agent for RCON

// ================================================
// DEFAULT STARTUP COMMAND
// ================================================
// The daemon substitutes {xms}, {ram} and {jar} at start time, so storing this
// template (not a baked-in number) makes RAM auto-detect: change the server's
// RAM and the effective -Xmx/-Xms follow it with no manual command edits.
const DEFAULT_STARTUP_COMMAND = 'java -Xms{xms}M -Xmx{ram}M -jar server.jar nogui';

// Resolve the template placeholders to concrete numbers for display only.
// Mirrors the daemon's math (agent.js cmdStart): xms = max(64, floor(ram/2)).
function resolveStartupForDisplay(command, server) {
    const cmd = typeof command === 'string' && command.trim() ? command : DEFAULT_STARTUP_COMMAND;
    const ram = Number(server && server.ram) > 0 ? Number(server.ram) : 1024;
    const xms = Math.max(64, Math.floor(ram / 2));
    return cmd.replace(/\{xms\}/g, xms).replace(/\{ram\}/g, ram).replace(/\{jar\}/g, 'server.jar');
}

// Egg (Docker) servers: the runtime spec — image, env vars, startup and stop
// command — is stored on the server row in `egg_config`. Every lifecycle
// payload to the node must carry it, or the daemon falls back to the plain-jar
// path and the container never starts.
function parseEggSpec(server) {
    try {
        if (!server || !server.egg_config) return null;
        const spec = JSON.parse(server.egg_config);
        return spec && typeof spec === 'object' && !Array.isArray(spec) ? spec : null;
    } catch { return null; }
}
// Preview substitution matching the daemon's eggSubstitution(): {{VAR}},
// {{env.VAR}}, {{server.build.env.VAR}} and {{server.build.default.port}}.
// ${VAR} is NOT substituted — the container's shell expands those at boot.
function substituteEggStartup(startupRaw, env, port) {
    return String(startupRaw == null ? '' : startupRaw).replace(/\{\{\s*([^}\s][^}]*?)\s*\}\}/g, (whole, innerRaw) => {
        const inner = String(innerRaw).trim();
        const lower = inner.toLowerCase();
        if (lower === 'server.build.default.port') return String(port == null ? 25565 : port);
        let m = /^server\.build\.env\.([A-Za-z_][A-Za-z0-9_]*)$/i.exec(inner) || /^env\.([A-Za-z_][A-Za-z0-9_]*)$/i.exec(inner);
        if (m) { const v = env ? env[m[1]] : undefined; return v == null ? whole : String(v); }
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(inner)) { const v = env ? env[inner] : undefined; return v == null ? whole : String(v); }
        return whole; // leave unknown placeholders visible rather than blank them
    });
}

// Run an async worker over items with a bounded number of concurrent tasks.
// Used for fan-out jobs (e.g. per-server remote status checks) so a large fleet
// finishes in ~ceil(N/limit) rounds instead of N sequential round-trips, without
// firing N concurrent requests at once. Errors per item are swallowed by the
// worker contract (callers handle their own try/catch) so one bad item can't
// abort the whole batch.
async function runWithConcurrency(items, limit, worker) {
    const list = Array.isArray(items) ? items : [];
    const size = Math.max(1, Math.min(Number(limit) || 1, list.length));
    let index = 0;
    async function runner() {
        while (index < list.length) {
            const current = index++;
            await worker(list[current], current);
        }
    }
    const runners = [];
    for (let i = 0; i < size; i++) runners.push(runner());
    await Promise.all(runners);
}

// ================================================
// LOGGER - Console + File Logging
// ================================================
const LOGS_DIR = path.join(__dirname, 'logs');
const LATEST_LOG = path.join(LOGS_DIR, 'latest.log');

// Ensure logs directory exists
if (!fs.existsSync(LOGS_DIR)) {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
}

// Create or open latest.log
if (!fs.existsSync(LATEST_LOG)) {
  fs.writeFileSync(LATEST_LOG, '');
}

class Logger {
  constructor() {
    this.logStream = fs.createWriteStream(LATEST_LOG, { flags: 'a' });
  }

  format(level, message, data = {}) {
    const timestamp = new Date().toISOString();
    const dataStr = Object.keys(data).length > 0 ? ` ${JSON.stringify(data)}` : '';
    return `[${timestamp}] [${level}] ${message}${dataStr}`;
  }

  writeToFile(message) {
    try {
      this.logStream.write(message + '\n');
    } catch (err) {
      // If file write fails, continue
    }
  }

  log(level, message, data = {}) {
    const formatted = this.format(level, message, data);
    console.log(formatted);
    this.writeToFile(formatted);
  }

  info(message, data = {}) {
    this.log('INFO', message, data);
  }

  warn(message, data = {}) {
    this.log('WARN', message, data);
  }

  error(message, data = {}) {
    this.log('ERROR', message, data);
  }

  debug(message, data = {}) {
    this.log('DEBUG', message, data);
  }

  success(message, data = {}) {
    this.log('SUCCESS', message, data);
  }

  expressMiddleware() {
    return (req, res, next) => {
      const start = Date.now();
      
      res.on('finish', () => {
        const duration = Date.now() - start;
        const method = req.method;
        const pathStr = req.path;
        const status = res.statusCode;
        
        if (status >= 400) {
          let levelName = status >= 500 ? 'ERROR' : 'WARN';
          this.log(levelName, `${method} ${pathStr}`, { status, duration: `${duration}ms` });
        }
      });
      
      next();
    };
  }

  close() {
    if (this.logStream) {
      this.logStream.end();
    }
  }
}

const logger = new Logger();
// NBT parsing - handle both callback and promise-based APIs with proper gzip handling
const nbtParse = (buffer) => new Promise((resolve, reject) => {
  // .dat files are gzip-compressed, decompress first
  zlib.gunzip(buffer, (err, decompressed) => {
    if (err) {
      // If gzip fails, try parsing as raw NBT
      return prismarineNbt.parse(buffer, 'big', (err, data) => {
        if (err) return reject(err);
        if (!data || !data.value) return reject(new Error('NBT parser returned an empty root tag'));
        resolve(data);
      });
    }
    // Parse decompressed NBT
    prismarineNbt.parse(decompressed, 'big', (err, data) => {
      if (err) return reject(err);
      if (!data || !data.value) return reject(new Error('NBT parser returned an empty root tag'));
      resolve(data);
    });
  });
});
// Initialize Express app
const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  pingInterval: 30000,
  pingTimeout: 10000,
  transports: ['polling', 'websocket'],  // Try polling first, then WebSocket
  cors: { origin: "*" },
  allowEIO3: true  // Support older Socket.IO clients
});
const router = express.Router();
// Configuration
const port = process.env.PORT || 3000;
const DATA_DIR = __dirname;
const DB_PATH = path.join(DATA_DIR, 'database.db');

// ================================================
// MIDDLEWARE SETUP
// ================================================
app.use(express.json({ limit: '200mb' }));
app.use(express.urlencoded({ limit: '200mb', extended: true }));
app.use(logger.expressMiddleware()); // ✅ Add logger middleware
app.use(flash());
app.use(express.static(path.join(__dirname, 'public')));
// Server-rendered pages must never come from browser cache — a stale form
// (e.g. startup toggles) silently submits wrong data.
app.use((req, res, next) => {
    if (req.accepts('html')) {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
    }
    next();
});
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
// Global state
const serverStartTimes = {};
const onlinePlayers = {};
const serverLogWatchers = {};

// ================================================
// COLOR STRIPPING FUNCTION (Pterodactyl-style)
// ================================================
// Remove ALL color codes from console output before emitting to clients
// Server sends ONLY clean text; client applies colors based on log level
function stripAllColors(text) {
  if (!text) return '';
  
  let cleaned = String(text);
  
  // Remove Minecraft color codes (§0-§f for colors, §k-§o for formatting, §r for reset)
  cleaned = cleaned.replace(/§[0-9a-fk-orx]/gi, '');
  
  // Remove ANSI escape sequences
  // Handles: \x1b[...m, \u001b[...m, [38;2;...m (RGB), [38;5;...m (256-color), etc.
  cleaned = cleaned.replace(/\x1b\[[0-9;]*m/g, '');          // Standard ANSI
  cleaned = cleaned.replace(/\u001b\[[0-9;]*m/g, '');        // Unicode variant
  cleaned = cleaned.replace(/\[38;2;[0-9;]*m/g, '');         // RGB ANSI (fallback)
  cleaned = cleaned.replace(/\[38;5;[0-9;]*m/g, '');         // 256-color ANSI (fallback)
  cleaned = cleaned.replace(/\[[0-9;]*m/g, '');              // Bracket-only variant
  
  // Remove other ANSI control sequences
  cleaned = cleaned.replace(/\x1b\[[^m]*m/g, '');            // Comprehensive ANSI
  
  // Trim whitespace
  cleaned = cleaned.trim();
  
  return cleaned;
}

// ================================================
// UNIFIED LOG DEDUPLICATION CACHE (Pterodactyl-style)
// ================================================
// Global dedup cache: serverLogDedupCache[serverId] = Map of normalized line hashes
// Each entry tracks: hash -> { normalized, timestamp }
// Keep last 500 lines per server, 10-minute rolling window
const serverLogDedupCache = {};

function initDedupCache(serverId) {
  if (!serverLogDedupCache[serverId]) {
    serverLogDedupCache[serverId] = {
      cache: new Map(),  // hash -> { normalized, timestamp }
      maxSize: 500
    };
  }
}

function normalizeLogLine(line) {
  // Extract core message by removing timestamp and thread info variations
  // Handles formats like:
  // [04:20:06] [Server thread/INFO]: message
  // [04:20:06 INFO]: message
  // [info] message
  // [Server thread/INFO]: message (without time)
  let normalized = String(line || '').trim();
  
  // Remove ALL timestamp patterns - be VERY aggressive
  // [HH:MM:SS], [HH:MM:SS.mmm], [HH:MM:SS anything]
  normalized = normalized.replace(/^\[\d{1,2}:\d{2}:\d{2}[^\]]*\]\s*/i, '');
  // ISO dates [YYYY-MM-DD HH:MM:SS...]
  normalized = normalized.replace(/^\[\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}[^\]]*\]\s*/i, '');
  
  // Remove thread info with log level: [Server thread/INFO]:, [Server thread/WARN]:, etc.
  normalized = normalized.replace(/^\[[^\]]*\/[A-Z]+\]:\s*/i, '');
  // Remove just log level with colon: [INFO]:, [WARN]:, [ERROR]:, [DEBUG]:
  normalized = normalized.replace(/^\[[A-Z]+\]:\s*/i, '');
  // Remove any remaining brackets at start: [anything]:
  normalized = normalized.replace(/^\[[^\]]*\]:\s*/i, '');
  
  // Remove standalone colon at start
  normalized = normalized.replace(/^\s*:\s*/, '');
  
  // Remove common prefixes like "ℹ️" or other unicode symbols
  normalized = normalized.replace(/^[\s\p{So}\p{Sk}]+/u, '');
  
  // Collapse multiple spaces to single space
  normalized = normalized.replace(/\s+/g, ' ').trim();
  
  // Lowercase for case-insensitive comparison
  normalized = normalized.toLowerCase();
  
  return normalized;
}

function createLineHash(normalized) {
  // Simple hash function for dedup checking
  let hash = 0;
  for (let i = 0; i < normalized.length; i++) {
    const char = normalized.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash; // Convert to 32-bit
  }
  return Math.abs(hash).toString(36); // Base36 for compact string
}

function isDuplicateLogLine(serverId, line) {
  initDedupCache(serverId);
  const cache = serverLogDedupCache[serverId];
  const now = Date.now();
  
  // Normalize the line: remove timestamps and thread info but KEEP ANSI codes
  const normalized = normalizeLogLine(line);
  if (!normalized) return false; // Empty lines always go through
  
  const hash = createLineHash(normalized);
  
  // Check if we've seen this normalized content recently
  const existing = cache.cache.get(hash);
  if (existing && (now - existing.timestamp) < 60000) {
    // We've seen this line before within 60 seconds
    // Check if this version is better (has ANSI codes when previous didn't)
    const currentHasAnsi = /\x1b\[|\[38;2;|\[38;5;|\[0m/.test(line);
    
    if (!currentHasAnsi && existing.hasAnsi) {
      // Current is plain-text, previous was formatted → FILTER this one (keep formatted)
      return true; // IS DUPLICATE - skip it
    }
    
    // If both are same type or current is upgraded (has ANSI when previous didn't), it might be legitimate
    // But for most cases where timestamps differ, filter it
    if (currentHasAnsi === existing.hasAnsi) {
      // Both same type → likely duplicate
      return true; // IS DUPLICATE - skip it
    }
  }
  
  // Not a duplicate - record this version
  cache.cache.set(hash, {
    normalized,
    timestamp: now,
    hasAnsi: /\x1b\[|\[38;2;|\[38;5;|\[0m/.test(line)
  });
  
  // Cleanup old entries to prevent memory bloat
  if (cache.cache.size > cache.maxSize) {
    let oldest = null;
    let oldestTime = Infinity;
    
    for (const [k, v] of cache.cache.entries()) {
      if (v.timestamp < oldestTime) {
        oldestTime = v.timestamp;
        oldest = k;
      }
    }
    
    if (oldest) cache.cache.delete(oldest);
  }
  
  return false; // NOT DUPLICATE - allow it through
}

// ================================================
// SERVER SOFTWARE MANAGEMENT SYSTEM
// ================================================

// Comprehensive server software definitions
const SERVER_SOFTWARE = {
    // Java Edition Servers
    vanilla: {
        name: 'Vanilla',
        description: 'Official Minecraft server software from Mojang',
        category: 'Java Edition',
        icon: 'fas fa-cube',
        color: '#8B4513',
        downloadUrl: 'https://launcher.mojang.com/v1/objects/{hash}/server.jar',
        manifestUrl: 'https://launchermeta.mojang.com/mc/game/version_manifest.json',
        supports: ['plugins: false', 'mods: false', 'datapacks: true']
    },
paper: {
    name: 'Paper',
    description: 'High-performance Spigot fork with optimizations, bug fixes, and advanced server performance',
    category: 'Java Edition',
    icon: 'fas fa-scroll',
    color: '#2196F3',

    // PaperMC Downloads API v3
    manifestUrl: 'https://fill.papermc.io/v3/projects/paper',

    // Fetch available builds for the selected Minecraft version.
    buildsUrl: 'https://fill.papermc.io/v3/projects/paper/versions/{version}/builds',

    // Fetch the actual JAR URL from the selected build's API response.
    downloadUrl: 'https://fill.papermc.io/v3/projects/paper/versions/{version}/builds',

    supports: {
        plugins: true,
        mods: false,
        datapacks: true
    }
},
    purpur: {
        name: 'Purpur',
        description: 'Paper fork with additional features and configuration options',
        category: 'Java Edition',
        icon: 'fas fa-gem',
        color: '#9C27B0',
        downloadUrl: 'https://api.purpurmc.org/v2/purpur/{version}/latest/download',
        manifestUrl: 'https://api.purpurmc.org/v2/purpur',
        supports: ['plugins: true', 'mods: false', 'datapacks: true']
    },
    spigot: {
        name: 'Spigot',
        description: 'Popular server software with plugin support and performance improvements',
        category: 'Java Edition',
        icon: 'fas fa-fire',
        color: '#FF9800',
        downloadUrl: 'https://hub.spigotmc.org/jenkins/job/BuildTools/lastSuccessfulBuild/artifact/target/BuildTools.jar',
        manifestUrl: null, // Requires BuildTools
        supports: ['plugins: true', 'mods: false', 'datapacks: true']
    },
    bukkit: {
        name: 'CraftBukkit',
        description: 'Original modded server software with plugin API',
        category: 'Java Edition',
        icon: 'fas fa-hammer',
        color: '#795548',
        downloadUrl: 'https://hub.spigotmc.org/jenkins/job/BuildTools/lastSuccessfulBuild/artifact/target/BuildTools.jar',
        manifestUrl: null, // Requires BuildTools
        supports: ['plugins: true', 'mods: false', 'datapacks: true']
    },
    fabric: {
        name: 'Fabric',
        description: 'Lightweight modding platform for modern Minecraft versions',
        category: 'Java Edition',
        icon: 'fas fa-thread',
        color: '#4CAF50',
        downloadUrl: 'https://meta.fabricmc.net/v2/versions/loader/{version}/{loader}/server/jar',
        manifestUrl: 'https://meta.fabricmc.net/v2/versions/game',
        supports: ['plugins: false', 'mods: true', 'datapacks: true']
    },
    forge: {
        name: 'Forge',
        description: 'Popular modding platform with extensive mod ecosystem',
        category: 'Java Edition',
        icon: 'fas fa-anvil',
        color: '#FF5722',
        downloadUrl: 'https://maven.minecraftforge.net/net/minecraftforge/forge/{version}/forge-{version}-installer.jar',
        manifestUrl: 'https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json',
        supports: ['plugins: false', 'mods: true', 'datapacks: true']
    },
    quilt: {
        name: 'Quilt',
        description: 'Modern modding platform forked from Fabric with enhanced features',
        category: 'Java Edition',
        icon: 'fas fa-puzzle-piece',
        color: '#673AB7',
        downloadUrl: 'https://meta.quiltmc.org/v3/versions/loader/{version}/{loader}/server/jar',
        manifestUrl: 'https://meta.quiltmc.org/v3/versions/game',
        supports: ['plugins: false', 'mods: true', 'datapacks: true']
    },
    
    // Proxy Servers
    velocity: {
        name: 'Velocity',
        description: 'Modern, high-performance Minecraft proxy server',
        category: 'Proxy Servers',
        icon: 'fas fa-rocket',
        color: '#00BCD4',
        downloadUrl: 'https://api.papermc.io/v2/projects/velocity/versions/{version}/builds/{build}/downloads/velocity-{version}-{build}.jar',
        manifestUrl: 'https://api.papermc.io/v2/projects/velocity',
        supports: ['plugins: true', 'networks: true', 'modern: true']
    },
    bungeecord: {
        name: 'BungeeCord',
        description: 'Popular proxy server for connecting multiple Minecraft servers',
        category: 'Proxy Servers',
        icon: 'fas fa-network-wired',
        color: '#FF6B35',
        downloadUrl: 'https://ci.md-5.net/job/BungeeCord/lastSuccessfulBuild/artifact/bootstrap/target/BungeeCord.jar',
        manifestUrl: null, // Uses CI builds
        supports: ['plugins: true', 'networks: true', 'legacy: true']
    },
    waterfall: {
        name: 'Waterfall',
        description: 'Paper fork of BungeeCord with performance improvements',
        category: 'Proxy Servers',
        icon: 'fas fa-water',
        color: '#2196F3',
        downloadUrl: 'https://api.papermc.io/v2/projects/waterfall/versions/{version}/builds/{build}/downloads/waterfall-{version}-{build}.jar',
        manifestUrl: 'https://api.papermc.io/v2/projects/waterfall',
        supports: ['plugins: true', 'networks: true', 'optimized: true']
    },
    // Apps & Sites — run directly on the node, no Docker required.
    // Binaries are never downloaded by the panel; users upload their app.
    static: {
        name: 'Static Website',
        description: 'Upload HTML/CSS/JS — served on the allocated port (no runtime)',
        category: 'Apps & Sites',
        icon: 'fas fa-file-code',
        color: '#38bdf8',
        downloadUrl: '',
        manifestUrl: '',
        supports: ['no-docker: true', 'static: true']
    },
    nodeapp: {
        name: 'Node.js App',
        description: 'Node.js web app — PORT/SERVER_PORT env is set (default start: npm start)',
        category: 'Apps & Sites',
        icon: 'fab fa-node-js',
        color: '#22c55e',
        downloadUrl: '',
        manifestUrl: '',
        supports: ['no-docker: true', 'node: true']
    },
    pythonapp: {
        name: 'Python App',
        description: 'Python web app — choose the runtime on the node (PORT/SERVER_PORT env is set, default start: python3 app.py)',
        category: 'Apps & Sites',
        icon: 'fab fa-python',
        color: '#3776AB',
        downloadUrl: '',
        manifestUrl: '',
        supports: ['no-docker: true', 'python: true']
    }
}

// ================================================
// CUSTOM SERVER TYPES (admin-defined, data-driven)
// ================================================
// Admins describe a game/server distribution declaratively (version manifest
// URL + download URL template) so new servers install without code changes.
// The panel resolves the direct download URL at server-create time and hands
// it to the node; the node never fetches the manifest itself.
const CUSTOM_TYPE_UA = 'AegisPanel/1.0 (+https://github.com/anuragbiswas9733832815-boop/AegisPanel)';
// CurseForge API key — read from the environment only; the old committed
// fallback key was removed. When unset, CurseForge-backed providers are
// skipped gracefully (Modrinth/Hangar remain).
const CURSEFORGE_API_KEY = String(process.env.CURSEFORGE_API_KEY || '').trim();
function getCurseForgeKey() { return CURSEFORGE_API_KEY || null; }

const CUSTOM_TYPE_TEMPLATES = ['mc_properties', 'velocity', 'bungee', 'nukkit', 'none'];
const CUSTOM_TYPE_SORTS = ['none', 'desc', 'asc'];

function safeJsonParse(raw, fallback) {
    try { const v = JSON.parse(raw); return v == null ? fallback : v; } catch { return fallback; }
}
function getPathByDot(data, dotPath) {
    const pathStr = String(dotPath == null ? '' : dotPath).trim();
    if (!pathStr) return data;
    let cur = data;
    for (const part of pathStr.split('.')) {
        if (cur == null || typeof cur !== 'object') return undefined;
        cur = cur[part];
    }
    return cur;
}
function naturalCompare(a, b) {
    const ax = String(a).split(/(\d+)/);
    const bx = String(b).split(/(\d+)/);
    for (let i = 0; i < Math.max(ax.length, bx.length); i++) {
        const x = ax[i], y = bx[i];
        if (x === undefined) return -1;
        if (y === undefined) return 1;
        const xn = /^\d+$/.test(x) ? parseInt(x, 10) : NaN;
        const yn = /^\d+$/.test(y) ? parseInt(y, 10) : NaN;
        if (!Number.isNaN(xn) && !Number.isNaN(yn)) { if (xn !== yn) return xn - yn; }
        else { const c = x.localeCompare(y); if (c !== 0) return c; }
    }
    return 0;
}
async function getCustomType(key, includeDisabled = false) {
    return dbGet('SELECT * FROM custom_server_types WHERE key = ?' + (includeDisabled ? '' : ' AND enabled = 1'), [String(key || '')]);
}
async function listCustomTypes(includeDisabled = false) {
    return dbAll('SELECT * FROM custom_server_types' + (includeDisabled ? '' : ' WHERE enabled = 1') + ' ORDER BY category, name');
}
function normalizeVersionList(items, customType) {
    const filterField = String(customType.version_filter_field || '').trim();
    const filterValue = customType.version_filter_value == null ? '' : String(customType.version_filter_value);
    let out = [];
    for (const item of items) {
        if (item == null) continue;
        if (typeof item === 'object') {
            if (filterField && String(item[filterField]) !== filterValue) continue;
            const f = String(customType.version_field || '').trim();
            const v = f ? item[f] : null;
            if (v == null || v === '') continue;
            out.push(String(v));
        } else {
            out.push(String(item));
        }
    }
    out = [...new Set(out)];
    if (customType.version_sort === 'desc') out = out.slice().sort(naturalCompare).reverse();
    else if (customType.version_sort === 'asc') out = out.slice().sort(naturalCompare);
    const limit = Math.max(1, Math.min(200, parseInt(customType.limit_versions, 10) || 30));
    return out.slice(0, limit);
}
async function fetchCustomTypeVersions(customType, limit = 30) {
    if (!customType || !customType.versions_url) return [];
    const res = await axios.get(customType.versions_url, { timeout: 10000, headers: { 'User-Agent': CUSTOM_TYPE_UA } });
    const arr = getPathByDot(res.data, customType.versions_path == null ? 'versions' : customType.versions_path);
    if (!Array.isArray(arr)) throw new Error('Version manifest did not contain an array (check the JSON path)');
    return normalizeVersionList(arr, customType).slice(0, limit);
}
function validateExternalUrl(raw, label) {
    const s = String(raw || '').trim();
    if (!/^https?:\/\//i.test(s)) throw new Error(label + ' must start with http:// or https://');
    return s;
}
// Resolve the direct download URL for a version of a custom type. Throws with
// a human-readable message on any manifest problem — callers turn that into a
// 400/preview error rather than a failed server.
async function resolveCustomDownload(customType, version) {
    const wanted = String(version || 'latest').trim() || 'latest';
    if (customType.versions_url) {
        const list = await fetchCustomTypeVersions(customType, parseInt(customType.limit_versions, 10) || 30);
        if (!list.length) throw new Error('Version manifest produced an empty list');
        let chosen = null;
        if (wanted === 'latest') {
            chosen = list[0];
        } else {
            chosen = list.find(v => String(v).toLowerCase() === wanted.toLowerCase()) || null;
            if (!chosen) throw new Error('Version ' + wanted + ' not found in the manifest');
        }
        if (customType.builds_url) {
            const buildsUrl = String(customType.builds_url).replaceAll('{version}', encodeURIComponent(chosen));
            const bres = await axios.get(buildsUrl, { timeout: 10000, headers: { 'User-Agent': CUSTOM_TYPE_UA } });
            const barr = getPathByDot(bres.data, customType.builds_path || '');
            if (!Array.isArray(barr)) throw new Error('Builds manifest did not contain an array (check the builds JSON path)');
            const idField = String(customType.build_id_field || 'id');
            const urlField = String(customType.build_url_field || '').trim();
            const builds = barr
                .map(b => (b && typeof b === 'object' ? b : { [idField]: b }))
                .filter(b => b && b[idField] != null && b[idField] !== '');
            builds.sort((a, b) => (Number(b[idField]) || 0) - (Number(a[idField]) || 0));
            // "version-build" syntax (e.g. 1.20.1-150) selects a specific build
            let wantBuild = null;
            if (wanted !== 'latest') {
                const dash = wanted.lastIndexOf('-');
                const tail = dash > 0 ? wanted.slice(dash + 1) : '';
                if (/^\d+$/.test(tail)) wantBuild = parseInt(tail, 10);
            }
            const pick = wantBuild != null ? builds.find(b => Number(b[idField]) === wantBuild) : builds[0];
            if (!pick) throw new Error('Build ' + wantBuild + ' not found for ' + chosen);
            const buildId = pick[idField];
            let url = urlField && pick[urlField] ? String(pick[urlField]) : '';
            if (!url) {
                url = String(customType.download_url || '')
                    .replaceAll('{version}', encodeURIComponent(chosen))
                    .replaceAll('{build}', encodeURIComponent(String(buildId)));
            }
            return { url: validateExternalUrl(url, 'Download URL'), version: chosen, build: buildId };
        }
        const url = String(customType.download_url || '')
            .replaceAll('{version}', encodeURIComponent(chosen))
            .replaceAll('{build}', 'latest');
        return { url: validateExternalUrl(url, 'Download URL'), version: chosen };
    }
    // No versions endpoint — direct URL, optionally templated
    const url = String(customType.download_url || '')
        .replaceAll('{version}', encodeURIComponent(wanted === 'latest' ? 'latest' : wanted))
        .replaceAll('{build}', 'latest');
    return { url: validateExternalUrl(url, 'Download URL'), version: wanted };
}

// Build the runtime spec for an imported egg at create/reinstall time.
// `overrides.image` must be one of the egg's docker_images (else first image).
// `overrides.envOverrides` values win over the egg's default_value, but only
// for variables the egg marks user_editable. Trust for the install script is
// ALWAYS taken from the stored install_trusted flag — never from the request.
function buildEggSpecFromType(customType, overrides = {}) {
    if (!customType || customType.source !== 'pelican') throw new Error('Not an egg type');
    let dockerImages = {};
    try { dockerImages = JSON.parse(customType.docker_images || '{}') || {}; } catch { dockerImages = {}; }
    const imageEntries = Object.entries(dockerImages).filter(([, img]) => typeof img === 'string' && img.trim());
    if (!imageEntries.length) throw new Error('Egg declares no usable docker images — re-import it');
    let image = overrides.image && imageEntries.some(([, img]) => img === overrides.image) ? overrides.image : imageEntries[0][1];

    let variables = [];
    try { variables = JSON.parse(customType.variables || '[]') || []; } catch { variables = []; }
    if (!Array.isArray(variables)) variables = [];

    const envOverrides = (overrides.envOverrides && typeof overrides.envOverrides === 'object') ? overrides.envOverrides : {};
    const env = {};
    for (const v of variables) {
        const key = String(v.env_variable || '').trim();
        if (!key) continue;
        let value = v.default_value == null ? '' : String(v.default_value);
        const ov = envOverrides[key];
        if (v.user_editable !== false && ov != null && String(ov) !== '') {
            value = String(ov).replace(/[\r\n\0]/g, '').slice(0, 500);
        }
        env[key] = value;
    }

    let configFiles = [];
    try { configFiles = JSON.parse(customType.config_files || '[]') || []; } catch { configFiles = []; }
    if (!Array.isArray(configFiles)) configFiles = [];

    const installTrusted = Number(customType.install_trusted) === 1;
    const install = (installTrusted && customType.install_script) ? {
        script: String(customType.install_script),
        image: String(customType.install_container || 'alpine:latest').slice(0, 300),
        entrypoint: String(customType.install_entrypoint || 'ash').slice(0, 60)
    } : null;

    let features = [];
    try { features = JSON.parse(customType.egg_features || '[]') || []; } catch { features = []; }
    if (!Array.isArray(features)) features = [];

    return {
        image,
        env,
        startup_raw: String(customType.startup_raw || '').slice(0, 1500),
        stop_command: String(customType.stop_command || '^C').slice(0, 100),
        config_files: configFiles,
        install,
        features: features.map(f => String(f)).slice(0, 30),
        egg_key: String(customType.egg_key || customType.key || ''),
        name: String(customType.name || 'egg')
    };
}

// Enhanced version fetching with comprehensive support and complete version history
async function fetchMinecraftVersions(serverType = 'vanilla', limit = null) {
    try {
        const software = SERVER_SOFTWARE[serverType];
        let versions = [];
        
        switch (serverType) {
            case 'vanilla':
                try {
                    const vanillaResponse = await axios.get(software.manifestUrl, { timeout: 10000 });
                    versions = vanillaResponse.data.versions
                        .filter(v => v.type === 'release')
                        .map(v => v.id);
                } catch (err) {
                    console.error('Error fetching vanilla versions:', err.message);
                    versions = getCompleteMinecraftVersions();
                }
                break;
                
            case 'paper':
            case 'waterfall':
            case 'velocity':
                try {
                    const userAgent = 'MinecraftPanel/1.0.0 (https://github.com/anuragbiswas9733832815-boop/AegisPanel)';
                    const paperResponse = (await axios.get(`https://fill.papermc.io/v3/projects/${serverType}`, { 
                        timeout: 10000,
                        headers: { 'User-Agent': userAgent }
                    })).data;
                    
                    if (paperResponse.versions) {
                        // versions is an object with version groups, flatten them
                        const allVersions = [];
                        Object.values(paperResponse.versions).forEach(group => {
                            if (Array.isArray(group)) {
                                allVersions.push(...group);
                            }
                        });
                        versions = allVersions;
                    }
                } catch (err) {
                    console.error(`Error fetching ${serverType} versions:`, err.message);
                    versions = getCommonModernVersions();
                }
                break;
                
            case 'purpur':
                try {
                    const purpurResponse = await axios.get(software.manifestUrl, { timeout: 10000 });
                    versions = purpurResponse.data.versions.reverse();
                } catch (err) {
                    console.error('Error fetching purpur versions:', err.message);
                    versions = getCommonModernVersions();
                }
                break;
                
            case 'fabric':
            case 'quilt':
                try {
                    const fabricResponse = await axios.get(software.manifestUrl, { timeout: 10000 });
                    versions = fabricResponse.data
                        .filter(v => v.stable)
                        .map(v => v.version);
                } catch (err) {
                    console.error(`Error fetching ${serverType} versions:`, err.message);
                    versions = getCommonModernVersions();
                }
                break;
                
            case 'forge':
                try {
                    const forgeResponse = await axios.get(software.manifestUrl, { timeout: 10000 });
                    const promos = forgeResponse.data.promos;
                    versions = Object.keys(promos)
                        .filter(key => key.includes('-recommended') || key.includes('-latest'))
                        .map(key => key.split('-')[0])
                        .filter((v, i, arr) => arr.indexOf(v) === i) // Remove duplicates
                        .sort((a, b) => compareVersions(b, a)); // Sort newest first
                } catch (err) {
                    console.error('Error fetching forge versions:', err.message);
                    versions = getForgeCompatibleVersions();
                }
                break;
                
            case 'mohist':
                try {
                    const mohistResponse = await axios.get(software.manifestUrl, { timeout: 10000 });
                    versions = mohistResponse.data.versions.reverse();
                } catch (err) {
                    console.error('Error fetching mohist versions:', err.message);
                    versions = getCommonModernVersions();
                }
                break;
                
            case 'spigot':
            case 'bukkit':
                // Spigot/Bukkit use BuildTools, so we provide common versions
                versions = getSpigotCompatibleVersions();
                break;
                
            case 'bungeecord':
                // BungeeCord is version-independent but we show compatible MC versions
                versions = getProxyCompatibleVersions();
                break;
                
            default:
                versions = getCompleteMinecraftVersions();
        }
        
        // Apply limit if specified
        if (limit && limit > 0 && versions.length > limit) {
            versions = versions.slice(0, limit);
        }
        
        return versions.length > 0 ? versions : getCompleteMinecraftVersions();
        
    } catch (err) {
        console.error(`Error fetching versions for ${serverType}:`, err.message);
        return getCompleteMinecraftVersions();
    }
}

// Fetch builds (with build numbers) for a specific version
async function fetchVersionBuilds(serverType = 'paper', version = 'latest') {
    try {
        const software = SERVER_SOFTWARE[serverType];
        if (!software || !software.manifestUrl) {
            return [];
        }
        
        let builds = [];
        const userAgent = 'MinecraftPanel/1.0.0 (https://github.com/anuragbiswas9733832815-boop/AegisPanel)';
        
        switch (serverType) {
            case 'paper':
            case 'waterfall':
            case 'velocity':
                try {
                    // First, get the version if 'latest' was specified
                    let targetVersion = version;
                    if (version === 'latest') {
                        const versionsResp = (await axios.get(`https://fill.papermc.io/v3/projects/${serverType}`, { 
                            timeout: 10000,
                            headers: { 'User-Agent': userAgent }
                        })).data;
                        
                        if (versionsResp.versions) {
                            const allVersions = [];
                            Object.values(versionsResp.versions).forEach(group => {
                                if (Array.isArray(group)) {
                                    allVersions.push(...group);
                                }
                            });
                            
                            if (allVersions.length > 0) {
                                targetVersion = allVersions[0];
                            }
                        }
                    }
                    
                    // Now fetch builds for this version
                    const buildsResp = (await axios.get(`https://fill.papermc.io/v3/projects/${serverType}/versions/${targetVersion}/builds`, { 
                        timeout: 10000,
                        headers: { 'User-Agent': userAgent }
                    })).data;
                    
                    if (Array.isArray(buildsResp) && buildsResp.length > 0) {
                        builds = buildsResp
                            .slice(0, 20) // Show last 20 builds
                            .map(b => ({
                                version: targetVersion,
                                build: b.id,
                                channel: b.channel || 'default',
                                timestamp: b.created?.date || null,
                                downloads: b.downloads ? Object.keys(b.downloads).length : 0
                            }));
                    }
                } catch (err) {
                    console.error(`Error fetching ${serverType} builds for ${version}:`, err.message);
                }
                break;
                
            case 'purpur':
                try {
                    let targetVersion = version;
                    if (version === 'latest') {
                        const versionsResp = (await axios.get('https://api.purpurmc.org/v2/purpur', { timeout: 10000 })).data;
                        if (versionsResp.versions && versionsResp.versions.length > 0) {
                            targetVersion = versionsResp.versions[versionsResp.versions.length - 1];
                        }
                    }
                    
                    const latestResp = (await axios.get(`https://api.purpurmc.org/v2/purpur/${targetVersion}/latest`, { timeout: 10000 })).data;
                    
                    if (latestResp && latestResp.build) {
                        builds = [{
                            version: targetVersion,
                            build: latestResp.build,
                            channel: 'latest',
                            timestamp: latestResp.timestamp || null,
                            downloads: 1
                        }];
                    }
                } catch (err) {
                    console.error(`Error fetching Purpur builds for ${version}:`, err.message);
                }
                break;
        }
        
        return builds;
    } catch (err) {
        console.error(`Error fetching builds for ${serverType}:`, err.message);
        return [];
    }
}


function getCompleteMinecraftVersions() {
    return [
        // Latest versions (1.21+)
        '1.21.11', '1.21.10', '1.21.9', '1.21.8', '1.21.7', '1.21.6', '1.21.5', '1.21.4', '1.21.3', '1.21.2', '1.21.1', '1.21',
        '1.20.6', '1.20.5', '1.20.4', '1.20.3', '1.20.2', '1.20.1', '1.20',
        
        // 1.19.x series
        '1.19.4', '1.19.3', '1.19.2', '1.19.1', '1.19',
        
        // 1.18.x series
        '1.18.2', '1.18.1', '1.18',
        
        // 1.17.x series
        '1.17.1', '1.17',
        
        // 1.16.x series (very popular)
        '1.16.5', '1.16.4', '1.16.3', '1.16.2', '1.16.1', '1.16',
        
        // 1.15.x series
        '1.15.2', '1.15.1', '1.15',
        
        // 1.14.x series
        '1.14.4', '1.14.3', '1.14.2', '1.14.1', '1.14',
        
        // 1.13.x series
        '1.13.2', '1.13.1', '1.13',
        
        // 1.12.x series (very popular for mods)
        '1.12.2', '1.12.1', '1.12',
        
        // 1.11.x series
        '1.11.2', '1.11.1', '1.11',
        
        // 1.10.x series
        '1.10.2', '1.10.1', '1.10',
        
        // 1.9.x series
        '1.9.4', '1.9.3', '1.9.2', '1.9.1', '1.9',
        
        // 1.8.x series (very popular for PvP)
        '1.8.9', '1.8.8', '1.8.7', '1.8.6', '1.8.5', '1.8.4', '1.8.3', '1.8.2', '1.8.1', '1.8',
        
        // 1.7.x series (legacy but still used)
        '1.7.10', '1.7.9', '1.7.8', '1.7.7', '1.7.6', '1.7.5', '1.7.4', '1.7.2',
        
        // Older versions (for historical servers)
        '1.6.4', '1.6.2', '1.6.1',
        '1.5.2', '1.5.1',
        '1.4.7', '1.4.6', '1.4.5', '1.4.4', '1.4.2',
        '1.3.2', '1.3.1',
        '1.2.5', '1.2.4', '1.2.3', '1.2.1',
        '1.1', '1.0'
    ];
}

// Modern versions (1.16+) for newer server software
function getCommonModernVersions() {
    return [
        '1.21.4', '1.21.3', '1.21.2', '1.21.1', '1.21',
        '1.20.6', '1.20.5', '1.20.4', '1.20.3', '1.20.2', '1.20.1', '1.20',
        '1.19.4', '1.19.3', '1.19.2', '1.19.1', '1.19',
        '1.18.2', '1.18.1', '1.18',
        '1.17.1', '1.17',
        '1.16.5', '1.16.4', '1.16.3', '1.16.2', '1.16.1', '1.16'
    ];
}

// Forge-compatible versions (popular modding versions)
function getForgeCompatibleVersions() {
    return [
        '1.21.1', '1.21', '1.20.6', '1.20.4', '1.20.1', '1.20',
        '1.19.4', '1.19.2', '1.19', '1.18.2', '1.18.1', '1.17.1',
        '1.16.5', '1.16.4', '1.16.3', '1.16.1', '1.15.2', '1.14.4',
        '1.13.2', '1.12.2', '1.11.2', '1.10.2', '1.9.4', '1.8.9', '1.7.10'
    ];
}

// Spigot-compatible versions
function getSpigotCompatibleVersions() {
    return [
        '1.21.4', '1.21.3', '1.21.2', '1.21.1', '1.21',
        '1.20.6', '1.20.4', '1.20.2', '1.20.1', '1.20',
        '1.19.4', '1.19.3', '1.19.2', '1.19.1', '1.19',
        '1.18.2', '1.18.1', '1.18', '1.17.1', '1.17',
        '1.16.5', '1.16.4', '1.16.3', '1.16.2', '1.16.1',
        '1.15.2', '1.15.1', '1.14.4', '1.13.2', '1.12.2',
        '1.11.2', '1.10.2', '1.9.4', '1.8.8'
    ];
}

// Proxy-compatible versions (shows MC versions the proxy supports)
function getProxyCompatibleVersions() {
    return [
        '1.21.x', '1.20.x', '1.19.x', '1.18.x', '1.17.x', '1.16.x',
        '1.15.x', '1.14.x', '1.13.x', '1.12.x', '1.11.x', '1.10.x',
        '1.9.x', '1.8.x', '1.7.x'
    ];
}

// Version comparison utility
function compareVersions(a, b) {
    const aParts = a.split('.').map(Number);
    const bParts = b.split('.').map(Number);
    
    for (let i = 0; i < Math.max(aParts.length, bParts.length); i++) {
        const aPart = aParts[i] || 0;
        const bPart = bParts[i] || 0;
        
        if (aPart > bPart) return 1;
        if (aPart < bPart) return -1;
    }
    
    return 0;
}

// Validate custom version format
function isValidMinecraftVersion(version) {
    // Allow standard version formats
    const patterns = [
        /^\d+\.\d+(\.\d+)?$/, // 1.20.1, 1.20, etc.
        /^\d+\.\d+\.\d+-\w+$/, // 1.20.1-pre1, 1.20.1-rc1
        /^\d+w\d+[a-z]$/, // 20w14a (snapshots)
        /^latest$/i, // "latest"
        /^snapshot$/i // "snapshot"
    ];
    
    return patterns.some(pattern => pattern.test(version.trim()));
}

// Get all available server software organized by category
function getAvailableServerSoftware() {
    const categories = {};
    
    Object.entries(SERVER_SOFTWARE).forEach(([key, software]) => {
        if (!categories[software.category]) {
            categories[software.category] = [];
        }
        categories[software.category].push({
            key,
            ...software
        });
    });
    
    return categories;
}
function saveServerStartTime(serverId, startTime) {
  // Remote-only architecture: server start time is managed by remote node agent
  console.log(`ℹ️ [Remote-Only] Server start time tracking managed by remote node for server ${serverId}`);
}

function loadServerStartTime(serverId) {
  try {
    // Remote-only architecture: start times are managed by remote node
    // This function is deprecated but kept for compatibility
    return null;
  } catch (err) {
    console.error(`Failed to load start time for server ${serverId}:`, err.message);
    return null;
  }
}

function deleteServerStartTime(serverId) {
  // Remote-only architecture: server start time is managed by remote node agent
  console.log(`ℹ️ [Remote-Only] Server start time cleanup managed by remote node for server ${serverId}`);
}
const serverLogPositions = {};
let globalSettings = {
    registrationEnabled: true,
    panelName: 'AegisPanel',
    panelDescription: 'Powerful Minecraft Server Management',
    siteIcon: '/logo.png',
    headerIcon: '/logo.png',
    footerText: '© 2026 AegisPanel',
    theme: 'default',
    userRenewalEnabled: false,
    userRenewalDays: 30,
    defaultLeaseDays: 0,
    // Off-panel S3-compatible backup copy (Backblaze B2 supported).
    // Secrets are stored as plain text in panel_settings by design and are
    // only rendered on the admin settings page.
    backupStorageConfig: {
        enabled: false,
        endpoint: '',
        region: 'us-east-1',
        bucket: '',
        prefix: 'aegispanel-backups/',
        accessKeyId: '',
        secretAccessKey: '',
        pathStyle: true
    },
    // Outbound mail (node-offline alerts, backup-failure alerts, renewal
    // reminders). Disabled until an admin configures it under
    // Admin → Settings → System → SMTP.
    smtpConfig: {
        enabled: false,
        host: '',
        port: 587,
        secure: false,
        user: '',
        pass: '',
        from: '',
        fromName: 'AegisPanel'
    },
    // Days before a server's expires_at at which the owner is emailed a
    // renewal reminder (0 disables reminders).
    renewalReminderDays: 7,
    // DDoS protection integration. DISABLED by default; the arming decision
    // happens once at panel boot, so enabling requires a panel restart.
    // Provider 'webhook' posts a signed JSON payload to your own endpoint
    // (e.g. n8n) which applies the protection — wire it to Path.net /
    // TCPShield / OVH game-shield however you deploy those.
    ddosConfig: {
        enabled: false,
        provider: 'webhook',
        webhookUrl: '',
        webhookSecret: '',
        notes: ''
    },
    // Panel-wide maintenance mode: non-admins get a 503 maintenance page.
    maintenanceMode: {
        enabled: false,
        message: ''
    },
    // Login with Discord (OAuth2) — configured from Admin → Settings → System.
    // Saving any field here switches Discord login from the DISCORD_CLIENT_ID /
    // DISCORD_CLIENT_SECRET / PANEL_URL env vars to these saved settings; when
    // nothing is saved the env vars keep working (legacy installs).
    discordConfig: {
        enabled: false,
        clientId: '',
        clientSecret: '',
        panelUrl: ''
    }
};
// Legacy keys removed from the panel; stripped again after the DB load below
// so old panel_settings rows cannot resurrect them.
const RETIRED_SETTING_KEYS = ['maxServersPerUser', 'defaultRam', 'defaultPort'];
// Boot-time snapshot of the persisted DDoS config — armed only when
// enabled in panel_settings AND a restart happened since saving.
let DDOS_ARMED = false;
// Live stats cache (Pterodactyl-style real-time monitoring)
const liveStats = {};
// Initialize database
const db = new sqlite3.Database(DB_PATH, (err) => {
    if (err) {
        logger.error('Failed to open database:', { error: err.message });
        process.exit(1);
    }
    logger.success('Connected to SQLite database');
});

// Create tables
db.serialize(() => {
    // API tokens table (public API authentication; SHA-256 hashes only)
    db.run(`CREATE TABLE IF NOT EXISTS api_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        prefix TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        created_by INTEGER NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        last_used_at DATETIME,
        revoked_at DATETIME,
        FOREIGN KEY (created_by) REFERENCES users (id)
    )`);

    // Users table
    db.run(`CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password TEXT NOT NULL,
        role TEXT DEFAULT 'user',
        status TEXT DEFAULT 'active',
        display_name TEXT,
        profile_picture TEXT,
        theme_preference TEXT DEFAULT 'dark',
        theme_primary_color TEXT DEFAULT '#2d6a4f',
        theme_accent_color TEXT DEFAULT '#40916c',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    
    // Notifications table
    db.run(`CREATE TABLE IF NOT EXISTS notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        type TEXT DEFAULT 'info',
        icon TEXT DEFAULT 'info-circle',
        is_read BOOLEAN DEFAULT 0,
        action_url TEXT,
        action_text TEXT,
        server_id INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users (id),
        FOREIGN KEY (server_id) REFERENCES servers (id)
    )`);
    
    // User profiles table for extended user information
    db.run(`CREATE TABLE IF NOT EXISTS user_profiles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL UNIQUE,
        display_name TEXT,
        bio TEXT,
        location TEXT,
        website TEXT,
        profile_picture TEXT,
        theme_preference TEXT DEFAULT 'dark',
        theme_primary_color TEXT DEFAULT '#2d6a4f',
        theme_accent_color TEXT DEFAULT '#40916c',
        language TEXT DEFAULT 'en',
        timezone TEXT DEFAULT 'UTC',
        email_notifications BOOLEAN DEFAULT 1,
        push_notifications BOOLEAN DEFAULT 1,
        security_notifications BOOLEAN DEFAULT 1,
        notification_frequency TEXT DEFAULT 'immediate',
        quiet_hours_start TEXT,
        quiet_hours_end TEXT,
        two_factor_enabled BOOLEAN DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
    )`);
    
    // Notification preferences table
    db.run(`CREATE TABLE IF NOT EXISTS notification_preferences (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        category TEXT NOT NULL,
        enabled BOOLEAN DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
        UNIQUE(user_id, category)
    )`);
    
    // User activity table for tracking user actions
    db.run(`CREATE TABLE IF NOT EXISTS user_activity (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        action TEXT NOT NULL,
        description TEXT,
        ip_address TEXT,
        user_agent TEXT,
        metadata TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
    )`);
    
    // Update notifications table to include category and metadata
    db.run('ALTER TABLE notifications ADD COLUMN category TEXT DEFAULT "general"', (err) => {
        if (err && !err.message.includes('duplicate column name')) {
            console.error('Error adding category column to notifications:', err.message);
        }
    });
    
    db.run('ALTER TABLE notifications ADD COLUMN metadata TEXT', (err) => {
        if (err && !err.message.includes('duplicate column name')) {
            console.error('Error adding metadata column to notifications:', err.message);
        }
    });
    
    db.run('ALTER TABLE notifications ADD COLUMN updated_at DATETIME DEFAULT CURRENT_TIMESTAMP', (err) => {
        if (err && !err.message.includes('duplicate column name')) {
            console.error('Error adding updated_at column to notifications:', err.message);
        }
    });
    
    // Servers table (added server_ip, ip_alias, port_alias, additional_ports)
    db.run(`CREATE TABLE IF NOT EXISTS servers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT,
        owner_id INTEGER NOT NULL,
        ram INTEGER NOT NULL,
        cpu INTEGER DEFAULT 1,
        disk INTEGER DEFAULT 1024,
        port INTEGER NOT NULL,
        server_ip TEXT DEFAULT '',
        ip_alias TEXT,
        port_alias TEXT,
        additional_ports TEXT DEFAULT '[]',
        status TEXT DEFAULT 'stopped',
        version TEXT DEFAULT 'latest',
        server_type TEXT DEFAULT 'vanilla',
        node_id INTEGER,
        settings TEXT DEFAULT '{}',
        startup_command TEXT DEFAULT 'java -Xms{xms}M -Xmx{ram}M -jar server.jar nogui',
        backup_limit INTEGER DEFAULT 10,
        python_version TEXT,
        java_version TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (owner_id) REFERENCES users (id)
    )`);
    
    // FIX: Ensure all existing servers have a valid disk value (not NULL or 0)
    db.run(`UPDATE servers SET disk = 10240 WHERE disk IS NULL OR disk = 0`, function(err) {
        if (err) {
            console.error('Failed to fix disk values:', err);
        } else if (this.changes > 0) {
            console.log(`✅ Fixed ${this.changes} servers with invalid disk values (set to 10240 MB = 10GB)`);
        }
    });
    
    // ADD startup_command column if it doesn't exist
    db.run(`ALTER TABLE servers ADD COLUMN startup_command TEXT DEFAULT 'java -Xms{xms}M -Xmx{ram}M -jar server.jar nogui'`, function(err) {
        if (err && err.message.includes('duplicate column')) {
            // Column already exists, that's fine
        } else if (err) {
            console.error('Error adding startup_command column:', err);
        } else {
            console.log('✅ Added startup_command column to servers table');
        }
    });
    // Egg (pelican-eggs) runtime snapshot for servers created from an imported egg:
    // docker image, env vars, startup/stop, config-file auto-patch spec. Additive.
    db.run(`ALTER TABLE servers ADD COLUMN egg_config TEXT`, function(err) {
        if (err && err.message.includes('duplicate column')) {
            // Column already exists, that's fine
        } else if (err) {
            console.error('Error adding egg_config column:', err);
        }
    });
    
    // ADD backup_limit column if it doesn't exist
    db.run(`ALTER TABLE servers ADD COLUMN backup_limit INTEGER DEFAULT 10`, function(err) {
        if (err && err.message.includes('duplicate column')) {
            // Column already exists, that's fine
        } else if (err) {
            console.error('Error adding backup_limit column:', err);
        } else {
            console.log('✅ Added backup_limit column to servers table');
        }
    });

    // ADD allocation_limit column if it doesn't exist
    db.run(`ALTER TABLE servers ADD COLUMN allocation_limit INTEGER DEFAULT 5`, function(err) {
        if (err && err.message.includes('duplicate column')) {
            // Column already exists, that's fine
        } else if (err) {
            console.error('Error adding allocation_limit column:', err);
        } else {
            console.log('✅ Added allocation_limit column to servers table');
        }
    });

    // Server expiry / lease columns: expires_at (NULL = lifetime), expiry_suspended (1 when auto-suspended for expiry),
    // user_renewed_at (timestamp of the user's one-time self-renewal, per server)
    db.run(`ALTER TABLE servers ADD COLUMN expires_at TEXT`, function(err) {
        if (err && err.message.includes('duplicate column')) {
            // Column already exists, that's fine
        } else if (err) {
            console.error('Error adding expires_at column:', err);
        } else {
            console.log('✅ Added expires_at column to servers table');
        }
    });
    db.run(`ALTER TABLE servers ADD COLUMN expiry_suspended INTEGER DEFAULT 0`, function(err) {
        if (err && err.message.includes('duplicate column')) {
            // Column already exists, that's fine
        } else if (err) {
            console.error('Error adding expiry_suspended column:', err);
        } else {
            console.log('✅ Added expiry_suspended column to servers table');
        }
    });
    db.run(`ALTER TABLE servers ADD COLUMN user_renewed_at TEXT`, function(err) {
        if (err && err.message.includes('duplicate column')) {
            // Column already exists, that's fine
        } else if (err) {
            console.error('Error adding user_renewed_at column:', err);
        } else {
            console.log('✅ Added user_renewed_at column to servers table');
        }
    });
    // Renewal-reminder bookkeeping + per-server DDoS protection flag.
    db.run(`ALTER TABLE servers ADD COLUMN expiry_reminder_sent_at TEXT`, function(err) {
        if (err && !err.message.includes('duplicate column')) console.error('Error adding expiry_reminder_sent_at column:', err);
    });
    db.run(`ALTER TABLE servers ADD COLUMN python_version TEXT`, function(err) {
        if (err && !/duplicate column name/i.test(err.message)) {
            console.error('Error adding python_version column:', err);
        } else if (!err) {
            console.log('✅ Added python_version column to servers table');
        }
    });
    db.run(`ALTER TABLE servers ADD COLUMN java_version TEXT`, function(err) {
        if (err && !/duplicate column name/i.test(err.message)) {
            console.error('Error adding java_version column:', err);
        } else if (!err) {
            console.log('✅ Added java_version column to servers table');
        }
    });
    db.run(`ALTER TABLE servers ADD COLUMN ddos_protected INTEGER DEFAULT 0`, function(err) {
        if (err && !err.message.includes('duplicate column')) console.error('Error adding ddos_protected column:', err);
    });
    // Resource history for the Node Monitor graphs — sampled from heartbeats
    // (throttled to one row per node per minute), pruned to 30 days.
    db.run(`CREATE TABLE IF NOT EXISTS node_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id INTEGER NOT NULL,
        cpu_percent REAL,
        memory_percent REAL,
        disk_percent REAL,
        load_avg_1m REAL,
        memory_used_bytes INTEGER,
        memory_total_bytes INTEGER,
        disk_used_bytes INTEGER,
        disk_total_bytes INTEGER,
        uptime_sec INTEGER,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_node_metrics_node_time ON node_metrics (node_id, created_at)`);

    // CLEANUP: Remove old start.sh and startup.sh files from server folders
    // These are no longer needed since startup command is now stored in database
    try {
        const serversDir = path.join(__dirname, 'daemon', 'servers');
        if (fs.existsSync(serversDir)) {
            const serverFolders = fs.readdirSync(serversDir);
            let cleanedCount = 0;
            
            serverFolders.forEach(folder => {
                const serverPath = path.join(serversDir, folder);
                const startShPath = path.join(serverPath, 'start.sh');
                const startupShPath = path.join(serverPath, 'startup.sh');
                
                // Remove start.sh if it exists
                if (fs.existsSync(startShPath)) {
                    try {
                        fs.unlinkSync(startShPath);
                        cleanedCount++;
                        console.log(`🧹 Removed start.sh from server ${folder}`);
                    } catch (err) {
                        console.warn(`Failed to remove start.sh from server ${folder}:`, err.message);
                    }
                }
                
                // Remove startup.sh if it exists
                if (fs.existsSync(startupShPath)) {
                    try {
                        fs.unlinkSync(startupShPath);
                        cleanedCount++;
                        console.log(`🧹 Removed startup.sh from server ${folder}`);
                    } catch (err) {
                        console.warn(`Failed to remove startup.sh from server ${folder}:`, err.message);
                    }
                }
            });
            
            if (cleanedCount > 0) {
                console.log(`✅ Cleaned up ${cleanedCount} startup script files from server folders`);
            }
        }
    } catch (cleanupErr) {
        console.warn('Error cleaning up startup files:', cleanupErr.message);
    }
    
    // Subusers table
    db.run(`CREATE TABLE IF NOT EXISTS subusers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        server_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        permissions TEXT DEFAULT '[]',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (server_id) REFERENCES servers(id),
        FOREIGN KEY (user_id) REFERENCES users(id)
    )`);
    // Backups table
    db.run(`CREATE TABLE IF NOT EXISTS backups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        server_id INTEGER NOT NULL,
        file TEXT NOT NULL,
        name TEXT,
        description TEXT,
        size TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (server_id) REFERENCES servers(id)
    )`);
    // File logs table
    db.run(`CREATE TABLE IF NOT EXISTS file_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        server_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        action TEXT NOT NULL,
        file_path TEXT NOT NULL,
        details TEXT DEFAULT '{}',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (server_id) REFERENCES servers(id),
        FOREIGN KEY (user_id) REFERENCES users(id)
    )`);
    // Global settings table
    db.run(`CREATE TABLE IF NOT EXISTS panel_settings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT UNIQUE NOT NULL,
        value TEXT NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    // Password reset tokens (single-use, 30 min expiry)
    db.run(`CREATE TABLE IF NOT EXISTS password_resets (
        token TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER DEFAULT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_password_resets_user ON password_resets(user_id)`);
    db.run(`ALTER TABLE users ADD COLUMN discord_id TEXT`, (err) => { if (err && !/duplicate column/i.test(err.message)) console.error('Error adding discord_id column:', err.message); });
    db.run(`ALTER TABLE servers ADD COLUMN maintenance INTEGER DEFAULT 0`, (err) => { if (err && !/duplicate column/i.test(err.message)) console.error('Error adding servers.maintenance:', err.message); });
    // Custom server types ("data-driven eggs"): admin-defined install specs for
    // software beyond the built-in catalog. The panel resolves the download URL at
    // server-create time and hands the daemon a fully-resolved spec, so new
    // games/platforms work without touching the built-in catalog in code.
    db.run(`CREATE TABLE IF NOT EXISTS custom_server_types (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        category TEXT DEFAULT 'Custom',
        icon TEXT DEFAULT 'fas fa-cube',
        color TEXT DEFAULT '#4CAF50',
        versions_url TEXT,
        versions_path TEXT DEFAULT 'versions',
        version_field TEXT,
        version_filter_field TEXT,
        version_filter_value TEXT,
        version_sort TEXT DEFAULT 'none',
        limit_versions INTEGER DEFAULT 30,
        builds_url TEXT,
        builds_path TEXT DEFAULT '',
        build_id_field TEXT DEFAULT 'id',
        build_url_field TEXT DEFAULT '',
        download_url TEXT NOT NULL,
        filename TEXT DEFAULT 'server.jar',
        config_template TEXT DEFAULT 'mc_properties',
        post_install TEXT DEFAULT 'none',
        startup_command TEXT DEFAULT '',
        enabled INTEGER DEFAULT 1,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        source TEXT DEFAULT 'custom',
        egg_path TEXT,
        egg_key TEXT,
        docker_images TEXT,
        variables TEXT,
        install_script TEXT,
        install_container TEXT,
        startup_raw TEXT,
        stop_command TEXT,
        egg_features TEXT,
        author TEXT,
        config_files TEXT
    )`);
    // Egg (pelican-eggs/eggs) columns, added later — ALTER is idempotent by swallowing the duplicate-column error.
    ['source TEXT DEFAULT \'custom\'',
     'egg_path TEXT',
     'egg_key TEXT',
     'docker_images TEXT',
     'variables TEXT',
     'install_script TEXT',
     'install_container TEXT',
     'startup_raw TEXT',
     'stop_command TEXT',
     'egg_features TEXT',
     'author TEXT',
     'config_files TEXT',
     'install_trusted INTEGER DEFAULT 0',
     'install_entrypoint TEXT'].forEach(col => {
        db.run(`ALTER TABLE custom_server_types ADD COLUMN ${col}`, function(alterErr) {
            if (alterErr && !/duplicate column/i.test(alterErr.message || '')) {
                console.error(`Error adding custom_server_types column "${col}":`, alterErr.message);
            }
        });
    });
    // Create admin user if not exists
    db.get('SELECT * FROM users WHERE username = ?', ['admin'], (err, row) => {
        if (err) console.error('Error checking admin:', err);
        if (!row) {
            const hashedPassword = bcrypt.hashSync('admin123', 10);
            db.run('INSERT INTO users (username, email, password, role) VALUES (?, ?, ?, ?)',
                ['admin', 'admin@example.com', hashedPassword, 'admin'],
                (err) => {
                    if (err) console.error('Error creating admin:', err);
                    else console.log('Admin user created (username: admin, password: admin123)');
                }
            );
        }
    });
    // Load global settings from database
    db.all('SELECT * FROM panel_settings', (err, rows) => {
        if (!err && rows) {
            rows.forEach(row => {
                if (RETIRED_SETTING_KEYS.includes(row.key)) return;
                try {
                    globalSettings[row.key] = JSON.parse(row.value);
                } catch {
                    globalSettings[row.key] = row.value;
                }
            });
        }
        // Snapshot the persisted DDoS config at boot — this is the "restart
        // required" semantic: settings saved in the UI only take effect here.
        DDOS_ARMED = computeDdosArmed(globalSettings.ddosConfig);
        if (DDOS_ARMED) {
            const c = getDdosConfig();
            console.log(`[ddos] protection ARMED at boot (provider=${c.provider}, webhook configured) — per-server toggles will fire it`);
        } else {
            console.log('[ddos] protection disabled (set it in Admin → Settings → System and restart the panel to arm)');
        }
    });
    
    // All servers are now handled by remote nodes
    console.log('✅ Panel initialized - all servers managed by remote nodes');
});
// Restore running servers after DB init
async function restoreServers() {
    const servers = await dbAll('SELECT id, status, expiry_suspended FROM servers');
    for (const { id, status, expiry_suspended } of servers) {
        if (Number(expiry_suspended) === 1) continue; // expired lease — remains suspended until renewed
        const isRunning = await isServerRunning(id);
        if (isRunning) {
            // Load start time from file, or use current time if not found
            const savedStartTime = loadServerStartTime(id);
            serverStartTimes[id] = savedStartTime || Date.now();
            console.log(`Loaded start time for server ${id}: ${new Date(serverStartTimes[id]).toISOString()}`);
            
            onlinePlayers[id] = [];
            startLogTail(id);
            if (status !== 'running') {
                await dbRun('UPDATE servers SET status = ? WHERE id = ?', ['running', id]);
            }
        } else if (status === 'running') {
            await dbRun('UPDATE servers SET status = ? WHERE id = ?', ['stopped', id]);
        }
    }
    // Server states restored silently
}
restoreServers().catch(err => console.error('Restore servers error:', err));

// Live stats emission now handled by:
// 1. getServerStats() - unified function for local and remote servers
// 2. refreshRemoteServerStats() - keeps remote node data fresh
// 3. Global broadcast interval - emits consolidated stats every 2 seconds

// Removed: updateLiveStats() function (lines 879-1082) - was causing duplicate stat broadcasts
// Now using consolidated getServerStats() + refreshRemoteServerStats() for all updates

// Helper: Save global settings to database
function saveGlobalSettings() {
    // Returns a promise resolving once every key has been written (never rejects).
    return Promise.all(Object.entries(globalSettings).map(([key, value]) =>
        new Promise((resolve) => {
            db.run(`INSERT OR REPLACE INTO panel_settings (key, value) VALUES (?, ?)`,
                [key, JSON.stringify(value)],
                (err) => {
                    if (err) console.error('Error saving setting:', err);
                    resolve();
                }
            );
        })
    ));
}
// Middleware
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Test route - simple version (before /api middleware)
app.get('/test-json', (req, res) => {
    res.json({ test: 'working' });
});

// Test endpoint for nodes API
app.get('/api/nodes/test/list', async (req,res)=>{ 
    try {
        const rows = await dbAll('SELECT id,name FROM nodes ORDER BY id');
        res.json({success:true, count:rows.length, nodes:rows}); 
    } catch(e) {
        console.error('[TEST] Error:', e);
        res.status(500).json({error: e.message});
    }
});

// Add a catch-all for all /api requests to trace routing
app.use((req, res, next) => {
    // Removed verbose [TRACE] logging for cleaner console
    next();
});

// Request logging middleware
app.use((req, res, next) => {
    if (req.path.includes('/admin/users/') && req.path.includes('/edit')) {
        console.log('=== REQUEST TO USER EDIT ===');
        console.log('Method:', req.method);
        console.log('URL:', req.url);
        console.log('Path:', req.path);
        console.log('Params:', req.params);
        console.log('========================');
    }
    next();
});
// Session configuration (fixed - single proper session with flash after)
// Never fall back to a hardcoded session secret: without SESSION_SECRET a
// persistent random secret is generated and stored locally so sessions
// survive restarts but cannot be forged by anyone who knows a default.
function loadOrCreateSessionSecret() {
    if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
    const secretPath = path.join(DATA_DIR, '.session-secret');
    try {
        const existing = fs.readFileSync(secretPath, 'utf8').trim();
        if (existing.length >= 32) return existing;
    } catch (e) {}
    const secret = require('crypto').randomBytes(48).toString('hex');
    try { fs.writeFileSync(secretPath, secret, { mode: 0o600 }); } catch (e) {}
    return secret;
}

const sessionMiddleware = session({
    secret: loadOrCreateSessionSecret(),
    name: 'atyro_session', // Obscure tech stack (replaces default connect.sid)
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true, // Mitigate XSS cookie theft
        sameSite: 'lax', // CSRF protection
        secure: process.env.COOKIE_SECURE === 'true', // Configurable for HTTPS
        maxAge: 24 * 60 * 60 * 1000 // 24 hours
    }
});
app.use(sessionMiddleware);

// ================================================
// API TOKEN INJECTION (Bearer aep_...)
// Admin-created API tokens authenticate /api/* requests as the
// admin who created them — the same trust level as the admin's
// browser session, without cookies. Token management itself is
// restricted to browser sessions below.
// ================================================
function sha256Hex(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

async function resolveApiToken(rawToken) {
    try {
        const tokenHash = sha256Hex(rawToken);
        const row = await dbGet('SELECT * FROM api_tokens WHERE token_hash = ?', [tokenHash]);
        if (!row || row.revoked_at) return null;
        // Fire-and-forget: record usage without blocking the request.
        dbRun('UPDATE api_tokens SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?', [row.id]).catch(() => {});
        const user = await dbGet('SELECT id, username, email, role, status FROM users WHERE id = ?', [row.created_by]);
        if (!user || user.status !== 'active') return null;
        return { token: row, user };
    } catch (err) {
        console.error('[api-tokens] resolve error:', err.message);
        return null;
    }
}

const API_TOKEN_PATTERN = /^Bearer\s+(aep_[A-Za-z0-9_-]{20,100})$/;

app.use(async (req, res, next) => {
    const match = API_TOKEN_PATTERN.exec(req.headers.authorization || '');
    if (!match) return next();
    if (!req.path.startsWith('/api/')) return next(); // tokens are API-only, never the web UI

    const resolved = await resolveApiToken(match[1]);
    if (!resolved) {
        return res.status(401).json({ error: 'Invalid or revoked API token' });
    }

    req.session.user = {
        id: resolved.user.id,
        username: resolved.user.username,
        email: resolved.user.email,
        role: resolved.user.role
    };
    req.apiToken = {
        id: resolved.token.id,
        name: resolved.token.name,
        prefix: resolved.token.prefix
    };
    next();
});

// ================================================
// SERVER EXPIRY LOCKOUT
// Servers whose lease has run out are fully locked to non-admins:
// console, files, backups, plugins, worlds, network, start/stop — everything.
// Admins bypass the lockout (they manage renewals).
// POST /servers/:id/renew is exempt; the route enforces its own rules
// (global toggle, per-server one-time limit, expiry state).
// ================================================
function isServerExpired(server) {
    if (!server) return false;
    if (Number(server.expiry_suspended) === 1) return true;
    if (server.expires_at && Date.parse(server.expires_at) <= Date.now()) return true;
    return false;
}

const EXPIRY_RENEW_POST = /^\/servers\/\d+\/renew\/?$/;

app.use(async (req, res, next) => {
    try {
        const match = /^\/(servers|api\/servers)\/(\d+)(\/|$)/.exec(req.path);
        if (!match) return next();
        if (req.method === 'POST' && EXPIRY_RENEW_POST.test(req.path)) return next();

        const user = req.session && req.session.user;
        if (!user) return next();             // unauthenticated → handled by the route's own auth
        if (user.role === 'admin') return next(); // admins manage and renew

        const serverId = parseInt(match[2], 10);
        if (!serverId) return next();

        const server = await dbGet('SELECT id, expires_at, expiry_suspended, maintenance FROM servers WHERE id = ?', [serverId]);

        // Per-server maintenance mode — panel writes are blocked for non-admins;
        // the owner can still view the pages and toggle it back off.
        const MAINT_TOGGLE = /^\/servers\/\d+\/maintenance\/toggle\/?$/;
        if (server && Number(server.maintenance) === 1 && req.method !== 'GET' && req.method !== 'HEAD' && !MAINT_TOGGLE.test(req.path)) {
            const message = 'This server is in maintenance mode. Actions are disabled until an admin (or the owner) ends it.';
            const wantsJson = req.xhr
                || req.path.startsWith('/api/')
                || (req.headers.accept || '').includes('application/json')
                || req.method !== 'GET';
            if (wantsJson) {
                return res.status(409).json({ error: message, maintenance: true });
            }
            return res.status(409).render('error', await getTemplateVars(req, null, {
                message,
                status: 409,
                title: 'Server Maintenance'
            }));
        }

        if (!isServerExpired(server)) return next();

        const message = 'This server has expired. An administrator must renew it before you can use it again.';
        const wantsJson = req.xhr
            || req.path.startsWith('/api/')
            || (req.headers.accept || '').includes('application/json')
            || req.method !== 'GET';
        if (wantsJson) {
            return res.status(403).json({ error: message, expired: true, expires_at: server.expires_at });
        }
        return res.status(403).render('error', await getTemplateVars(req, null, {
            message,
            status: 403,
            title: 'Server Expired'
        }));
    } catch (err) {
        console.error('[expiry-guard] error:', err.message);
        next();
    }
});

// ================================================
// PANEL MAINTENANCE MODE
// Global flag in panel_settings ('maintenanceMode': {enabled, message}).
// When enabled, everyone except admins is locked out of the panel — pages
// get a 503 maintenance page, APIs/fetches get a JSON 503. Admins keep full
// access (they toggle it off again). /auth/login and /status stay open so
// the admin can get in and the public status page keeps showing.
// ================================================
const maintenanceTtl = { at: 0, value: null };
async function getMaintenanceMode() {
    const now = Date.now();
    if (maintenanceTtl.value && now - maintenanceTtl.at < 30000) return maintenanceTtl.value;
    try {
        const row = await dbGet("SELECT value FROM panel_settings WHERE key = 'maintenanceMode'");
        let value = null;
        try { value = row ? JSON.parse(row.value) : null; } catch { value = null; }
        const m = { enabled: !!(value && value.enabled), message: (value && value.message ? String(value.message) : '').slice(0, 300) };
        maintenanceTtl.at = now;
        maintenanceTtl.value = m;
        return m;
    } catch (err) {
        console.error('[maintenance] read failed:', err.message);
        return { enabled: false, message: '' };
    }
}
function invalidateMaintenanceCache() { maintenanceTtl.at = 0; maintenanceTtl.value = null; }

app.use(async (req, res, next) => {
    try {
        const m = await getMaintenanceMode();
        res.locals.maintenanceMode = m;
        if (!m.enabled) return next();
        const user = req.session && req.session.user;
        if (user && user.role === 'admin') return next(); // admins keep full access (banner shows via res.locals)

        // allow the admin to log in while the rest is down; keep the status page up
        const p = req.path || '/';
        if (p === '/auth/login' || p === '/auth/login/' || p === '/status' || p === '/status/' || p === '/status.json') return next();

        const message = m.message || 'Scheduled maintenance is in progress. Please check back shortly.';
        const wantsJson = req.xhr || p.startsWith('/api/') || (req.headers.accept || '').includes('application/json') || req.method !== 'GET';
        res.status(503);
        if (wantsJson) return res.json({ error: message, maintenance: true });
        return res.render('maintenance', await getTemplateVars(req, null, { message, title: 'Maintenance' }));
    } catch (err) {
        console.error('[maintenance] gate error:', err.message);
        next();
    }
});

// Security Headers (Clickjacking, MIME-Sniffing, XSS protection)
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
});

// Only authenticated browser sessions may open socket connections. The
// session middleware is re-run on the handshake request itself because
// express middleware is not guaranteed to have run before engine.io
// processes the polling request.
io.use((socket, next) => sessionMiddleware(socket.request, {}, next));
io.use((socket, next) => {
  const req = socket.request;
  if (req && req.session && req.session.user) return next();
  next(new Error('unauthorized'));
});
app.use(flash());
app.use((req, res, next) => {
    res.locals.messages = req.flash();
    next();
});
// View engine
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
// Make global data available to views
app.use((req, res, next) => {
    res.locals.user = req.session.user || null;
    res.locals.settings = globalSettings;
    next();
});
// File upload configuration
const upload = multer({
    dest: 'uploads/',
    limits: { fileSize: 5 * 1024 * 1024 * 1024 } // 5GB limit
});
// ================================================
// HELPER FUNCTIONS
// ================================================
// Promisified database functions
function dbGet(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => err ? reject(err) : resolve(row));
    });
}
function dbAll(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows || []));
    });
}
function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            err ? reject(err) : resolve({ lastID: this.lastID, changes: this.changes });
        });
    });
}



async function getUserNotifications(userId, limit = 50, unreadOnly = false) {
    try {
        let sql = `SELECT * FROM notifications WHERE user_id = ?`;
        const params = [userId];
        
        if (unreadOnly) {
            sql += ` AND is_read = 0`;
        }
        
        sql += ` ORDER BY created_at DESC LIMIT ?`;
        params.push(limit);
        
        return await dbAll(sql, params);
    } catch (error) {
        console.error('Error getting user notifications:', error);
        return [];
    }
}

async function markNotificationAsRead(notificationId, userId) {
    try {
        await dbRun(
            `UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?`,
            [notificationId, userId]
        );
        return true;
    } catch (error) {
        console.error('Error marking notification as read:', error);
        return false;
    }
}

async function markAllNotificationsAsRead(userId) {
    try {
        await dbRun(
            `UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0`,
            [userId]
        );
        return true;
    } catch (error) {
        console.error('Error marking all notifications as read:', error);
        return false;
    }
}

async function clearAllNotifications(userId) {
    try {
        await dbRun(`DELETE FROM notifications WHERE user_id = ?`, [userId]);
        return true;
    } catch (error) {
        console.error('Error clearing notifications:', error);
        return false;
    }
}

async function getUnreadNotificationCount(userId) {
    try {
        const result = await dbGet(
            `SELECT COUNT(*) as count FROM notifications WHERE user_id = ? AND is_read = 0`,
            [userId]
        );
        return result ? result.count : 0;
    } catch (error) {
        console.error('Error getting unread notification count:', error);
        return 0;
    }
}

// Utility: Local path resolution returns safe default in remote-only architecture
// Strict path traversal prevention: ensure requested path never escapes the server root
function resolveServerPath(serverId, requestedPath = '') {
    const safeServerId = String(serverId).replace(/[^0-9a-zA-Z_-]/g, '');
    if (!safeServerId) throw new Error('Invalid server ID');
    const base = path.resolve(__dirname, '.disabled', 'servers', safeServerId);
    const cleanRel = String(requestedPath || '').replace(/^[/\\]+/, '');
    const target = path.resolve(base, cleanRel);
    if (!target.startsWith(base + path.sep) && target !== base) {
        throw new Error('Access denied: Path traversal attempt detected');
    }
    return target;
}

// Safe ZIP extraction that prevents Zip Slip path traversal
async function safeExtractZip(zipFilePath, targetDir) {
    const resolvedTarget = path.resolve(targetDir);
    await fs.promises.mkdir(resolvedTarget, { recursive: true });
    
    return new Promise((resolve, reject) => {
        fs.createReadStream(zipFilePath)
            .pipe(unzipper.Parse())
            .on('entry', async (entry) => {
                const entryPath = entry.path.replace(/\\/g, '/');
                const extractPath = path.resolve(resolvedTarget, entryPath);
                
                // Prevent Zip Slip: ensure the extracted file remains strictly inside targetDir
                if (!extractPath.startsWith(resolvedTarget + path.sep) && extractPath !== resolvedTarget) {
                    entry.autodrain();
                    return;
                }
                
                if (entry.type === 'Directory') {
                    await fs.promises.mkdir(extractPath, { recursive: true }).catch(() => {});
                    entry.autodrain();
                } else {
                    await fs.promises.mkdir(path.dirname(extractPath), { recursive: true }).catch(() => {});
                    entry.pipe(fs.createWriteStream(extractPath))
                        .on('error', (err) => {
                            entry.autodrain();
                            reject(err);
                        });
                }
            })
            .on('error', reject)
            .on('close', resolve)
            .on('finish', resolve);
    });
}

// SSRF Protection: validate outgoing URLs to prevent access to private/internal networks
function isPrivateIpv4(ip) {
    const parts = String(ip).split('.').map(Number);
    if (parts.length !== 4 || parts.some(p => !Number.isInteger(p) || p < 0 || p > 255)) return true;
    const [a, b] = parts;
    if (a === 127 || a === 0 || a === 10) return true;          // loopback/self, "this" net, private
    if (a === 172 && b >= 16 && b <= 31) return true;           // private
    if (a === 192 && b === 168) return true;                    // private
    if (a === 169 && b === 254) return true;                    // link-local / cloud metadata (169.254.169.254)
    if (a === 100 && b >= 64 && b <= 127) return true;          // CGNAT
    if (a >= 224) return true;                                  // multicast/reserved
    return false;
}

function isPrivateIpv6(ip) {
    const lower = String(ip).toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true;      // ULA
    if (/^fe[89ab]/.test(lower)) return true;                               // link-local
    if (lower.startsWith('::ffff:')) return isPrivateIpv4(lower.slice(7));  // mapped v4
    return false;
}

async function assertSafeDownloadUrl(rawUrl) {
    let u;
    try {
        u = new URL(String(rawUrl || '').trim());
    } catch (e) {
        throw new Error('Invalid URL format');
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
        throw new Error('Only http and https protocols are allowed');
    }
    const host = String(u.hostname || '').replace(/^\[|\]$/g, '');
    if (!host) throw new Error('Invalid URL host');
    const results = await dns.promises.lookup(host, { all: true });
    for (const r of results) {
        const privateAddr = r.family === 4 ? isPrivateIpv4(r.address) : isPrivateIpv6(r.address);
        if (privateAddr) throw new Error('Private or internal IP addresses are not permitted');
    }
    return u.toString();
}

// Utility: Format file size
function formatFileSize(bytes) {
    if (!bytes || bytes === 0) return '0 Bytes';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}
// Utility: Parse server.properties
function parseProperties(content) {
    const properties = {};
    content.split('\n').forEach(line => {
        line = line.trim();
        if (line && !line.startsWith('#')) {
            const [key, ...valueParts] = line.split('=');
            const value = valueParts.join('=').trim();
            if (key && value !== undefined) {
                if (value === 'true' || value === 'false') {
                    properties[key.trim()] = value === 'true';
                } else if (!isNaN(parseInt(value, 10))) {
                    properties[key.trim()] = parseInt(value, 10);
                } else {
                    properties[key.trim()] = value;
                }
            }
        }
    });
    return properties;
}
// ================================================
// ENHANCED PORT MANAGEMENT SYSTEM WITH SMART PROTECTION
// ================================================

// Enhanced port configuration with server-type specific ranges
const PORT_CONFIG = {
    // Java Edition Servers (Standard Minecraft)
    JAVA_EDITION: {
        START_PORT: 25565,      // Default Minecraft port
        MAX_PORT: 25665,        // Allow 100 Java servers (25565-25665)
        DEFAULT_PORT: 25565,
        CATEGORY: 'Java Edition'
    },
    
    // Proxy Servers (BungeeCord, Velocity, Waterfall)
    PROXY_SERVERS: {
        START_PORT: 25700,      // Proxy server range
        MAX_PORT: 25799,        // Allow 100 proxy servers (25700-25799)
        DEFAULT_PORT: 25700,
        CATEGORY: 'Proxy Servers'
    },
    
    // Reserved system ports (never assign these)
    RESERVED_PORTS: [
        3000,               // Panel port
        22,                 // SSH
        80,                 // HTTP
        443,                // HTTPS
        3306,               // MySQL
        5432,               // PostgreSQL
        6379,               // Redis
        27017,              // MongoDB
        8080, 8443,         // Common web ports
        21, 23,             // FTP, Telnet
        53,                 // DNS
        110, 143, 993, 995, // Email ports
        1433, 1521,         // Database ports
        5000, 5001,         // Common app ports
        9000, 9001          // Common service ports
    ]
};

// Get appropriate port range for server type
function getPortRangeForServerType(serverType) {
    // Proxy servers
    if (['velocity', 'bungeecord', 'waterfall'].includes(serverType)) {
        return PORT_CONFIG.PROXY_SERVERS;
    }
    
    // Default to Java Edition for all other servers
    return PORT_CONFIG.JAVA_EDITION;
}

// Enhanced port finder with server-type awareness
async function findAvailablePortForServerType(serverType) {
    try {
        const portRange = getPortRangeForServerType(serverType);
        const usedPorts = await dbAll('SELECT port FROM servers WHERE port IS NOT NULL');
        const usedPortNumbers = usedPorts.map(row => parseInt(row.port));
        
        // Add reserved ports to used ports
        usedPortNumbers.push(...PORT_CONFIG.RESERVED_PORTS);
        
        // Find first available port in the appropriate range
        for (let port = portRange.START_PORT; port <= portRange.MAX_PORT; port++) {
            if (!usedPortNumbers.includes(port)) {
                // Double-check port is not in use by system
                if (await isPortAvailable(port)) {
                    console.log(`Assigned ${portRange.CATEGORY} port ${port} for ${serverType} server`);
                    return port;
                }
            }
        }
        
        throw new Error(`No available ports in ${portRange.CATEGORY} range (${portRange.START_PORT}-${portRange.MAX_PORT})`);
    } catch (err) {
        console.error(`Error finding available port for ${serverType}:`, err);
        throw new Error(`Failed to find available port for ${serverType}: ${err.message}`);
    }
}

// Enhanced port availability checker with better system integration
function isPortAvailable(port) {
    return new Promise((resolve) => {
        const net = require('net');
        const server = net.createServer();
        
        server.listen(port, '0.0.0.0', (err) => {
            if (err) {
                resolve(false);
            } else {
                server.once('close', () => resolve(true));
                server.close();
            }
        });
        
        server.on('error', () => resolve(false));
        
        // Timeout after 2 seconds
        setTimeout(() => {
            try {
                server.close();
            } catch (e) {}
            resolve(false);
        }, 2000);
    });
}

// Enhanced server port management with type-specific handling
async function ensureServerPortForType(serverId, serverType) {
    try {
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) throw new Error('Server not found');
        
        const portRange = getPortRangeForServerType(serverType);
        let assignedPort = server.port;
        
        // Check if current port is in the correct range for server type
        const isPortInCorrectRange = assignedPort >= portRange.START_PORT && assignedPort <= portRange.MAX_PORT;
        
        // If no port assigned, wrong range, or port conflicts, assign a new one
        if (!assignedPort || !isPortInCorrectRange || !(await isPortAvailable(assignedPort))) {
            const oldPort = assignedPort;
            assignedPort = await findAvailablePortForServerType(serverType);
            
            // Update database with new port
            await dbRun('UPDATE servers SET port = ? WHERE id = ?', [assignedPort, serverId]);
            
            if (oldPort && oldPort !== assignedPort) {
                console.log(`Migrated server ${serverId} from port ${oldPort} to ${assignedPort} (${portRange.CATEGORY} range)`);
            } else {
                console.log(`Assigned ${portRange.CATEGORY} port ${assignedPort} to server ${serverId}`);
            }
        }
        
        // Update server configuration files with correct port
        await updateServerConfigurationPort(serverId, serverType, assignedPort);
        
        return assignedPort;
    } catch (err) {
        console.error(`Error ensuring port for server ${serverId} (${serverType}):`, err);
        throw err;
    }
}

// Enhanced configuration file updates for different server types
async function updateServerConfigurationPort(serverId, serverType, port) {
    try {
        // Remote-only architecture: configuration updates are handled by remote node
        console.log(`ℹ️ [Remote-Only] Configuration updates for server ${serverId} managed by remote node`);
        return; // Silently return without attempting local file operations
    } catch (err) {
        console.warn(`[Remote-Only] Skipping local configuration for server ${serverId}`);
    }
}

// Proxy server configuration management
async function updateProxyServerPort(serverId, serverType, port) {
    try {
        console.log(`ℹ️ [Remote-Only] Proxy configuration update for server ${serverId} managed by remote node`);
        return;
    } catch (err) {
        console.warn(`[Remote-Only] Skipping local proxy configuration for server ${serverId}`);
    }
}

// Validate and sanitize velocity.toml to prevent bind port changes
function sanitizeVelocityToml(content, serverPort) {
    try {
        // Replace any bind port with the correct one
        const bindRegex = /bind\s*=\s*"[^"]*"/g;
        const correctBind = `bind = "0.0.0.0:${serverPort}"`;
        
        // If there's already a bind setting, replace it
        if (bindRegex.test(content)) {
            content = content.replace(bindRegex, correctBind);
        } else {
            // If no bind setting exists, add it at the beginning
            const lines = content.split('\n');
            const insertIndex = lines.findIndex(line => 
                line.trim() && !line.trim().startsWith('#')
            );
            
            if (insertIndex >= 0) {
                lines.splice(insertIndex, 0, correctBind);
            } else {
                lines.unshift(correctBind);
            }
            
            content = lines.join('\n');
        }
        
        return content;
    } catch (err) {
        console.error('Error sanitizing velocity.toml:', err);
        throw err;
    }
}

// Validate and sanitize BungeeCord config.yml to prevent port changes
function sanitizeBungeeCordConfig(content, serverPort) {
    try {
        // Replace any host port with the correct one
        const hostRegex = /host:\s*([^:]+):(\d+)/g;
        const correctHost = `host: 0.0.0.0:${serverPort}`;
        
        // Replace all host entries with the correct port
        content = content.replace(hostRegex, (match, ip, port) => {
            return `host: 0.0.0.0:${serverPort}`;
        });
        
        // Also handle listen entries if they exist
        const listenRegex = /listen:\s*([^:]+):(\d+)/g;
        content = content.replace(listenRegex, (match, ip, port) => {
            return `listen: 0.0.0.0:${serverPort}`;
        });
        
        // Handle bind_local_address entries
        const bindLocalRegex = /bind_local_address:\s*([^:]+):(\d+)/g;
        content = content.replace(bindLocalRegex, (match, ip, port) => {
            return `bind_local_address: 0.0.0.0:${serverPort}`;
        });
        
        return content;
    } catch (err) {
        console.error('Error sanitizing BungeeCord config.yml:', err);
        throw err;
    }
}

// Enforce proxy server port before starting (Velocity, BungeeCord, Waterfall)
async function enforceProxyServerPort(serverId, serverType, correctPort) {
    try {
        // Remote-only architecture: port enforcement handled by remote node
        console.log(`ℹ️ [Remote-Only] Port enforcement for server ${serverId} managed by remote node`);
        return;
    } catch (err) {
        console.warn(`[Remote-Only] Skipping local port enforcement for server ${serverId}`);
    }
}

// Enforce Minecraft server port before starting
async function enforceMinecraftServerPort(serverId, correctPort) {
  try {
    const server = await dbGet('SELECT node_id FROM servers WHERE id = ?', [serverId]);
    if (!server) return;
    
    // Remote-only architecture: all servers must have node_id
    if (!server.node_id) {
      console.error(`❌ Cannot enforce port for server ${serverId} - no node_id assigned (remote-only architecture)`);
      return;
    }
    
    // Queue the port enforcement to the remote node using properties-save
    await queueNodeAction(server.node_id, serverId, 'properties-save', { 
      port: correctPort,
      action: 'update_port'
    });
    
    console.log(`🔒 Queued port enforcement for server ${serverId} on node ${server.node_id} for port ${correctPort}`);
  } catch (err) {
    console.error(`Error enforcing port for server ${serverId}:`, err);
    throw err;
  }
}

// Helper function to get standard template variables
async function getTemplateVars(req, server = null, additionalVars = {}) {
    let userWithTheme = req.session.user;
    
    // Load user theme preferences and profile data from database if user is logged in
    if (req.session.user) {
        try {
            const userProfile = await dbGet(`
                SELECT u.*, up.theme_preference, up.theme_primary_color, up.theme_accent_color,
                       up.language, up.timezone, up.display_name as profile_display_name, 
                       up.profile_picture
                FROM users u
                LEFT JOIN user_profiles up ON u.id = up.user_id
                WHERE u.id = ?
            `, [req.session.user.id]);
            
            if (userProfile) {
                userWithTheme = {
                    ...req.session.user,
                    theme_preference: userProfile.theme_preference || 'dark',
                    theme_primary_color: userProfile.theme_primary_color || '#2d6a4f',
                    theme_accent_color: userProfile.theme_accent_color || '#40916c',
                    language: userProfile.language || 'en',
                    timezone: userProfile.timezone || 'UTC',
                    display_name: userProfile.profile_display_name || userProfile.display_name || req.session.user.username,
                    profile_picture: userProfile.profile_picture || null
                };
            }
        } catch (err) {
            console.error('Error loading user profile:', err);
            // Continue with session user data if profile loading fails
        }
    }
    
    // Get unread notification count if user is logged in
    let unreadCount = 0;
    if (req.session.user) {
        try {
            unreadCount = await getUnreadNotificationCount(req.session.user.id);
        } catch (err) {
            console.error('Error getting unread notification count:', err);
            unreadCount = 0;
        }
    }
    
    // Let every template hide Minecraft-only UI for eggs/runtimes without
    // each route having to compute it. additionalVars may override.
    let serverRuntime = null;
    if (server) {
        const _t = String(server.server_type || '').toLowerCase();
        serverRuntime = {
            kind: server.egg_config ? 'egg' : isAppRuntimeType(_t) ? 'runtime'
                : (_t === 'velocity' || _t === 'bungeecord' || _t === 'waterfall') ? 'proxy' : 'minecraft',
            isEgg: !!server.egg_config,
            showMcSidebar: !isEggOrRuntimeServer(server)
        };
    }

    return {
        settings: globalSettings,
        user: userWithTheme,
        PANEL_VERSION,
        currentPage: additionalVars.currentPage || 'dashboard',
        server: server,
        unreadCount: unreadCount,
        req: req, // Pass request object for path detection
        serverRuntime,
        ...additionalVars
    };
}
// Authorization middleware
async function isAuthorized(req, serverId) {
    if (!req.session || !req.session.user) return false;
  
    try {
        const server = await dbGet('SELECT owner_id FROM servers WHERE id = ?', [serverId]);
        if (!server) return false;
      
        if (req.session.user.role === 'admin' || server.owner_id === req.session.user.id) {
            return true;
        }
      
        const subuser = await dbGet(
            'SELECT * FROM subusers WHERE server_id = ? AND user_id = ?',
            [serverId, req.session.user.id]
        );
        return !!subuser;
    } catch (err) {
        console.error('Authorization error:', err);
        return false;
    }
}

// Check if user has specific permission for a server
async function hasPermission(req, serverId, permission) {
    if (!req.session || !req.session.user) return false;
  
    try {
        const server = await dbGet('SELECT owner_id FROM servers WHERE id = ?', [serverId]);
        if (!server) return false;
       
        // Owner and admin have all permissions
        if (req.session.user.role === 'admin' || server.owner_id === req.session.user.id) {
            return true;
        }
       
        const subuser = await dbGet(
            'SELECT permissions FROM subusers WHERE server_id = ? AND user_id = ?',
            [serverId, req.session.user.id]
        );
        
        if (!subuser) {
            console.log(`[Permission Debug] No subuser found for server ${serverId}, user ${req.session.user.id}`);
            return false;
        }
        
        console.log(`[Permission Debug] Checking permission '${permission}' for user ${req.session.user.id} on server ${serverId}`);
        console.log(`[Permission Debug] Subuser permissions:`, subuser.permissions);
        
        try {
            const perms = JSON.parse(subuser.permissions || '[]');
            const hasPerm = perms.includes(permission);
            console.log(`[Permission Debug] Permission '${permission}' check result:`, hasPerm);
            return hasPerm;
        } catch (e) {
            console.error('[Permission Debug] Error parsing permissions:', e);
            return false;
        }
    } catch (err) {
        console.error('Permission check error:', err);
        return false;
    }
}

// Middleware factory for permission-based access control
function requirePermission(permission) {
    return async (req, res, next) => {
        const serverId = req.params.id || req.body.serverId || req.query.serverId;
        if (!serverId) {
            return res.status(400).json({ error: 'Server ID required' });
        }
        
        console.log(`[Permission Middleware] Checking permission '${permission}' for server ${serverId}`);
        
        const allowed = await hasPermission(req, serverId, permission);
        if (!allowed) {
            console.log(`[Permission Middleware] Access denied - missing permission '${permission}'`);
            return res.status(403).json({ 
                error: 'Access denied', 
                message: `Required permission: ${permission}` 
            });
        }
        
        console.log(`[Permission Middleware] Access granted for '${permission}'`);
        next();
    };
}
// Admin middleware
const requireAdmin = (req, res, next) => {
    console.log('[requireAdmin] Checking auth for', req.path);
    if (!req.session.user) {
        // Check if this is an API request
        const isApiRequest = req.xhr || 
                           req.headers.accept?.toLowerCase().includes('application/json') || 
                           req.headers['content-type']?.toLowerCase().includes('application/json') ||
                           req.path.startsWith('/api/');
        
        console.log('[requireAdmin] Not logged in, is API request:', isApiRequest);
        if (isApiRequest) {
            console.log('Admin auth failed - not logged in (API request)');
            return res.status(401).json({ error: 'Authentication required' });
        }
        return res.redirect('/auth/login');
    }
    
    if (req.session.user.role !== 'admin') {
        // Check if this is an API request
        const isApiRequest = req.xhr || 
                           req.headers.accept?.toLowerCase().includes('application/json') || 
                           req.headers['content-type']?.toLowerCase().includes('application/json') ||
                           req.path.startsWith('/api/');
        
        if (isApiRequest) {
            console.log('Admin auth failed - not admin (API request):', req.session.user.username);
            return res.status(403).json({ error: 'Admin privileges required' });
        }
        req.flash = req.flash || function(type, msg) { req.session.messages = req.session.messages || []; req.session.messages.push({type, msg}); };
        req.flash('error', 'Access denied. Admin privileges required.');
        return res.redirect('/dashboard');
    }
    console.log('[requireAdmin] Admin authenticated, allowing:', req.session.user.username);
    next();
};
// Authentication middleware
const requireAuth = (req, res, next) => {
    if (!req.session.user) {
        // Check if this is an API request (AJAX/fetch)
        const isApiRequest = req.xhr || 
                           req.headers.accept?.toLowerCase().includes('application/json') || 
                           req.headers['content-type']?.toLowerCase().includes('application/json') ||
                           req.path.startsWith('/api/');
        
        if (isApiRequest) {
            return res.status(401).json({ error: 'Authentication required' });
        }
        return res.redirect('/auth/login');
    }
    next();
};
// Server control helpers
async function isServerRunning(serverId) {
  try {
    const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
    if (!server) return false;
    // All servers are remote - check database status
    return server.status === 'running' || server.status === 'starting';
  } catch (err) {
    console.error(`Error checking if server ${serverId} is running:`, err);
    return false;
  }
}

// Helper function to check if a process is running by PID
function isProcessRunning(pid) {
  try {
    // Sending signal 0 checks if process exists without killing it
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return false;
  }
}

// Helper function to check if a PID is a Java process
async function isJavaProcess(pid) {
  pid = Number(pid);
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    if (os.platform() === 'win32') {
      const { stdout } = await execFileAsync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
      return stdout.toLowerCase().includes('java');
    } else {
      const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'comm=']);
      return stdout.toLowerCase().includes('java');
    }
  } catch (err) {
    return false;
  }
}

// Auto-enable RCON in server.properties
async function autoEnableRcon(serverId) {
  try {
    const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
    if (!server) return false;
    
    // Eggs and app runtimes have no server.properties and no RCON — enabling
    // it there would be a no-op masquerading as a fix.
    if (isEggOrRuntimeServer(server)) {
        console.log(`RCON auto-enable skipped for server ${serverId} — not a Minecraft server`);
        return false;
    }
    
    // Remote-only architecture: all servers must have node_id
    if (!server.node_id) {
      console.error(`❌ Cannot enable RCON for server ${serverId} - no node_id assigned (remote-only architecture)`);
      return false;
    }
    
    // Queue RCON enable to remote node
    await queueNodeAction(server.node_id, serverId, 'properties-save', { 
      action: 'enable_rcon',
      rconPort: server.port + 1000,
      rconPassword: 'admin123'
    });
    
    console.log(`Queued RCON enable for server ${serverId} on node ${server.node_id}`);
    return true;
  } catch (err) {
    console.error(`Failed to queue RCON enable for server ${serverId}:`, err);
    return false;
  }
}

// ================================================
// SYSTEM MESSAGE LOGGER - Write status messages to console
// ================================================

function logSystemMessage(serverId, message) {
  const timestamp = new Date().toLocaleTimeString('en-US', { 
    hour12: false, 
    hour: '2-digit', 
    minute: '2-digit', 
    second: '2-digit' 
  });
  
  const logMessage = `[${timestamp}] container@panel~ ${message}`;
  
  // Emit to Socket.IO for live console only - remote-only architecture
  if (io) {
    io.to(`server:${serverId}`).emit('console:output', {
      message: terminalColorParser.processLine(logMessage, 'system'),
      rawMessage: logMessage,
      plainMessage: stripAllColors(logMessage),
      level: 'system'
    });
  }
}

// ================================================
// CONSOLE LOG HELPER - Emit to Socket.IO only (not Node console)
// ================================================

function emitConsoleLog(serverId, message, level = 'log') {
  if (io) {
    const text = String(message);
    io.to(`server:${serverId}`).emit('console:output', {
      message: terminalColorParser.processLine(text, level),
      rawMessage: text,
      plainMessage: stripAllColors(text),
      level: level
    });
  }
}

async function sendCommand(serverId, command) {
  if (!await isServerRunning(serverId)) {
    emitConsoleLog(serverId, `Cannot send command to server ${serverId}: server not running`, 'error');
    return { success: false, response: null };
  }
  
  try {
    const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
    if (!server || !server.node_id) {
      emitConsoleLog(serverId, `Server ${serverId} has no node assigned`, 'error');
      return { success: false, response: null };
    }
    
    // All servers are remote - send command to remote node
    try {
      const remoteResult = await remoteCommand(server.node_id, serverId, 'console-command', { command: String(command) }, 30000);
      return { success: true, response: remoteResult.result?.response ?? remoteResult.result?.output ?? null, method: 'remote' };
    } catch (remoteErr) {
      emitConsoleLog(serverId, `Remote console command failed: ${remoteErr.message}`, 'error');
      return { success: false, response: remoteErr.message, method: 'remote' };
    }
  } catch (err) {
    emitConsoleLog(serverId, `Send command error for server ${serverId}: ${err.message}`, 'error');
    return { success: false, response: err.message };
  }
}

// ================================================
// HELPER: Check if server is remote and route operation
// ================================================
async function executeServerAction(serverId, action, payload = {}) {
  const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
  if (!server) throw new Error('Server not found');
  // Egg servers carry their runtime spec (docker image, env, config-file patch
  // table) on the row — merge it into every lifecycle payload.
  if (server.egg_config) {
    try { payload = { ...payload, egg: JSON.parse(server.egg_config) }; } catch { /* corrupt snapshot — daemon falls back to local start */ }
  }
  
  if (server && server.node_id) {
    console.log(`📤 Queuing ${action} command for remote node ${server.node_id}, server ${serverId}`);
    return await queueNodeAction(server.node_id, serverId, action, payload);
  }
  
  return null;
}

async function isRemoteServer(serverId) {
  // All servers are remote nodes now
  return true;
}

async function getServerNode(serverId) {
  const server = await dbGet('SELECT node_id FROM servers WHERE id = ?', [serverId]);
  if (!server?.node_id) {
    throw new Error(`Server ${serverId} has no node_id assigned - remote-only architecture requires all servers to be on a remote node`);
  }
  return server.node_id;
}

// Classify a server so the UI can hide Minecraft-only affordances.
// Egg installs are Docker containers (egg_config set) and app runtimes are
// not Java servers either — both get the generic treatment. Proxies keep the
// old behavior (jar plugins still exist there); a wrongly-blocked page is
// worse than an extra link someone ignores.
const APP_RUNTIME_TYPES = ['static', 'nodeapp', 'pythonapp'];
const PYTHON_VERSION_OPTS = ['any', '3.13', '3.12', '3.11', '3.10', '3.9', '3.8'];
const JAVA_VERSION_OPTS = ['any', '25', '21', '17', '16', '11', '8'];
function isAppRuntimeType(t) {
    return APP_RUNTIME_TYPES.includes(String(t || '').toLowerCase());
}
function normalizePythonVersion(v) {
    const s = String(v == null ? 'any' : v).trim().toLowerCase();
    return PYTHON_VERSION_OPTS.includes(s) ? s : null;
}
function normalizeJavaVersion(v) {
    const s = String(v == null ? 'any' : v).trim().toLowerCase();
    return JAVA_VERSION_OPTS.includes(s) ? s : null;
}
function isEggOrRuntimeServer(server) {
    if (!server) return false;
    if (server.egg_config) return true;
    return isAppRuntimeType(server.server_type);
}
// Resolve everything the startup page needs for an egg server in one place.
// Read-only: image/env/commands come from the row's egg_config snapshot, with
// variable metadata (editable/viewable/description) joined from the egg type
// when it is still imported. Preview substitution mirrors the daemon.
async function buildEggView(server) {
    const spec = parseEggSpec(server);
    if (!spec) return null;
    let meta = new Map();
    let images = [];
    try {
        const type = spec.egg_key ? await getCustomType(spec.egg_key) : null;
        let variables = [];
        try { variables = JSON.parse((type && type.variables) || '[]') || []; } catch { variables = []; }
        for (const v of (Array.isArray(variables) ? variables : [])) {
            const key = String(v.env_variable || '').trim();
            if (key) meta.set(key, v);
        }
        // The egg type's declared image set (labels like "Node.js 22",
        // "Python 3.12", "Temurin JDK 21") — this is the full menu of runtime
        // versions a server may switch to. Never trust it blindly on save:
        // the POST handler re-validates against the same map.
        let dockerImages = {};
        try { dockerImages = JSON.parse((type && type.docker_images) || '{}') || {}; } catch { dockerImages = {}; }
        images = Object.entries(dockerImages)
            .filter(([, img]) => typeof img === 'string' && img.trim())
            .map(([label, image]) => ({
                label: String(label || '').trim().slice(0, 100) || image.trim(),
                image: image.trim().slice(0, 300)
            }));
    } catch (err) {
        console.warn(`[egg] could not load variable metadata for ${spec.egg_key}:`, err.message);
    }
    const env = (spec.env && typeof spec.env === 'object') ? spec.env : {};
    const envList = Object.keys(env).sort().map(key => {
        const m = meta.get(key) || {};
        return {
            key,
            value: String(env[key] == null ? '' : env[key]),
            description: String(m.description || '').slice(0, 300),
            userEditable: m.user_editable !== false,
            userViewable: m.user_viewable !== false,
            isDefault: false
        };
    });
    return {
        name: String(spec.name || 'Egg'),
        eggKey: String(spec.egg_key || ''),
        image: String(spec.image || ''),
        images,
        stopCommand: String(spec.stop_command || '^C'),
        startupRaw: String(spec.startup_raw || ''),
        preview: substituteEggStartup(spec.startup_raw, env, server.port),
        installTrusted: !!(spec.install && spec.install.script),
        configFiles: (Array.isArray(spec.config_files) ? spec.config_files : [])
            .map(f => (f && typeof f === 'object') ? String(f.file || '') : '')
            .filter(Boolean).slice(0, 20),
        env: envList
    };
}

// ================================================
// PORT PROTECTION & VALIDATION
// ================================================

// Validate and fix server port before startup
async function validateAndFixServerPort(serverId) {
  try {
    const server = await dbGet('SELECT id, port, node_id, server_type, egg_config FROM servers WHERE id = ?', [serverId]);
    if (!server) throw new Error('Server not found');
    
    // Eggs and app runtimes have no server.properties to port-correct; the
    // daemon would no-op anyway, so don't queue the no-op.
    if (isEggOrRuntimeServer(server)) {
        return { status: 'skipped', reason: 'not a minecraft server', port: server.port };
    }
    
    // Remote-only architecture: all servers must have node_id
    if (!server.node_id) {
      throw new Error(`Server ${serverId} has no node_id assigned - remote-only architecture requires all servers to be on a remote node`);
    }
    
    const correctPort = server.port;
    
    // For all servers (remote), queue the port validation to the node agent
    // The node agent will handle server.properties locally on the remote node
    await queueNodeAction(server.node_id, serverId, 'properties-save', { 
      port: correctPort,
      action: 'update_port'
    });
    
    console.log(`🔒 Queued port validation for server ${serverId} on node ${server.node_id}, port ${correctPort}`);
    return { status: 'queued', port: correctPort };
  } catch (err) {
    console.error(`🔒 Error queuing port validation for ${serverId}:`, err);
    throw err;
  }
}

// Validate & fix ports for every server. Remote-only architecture: each
// server's port is reconciled on its node via the same properties-save /
// update_port command used at startup, so failures (e.g. offline nodes) are
// collected per server instead of aborting the whole run. The panel learns
// the outcome asynchronously — nothing is rewritten synchronously here.
async function validateAndFixAllServerPorts() {
  const servers = await dbAll('SELECT id, node_id FROM servers ORDER BY id');
  const failures = [];
  let queued = 0;

  for (const server of servers) {
    try {
      await validateAndFixServerPort(server.id);
      queued++;
    } catch (err) {
      failures.push({ serverId: server.id, nodeId: server.node_id || null, error: err.message });
    }
  }

  return {
    total: servers.length,
    validCount: queued,        // validation command queued successfully
    fixedCount: 0,             // actual rewrites happen on the node, async
    queuedCount: queued,
    failedCount: failures.length,
    failures
  };
}

// ================================================
// START SERVER
// ================================================

async function startServer(serverId) {
  const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
  if (!server) throw new Error('Server not found');
  if (isServerExpired(server)) {
    const err = new Error('This server has expired and must be renewed before it can be started.');
    err.status = 403;
    throw err;
  }
  
  // Validate and fix port before starting
  const portValidation = await validateAndFixServerPort(serverId);
  console.log(`🔒 Port validation result:`, portValidation);
  
  // All servers are remote - queue action to remote node
  console.log(`📤 Queuing start command for remote server ${serverId} on node ${server.node_id}`);
  await dbRun("UPDATE servers SET status = 'starting' WHERE id = ?", [serverId]);
  try {
    // Queue the command with startup_command from database and PORT from database
    const startEgg = parseEggSpec(server);
    const startType = String(server.server_type || '').toLowerCase();
    // Runtime servers: send the current runtime selection every start so the
    // node never runs a stale runtime marker (settings can change it without reinstalling).
    const startRuntime = isAppRuntimeType(startType)
      ? { kind: startType, ...(startType === 'pythonapp' ? { python: normalizePythonVersion(server.python_version || 'any') || 'any' } : {}) }
      : null;
    // Plain Minecraft servers: send the JDK selection so the agent spawns
    // java<major> instead of the bare 'java' (Pterodactyl-style JDK switch).
    const javaForNode = (!startEgg && !startRuntime) ? (normalizeJavaVersion(server.java_version || 'any') || 'any') : undefined;
    await queueNodeAction(server.node_id, serverId, 'start', { 
      startup_command: server.startup_command,
      ram: server.ram,
      port: server.port,  // CRITICAL: Pass actual database port to remote node
      ...(javaForNode !== undefined ? { java: javaForNode } : {}),
      ...(startEgg ? { egg: startEgg } : {}),
      ...(startRuntime ? { runtime: startRuntime } : {})
    });
    console.log(`✅ Start command queued with port ${server.port} for server ${serverId}`);
    emitConsoleLog(serverId, 'Start command queued to remote node. Server should be starting...', 'system');
    return true;
  } catch (err) {
    await dbRun("UPDATE servers SET status = 'stopped' WHERE id = ? AND node_id = ?", [serverId, server.node_id]);
    emitConsoleLog(serverId, `Remote start failed: ${err.message}`, 'error');
    throw err;
  }
}
async function stopServer(serverId, force = false) {
  const remoteServer = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
  
  // Clean up remote log polling interval if it exists
  if (global.remoteLogIntervals && global.remoteLogIntervals[serverId]) {
    clearInterval(global.remoteLogIntervals[serverId]);
    delete global.remoteLogIntervals[serverId];
    console.log(`📤 Stopped log polling for server ${serverId}`);
  }
  
  // All servers are remote - queue stop action
  console.log(`📤 Queuing stop command for remote server ${serverId} on node ${remoteServer.node_id}`);
  await dbRun("UPDATE servers SET status = 'stopping' WHERE id = ?", [serverId]);
  try {
    // Just queue the command, don't wait for result
    const stopEgg = parseEggSpec(remoteServer);
    await queueNodeAction(remoteServer.node_id, serverId, 'stop', { force: !!force, ...(stopEgg ? { egg: stopEgg } : {}) });
    emitConsoleLog(serverId, 'Stop command queued to remote node. Server should be stopping...', 'system');
    return true;
  } catch (err) {
    emitConsoleLog(serverId, `Remote stop failed: ${err.message}`, 'error');
    throw err;
  }
}
async function readServerLogLines(serverId, lines = 200) {
  const safeLines = Math.min(Math.max(Number.parseInt(lines, 10) || 200, 1), 50000);
  const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
  if (!server) throw new Error(`Server ${serverId} not found`);
  if (!server.node_id) throw new Error(`Server ${serverId} has no node assigned; logs must be read from the node agent`);

  const node = await dbGet('SELECT * FROM nodes WHERE id = ?', [server.node_id]);
  if (!node || !node.token) throw new Error(`Node ${server.node_id} is missing or has no daemon token`);
  if (!node.ip_address || !node.daemon_port) throw new Error(`Node ${server.node_id} has no valid agent address`);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const daemonUrl = `http://${node.ip_address}:${node.daemon_port}/servers/${encodeURIComponent(serverId)}/logs?lines=${safeLines}&ansi=1`;
    const response = await fetch(daemonUrl, {
      headers: { 'Accept': 'application/json', 'x-daemon-token': node.token, 'Cache-Control': 'no-cache' },
      cache: 'no-store',
      signal: controller.signal
    });
    const raw = await response.text();
    let data;
    try { data = raw ? JSON.parse(raw) : {}; } catch { throw new Error(`Node returned non-JSON log response (HTTP ${response.status})`); }
    if (!response.ok) throw new Error(data.error || `Node log API returned HTTP ${response.status}`);

    // Support the direct agent response and wrapped responses from older agents.
    const candidates = [data.logs, data.result?.logs, data.data?.logs, data.result?.result?.logs];
    const logs = candidates.find(Array.isArray);
    if (!logs) throw new Error('Node log API response did not contain a logs array');
    console.log(`[latest.log] server=${serverId} node=${server.node_id} lines=${logs.length} requested=${safeLines}`);
    return logs
      .map(line => String(line ?? ''))
      .filter(line => line.length > 0)
      .map(line => terminalColorParser.processLine(line));
  } catch (err) {
    const message = err.name === 'AbortError' ? 'Node latest.log request timed out after 8 seconds' : err.message;
    console.error(`[latest.log] Failed to read server ${serverId} from node ${server.node_id}: ${message}`);
    throw new Error(message);
  } finally {
    clearTimeout(timeout);
  }
}

function startLogTail(serverId) {
  // Remote-only architecture: ALL logs come from remote node agent
  dbGet('SELECT node_id FROM servers WHERE id = ?', [serverId]).then(server => {
    if (!server || !server.node_id) {
      console.error(`❌ Server ${serverId} has no node_id - cannot set up log polling. Remote-only architecture requires all servers to be on a remote node`);
      return;
    }

    console.log(`📤 Setting up remote log polling for server ${serverId} on node ${server.node_id}`);
    
    // Store last log line count to know when new logs arrive
    if (!serverLogPositions[serverId]) serverLogPositions[serverId] = 0;
    
    // Poll daemon every 1 second with last 50 lines
    const pollInterval = setInterval(async () => {
      try {
        // Fetch logs from daemon API
        const node = await dbGet('SELECT * FROM nodes WHERE id = ?', [server.node_id]);
        if (!node || !node.token) {
          console.error(`❌ Node ${server.node_id} not found or no token`);
          clearInterval(pollInterval);
          return;
        }
        
        // Fetch logs from daemon
        const daemonUrl = `http://${node.ip_address}:${node.daemon_port}/servers/${serverId}/logs?lines=50`;
        const response = await fetch(daemonUrl, {
          headers: {
            'x-daemon-token': node.token
          }
        });
        
        if (!response.ok) {
          console.error(`❌ Failed to fetch logs from node ${server.node_id}: ${response.status}`);
          return;
        }
        
        const data = await response.json();
        const logs = data.logs || [];
        
        // DISABLED: This global polling caused duplicates with socket streaming
        // Console output is now handled exclusively by per-socket streaming in socket.on('join-server')
        /*
        if (logs.length > serverLogPositions[serverId]) {
          const newLogs = logs.slice(serverLogPositions[serverId]);
          for (let line of newLogs) {
            if (line.trim() && !shouldFilterLine(line)) {
              processLogLine(serverId, line);
              const cleanLine = line.replace(/§[0-9a-fk-orx]/gi, '');
              io.to(`server:${serverId}`).emit('console:output', {
                serverId: serverId,
                message: cleanLine + '\n',
                timestamp: Date.now(),
                level: 'log'
              });
            }
          }
          serverLogPositions[serverId] = logs.length;
        }
        */
      } catch (err) {
        console.error(`Error polling logs for server ${serverId} on node ${server.node_id}:`, err.message);
      }
    }, 1000); // Poll every 1 second
    
    // Store interval ID so we can clear it later if needed
    if (!global.remoteLogIntervals) global.remoteLogIntervals = {};
    global.remoteLogIntervals[serverId] = pollInterval;
  }).catch(err => console.error('Error checking server node:', err));
}

// Filter out noise from console logs (internal RCON messages, thread startup/shutdown, debug logs)
function shouldFilterLine(line) {
  const lineStr = String(line || '').trim();
  
  // Filter out ALL RCON related messages - very aggressive
  if (lineStr.includes('RCON')) {
    return true;
  }
  
  // Filter out Thread startup/shutdown messages
  if ((lineStr.includes('Thread') || lineStr.includes('thread')) && 
      (lineStr.includes('started') || lineStr.includes('shutting down'))) {
    return true;
  }
  
  // Filter out debug messages from app.js console.log that shouldn't appear in game console
  if (lineStr.includes('RCON not available') ||
      lineStr.includes('player query skipped') ||
      lineStr.includes('Cannot send command via stdin') ||
      lineStr.includes('Command sent to server') ||
      lineStr.includes('RCON response:') ||
      lineStr.includes('✅ Client connected') ||
      lineStr.includes('❌ Client disconnected') ||
      lineStr.includes('Socket') && lineStr.includes('joined server') ||
      lineStr.includes('📊 Server')) {
    return true;
  }
  
  // Filter out empty lines
  if (!lineStr) {
    return true;
  }
  
  return false;
}

// Helper function to process log lines for player events
function processLogLine(serverId, line) {
  // Skip filtered lines
  if (shouldFilterLine(line)) {
    return;
  }
  
  // Ensure onlinePlayers array exists
  if (!onlinePlayers[serverId]) {
    onlinePlayers[serverId] = [];
  }
  
  // Match various join patterns:
  // [HH:MM:SS] [Server thread/INFO]: PlayerName joined the game
  // [HH:MM:SS INFO]: PlayerName joined the game
  const joinedMatch = line.match(/\[.*?\].*?:\s*(\w+)\s+joined the game/i);
  if (joinedMatch) {
    const player = joinedMatch[1];
    if (!onlinePlayers[serverId].includes(player)) {
      onlinePlayers[serverId].push(player);
      console.log(`\n========== PLAYER JOINED ==========`);
      console.log(`Player: ${player}`);
      console.log(`Server: ${serverId}`);
      console.log(`Online players: ${JSON.stringify(onlinePlayers[serverId])}`);
      console.log(`Broadcasting to room: server:${serverId}`);
      
      // Broadcast to all clients in the server room (including players page)
      io.to(`server:${serverId}`).emit('playerJoined', {
        player: player,
        playerName: player,
        onlinePlayers: onlinePlayers[serverId],
        count: onlinePlayers[serverId].length,
        serverId: serverId,
        timestamp: Date.now()
      });
      console.log(`✅ playerJoined emitted for ${player}`);
      console.log(`===================================\n`);
    }
  }
  
  // Match various leave patterns:
  // [HH:MM:SS] [Server thread/INFO]: PlayerName left the game
  // [HH:MM:SS INFO]: PlayerName left the game
  const leftMatch = line.match(/\[.*?\].*?:\s*(\w+)\s+left the game/i);
  if (leftMatch) {
    const player = leftMatch[1];
    // Several sockets can tail the same log line; only the first one that
    // actually sees the player as online should broadcast the leave event.
    const wasOnline = onlinePlayers[serverId].includes(player);
    onlinePlayers[serverId] = onlinePlayers[serverId].filter(p => p !== player);
    if (wasOnline) {
      console.log(`\n========== PLAYER LEFT ==========`);
      console.log(`Player: ${player}`);
      console.log(`Server: ${serverId}`);
      console.log(`Online players: ${JSON.stringify(onlinePlayers[serverId])}`);
      console.log(`Broadcasting to room: server:${serverId}`);
      
      // Broadcast to all clients in the server room (including players page)
      io.to(`server:${serverId}`).emit('playerLeft', {
        player: player,
        playerName: player,
        onlinePlayers: onlinePlayers[serverId],
        count: onlinePlayers[serverId].length,
        serverId: serverId,
        timestamp: Date.now()
      });
      console.log(`✅ playerLeft emitted for ${player}`);
      console.log(`==================================\n`);
    }
  }
  
  // Parse /list command response to get current online players
  // Format: "There are X of a max of Y players online: player1, player2, player3"
  // Or: "There are X/Y players online: player1, player2"
  const listMatch = line.match(/There are \d+(?:\/| of a max of )\d+ players online:\s*(.*)/i);
  if (listMatch) {
    const playerList = listMatch[1].trim();
    const players = playerList
      ? playerList.split(',').map(p => p.trim()).filter(p => p && p !== '')
      : [];
    const previous = Array.isArray(onlinePlayers[serverId]) ? onlinePlayers[serverId] : [];
    const key = (list) => list.map(String).sort().join('\u0000');
    const changed = key(previous) !== key(players);
    onlinePlayers[serverId] = players;
    if (changed) {
      console.log(`Updated online players for server ${serverId}:`, players);
      io.to(`server:${serverId}`).emit('playersUpdated', {
        serverId: Number(serverId),
        onlinePlayers: players,
        players,
        count: players.length,
        timestamp: Date.now()
      });
    }
  }
}

// Shared live player-list sync for remote nodes.
// Open player pages listen for `playersUpdated`; this keeps the list fresh
// without relying on console log parsing (custom join messages never match).
global.playerSyncPolls = global.playerSyncPolls || {};

async function syncOnlinePlayers(server, emitToSocket = null) {
  if (!server?.node_id) return null;
  const serverId = Number(server.id);
  const room = `server:${serverId}`;

  let players;
  try {
    const remote = await remoteNodeRequest(server.node_id, 'GET', `/servers/${serverId}/players`, { timeoutMs: 8000 });
    players = Array.isArray(remote?.online) ? remote.online.filter(Boolean) : [];
  } catch (err) {
    if (process.env.DEBUG_PLAYER_SYNC === '1') {
      console.warn(`[player-sync] server ${serverId}: ${err.message}`);
    }
    return null;
  }

  const previous = Array.isArray(onlinePlayers[serverId]) ? onlinePlayers[serverId] : [];
  const key = (list) => list.map(String).sort().join('\u0000');
  const changed = key(previous) !== key(players);

  onlinePlayers[serverId] = players;
  global.remoteServerStats = global.remoteServerStats || {};
  global.remoteServerStats[serverId] = {
    ...(global.remoteServerStats[serverId] || {}),
    playerList: players,
    players: players.length
  };

  const payload = {
    serverId,
    onlinePlayers: players,
    players,
    count: players.length,
    timestamp: Date.now()
  };

  if (changed) {
    io.to(room).emit('playersUpdated', payload);
  } else if (emitToSocket) {
    // Newly joined client may still show a stale list rendered at page load.
    emitToSocket.emit('playersUpdated', payload);
  }

  return players;
}

// One polling loop per server, shared by every socket watching that server.
// It stops itself once the room is empty, so no per-socket timers are needed.
function ensurePlayerSync(server) {
  if (!server?.node_id) return;
  const serverId = Number(server.id);
  const key = String(serverId);
  if (global.playerSyncPolls[key]) return;

  const entry = {
    timer: setInterval(async () => {
      const room = io.sockets.adapter.rooms.get(`server:${serverId}`);
      if (!room || room.size === 0) {
        clearInterval(entry.timer);
        delete global.playerSyncPolls[key];
        return;
      }
      await syncOnlinePlayers(server);
    }, 5000)
  };
  global.playerSyncPolls[key] = entry;
}

// Helper function to query current online players from remote node
async function queryOnlinePlayersRcon(serverId) {
  try {
    const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
    if (!server) return false;

    // Remote-only architecture: all servers must have node_id
    if (!server.node_id) {
      console.warn(`⚠️ Server ${serverId} has no node_id - cannot query players (remote-only architecture)`);
      return false;
    }

    // Fetch player list from remote node via agent
    try {
      const remote = await remoteNodeRequest(server.node_id, 'GET', `/servers/${serverId}/players`, { timeoutMs: 10000 });
      const players = Array.isArray(remote?.online) ? remote.online : [];
      
      // Update the global player list
      onlinePlayers[serverId] = players;
      console.log(`Updated online players for server ${serverId} from remote node:`, players);
      
      // Emit update via Socket.IO
      io.to(`server:${serverId}`).emit('playersUpdated', {
        onlinePlayers: players,
        count: players.length
      });
      
      return true;
    } catch (remoteErr) {
      console.log(`Failed to fetch players from remote node ${server.node_id}:`, remoteErr.message);
      return false;
    }
  } catch (err) {
    console.log(`Player query failed for server ${serverId}:`, err.message);
    return false;
  }
}

// Helper function to query current online players from server
async function queryOnlinePlayers(serverId) {
  try {
    // First try RCON (more reliable)
    const rconSuccess = await queryOnlinePlayersRcon(serverId);
    if (rconSuccess) return true;

    // Fallback to stdin if we have process reference
    const serverProcess = global.serverProcesses && global.serverProcesses[serverId];
    if (serverProcess && !serverProcess.killed && serverProcess.stdin && serverProcess.stdin.writable) {
      // Send /list command to get current players
      serverProcess.stdin.write('list\n');
      console.log(`✅ Sent /list command via stdin to server ${serverId}`);
      return true;
    } else {
      // If we don't have process reference or it's not writable
      // This is expected for remote servers or reconn ected processes
      if (!serverProcess) {
        console.log(`⚠️ No process reference for server ${serverId} - players will be tracked via log parsing`);
      } else if (serverProcess.killed) {
        console.log(`⚠️ Process for server ${serverId} is killed`);
      } else if (!serverProcess.stdin) {
        console.log(`⚠️ No stdin for server ${serverId} - reconnected process`);
      }
      
      // Initialize as empty if not already set - players will be populated via log parsing
      if (!onlinePlayers[serverId]) {
        onlinePlayers[serverId] = [];
      }
      return false;
    }
  } catch (err) {
    console.error(`❌ Failed to query online players for server ${serverId}:`, err.message);
    
    // Initialize as empty if not already set
    if (!onlinePlayers[serverId]) {
      onlinePlayers[serverId] = [];
    }
    return false;
  }
}
async function getPidByPort(port) {
  // Strict numeric validation - ensures clean port number
  port = Number(port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  try {
    if (os.platform() === 'win32') {
      const { stdout } = await execFileAsync('netstat', ['-ano']);
      const lines = stdout.trim().split('\n');
      
      for (const line of lines) {
        if (line.includes('LISTENING') && line.includes(`:${port}`)) {
          const parts = line.trim().split(/\s+/);
          const pid = parseInt(parts[parts.length - 1], 10);
          if (!isNaN(pid) && pid > 0) {
            try {
              const { stdout: taskList } = await execFileAsync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
              if (taskList.toLowerCase().includes('java')) {
                return pid;
              }
            } catch (err) {
              // Continue checking other PIDs
            }
          }
        }
      }
      return null;
    } else {
      const { stdout } = await execFileAsync('lsof', ['-iTCP:' + port, '-sTCP:LISTEN', '-t']);
      const pid = parseInt(stdout.trim(), 10);
      return isNaN(pid) ? null : pid;
    }
  } catch (err) {
    return null;
  }
}
async function downloadServerJar(serverType, version, dir) {
    let url;
    let actualVersion = version;
    
    try {
        console.log(`🔄 Downloading ${serverType} ${version}...`);
        
        // Handle 'latest' for each server type
        if (version === 'latest') {
            if (serverType === 'vanilla') {
                const manifestRes = await axios.get('https://launchermeta.mojang.com/mc/game/version_manifest.json');
                actualVersion = manifestRes.data.latest.release;
            } else if (serverType === 'paper') {
                const res = await axios.get('https://api.papermc.io/v2/projects/paper');
                actualVersion = res.data.versions[res.data.versions.length - 1];
            } else if (serverType === 'purpur') {
                const res = await axios.get('https://api.purpurmc.org/v2/purpur');
                actualVersion = res.data.versions[res.data.versions.length - 1];
            } else if (serverType === 'velocity') {
                const res = await axios.get('https://api.papermc.io/v2/projects/velocity');
                actualVersion = res.data.versions[res.data.versions.length - 1];
            } else if (serverType === 'waterfall') {
                const res = await axios.get('https://api.papermc.io/v2/projects/waterfall');
                actualVersion = res.data.versions[res.data.versions.length - 1];
            } else if (serverType === 'bungeecord') {
                actualVersion = 'latest'; // BungeeCord uses latest build
            }
        }
        
        // Get download URL for each server type
        if (serverType === 'vanilla') {
            const manifestRes = await axios.get('https://launchermeta.mojang.com/mc/game/version_manifest.json');
            const ver = manifestRes.data.versions.find(v => v.id === actualVersion);
            if (!ver) throw new Error(`Vanilla version ${actualVersion} not found`);
            const verJsonRes = await axios.get(ver.url);
            url = verJsonRes.data.downloads.server.url;
        } else if (serverType === 'paper') {
            try {
                const buildsRes = await axios.get(`https://api.papermc.io/v2/projects/paper/versions/${actualVersion}/builds`);
                if (!buildsRes.data.builds || buildsRes.data.builds.length === 0) {
                    throw new Error(`No builds found for Paper ${actualVersion}`);
                }
                const build = buildsRes.data.builds[buildsRes.data.builds.length - 1];
                url = `https://api.papermc.io/v2/projects/paper/versions/${actualVersion}/builds/${build.build}/downloads/paper-${actualVersion}-${build.build}.jar`;
            } catch (paperErr) {
                console.error(`Paper API error for version ${actualVersion}:`, paperErr.message);
                // Fallback: use latest available version
                try {
                    const latestRes = await axios.get('https://api.papermc.io/v2/projects/paper');
                    const latestVersion = latestRes.data.versions[latestRes.data.versions.length - 1];
                    const fallbackBuildsRes = await axios.get(`https://api.papermc.io/v2/projects/paper/versions/${latestVersion}/builds`);
                    const build = fallbackBuildsRes.data.builds[fallbackBuildsRes.data.builds.length - 1];
                    url = `https://api.papermc.io/v2/projects/paper/versions/${latestVersion}/builds/${build.build}/downloads/paper-${latestVersion}-${build.build}.jar`;
                    actualVersion = latestVersion;
                    console.log(`Falling back to Paper latest version: ${latestVersion}`);
                } catch (fallbackErr) {
                    throw new Error(`Failed to download Paper: ${paperErr.message}`);
                }
            }
        } else if (serverType === 'purpur') {
            const latestBuildRes = await axios.get(`https://api.purpurmc.org/v2/purpur/${actualVersion}/latest`);
            const build = latestBuildRes.data.build;
            url = `https://api.purpurmc.org/v2/purpur/${actualVersion}/${build}/download`;
        } else if (serverType === 'spigot') {
            // Spigot requires BuildTools - provide direct download link
            url = 'https://hub.spigotmc.org/jenkins/job/BuildTools/lastSuccessfulBuild/artifact/target/BuildTools.jar';
        } else if (serverType === 'fabric') {
            const loaderRes = await axios.get('https://meta.fabricmc.net/v2/versions/loader');
            const loader = loaderRes.data[0].version;
            url = `https://meta.fabricmc.net/v2/versions/loader/${actualVersion}/${loader}/server/jar`;
        } else if (serverType === 'forge') {
            // Forge installer
            url = `https://maven.minecraftforge.net/net/minecraftforge/forge/${actualVersion}/forge-${actualVersion}-installer.jar`;
        } else if (serverType === 'velocity') {
            const buildsRes = await axios.get(`https://api.papermc.io/v2/projects/velocity/versions/${actualVersion}/builds`);
            const build = buildsRes.data.builds[buildsRes.data.builds.length - 1];
            url = `https://api.papermc.io/v2/projects/velocity/versions/${actualVersion}/builds/${build.build}/downloads/velocity-${actualVersion}-${build.build}.jar`;
        } else if (serverType === 'waterfall') {
            const buildsRes = await axios.get(`https://api.papermc.io/v2/projects/waterfall/versions/${actualVersion}/builds`);
            const build = buildsRes.data.builds[buildsRes.data.builds.length - 1];
            url = `https://api.papermc.io/v2/projects/waterfall/versions/${actualVersion}/builds/${build.build}/downloads/waterfall-${actualVersion}-${build.build}.jar`;
        } else if (serverType === 'bungeecord') {
            url = 'https://ci.md-5.net/job/BungeeCord/lastSuccessfulBuild/artifact/bootstrap/target/BungeeCord.jar';
        } else {
            throw new Error(`Unsupported server type: ${serverType}`);
        }
        
        const jarPath = path.join(dir, 'server.jar');
        let downloadPath = jarPath;
        
        // Ensure the directory exists
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
            console.log(`📁 Created directory: ${dir}`);
        }
        
        console.log(`📥 Downloading from: ${url}`);
        
        try {
            const response = await axios({
                url,
                method: 'GET',
                responseType: 'stream',
                headers: { 
                    'User-Agent': 'Mozilla/5.0 (compatible; Minecraft Server Panel)',
                    'Accept': 'application/java-archive, application/octet-stream, */*'
                },
                timeout: 300000, // 5 minute timeout
                validateStatus: () => true // Don't throw on 410/404, handle manually
            });
            
            // Check for error status codes
            if (response.status === 410) {
                throw new Error(`The requested build is no longer available on the API (410 Gone). Version ${actualVersion} may be too old. Please try a newer version.`);
            } else if (response.status === 404) {
                throw new Error(`${serverType} version ${actualVersion} not found (404). Please check if this version exists.`);
            } else if (response.status >= 400) {
                throw new Error(`Download failed with status ${response.status}: ${response.statusText}`);
            }
            
            const writer = fs.createWriteStream(downloadPath);
            const totalLength = parseInt(response.headers['content-length'], 10);
            let downloadedLength = 0;
            
            return new Promise((resolve, reject) => {
                response.data.on('data', (chunk) => {
                    downloadedLength += chunk.length;
                    if (totalLength) {
                        const percent = Math.round((downloadedLength / totalLength) * 100);
                        if (percent % 10 === 0) { // Log every 10%
                            console.log(`📊 Download progress: ${percent}% (${Math.round(downloadedLength / 1024 / 1024)}MB)`);
                        }
                    }
                });
                
                response.data.pipe(writer);
                
                writer.on('finish', () => {
                    const fileSizeMB = Math.round(downloadedLength / 1024 / 1024);
                    console.log(`✅ Successfully downloaded ${serverType} ${actualVersion} (${fileSizeMB}MB)`);
                    resolve(actualVersion);
                });
                
                writer.on('error', (err) => {
                    console.error(`❌ Error writing ${serverType} file:`, err.message);
                    reject(err);
                });
                
                response.data.on('error', (err) => {
                    console.error(`❌ Error downloading ${serverType}:`, err.message);
                    reject(err);
                });
            });
        } catch (downloadErr) {
            console.error(`❌ Download error for ${serverType} ${actualVersion}:`, downloadErr.message);
            throw downloadErr;
        }
    } catch (err) {
        console.error(`❌ Failed to download ${serverType} ${version}:`, err.message);
        
        // Provide helpful error messages
        if (err.code === 'ENOTFOUND') {
            throw new Error(`Network error: Could not connect to download server for ${serverType}`);
        } else if (err.code === 'ETIMEDOUT') {
            throw new Error(`Download timeout: ${serverType} download took too long (>5 minutes)`);
        } else if (err.response && err.response.status === 404) {
            throw new Error(`Version not found: ${serverType} ${version} is not available`);
        } else if (err.response && err.response.status === 403) {
            throw new Error(`Access denied: Cannot download ${serverType} ${version}`);
        } else {
            throw new Error(`Download failed: ${err.message}`);
        }
    }
}
// Plugin search and download helpers
async function searchModrinth(query, page = 1, limit = 12) {
    try {
        const offset = (page - 1) * limit;
        const res = await axios.get(`https://api.modrinth.com/v2/search`, {
            params: {
                query: query || '',
                limit: limit,
                offset: offset,
                facets: JSON.stringify([["project_type:plugin"], ["categories:bukkit", "categories:spigot", "categories:paper"]]),
            },
            headers: {
                'User-Agent': 'MinecraftPanel/1.0'
            }
        });
        
        return {
            plugins: (res.data.hits || []).map(p => ({
                id: p.project_id,
                name: p.title,
                slug: p.slug,
                description: p.description,
                author: p.author,
                downloads: p.downloads,
                follows: p.follows,
                categories: p.categories || [],
                source: 'modrinth',
                projectId: p.project_id,
                icon: p.icon_url || null,
                url: `https://modrinth.com/plugin/${p.slug}`,
                dateModified: p.date_modified,
                clientSide: p.client_side,
                serverSide: p.server_side,
                hasVersions: true
            })),
            totalHits: res.data.total_hits || 0
        };
    } catch (err) {
        console.error('Modrinth search error:', err.message);
        return { plugins: [], totalHits: 0 };
    }
}

async function searchSpigot(query, page = 1, limit = 12) {
    try {
        const searchQuery = query || 'popular';
        const res = await axios.get(`https://api.spiget.org/v2/search/resources/${encodeURIComponent(searchQuery)}`, {
            params: {
                size: limit,
                page: page - 1,
                sort: '-downloads',
                fields: 'id,name,tag,likes,downloads,rating,icon,premium,price,currency,file,author'
            },
            headers: {
                'User-Agent': 'MinecraftPanel/1.0'
            }
        });
        
        const plugins = (res.data || [])
            .filter(p => !p.premium)
            .map(p => ({
                id: p.id,
                name: p.name,
                description: p.tag || 'No description available',
                author: p.author?.name || 'Unknown',
                downloads: p.downloads || 0,
                rating: p.rating?.average || 0,
                likes: p.likes || 0,
                source: 'spiget',
                resourceId: p.id,
                icon: p.icon?.url ? `https://www.spigotmc.org/${p.icon.url}` : null,
                url: `https://www.spigotmc.org/resources/${p.id}/`,
                version: p.file?.version || 'Unknown',
                testedVersions: p.testedVersions || [],
                hasVersions: true
            }));
        
        return {
            plugins: plugins,
            totalHits: plugins.length
        };
    } catch (err) {
        console.error('Spigot search error:', err.message);
        return { plugins: [], totalHits: 0 };
    }
}

async function searchHangar(query, page = 1, limit = 12) {
    try {
        const offset = (page - 1) * limit;
        const res = await axios.get(`https://hangar.papermc.io/api/v1/projects`, {
            params: {
                q: query || '',
                limit: limit,
                offset: offset,
                sort: '-downloads',
                category: 'plugin'
            },
            headers: {
                'User-Agent': 'MinecraftPanel/1.0'
            }
        });
        
        const plugins = (res.data.result || []).map(p => ({
            id: p.name,
            name: p.name,
            slug: p.name,
            description: p.description || 'No description available',
            author: p.owner,
            downloads: p.stats?.downloads || 0,
            views: p.stats?.views || 0,
            stars: p.stats?.stars || 0,
            watchers: p.stats?.watchers || 0,
            categories: p.category ? [p.category] : [],
            source: 'hangar',
            projectId: p.name,
            icon: p.avatarUrl || null,
            url: `https://hangar.papermc.io/${p.owner}/${p.name}`,
            hasVersions: true
        }));
        
        return {
            plugins: plugins,
            totalHits: res.data.pagination?.count || plugins.length
        };
    } catch (err) {
        console.error('Hangar search error:', err.message);
        return { plugins: [], totalHits: 0 };
    }
}

async function searchBukkit(query, page = 1, limit = 12) {
    if (!getCurseForgeKey()) return { plugins: [], totalHits: 0 };
    try {
        // CurseForge API for Bukkit plugins
        const res = await axios.get(`https://api.curseforge.com/v1/mods/search`, {
            params: {
                gameId: 432, // Minecraft
                classId: 5, // Bukkit Plugins
                searchFilter: query || '',
                pageSize: limit,
                index: (page - 1) * limit,
                sortField: 2, // Popularity
                sortOrder: 'desc'
            },
            headers: {
                'User-Agent': 'MinecraftPanel/1.0',
                'x-api-key': getCurseForgeKey() || ''
            }
        });
        
        const plugins = (res.data.data || []).map(p => ({
            id: p.id,
            name: p.name,
            slug: p.slug,
            description: p.summary || 'No description available',
            author: p.authors?.[0]?.name || 'Unknown',
            downloads: p.downloadCount || 0,
            categories: (p.categories || []).map(c => c.name),
            source: 'bukkit',
            projectId: p.id,
            icon: p.logo?.thumbnailUrl || null,
            url: p.links?.websiteUrl || `https://www.curseforge.com/minecraft/bukkit-plugins/${p.slug}`,
            dateModified: p.dateModified,
            hasVersions: true
        }));
        
        return {
            plugins: plugins,
            totalHits: res.data.pagination?.totalCount || plugins.length
        };
    } catch (err) {
        console.error('Bukkit search error:', err.message);
        return { plugins: [], totalHits: 0 };
    }
}

async function searchPlugins(query, page = 1, limit = 12, provider = 'all') {
    const perProvider = Math.ceil(limit / 4);
    
    if (provider === 'modrinth') {
        return await searchModrinth(query, page, limit);
    } else if (provider === 'spiget') {
        return await searchSpigot(query, page, limit);
    } else if (provider === 'hangar') {
        return await searchHangar(query, page, limit);
    } else if (provider === 'bukkit') {
        return await searchBukkit(query, page, limit);
    } else {
        // Search all providers
        const [modrinth, spigot, hangar, bukkit] = await Promise.all([
            searchModrinth(query, page, perProvider),
            searchSpigot(query, page, perProvider),
            searchHangar(query, page, perProvider),
            searchBukkit(query, page, perProvider)
        ]);
        
        return {
            plugins: [...modrinth.plugins, ...spigot.plugins, ...hangar.plugins, ...bukkit.plugins],
            totalHits: modrinth.totalHits + spigot.totalHits + hangar.totalHits + bukkit.totalHits
        };
    }
}
async function getModrinthDownloadUrl(projectId, versionId = null) {
    try {
        // Get all versions for the project
        const res = await axios.get(`https://api.modrinth.com/v2/project/${projectId}/version`, {
            headers: {
                'User-Agent': 'MinecraftPanel/1.0'
            }
        });
        
        if (res.data && res.data.length > 0) {
            // If specific version requested, find it
            let targetVersion = versionId 
                ? res.data.find(v => v.id === versionId)
                : res.data[0]; // Latest version
            
            if (!targetVersion) targetVersion = res.data[0];
            
            // Get the primary file (usually the first one)
            if (targetVersion.files && targetVersion.files.length > 0) {
                const primaryFile = targetVersion.files.find(f => f.primary) || targetVersion.files[0];
                return {
                    url: primaryFile.url,
                    filename: primaryFile.filename,
                    version: targetVersion.version_number,
                    versionId: targetVersion.id
                };
            }
        }
        throw new Error('No files found for this project');
    } catch (err) {
        console.error('Modrinth URL fetch error:', err.message);
        return null;
    }
}

async function getModrinthVersions(projectId) {
    try {
        const res = await axios.get(`https://api.modrinth.com/v2/project/${projectId}/version`, {
            headers: {
                'User-Agent': 'MinecraftPanel/1.0'
            }
        });
        
        return (res.data || []).map(v => ({
            id: v.id,
            name: v.name,
            versionNumber: v.version_number,
            gameVersions: v.game_versions || [],
            loaders: v.loaders || [],
            datePublished: v.date_published,
            downloads: v.downloads || 0,
            featured: v.featured || false
        }));
    } catch (err) {
        console.error('Modrinth versions fetch error:', err.message);
        return [];
    }
}

async function getSpigetDownloadUrl(resourceId, versionId = null) {
    try {
        // Get resource details to get the latest version
        const res = await axios.get(`https://api.spiget.org/v2/resources/${resourceId}`, {
            headers: {
                'User-Agent': 'MinecraftPanel/1.0'
            }
        });
        
        if (res.data) {
            return {
                url: versionId 
                    ? `https://api.spiget.org/v2/resources/${resourceId}/versions/${versionId}/download`
                    : `https://api.spiget.org/v2/resources/${resourceId}/download`,
                filename: `${sanitize(res.data.name)}.jar`,
                version: res.data.file?.version || 'latest'
            };
        }
        throw new Error('Resource not found');
    } catch (err) {
        console.error('Spiget URL fetch error:', err.message);
        return null;
    }
}

async function getSpigetVersions(resourceId) {
    try {
        const res = await axios.get(`https://api.spiget.org/v2/resources/${resourceId}/versions`, {
            params: {
                size: 50,
                sort: '-releaseDate'
            },
            headers: {
                'User-Agent': 'MinecraftPanel/1.0'
            }
        });
        
        return (res.data || []).map(v => ({
            id: v.id,
            name: v.name,
            versionNumber: v.name,
            releaseDate: v.releaseDate,
            downloads: v.downloads || 0
        }));
    } catch (err) {
        console.error('Spiget versions fetch error:', err.message);
        return [];
    }
}

async function getHangarDownloadUrl(projectId, versionId = null) {
    try {
        const res = await axios.get(`https://hangar.papermc.io/api/v1/projects/${projectId}/versions`, {
            params: {
                limit: 25,
                offset: 0
            },
            headers: {
                'User-Agent': 'MinecraftPanel/1.0'
            }
        });
        
        if (res.data.result && res.data.result.length > 0) {
            const targetVersion = versionId
                ? res.data.result.find(v => v.name === versionId)
                : res.data.result[0];
            
            if (targetVersion) {
                // Hangar uses platform-specific downloads
                const platforms = Object.keys(targetVersion.downloads || {});
                if (platforms.length > 0) {
                    const platform = platforms[0]; // Use first available platform (usually PAPER)
                    const downloadUrl = `https://hangar.papermc.io/api/v1/projects/${projectId}/versions/${targetVersion.name}/${platform}/download`;
                    
                    return {
                        url: downloadUrl,
                        filename: `${sanitize(projectId)}-${targetVersion.name}.jar`,
                        version: targetVersion.name
                    };
                }
            }
        }
        throw new Error('No versions found');
    } catch (err) {
        console.error('Hangar URL fetch error:', err.message);
        return null;
    }
}

async function getHangarVersions(projectId) {
    try {
        const res = await axios.get(`https://hangar.papermc.io/api/v1/projects/${projectId}/versions`, {
            headers: {
                'User-Agent': 'MinecraftPanel/1.0'
            }
        });
        
        return (res.data.result || []).map(v => ({
            id: v.name,
            name: v.name,
            versionNumber: v.name,
            platformDependencies: v.platformDependencies || {},
            downloads: v.stats?.downloads || 0
        }));
    } catch (err) {
        console.error('Hangar versions fetch error:', err.message);
        return [];
    }
}

async function getBukkitDownloadUrl(projectId, fileId = null) {
    if (!getCurseForgeKey()) { console.warn('[curseforge] CURSEFORGE_API_KEY not set — cannot resolve Bukkit download'); return null; }
    try {
        if (fileId) {
            // Get specific file
            const res = await axios.get(`https://api.curseforge.com/v1/mods/${projectId}/files/${fileId}`, {
                headers: {
                    'User-Agent': 'MinecraftPanel/1.0',
                    'x-api-key': getCurseForgeKey() || ''
                }
            });
            
            if (res.data.data && res.data.data.downloadUrl) {
                return {
                    url: res.data.data.downloadUrl,
                    filename: res.data.data.fileName,
                    version: res.data.data.displayName
                };
            }
        } else {
            // Get latest file
            const res = await axios.get(`https://api.curseforge.com/v1/mods/${projectId}/files`, {
                params: {
                    pageSize: 10,
                    index: 0
                },
                headers: {
                    'User-Agent': 'MinecraftPanel/1.0',
                    'x-api-key': getCurseForgeKey() || ''
                }
            });
            
            if (res.data.data && res.data.data.length > 0) {
                // Find first file with a download URL
                const file = res.data.data.find(f => f.downloadUrl);
                if (file && file.downloadUrl) {
                    return {
                        url: file.downloadUrl,
                        filename: file.fileName,
                        version: file.displayName
                    };
                }
            }
        }
        throw new Error('No downloadable files found');
    } catch (err) {
        console.error('Bukkit URL fetch error:', err.message);
        return null;
    }
}

async function getBukkitVersions(projectId) {
    try {
        const res = await axios.get(`https://api.curseforge.com/v1/mods/${projectId}/files`, {
            params: {
                pageSize: 50,
                index: 0
            },
            headers: {
                'User-Agent': 'MinecraftPanel/1.0',
                'x-api-key': getCurseForgeKey() || ''
            }
        });
        
        return (res.data.data || []).map(f => ({
            id: f.id,
            name: f.displayName,
            versionNumber: f.displayName,
            gameVersions: f.gameVersions || [],
            fileDate: f.fileDate,
            downloads: f.downloadCount || 0
        }));
    } catch (err) {
        console.error('Bukkit versions fetch error:', err.message);
        return [];
    }
}
async function downloadPluginJar(downloadUrl, destPath) {
    try {
        console.log(`Attempting to download from: ${downloadUrl}`);
        console.log(`Destination: ${destPath}`);
        
        // Validate URL
        if (!downloadUrl || !downloadUrl.startsWith('http')) {
            throw new Error('Invalid download URL');
        }
        
        const response = await axios({
            url: downloadUrl,
            method: 'GET',
            responseType: 'stream',
            maxRedirects: 10,
            timeout: 60000, // 60 second timeout
            headers: { 
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': '*/*'
            },
            validateStatus: function (status) {
                return status >= 200 && status < 400; // Accept redirects
            }
        });
        
        // Check if response is valid
        if (!response.data) {
            throw new Error('No data received from download URL');
        }
        
        // Ensure directory exists
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        
        const writer = fs.createWriteStream(destPath);
        
        return new Promise((resolve, reject) => {
            let downloadedBytes = 0;
            
            response.data.on('data', (chunk) => {
                downloadedBytes += chunk.length;
            });
            
            response.data.pipe(writer);
            
            writer.on('finish', () => {
                console.log(`Download complete: ${downloadedBytes} bytes written to ${destPath}`);
                
                // Verify file was created and has content
                if (fs.existsSync(destPath)) {
                    const stats = fs.statSync(destPath);
                    if (stats.size > 0) {
                        resolve();
                    } else {
                        fs.unlinkSync(destPath); // Remove empty file
                        reject(new Error('Downloaded file is empty'));
                    }
                } else {
                    reject(new Error('File was not created'));
                }
            });
            
            writer.on('error', (err) => {
                console.error('Writer error:', err);
                // Clean up partial file
                if (fs.existsSync(destPath)) {
                    fs.unlinkSync(destPath);
                }
                reject(err);
            });
            
            response.data.on('error', (err) => {
                console.error('Stream error:', err);
                writer.close();
                // Clean up partial file
                if (fs.existsSync(destPath)) {
                    fs.unlinkSync(destPath);
                }
                reject(err);
            });
        });
    } catch (err) {
        console.error('Download error:', err.message);
        console.error('URL:', downloadUrl);
        
        // Clean up any partial file
        if (fs.existsSync(destPath)) {
            try {
                fs.unlinkSync(destPath);
            } catch (cleanupErr) {
                console.error('Cleanup error:', cleanupErr);
            }
        }
        
        throw new Error(`Failed to download plugin: ${err.message}`);
    }
}
function getInstalledPlugins(serverId) {
    try {
        const pluginsDir = resolveServerPath(serverId, 'plugins');
        if (!fs.existsSync(pluginsDir)) fs.mkdirSync(pluginsDir, { recursive: true });
        return fs.readdirSync(pluginsDir).filter(f => f.endsWith('.jar'));
    } catch (err) {
        console.warn(`ℹ️ [Remote-Only] Plugin listing for server ${serverId} must use remote node agent`);
        return [];
    }
}
// Player and world helpers
function readPlayerFile(serverId, fileName) {
    try {
        const filePath = resolveServerPath(serverId, fileName);
        if (fs.existsSync(filePath)) {
            try {
                return JSON.parse(fs.readFileSync(filePath, 'utf8')) || [];
            } catch (err) {
                console.error(`Error reading ${fileName} for server ${serverId}`, err);
                return [];
            }
        }
        return [];
    } catch (err) {
        console.warn(`ℹ️ [Remote-Only] Player file reading for server ${serverId} must use remote node agent`);
        return [];
    }
}
function writePlayerFile(serverId, fileName, data) {
    try {
        const filePath = resolveServerPath(serverId, fileName);
        try {
            fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
        } catch (err) {
            console.error(`Error writing ${fileName} for server ${serverId}`, err);
        }
    } catch (err) {
        console.warn(`ℹ️ [Remote-Only] Player file writing for server ${serverId} must use remote node agent`);
    }
}
async function getUUID(name) {
    try {
        const { data } = await axios.get(`https://api.mojang.com/users/profiles/minecraft/${name}`);
        const id = data.id;
        return `${id.substr(0,8)}-${id.substr(8,4)}-${id.substr(12,4)}-${id.substr(16,4)}-${id.substr(20)}`;
    } catch {
        return null;
    }
}
// FIXED: executeCommand now uses screen (consistent with start/stop) - no more broken spawn
function executeCommand(serverId, cmd) {
  sendCommand(serverId, cmd).catch(err => console.error('Execute command failed:', err));
  return true; // backward compatible
}
function getOnlinePlayers(serverId) {
    // For remote servers: fetch from remote stats cache
    if (global.remoteServerStats && global.remoteServerStats[serverId]) {
        return global.remoteServerStats[serverId].playerList || [];
    }
    // Fallback: local players (legacy)
    return onlinePlayers[serverId] || [];
}
function getDirSize(dir) {
    try {
        let size = 0;
        const walk = (p) => {
            const stats = fs.statSync(p);
            if (stats.isDirectory()) {
                fs.readdirSync(p).forEach(f => walk(path.join(p, f)));
            } else {
                size += stats.size;
            }
        };
        walk(dir);
        return size;
    } catch (err) {
        return 0;
    }
}
async function getWorldInfo(worldDir, serverDir = null) {
    try {
        const levelPath = path.join(worldDir, 'level.dat');
        
        // If level.dat doesn't exist, try to get info from server.properties
        if (!fs.existsSync(levelPath)) {
            // Try to find server.properties in parent directory or provided serverDir
            const parentDir = serverDir || path.dirname(worldDir);
            const propertiesPath = path.join(parentDir, 'server.properties');
            
            if (fs.existsSync(propertiesPath)) {
                try {
                    const propertiesContent = fs.readFileSync(propertiesPath, 'utf8');
                    const properties = parseProperties(propertiesContent);
                    
                    // Get seed (handle empty string)
                    const seed = properties['level-seed'] && properties['level-seed'].trim() !== '' 
                        ? properties['level-seed'] 
                        : 'Random';
                    
                    // Capitalize difficulty and gamemode for display
                    const difficulty = (properties['difficulty'] || 'easy').toString().charAt(0).toUpperCase() + (properties['difficulty'] || 'easy').toString().slice(1);
                    const gameType = (properties['gamemode'] || 'survival').toString().charAt(0).toUpperCase() + (properties['gamemode'] || 'survival').toString().slice(1);
                    
                    return {
                        seed: seed,
                        difficulty: difficulty,
                        gameType: gameType,
                        lastPlayed: 'Not yet started',
                        version: 'Pending first start'
                    };
                } catch (err) {
                    console.error(`Error reading server.properties for ${worldDir}:`, err);
                }
            }
            
            // Return default info for worlds without level.dat (not yet generated)
            return { 
                seed: 'Random', 
                difficulty: 'Easy', 
                gameType: 'Survival', 
                lastPlayed: 'Not yet started', 
                version: 'Pending first start' 
            };
        }
        
        const buf = fs.readFileSync(levelPath);
        const uncompressed = zlib.gunzipSync(buf);
        const parsed = await nbtParse(uncompressed);
        const simplified = prismarineNbt.simplify(parsed);
        const data = simplified.Data || {};
        let seed = 'Unknown';
        if (data.RandomSeed !== undefined) {
            seed = data.RandomSeed.value || data.RandomSeed;
        } else if (data.WorldGenSettings && data.WorldGenSettings.Seed !== undefined) {
            seed = data.WorldGenSettings.Seed.value || data.WorldGenSettings.Seed;
        }
        if (typeof seed === 'bigint') seed = seed.toString();
        const difficulty = data.Difficulty?.value ?? 1;
        const gameType = data.GameType?.value ?? 0;
        const lastPlayed = data.LastPlayed ? new Date(Number(data.LastPlayed)).toLocaleString() : 'Unknown';
        const mcVersion = data.DataVersion ? `MC ${data.DataVersion}` : 'Unknown';
        return {
            seed: seed.toString(),
            difficulty: ['Peaceful', 'Easy', 'Normal', 'Hard'][difficulty] || 'Unknown',
            gameType: ['Survival', 'Creative', 'Adventure', 'Spectator'][gameType] || 'Unknown',
            lastPlayed,
            version: mcVersion
        };
    } catch (err) {
        console.error(`Error parsing level.dat for ${worldDir}:`, err.message);
        return { seed: 'Unknown', difficulty: 'Unknown', gameType: 'Unknown', lastPlayed: 'Unknown', version: 'Unknown' };
    }
}
async function setWorldSeed(worldDir, newSeed) {
    try {
        const levelPath = path.join(worldDir, 'level.dat');
        const buf = fs.readFileSync(levelPath);
        const uncompressed = zlib.gunzipSync(buf);
        const parsed = await nbtParse(uncompressed);
        if (!parsed.value.Data) parsed.value.Data = { type: 'compound', value: {} };
        parsed.value.Data.value.Seed = { type: 'long', value: BigInt(newSeed) };
        const written = prismarineNbt.writeUncompressed(parsed);
        const compressed = zlib.gzipSync(written);
        fs.writeFileSync(levelPath, compressed);
    } catch (err) {
        throw err;
    }
}
// ================================================
// HELPER FUNCTIONS FOR PROFILE AND NOTIFICATIONS
// ================================================

// Helper function to get user statistics
async function getUserStats(userId) {
    try {
        // Get server count
        const serverCount = await dbGet('SELECT COUNT(*) as count FROM servers WHERE owner_id = ?', [userId]);
        
        // Get notification count
        const notificationCount = await dbGet('SELECT COUNT(*) as count FROM notifications WHERE user_id = ?', [userId]);
        const unreadNotificationCount = await dbGet('SELECT COUNT(*) as count FROM notifications WHERE user_id = ? AND is_read = 0', [userId]);
        
        // Get recent activity count (last 30 days)
        const recentActivityCount = await dbGet(`
            SELECT COUNT(*) as count FROM user_activity 
            WHERE user_id = ? AND created_at >= datetime('now', '-30 days')
        `, [userId]);

        // Get account age
        const user = await dbGet('SELECT created_at FROM users WHERE id = ?', [userId]);
        const accountAge = user ? Math.floor((Date.now() - new Date(user.created_at).getTime()) / (1000 * 60 * 60 * 24)) : 0;

        return {
            servers: serverCount ? serverCount.count : 0,
            notifications: notificationCount ? notificationCount.count : 0,
            unreadNotifications: unreadNotificationCount ? unreadNotificationCount.count : 0,
            recentActivity: recentActivityCount ? recentActivityCount.count : 0,
            accountAge
        };
    } catch (error) {
        console.error('Error getting user stats:', error);
        return {
            servers: 0,
            notifications: 0,
            unreadNotifications: 0,
            recentActivity: 0,
            accountAge: 0
        };
    }
}

// Notification helper functions
async function getUserNotifications(userId, limit = 50, unreadOnly = false) {
    try {
        let sql = 'SELECT * FROM notifications WHERE user_id = ?';
        const params = [userId];
        
        if (unreadOnly) {
            sql += ' AND is_read = 0';
        }
        
        sql += ' ORDER BY created_at DESC LIMIT ?';
        params.push(limit);
        
        return await dbAll(sql, params);
    } catch (error) {
        console.error('Get user notifications error:', error);
        return [];
    }
}

async function getUnreadNotificationCount(userId) {
    try {
        const result = await dbGet('SELECT COUNT(*) as count FROM notifications WHERE user_id = ? AND is_read = 0', [userId]);
        return result ? result.count : 0;
    } catch (error) {
        console.error('Get unread notification count error:', error);
        return 0;
    }
}

async function markNotificationAsRead(notificationId, userId) {
    try {
        const result = await dbRun('UPDATE notifications SET is_read = 1, updated_at = datetime(\'now\') WHERE id = ? AND user_id = ?', [notificationId, userId]);
        return result.changes > 0;
    } catch (error) {
        console.error('Mark notification as read error:', error);
        return false;
    }
}

async function markAllNotificationsAsRead(userId, category = null) {
    try {
        let sql = 'UPDATE notifications SET is_read = 1, updated_at = datetime(\'now\') WHERE user_id = ?';
        const params = [userId];
        
        if (category) {
            sql += ' AND category = ?';
            params.push(category);
        }
        
        await dbRun(sql, params);
        return true;
    } catch (error) {
        console.error('Mark all notifications as read error:', error);
        return false;
    }
}

async function clearAllNotifications(userId, category = null) {
    try {
        let sql = 'DELETE FROM notifications WHERE user_id = ?';
        const params = [userId];
        
        if (category) {
            sql += ' AND category = ?';
            params.push(category);
        }
        
        await dbRun(sql, params);
        return true;
    } catch (error) {
        console.error('Clear all notifications error:', error);
        return false;
    }
}

async function createNotification(userId, title, message, type = 'info', options = {}) {
    try {
        const icon = options.icon || getIconForType(type);
        const category = options.category || 'general';
        
        await dbRun(`
            INSERT INTO notifications (user_id, title, message, type, category, icon, action_url, action_text, metadata, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        `, [userId, title, message, type, category, icon, options.action_url || null, options.action_text || null, JSON.stringify(options) || null]);
        
        return true;
    } catch (error) {
        console.error('Create notification error:', error);
        return false;
    }
}

function getIconForType(type) {
    const icons = {
        success: 'check-circle',
        info: 'info-circle',
        warning: 'exclamation-triangle',
        error: 'exclamation-circle',
        system: 'cog'
    };
    return icons[type] || 'bell';
}

// Helper function to get notifications with pagination and filtering
async function getNotificationsPaginated(userId, page = 1, limit = 20, filter = 'all', category = 'all') {
    try {
        const offset = (page - 1) * limit;

        let whereClause = 'WHERE user_id = ?';
        let params = [userId];

        // Add filter conditions
        if (filter === 'unread') {
            whereClause += ' AND is_read = 0';
        } else if (filter === 'read') {
            whereClause += ' AND is_read = 1';
        }

        if (category !== 'all') {
            whereClause += ' AND category = ?';
            params.push(category);
        }

        // Get notifications
        const notifications = await dbAll(`
            SELECT * FROM notifications 
            ${whereClause}
            ORDER BY created_at DESC 
            LIMIT ? OFFSET ?
        `, [...params, limit, offset]);

        // Get total count
        const totalResult = await dbGet(`
            SELECT COUNT(*) as count FROM notifications ${whereClause}
        `, params);

        const total = totalResult ? totalResult.count : 0;
        const pages = Math.ceil(total / limit);

        return {
            data: notifications,
            pagination: {
                page,
                limit,
                total,
                pages,
                hasNext: page < pages,
                hasPrev: page > 1
            }
        };

    } catch (error) {
        console.error('Get notifications paginated error:', error);
        throw error;
    }
}

// Helper function to get notification statistics
async function getNotificationStats(userId) {
    try {
        // Get total counts
        const total = await dbGet('SELECT COUNT(*) as count FROM notifications WHERE user_id = ?', [userId]);
        const unread = await dbGet('SELECT COUNT(*) as count FROM notifications WHERE user_id = ? AND is_read = 0', [userId]);
        const today = await dbGet(`
            SELECT COUNT(*) as count FROM notifications 
            WHERE user_id = ? AND date(created_at) = date('now')
        `, [userId]);
        const thisWeek = await dbGet(`
            SELECT COUNT(*) as count FROM notifications 
            WHERE user_id = ? AND created_at >= datetime('now', '-7 days')
        `, [userId]);

        // Get category breakdown
        const categories = await dbAll(`
            SELECT category, COUNT(*) as count 
            FROM notifications 
            WHERE user_id = ? 
            GROUP BY category 
            ORDER BY count DESC
        `, [userId]);

        // Get type breakdown
        const types = await dbAll(`
            SELECT type, COUNT(*) as count 
            FROM notifications 
            WHERE user_id = ? 
            GROUP BY type 
            ORDER BY count DESC
        `, [userId]);

        return {
            total: total ? total.count : 0,
            unread: unread ? unread.count : 0,
            read: total ? total.count - (unread ? unread.count : 0) : 0,
            today: today ? today.count : 0,
            thisWeek: thisWeek ? thisWeek.count : 0,
            categories: categories || [],
            types: types || []
        };

    } catch (error) {
        console.error('Get notification stats error:', error);
        return {
            total: 0,
            unread: 0,
            read: 0,
            today: 0,
            thisWeek: 0,
            categories: [],
            types: []
        };
    }
}

// ================================================
// AUTHENTICATION ROUTES & SECURITY RATE LIMITING
// ================================================
// In-memory rate limiting against brute-force login attacks
// Max 4 failed attempts; upon 4th failed attempt, 60 seconds timeout lockout
const loginAttempts = new Map(); // key -> { count, firstAttempt, lastAttempt, lockedUntil }
const LOGIN_MAX_ATTEMPTS = 4;
const LOGIN_LOCKOUT_SECONDS = 60;
const LOGIN_ATTEMPT_WINDOW_MS = 15 * 60 * 1000; // 15-minute window for accumulating failed attempts

// Periodic cleanup of stale rate limit entries to prevent memory leaks
setInterval(() => {
    const now = Date.now();
    for (const [key, state] of loginAttempts.entries()) {
        if (state.lockedUntil && now >= state.lockedUntil) {
            loginAttempts.delete(key);
        } else if (!state.lockedUntil && (now - state.lastAttempt > LOGIN_ATTEMPT_WINDOW_MS)) {
            loginAttempts.delete(key);
        }
    }
}, 5 * 60 * 1000);

function checkLoginRateLimit(key, ip) {
    const now = Date.now();

    // Check account key (IP + username)
    if (key) {
        const state = loginAttempts.get(key);
        if (state) {
            if (state.lockedUntil && now < state.lockedUntil) {
                const remainingSeconds = Math.ceil((state.lockedUntil - now) / 1000);
                return { allowed: false, remainingSeconds };
            }
            if (state.lockedUntil && now >= state.lockedUntil) {
                loginAttempts.delete(key);
            } else if (now - state.lastAttempt > LOGIN_ATTEMPT_WINDOW_MS) {
                loginAttempts.delete(key);
            }
        }
    }

    // Check IP-level key
    if (ip) {
        const ipKey = `ip_${ip}`;
        const ipState = loginAttempts.get(ipKey);
        if (ipState) {
            if (ipState.lockedUntil && now < ipState.lockedUntil) {
                const remainingSeconds = Math.ceil((ipState.lockedUntil - now) / 1000);
                return { allowed: false, remainingSeconds };
            }
            if (ipState.lockedUntil && now >= ipState.lockedUntil) {
                loginAttempts.delete(ipKey);
            } else if (now - ipState.lastAttempt > LOGIN_ATTEMPT_WINDOW_MS) {
                loginAttempts.delete(ipKey);
            }
        }
    }

    return { allowed: true };
}

function recordLoginFailure(key, ip) {
    const now = Date.now();

    function updateState(k) {
        let state = loginAttempts.get(k);
        if (!state || (state.lockedUntil && now >= state.lockedUntil) || (now - state.lastAttempt > LOGIN_ATTEMPT_WINDOW_MS)) {
            state = { count: 1, firstAttempt: now, lastAttempt: now, lockedUntil: 0 };
        } else {
            state.count++;
            state.lastAttempt = now;
        }

        if (state.count >= LOGIN_MAX_ATTEMPTS) {
            state.lockedUntil = now + (LOGIN_LOCKOUT_SECONDS * 1000);
        }
        loginAttempts.set(k, state);
        return state;
    }

    const userState = updateState(key);
    const ipState = ip ? updateState(`ip_${ip}`) : null;

    const highestState = (userState.count >= LOGIN_MAX_ATTEMPTS)
        ? userState
        : ((ipState && ipState.count >= LOGIN_MAX_ATTEMPTS) ? ipState : userState);

    if (highestState.lockedUntil && now < highestState.lockedUntil) {
        const remainingSeconds = Math.ceil((highestState.lockedUntil - now) / 1000);
        return { locked: true, remainingSeconds };
    }

    const remainingAttempts = Math.max(0, LOGIN_MAX_ATTEMPTS - highestState.count);
    return { locked: false, remainingAttempts };
}

function clearLoginAttempts(key, ip) {
    if (key) loginAttempts.delete(key);
    if (ip) loginAttempts.delete(`ip_${ip}`);
}

app.get('/auth/login', async (req, res) => {
    if (req.session.user) return res.redirect('/dashboard');

    const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || req.connection?.remoteAddress || 'unknown';
    const ipCheck = checkLoginRateLimit(null, clientIp);
    const lockoutSeconds = (!ipCheck.allowed && ipCheck.remainingSeconds > 0) ? ipCheck.remainingSeconds : null;
    let error = lockoutSeconds ? `Too many failed login attempts. Please wait ${lockoutSeconds} seconds before trying again.` : null;
    if (!error && typeof req.query.error === 'string' && req.query.error) error = req.query.error.slice(0, 200);

    res.render('auth/login', await getTemplateVars(req, null, { error, lockoutSeconds, title: 'Login', discordEnabled: discordEnabled() }));
});

app.post('/auth/login', async (req, res) => {
    const { username, password } = req.body;
    if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) {
        return res.render('auth/login', await getTemplateVars(req, null, { error: 'Username and password are required', lockoutSeconds: null, title: 'Login' }));
    }

    const cleanUser = username.trim();
    const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || req.connection?.remoteAddress || 'unknown';
    const rateLimitKey = `${clientIp}_${cleanUser.toLowerCase()}`;
    const limitCheck = checkLoginRateLimit(rateLimitKey, clientIp);

    if (!limitCheck.allowed) {
        return res.status(429).render('auth/login', await getTemplateVars(req, null, {
            error: `Too many failed login attempts. Please wait ${limitCheck.remainingSeconds} seconds before trying again.`,
            lockoutSeconds: limitCheck.remainingSeconds,
            title: 'Login'
        }));
    }
  
    try {
        const user = await dbGet('SELECT * FROM users WHERE username = ? OR email = ?', [cleanUser, cleanUser]);
      
        if (!user) {
            const fail = recordLoginFailure(rateLimitKey, clientIp);
            if (fail.locked) {
                return res.status(429).render('auth/login', await getTemplateVars(req, null, {
                    error: `Too many failed login attempts. Rate limit timeout active. Please wait ${fail.remainingSeconds} seconds before trying again.`,
                    lockoutSeconds: fail.remainingSeconds,
                    title: 'Login'
                }));
            }
            return res.render('auth/login', await getTemplateVars(req, null, {
                error: `Invalid username or password. (${fail.remainingAttempts} attempt${fail.remainingAttempts === 1 ? '' : 's'} remaining)`,
                lockoutSeconds: null,
                title: 'Login'
            }));
        }
     
        if (user.status === 'suspended') {
            return res.render('auth/login', await getTemplateVars(req, null, { error: 'Account suspended', lockoutSeconds: null, title: 'Login' }));
        }
     
        const validPassword = await bcrypt.compare(password, user.password);
        if (!validPassword) {
            const fail = recordLoginFailure(rateLimitKey, clientIp);
            if (fail.locked) {
                return res.status(429).render('auth/login', await getTemplateVars(req, null, {
                    error: `Too many failed login attempts. Rate limit timeout active. Please wait ${fail.remainingSeconds} seconds before trying again.`,
                    lockoutSeconds: fail.remainingSeconds,
                    title: 'Login'
                }));
            }
            return res.render('auth/login', await getTemplateVars(req, null, {
                error: `Invalid username or password. (${fail.remainingAttempts} attempt${fail.remainingAttempts === 1 ? '' : 's'} remaining)`,
                lockoutSeconds: null,
                title: 'Login'
            }));
        }
     
        clearLoginAttempts(rateLimitKey, clientIp);

        await establishLoginSession(req, user);
     
        // Create login notification
        await createNotification(user.id, 'Login Successful', `You logged in to your account`, 'success', {
            icon: 'sign-in-alt',
            type: 'account'
        });
     
        res.redirect('/dashboard');
    } catch (err) {
        console.error('Login error:', err);
        res.render('auth/login', await getTemplateVars(req, null, { error: 'Server error', lockoutSeconds: null, title: 'Login' }));
    }
});

app.get('/auth/register', (req, res) => {
    if (!globalSettings.registrationEnabled) {
        return res.redirect('/auth/login');
    }
    if (req.session.user) return res.redirect('/dashboard');
    res.render('auth/register', { error: null });
});

app.post('/auth/register', async (req, res) => {
    if (!globalSettings.registrationEnabled) {
        return res.redirect('/auth/login');
    }
 
    const { username, email, password, confirmPassword } = req.body;
    if (typeof username !== 'string' || typeof email !== 'string' || typeof password !== 'string' || typeof confirmPassword !== 'string') {
        return res.render('auth/register', { error: 'All fields are required' });
    }

    const cleanUser = username.trim();
    const cleanEmail = email.trim();

    if (!cleanUser || cleanUser.length < 3 || cleanUser.length > 32 || !/^[a-zA-Z0-9_.-]+$/.test(cleanUser)) {
        return res.render('auth/register', { error: 'Username must be 3-32 characters (letters, numbers, hyphens, and underscores only)' });
    }

    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) || cleanEmail.length > 120) {
        return res.render('auth/register', { error: 'Invalid email address format' });
    }

    if (password.length < 8) {
        return res.render('auth/register', { error: 'Password must be at least 8 characters long' });
    }

    if (password !== confirmPassword) {
        return res.render('auth/register', { error: 'Passwords do not match' });
    }
 
    try {
        const existing = await dbGet(
            'SELECT * FROM users WHERE username = ? OR email = ?',
            [cleanUser, cleanEmail]
        );
     
        if (existing) {
            return res.render('auth/register', { error: 'Username or email already exists' });
        }
     
        const hashedPassword = await bcrypt.hash(password, 10);
        await dbRun(
            'INSERT INTO users (username, email, password) VALUES (?, ?, ?)',
            [cleanUser, cleanEmail, hashedPassword]
        );
     
        res.redirect('/auth/login?success=Registration successful');
    } catch (err) {
        console.error('Registration error:', err);
        res.render('auth/register', { error: 'Registration failed' });
    }
});
// ================================================
// PASSWORD RESET (single-use token, 30 min expiry, SMTP-gated)
// Never reveals whether an email exists — same response either way.
// ================================================
function panelBaseUrl(req) {
    if (process.env.PANEL_URL) return String(process.env.PANEL_URL).replace(/\/+$/, '');
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    return `${proto}://${req.headers.host}`;
}

// Reset tokens are stored as SHA-256 hashes — the raw token only ever lives in the email link.
function hashResetToken(token) {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
}

// Fixation hardening: never keep the pre-login session — regenerate it on
// every privilege change (password login, Discord OAuth).
function establishLoginSession(req, user) {
    const payload = { id: user.id, username: user.username, email: user.email, role: user.role };
    return new Promise((resolve, reject) => {
        req.session.regenerate((err) => {
            if (err) return reject(err);
            req.session.user = payload;
            req.session.save((saveErr) => (saveErr ? reject(saveErr) : resolve()));
        });
    });
}

app.get('/auth/forgot-password', (req, res) => {
    if (req.session.user) return res.redirect('/dashboard');
    res.render('auth/forgot-password', { error: null, sent: false });
});

app.post('/auth/forgot-password', async (req, res) => {
    const GENERIC = 'If an account exists for that address, a reset link is on its way.';
    try {
        const email = String((req.body && req.body.email) || '').trim().toLowerCase().slice(0, 254);
        if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            const user = await dbGet('SELECT id, email FROM users WHERE lower(email) = ?', [email]);
            if (user) {
                const token = crypto.randomBytes(32).toString('hex');
                await dbRun('DELETE FROM password_resets WHERE user_id = ?', [user.id]);
                await dbRun('INSERT INTO password_resets (token, user_id, expires_at) VALUES (?, ?, ?)',
                    [hashResetToken(token), user.id, Date.now() + 30 * 60 * 1000]);
                const link = `${panelBaseUrl(req)}/auth/reset-password/${token}`;
                const mail = await sendMail({
                    to: user.email,
                    subject: '[AegisPanel] Password reset',
                    text: `Someone requested a password reset for your account.\n\nReset your password (valid 30 minutes, single use):\n${link}\n\nIf you did not request this, you can ignore this email.`,
                    html: `<p>Someone requested a password reset for your account.</p><p><a href="${link}">Reset your password</a> (valid 30 minutes, single use)</p><p>If you did not request this, you can ignore this email.</p>`
                });
                if (!mail.ok) console.error('[reset] mail failed:', mail.error);
                else console.log(`[reset] reset link sent to user #${user.id}`);
            } else {
                console.log('[reset] request for unknown address (generic response shown)');
            }
        } else {
            console.log('[reset] malformed email (generic response shown)');
        }
    } catch (err) {
        console.error('Forgot password error:', err);
    }
    // Same response whether or not the email exists — no account enumeration.
    res.render('auth/forgot-password', { error: null, sent: true });
});

app.get('/auth/reset-password/:token', async (req, res) => {
    const token = String(req.params.token || '');
    const row = /^[a-f0-9]{64}$/.test(token) ? await dbGet('SELECT * FROM password_resets WHERE token = ?', [hashResetToken(token)]) : null;
    const valid = !!(row && !row.used_at && Number(row.expires_at) > Date.now());
    res.render('auth/reset-password', {
        valid,
        token: valid ? token : null,
        error: valid ? null : 'This reset link is invalid or has expired. Request a new one.'
    });
});

app.post('/auth/reset-password/:token', async (req, res) => {
    try {
        const token = String(req.params.token || '');
        const pw = String((req.body && req.body.password) || '');
        const confirm = String((req.body && req.body.confirmPassword) || '');
        const row = /^[a-f0-9]{64}$/.test(token) ? await dbGet('SELECT * FROM password_resets WHERE token = ?', [hashResetToken(token)]) : null;
        const valid = !!(row && !row.used_at && Number(row.expires_at) > Date.now());
        if (!valid) {
            return res.status(400).render('auth/reset-password', { valid: false, token: null, error: 'This reset link is invalid or has expired. Request a new one.' });
        }
        if (pw.length < 8) {
            return res.render('auth/reset-password', { valid: true, token, error: 'Password must be at least 8 characters long' });
        }
        if (pw !== confirm) {
            return res.render('auth/reset-password', { valid: true, token, error: 'Passwords do not match' });
        }
        const hashed = await bcrypt.hash(pw, 10);
        await dbRun('UPDATE users SET password = ? WHERE id = ?', [hashed, row.user_id]);
        const tokenHash = hashResetToken(token);
        await dbRun('UPDATE password_resets SET used_at = ? WHERE token = ?', [Date.now(), tokenHash]);
        await dbRun('DELETE FROM password_resets WHERE user_id = ? AND token != ?', [row.user_id, tokenHash]);
        try { await createNotification(row.user_id, 'Password changed', 'Your account password was changed using a reset link.', 'security', { icon: 'key', type: 'account' }); } catch {}
        res.redirect('/auth/login?success=Password%20updated%20-%20sign%20in%20with%20your%20new%20password');
    } catch (err) {
        console.error('Reset password error:', err);
        res.status(500).render('auth/reset-password', { valid: false, token: null, error: 'Something went wrong. Try again.' });
    }
});

// ================================================
// DISCORD OAUTH — configured from Admin → Settings → System → Discord.
// Saved settings win over the env vars (DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET
// / PANEL_URL); with nothing saved the env vars keep working (legacy installs).
// Login with Discord only works for accounts already linked (or, when the
// Discord account has never been used, creates one IF registration is on).
// ================================================
// Effective Discord OAuth configuration. "Anything saved" (a non-empty id,
// secret or URL) switches the whole config to panel settings.
const discordConfig = () => {
    const s = (globalSettings && globalSettings.discordConfig) || {};
    const savedId = String(s.clientId || '').trim();
    const savedSecret = String(s.clientSecret || '').trim();
    const savedUrl = String(s.panelUrl || '').trim().replace(/\/+$/, '');
    // `saved: true` is written on every save from the settings page — it keeps
    // "admin cleared everything" from silently reviving the env-var fallback.
    if (s.saved === true || savedId || savedSecret || savedUrl) {
        return { source: 'settings', enabled: s.enabled === true && !!savedId && !!savedSecret, clientId: savedId, clientSecret: savedSecret, panelUrl: savedUrl };
    }
    const envId = String(process.env.DISCORD_CLIENT_ID || '').trim();
    const envSecret = String(process.env.DISCORD_CLIENT_SECRET || '').trim();
    return { source: 'env', enabled: !!(envId && envSecret), clientId: envId, clientSecret: envSecret, panelUrl: String(process.env.PANEL_URL || '').trim().replace(/\/+$/, '') };
};
const discordClientId = () => discordConfig().clientId;
const discordClientSecret = () => discordConfig().clientSecret;
const discordEnabled = () => discordConfig().enabled;
// Public URL used to build the OAuth redirect — saved settings URL first,
// then PANEL_URL/request-derived panelBaseUrl.
const publicPanelUrl = (req) => discordConfig().panelUrl || panelBaseUrl(req);
const discordRedirectUri = (req) => `${publicPanelUrl(req)}/auth/discord/callback`;

app.get('/auth/discord', (req, res) => {
    if (!discordEnabled()) {
        return res.status(503).render('error', { message: 'Discord login is not configured on this panel. An admin can enable it under Admin → Settings → System → Discord (or set DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET).', status: 503, title: 'Discord' });
    }
    const state = crypto.randomBytes(16).toString('hex');
    req.session.discordOauthState = state;
    req.session.discordOauthLink = !!(req.session.user && req.query.link === '1');
    const url = 'https://discord.com/api/oauth2/authorize?' + new URLSearchParams({
        client_id: discordClientId(),
        redirect_uri: discordRedirectUri(req),
        response_type: 'code',
        scope: 'identify email',
        state
    }).toString();
    res.redirect(url);
});

app.get('/auth/discord/callback', async (req, res) => {
    try {
        if (!discordEnabled()) return res.redirect('/auth/login');
        const state = String(req.query.state || '');
        const stored = req.session.discordOauthState;
        if (!state || !stored || state !== stored) {
            return res.status(400).render('error', { message: 'Discord login failed: invalid state. Try again.', status: 400, title: 'Discord' });
        }
        delete req.session.discordOauthState;

        const tokenRes = await axios.post('https://discord.com/api/oauth2/token', new URLSearchParams({
            client_id: discordClientId(),
            client_secret: discordClientSecret(),
            grant_type: 'authorization_code',
            code: String(req.query.code || ''),
            redirect_uri: discordRedirectUri(req)
        }).toString(), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            timeout: 10000
        });
        const accessToken = tokenRes.data && tokenRes.data.access_token;
        if (!accessToken) throw new Error('No access token from Discord');

        const userRes = await axios.get('https://discord.com/api/users/@me', {
            headers: { Authorization: `Bearer ${accessToken}` },
            timeout: 10000
        });
        const d = userRes.data || {};
        const discordId = String(d.id || '');
        if (!discordId) throw new Error('Discord returned no user id');

        const linkMode = !!req.session.discordOauthLink;
        delete req.session.discordOauthLink;

        if (linkMode) {
            // Attach this Discord account to the currently logged-in user
            const u = req.session.user;
            const taken = await dbGet('SELECT id FROM users WHERE discord_id = ? AND id != ?', [discordId, u.id]);
            if (taken) {
                return res.render('error', await getTemplateVars(req, null, { message: 'That Discord account is already linked to another panel account.', status: 409, title: 'Discord' }));
            }
            await dbRun('UPDATE users SET discord_id = ? WHERE id = ?', [discordId, u.id]);
            try { await createNotification(u.id, 'Discord linked', `Linked Discord account ${d.username || ''} to your panel account.`, 'success', { icon: 'link', type: 'account' }); } catch {}
            return res.redirect('/profile?success=Discord+linked');
        }

        // Login flow — find a linked account
        let user = await dbGet('SELECT * FROM users WHERE discord_id = ?', [discordId]);
        if (!user) {
            // Optionally auto-register when the panel allows open registration
            if (globalSettings.registrationEnabled) {
                const base = String(d.username || 'user').toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 24) || 'user';
                let uname = base, suffix = 1;
                while (await dbGet('SELECT id FROM users WHERE username = ?', [uname])) {
                    uname = `${base}${suffix++}`.slice(0, 32);
                }
                const fakePassword = await bcrypt.hash(crypto.randomBytes(48).toString('hex'), 10);
                const email = d.email ? String(d.email).trim().toLowerCase().slice(0, 254) : `discord-${discordId}@discord.invalid`;
                const emailTaken = await dbGet('SELECT id FROM users WHERE email = ?', [email]);
                await dbRun('INSERT INTO users (username, email, password, discord_id) VALUES (?, ?, ?, ?)', [uname, emailTaken ? `discord-${discordId}@discord.invalid` : email, fakePassword, discordId]);
                user = await dbGet('SELECT * FROM users WHERE discord_id = ?', [discordId]);
                console.log(`[discord] auto-registered user #${user.id} (${uname}) from Discord`);
            } else {
                return res.redirect('/auth/login?error=' + encodeURIComponent('No panel account is linked to that Discord. An admin can link it, or ask to enable registration.'));
            }
        }
        if (user.status === 'suspended') {
            return res.redirect('/auth/login?error=' + encodeURIComponent('Account suspended'));
        }
        await establishLoginSession(req, user);
        try { await createNotification(user.id, 'Login Successful', 'You logged in with Discord', 'success', { icon: 'discord', type: 'account' }); } catch {}
        res.redirect('/dashboard');
    } catch (err) {
        console.error('Discord OAuth error:', err.response?.data || err.message);
        res.redirect('/auth/login?error=' + encodeURIComponent('Discord login failed. Try again or use your password.'));
    }
});

app.post('/auth/discord/unlink', requireAuth, async (req, res) => {
    const wantsJson = req.xhr
        || (req.headers.accept || '').includes('application/json')
        || String(req.get('content-type') || '').includes('application/json');
    try {
        await dbRun('UPDATE users SET discord_id = NULL WHERE id = ?', [req.session.user.id]);
        try { await createNotification(req.session.user.id, 'Discord unlinked', 'Discord sign-in has been unlinked from your account.', 'info', { icon: 'unlink' }); } catch {}
        if (wantsJson) return res.json({ success: true });
        return res.redirect('/profile');
    } catch (err) {
        if (wantsJson) return res.status(500).json({ error: err.message });
        return res.redirect('/profile');
    }
});

// ================================================
// MAINTENANCE MODE (panel-wide admin toggle + per-server owner/admin toggle)
// ================================================
const maintenanceToggleBody = (b) => ({
    enabled: b.enabled === true || b.enabled === 'true' || b.enabled === 'on' || b.enabled === 1,
    message: String(b.message || '').replace(/[\r\n\0]/g, ' ').trim().slice(0, 300)
});

app.post('/admin/maintenance/toggle', requireAdmin, async (req, res) => {
    try {
        const cfg = maintenanceToggleBody(req.body || {});
        globalSettings.maintenanceMode = cfg;
        await dbRun('INSERT OR REPLACE INTO panel_settings (key, value) VALUES (?, ?)', ['maintenanceMode', JSON.stringify(cfg)]);
        invalidateMaintenanceCache();
        logAudit(req, cfg.enabled ? 'panel.maintenance_on' : 'panel.maintenance_off', 'settings', 'maintenanceMode', { message: cfg.message });
        res.json({ success: true, enabled: cfg.enabled, message: cfg.enabled ? 'Maintenance mode ON — non-admins are locked out.' : 'Maintenance mode OFF — panel is open to everyone.' });
    } catch (err) {
        console.error('Maintenance toggle error:', err);
        res.status(500).json({ error: err.message });
    }
});

const MC_TYPES_FOR_SAY = new Set(['vanilla','paper','purpur','spigot','bukkit','fabric','forge','quilt','neoforge','mohist','catserver','nukkit','arclight','sponge','leaves','canvas','folia','pufferfish']);
const MC_PROXY_TYPES = new Set(['velocity','bungeecord','waterfall']);

app.post('/servers/:id/maintenance/toggle', requireAuth, requirePermission('settings'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        if (server.owner_id !== req.session.user.id && req.session.user.role !== 'admin') {
            return res.status(403).json({ error: 'Only the owner or an admin can toggle maintenance' });
        }
        const next = Number(server.maintenance) === 1 ? 0 : 1;
        await dbRun('UPDATE servers SET maintenance = ? WHERE id = ?', [next, serverId]);
        logAudit(req, next ? 'server.maintenance_on' : 'server.maintenance_off', 'server', String(serverId), { name: server.name });
        try {
            const st = String(server.server_type || '').toLowerCase();
            if (next && server.node_id && MC_TYPES_FOR_SAY.has(st)) {
                await queueNodeAction(server.node_id, serverId, 'console-command', { command: 'say [maintenance] This server is under maintenance' });
                // Drop online players so world saves cannot corrupt mid-edit.
                await queueNodeAction(server.node_id, serverId, 'console-command', { command: 'kick @a Maintenance in progress — please rejoin shortly' });
            } else if (next && server.node_id && MC_PROXY_TYPES.has(st)) {
                await queueNodeAction(server.node_id, serverId, 'console-command', { command: 'alert Maintenance in progress' });
            }
        } catch { /* node may be offline — the flag is stored regardless */ }
        res.json({ success: true, maintenance: next });
    } catch (err) {
        console.error('Server maintenance toggle error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ================================================
// ADDON MARKETPLACES — mods (.jar -> mods/) & datapacks (.zip -> world/datapacks/)
// Same Modrinth backend as the plugins marketplace, filtered by project_type.
// ================================================
const ADDON_KINDS = {
    mods: { projectType: 'mod', label: 'Mod', plural: 'Mods', icon: 'fas fa-cube', ext: '.jar', dir: 'mods', modrinthPath: 'mod' },
    datapacks: { projectType: 'datapack', label: 'Datapack', plural: 'Datapacks', icon: 'fas fa-box-open', ext: '.zip', dir: 'world/datapacks', modrinthPath: 'datapack' },
    modpacks: { projectType: 'modpack', label: 'Modpack', plural: 'Modpacks', icon: 'fas fa-boxes', ext: '.mrpack', dir: '.', modrinthPath: 'modpack' }
};
function addonKindOr404(req, res, next) {
    const kind = String(req.params.kind || '').toLowerCase();
    if (!ADDON_KINDS[kind]) return res.status(404).json({ error: 'Unknown marketplace: ' + kind });
    req.addonKind = kind;
    next();
}

async function searchModrinthAddons(kind, query, page = 1, limit = 12, server = null) {
    const meta = ADDON_KINDS[kind];
    const offset = (page - 1) * limit;
    const facets = [[`project_type:${meta.projectType}`]];
    if (kind === 'mods' && server) {
        const st = String(server.server_type || '').toLowerCase();
        if (['fabric', 'forge', 'quilt', 'neoforge'].includes(st)) facets.push([`categories:${st}`]);
    }
    try {
        const res = await axios.get('https://api.modrinth.com/v2/search', {
            params: { query: query || '', limit, offset, facets: JSON.stringify(facets) },
            headers: { 'User-Agent': 'MinecraftPanel/1.0' },
            timeout: 10000
        });
        return {
            results: (res.data.hits || []).map(p => ({
                id: p.project_id,
                name: p.title,
                slug: p.slug,
                description: p.description,
                author: p.author,
                downloads: p.downloads,
                follows: p.follows,
                categories: p.categories || [],
                projectId: p.project_id,
                icon: p.icon_url || null,
                url: `https://modrinth.com/${meta.modrinthPath}/${p.slug}`,
                hasVersions: true
            })),
            totalHits: res.data.total_hits || 0
        };
    } catch (err) {
        console.error('[addons] Modrinth search error:', err.message);
        return { results: [], totalHits: 0, error: 'Search unavailable (Modrinth unreachable) — try again later.' };
    }
}

async function resolveModrinthAddonDownload(kind, projectId, server) {
    const meta = ADDON_KINDS[kind];
    const params = {};
    if (kind === 'modpacks' && server && server.version && /^\d+\.\d+/.test(server.version)) {
        params.game_versions = JSON.stringify([server.version]);
    }
    if (kind === 'mods' && server) {
        const st = String(server.server_type || '').toLowerCase();
        if (['fabric', 'forge', 'quilt', 'neoforge'].includes(st)) params.loaders = JSON.stringify([st]);
        if (server.version && /^\d+\.\d+\.\d+/.test(server.version)) params.game_versions = JSON.stringify([server.version]);
    }
    try {
        const res = await axios.get(`https://api.modrinth.com/v2/project/${encodeURIComponent(projectId)}/version`, {
            params: Object.keys(params).length ? params : undefined,
            headers: { 'User-Agent': 'MinecraftPanel/1.0' },
            timeout: 10000
        });
        const versions = Array.isArray(res.data) ? res.data : [];
        const pick = versions[0];
        if (!pick || !Array.isArray(pick.files) || !pick.files.length) return null;
        const file = kind === 'modpacks'
            ? (pick.files.find(f => /\.mrpack$/i.test(f.filename || '')) || pick.files.find(f => f.primary) || pick.files[0])
            : (pick.files.find(f => f.primary) || pick.files[0]);
        return { url: file.url, filename: file.filename, size: file.size, sha1: (file.hashes && file.hashes.sha1) || null, versionNumber: pick.version_number };
    } catch (err) {
        console.error('[addons] resolve download error:', err.message);
        return null;
    }
}

app.get('/servers/:id/addons/:kind', requireAuth, requirePermission('plugins'), addonKindOr404, async (req, res) => {
    const serverId = req.params.id;
    if (!await isAuthorized(req, serverId)) return res.status(403).send('Access denied');
    const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
    if (!server) return res.status(404).send('Server not found');
    const meta = ADDON_KINDS[req.addonKind];
    res.render('servers/addons_marketplace', await getTemplateVars(req, server, {
        kind: req.addonKind,
        meta,
        currentPage: 'plugins',
        activePage: 'plugins',
        title: `${meta.plural} — ${server.name}`
    }));
});

app.get('/servers/:id/addons/:kind/api', requireAuth, requirePermission('plugins'), addonKindOr404, async (req, res) => {
    const serverId = req.params.id;
    if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
    const server = await dbGet('SELECT server_type, version FROM servers WHERE id = ?', [serverId]);
    if (!server) return res.status(404).json({ error: 'Server not found' });
    const query = String(req.query.q || '').trim().slice(0, 100);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const data = await searchModrinthAddons(req.addonKind, query, page, 12, server);
    res.json(data);
});

app.get('/servers/:id/addons/:kind/installed', requireAuth, requirePermission('plugins'), addonKindOr404, async (req, res) => {
    const serverId = req.params.id;
    if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
    const server = await dbGet('SELECT node_id FROM servers WHERE id = ?', [serverId]);
    if (!server) return res.status(404).json({ error: 'Server not found' });
    try {
        if (req.addonKind === 'modpacks') return res.json({ addons: [], note: 'Modpack contents are merged into the server folder; there is no single list.' });
        const result = await remoteCommand(server.node_id, serverId, req.addonKind === 'mods' ? 'mod-list' : 'datapack-list', {}, 15000);
        res.json({ addons: (result.result && result.result.addons) || [] });
    } catch (err) {
        res.json({ addons: [], error: err.message });
    }
});

app.post('/servers/:id/addons/:kind/install', requireAuth, requirePermission('plugins'), addonKindOr404, async (req, res) => {
    const serverId = req.params.id;
    if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
    const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
    if (!server) return res.status(404).json({ error: 'Server not found' });
    const projectId = String((req.body || {}).projectId || '').trim();
    if (!projectId || !/^[A-Za-z0-9]{1,64}$/.test(projectId)) return res.status(400).json({ error: 'Invalid project id' });
    const dl = await resolveModrinthAddonDownload(req.addonKind, projectId, server);
    if (!dl || !dl.url || !dl.filename) {
        return res.status(502).json({ error: 'Could not resolve a download for that project (no compatible file for this server version/loader)' });
    }
    const action = req.addonKind === 'mods' ? 'mod-install' : (req.addonKind === 'modpacks' ? 'modpack-install' : 'datapack-install');
    await queueNodeAction(server.node_id, serverId, action, {
        url: dl.url,
        filename: dl.filename,
        name: dl.filename.replace(/\.(jar|zip|mrpack)$/i, ''),
        sha1: dl.sha1 || undefined
    });
    logAudit(req, 'addon.install', 'server', String(serverId), { kind: req.addonKind, projectId, filename: dl.filename });
    res.json({ success: true, message: `Install queued: ${dl.filename} — check the server console.` });
});

app.post('/servers/:id/addons/:kind/delete', requireAuth, requirePermission('plugins'), addonKindOr404, async (req, res) => {
    const serverId = req.params.id;
    if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
    const server = await dbGet('SELECT node_id FROM servers WHERE id = ?', [serverId]);
    if (!server) return res.status(404).json({ error: 'Server not found' });
    if (req.addonKind === 'modpacks') return res.status(400).json({ error: 'Modpacks cannot be uninstalled from here — remove the mods folder or reinstall the server.' });
    const filename = String((req.body || {}).filename || '').trim();
    const meta = ADDON_KINDS[req.addonKind];
    if (!filename || filename.includes('/') || filename.includes('\\') || !filename.toLowerCase().endsWith(meta.ext)) {
        return res.status(400).json({ error: 'Invalid filename' });
    }
    await queueNodeAction(server.node_id, serverId, 'file-delete', { path: `${meta.dir}/${filename}` });
    res.json({ success: true, message: 'Delete queued' });
});

// ================================================
// MCJARS ONE-CLICK VERSION SWITCH (MC servers + Minecraft eggs)
// Source of truth: https://mcjars.app — https://mcjars.app/api/v1/types (list),
// https://mcjars.app/api/v2/builds/{TYPE} (versions map). The jar is downloaded
// on the node via the 'install-jar' agent command (size-verified, old jar kept).
// ================================================
const MCJARS_BASE = 'https://mcjars.app';
const MCJARS_TO_BUILTIN = { VANILLA:'vanilla', PAPER:'paper', PURPUR:'purpur', SPIGOT:'spigot', FABRIC:'fabric', QUILT:'quilt', FORGE:'forge', NEOFORGE:'neoforge', VELOCITY:'velocity', BUNGEECORD:'bungeecord', WATERFALL:'waterfall', FOLIA:'folia', PUFFERFISH:'pufferfish', MOHIST:'mohist', ARCLIGHT:'arclight', LEAVES:'leaves', CANVAS:'canvas', SPONGE:'sponge' };
const MC_JAR_TYPES = new Set(['vanilla','paper','purpur','spigot','bukkit','fabric','forge','quilt','neoforge','mohist','catserver','velocity','bungeecord','waterfall','nukkit','arclight','sponge','leaves','canvas','folia','pufferfish']);

function isMinecraftJarServer(server) {
    if (!server) return false;
    const t = String(server.server_type || '').toLowerCase();
    if (MC_JAR_TYPES.has(t)) return true;
    try {
        const egg = server.egg_config ? JSON.parse(server.egg_config) : null;
        const hay = `${egg && egg.name || ''} ${egg && egg.image || ''}`;
        return /paper|spigot|purpur|fabric|forge|quilt|neoforge|velocity|bungeecord|waterfall|folia|pufferfish|minecraft|arclight|nukkit|sponge|canvas/i.test(hay);
    } catch { return false; }
}

const mcjarsCache = new Map();
async function mcjarsGet(pathname, ttlMs) {
    const hit = mcjarsCache.get(pathname);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    const res = await axios.get(MCJARS_BASE + pathname, {
        timeout: 15000,
        headers: { 'User-Agent': 'AegisPanel/' + (typeof NODE_PANEL_VERSION !== 'undefined' ? NODE_PANEL_VERSION : '1.0') }
    });
    mcjarsCache.set(pathname, { at: Date.now(), value: res.data });
    return res.data;
}

app.get('/servers/:id/mcjars/types', requireAuth, async (req, res) => {
    try {
        const types = await mcjarsGet('/api/v1/types', 60 * 60 * 1000);
        const list = Object.entries((types && types.types) || {}).map(([id, t]) => ({
            id, name: t.name || id, icon: t.icon || '', description: t.description || '', categories: t.categories || [], deprecated: !!t.deprecated
        })).sort((a, b) => a.name.localeCompare(b.name));
        res.json({ success: true, types: list });
    } catch (err) {
        console.error('[mcjars] types fetch failed:', err.message);
        res.status(502).json({ error: 'MCJars is unavailable right now — try again later' });
    }
});

app.get('/servers/:id/mcjars/versions', requireAuth, async (req, res) => {
    try {
        const type = String(req.query.type || '').toUpperCase().trim();
        if (!/^[A-Z0-9_]{2,20}$/.test(type)) return res.status(400).json({ error: 'Invalid type' });
        const includeSnapshots = req.query.snapshots === '1';
        const data = await mcjarsGet(`/api/v2/builds/${encodeURIComponent(type)}`, 5 * 60 * 1000);
        const builds = (data && data.builds) || {};
        let list = Object.entries(builds).map(([id, v]) => ({
            id,
            kind: String(v.type || 'RELEASE'),
            supported: v.supported !== false,
            java: v.java || null,
            build: (v.latest && v.latest.buildNumber) || null,
            size: (v.latest && v.latest.jarSize) || null,
            created: v.created || null
        })).filter(v => includeSnapshots || v.kind === 'RELEASE');
        list.sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')));
        res.json({ success: true, type, versions: list.slice(0, 100) });
    } catch (err) {
        console.error('[mcjars] versions fetch failed:', err.message);
        res.status(502).json({ error: 'MCJars is unavailable right now — try again later' });
    }
});

app.post('/servers/:id/mcjars/apply', requireAuth, requirePermission('settings'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        if (server.owner_id !== req.session.user.id && req.session.user.role !== 'admin') {
            return res.status(403).json({ error: 'Only the owner or an admin can switch versions' });
        }
        const type = String((req.body || {}).type || '').toUpperCase().trim();
        const version = String((req.body || {}).version || '').trim();
        if (!/^[A-Z0-9_]{2,20}$/.test(type)) return res.status(400).json({ error: 'Invalid server software type' });
        if (!/^[A-Za-z0-9._-]{1,40}$/.test(version)) return res.status(400).json({ error: 'Invalid version' });
        const createBackup = (req.body || {}).createBackup !== false && String((req.body || {}).createBackup) !== 'false';
        const filename = /^[A-Za-z0-9._-]{1,64}\.jar$/.test(String((req.body || {}).filename || '')) ? String(req.body.filename) : 'server.jar';

        // The version must exist in MCJars for this type — jarUrl is never client-supplied
        let builds;
        try {
            builds = (await mcjarsGet(`/api/v2/builds/${encodeURIComponent(type)}`, 5 * 60 * 1000))?.builds || {};
        } catch {
            return res.status(502).json({ error: 'MCJars is unavailable right now — try again later' });
        }
        const entry = builds[version];
        const latest = entry && entry.latest;
        if (!latest || !latest.jarUrl) return res.status(400).json({ error: `MCJars has no build of ${version} for ${type}` });
        try { new URL(latest.jarUrl); } catch { return res.status(400).json({ error: 'MCJars returned an invalid download URL' }); }

        // Queue order: stop (if needed) → backup → install-jar
        if (String(server.status || '').toLowerCase() !== 'stopped') {
            await queueNodeAction(server.node_id, serverId, 'stop', { force: false });
        }
        if (createBackup) {
            await queueNodeAction(server.node_id, serverId, 'backup-create', { name: `pre-mcjars-${type.toLowerCase()}-${version}` });
        }
        await queueNodeAction(server.node_id, serverId, 'install-jar', {
            url: latest.jarUrl,
            filename,
            size: Number(latest.jarSize) || 0,
            java: entry.java || null
        });

        // For built-in (non-egg) servers, keep the DB in sync with what runs
        const isEgg = !!server.egg_config;
        if (!isEgg) {
            const builtin = MCJARS_TO_BUILTIN[type];
            if (builtin) await dbRun('UPDATE servers SET server_type = ?, version = ? WHERE id = ?', [builtin, version, serverId]);
            else await dbRun('UPDATE servers SET version = ? WHERE id = ?', [version, serverId]);
        }
        logAudit(req, 'server.mcjars_switch', 'server', String(serverId), { type, version, createBackup, filename });
        res.json({ success: true, message: `Switch to ${type} ${version} queued${createBackup ? ' (backup runs first)' : ''}. Watch the console; the previous jar is kept as ${filename}.bak-<timestamp>.` });
    } catch (err) {
        console.error('MCJars apply error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ================================================
// NODE DIAGNOSTICS CONSOLE (admin) — allowlisted commands on remote nodes,
// executed by the agent ('node-exec'); results polled via /api/nodes/:id/commands/:commandId
// ================================================
const NODE_CONSOLE_COMMANDS = ['df', 'free', 'uptime', 'uname', 'node', 'ss', 'docker', 'ports', 'dmesg-tail'];

app.post('/admin/nodes/:id/console', requireAdmin, async (req, res) => {
    try {
        const nodeId = parseInt(req.params.id, 10);
        const command = String((req.body || {}).command || '').trim();
        if (!NODE_CONSOLE_COMMANDS.includes(command)) {
            return res.status(400).json({ error: `Command not allowlisted. Allowed: ${NODE_CONSOLE_COMMANDS.join(', ')}` });
        }
        const node = await dbGet('SELECT id, name FROM nodes WHERE id = ?', [nodeId]);
        if (!node) return res.status(404).json({ error: 'Node not found' });
        let commandId;
        try {
            commandId = await queueNodeAction(nodeId, null, 'node-exec', { command });
        } catch (err) {
            // Stale/offline nodes throw from queueNodeAction — surface as 503, not 500
            return res.status(503).json({ error: err.message });
        }
        logAudit(req, 'node.console_exec', 'node', String(nodeId), { command });
        res.json({ success: true, commandId });
    } catch (err) {
        console.error('Node console error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/auth/logout', async (req, res) => {
    const userId = req.session.user?.id;
    
    // Create logout notification before destroying session
    if (userId) {
        await createNotification(userId, 'Logout', `You logged out of your account`, 'info', {
            icon: 'sign-out-alt',
            type: 'account'
        });
    }
    
    req.session.destroy();
    res.redirect('/auth/login');
});
// ================================================
// MAIN ROUTES
// ================================================
app.get('/', (req, res) => {
    if (req.session.user) {
        res.redirect('/dashboard');
    } else {
        res.redirect('/auth/login');
    }
});
app.get('/dashboard', requireAuth, async (req, res) => {
    try {
      let servers = [];
 
      if (req.session.user.role === 'admin') {
        servers = await dbAll(`
          SELECT s.*, u.username AS owner_name, n.ip_address AS node_ip, n.ip_alias AS node_ip_alias
          FROM servers s
          LEFT JOIN users u ON s.owner_id = u.id
          LEFT JOIN nodes n ON s.node_id = n.id
          ORDER BY s.created_at DESC
        `);
      } else {
        // Get servers owned by user OR where user is a subuser
        servers = await dbAll(`
          SELECT DISTINCT s.*, u.username AS owner_name, n.ip_address AS node_ip, n.ip_alias AS node_ip_alias,
                 CASE WHEN s.owner_id = ? THEN 1 ELSE 0 END as is_owner
          FROM servers s
          LEFT JOIN users u ON s.owner_id = u.id
          LEFT JOIN nodes n ON s.node_id = n.id
          LEFT JOIN subusers su ON s.id = su.server_id
          WHERE s.owner_id = ? OR su.user_id = ?
          ORDER BY is_owner DESC, s.created_at DESC
        `, [req.session.user.id, req.session.user.id, req.session.user.id]);
      }
      
      // First paint uses the persisted DB status (honest last-known value).
      // The dashboard's socket.io live-stats stream joins every server on load
      // and pushes the real status per card within ~1s (and self-heals the DB on
      // mismatch), so resolving status here would only delay the render: it was a
      // sequential loop of remote calls, each waiting up to 3s on an unreachable
      // node — with many servers that stacked into a multi-second freeze.
 
      // ✅ ALWAYS define these so EJS never throws ReferenceError
      const onlinePlayersLocal = {};
      const messages = [];
 
      res.render('dashboard', await getTemplateVars(req, null, {
        servers,
        onlinePlayers: onlinePlayersLocal,
        messages,
        currentPage: 'dashboard',
        totalServers: servers.length,
        title: 'Dashboard'
      }));
 
    } catch (err) {
      console.error('Dashboard error:', err);
      res.status(500).render('error', await getTemplateVars(req, null, {
        message: 'Failed to load dashboard',
        status: 500,
        title: 'Error'
      }));
    }
  });

// ================================================
// ROUTES
// ================================================

// ================================================
// PROFILE ROUTES
// ================================================

// Configure multer for profile picture uploads
const profileStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadDir = path.join(__dirname, 'public/uploads/profiles');
        if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir, { recursive: true });
        }
        cb(null, uploadDir);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, 'profile-' + req.session.user.id + '-' + uniqueSuffix + path.extname(file.originalname));
    }
});

const profileUpload = multer({
    storage: profileStorage,
    limits: {
        fileSize: 10 * 1024 * 1024 // 10MB limit for profile pictures
    },
    fileFilter: function (req, file, cb) {
        const allowedTypes = /jpeg|jpg|png|gif|webp/;
        const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
        const mimetype = allowedTypes.test(file.mimetype);

        if (mimetype && extname) {
            return cb(null, true);
        } else {
            cb(new Error('Only image files are allowed!'));
        }
    }
});

// Profile page
app.get('/profile', requireAuth, async (req, res) => {
    try {
        // Get user with all profile data
        const user = await dbGet(`
            SELECT u.*, up.* 
            FROM users u 
            LEFT JOIN user_profiles up ON u.id = up.user_id 
            WHERE u.id = ?
        `, [req.session.user.id]);

        if (!user) {
            return res.redirect('/auth/login');
        }

        // Get notification category preferences
        const notifPrefs = await dbAll('SELECT category, enabled FROM notification_preferences WHERE user_id = ?', [req.session.user.id]);
        const notifCategories = {
            server_status: true,
            backups: true,
            subusers: true,
            announcements: true
        };
        if (Array.isArray(notifPrefs)) {
            notifPrefs.forEach(p => {
                notifCategories[p.category] = p.enabled === 1;
            });
        }

        // Get user statistics
        const stats = await getUserStats(req.session.user.id);
        
        res.render('profile/index', await getTemplateVars(req, null, {
            user: {
                ...user,
                theme_preference: user.theme_preference || 'dark',
                theme_primary_color: user.theme_primary_color || '#2d6a4f',
                theme_accent_color: user.theme_accent_color || '#40916c',
                language: user.language || 'en',
                timezone: user.timezone || 'UTC',
                email_notifications: user.email_notifications !== 0,
                push_notifications: user.push_notifications !== 0,
                security_notifications: user.security_notifications !== 0,
                notification_frequency: user.notification_frequency || 'immediate',
                quiet_hours_start: user.quiet_hours_start || null,
                quiet_hours_end: user.quiet_hours_end || null
            },
            notifCategories,
            stats,
            discordEnabled: discordEnabled(),
            discordLinked: !!user.discord_id,
            currentPage: 'profile',
            title: 'Profile Settings'
        }));
    } catch (error) {
        console.error('Profile page error:', error);
        res.status(500).render('error', await getTemplateVars(req, null, { 
            error: 'Failed to load profile',
            message: 'Failed to load profile',
            status: 500,
            title: 'Error'
        }));
    }
});

// Update profile
app.post('/profile/update', requireAuth, async (req, res) => {
    try {
        const userId = req.session.user.id;
        
        // Get current user data first
        const currentUser = await dbGet('SELECT * FROM users WHERE id = ?', [userId]);
        if (!currentUser) {
            return res.json({ success: false, error: 'User not found' });
        }
        
        const {
            display_name,
            email,
            bio,
            location,
            website,
            current_password,
            new_password,
            theme_preference,
            theme_primary_color,
            theme_accent_color,
            language,
            timezone,
            email_notifications,
            push_notifications,
            security_notifications,
            notification_frequency,
            two_factor_enabled,
            categories
        } = req.body;

        // Use current email if not provided
        const newEmail = email || currentUser.email;

        // Validate email format
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(newEmail)) {
            return res.json({ success: false, error: 'Invalid email format' });
        }

        // Check if email is already taken by another user
        if (email && newEmail !== currentUser.email) {
            const existingUser = await dbGet('SELECT id FROM users WHERE email = ? AND id != ?', [newEmail, userId]);
            if (existingUser) {
                return res.json({ success: false, error: 'Email is already taken' });
            }
        }

        // Handle password change
        let passwordUpdate = '';
        let updateParams = [];

        if (new_password && current_password) {
            // Verify current password
            if (!bcrypt.compareSync(current_password, currentUser.password)) {
                return res.json({ success: false, error: 'Current password is incorrect' });
            }

            // Validate new password strength
            if (new_password.length < 6) {
                return res.json({ success: false, error: 'New password must be at least 6 characters long' });
            }

            const hashedPassword = bcrypt.hashSync(new_password, 12);
            passwordUpdate = ', password = ?';
            updateParams.push(hashedPassword);
        }

        // Update users table only if email or password changed
        if ((email && newEmail !== currentUser.email) || passwordUpdate) {
            const userUpdateQuery = `
                UPDATE users 
                SET email = ?${passwordUpdate}
                WHERE id = ?
            `;
            updateParams.unshift(newEmail);
            updateParams.push(userId);

            await dbRun(userUpdateQuery, updateParams);
        }

        // Check if profile exists
        const existingProfile = await dbGet('SELECT * FROM user_profiles WHERE user_id = ?', [userId]);

        // Merge profile data safely preserving existing values when fields are not submitted
        const profileData = {
            display_name: (display_name !== undefined) ? display_name : (existingProfile ? existingProfile.display_name : null),
            bio: (bio !== undefined) ? bio : (existingProfile ? existingProfile.bio : null),
            location: (location !== undefined) ? location : (existingProfile ? existingProfile.location : null),
            website: (website !== undefined) ? website : (existingProfile ? existingProfile.website : null),
            theme_preference: (theme_preference !== undefined) ? theme_preference : (existingProfile ? existingProfile.theme_preference : 'dark'),
            theme_primary_color: (theme_primary_color !== undefined) ? theme_primary_color : (existingProfile ? existingProfile.theme_primary_color : '#2d6a4f'),
            theme_accent_color: (theme_accent_color !== undefined) ? theme_accent_color : (existingProfile ? existingProfile.theme_accent_color : '#40916c'),
            language: (language !== undefined) ? language : (existingProfile ? existingProfile.language : 'en'),
            timezone: (timezone !== undefined) ? timezone : (existingProfile ? existingProfile.timezone : 'UTC'),
            email_notifications: (email_notifications !== undefined) ? (email_notifications ? 1 : 0) : (existingProfile ? existingProfile.email_notifications : 1),
            push_notifications: (push_notifications !== undefined) ? (push_notifications ? 1 : 0) : (existingProfile ? existingProfile.push_notifications : 1),
            security_notifications: (security_notifications !== undefined) ? (security_notifications ? 1 : 0) : (existingProfile ? existingProfile.security_notifications : 1),
            notification_frequency: (notification_frequency !== undefined) ? notification_frequency : (existingProfile ? existingProfile.notification_frequency : 'immediate'),
            two_factor_enabled: (two_factor_enabled !== undefined) ? (two_factor_enabled ? 1 : 0) : (existingProfile ? existingProfile.two_factor_enabled : 0)
        };

        if (existingProfile) {
            // Update existing profile
            await dbRun(`
                UPDATE user_profiles 
                SET display_name = ?, bio = ?, location = ?, website = ?,
                    theme_preference = ?, theme_primary_color = ?, theme_accent_color = ?,
                    language = ?, timezone = ?, email_notifications = ?, 
                    push_notifications = ?, security_notifications = ?, notification_frequency = ?,
                    two_factor_enabled = ?, updated_at = datetime('now')
                WHERE user_id = ?
            `, [
                profileData.display_name, profileData.bio, profileData.location, profileData.website,
                profileData.theme_preference, profileData.theme_primary_color, profileData.theme_accent_color,
                profileData.language, profileData.timezone, profileData.email_notifications,
                profileData.push_notifications, profileData.security_notifications, profileData.notification_frequency,
                profileData.two_factor_enabled, userId
            ]);
        } else {
            // Insert new profile
            await dbRun(`
                INSERT INTO user_profiles (
                    user_id, display_name, bio, location, website,
                    theme_preference, theme_primary_color, theme_accent_color,
                    language, timezone, email_notifications, push_notifications, 
                    security_notifications, notification_frequency, two_factor_enabled, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
            `, [
                userId, profileData.display_name, profileData.bio, profileData.location, profileData.website,
                profileData.theme_preference, profileData.theme_primary_color, profileData.theme_accent_color,
                profileData.language, profileData.timezone, profileData.email_notifications,
                profileData.push_notifications, profileData.security_notifications, profileData.notification_frequency,
                profileData.two_factor_enabled
            ]);
        }

        // Update category preferences if provided
        if (categories && typeof categories === 'object') {
            for (const [cat, enabled] of Object.entries(categories)) {
                await dbRun(`
                    INSERT OR REPLACE INTO notification_preferences (user_id, category, enabled, updated_at)
                    VALUES (?, ?, ?, datetime('now'))
                `, [userId, cat, enabled ? 1 : 0]);
            }
        }

        // Update session data safely
        if (email) req.session.user.email = newEmail;
        if (display_name !== undefined) req.session.user.display_name = display_name;
        if (language) req.session.user.language = language;
        if (timezone) req.session.user.timezone = timezone;
        if (theme_preference) req.session.user.theme_preference = theme_preference;

        // Create notification for profile update
        await createNotification(
            userId,
            'Profile Updated',
            'Your profile settings have been successfully updated.',
            'success',
            { category: 'account' }
        );

        res.json({ success: true, message: 'Profile updated successfully' });

    } catch (error) {
        console.error('Profile update error:', error);
        res.json({ success: false, error: 'Failed to update profile' });
    }
});

// Dedicated route for updating preferences
app.post('/profile/preferences', requireAuth, async (req, res) => {
    try {
        const userId = req.session.user.id;
        const {
            theme_preference,
            language,
            timezone,
            email_notifications,
            push_notifications,
            security_notifications,
            notification_frequency,
            categories
        } = req.body;

        const existingProfile = await dbGet('SELECT * FROM user_profiles WHERE user_id = ?', [userId]);

        const profileData = {
            theme_preference: (theme_preference !== undefined) ? theme_preference : (existingProfile ? existingProfile.theme_preference : 'dark'),
            language: (language !== undefined) ? language : (existingProfile ? existingProfile.language : 'en'),
            timezone: (timezone !== undefined) ? timezone : (existingProfile ? existingProfile.timezone : 'UTC'),
            email_notifications: (email_notifications !== undefined) ? (email_notifications ? 1 : 0) : (existingProfile ? existingProfile.email_notifications : 1),
            push_notifications: (push_notifications !== undefined) ? (push_notifications ? 1 : 0) : (existingProfile ? existingProfile.push_notifications : 1),
            security_notifications: (security_notifications !== undefined) ? (security_notifications ? 1 : 0) : (existingProfile ? existingProfile.security_notifications : 1),
            notification_frequency: (notification_frequency !== undefined) ? notification_frequency : (existingProfile ? existingProfile.notification_frequency : 'immediate')
        };

        if (existingProfile) {
            await dbRun(`
                UPDATE user_profiles 
                SET theme_preference = ?, language = ?, timezone = ?,
                    email_notifications = ?, push_notifications = ?, security_notifications = ?,
                    notification_frequency = ?, updated_at = datetime('now')
                WHERE user_id = ?
            `, [
                profileData.theme_preference, profileData.language, profileData.timezone,
                profileData.email_notifications, profileData.push_notifications, profileData.security_notifications,
                profileData.notification_frequency, userId
            ]);
        } else {
            await dbRun(`
                INSERT INTO user_profiles (
                    user_id, theme_preference, language, timezone,
                    email_notifications, push_notifications, security_notifications,
                    notification_frequency, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
            `, [
                userId, profileData.theme_preference, profileData.language, profileData.timezone,
                profileData.email_notifications, profileData.push_notifications, profileData.security_notifications,
                profileData.notification_frequency
            ]);
        }

        // Update category preferences if provided
        if (categories && typeof categories === 'object') {
            for (const [cat, enabled] of Object.entries(categories)) {
                await dbRun(`
                    INSERT OR REPLACE INTO notification_preferences (user_id, category, enabled, updated_at)
                    VALUES (?, ?, ?, datetime('now'))
                `, [userId, cat, enabled ? 1 : 0]);
            }
        }

        if (language) req.session.user.language = language;
        if (timezone) req.session.user.timezone = timezone;
        if (theme_preference) req.session.user.theme_preference = theme_preference;

        await createNotification(
            userId,
            'Preferences Saved',
            'Your application preferences and notification settings have been updated.',
            'success',
            { category: 'account' }
        );

        res.json({ success: true, message: 'Preferences saved successfully' });
    } catch (error) {
        console.error('Preferences update error:', error);
        res.json({ success: false, error: 'Failed to save preferences' });
    }
});

// Upload profile picture
app.post('/profile/upload-picture', requireAuth, profileUpload.single('profile_picture'), async (req, res) => {
    try {
        if (!req.file) {
            return res.json({ success: false, error: 'No file uploaded' });
        }

        const userId = req.session.user.id;
        const profilePicturePath = `/uploads/profiles/${req.file.filename}`;

        // Get old profile picture to delete it
        const oldProfile = await dbGet('SELECT profile_picture FROM user_profiles WHERE user_id = ?', [userId]);
        
        // Update profile picture in database
        const existingProfile = await dbGet('SELECT user_id FROM user_profiles WHERE user_id = ?', [userId]);
        
        if (existingProfile) {
            await dbRun('UPDATE user_profiles SET profile_picture = ?, updated_at = datetime(\'now\') WHERE user_id = ?', 
                [profilePicturePath, userId]);
        } else {
            await dbRun(`
                INSERT INTO user_profiles (user_id, profile_picture, created_at, updated_at) 
                VALUES (?, ?, datetime('now'), datetime('now'))
            `, [userId, profilePicturePath]);
        }

        // Delete old profile picture file
        if (oldProfile && oldProfile.profile_picture && oldProfile.profile_picture !== profilePicturePath) {
            const oldFilePath = path.join(__dirname, 'public', oldProfile.profile_picture);
            if (fs.existsSync(oldFilePath)) {
                fs.unlinkSync(oldFilePath);
            }
        }

        // Create notification
        await createNotification(
            userId,
            'Profile Picture Updated',
            'Your profile picture has been successfully updated.',
            'success',
            { category: 'account' }
        );

        res.json({ 
            success: true, 
            message: 'Profile picture updated successfully',
            profile_picture: profilePicturePath
        });

    } catch (error) {
        console.error('Profile picture upload error:', error);
        res.json({ success: false, error: 'Failed to upload profile picture' });
    }
});

// Delete profile picture
app.delete('/profile/delete-picture', requireAuth, async (req, res) => {
    try {
        const userId = req.session.user.id;

        // Get current profile picture
        const profile = await dbGet('SELECT profile_picture FROM user_profiles WHERE user_id = ?', [userId]);
        
        if (profile && profile.profile_picture) {
            // Delete file
            const filePath = path.join(__dirname, 'public', profile.profile_picture);
            if (fs.existsSync(filePath)) {
                fs.unlinkSync(filePath);
            }

            // Update database
            await dbRun('UPDATE user_profiles SET profile_picture = NULL, updated_at = datetime(\'now\') WHERE user_id = ?', [userId]);

            // Create notification
            await createNotification(
                userId,
                'Profile Picture Removed',
                'Your profile picture has been removed.',
                'info',
                { category: 'account' }
            );
        }

        res.json({ success: true, message: 'Profile picture deleted successfully' });

    } catch (error) {
        console.error('Profile picture delete error:', error);
        res.json({ success: false, error: 'Failed to delete profile picture' });
    }
});

// Get user activity log
app.get('/profile/activity', requireAuth, async (req, res) => {
    try {
        const userId = req.session.user.id;
        const page = parseInt(req.query.page) || 1;
        const limit = 20;
        const offset = (page - 1) * limit;

        const activities = await dbAll(`
            SELECT * FROM user_activity 
            WHERE user_id = ? 
            ORDER BY created_at DESC 
            LIMIT ? OFFSET ?
        `, [userId, limit, offset]);

        const totalCount = await dbGet('SELECT COUNT(*) as count FROM user_activity WHERE user_id = ?', [userId]);

        res.json({
            success: true,
            activities,
            pagination: {
                page,
                limit,
                total: totalCount.count,
                pages: Math.ceil(totalCount.count / limit)
            }
        });

    } catch (error) {
        console.error('Activity log error:', error);
        res.json({ success: false, error: 'Failed to load activity log' });
    }
});

// ================================================
// NOTIFICATIONS ROUTES
// ================================================

// Notifications page
app.get('/notifications', requireAuth, async (req, res) => {
    try {
        const userId = req.session.user.id;
        const page = parseInt(req.query.page) || 1;
        const limit = 20;
        const filter = req.query.filter || 'all'; // all, unread, read
        const category = req.query.category || 'all'; // all, system, account, server, security

        // Get notifications with pagination
        const notifications = await getNotificationsPaginated(userId, page, limit, filter, category);
        const unreadCount = await getUnreadNotificationCount(userId);
        const stats = await getNotificationStats(userId);

        res.render('notifications/index', await getTemplateVars(req, null, {
            notifications: notifications.data,
            pagination: notifications.pagination,
            unreadCount,
            stats,
            currentFilter: filter,
            currentCategory: category,
            currentPage: 'notifications',
            title: 'Notifications'
        }));

    } catch (error) {
        console.error('Notifications page error:', error);
        res.status(500).render('error', await getTemplateVars(req, null, { 
            error: 'Failed to load notifications',
            message: 'Failed to load notifications',
            status: 500,
            title: 'Error'
        }));
    }
});

// Get notifications API (for AJAX)
app.get('/notifications/api', requireAuth, async (req, res) => {
    try {
        const userId = req.session.user.id;
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 20;
        const filter = req.query.filter || 'all';
        const category = req.query.category || 'all';

        const notifications = await getNotificationsPaginated(userId, page, limit, filter, category);
        const unreadCount = await getUnreadNotificationCount(userId);

        res.json({
            success: true,
            notifications: notifications.data,
            pagination: notifications.pagination,
            unreadCount
        });

    } catch (error) {
        console.error('Notifications API error:', error);
        res.json({ success: false, error: 'Failed to load notifications' });
    }
});

// Mark notification as read
app.post('/notifications/:id/read', requireAuth, async (req, res) => {
    try {
        const notificationId = req.params.id;
        const userId = req.session.user.id;

        const result = await markNotificationAsRead(notificationId, userId);
        
        if (result) {
            res.json({ success: true, message: 'Notification marked as read' });
        } else {
            res.json({ success: false, error: 'Notification not found or access denied' });
        }

    } catch (error) {
        console.error('Mark notification read error:', error);
        res.json({ success: false, error: 'Failed to mark notification as read' });
    }
});

// Mark all notifications as read
app.post('/notifications/mark-all-read', requireAuth, async (req, res) => {
    try {
        const userId = req.session.user.id;
        const category = req.body.category || null;

        await markAllNotificationsAsRead(userId, category);

        res.json({ success: true, message: 'All notifications marked as read' });

    } catch (error) {
        console.error('Mark all notifications read error:', error);
        res.json({ success: false, error: 'Failed to mark all notifications as read' });
    }
});

// Clear all notifications
app.delete('/notifications/clear-all', requireAuth, async (req, res) => {
    try {
        const userId = req.session.user.id;
        const category = req.body.category || null;

        await clearAllNotifications(userId, category);

        res.json({ success: true, message: 'All notifications cleared' });

    } catch (error) {
        console.error('Clear all notifications error:', error);
        res.json({ success: false, error: 'Failed to clear all notifications' });
    }
});

// Delete specific notification
app.delete('/notifications/:id', requireAuth, async (req, res) => {
    try {
        const notificationId = req.params.id;
        const userId = req.session.user.id;

        // Verify notification belongs to user
        const notification = await dbGet('SELECT id FROM notifications WHERE id = ? AND user_id = ?', [notificationId, userId]);
        
        if (!notification) {
            return res.json({ success: false, error: 'Notification not found or access denied' });
        }

        await dbRun('DELETE FROM notifications WHERE id = ? AND user_id = ?', [notificationId, userId]);

        res.json({ success: true, message: 'Notification deleted' });

    } catch (error) {
        console.error('Delete notification error:', error);
        res.json({ success: false, error: 'Failed to delete notification' });
    }
});

// Get notification settings
app.get('/notifications/settings', requireAuth, async (req, res) => {
    try {
        const userId = req.session.user.id;

        const settings = await dbGet(`
            SELECT email_notifications, push_notifications, security_notifications,
                   notification_frequency, quiet_hours_start, quiet_hours_end
            FROM user_profiles 
            WHERE user_id = ?
        `, [userId]);

        res.render('notifications/settings', await getTemplateVars(req, null, {
            settings: settings || {
                email_notifications: 1,
                push_notifications: 1,
                security_notifications: 1,
                notification_frequency: 'immediate',
                quiet_hours_start: null,
                quiet_hours_end: null
            },
            currentPage: 'notification-settings',
            title: 'Notification Settings'
        }));

    } catch (error) {
        console.error('Notification settings error:', error);
        res.status(500).render('error', await getTemplateVars(req, null, { 
            error: 'Failed to load notification settings',
            message: 'Failed to load notification settings',
            status: 500,
            title: 'Error'
        }));
    }
});

// Update notification settings
app.post('/notifications/settings', requireAuth, async (req, res) => {
    try {
        const userId = req.session.user.id;
        const {
            email_notifications,
            push_notifications,
            security_notifications,
            notification_frequency,
            quiet_hours_start,
            quiet_hours_end,
            categories
        } = req.body;

        // Check if profile exists
        const existingProfile = await dbGet('SELECT user_id FROM user_profiles WHERE user_id = ?', [userId]);

        const settingsData = {
            email_notifications: email_notifications ? 1 : 0,
            push_notifications: push_notifications ? 1 : 0,
            security_notifications: security_notifications ? 1 : 0,
            notification_frequency: notification_frequency || 'immediate',
            quiet_hours_start: quiet_hours_start || null,
            quiet_hours_end: quiet_hours_end || null
        };

        if (existingProfile) {
            await dbRun(`
                UPDATE user_profiles 
                SET email_notifications = ?, push_notifications = ?, security_notifications = ?,
                    notification_frequency = ?, quiet_hours_start = ?, quiet_hours_end = ?,
                    updated_at = datetime('now')
                WHERE user_id = ?
            `, [
                settingsData.email_notifications, settingsData.push_notifications, settingsData.security_notifications,
                settingsData.notification_frequency, settingsData.quiet_hours_start, settingsData.quiet_hours_end,
                userId
            ]);
        } else {
            await dbRun(`
                INSERT INTO user_profiles (
                    user_id, email_notifications, push_notifications, security_notifications,
                    notification_frequency, quiet_hours_start, quiet_hours_end, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
            `, [
                userId, settingsData.email_notifications, settingsData.push_notifications, settingsData.security_notifications,
                settingsData.notification_frequency, settingsData.quiet_hours_start, settingsData.quiet_hours_end
            ]);
        }

        // Update category preferences if provided
        if (categories && typeof categories === 'object') {
            for (const [category, enabled] of Object.entries(categories)) {
                await dbRun(`
                    INSERT OR REPLACE INTO notification_preferences (user_id, category, enabled, updated_at)
                    VALUES (?, ?, ?, datetime('now'))
                `, [userId, category, enabled ? 1 : 0]);
            }
        }

        // Create notification for settings update
        await createNotification(
            userId,
            'Notification Settings Updated',
            'Your notification preferences have been successfully updated.',
            'success',
            { category: 'account' }
        );

        res.json({ success: true, message: 'Notification settings updated successfully' });

    } catch (error) {
        console.error('Update notification settings error:', error);
        res.json({ success: false, error: 'Failed to update notification settings' });
    }
});

// Test notification (for testing purposes)
app.post('/notifications/test', requireAuth, async (req, res) => {
    try {
        const userId = req.session.user.id;
        const { type, title, message } = req.body;

        await createNotification(
            userId,
            title || 'Test Notification',
            message || 'This is a test notification to verify your notification system is working correctly.',
            type || 'info',
            { category: 'system', test: true }
        );

        res.json({ success: true, message: 'Test notification sent' });

    } catch (error) {
        console.error('Test notification error:', error);
        res.json({ success: false, error: 'Failed to send test notification' });
    }
});

// Admin audit log: single choke point for who-did-what across the panel.
// Never throws — auditing must not break the action being audited.
// Discord webhook endpoints only accept { content | embeds | components … } —
// the generic { event, ts, data } envelope is rejected with HTTP 400. Detect
// Discord URLs and deliver a rich-embed message instead. The HMAC signature,
// when a secret is set, is computed over the exact body being sent.
function isDiscordWebhookUrl(url) {
    try {
        const u = new URL(String(url || ''));
        const host = u.hostname.toLowerCase();
        const discordHost = host === 'discord.com' || host === 'discordapp.com' ||
            host.endsWith('.discord.com') || host.endsWith('.discordapp.com');
        return discordHost && /^\/api\/webhooks\/\d+\/[^/]+/.test(u.pathname);
    } catch { return false; }
}

function buildDiscordBody(eventName, parsedPayload) {
    const ts = (parsedPayload && parsedPayload.ts) || new Date().toISOString();
    const data = (parsedPayload && parsedPayload.data && typeof parsedPayload.data === 'object') ? parsedPayload.data : {};
    let description = Object.entries(data).map(([k, v]) => {
        let val = v == null ? String(v) : (typeof v === 'object' ? JSON.stringify(v) : String(v));
        if (val.length > 400) val = val.slice(0, 400) + '…';
        return `**${k}:** ${val}`;
    }).join('\n').slice(0, 4000);
    if (!description) description = 'No details were provided.';
    return {
        username: 'AegisPanel',
        embeds: [{
            title: String(eventName || 'aegispanel.event').slice(0, 256),
            description,
            color: 0x5865F2, // Discord blurple
            timestamp: ts,
            footer: { text: 'AegisPanel · audit webhook' }
        }]
    };
}

// Pull a short human-readable detail out of an endpoint's error response
// body — Discord answers with JSON like { "message": "…", "code": 50006 } —
// so the status column shows the real reason instead of a bare "HTTP 400".
function webhookResponseDetail(data) {
    if (data == null) return '';
    let d = data;
    if (typeof d === 'string') {
        try { d = JSON.parse(d); } catch { return d.slice(0, 200); }
    }
    if (typeof d !== 'object') return String(d).slice(0, 200);
    const msg = d.message || d.error || d.error_description || JSON.stringify(d);
    return String(msg).slice(0, 200);
}

// Fire admin webhooks for an event — opt-in delivery, never blocks the caller,
// endpoint failures are recorded on the row for the /admin/webhooks UI.
async function deliverWebhook(ep, eventName, payload) {
    let bodyToSend = String(payload || '{}');
    if (isDiscordWebhookUrl(ep.url)) {
        try { bodyToSend = JSON.stringify(buildDiscordBody(eventName, JSON.parse(payload))); }
        catch { bodyToSend = JSON.stringify(buildDiscordBody(eventName, null)); }
    }
    const headers = {
        'User-Agent': 'AegisPanel-Webhook/1.0',
        'Content-Type': 'application/json',
        'X-AegisPanel-Event': eventName
    };
    if (ep.secret) {
        headers['X-AegisPanel-Signature'] = 'sha256=' + crypto.createHmac('sha256', String(ep.secret)).update(bodyToSend).digest('hex');
    }
    try {
        const res = await axios.post(ep.url, bodyToSend, { timeout: 8000, maxRedirects: 3, headers, validateStatus: () => true });
        const ok = res.status >= 200 && res.status < 300;
        const detail = ok ? '' : webhookResponseDetail(res.data);
        await dbRun('UPDATE webhook_endpoints SET last_status=?, last_error=?, last_fired_at=? WHERE id=?',
            [ok ? 'ok' : 'error', ok ? null : `HTTP ${res.status}${detail ? ' — ' + detail : ''}`.slice(0, 300), new Date().toISOString(), ep.id]);
        return ok;
    } catch (err) {
        await dbRun('UPDATE webhook_endpoints SET last_status=?, last_error=?, last_fired_at=? WHERE id=?',
            ['error', String(err.message || err).slice(0, 300), new Date().toISOString(), ep.id]).catch(() => {});
        return false;
    }
}

async function fireWebhooks(event, data = {}) {
    let endpoints = [];
    try {
        endpoints = await dbAll("SELECT * FROM webhook_endpoints WHERE enabled = 1");
    } catch (err) {
        console.error('[webhooks] could not load endpoints:', err.message);
        return;
    }
    const eventName = String(event || '').slice(0, 80);
    const payload = JSON.stringify({ event: eventName, ts: new Date().toISOString(), data });
    for (const ep of endpoints) {
        let events = ['*'];
        try { const parsed = JSON.parse(ep.events || '["*"]'); if (Array.isArray(parsed) && parsed.length) events = parsed.map(String); } catch { events = ['*']; }
        if (!events.includes('*') && !events.includes(eventName)) continue;
        if (!/^https?:\/\//i.test(String(ep.url || ''))) {
            await dbRun('UPDATE webhook_endpoints SET last_status=?, last_error=?, last_fired_at=? WHERE id=?',
                ['error', 'URL must start with http:// or https://', new Date().toISOString(), ep.id]).catch(() => {});
            continue;
        }
        await deliverWebhook(ep, eventName, payload);
    }
}

// ================================================
// OUTBOUND MAIL (SMTP)
// Configured in Admin → Settings → System → SMTP. Disabled by default;
// every hook (node-offline, backup-failure, renewal reminders) degrades to
// a no-op log line when SMTP is not configured.
// ================================================
function getSmtpConfig() {
    const c = globalSettings.smtpConfig;
    if (!c || typeof c !== 'object') return null;
    const port = parseInt(c.port, 10);
    return {
        enabled: c.enabled === true,
        host: String(c.host || '').trim(),
        port: Number.isFinite(port) && port > 0 && port <= 65535 ? port : 587,
        secure: c.secure === true,
        user: String(c.user || '').trim(),
        pass: String(c.pass || ''),
        from: String(c.from || '').trim(),
        fromName: String(c.fromName || 'AegisPanel').trim().slice(0, 80) || 'AegisPanel'
    };
}

function smtpReady() {
    const c = getSmtpConfig();
    return !!(c && c.enabled && c.host && c.from);
}

// Send one message. Never throws — mail failures must not break the caller.
async function sendMail({ to, subject, text, html }) {
    if (!smtpReady()) return { ok: false, error: 'SMTP is disabled or incomplete — configure it in Admin → Settings → System → SMTP.' };
    if (!to) return { ok: false, error: 'No recipients.' };
    try {
        const c = getSmtpConfig();
        const nodemailer = require('nodemailer');
        const transport = nodemailer.createTransport({
            host: c.host,
            port: c.port,
            secure: c.secure,
            auth: c.user ? { user: c.user, pass: c.pass } : undefined,
            connectionTimeout: 10000,
            greetingTimeout: 8000,
            socketTimeout: 15000
        });
        const info = await transport.sendMail({
            from: `"${String(c.fromName).replace(/["\\]/g, '')}" <${c.from}>`,
            to,
            subject: String(subject || '').slice(0, 200),
            text: text ? String(text) : undefined,
            html: html ? String(html) : undefined
        });
        return { ok: true, id: info.messageId || null };
    } catch (err) {
        console.error('[smtp] send failed:', err.message);
        return { ok: false, error: String(err.message || err).slice(0, 300) };
    }
}

async function adminEmails() {
    try {
        const rows = await dbAll("SELECT email FROM users WHERE role = 'admin' AND status = 'active' AND email IS NOT NULL AND email != ''");
        return rows.map(r => String(r.email)).filter(Boolean);
    } catch { return []; }
}

// Fire-and-forget mail to every active admin. Returns the sendMail result.
async function emailAdmins(subject, text, html) {
    const to = await adminEmails();
    if (!to.length) { console.log('[smtp] no admin recipients configured — skipping admin mail'); return { ok: false, error: 'no admin recipients' }; }
    return sendMail({ to: to.join(','), subject, text, html });
}

// ================================================
// DDoS PROTECTION INTEGRATION (opt-in, default OFF)
// The arming decision is a boot-time snapshot (DDOS_ARMED) — enabling it in
// Admin → Settings → System requires a panel restart to take effect. The
// provider is a generic signed webhook: point it at your shield provider
// (e.g. via n8n → Path.net / TCPShield / OVH game-shield, or your own
// automation). Per-server toggles fire it with HMAC-SHA256 signatures over
// the JSON body, same scheme as the admin webhooks.
// ================================================
function getDdosConfig() {
    const c = globalSettings.ddosConfig;
    if (!c || typeof c !== 'object') return { enabled: false, provider: 'webhook', webhookUrl: '', webhookSecret: '', notes: '' };
    return {
        enabled: c.enabled === true,
        provider: String(c.provider || 'webhook'),
        webhookUrl: String(c.webhookUrl || '').trim(),
        webhookSecret: String(c.webhookSecret || ''),
        notes: String(c.notes || '')
    };
}

function computeDdosArmed(cfg) {
    if (!cfg || typeof cfg !== 'object') return false;
    return cfg.enabled === true && /^https?:\/\//i.test(String(cfg.webhookUrl || ''));
}

// Fire the protection provider for one server. Never throws.
async function fireDdosWebhook(action, server) {
    if (!DDOS_ARMED) return { sent: false, reason: 'ddos-not-armed' };
    const cfg = getDdosConfig();
    const payload = JSON.stringify({
        action, // ddos.protect | ddos.unprotect
        ts: new Date().toISOString(),
        server: {
            id: server.id,
            name: server.name,
            node_id: server.node_id != null ? server.node_id : null,
            port: server.port != null ? server.port : null,
            server_ip: server.server_ip || '',
            ip_alias: server.ip_alias || ''
        }
    });
    const headers = {
        'User-Agent': 'AegisPanel-DDoS/1.0',
        'Content-Type': 'application/json',
        'X-AegisPanel-Event': action
    };
    if (cfg.webhookSecret) {
        headers['X-AegisPanel-Signature'] = 'sha256=' + crypto.createHmac('sha256', String(cfg.webhookSecret)).update(payload).digest('hex');
    }
    try {
        const res = await axios.post(cfg.webhookUrl, payload, { timeout: 8000, maxRedirects: 2, headers, validateStatus: () => true });
        const ok = res.status >= 200 && res.status < 300;
        if (!ok) {
            console.error(`[ddos] provider webhook ${action} responded HTTP ${res.status}`);
            logAudit(null, 'ddos.webhook_failed', 'server', String(server.id), { action, status: res.status });
            return { sent: false, reason: `HTTP ${res.status}` };
        }
        logAudit(null, ok ? action : 'ddos.webhook_failed', 'server', String(server.id), { action, status: res.status });
        return { sent: true };
    } catch (err) {
        console.error(`[ddos] provider webhook ${action} failed:`, err.message);
        logAudit(null, 'ddos.webhook_failed', 'server', String(server.id), { action, error: String(err.message || err).slice(0, 300) });
        return { sent: false, reason: String(err.message || err).slice(0, 200) };
    }
}

function logAudit(req, action, entityType = null, entityId = null, details = {}) {
    try {
        const u = (req && req.session && req.session.user) || {};
        const actorId = u.id || null;
        const actorName = u.username || null;
        let detailStr = null;
        try { detailStr = JSON.stringify(details || {}); } catch { detailStr = String(details); }
        dbRun('INSERT INTO admin_audit_log(actor_user_id, actor_name, action, entity_type, entity_id, details) VALUES(?,?,?,?,?,?)',
            [actorId, actorName, String(action).slice(0, 80), entityType == null ? null : String(entityType).slice(0, 40), entityId == null ? null : String(entityId).slice(0, 40), (detailStr || '{}').slice(0, 2000)])
            .catch(err => console.error('[audit] failed to log', action, err.message));
        // Broadcast the audited event — webhook consumers get the same stream
        fireWebhooks(String(action), { entity_type: entityType || null, entity_id: entityId == null ? null : String(entityId), ...(details && typeof details === 'object' ? details : {}) });
    } catch (err) {
        console.error('[audit] failed to log', action, err.message);
    }
}

// ================================================
// OFFSITE BACKUP STORAGE (S3-compatible incl. Backblaze B2)
// Panel-side copy of backup archives created on remote nodes. Runs after
// the backup completes; failures never block or alter the backup itself.
// Credentials are stored as plain text in panel_settings (admin-only UI).
// ================================================
function getBackupStorageConfig() {
    const c = globalSettings.backupStorageConfig;
    if (!c || typeof c !== 'object') return null;
    const endpoint = String(c.endpoint || '').trim().replace(/\/+$/, '');
    let prefix = String(c.prefix || 'aegispanel-backups/').trim().replace(/^\/+/, '');
    if (prefix && !prefix.endsWith('/')) prefix += '/';
    return {
        enabled: c.enabled === true,
        endpoint,
        region: String(c.region || 'us-east-1').trim() || 'us-east-1',
        bucket: String(c.bucket || '').trim(),
        prefix,
        accessKeyId: String(c.accessKeyId || ''),
        secretAccessKey: String(c.secretAccessKey || ''),
        pathStyle: c.pathStyle !== false
    };
}
function validateBackupStorageConfig(cfg) {
    if (!cfg.endpoint) return 'Endpoint is required (e.g. https://s3.us-west-004.backblazeb2.com)';
    let u;
    try { u = new URL(cfg.endpoint); } catch { return 'Endpoint is not a valid URL'; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return 'Endpoint must be http(s)';
    if (!cfg.bucket) return 'Bucket is required';
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(cfg.bucket)) return 'Bucket name looks invalid';
    if (!String(cfg.region).trim()) return 'Region is required';
    if (cfg.enabled) {
        if (!cfg.accessKeyId || !cfg.secretAccessKey) return 'Access key and secret are required when enabled';
    }
    return null;
}
// AWS SigV4 escaping: encode each segment, keep slashes, encode the 6 extra chars
function s3UriEncode(p) {
    return String(p).split('/').map(seg =>
        encodeURIComponent(seg).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    ).join('/');
}
function s3Sha256Hex(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
async function s3Sha256File(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(filePath);
        stream.on('data', d => hash.update(d));
        stream.on('error', reject);
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}
async function s3SignedRequest(cfg, method, key, opts = {}) {
    const { buffer, filePath, contentType, timeoutMs } = opts;
    let payloadHash, data, length;
    if (filePath) {
        payloadHash = await s3Sha256File(filePath);
        length = (await fs.promises.stat(filePath)).size;
        data = fs.createReadStream(filePath);
    } else {
        const buf = buffer == null ? Buffer.alloc(0) : buffer;
        payloadHash = s3Sha256Hex(buf);
        data = buf;
        length = buf.length;
    }
    const url = new URL(cfg.endpoint);
    const host = cfg.pathStyle ? url.host : `${cfg.bucket}.${url.host}`;
    const canonicalUri = s3UriEncode((cfg.pathStyle ? `/${cfg.bucket}/${key}` : `/${key}`));
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
    const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
    const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
    const canonicalRequest = [method, canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${s3Sha256Hex(Buffer.from(canonicalRequest))}`;
    const kDate = crypto.createHmac('sha256', `AWS4${cfg.secretAccessKey}`).update(dateStamp).digest();
    const kRegion = crypto.createHmac('sha256', kDate).update(cfg.region).digest();
    const kService = crypto.createHmac('sha256', kRegion).update('s3').digest();
    const kSigning = crypto.createHmac('sha256', kService).update('aws4_request').digest();
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
    const authorization = `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    const resp = await axios({
        method,
        url: `${url.protocol}//${host}${canonicalUri}`,
        headers: {
            'Authorization': authorization,
            'x-amz-date': amzDate,
            'x-amz-content-sha256': payloadHash,
            'Content-Type': contentType || 'application/octet-stream',
            'Content-Length': length
        },
        data,
        maxRedirects: 0,
        timeout: Number(timeoutMs || 900000),
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        validateStatus: () => true
    });
    if (resp.status >= 200 && resp.status < 300) return { ok: true, status: resp.status };
    const body = typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data || '');
    throw new Error(`S3 ${method} ${key} failed: HTTP ${resp.status} — ${String(body).slice(0, 300)}`);
}
// Fire-and-forget from the backup-create result hook. Throws on failure —
// the caller logs and audits; the backup itself is never affected.
async function offsiteBackupCopy(nodeId, serverId, fileName) {
    const cfg = getBackupStorageConfig();
    if (!cfg || !cfg.enabled) return { skipped: 'disabled' };
    const cfgError = validateBackupStorageConfig(cfg);
    if (cfgError) throw new Error(cfgError);
    const safeName = path.basename(String(fileName || ''));
    if (!safeName) throw new Error('Backup file name missing from node result');
    const key = `${cfg.prefix}server-${serverId}/${safeName}`;
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'aegispanel-offsite-'));
    const tmpPath = path.join(tmpDir, `backup-${safeName}`);
    try {
        // 1) Pull the archive from the node to a temp file (bounded memory).
        const node = await getNodeRecord(nodeId);
        let pulled = false;
        try {
            await pullBackupToTemp(node, serverId, safeName, tmpDir, tmpPath);
            pulled = true;
        } catch (err) {
            console.error('[backup-storage] direct node download failed, trying file-download fallback:', err.message);
        }
        if (!pulled) {
            const cmd = await remoteCommand(nodeId, serverId, 'file-download', { path: `/backups/${safeName}` }, 600000);
            if (!cmd || cmd.status !== 'completed' || !cmd.result) throw new Error('Could not download the backup from the node');
            const buf = Buffer.from(cmd.result.base64 || cmd.result, 'base64');
            await fs.promises.writeFile(tmpPath, buf);
        }
        // 2) PUT to S3/B2
        await s3SignedRequest(cfg, 'PUT', key, { filePath: tmpPath, contentType: 'application/zip' });
        logAudit(null, 'backup.offsite_copy', 'server', String(serverId), { fileName: safeName, storageKey: key });
        return { ok: true, key };
    } finally {
        fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
}

// Quick TCP reachability probe — a node that accepts connections but is slow
// is fine; a node that drops packets must fail fast instead of hanging the
// whole transfer to the 15-minute axios timeout.
function tcpProbe(host, port, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
        const sock = net.connect({ host, port: Number(port) });
        let done = false;
        const finish = (err) => { if (done) return; done = true; sock.destroy(); err ? reject(err) : resolve(); };
        sock.once('connect', () => finish(null));
        sock.once('error', (e) => finish(new Error(`TCP probe to ${host}:${port} failed: ${e.message}`)));
        sock.setTimeout(timeoutMs, () => finish(new Error(`TCP probe to ${host}:${port} timed out after ${timeoutMs}ms — is the daemon reachable?`)));
    });
}

// Stream a node's backup archive into a local temp file. Throws on any failure.
async function pullBackupToTemp(node, serverId, safeName, tmpDir, tmpPath) {
    await tcpProbe(node.ip_address, node.daemon_port, 5000);
    const dest = tmpPath || path.join(tmpDir, `backup-${Date.now()}-${safeName}`);
    const resp = await axios({
        method: 'GET',
        url: `http://${node.ip_address}:${node.daemon_port}/servers/${serverId}/backups/download/${encodeURIComponent(safeName)}`,
        headers: { 'Authorization': `Bearer ${node.token}`, 'x-daemon-token': node.token },
        responseType: 'stream',
        timeout: 900000,
        maxContentLength: Infinity,
        maxBodyLength: Infinity,
        validateStatus: () => true
    });
    if (resp.status !== 200) {
        try { resp.data && resp.data.resume && resp.data.resume(); } catch {}
        throw new Error(`Node download failed: HTTP ${resp.status}`);
    }
    await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(dest);
        resp.data.pipe(out);
        out.on('finish', resolve);
        out.on('error', reject);
        resp.data.on('error', reject);
    });
    return dest;
}

// ================================================
// SERVER TRANSFER (node → node, via the backup path)
// v1 is a MANUAL, admin-triggered move — deliberately not automatic
// failover. The server must be STOPPED; it will be unavailable for the
// duration of backup → download → upload → restore. The archive stays on
// the source node as a normal backup; source files are NOT deleted. The
// server keeps its port when free on the target, otherwise it gets the
// next available port and the job reports the new port.
// ================================================
const transferJobs = new Map(); // serverId -> job record (kept for polling)
const TRANSFER_READY_TIMEOUT_MS = 15 * 60 * 1000;

function serverTransferJob(serverId) {
    return transferJobs.get(Number(serverId)) || null;
}

async function runServerTransfer(serverId, targetNodeId, actor, job) {
    job = job || { state: 'starting', step: 'validating', error: null, startedAt: Date.now(), finishedAt: null, targetNodeId, fromNodeId: null, backupFile: null, port: null, bytes: 0 };
    transferJobs.set(serverId, job);
    const setState = (state, step) => { job.state = state; job.step = step; console.log(`[transfer] server ${serverId} -> node ${targetNodeId}: ${step}`); };
    let tmpDir = null;
    try {
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) throw new Error('Server not found');
        const sourceNodeId = server.node_id;
        if (!sourceNodeId) throw new Error('Server is not bound to a node');
        job.fromNodeId = sourceNodeId;
        if (Number(sourceNodeId) === Number(targetNodeId)) throw new Error('Target node is the current node');
        if (String(server.status) !== 'stopped') throw new Error(`Server must be stopped before transfer (current status: ${server.status})`);
        const sourceNode = await getNodeRecord(sourceNodeId);
        const targetNode = await getNodeRecord(targetNodeId);
        if (!nodeIsFresh(sourceNode) || sourceNode.status !== 'online') throw new Error(`Source node "${sourceNode.name}" is offline or stale — a backup cannot be pulled`);
        if (!nodeIsFresh(targetNode) || targetNode.status !== 'online') throw new Error(`Target node "${targetNode.name}" is offline or stale`);

        // Capacity check on the target (mirrors the create-capacity rule)
        const used = await dbGet('SELECT COALESCE(SUM(ram),0) AS ram, COALESCE(SUM(cpu),0) AS cpu, COALESCE(SUM(disk),0) AS disk FROM servers WHERE node_id = ?', [targetNodeId]);
        if (used.ram + server.ram > targetNode.ram_mb) throw new Error(`Target node "${targetNode.name}" has insufficient RAM (${Math.round((targetNode.ram_mb - used.ram) / 1024)} GB free, server needs ${Math.round(server.ram / 1024)} GB)`);
        if (used.cpu + server.cpu > targetNode.cpu_cores) throw new Error(`Target node "${targetNode.name}" has insufficient CPU (${targetNode.cpu_cores - used.cpu} cores free, server needs ${server.cpu})`);
        if (used.disk + server.disk > targetNode.disk_mb) throw new Error(`Target node "${targetNode.name}" has insufficient disk allowance (${Math.round((targetNode.disk_mb - used.disk) / 1024)} GB free, server needs ${Math.round(server.disk / 1024)} GB)`);

        // Allocation plan: try to keep the same port, else next free port
        const freePorts = await getNodeAvailablePorts(targetNodeId);
        let portToUse = null;
        if (freePorts.includes(Number(server.port))) portToUse = Number(server.port);
        else if (freePorts.length) portToUse = freePorts[0];
        if (portToUse == null) throw new Error(`Target node "${targetNode.name}" has no free ports in its ranges`);
        job.port = portToUse;

        setState('working', 'backing up on source node');
        const backupCmd = await remoteCommand(sourceNodeId, serverId, 'backup-create', { name: `transfer-to-node-${targetNodeId}`, backup_limit: 10 }, TRANSFER_READY_TIMEOUT_MS);
        if (!backupCmd || backupCmd.status !== 'completed') {
            throw new Error('Backup on source node failed: ' + ((backupCmd && backupCmd.error) || 'unknown error'));
        }
        const backupFile = path.basename((backupCmd.result && backupCmd.result.fileName) || '');
        if (!backupFile) throw new Error('Backup on source completed but returned no file name');
        job.backupFile = backupFile;

        setState('working', 'downloading archive from source node');
        tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'aegispanel-transfer-'));
        const tmpPath = await pullBackupToTemp(sourceNode, serverId, backupFile, tmpDir);
        const stat = await fs.promises.stat(tmpPath);
        job.bytes = stat.size;
        if (stat.size === 0) throw new Error('Downloaded archive is empty');

        setState('working', `uploading archive to target node (${Math.round(stat.size / 1024 / 1024)} MB)`);
        await tcpProbe(targetNode.ip_address, targetNode.daemon_port, 5000);
        const up = await axios({
            method: 'POST',
            url: `http://${targetNode.ip_address}:${targetNode.daemon_port}/servers/${serverId}/backups/upload`,
            headers: {
                'Authorization': `Bearer ${targetNode.token}`,
                'x-daemon-token': targetNode.token,
                'x-filename': backupFile,
                'Content-Length': String(stat.size),
                'Content-Type': 'application/zip'
            },
            data: fs.createReadStream(tmpPath),
            maxContentLength: Infinity,
            maxBodyLength: Infinity,
            timeout: TRANSFER_READY_TIMEOUT_MS,
            validateStatus: () => true
        });
        if (up.status < 200 || up.status >= 300) {
            const body = typeof up.data === 'object' ? JSON.stringify(up.data) : String(up.data || '');
            throw new Error(`Target node rejected the upload (HTTP ${up.status}): ${body.slice(0, 300)}`);
        }

        setState('working', 'restoring on target node');
        const restoreCmd = await remoteCommand(targetNodeId, serverId, 'restore-backup', { filename: backupFile }, TRANSFER_READY_TIMEOUT_MS);
        if (!restoreCmd || restoreCmd.status !== 'completed') {
            throw new Error('Restore on target failed: ' + ((restoreCmd && restoreCmd.error) || 'unknown error'));
        }

        setState('working', 'switching node assignment');
        // Flip assignment. Order: servers row first (single write), then
        // allocations. If this throws, the server is restored on the target
        // but still recorded on the source — the error message says so and
        // an admin must fix it (re-run the transfer or edit node_id).
        await dbRun('UPDATE servers SET node_id = ?, port = ?, status = ? WHERE id = ?', [targetNodeId, portToUse, 'stopped', serverId]);
        await dbRun('DELETE FROM node_port_allocations WHERE server_id = ? AND node_id = ?', [serverId, sourceNodeId]);
        await dbRun('INSERT INTO node_port_allocations(node_id, port, server_id, protocol, is_primary, notes, ip_address, ip_alias) VALUES(?,?,?,?,?,?,?,?)',
            [targetNodeId, portToUse, serverId, 'both', 1, 'Primary Allocation (transferred)', targetNode.ip_address, targetNode.ip_alias || '']);
        const auditReq = actor && (actor.id || actor.username) ? { session: { user: { id: actor.id || null, username: actor.username || null } } } : null;
        logAudit(auditReq, 'server.transfer', 'server', String(serverId), {
            from: sourceNodeId, to: targetNodeId, port: portToUse, backupFile, bytes: job.bytes
        });
        job.state = 'done';
        job.step = `transferred to node ${targetNode.name} on port ${portToUse}`;
        job.finishedAt = Date.now();
        return job;
    } catch (err) {
        job.state = 'failed';
        job.step = 'failed';
        job.error = String(err.message || err).slice(0, 500);
        job.finishedAt = Date.now();
        console.error('[transfer] failed:', job.error);
        const auditReq = actor && (actor.id || actor.username) ? { session: { user: { id: actor.id || null, username: actor.username || null } } } : null;
        logAudit(auditReq, 'server.transfer_failed', 'server', String(serverId), { targetNodeId, error: job.error });
        return job;
    } finally {
        if (tmpDir) fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
}

// ================================================
// ADMIN ROUTES
// ================================================
app.get('/admin', requireAdmin, async (req, res) => {
    try {
        const users = await dbAll('SELECT * FROM users ORDER BY created_at DESC');
        const servers = await dbAll('SELECT * FROM servers ORDER BY created_at DESC');

        // Disk usage for the drive the panel data lives on
        let diskUsedPercent = null, diskFreeGb = null;
        try {
            const st = fs.statfsSync(__dirname);
            const total = st.blocks * st.bsize;
            const free = st.bavail * st.bsize;
            if (total > 0) {
                diskUsedPercent = Math.round(((total - free) / total) * 100);
                diskFreeGb = Math.round((free / 1024 / 1024 / 1024) * 10) / 10;
            }
        } catch (err) {
            console.warn('[admin] disk space check failed:', err.message);
        }
     
        res.render('admin/index', await getTemplateVars(req, null, {
            users,
            servers,
            currentPage: 'admin-dashboard',
            stats: {
                totalUsers: users.length,
                totalServers: servers.length,
                activeServers: servers.filter(s => s.status === 'running').length
            },
            systemInfo: {
                cpuCores: os.cpus().length,
                cpuModel: (os.cpus()[0] && os.cpus()[0].model) ? os.cpus()[0].model.replace(/\s+/g, ' ').trim() : 'Unknown',
                hostname: os.hostname(),
                totalMemory: Math.round(os.totalmem() / 1024 / 1024 / 1024) + ' GB',
                freeMemory: Math.round(os.freemem() / 1024 / 1024 / 1024) + ' GB',
                platform: os.platform(),
                nodeVersion: process.version,
                panelVersion: NODE_PANEL_VERSION,
                uptime: process.uptime(),
                arch: os.arch(),
                osRelease: os.release(),
                diskUsedPercent,
                diskFreeGb
            },
            title: 'Admin Dashboard'
        }));
    } catch (err) {
        console.error('Admin dashboard error:', err);
        res.status(500).render('error', await getTemplateVars(req, null, { message: 'Failed to load admin panel', status: 500, title: 'Error' }));
    }
});

// ================================================
// IN-APP UPDATE ("Update Now")
//
// POST /api/admin/update-now (browser-session admins only) spawns the
// repo-root updater `panel-update.sh` detached; it survives the PM2
// restart it triggers. Result is read back via `.aegispanel-update-status.json`
// (repo root) and surfaced in the version-check response as `lastUpdate`.
// Disabled with PANEL_IN_APP_UPDATE=0. PM2 process name overridable via
// PANEL_PM2_NAME (default aegispanel).
// ================================================

// Browser-session-only guard for sensitive admin routes (API token
// management and the in-panel updater) — API tokens are remote credentials.
const rejectApiToken = (req, res, next) => {
    if (req.apiToken) {
        return res.status(403).json({ error: 'This action requires a browser session (API tokens are not allowed)' });
    }
    next();
};

function isInAppUpdateDisabled() {
    return process.env.PANEL_IN_APP_UPDATE === '0';
}

// Layouts: monorepo -> process.cwd() is <repo>/panel (repo root has .git + version);
//          flat      -> process.cwd() is the repo root itself.
function resolveRepoRoot() {
    try {
        const cwd = process.cwd();
        if (fs.existsSync(path.join(cwd, '.git')) && fs.existsSync(path.join(cwd, 'version'))) return cwd;
        if (fs.existsSync(path.join(cwd, 'app.js'))) {
            const parent = path.dirname(cwd);
            if (fs.existsSync(path.join(parent, '.git')) && fs.existsSync(path.join(parent, 'version'))) return parent;
        }
        return null;
    } catch (e) {
        return null;
    }
}

function isInAppUpdateSupported() {
    if (isInAppUpdateDisabled()) return false;
    const root = resolveRepoRoot();
    if (!root) return false;
    return fs.existsSync(path.join(root, 'panel-update.sh'));
}

function readLastUpdate() {
    const root = resolveRepoRoot();
    if (!root) return null;
    try {
        const raw = fs.readFileSync(path.join(root, '.aegispanel-update-status.json'), 'utf8');
        const data = JSON.parse(raw);
        const safeVersion = s => (typeof s === 'string' && /^[0-9A-Za-z._-]{1,32}$/.test(s) ? s : 'unknown');
        return {
            result: data.result === 'success' ? 'success' : 'failed',
            stage: typeof data.stage === 'string' ? data.stage.slice(0, 64) : 'unknown',
            fromVersion: safeVersion(data.fromVersion),
            toVersion: safeVersion(data.toVersion),
            finishedAt: typeof data.finishedAt === 'string' ? data.finishedAt.slice(0, 40) : null,
            message: typeof data.message === 'string' ? data.message.slice(0, 200) : ''
        };
    } catch (e) {
        return null;
    }
}

// ================================================
// VERSION CHECK API
// ================================================
app.get('/api/admin/version-check', requireAdmin, async (req, res) => {
    try {
        const currentVersion = NODE_PANEL_VERSION;
        let latestVersion = null;
        let error = null;

        try {
            const response = await axios.get(
                'https://raw.githubusercontent.com/anuragbiswas9733832815-boop/AegisPanel/main/version',
                {
                    timeout: 10000,
                    headers: { 'User-Agent': `AegisPanel/${currentVersion}` },
                    responseType: 'text'
                }
            );
            latestVersion = String(response.data).trim().replace(/^v/i, '');
        } catch (fetchErr) {
            logger.warn('Version check failed', { error: fetchErr.message });
            error = 'Unable to check for updates. Please try again later.';
        }

        let updateAvailable = false;
        if (latestVersion && !error) {
            // Compare semver-style versions
            const cur = currentVersion.replace(/^v/i, '').split('.').map(Number);
            const lat = latestVersion.split('.').map(Number);
            for (let i = 0; i < Math.max(cur.length, lat.length); i++) {
                const c = cur[i] || 0;
                const l = lat[i] || 0;
                if (l > c) { updateAvailable = true; break; }
                if (l < c) break;
            }
        }

        res.json({
            currentVersion,
            latestVersion,
            updateAvailable,
            error,
            updateSupported: isInAppUpdateSupported(),
            lastUpdate: readLastUpdate()
        });
    } catch (err) {
        logger.error('Version check endpoint error', { error: err.message });
        res.status(500).json({
            currentVersion: NODE_PANEL_VERSION,
            latestVersion: null,
            updateAvailable: false,
            updateSupported: isInAppUpdateSupported(),
            lastUpdate: null,
            error: 'Internal server error during version check.'
        });
    }
});

// Trigger the in-panel updater (panel-update.sh) detached. Browser-session
// admins only — API tokens are remote credentials and must not be able to
// restart or re-image the panel.
app.post('/api/admin/update-now', requireAdmin, rejectApiToken, (req, res) => {
    try {
        if (isInAppUpdateDisabled()) {
            return res.status(403).json({ error: 'In-app updates are disabled on this panel (PANEL_IN_APP_UPDATE=0). Use: sudo bash install.sh update' });
        }
        const repoRoot = resolveRepoRoot();
        if (!repoRoot) {
            return res.status(400).json({ error: 'Panel is not running from a Git checkout, so it cannot update itself. Use: sudo bash install.sh update' });
        }
        const updater = path.join(repoRoot, 'panel-update.sh');
        if (!fs.existsSync(updater)) {
            return res.status(400).json({ error: 'panel-update.sh not found in the repository root. Use: sudo bash install.sh update' });
        }

        // Best-effort early rejection; the worker's lock dir is the real arbiter
        // against concurrent POSTs racing each other.
        const lockDir = path.join(repoRoot, '.aegispanel-update.lock');
        try {
            const st = fs.statSync(lockDir);
            if (Date.now() - st.mtimeMs < 10 * 60 * 1000) {
                return res.status(409).json({ error: 'An update is already in progress.' });
            }
        } catch (e) { /* no lock — fine */ }

        const logsDir = path.join(__dirname, 'logs');
        try { fs.mkdirSync(logsDir, { recursive: true }); } catch (e) {}
        const logFd = fs.openSync(path.join(logsDir, 'update.log'), 'a');
        const { spawn } = require('child_process');
        const child = spawn('bash', [updater, repoRoot], {
            detached: true,
            stdio: ['ignore', logFd, logFd],
            env: { ...process.env, PANEL_PM2_NAME: process.env.PANEL_PM2_NAME || 'aegispanel' }
        });
        child.unref();
        try { fs.closeSync(logFd); } catch (e) {}

        logger.info('In-app update started', { by: req.session.user && req.session.user.username, repoRoot });
        res.status(202).json({ ok: true, message: 'Update started. The panel will restart shortly.' });
    } catch (err) {
        logger.error('update-now error', { error: err.message });
        res.status(500).json({ error: 'Failed to start the update.' });
    }
});

// Dismiss the persisted update result shown on the admin dashboard.
app.delete('/api/admin/update-status', requireAdmin, rejectApiToken, (req, res) => {
    try {
        const root = resolveRepoRoot();
        if (root) {
            const statusFile = path.join(root, '.aegispanel-update-status.json');
            if (fs.existsSync(statusFile)) fs.unlinkSync(statusFile);
        }
        res.json({ ok: true });
    } catch (err) {
        logger.error('update-status dismiss error', { error: err.message });
        res.status(500).json({ error: 'Failed to clear update status.' });
    }
});

// User management
app.get('/admin/users', requireAdmin, async (req, res) => {
  try {
      const search = req.query.search || '';
      const role = req.query.role || '';
      const status = req.query.status || '';
      
      let query = 'SELECT * FROM users WHERE 1=1';
      const params = [];
      
      if (search) {
          query += ' AND (username LIKE ? OR email LIKE ?)';
          const term = `%${search}%`;
          params.push(term, term);
      }
      
      if (role) {
          query += ' AND role = ?';
          params.push(role);
      }
      
      if (status) {
          query += ' AND status = ?';
          params.push(status);
      }
      
      query += ' ORDER BY created_at DESC';
      const users = await dbAll(query, params);
      
      res.render('admin/users', await getTemplateVars(req, null, {
          users,
          search,
          role,
          status,
          currentPage: 'admin-users',
          title: 'User Management'
      }));
  } catch (err) {
      console.error('Admin users error:', err);
      res.status(500).render('error', await getTemplateVars(req, null, {
          message: 'Failed to load users',
          status: 500,
          title: 'Error'
      }));
  }
});

// User create page
app.get('/admin/users/create', requireAdmin, async (req, res) => {
  try {
      res.render('admin/user-create', await getTemplateVars(req, null, {
          currentPage: 'admin-user-create',
          title: 'Create User'
      }));
  } catch (err) {
      console.error('User create page error:', err);
      res.status(500).render('error', await getTemplateVars(req, null, {
          message: 'Failed to load create page',
          status: 500,
          title: 'Error'
      }));
  }
});

// User edit page
app.get('/admin/users/:id/edit', requireAdmin, async (req, res) => {
  try {
      const userId = req.params.id;
      console.log('=== USER EDIT ROUTE HIT ===');
      console.log('User edit page requested for user ID:', userId);
      console.log('Full URL:', req.url);
      console.log('Path:', req.path);
      console.log('Params:', req.params);
      
      const editUser = await dbGet('SELECT * FROM users WHERE id = ?', [userId]);
      
      if (!editUser) {
          console.log('User not found:', userId);
          return res.status(404).render('error', await getTemplateVars(req, null, {
              message: `User with ID ${userId} not found`,
              status: 404,
              title: 'User Not Found'
          }));
      }
      
      console.log('User found:', editUser.username);
      res.render('admin/user-edit', await getTemplateVars(req, null, {
          editUser,
          currentPage: 'admin-user-edit',
          title: `Edit User - ${editUser.username}`
      }));
  } catch (err) {
      console.error('User edit page error:', err);
      res.status(500).render('error', await getTemplateVars(req, null, {
          message: 'Failed to load edit page',
          status: 500,
          title: 'Error'
      }));
  }
});

app.post('/admin/users/create', requireAdmin, async (req, res) => {
    try {
        console.log('Create user request received:', {
            body: req.body,
            hasUsername: !!req.body.username,
            hasEmail: !!req.body.email,
            hasPassword: !!req.body.password,
            hasRole: !!req.body.role
        });
        
        const { username, email, password, role, status } = req.body;
     
        if (!username || !email || !password || !role) {
            console.log('Validation failed: Missing required fields');
            return res.status(400).json({ error: 'All fields are required' });
        }
        
        // Validate username format
        if (!/^[a-zA-Z0-9_-]+$/.test(username)) {
            console.log('Validation failed: Invalid username format');
            return res.status(400).json({ error: 'Username can only contain letters, numbers, underscores, and hyphens' });
        }
        
        // Validate username length
        if (username.length < 3 || username.length > 32) {
            console.log('Validation failed: Invalid username length');
            return res.status(400).json({ error: 'Username must be between 3 and 32 characters' });
        }
        
        // Validate password length
        if (password.length < 6) {
            console.log('Validation failed: Password too short');
            return res.status(400).json({ error: 'Password must be at least 6 characters' });
        }
     
        const existing = await dbGet(
            'SELECT * FROM users WHERE username = ? OR email = ?',
            [username, email]
        );
     
        if (existing) {
            console.log('Validation failed: Username or email already exists');
            return res.status(400).json({ error: 'Username or email already exists' });
        }
     
        console.log('Creating user:', username);
        const hashedPassword = await bcrypt.hash(password, 10);
        const result = await dbRun(
            'INSERT INTO users (username, email, password, role, status) VALUES (?, ?, ?, ?, ?)',
            [username, email, hashedPassword, role, status || 'active']
        );
     
        console.log('User created successfully:', username);
        
        // Return JSON success response
        res.status(201).json({ 
            success: true, 
            message: 'User created successfully',
            userId: result.lastID
        });
    } catch (err) {
        console.error('Create user error:', err);
        res.status(500).json({ error: 'Failed to create user: ' + err.message });
    }
});

app.post('/admin/users/:id/update', requireAdmin, async (req, res) => {
    try {
        console.log('Update user request received:', {
            userId: req.params.id,
            body: req.body,
            hasUsername: !!req.body.username,
            hasEmail: !!req.body.email,
            hasRole: !!req.body.role,
            hasStatus: !!req.body.status,
            hasPassword: !!req.body.password
        });
        
        const { username, email, role, status, password } = req.body;
        const userId = req.params.id;
     
        if (!username || !email || !role || !status) {
            console.log('Validation failed: Missing required fields');
            return res.status(400).json({ error: 'All fields are required' });
        }
        
        // Validate username format
        if (!/^[a-zA-Z0-9_-]+$/.test(username)) {
            console.log('Validation failed: Invalid username format');
            return res.status(400).json({ error: 'Username can only contain letters, numbers, underscores, and hyphens' });
        }
        
        // Validate username length
        if (username.length < 3 || username.length > 32) {
            console.log('Validation failed: Invalid username length');
            return res.status(400).json({ error: 'Username must be between 3 and 32 characters' });
        }
     
        const existing = await dbGet(
            'SELECT * FROM users WHERE (username = ? OR email = ?) AND id != ?',
            [username, email, userId]
        );
     
        if (existing) {
            console.log('Validation failed: Username or email already in use');
            return res.status(400).json({ error: 'Username or email already in use' });
        }
        
        // Update user with or without password
        if (password && password.length > 0) {
            // Validate password length
            if (password.length < 6) {
                console.log('Validation failed: Password too short');
                return res.status(400).json({ error: 'Password must be at least 6 characters' });
            }
            
            console.log('Updating user with new password:', username);
            const hashedPassword = await bcrypt.hash(password, 10);
            await dbRun(
                'UPDATE users SET username = ?, email = ?, role = ?, status = ?, password = ? WHERE id = ?',
                [username, email, role, status, hashedPassword, userId]
            );
        } else {
            console.log('Updating user without password change:', username);
            await dbRun(
                'UPDATE users SET username = ?, email = ?, role = ?, status = ? WHERE id = ?',
                [username, email, role, status, userId]
            );
        }
     
        console.log('User updated successfully:', username);
        
        // Return JSON success response
        res.status(200).json({ 
            success: true, 
            message: 'User updated successfully',
            userId: userId
        });
    } catch (err) {
        console.error('Update user error:', err);
        res.status(500).json({ error: 'Failed to update user: ' + err.message });
    }
});
app.post('/admin/users/:id/delete', requireAdmin, async (req, res) => {
    try {
        const userId = req.params.id;
        
        console.log('Delete user request received:', { userId });
     
        // Check if user has servers
        const userServers = await dbAll('SELECT * FROM servers WHERE owner_id = ?', [userId]);
        if (userServers.length > 0) {
            console.log('Validation failed: User has active servers');
            return res.status(400).json({
                error: 'Cannot delete user with active servers'
            });
        }
     
        console.log('Deleting user:', userId);
        await dbRun('DELETE FROM users WHERE id = ?', [userId]);
        console.log('User deleted successfully:', userId);
        
        // Return JSON success response
        res.status(200).json({ 
            success: true, 
            message: 'User deleted successfully',
            userId: userId
        });
    } catch (err) {
        console.error('Delete user error:', err);
        res.status(500).json({ error: 'Failed to delete user: ' + err.message });
    }
});
// Server management
app.get('/admin/servers', requireAdmin, async (req, res) => {
  try {
      const search = req.query.search ? req.query.search.trim() : '';
      const type = req.query.type ? req.query.type.trim() : '';
      const status = req.query.status ? req.query.status.trim() : '';
      
      let query = `
          SELECT s.*, u.username AS owner_name, n.name AS node_name, n.ip_address AS node_ip, n.daemon_port AS node_daemon_port
          FROM servers s
          LEFT JOIN users u ON s.owner_id = u.id
          LEFT JOIN nodes n ON s.node_id = n.id
      `;
      const params = [];
      const conditions = [];
      
      if (search) {
          conditions.push('(s.name LIKE ? OR u.username LIKE ?)');
          const term = `%${search}%`;
          params.push(term, term);
      }
      
      if (type) {
          conditions.push('s.server_type = ?');
          params.push(type);
      }
      
      if (status) {
          conditions.push('s.status = ?');
          params.push(status);
      }
      
      if (conditions.length > 0) {
          query += ' WHERE ' + conditions.join(' AND ');
      }
      
      query += ' ORDER BY s.created_at DESC';
      const servers = await dbAll(query, params);
      
      res.render('admin/servers', await getTemplateVars(req, null, {
          servers,
          search,
          type,
          status,
          currentPage: 'admin-servers',
          title: 'Server Management'
      }));
  } catch (err) {
      console.error('Admin servers error:', err);
      res.status(500).render('error', await getTemplateVars(req, null, {
          message: 'Failed to load servers',
          status: 500,
          title: 'Error'
      }));
  }
});
// New GET route for server create form
app.get('/admin/servers/create', requireAdmin, async (req, res) => {
    try {
        const users = await dbAll('SELECT id, username, email FROM users ORDER BY username ASC');
        const nodes = await dbAll('SELECT id, name, ip_address, daemon_port, status FROM nodes WHERE enabled = 1 ORDER BY name ASC');
        const leaseDays = Math.max(0, parseInt(globalSettings.defaultLeaseDays, 10) || 0);
        const suggestedExpiry = leaseDays > 0 ? new Date(Date.now() + leaseDays * 86400000).toISOString().slice(0, 10) : '';
        const customTypes = await listCustomTypes();
        res.render('admin/server-create', await getTemplateVars(req, null, {
            users,
            nodes,
            currentPage: 'admin-server-create',
            title: 'Create Server',
            defaultLeaseDays: leaseDays,
            suggestedExpiry,
            customTypes
        }));
    } catch (err) {
        console.error('Server create form error:', err);
        res.status(500).render('error', await getTemplateVars(req, null, {
            message: 'Failed to load create form',
            status: 500,
            title: 'Error'
        }));
    }
});

// GET route for server edit form
app.get('/admin/servers/:id/edit', requireAdmin, async (req, res) => {
    try {
        const serverId = req.params.id;
        const editServer = await dbGet(
            'SELECT s.*, u.username AS owner_name, n.name AS node_name, n.ip_address AS node_ip, n.daemon_port AS node_daemon_port FROM servers s LEFT JOIN users u ON s.owner_id = u.id LEFT JOIN nodes n ON s.node_id = n.id WHERE s.id = ?',
            [serverId]
        );
        
        if (!editServer) {
            return res.status(404).render('error', await getTemplateVars(req, null, {
                message: 'Server not found',
                status: 404,
                title: 'Error'
            }));
        }
        
        const users = await dbAll('SELECT id, username, email FROM users ORDER BY username ASC');
        const transferTargets = await dbAll(
            `SELECT id, name, ip_address, daemon_port, status, last_heartbeat FROM nodes
             WHERE enabled = 1 AND id != COALESCE(?, -1) ORDER BY name ASC`,
            [editServer.node_id || -1]
        );

        // Egg servers get the Egg Runtime card instead of the Java command field
        let eggInfo = null;
        const eggSpecForEdit = parseEggSpec(editServer);
        if (eggSpecForEdit) {
            let images = [];
            try {
                const customType = eggSpecForEdit.egg_key ? await getCustomType(eggSpecForEdit.egg_key) : null;
                images = Object.entries(JSON.parse((customType && customType.docker_images) || '{}') || {})
                    .filter(([, img]) => typeof img === 'string' && img.trim())
                    .map(([label, image]) => ({ label, image }));
            } catch (e) { console.warn('Could not load egg images for edit page:', e.message); }
            eggInfo = {
                name: eggSpecForEdit.name || 'egg',
                eggKey: eggSpecForEdit.egg_key || '',
                images,
                current: String(eggSpecForEdit.image || ''),
                currentStartup: String(eggSpecForEdit.startup_raw || ''),
                currentStop: String(eggSpecForEdit.stop_command || '^C'),
                installTrusted: !!(eggSpecForEdit.install && eggSpecForEdit.install.script)
            };
        }

        res.render('admin/server-edit', await getTemplateVars(req, null, {
            editServer,
            users,
            eggInfo,
            transferTargets,
            currentPage: 'admin-server-edit',
            title: `Edit Server - ${editServer.name}`
        }));
    } catch (err) {
        console.error('Server edit page error:', err);
        res.status(500).render('error', await getTemplateVars(req, null, {
            message: 'Failed to load edit page',
            status: 500,
            title: 'Error'
        }));
    }
});


// POST route for server update
// API endpoint to fetch versions for a server type (public - no auth required)
app.get('/api/versions/:serverType', async (req, res) => {
    try {
        const serverType = req.params.serverType;
        const limit = req.query.limit ? parseInt(req.query.limit) : 50;

        let versions;
        if (isAppRuntimeType(serverType)) {
            versions = []; // app runtimes have no version manifest — created with version 'latest'
        } else if (SERVER_SOFTWARE[serverType]) {
            versions = await fetchMinecraftVersions(serverType, limit);
        } else {
            const custom = await getCustomType(serverType);
            versions = custom ? await fetchCustomTypeVersions(custom, limit) : [];
        }
        res.json({ success: true, versions });
    } catch (err) {
        console.error('Fetch versions error:', err);
        res.status(500).json({ error: 'Failed to fetch versions' });
    }
});

// API endpoint to fetch builds for a specific server type and version
app.get('/api/versions/:serverType/:version/builds', async (req, res) => {
    try {
        const { serverType, version } = req.params;
        
        const builds = await fetchVersionBuilds(serverType, version);
        res.json({ success: true, version, builds });
    } catch (err) {
        console.error('Fetch builds error:', err);
        res.status(500).json({ error: 'Failed to fetch builds' });
    }
});

// API endpoint to get port information for a specific server
app.get('/api/servers/:id/port-info', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) {
            return res.status(404).json({ error: 'Server not found' });
        }
        
        const portInfo = getPortInformation(serverId, server.server_type, server.port);
        res.json({ success: true, portInfo });
        
    } catch (err) {
        console.error('Error getting port information:', err);
        res.status(500).json({ error: 'Failed to get port information' });
    }
});

// API endpoint to get available port ranges and server type information
app.get('/api/port-ranges', requireAuth, (req, res) => {
    try {
        const ranges = {
            'Java Edition': PORT_CONFIG.JAVA_EDITION,
            'Proxy Servers': PORT_CONFIG.PROXY_SERVERS
        };
        
        res.json({
            success: true,
            ranges: ranges,
            reservedPorts: PORT_CONFIG.RESERVED_PORTS,
            serverTypes: {
                java: ['vanilla', 'paper', 'purpur', 'spigot', 'bukkit', 'fabric', 'forge', 'quilt', 'mohist', 'catserver'],
                proxy: ['velocity', 'bungeecord', 'waterfall']
            },
            protectionLevels: {
                'Java Edition': 'Standard Protection - Automatic port management in range 25565-25665',
                'Proxy Servers': 'High Protection - Network isolation in dedicated range 25700-25799'
            }
        });
        
    } catch (err) {
        console.error('Error getting port ranges:', err);
        res.status(500).json({ error: 'Failed to get port ranges' });
    }
});
app.post('/admin/servers/create', requireAdmin, async (req, res) => {
    try {
        let { name, description, owner_id, node_id, ram, cpu, disk, port, version, server_type, server_ip = '', ip_alias = '', port_alias = '', startup_command = '', backup_limit = 10, allocation_limit = 5, expires_at = '', python_version = '', java_version = '' } = req.body;
        
        // Trim and validate required fields
        if (!name || (name = name.trim()) === '') {
            return res.status(400).json({ error: 'Server name is required' });
        }
        description = (description || '').trim().slice(0, 500); // Max 500 chars
        if (!owner_id || isNaN(owner_id) || (owner_id = parseInt(owner_id)) <= 0) {
            return res.status(400).json({ error: 'Valid owner user ID is required' });
        }
        if (!node_id || isNaN(node_id) || (node_id = parseInt(node_id)) <= 0) {
            return res.status(400).json({ error: 'Valid node ID is required' });
        }
        if (!ram || isNaN(ram) || (ram = parseInt(ram)) < 512) {
            return res.status(400).json({ error: 'RAM must be at least 512 MB' });
        }
        
        // Validate CPU
        cpu = parseInt(cpu) || 2;
        if (isNaN(cpu) || cpu < 1) {
            return res.status(400).json({ error: 'CPU must be at least 1 core' });
        }
        
        // Validate Disk
        disk = parseInt(disk) || 10240;
        if (isNaN(disk) || disk < 1024) {
            return res.status(400).json({ error: 'Disk must be at least 1024 MB (1 GB)' });
        }
        
        // Expiry: empty = lifetime server. A date-only value (YYYY-MM-DD) is
        // stored as that day's UTC midnight; the 30s watchdog suspends the
        // server once the moment passes.
        expires_at = String(expires_at || '').trim();
        let expiryIso = null;
        if (expires_at) {
            const parsed = Date.parse(expires_at);
            if (isNaN(parsed)) {
                return res.status(400).json({ error: 'Invalid expiry date. Use YYYY-MM-DD or leave it empty for a lifetime server.' });
            }
            expiryIso = new Date(parsed).toISOString();
        }

        version = version?.trim() || 'latest';
        server_type = String(server_type || 'vanilla').trim().toLowerCase();
        const isRuntimeType = isAppRuntimeType(server_type);
        const pythonVersion = isRuntimeType && server_type === 'pythonapp' ? normalizePythonVersion(python_version) : null;
        if (server_type === 'pythonapp' && pythonVersion === null) {
            return res.status(400).json({ error: `Invalid Python version — pick one of: ${PYTHON_VERSION_OPTS.join(', ')}` });
        }
        const runtimeSpec = isRuntimeType ? { kind: server_type, ...(pythonVersion ? { python: pythonVersion } : {}) } : null;
        if (runtimeSpec) version = 'latest';
        // Java runtime only makes sense for plain (non-egg, non-runtime) servers
        const javaVersionCreate = isRuntimeType ? null : (normalizeJavaVersion(java_version) || 'any');
        ip_alias = ip_alias?.trim() || '';
        port_alias = port_alias?.trim() || '';
        // built-in type or enabled custom type — reject anything else before queueing work for the node
        const customType = await getCustomType(server_type);
        if (!SERVER_SOFTWARE[server_type] && !customType) {
            return res.status(400).json({ error: `Unknown server type "${server_type}". Add it under Admin → Server Types first.` });
        }
        let customDownload = null;
        let eggSpec = null;
        let eggEnvOverride = null;
        if (req.body && req.body.egg_env != null) {
            try { eggEnvOverride = JSON.parse(req.body.egg_env); } catch { eggEnvOverride = null; }
        }
        if (customType && customType.source === 'pelican') {
            try {
                eggSpec = buildEggSpecFromType(customType, { image: req.body.egg_image, envOverrides: eggEnvOverride });
            } catch (err) {
                return res.status(400).json({ error: `Could not build egg runtime for ${customType.name}: ${err.message}` });
            }
        } else if (customType) {
            try {
                customDownload = await resolveCustomDownload(customType, version);
            } catch (err) {
                return res.status(400).json({ error: `Could not resolve a download for ${customType.name} (${version}): ${err.message}` });
            }
        }
        
        // Check if owner exists
        const owner = await dbGet('SELECT * FROM users WHERE id = ?', [owner_id]);
        if (!owner) {
            return res.status(404).json({ error: 'Owner user not found' });
        }
        
        // Check if node exists
        const node = await dbGet('SELECT * FROM nodes WHERE id = ?', [node_id]);
        if (!node) {
            return res.status(404).json({ error: 'Node not found' });
        }
        
        // Get available port from node
        let assignedPort = port;
        if (!assignedPort || assignedPort === '') {
            // Auto-assign first available port from node
            const availablePorts = await getNodeAvailablePorts(node_id);
            if (!availablePorts || availablePorts.length === 0) {
                return res.status(409).json({ error: 'No available ports on selected node' });
            }
            assignedPort = availablePorts[0];
        } else {
            // Validate provided port is available on this node
            assignedPort = parseInt(assignedPort);
            const availablePorts = await getNodeAvailablePorts(node_id);
            if (!availablePorts.includes(assignedPort)) {
                return res.status(409).json({ error: 'Selected port is not available on this node' });
            }
        }
        
        console.log(`Creating ${server_type} server on node ${node_id} with port ${assignedPort}`);
        
        // Insert into database with node_id
        const result = await dbRun(
            `INSERT INTO servers (name, description, owner_id, node_id, ram, cpu, disk, port, server_ip, ip_alias, port_alias, version, server_type, settings, startup_command, backup_limit, allocation_limit, expires_at, egg_config, python_version, java_version)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                name,
                description,
                owner_id,
                node_id,
                ram,
                cpu,
                disk,
                assignedPort,
                server_ip,
                ip_alias,
                port_alias,
                version,
                server_type,
                JSON.stringify({ autoRestart: true, remote: true }),
                startup_command || (eggSpec && eggSpec.startup_raw) || (customType && customType.startup_command) || (runtimeSpec ? (runtimeSpec.kind === 'nodeapp' ? 'npm start' : (runtimeSpec.kind === 'pythonapp' ? 'python3 app.py' : '')) : DEFAULT_STARTUP_COMMAND),
                parseInt(backup_limit) || 10,
                parseInt(allocation_limit) || 5,
                expiryIso,
                eggSpec ? JSON.stringify(eggSpec) : null,
                pythonVersion,
                javaVersionCreate
            ]
        );
        
        // Allocate port in node_port_allocations (UPDATE if exists, INSERT if not)
        await dbRun(
            `INSERT INTO node_port_allocations(node_id, port, server_id, protocol, is_primary, notes, ip_address, ip_alias) 
             VALUES(?, ?, ?, ?, 1, 'Primary Allocation', ?, ?) 
             ON CONFLICT(node_id, port) DO UPDATE SET server_id = ?, protocol = ?, is_primary = 1`,
            [node_id, assignedPort, result.lastID, 'both', server_ip || '', ip_alias || '', result.lastID, 'both']
        );
        
        // Queue a 'create' command to the remote node daemon
        console.log(`📤 Queuing create command for remote node ${node_id}...`);
        try {
            await queueNodeAction(node_id, result.lastID, 'create', {
                name: name,
                serverType: server_type,
                version: version,
                ram: ram,
                cpu: cpu,
                disk: disk,
                port: assignedPort,
                // custom (data-driven) types: the daemon downloads exactly this
                ...(customDownload ? { custom_download: customDownload.url,
                                       custom_filename: (customType && customType.filename) || 'server.jar',
                                       custom_config: (customType && customType.config_template) || 'mc_properties',
                                       custom_key: customType && customType.key } : {}),
                ...(eggSpec ? { egg: eggSpec } : {}),
                ...(runtimeSpec ? { runtime: runtimeSpec } : {}),
                ...(runtimeSpec && startup_command ? { startup_command } : {})
            });
        } catch (err) {
            console.error(`Failed to queue create command for node ${node_id}:`, err.message);
            // Roll back the phantom row/allocation so a failed queue leaves no residue
            try {
                await dbRun('DELETE FROM servers WHERE id = ?', [result.lastID]);
                await dbRun('DELETE FROM node_port_allocations WHERE node_id = ? AND port = ? AND server_id = ?', [node_id, assignedPort, result.lastID]);
                console.log(`♻️ Rolled back phantom server ${result.lastID} and freed port ${assignedPort} on node ${node_id}`);
                logAudit(req, 'server.create_rollback', 'server', result.lastID, { name, node_id, port: assignedPort, reason: err.message });
            } catch (rollbackErr) {
                console.error(`Rollback failed for phantom server ${result.lastID}:`, rollbackErr.message);
            }
            // Return error to user
            return res.status(500).json({ error: 'Failed to queue server creation on remote node: ' + err.message });
        }
        
        logAudit(req, 'server.created', 'server', result.lastID, { name, type: server_type, version, node_id });
        // Create notification for admin and owner
        await createNotification(req.session.user.id, 'Server Created', `New server "${name}" has been created`, 'success', {
            icon: 'plus-circle',
            type: 'server',
            server_id: result.lastID,
            action_url: `/admin/servers/${result.lastID}`,
            action_text: 'View Server'
        });
        
        if (owner_id !== req.session.user.id) {
            await createNotification(owner_id, 'Server Created', `New server "${name}" has been created for you`, 'success', {
                icon: 'plus-circle',
                type: 'server',
                server_id: result.lastID,
                action_url: `/servers/${result.lastID}/dashboard`,
                action_text: 'View Server'
            });
        }
        
        // Return JSON success response
        res.status(201).json({ 
            success: true, 
            message: 'Server created successfully',
            serverId: result.lastID
        });
    } catch (err) {
        console.error('Create server error:', err);
        res.status(500).json({ error: 'Failed to create server. Check server logs.' });
    }
});
app.post('/admin/servers/:id/update', requireAdmin, async (req, res) => {
    try {
        const serverId = req.params.id;
        let { name, description, ram, cpu, disk, server_ip = '', ip_alias = '', port_alias = '', port, owner_id, startup_command = '', backup_limit = 10, allocation_limit = 5, ddos_protected = '' } = req.body;
        
        if (!name || (name = name.trim()) === '') {
            return res.status(400).json({ error: 'Server name is required' });
        }
        if (!ram || isNaN(ram) || (ram = parseInt(ram)) < 512) {
            return res.status(400).json({ error: 'RAM must be at least 512 MB' });
        }
        if (!port || isNaN(port) || (port = parseInt(port)) < 1024 || port > 65535) {
            return res.status(400).json({ error: 'Port must be between 1024 and 65535' });
        }
        if (server_ip && net.isIP(server_ip) === 0) {
            return res.status(400).json({ error: 'Invalid IP address' });
        }
        
        // Get current server info
        const currentServer = await dbGet('SELECT port, node_id, server_type, egg_config, startup_command, ddos_protected, owner_id FROM servers WHERE id = ?', [serverId]);
        if (!currentServer) {
            return res.status(404).json({ error: 'Server not found' });
        }
        // Egg servers: the Advanced card posts egg_* fields instead of
        // startup_command — apply them to the egg snapshot first (the node
        // container reads egg_config, not servers.startup_command).
        let effectiveStartupCommand = null;
        if (currentServer.egg_config) {
            try {
                const spec = JSON.parse(currentServer.egg_config);
                let specChanged = false;
                const cleanField = (v, max) => typeof v === 'string' ? v.replace(/[\r\n\0]/g, '').trim().slice(0, max) : '';
                const newStartup = cleanField(req.body.egg_startup_raw, 1500);
                if (newStartup && newStartup !== String(spec.startup_raw || '')) { spec.startup_raw = newStartup; specChanged = true; }
                const newStop = cleanField(req.body.egg_stop_command, 100);
                if (newStop && newStop !== String(spec.stop_command || '')) { spec.stop_command = newStop; specChanged = true; }
                const newImage = cleanField(req.body.egg_image, 300);
                if (newImage && newImage !== String(spec.image || '')) { spec.image = newImage; specChanged = true; }
                if (specChanged) {
                    await dbRun('UPDATE servers SET egg_config = ? WHERE id = ?', [JSON.stringify(spec), serverId]);
                }
                effectiveStartupCommand = String(spec.startup_raw || currentServer.startup_command || '');
            } catch (err) {
                console.error('Egg runtime update failed for server', serverId, err);
                return res.status(500).json({ error: 'Could not update the egg runtime for this server' });
            }
        } else {
            effectiveStartupCommand = startup_command || DEFAULT_STARTUP_COMMAND;
        }
        
        // Check if new port is different and if it's already in use
        if (port !== currentServer.port) {
            const existingPort = await dbGet('SELECT id FROM servers WHERE port = ? AND id != ?', [port, serverId]);
            if (existingPort) {
                return res.status(400).json({ error: `Port ${port} is already in use by another server` });
            }
        }
        
        cpu = parseInt(cpu) || 1;
        disk = parseInt(disk) || 1024;
        description = (description || '').trim().slice(0, 500); // Max 500 chars
        ip_alias = ip_alias?.trim() || '';
        port_alias = port_alias?.trim() || '';

        // owner_id is optional — the admin edit form always sends it, but a
        // missing/blank value must keep the existing owner instead of writing
        // NULL (NOT NULL constraint → 500). A provided value must reference a
        // real user.
        if (owner_id === undefined || owner_id === null || String(owner_id).trim() === '') {
            owner_id = currentServer.owner_id;
        } else {
            const parsedOwner = parseInt(owner_id, 10);
            const ownerExists = Number.isInteger(parsedOwner) && await dbGet('SELECT id FROM users WHERE id = ?', [parsedOwner]);
            if (!ownerExists) {
                return res.status(400).json({ error: `Owner user #${owner_id} does not exist` });
            }
            owner_id = parsedOwner;
        }
        
        // Per-server DDoS protection flag — the panel fires the configured
        // provider webhook only when this actually changes (and only when
        // protection was armed at boot — enabling requires a panel restart).
        const newDdos = (ddos_protected === 'on' || ddos_protected === 'true' || ddos_protected === '1' || ddos_protected === true) ? 1 : 0;
        const oldDdos = currentServer.ddos_protected ? 1 : 0;
        // Update server including the port if changed and allocation_limit
        await dbRun(
            'UPDATE servers SET name = ?, description = ?, ram = ?, cpu = ?, disk = ?, server_ip = ?, ip_alias = ?, port_alias = ?, port = ?, owner_id = ?, startup_command = ?, backup_limit = ?, allocation_limit = ?, ddos_protected = ? WHERE id = ?',
            [name, description, ram, cpu, disk, server_ip, ip_alias, port_alias, port, owner_id, effectiveStartupCommand, parseInt(backup_limit) || 10, parseInt(allocation_limit) || 5, newDdos, serverId]
        );
        if (newDdos !== oldDdos) {
            fireDdosWebhook(newDdos ? 'ddos.protect' : 'ddos.unprotect', {
                id: serverId,
                name,
                node_id: currentServer.node_id,
                port,
                server_ip,
                ip_alias
            }).then(result => {
                if (!result.sent && result.reason !== 'ddos-not-armed') {
                    console.error(`[ddos] ${serverId}: provider webhook failed (${result.reason})`);
                }
            }).catch(err => console.error('[ddos] provider webhook error:', err.message));
        }
        
        // Update server configuration with new port
        if (port !== currentServer.port) {
            try {
                // If node exists, update node_port_allocations to set new port as primary
                if (currentServer.node_id) {
                    await dbRun('UPDATE node_port_allocations SET is_primary = 0 WHERE server_id = ?', [serverId]);
                    await dbRun(
                        `INSERT INTO node_port_allocations (node_id, port, server_id, protocol, is_primary, notes, ip_address, ip_alias)
                         VALUES (?, ?, ?, 'both', 1, 'Primary Allocation', ?, ?)
                         ON CONFLICT(node_id, port) DO UPDATE SET server_id = ?, protocol = 'both', is_primary = 1`,
                        [currentServer.node_id, port, serverId, server_ip || '', ip_alias || '', serverId]
                    );
                }
                await updateServerConfigurationPort(serverId, currentServer.server_type, port);
                console.log(`✅ Updated port for server ${serverId} from ${currentServer.port} to ${port}`);
                
                // Queue properties update to remote node with new port
                const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
                if (server && server.node_id) {
                    try {
                        await queueNodeAction(server.node_id, serverId, 'properties-save', {
                            properties: {
                                'server-port': port
                            },
                            action: 'update_port'
                        });
                        console.log(`📤 Queued port change to ${port} for remote node ${server.node_id}`);
                    } catch (queueErr) {
                        console.warn(`⚠️ Failed to queue port update to remote node: ${queueErr.message}`);
                    }
                }
            } catch (configErr) {
                console.error(`Warning: Could not update configuration files: ${configErr.message}`);
                // Continue anyway - database is updated
            }
        }
        
        // Create notification
        await createNotification(req.session.user.id, 'Server Updated', `Server "${name}" has been updated`, 'info', {
            icon: 'edit',
            type: 'server',
            server_id: serverId,
            action_url: `/admin/servers/${serverId}`,
            action_text: 'View Server'
        });
        
        res.json({ 
            success: true, 
            message: 'Server updated successfully!',
            port: port
        });
    } catch (err) {
        console.error('Update server error:', err);
        res.status(500).json({ error: 'Failed to update server' });
    }
});
app.post('/admin/servers/:id/delete', requireAdmin, async (req, res) => {
    try {
        const serverId = req.params.id;
        console.log('Deleting server:', serverId);
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) {
            return res.status(404).json({ error: 'Server not found' });
        }
        
        // Remote-only architecture: all servers must have node_id
        if (!server.node_id) {
            return res.status(400).json({ error: 'Server has no node assigned - cannot delete server without remote node' });
        }
        
        // Queue delete command to remote node
        const adminDelEgg = parseEggSpec(server);
        try {
            await queueNodeAction(server.node_id, serverId, 'delete', { ...(adminDelEgg ? { egg: adminDelEgg } : {}) });
        } catch (err) {
            console.error(`Failed to queue delete command for node ${server.node_id}:`, err.message);
            return res.status(500).json({ error: 'Failed to queue server deletion on remote node: ' + err.message });
        }
        
        // Delete from database
        await dbRun('DELETE FROM servers WHERE id = ?', [serverId]);
        
        // Delete port allocations
        await dbRun('DELETE FROM node_port_allocations WHERE server_id = ?', [serverId]);
        
        // Create notifications
        await createNotification(req.session.user.id, 'Server Deleted', `Server "${server.name}" has been deleted`, 'danger', {
            icon: 'trash',
            type: 'server'
        });
        
        if (server.owner_id !== req.session.user.id) {
            await createNotification(server.owner_id, 'Server Deleted', `Server "${server.name}" has been deleted`, 'danger', {
                icon: 'trash',
                type: 'server'
            });
        }
        
        logAudit(req, 'server.deleted', 'server', serverId, { name: server.name, type: server.server_type });
        console.log('Server deleted successfully:', serverId);
        res.json({ success: true, message: 'Server deleted successfully' });
    } catch (err) {
        console.error('Delete server error:', err);
        res.status(500).json({ success: false, error: 'Failed to delete server: ' + err.message });
    }
});

// Reinstall server (change version/type with advanced options)
app.post('/admin/servers/:id/reinstall', requireAdmin, async (req, res) => {
    try {
        const serverId = req.params.id;
        const { server_type, version, cleanOptions = {} } = req.body;
        
        if (!server_type || !version) {
            return res.status(400).json({ error: 'Server type and version are required' });
        }
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) {
            return res.status(404).json({ error: 'Server not found' });
        }
        
        // Custom types: resolve the download the same way the create flow does
        let reinstallPayload = { serverType: server_type, version: version, cleanOptions: cleanOptions };
        if (isAppRuntimeType(server_type)) {
            reinstallPayload.runtime = { kind: server_type };
            if (server_type === 'pythonapp') reinstallPayload.runtime.python = normalizePythonVersion(server.python_version || 'any') || 'any';
            if (server_type === 'nodeapp' && server.startup_command) reinstallPayload.startup_command = server.startup_command;
            if (server_type === 'pythonapp' && server.startup_command) reinstallPayload.startup_command = server.startup_command;
        }
        const customType = await getCustomType(server_type);
        if (customType && customType.source === 'pelican') {
            let stored = {};
            try { stored = JSON.parse(server.egg_config || '{}') || {}; } catch { stored = {}; }
            try {
                const spec = buildEggSpecFromType(customType, { image: stored.image, envOverrides: stored.env });
                // buildEggSpecFromType only applies env overrides to user_editable
                // variables, so a stored value for a hidden (secret) variable would be
                // silently reset to the type default here. The stored env is the
                // server's own state, not user input — keep it for every variable the
                // type still declares.
                if (stored.env && typeof stored.env === 'object' && spec.env && typeof spec.env === 'object') {
                    for (const key of Object.keys(spec.env)) {
                        const ov = stored.env[key];
                        if (ov != null && String(ov) !== '') spec.env[key] = String(ov).replace(/[\r\n\0]/g, '').slice(0, 500);
                    }
                }
                // Admin edits to the running container's startup/stop commands
                // (Egg Runtime card) must survive a reinstall — the type's
                // import-time values are the defaults, not an override.
                if (typeof stored.startup_raw === 'string' && stored.startup_raw.trim()) spec.startup_raw = stored.startup_raw.slice(0, 1500);
                if (typeof stored.stop_command === 'string' && stored.stop_command.trim()) spec.stop_command = stored.stop_command.slice(0, 100);
                reinstallPayload.egg = spec;
                await dbRun('UPDATE servers SET egg_config = ? WHERE id = ?', [JSON.stringify(spec), serverId]);
            } catch (err) {
                return res.status(400).json({ error: 'Could not build egg runtime for reinstall: ' + err.message });
            }
        } else if (customType && customType.source !== 'pelican' && !SERVER_SOFTWARE[server_type]) {
            try {
                const resolved = await resolveCustomDownload(customType, version);
                reinstallPayload.custom_download = resolved.url;
                reinstallPayload.custom_filename = customType.filename || 'server.jar';
                reinstallPayload.custom_config = customType.config_template || 'mc_properties';
                reinstallPayload.custom_key = customType.key;
            } catch (err) {
                return res.status(400).json({ error: `Could not resolve a download for ${customType.name} (${version}): ${err.message}` });
            }
        }

        // Queue a 'reinstall' command to the remote node daemon
        console.log(`📤 Queuing reinstall command for remote node ${server.node_id}...`);
        try {
            await queueNodeAction(server.node_id, serverId, 'reinstall', reinstallPayload);
            
            logAudit(req, 'server.reinstalled', 'server', serverId, { serverType: server_type, version });
            res.json({
                success: true,
                message: `✅ Server reinstall queued on remote node. Changes will be applied shortly.`,
                version: version
            });
        } catch (err) {
            console.error(`Failed to queue reinstall command for node ${server.node_id}:`, err.message);
            return res.status(500).json({ error: 'Failed to queue reinstall on remote node: ' + err.message });
        }
    } catch (err) {
        console.error('Reinstall server error:', err);
        res.status(500).json({ error: 'Failed to reinstall server: ' + err.message });
    }
});

// Admin audit log viewer
app.get('/admin/audit-log', requireAdmin, async (req, res) => {
    try {
        const actionFilter = String(req.query.action || '').trim().slice(0, 80);
        const entityFilter = String(req.query.entity || '').trim().slice(0, 40);
        const where = [];
        const params = [];
        if (actionFilter) { where.push('action LIKE ?'); params.push('%' + actionFilter + '%'); }
        if (entityFilter) { where.push('entity_type = ?'); params.push(entityFilter); }
        const whereSql = where.length ? ('WHERE ' + where.join(' AND ')) : '';
        const rows = await dbAll(`SELECT id, actor_user_id, actor_name, action, entity_type, entity_id, details, created_at FROM admin_audit_log ${whereSql} ORDER BY id DESC LIMIT 200`, params);
        const entityTypes = await dbAll("SELECT DISTINCT entity_type FROM admin_audit_log WHERE entity_type IS NOT NULL ORDER BY entity_type");
        res.render('admin/audit-log', await getTemplateVars(req, null, {
            currentPage: 'admin-audit-log',
            title: 'Audit Log',
            rows,
            actionFilter,
            entityFilter,
            entityTypes: entityTypes.map(r => r.entity_type)
        }));
    } catch (err) {
        console.error('Audit log page error:', err);
        res.status(500).render('error', await getTemplateVars(req, null, { message: 'Failed to load the audit log', status: 500, title: 'Error' }));
    }
});

// ================================================
// EGGS (pelican-eggs/eggs catalog) — trusted refresh, reviewed import
// ================================================

function eggImportedKeys() {
    return dbAll("SELECT key FROM custom_server_types WHERE source = 'pelican'").then(rows => new Set(rows.map(r => r.key)));
}


// Parse the admin "Egg runtime images" textarea (one `Label = image` per line)
// into an ordered object. The first line is the default image for new servers.
// Returns { value, error } — `value` is undefined when the field was not posted
// (callers keep the stored images). Image refs must look like container refs;
// labels are free text but single-line and capped.
const EGG_IMAGE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._\-\/:@=]{0,299}$/;
function parseEggImagesInput(raw) {
    if (raw === undefined || raw === null) return { value: undefined };
    const lines = String(raw).split(/\r?\n/);
    const out = {};
    let used = 0;
    for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        used += 1;
        if (used > 40) return { error: 'Too many images (max 40).' };
        const eq = t.indexOf('=');
        if (eq === -1) return { error: 'Each line must be "Label = image" — missing "=" in: ' + t.slice(0, 60) };
        const label = t.slice(0, eq).trim().slice(0, 120);
        const image = t.slice(eq + 1).trim();
        if (!label) return { error: 'Image label missing for: ' + image.slice(0, 60) };
        if (!image) return { error: 'Image missing for label: ' + label };
        if (!EGG_IMAGE_REF_RE.test(image) || image.includes('..')) {
            return { error: 'Not a valid image reference: ' + image.slice(0, 80) };
        }
        // Require a tag or @digest — bare registry/repo names are ambiguous.
        const lastSeg = image.split('/').pop();
        if (!lastSeg.includes(':') && !image.includes('@')) {
            return { error: 'Image needs a tag (or @digest): ' + image.slice(0, 80) };
        }
        if (!Object.prototype.hasOwnProperty.call(out, label)) out[label] = image;
    }
    if (!Object.keys(out).length) return { error: 'At least one "Label = image" line is required.' };
    return { value: out };
}

// JSON for the create form's dynamic egg panel (image picker + variables)
app.get('/api/server-types/:key/egg', requireAdmin, async (req, res) => {
    try {
        const type = await getCustomType(String(req.params.key || '').toLowerCase(), true);
        if (!type || type.source !== 'pelican') return res.status(404).json({ error: 'Egg not found' });
        let dockerImages = {}, variables = [];
        try { dockerImages = JSON.parse(type.docker_images || '{}') || {}; } catch {}
        try { variables = JSON.parse(type.variables || '[]') || []; } catch {}
        res.json({
            success: true,
            name: type.name,
            description: type.description,
            enabled: Number(type.enabled) === 1,
            docker_images: Object.entries(dockerImages).map(([label, image]) => ({ label, image })),
            variables: (Array.isArray(variables) ? variables : []).map(v => ({
                name: v.name,
                description: v.description,
                env_variable: v.env_variable,
                default_value: v.default_value,
                user_viewable: v.user_viewable !== false,
                user_editable: v.user_editable !== false
            }))
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load egg details' });
    }
});

// Library browser
app.get('/admin/eggs', requireAdmin, async (req, res) => {
    try {
        const q = String(req.query.q || '').trim().toLowerCase();
        const category = String(req.query.category || '').trim();
        const info = eggsLib.cacheInfo();
        let eggs = eggsLib.listEggs();
        if (category) eggs = eggs.filter(e => e.category === category);
        if (q) eggs = eggs.filter(e => (e.name + ' ' + (e.description || '') + ' ' + (e.author || '')).toLowerCase().includes(q));
        const imported = await eggImportedKeys();
        const categories = [...new Set(eggsLib.listEggs().map(e => e.category))].sort();
        res.render('admin/eggs', await getTemplateVars(req, null, {
            eggs,
            categories,
            imported,
            info,
            q,
            category,
            currentPage: 'admin-eggs',
            title: 'Eggs Library',
            msg: req.query.msg || ''
        }));
    } catch (err) {
        console.error('Eggs page error:', err);
        res.status(500).render('error', await getTemplateVars(req, null, { message: 'Failed to load eggs', status: 500, title: 'Error' }));
    }
});

// Refresh the catalog from github.com/pelican-eggs/eggs
app.post('/admin/eggs/refresh', requireAdmin, async (req, res) => {
    try {
        const result = await eggsLib.refreshEggsCache();
        logAudit(req, 'eggs.refreshed', 'eggs', null, { count: result.count, skipped: result.skipped });
        res.redirect('/admin/eggs?msg=' + encodeURIComponent(`Catalog refreshed — ${result.count} eggs (${result.skipped} skipped).`));
    } catch (err) {
        console.error('Egg refresh failed:', err);
        logAudit(req, 'eggs.refresh-failed', 'eggs', null, { error: err.message });
        res.redirect('/admin/eggs?msg=' + encodeURIComponent('Refresh failed: ' + err.message + ' (note: the refresh downloads from codeload.github.com — if the panel runs behind a TLS-intercepting proxy, set NODE_EXTRA_CA_CERTS)'));
    }
});

// Import one cached egg as a DISABLED draft custom type for review
app.post('/admin/eggs/import', requireAdmin, async (req, res) => {
    try {
        const key = String(req.body.key || '').trim();
        const egg = eggsLib.getEgg(key);
        if (!egg) return res.redirect('/admin/eggs?msg=' + encodeURIComponent('That egg is not in the cache — refresh the catalog first.'));
        const existing = await dbGet('SELECT id, name FROM custom_server_types WHERE key = ?', [egg.key]);
        if (existing) {
            return res.redirect('/admin/server-types?edit=' + existing.id + '&msg=' + encodeURIComponent('"' + existing.name + '" is already imported — review it below.'));
        }
        const now = new Date().toISOString();
        const insert = await dbRun(`INSERT INTO custom_server_types
            (key, name, description, category, icon, color, versions_url, versions_path, version_field, version_filter_field, version_filter_value, version_sort, limit_versions, builds_url, builds_path, build_id_field, build_url_field, download_url, filename, config_template, startup_command, enabled, source, egg_key, docker_images, variables, install_script, install_container, install_entrypoint, startup_raw, stop_command, egg_features, author, config_files, install_trusted, created_at, updated_at)
            VALUES (?,?,?,?,?,?,NULL,'versions',NULL,NULL,NULL,'none',30,NULL,'','id',NULL,?,'server.jar','none','',0,'pelican',?,?,?,?,?,?,?,?,?,?,?,0,?,?)`,
            [
                egg.key,
                egg.name,
                egg.description || '',
                'Eggs · ' + (egg.category || 'eggs'),
                'fas fa-egg',
                '#f5c518',
                'egg://' + egg.key, // placeholder — egg types run their docker image, never a direct URL
                egg.key,
                JSON.stringify(egg.dockerImages || {}),
                JSON.stringify(egg.variables || []),
                egg.installScript || null,
                egg.installImage || null,
                egg.installEntrypoint || 'ash',
                egg.startup || '',
                egg.stopCommand || '^C',
                JSON.stringify(egg.features || []),
                egg.author || '',
                JSON.stringify(egg.files || []),
                now, now
            ]);
        const newId = insert && insert.lastID;
        logAudit(req, 'egg.imported', 'server-type', newId, { key: egg.key, name: egg.name, category: egg.category });
        res.redirect('/admin/server-types?edit=' + newId + '&msg=' + encodeURIComponent(`Imported "${egg.name}" as a DISABLED draft — review images, variables, install script and the auto-patch table, then enable.`));
    } catch (err) {
        console.error('Egg import failed:', err);
        res.redirect('/admin/eggs?msg=' + encodeURIComponent('Import failed: ' + err.message));
    }
});

// ================================================
// ADMIN SERVER TYPES ROUTES (data-driven custom types)
// ================================================
const CUSTOM_TYPE_KEY_RE = /^[a-z0-9_-]{2,32}$/;
const CUSTOM_TYPE_ICON_RE = /^fa[srb]? fa-[a-z0-9-]+$/i;
const CUSTOM_TYPE_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const RESERVED_TYPE_KEYS = new Set(['app', 'custom', 'none', 'egg']);

function normalizeCustomTypeBody(body) {
    const out = {};
    out.name = String(body.name || '').trim().slice(0, 80);
    if (!out.name) return { error: 'Name is required.' };
    if (body.id) {
        out.id = parseInt(body.id, 10);
        if (!Number.isFinite(out.id)) return { error: 'Invalid type id.' };
    }
    const keyRaw = String(body.key || '').trim().toLowerCase();
    if (!CUSTOM_TYPE_KEY_RE.test(keyRaw)) return { error: 'Key must be 2–32 chars of lowercase letters, numbers, - or _.' };
    if (SERVER_SOFTWARE[keyRaw] || RESERVED_TYPE_KEYS.has(keyRaw)) {
        return { error: `"${keyRaw}" is a reserved type key — pick another.` };
    }
    out.key = keyRaw;
    out.description = String(body.description || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    out.category = String(body.category || 'Custom').trim().slice(0, 60) || 'Custom';
    out.icon = CUSTOM_TYPE_ICON_RE.test(String(body.icon || '').trim()) ? String(body.icon).trim() : 'fas fa-cube';
    out.color = CUSTOM_TYPE_COLOR_RE.test(String(body.color || '').trim()) ? String(body.color).trim() : '#4CAF50';
    out.versions_url = String(body.versions_url || '').trim().slice(0, 500);
    if (out.versions_url && !/^https?:\/\//i.test(out.versions_url)) return { error: 'Version manifest URL must start with http:// or https://.' };
    out.versions_path = String(body.versions_path == null ? 'versions' : body.versions_path).trim().slice(0, 120);
    out.version_field = String(body.version_field || '').trim().slice(0, 60);
    out.version_filter_field = String(body.version_filter_field || '').trim().slice(0, 60);
    out.version_filter_value = String(body.version_filter_value || '').trim().slice(0, 60);
    out.version_sort = CUSTOM_TYPE_SORTS.includes(body.version_sort) ? body.version_sort : 'none';
    out.limit_versions = Math.max(1, Math.min(200, parseInt(body.limit_versions, 10) || 30));
    out.builds_url = String(body.builds_url || '').trim().slice(0, 500);
    if (out.builds_url && !/^https?:\/\//i.test(out.builds_url)) return { error: 'Builds URL must start with http:// or https://.' };
    out.builds_path = String(body.builds_path || '').trim().slice(0, 120);
    out.build_id_field = String(body.build_id_field || 'id').trim().slice(0, 60) || 'id';
    out.build_url_field = String(body.build_url_field || '').trim().slice(0, 60);
    out.download_url = String(body.download_url || '').trim().slice(0, 500);
    if (!out.download_url) return { error: 'Download URL is required.' };
    if (!/^https?:\/\//i.test(out.download_url)) return { error: 'Download URL must start with http:// or https://.' };
    // filename: bare file name only — the daemon stores it inside the server dir
    const fn = String(body.filename || 'server.jar').trim();
    out.filename = /^[^\\/:*?"<>|\s]{1,80}$/.test(fn) ? fn : null;
    if (!out.filename) return { error: 'Filename must be a plain file name like server.jar (no folders).' };
    out.config_template = CUSTOM_TYPE_TEMPLATES.includes(body.config_template) ? body.config_template : 'mc_properties';
    out.startup_command = String(body.startup_command || '').replace(/[\r\n\0]/g, '').slice(0, 300);
    out.enabled = (body.enabled === 'on' || body.enabled === 'true' || body.enabled === true || body.enabled === '1') ? 1 : 0;
    return { value: out };
}

// List + create/edit form
app.get('/admin/server-types', requireAdmin, async (req, res) => {
    try {
        const types = await listCustomTypes(true);
        const usageRows = await dbAll('SELECT server_type, COUNT(*) AS c FROM servers GROUP BY server_type');
        const counts = {};
        for (const u of usageRows) counts[u.server_type] = u.c;
        const editId = parseInt(req.query.edit, 10);
        const editType = Number.isFinite(editId) ? (types.find(t => t.id === editId) || null) : null;
        res.render('admin/server-types', await getTemplateVars(req, null, {
            types,
            counts,
            editType,
            currentPage: 'admin-server-types',
            title: 'Server Types',
            msg: req.query.msg || ''
        }));
    } catch (err) {
        console.error('Server types page error:', err);
        res.status(500).render('error', await getTemplateVars(req, null, { message: 'Failed to load server types', status: 500, title: 'Error' }));
    }
});

// Save (create or edit)
app.post('/admin/server-types/save', requireAdmin, async (req, res) => {
    try {
        // Egg drafts use a reduced form (no download URL) — peel them off before full validation.
        const bodyForId = req.body || {};
        const pelicanId = parseInt(bodyForId.id || '0', 10);
        const pelicanExisting = Number.isFinite(pelicanId) && pelicanId > 0
            ? await dbGet('SELECT * FROM custom_server_types WHERE id = ?', [pelicanId])
            : null;
        if (pelicanExisting && pelicanExisting.source === 'pelican') {
            const name = String(bodyForId.name || '').trim().slice(0, 80);
            if (!name) return res.redirect('/admin/server-types?edit=' + pelicanId + '&msg=' + encodeURIComponent('Name is required.'));
            const icon = /^fa[srb]? fa-[a-z0-9-]+$/i.test(String(bodyForId.icon || '').trim()) ? String(bodyForId.icon).trim() : (pelicanExisting.icon || 'fas fa-egg');
            const color = /^#[0-9a-fA-F]{6}$/.test(String(bodyForId.color || '').trim()) ? String(bodyForId.color).trim() : (pelicanExisting.color || '#f5c518');
            const trust = (bodyForId.install_trusted === 'on' || bodyForId.install_trusted === 'true' || bodyForId.install_trusted === '1') ? 1 : 0;
            const enabled = (bodyForId.enabled === 'on' || bodyForId.enabled === 'true' || bodyForId.enabled === '1') ? 1 : 0;
            const category = String(bodyForId.category || 'Eggs').trim().slice(0, 60) || 'Eggs';
            const description = String(bodyForId.description || '').replace(/\s+/g, ' ').trim().slice(0, 500);
            const imgs = parseEggImagesInput(bodyForId.egg_images);
            if (imgs.error) return res.redirect('/admin/server-types?edit=' + pelicanId + '&msg=' + encodeURIComponent(imgs.error));
            const now = new Date().toISOString();
            if (imgs.value !== undefined) {
                await dbRun(`UPDATE custom_server_types SET name=?, description=?, category=?, icon=?, color=?, enabled=?, install_trusted=?, docker_images=?, updated_at=? WHERE id=? AND source='pelican'`,
                    [name, description, category, icon, color, enabled, trust, JSON.stringify(imgs.value), now, pelicanId]);
            } else {
                await dbRun(`UPDATE custom_server_types SET name=?, description=?, category=?, icon=?, color=?, enabled=?, install_trusted=?, updated_at=? WHERE id=? AND source='pelican'`,
                    [name, description, category, icon, color, enabled, trust, now, pelicanId]);
            }
            logAudit(req, 'egg.reviewed', 'server-type', pelicanId, { name, install_trusted: trust, enabled, images_updated: imgs.value !== undefined ? Object.keys(imgs.value).length : 0 });
            return res.redirect('/admin/server-types?edit=' + pelicanId + '&msg=' + encodeURIComponent(`Saved "${name}".`));
        }

        const { error, value } = normalizeCustomTypeBody(req.body || {});
        if (error) return res.redirect('/admin/server-types?msg=' + encodeURIComponent(error));
        const now = new Date().toISOString();
        if (value.id) {
            const existing = await dbGet('SELECT * FROM custom_server_types WHERE id = ?', [value.id]);
            if (!existing) return res.redirect('/admin/server-types?msg=' + encodeURIComponent('That type no longer exists.'));
            if (existing.source === 'pelican') {
                // Egg types: most runtime fields stay import-managed, but the
                // declared docker_images ARE editable here (see parseEggImagesInput).
                // Only cosmetics, enable, the install-script trust flag, and the image list are editable.
                const trust = (req.body.install_trusted === 'on' || req.body.install_trusted === 'true' || req.body.install_trusted === '1') ? 1 : 0;
                const imgs = parseEggImagesInput(req.body.egg_images);
                if (imgs.error) return res.redirect('/admin/server-types?edit=' + value.id + '&msg=' + encodeURIComponent(imgs.error));
                if (imgs.value !== undefined) {
                    await dbRun(`UPDATE custom_server_types SET name=?, description=?, category=?, icon=?, color=?, enabled=?, install_trusted=?, docker_images=?, updated_at=? WHERE id=? AND source='pelican'`,
                        [value.name, value.description, value.category, value.icon, value.color, value.enabled, trust, JSON.stringify(imgs.value), now, value.id]);
                } else {
                    await dbRun(`UPDATE custom_server_types SET name=?, description=?, category=?, icon=?, color=?, enabled=?, install_trusted=?, updated_at=? WHERE id=? AND source='pelican'`,
                        [value.name, value.description, value.category, value.icon, value.color, value.enabled, trust, now, value.id]);
                }
                logAudit(req, 'egg.reviewed', 'server-type', value.id, { name: value.name, install_trusted: trust, enabled: value.enabled, images_updated: imgs.value !== undefined ? Object.keys(imgs.value).length : 0 });
                return res.redirect('/admin/server-types?edit=' + value.id + '&msg=' + encodeURIComponent(`Saved "${value.name}".`));
            }
            await dbRun(`UPDATE custom_server_types SET name=?, description=?, category=?, icon=?, color=?, versions_url=?, versions_path=?, version_field=?, version_filter_field=?, version_filter_value=?, version_sort=?, limit_versions=?, builds_url=?, builds_path=?, build_id_field=?, build_url_field=?, download_url=?, filename=?, config_template=?, startup_command=?, enabled=?, updated_at=? WHERE id=?`,
                [value.name, value.description, value.category, value.icon, value.color, value.versions_url || null, value.versions_path, value.version_field || null, value.version_filter_field || null, value.version_filter_value || null, value.version_sort, value.limit_versions, value.builds_url || null, value.builds_path, value.build_id_field, value.build_url_field || null, value.download_url, value.filename, value.config_template, value.startup_command, value.enabled, now, value.id]);
            logAudit(req, 'server-type.saved', 'server-type', value.id, { key: value.key, name: value.name });
            return res.redirect('/admin/server-types?msg=' + encodeURIComponent(`Saved "${value.name}".`));
        }
        // Key immutable after creation — check collision on insert only
        try {
            await dbRun(`INSERT INTO custom_server_types
                (key, name, description, category, icon, color, versions_url, versions_path, version_field, version_filter_field, version_filter_value, version_sort, limit_versions, builds_url, builds_path, build_id_field, build_url_field, download_url, filename, config_template, startup_command, enabled)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                [value.key, value.name, value.description, value.category, value.icon, value.color, value.versions_url || null, value.versions_path, value.version_field || null, value.version_filter_field || null, value.version_filter_value || null, value.version_sort, value.limit_versions, value.builds_url || null, value.builds_path, value.build_id_field, value.build_url_field || null, value.download_url, value.filename, value.config_template, value.startup_command, value.enabled]);
        } catch (insErr) {
            if (/unique/i.test(insErr.message || '')) {
                return res.redirect('/admin/server-types?msg=' + encodeURIComponent(`Key "${value.key}" is already in use.`));
            }
            throw insErr;
        }
        logAudit(req, 'server-type.created', 'server-type', value.key, { name: value.name });
        res.redirect('/admin/server-types?msg=' + encodeURIComponent(`Added "${value.name}".`));
    } catch (err) {
        console.error('Save custom server type error:', err);
        const msg = 'Save failed: ' + err.message;
        res.redirect('/admin/server-types?msg=' + encodeURIComponent(msg));
    }
});

// Delete (blocked while servers use the type)
app.post('/admin/server-types/:id/delete', requireAdmin, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const type = await dbGet('SELECT key, name FROM custom_server_types WHERE id = ?', [id]);
        if (!type) return res.redirect('/admin/server-types?msg=' + encodeURIComponent('That type no longer exists.'));
        const inUse = await dbGet('SELECT COUNT(*) AS c FROM servers WHERE server_type = ?', [type.key]);
        if ((inUse && inUse.c) > 0) {
            return res.redirect('/admin/server-types?msg=' + encodeURIComponent(`"${type.key}" is used by ${inUse.c} server(s) — disable it instead of deleting.`));
        }
        await dbRun('DELETE FROM custom_server_types WHERE id = ?', [id]);
        logAudit(req, 'server-type.deleted', 'server-type', id, { key: type.key, name: type.name });
        res.redirect('/admin/server-types?msg=' + encodeURIComponent(`Deleted "${type.name}".`));
    } catch (err) {
        res.redirect('/admin/server-types?msg=' + encodeURIComponent('Delete failed: ' + err.message));
    }
});

// Toggle enabled
app.post('/admin/server-types/:id/toggle', requireAdmin, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const existing = await dbGet('SELECT enabled, name FROM custom_server_types WHERE id = ?', [id]);
        if (!existing) return res.redirect('/admin/server-types?msg=' + encodeURIComponent('That type no longer exists.'));
        await dbRun('UPDATE custom_server_types SET enabled = CASE WHEN enabled = 1 THEN 0 ELSE 1 END, updated_at = datetime("now") WHERE id = ?', [id]);
        logAudit(req, 'server-type.toggled', 'server-type', id, { name: existing.name, enabled: existing.enabled ? 0 : 1 });
        res.redirect('/admin/server-types');
    } catch (err) {
        res.redirect('/admin/server-types?msg=' + encodeURIComponent('Toggle failed: ' + err.message));
    }
});

// Validate a config WITHOUT saving it (used by the Preview button): resolve
// the newest version's download URL and check it's fetchable.
app.post('/admin/server-types/preview', requireAdmin, async (req, res) => {
    try {
        const body = req.body || {};
        let draft = null;
        if (body.id) {
            draft = await dbGet('SELECT * FROM custom_server_types WHERE id = ?', [parseInt(body.id, 10)]);
            if (!draft) return res.status(404).json({ error: 'Type not found' });
        } else {
            const { error, value } = normalizeCustomTypeBody(body);
            if (error) return res.status(400).json({ error });
            draft = value;
        }
        if (draft.source === 'pelican' || String(draft.download_url || '').startsWith('egg://')) {
            let versions = [];
            try { versions = draft.versions_url ? await fetchCustomTypeVersions(draft, 10) : []; } catch {}
            return res.json({ ok: true, egg: true, latestVersion: null, url: null, reachable: null, contentLength: null, versions,
                note: 'Imported egg — it installs from its docker image and install script, not from a direct download URL.' });
        }
        const resolved = await resolveCustomDownload(draft, 'latest');
        let reachable = false, contentLength = null;
        try {
            const head = await axios.head(resolved.url, { timeout: 15000, maxRedirects: 10, headers: { 'User-Agent': CUSTOM_TYPE_UA } });
            reachable = head.status >= 200 && head.status < 400;
            contentLength = head.headers['content-length'] ? parseInt(head.headers['content-length'], 10) : null;
        } catch {
            // Some CDNs reject HEAD — fall back to a ranged GET
            try {
                const r = await axios.get(resolved.url, { timeout: 15000, maxRedirects: 10, responseType: 'stream', headers: { 'User-Agent': CUSTOM_TYPE_UA, 'Range': 'bytes=0-0' } });
                reachable = r.status >= 200 && r.status < 400;
                if (r.data && typeof r.data.destroy === 'function') r.data.destroy();
            } catch { reachable = false; }
        }
        let versions = [];
        try { versions = draft.versions_url ? await fetchCustomTypeVersions(draft, 10) : []; } catch { /* preview still useful without version list */ }
        res.json({ ok: true, latestVersion: resolved.version, build: resolved.build || null, url: resolved.url, reachable, contentLength, versions });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// ================================================
// PUBLIC STATUS PAGE (no auth) — current state only, computed from live
// node heartbeats. Never leaks IPs, ports, versions or counts of users.
// ================================================
// Shared status snapshot builder — /status renders it as HTML, /status.json
// serves it for external monitors. Never leaks IPs, ports, secrets or user data.
async function buildStatusSnapshot() {
    const rows = await dbAll(`SELECT id, name, enabled, status, last_heartbeat, daemon_version, nodejs_version, os_info FROM nodes WHERE enabled = 1 ORDER BY name`);
    const now = Date.now();

    // Per-node server counts (single query, grouped)
    const counts = new Map();
    try {
        const cRows = await dbAll('SELECT node_id, COUNT(*) AS c FROM servers WHERE node_id IS NOT NULL GROUP BY node_id');
        for (const r of cRows) counts.set(Number(r.node_id), Number(r.c) || 0);
    } catch { /* informational only */ }

    // Sampled uptime from node_metrics (1 row per online minute, 30-day
    // retention): distinct sampled minutes / minutes the node has actually
    // been observed, capped at 1 — a node that appeared 3 hours ago is not
    // punished for the 6.9 days before it existed.
    const coveredMin = (first, capMin) => {
        if (!first) return capMin;
        const iso = String(first).trim().replace(' ', 'T');
        const t = Date.parse(/Z$|[+-]\d\d:?\d\d$/.test(iso) ? iso : iso + 'Z');
        if (isNaN(t)) return capMin;
        return Math.max(1, Math.min(capMin, Math.floor((Date.now() - t) / 60000) + 1));
    };
    const uptime = new Map();
    try {
        const uRows = await dbAll(`SELECT node_id,
            COUNT(DISTINCT strftime('%Y-%m-%d %H:%M', created_at)) AS m24,
            MIN(created_at) AS first24
            FROM node_metrics
            WHERE created_at >= datetime('now', '-1 day')
            GROUP BY node_id`);
        const wRows = await dbAll(`SELECT node_id,
            COUNT(DISTINCT strftime('%Y-%m-%d %H:%M', created_at)) AS m7,
            MIN(created_at) AS first7
            FROM node_metrics
            WHERE created_at >= datetime('now', '-7 days')
            GROUP BY node_id`);
        const week = new Map((wRows || []).map(r => [Number(r.node_id), { m7: Number(r.m7) || 0, first7: r.first7 }]));
        for (const r of uRows || []) {
            const day = Number(r.m24) || 0;
            const w = week.get(Number(r.node_id)) || { m7: 0, first7: null };
            uptime.set(Number(r.node_id), {
                d1: Math.min(1, day / coveredMin(r.first24, 1440)),
                d7: Math.min(1, w.m7 / coveredMin(w.first7, 7 * 1440))
            });
        }
    } catch { /* sampled uptime is optional */ }

    const nodes = rows.map(n => {
        const hb = n.last_heartbeat ? Date.parse(n.last_heartbeat) : null;
        const online = hb !== null && (now - hb) <= NODE_HEARTBEAT_TIMEOUT_MS;
        const drift = (!EXPECTED_AGENT_VERSION || !n.daemon_version)
            ? 'unknown'
            : (String(n.daemon_version) === String(EXPECTED_AGENT_VERSION) ? 'current' : 'outdated');
        return {
            id: n.id,
            name: n.name,
            online,
            lastHeartbeat: n.last_heartbeat || null,
            heartbeatAgeSec: hb == null ? null : Math.max(0, Math.floor((now - hb) / 1000)),
            agentVersion: n.daemon_version || null,
            agentDrift: drift,
            nodeVersion: n.nodejs_version || null,
            serverCount: counts.get(Number(n.id)) || 0,
            uptime: uptime.get(Number(n.id)) || null
        };
    });
    const onlineCount = nodes.filter(n => n.online).length;
    let overall = 'operational';
    if (nodes.length > 0 && onlineCount === 0) overall = 'outage';
    else if (nodes.length > 0 && onlineCount < nodes.length) overall = 'degraded';

    let fleetTotal = 0;
    try {
        const r = await dbGet('SELECT COUNT(*) AS c FROM servers');
        fleetTotal = (r && r.c) || 0;
    } catch { /* fleet count is informational only */ }

    // Real DB health probe + process uptime
    let dbLatencyMs = null;
    let dbHealthy = true;
    try {
        const t0 = process.hrtime.bigint();
        await dbGet('SELECT 1 AS ok');
        dbLatencyMs = Number(process.hrtime.bigint() - t0) / 1e6;
    } catch (e) {
        dbHealthy = false;
        overall = 'outage';
    }

    // Maintenance notice (panel-wide)
    let maintenance = { enabled: false, message: '' };
    try {
        const row = await dbGet("SELECT value FROM panel_settings WHERE key = 'maintenanceMode'");
        if (row && row.value) {
            const parsed = JSON.parse(row.value);
            maintenance = {
                enabled: !!(parsed && parsed.enabled),
                message: String((parsed && parsed.message) || '').slice(0, 200)
            };
        }
    } catch { /* maintenance flag optional */ }

    return {
        nodes,
        onlineCount,
        totalNodes: nodes.length,
        fleetTotal,
        overall,
        dbHealthy,
        dbLatencyMs: dbLatencyMs == null ? null : Math.round(dbLatencyMs),
        processUptimeSec: Math.floor(process.uptime()),
        panelVersion: PANEL_VERSION,
        expectedAgentVersion: EXPECTED_AGENT_VERSION || null,
        maintenance,
        generatedAt: new Date().toISOString()
    };
}

app.get('/status', async (req, res) => {
    try {
        const snap = await buildStatusSnapshot();
        res.render('status', await getTemplateVars(req, null, {
            ...snap,
            title: 'Status'
        }));
    } catch (err) {
        console.error('Status page error:', err);
        res.status(500).send('Status is temporarily unavailable');
    }
});

// Machine-readable status for external monitors (Uptime Kuma, etc.)
app.get('/status.json', async (req, res) => {
    try {
        const snap = await buildStatusSnapshot();
        res.set('Cache-Control', 'no-store');
        res.json({
            ok: snap.overall !== 'outage',
            status: snap.overall,
            panel: snap.panelVersion,
            generatedAt: snap.generatedAt,
            maintenance: snap.maintenance.enabled ? { enabled: true, message: snap.maintenance.message || null } : undefined,
            components: {
                panel: 'operational',
                database: snap.dbHealthy ? 'operational' : 'outage',
                nodes: snap.nodes.map(n => ({
                    name: n.name,
                    status: n.online ? 'operational' : 'offline',
                    lastHeartbeat: n.lastHeartbeat,
                    agentVersion: n.agentVersion,
                    agentDrift: n.agentDrift,
                    serverCount: n.serverCount,
                    uptime24h: n.uptime ? Number(n.uptime.d1.toFixed(4)) : null,
                    uptime7d: n.uptime ? Number(n.uptime.d7.toFixed(4)) : null
                }))
            },
            servers: snap.fleetTotal
        });
    } catch (err) {
        console.error('Status JSON error:', err);
        res.status(500).json({ ok: false, status: 'unknown', error: 'Status is temporarily unavailable' });
    }
});

// ================================================
// WEBHOOKS (outgoing admin event notifications)
// ================================================
const WEBHOOK_KNOWN_EVENTS = [
    'server.created', 'server.deleted', 'server.reinstalled', 'server.create_rollback',
    'server-type.created', 'server-type.saved', 'server-type.deleted', 'server-type.toggled',
    'egg.imported', 'egg.reviewed', 'eggs.refreshed'
];

function normalizeWebhookBody(body) {
    const out = {};
    out.name = String(body.name || '').trim().slice(0, 80);
    if (!out.name) return { error: 'Name is required.' };
    out.url = String(body.url || '').trim().slice(0, 500);
    if (!/^https?:\/\//i.test(out.url)) return { error: 'Webhook URL must start with http:// or https://.' };
    out.secret = String(body.secret || '').trim().slice(0, 200);
    let events = body.events;
    if (!Array.isArray(events)) events = events == null ? [] : [String(events)];
    events = events.map(e => String(e).trim()).filter(e => /^[a-z0-9._-]{1,80}$/i.test(e));
    if (events.includes('*') || body.wildcard === 'on') events = ['*'];
    if (!events.length) return { error: 'Select at least one event (or the wildcard).' };
    out.events = JSON.stringify([...new Set(events)].slice(0, 50));
    out.enabled = (body.enabled === 'on' || body.enabled === 'true' || body.enabled === '1') ? 1 : 0;
    if (body.id) {
        out.id = parseInt(body.id, 10);
        if (!Number.isFinite(out.id)) return { error: 'Invalid webhook id.' };
    }
    return { value: out };
}

app.get('/admin/webhooks', requireAdmin, async (req, res) => {
    try {
        const webhooks = await dbAll('SELECT * FROM webhook_endpoints ORDER BY created_at DESC, id DESC');
        res.render('admin/webhooks', await getTemplateVars(req, null, {
            webhooks,
            knownEvents: WEBHOOK_KNOWN_EVENTS,
            currentPage: 'admin-webhooks',
            title: 'Webhooks',
            msg: req.query.msg || ''
        }));
    } catch (err) {
        res.status(500).render('error', await getTemplateVars(req, null, { message: 'Failed to load webhooks', status: 500, title: 'Error' }));
    }
});

app.post('/admin/webhooks/save', requireAdmin, async (req, res) => {
    try {
        const { error, value } = normalizeWebhookBody(req.body || {});
        if (error) return res.redirect('/admin/webhooks?msg=' + encodeURIComponent(error));
        if (value.id) {
            await dbRun('UPDATE webhook_endpoints SET name=?, url=?, secret=?, events=?, enabled=? WHERE id=?',
                [value.name, value.url, value.secret || null, value.events, value.enabled, value.id]);
            logAudit(req, 'webhook.saved', 'webhook', value.id, { name: value.name });
            return res.redirect('/admin/webhooks?msg=' + encodeURIComponent(`Saved "${value.name}".`));
        }
        await dbRun('INSERT INTO webhook_endpoints(name, url, secret, events, enabled) VALUES(?,?,?,?,?)',
            [value.name, value.url, value.secret || null, value.events, value.enabled]);
        logAudit(req, 'webhook.created', 'webhook', value.name, { url: value.url, events: value.events });
        res.redirect('/admin/webhooks?msg=' + encodeURIComponent(`Added "${value.name}".`));
    } catch (err) {
        res.redirect('/admin/webhooks?msg=' + encodeURIComponent('Save failed: ' + err.message));
    }
});

app.post('/admin/webhooks/:id/toggle', requireAdmin, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const ep = await dbGet('SELECT name, enabled FROM webhook_endpoints WHERE id = ?', [id]);
        if (!ep) return res.redirect('/admin/webhooks?msg=' + encodeURIComponent('Webhook not found.'));
        await dbRun('UPDATE webhook_endpoints SET enabled = CASE WHEN enabled = 1 THEN 0 ELSE 1 END WHERE id = ?', [id]);
        logAudit(req, 'webhook.toggled', 'webhook', id, { name: ep.name, enabled: ep.enabled ? 0 : 1 });
        res.redirect('/admin/webhooks');
    } catch (err) {
        res.redirect('/admin/webhooks?msg=' + encodeURIComponent('Toggle failed: ' + err.message));
    }
});

app.post('/admin/webhooks/:id/delete', requireAdmin, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const ep = await dbGet('SELECT name FROM webhook_endpoints WHERE id = ?', [id]);
        await dbRun('DELETE FROM webhook_endpoints WHERE id = ?', [id]);
        if (ep) logAudit(req, 'webhook.deleted', 'webhook', id, { name: ep.name });
        res.redirect('/admin/webhooks?msg=' + encodeURIComponent('Webhook deleted.'));
    } catch (err) {
        res.redirect('/admin/webhooks?msg=' + encodeURIComponent('Delete failed: ' + err.message));
    }
});

// Fire a test event at one endpoint
app.post('/admin/webhooks/:id/test', requireAdmin, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const ep = await dbGet('SELECT * FROM webhook_endpoints WHERE id = ?', [id]);
        if (!ep) return res.redirect('/admin/webhooks?msg=' + encodeURIComponent('Webhook not found.'));
        const testPayload = JSON.stringify({ event: 'webhook.test', ts: new Date().toISOString(), data: { message: 'Hello from AegisPanel — this is a test delivery.', endpoint: ep.name } });
        if (!/^https?:\/\//i.test(String(ep.url || ''))) {
            return res.redirect('/admin/webhooks?msg=' + encodeURIComponent('Webhook URL must start with http:// or https://.'));
        }
        await deliverWebhook(ep, 'webhook.test', testPayload);
        logAudit(req, 'webhook.tested', 'webhook', id, { name: ep.name });
        res.redirect('/admin/webhooks?msg=' + encodeURIComponent('Test event sent — check the delivery status column.'));
    } catch (err) {
        res.redirect('/admin/webhooks?msg=' + encodeURIComponent('Test failed: ' + err.message));
    }
});

// ================================================
// ADMIN NODE MANAGEMENT VIEW ROUTES
// ================================================

// Node monitor — live-ish overview of heartbeat freshness, resource usage,
// agent-version drift and 30 days of resource history (node_metrics).
const METRIC_RANGE_SECONDS = { '24h': 86400, '7d': 7 * 86400, '30d': 30 * 86400 };
const SPARK_BUCKETS = 40;

function sparklinePoints(values, width, height) {
    if (!values || !values.length) return '';
    const max = Math.max(...values, 1);
    const step = values.length > 1 ? width / (values.length - 1) : width;
    return values.map((v, i) => {
        const y = height - (Math.max(0, Math.min(100, Number(v) || 0)) / max) * (height - 4) - 2;
        return `${(i * step).toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
}

function bucketMetricRows(rows, seconds, buckets) {
    const now = Date.now();
    const start = now - seconds * 1000;
    const span = now - start;
    const out = Array.from({ length: buckets }, () => ({ cpu: [], mem: [], disk: [] }));
    for (const r of rows) {
        const t = Date.parse(r.created_at ? String(r.created_at).replace(' ', 'T') + 'Z' : '');
        if (!Number.isFinite(t) || t < start) continue;
        const idx = Math.min(buckets - 1, Math.floor(((t - start) / span) * buckets));
        if (r.cpu_percent != null) out[idx].cpu.push(Number(r.cpu_percent));
        if (r.memory_percent != null) out[idx].mem.push(Number(r.memory_percent));
        if (r.disk_percent != null) out[idx].disk.push(Number(r.disk_percent));
    }
    const series = (sel) => out.map(b => b[sel].length ? Math.round((b[sel].reduce((a, c) => a + c, 0) / b[sel].length) * 10) / 10 : null);
    const avg = (arr) => { const vals = arr.filter(v => v != null); return vals.length ? Math.round(vals.reduce((a, c) => a + c, 0) * 10 / vals.length) / 10 : null; };
    const max = (arr) => { const vals = arr.filter(v => v != null); return vals.length ? Math.max(...vals) : null; };
    const cpu = series('cpu'), mem = series('mem'), disk = series('disk');
    return {
        cpu, mem, disk,
        cpuAvg: avg(cpu), memAvg: avg(mem), diskAvg: avg(disk),
        cpuMax: max(cpu), memMax: max(mem), diskMax: max(disk),
        cpuPoints: sparklinePoints(cpu.map(v => v ?? 0), 320, 44),
        memPoints: sparklinePoints(mem.map(v => v ?? 0), 320, 44),
        diskPoints: sparklinePoints(disk.map(v => v ?? 0), 320, 44),
        samples: rows.length
    };
}

// Node monitor — live-ish overview of heartbeat freshness, resource usage and command activity
app.get('/admin/nodes/monitor', requireAdmin, async (req, res) => {
    try {
        const NODE_HEARTBEAT_TIMEOUT = NODE_HEARTBEAT_TIMEOUT_MS;
        const rangeKey = ['24h', '7d', '30d'].includes(String(req.query.range)) ? String(req.query.range) : '24h';
        const metricRows = await dbAll(
            `SELECT node_id, cpu_percent, memory_percent, disk_percent, created_at FROM node_metrics WHERE created_at >= datetime('now', ?) ORDER BY created_at ASC`,
            [`-${Math.ceil(METRIC_RANGE_SECONDS[rangeKey] / 86400)} days`]
        );
        const metricsByNode = {};
        for (const row of metricRows) (metricsByNode[row.node_id] = metricsByNode[row.node_id] || []).push(row);
        const rows = await dbAll(`SELECT id, name, ip_address, ip_alias, daemon_port, ram_mb, cpu_cores, disk_mb, enabled, status, last_heartbeat, daemon_version, nodejs_version, os_info, resources_json FROM nodes ORDER BY id`);
        const servers = await dbAll(`SELECT node_id, COUNT(*) AS total, SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running FROM servers WHERE node_id IS NOT NULL GROUP BY node_id`);
        const serverMap = {};
        for (const s of servers) serverMap[s.node_id] = { total: s.total, running: s.running || 0 };
        const commands = await dbAll(`SELECT node_id, status, COUNT(*) AS c FROM node_commands GROUP BY node_id, status`);
        const cmdMap = {};
        for (const c of commands) {
            if (!cmdMap[c.node_id]) cmdMap[c.node_id] = {};
            cmdMap[c.node_id][c.status] = c.c;
        }
        const now = Date.now();
        const fmtBytes = (b) => {
            if (b == null || !Number.isFinite(Number(b))) return null;
            const u = ['B', 'KB', 'MB', 'GB', 'TB'];
            let v = Number(b), i = 0;
            while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
            return `${v.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
        };
        const nodes = rows.map(n => {
            let resources = null;
            try { resources = n.resources_json ? JSON.parse(n.resources_json) : null; } catch { resources = null; }
            const hb = n.last_heartbeat ? Date.parse(n.last_heartbeat) : null;
            const ageMs = hb ? now - hb : null;
            const online = n.enabled === 1 && hb !== null && ageMs <= NODE_HEARTBEAT_TIMEOUT;
            // Shape-tolerant resource reading: new agents report a nested
            // resources object with byte counters and percents; pre-1.1.0
            // agents reported {cpu: cores, memory:{totalMb…}} which is not
            // graphable — treat it as "no data" and lean on the version badge.
            const rCpu = resources && typeof resources.cpu === 'object' && resources.cpu ? resources : null;
            const rMem = resources && typeof resources.memory === 'object' && resources.memory ? resources : null;
            const rDisk = resources && resources.disk && typeof resources.disk === 'object' ? resources.disk : null;
            const agentVersion = n.daemon_version || null;
            const agentDrift = !EXPECTED_AGENT_VERSION || !agentVersion ? null : agentVersion !== EXPECTED_AGENT_VERSION;
            return {
                id: n.id,
                name: n.name,
                ip: n.ip_alias || n.ip_address,
                daemonPort: n.daemon_port,
                online,
                enabled: n.enabled === 1,
                status: online ? 'online' : 'offline',
                agentVersion,
                agentDrift,
                expectedAgentVersion: EXPECTED_AGENT_VERSION,
                lastHeartbeat: n.last_heartbeat || null,
                heartbeatAgeSec: ageMs == null ? null : Math.max(0, Math.floor(ageMs / 1000)),
                heartbeatTimeoutSec: Math.floor(NODE_HEARTBEAT_TIMEOUT / 1000),
                daemonVersion: agentVersion,
                nodejsVersion: n.nodejs_version || null,
                osInfo: n.os_info || null,
                limits: { ramMb: n.ram_mb, cpuCores: n.cpu_cores, diskMb: n.disk_mb },
                memory: rMem ? {
                    total: fmtBytes(resources.memory.totalBytes),
                    used: fmtBytes(resources.memory.usedBytes),
                    usedPercent: resources.memory.percent != null ? resources.memory.percent : null
                } : null,
                cpu: rCpu ? {
                    percent: resources.cpu.percent != null ? resources.cpu.percent : null,
                    loadAvg: resources.cpu.loadAvg || null,
                    cores: resources.cpu.cores || null
                } : null,
                disk: rDisk ? {
                    total: fmtBytes(rDisk.totalBytes),
                    used: fmtBytes(rDisk.usedBytes),
                    usedPercent: rDisk.percent != null ? rDisk.percent : null
                } : null,
                hostname: resources && resources.hostname ? resources.hostname : null,
                platform: resources && resources.platform ? resources.platform : null,
                uptimeSec: resources && resources.uptime != null ? resources.uptime : null,
                servers: serverMap[n.id] || { total: 0, running: 0 },
                commands: cmdMap[n.id] || {},
                history: metricsByNode[n.id] ? bucketMetricRows(metricsByNode[n.id], METRIC_RANGE_SECONDS[rangeKey], SPARK_BUCKETS) : null,
                range: rangeKey
            };
        });
    res.render('admin/nodes/monitor', await getTemplateVars(req, null, {
            nodes,
            range: rangeKey,
            expectedAgentVersion: EXPECTED_AGENT_VERSION,
            currentPage: 'admin-nodes-monitor',
            title: 'Node Monitor'
        }));
    } catch (err) {
        console.error('Node monitor error:', err);
        res.status(500).render('error', await getTemplateVars(req, null, { message: 'Failed to load node monitor', status: 500, title: 'Error' }));
    }
});

// Push a self-update to one node's agent. The agent git-fetches the target
// branch, npm-installs, syntax-checks, then restarts via pm2 (falling back to
// exit for systemd/docker supervisors). config.json is untracked, so the live
// node token survives the reset. Rollback is automatic on syntax-check failure.
app.post('/admin/nodes/:id/update-agent', requireAdmin, async (req, res) => {
    try {
        const nodeId = nodeInt(req.params.id, 1, 2147483647, 'nodeId');
        const node = await dbGet('SELECT id, name FROM nodes WHERE id = ? AND enabled = 1', [nodeId]);
        if (!node) return res.status(404).json({ success: false, error: 'Node not found or disabled' });
        const branch = String(req.body?.branch || 'main').trim();
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._\/-]{0,120}$/.test(branch)) {
            return res.status(400).json({ success: false, error: 'Invalid branch name' });
        }
        const commandId = await queueNodeAction(nodeId, null, 'update-agent', { branch });
        logAudit(req, 'node.update_agent_pushed', 'node', String(nodeId), { commandId, branch, node: node.name });
        res.json({ success: true, commandId, message: `Update pushed to ${node.name} (branch ${branch}). The agent will restart and rejoin the fleet — refresh the Node Monitor in ~30s to see the new version.` });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// Start a server transfer to another node (stopped servers only — v1 manual
// move, not failover). Runs in the background; poll transfer-status.
app.post('/admin/servers/:id/transfer', requireAdmin, async (req, res) => {
    try {
        const serverId = nodeInt(req.params.id, 1, 2147483647, 'serverId');
        const targetNodeId = nodeInt(req.body?.targetNodeId, 1, 2147483647, 'targetNodeId');
        // 409 guard + job insertion in ONE synchronous block — no await in
        // between, so two parallel requests cannot both pass the check.
        const existing = serverTransferJob(serverId);
        if (existing && (existing.state === 'starting' || existing.state === 'working')) {
            return res.status(409).json({ success: false, error: 'A transfer is already in progress for this server' });
        }
        const placeholder = { state: 'working', step: 'validating', error: null, startedAt: Date.now(), finishedAt: null, targetNodeId, fromNodeId: null, backupFile: null, port: null, bytes: 0 };
        transferJobs.set(serverId, placeholder);
        const actor = { id: req.session?.user?.id || null, username: req.session?.user?.username || 'admin' };
        // Async part: validate, then do the actual work. runServerTransfer
        // reuses the placeholder job and records failures onto it, so polling
        // always observes one consistent job record.
        (async () => {
            const server = await dbGet('SELECT id, node_id, status FROM servers WHERE id = ?', [serverId]);
            if (!server) { placeholder.state = 'failed'; placeholder.step = 'failed'; placeholder.error = 'Server not found'; placeholder.finishedAt = Date.now(); return; }
            if (Number(server.node_id) === targetNodeId) { placeholder.state = 'failed'; placeholder.step = 'failed'; placeholder.error = 'That is the node this server already lives on'; placeholder.finishedAt = Date.now(); return; }
            const target = await dbGet('SELECT id, enabled FROM nodes WHERE id = ?', [targetNodeId]);
            if (!target || !target.enabled) { placeholder.state = 'failed'; placeholder.step = 'failed'; placeholder.error = 'Target node not found or disabled'; placeholder.finishedAt = Date.now(); return; }
            placeholder.fromNodeId = server.node_id || null;
            await runServerTransfer(serverId, targetNodeId, actor, placeholder);
        })().then(() => {
            console.log(`[transfer] server ${serverId} job finished: ${placeholder.state} ${placeholder.error || ''}`);
        }).catch(err => console.error('[transfer] unhandled:', err));
        res.status(202).json({ success: true, message: 'Transfer started — the server will be moved in the background (backup → download → upload → restore).' });
        return;
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// Poll transfer progress/result for one server.
app.get('/admin/servers/:id/transfer-status', requireAdmin, async (req, res) => {
    try {
        const serverId = nodeInt(req.params.id, 1, 2147483647, 'serverId');
        const job = serverTransferJob(serverId);
        if (!job) return res.json({ success: true, job: null });
        res.json({ success: true, job: { state: job.state, step: job.step, error: job.error, startedAt: job.startedAt, finishedAt: job.finishedAt, targetNodeId: job.targetNodeId, backupFile: job.backupFile, port: job.port, bytes: job.bytes } });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// System health — one screen: panel, DB, nodes (incl. agent-version drift),
// servers, command queue, backups, mail and DDoS status.
app.get('/admin/system-health', requireAdmin, async (req, res) => {
    try {
        const heartbeatTimeout = NODE_HEARTBEAT_TIMEOUT_MS;
        const now = Date.now();
        const nodes = await dbAll('SELECT id, name, status, last_heartbeat, daemon_version, nodejs_version, os_info, resources_json FROM nodes ORDER BY name');
        const nodeHealth = nodes.map(n => {
            const hb = n.last_heartbeat ? Date.parse(n.last_heartbeat) : null;
            const online = n.enabled !== 0 && hb != null && (now - hb) <= heartbeatTimeout;
            let res = null;
            try { res = n.resources_json ? JSON.parse(n.resources_json) : null; } catch { res = null; }
            const cpuPct = res && typeof res.cpu === 'object' && res.cpu ? res.cpu.percent ?? null : null;
            const memPct = res && typeof res.memory === 'object' && res.memory ? res.memory.percent ?? null : null;
            const diskPct = res && res.disk && typeof res.disk === 'object' ? res.disk.percent ?? null : null;
            const drift = !EXPECTED_AGENT_VERSION
                ? 'unknown'
                : (!n.daemon_version ? 'unknown' : (String(n.daemon_version) === String(EXPECTED_AGENT_VERSION) ? 'current' : 'outdated'));
            return {
                id: n.id, name: n.name, online,
                lastHeartbeat: n.last_heartbeat || null,
                daemonVersion: n.daemon_version || null,
                nodejsVersion: n.nodejs_version || null,
                drift, cpuPct, memPct, diskPct
            };
        });
        let dbSizeBytes = null;
        try { dbSizeBytes = fs.statSync(DB_PATH).size; } catch { dbSizeBytes = null; }
        const count = async (sql) => { try { const r = await dbGet(sql); return (r && r.c) || 0; } catch { return 0; } };
        const serverTotal = await count('SELECT COUNT(*) AS c FROM servers');
        const serverRunning = await count("SELECT COUNT(*) AS c FROM servers WHERE status = 'running'");
        const commandsQueued = await count("SELECT COUNT(*) AS c FROM node_commands WHERE status = 'queued'");
        const commandsRunning = await count("SELECT COUNT(*) AS c FROM node_commands WHERE status = 'running'");
        const backupTotal = await count('SELECT COUNT(*) AS c FROM backups');
        const backups24h = await count("SELECT COUNT(*) AS c FROM backups WHERE created_at >= datetime('now','-1 day')");
        const offsiteFailures24h = await count("SELECT COUNT(*) AS c FROM admin_audit_log WHERE action = 'backup.offsite_copy_failed' AND created_at >= datetime('now','-1 day')");
        const failedCommands24h = await count("SELECT COUNT(*) AS c FROM node_commands WHERE status = 'failed' AND created_at >= datetime('now','-1 day')");
        const suspendedServers = await count("SELECT COUNT(*) AS c FROM servers WHERE expiry_suspended = 1");
        const expiring7d = await count("SELECT COUNT(*) AS c FROM servers WHERE expires_at IS NOT NULL AND expires_at != '' AND date(expires_at) <= date('now','+7 days') AND date(expires_at) >= date('now','-1 day') AND (expiry_suspended IS NULL OR expiry_suspended = 0)");
        let lastBackupAt = null;
        try { lastBackupAt = (await dbGet('SELECT MAX(created_at) AS ts FROM backups'))?.ts || null; } catch { lastBackupAt = null; }
        const smtp = getSmtpConfig();
        const ddos = getDdosConfig();
        const driftCount = nodeHealth.filter(n => n.drift === 'outdated').length;
        const nodesOnlineCount = nodeHealth.filter(n => n.online).length;
        // Overall verdict for the top banner. Degraded: any node offline, any
        // agent outdated, recent command/offsite failures or a big queue.
        // Major: every node offline (or no nodes at all with servers expecting them).
        let overall = 'operational';
        const degradedReasons = [];
        if (nodeHealth.length === 0) { degradedReasons.push('no nodes registered'); }
        else if (nodesOnlineCount === 0) { overall = 'major'; degradedReasons.push('no nodes online'); }
        else if (nodesOnlineCount < nodeHealth.length) { degradedReasons.push(`${nodeHealth.length - nodesOnlineCount}/${nodeHealth.length} nodes offline`); }
        if (driftCount > 0) degradedReasons.push(`${driftCount} outdated agent${driftCount === 1 ? '' : 's'}`);
        if (failedCommands24h > 0) degradedReasons.push(`${failedCommands24h} failed command${failedCommands24h === 1 ? '' : 's'} in 24h`);
        if (offsiteFailures24h > 0) degradedReasons.push(`${offsiteFailures24h} offsite backup failure${offsiteFailures24h === 1 ? '' : 's'} in 24h`);
        if (commandsQueued > 10) degradedReasons.push('command queue building up');
        if (overall !== 'major' && degradedReasons.length > 0) overall = 'degraded';
        const health = {
            panelVersion: PANEL_VERSION,
            expectedAgentVersion: EXPECTED_AGENT_VERSION,
            uptimeSec: Math.floor(process.uptime()),
            dbSizeBytes,
            overall,
            degradedReasons,
            failedCommands24h,
            suspendedServers,
            expiring7d,
            generatedAt: new Date().toISOString(),
            nodes: nodeHealth,
            nodesOnline: nodeHealth.filter(n => n.online).length,
            nodesTotal: nodeHealth.length,
            driftCount,
            serverTotal, serverRunning,
            commandsQueued, commandsRunning,
            backupTotal, backups24h, lastBackupAt, offsiteFailures24h,
            smtpEnabled: !!(smtp && smtp.enabled),
            smtpHost: smtp ? smtp.host : '',
            smtpFrom: smtp ? smtp.from : '',
            ddosEnabledPersisted: ddos.enabled,
            ddosArmed: DDOS_ARMED
        };
        res.render('admin/system-health', await getTemplateVars(req, null, {
            health,
            currentPage: 'admin-system-health',
            title: 'System Health'
        }));
    } catch (err) {
        console.error('System health error:', err);
        res.status(500).render('error', await getTemplateVars(req, null, { message: 'Failed to load system health', status: 500, title: 'Error' }));
    }
});

// List nodes
app.get('/admin/nodes', requireAdmin, async (req, res) => {
    try {
        res.render('admin/nodes/index', await getTemplateVars(req, null, {
            currentPage: 'admin-nodes',
            title: 'Node Management'
        }));
    } catch (err) {
        console.error('Nodes page error:', err);
        res.status(500).render('error', await getTemplateVars(req, null, {
            message: 'Failed to load nodes',
            status: 500,
            title: 'Error'
        }));
    }
});

// Create node form
app.get('/admin/nodes/create', requireAdmin, async (req, res) => {
    try {
        res.render('admin/nodes/create', await getTemplateVars(req, null, {
            currentPage: 'admin-nodes',
            title: 'Create Node'
        }));
    } catch (err) {
        console.error('Create node page error:', err);
        res.status(500).render('error', await getTemplateVars(req, null, {
            message: 'Failed to load create form',
            status: 500,
            title: 'Error'
        }));
    }
});

// View node
app.get('/admin/nodes/:id', requireAdmin, async (req, res) => {
    try {
        const nodeId = parseInt(req.params.id);
        if (isNaN(nodeId)) {
            return res.status(400).render('error', await getTemplateVars(req, null, {
                message: 'Invalid node ID',
                status: 400,
                title: 'Error'
            }));
        }
        res.render('admin/nodes/view', await getTemplateVars(req, null, {
            currentPage: 'admin-nodes',
            title: 'Node Details'
        }));
    } catch (err) {
        console.error('View node page error:', err);
        res.status(500).render('error', await getTemplateVars(req, null, {
            message: 'Failed to load node',
            status: 500,
            title: 'Error'
        }));
    }
});

// Edit node form
app.get('/admin/nodes/:id/edit', requireAdmin, async (req, res) => {
    try {
        const nodeId = parseInt(req.params.id);
        if (isNaN(nodeId)) {
            return res.status(400).render('error', await getTemplateVars(req, null, {
                message: 'Invalid node ID',
                status: 400,
                title: 'Error'
            }));
        }
        res.render('admin/nodes/edit', await getTemplateVars(req, null, {
            currentPage: 'admin-nodes',
            title: 'Edit Node'
        }));
    } catch (err) {
        console.error('Edit node page error:', err);
        res.status(500).render('error', await getTemplateVars(req, null, {
            message: 'Failed to load edit form',
            status: 500,
            title: 'Error'
        }));
    }
});

// ================================================
// ADMIN SETTINGS ROUTES
// ================================================
app.get('/admin/settings', requireAdmin, async (req, res) => {
    const uptimeSec = Math.floor(process.uptime());
    const _d = Math.floor(uptimeSec / 86400), _h = Math.floor((uptimeSec % 86400) / 3600), _m = Math.floor((uptimeSec % 3600) / 60);
    const uptimeStr = _d > 0 ? `${_d}d ${_h}h` : (_h > 0 ? `${_h}h ${_m}m` : `${_m}m`);
    res.render('admin/settings', await getTemplateVars(req, null, {
        settings: globalSettings,
        currentPage: 'admin-settings',
        title: 'Panel Settings',
        DB_PATH,
        LOGS_DIR,
        PANEL_VERSION,
        EXPECTED_AGENT_VERSION: typeof EXPECTED_AGENT_VERSION !== 'undefined' ? EXPECTED_AGENT_VERSION : null,
        discordEffective: discordEnabled(),
        discordSource: discordConfig().source,
        nodeVersion: process.versions.node,
        platform: `${process.platform} · ${process.arch}`,
        processPid: process.pid,
        uptimeStr,
        memRssMb: Math.round(process.memoryUsage().rss / 1048576)
    }));
});

// Admin API documentation & token management page
app.get('/admin/api', requireAdmin, async (req, res) => {
    res.render('admin/api', await getTemplateVars(req, null, {
        settings: globalSettings,
        currentPage: 'admin-api',
        title: 'API & Tokens'
    }));
});

// Admin API documentation page — self-contained HTTP reference for self-hosters
app.get('/admin/api-docs', requireAdmin, async (req, res) => {
    res.render('admin/api-docs', await getTemplateVars(req, null, {
        settings: globalSettings,
        currentPage: 'admin-api-docs',
        title: 'API Docs'
    }));
});

// API endpoint to get current settings
app.get('/api/admin/settings', requireAdmin, async (req, res) => {
    try {
        res.json({ success: true, settings: globalSettings });
    } catch (err) {
        console.error('Get settings error:', err);
        res.status(500).json({ error: 'Failed to fetch settings' });
    }
});

// Save offsite backup storage (S3/B2) config — secrets stored as plain text
app.post('/admin/settings/backup-storage', requireAdmin, async (req, res) => {
    try {
        const b = req.body || {};
        const cfg = {
            enabled: b.enabled === true || b.enabled === 'true' || b.enabled === 'on',
            endpoint: String(b.endpoint || '').trim().replace(/\/+$/, ''),
            region: String(b.region || 'us-east-1').trim() || 'us-east-1',
            bucket: String(b.bucket || '').trim(),
            prefix: String(b.prefix || 'aegispanel-backups/').trim() || 'aegispanel-backups/',
            accessKeyId: String(b.accessKeyId || '').trim(),
            secretAccessKey: String(b.secretAccessKey || ''),
            pathStyle: b.pathStyle === true || b.pathStyle === 'true' || b.pathStyle === 'on'
        };
        if (cfg.prefix && !cfg.prefix.endsWith('/')) cfg.prefix += '/';
        cfg.prefix = cfg.prefix.replace(/^\/+/, '');
        const cfgErr = validateBackupStorageConfig(cfg);
        if (cfgErr) return res.status(400).json({ success: false, error: cfgErr });
        globalSettings.backupStorageConfig = cfg;
        await dbRun('INSERT OR REPLACE INTO panel_settings (key, value) VALUES (?, ?)', ['backupStorageConfig', JSON.stringify(cfg)]);
        logAudit(req, 'settings.backup_storage_update', 'settings', 'backupStorageConfig', { enabled: cfg.enabled, endpoint: cfg.endpoint, bucket: cfg.bucket, pathStyle: cfg.pathStyle });
        res.json({ success: true, message: 'Backup storage settings saved' });
    } catch (err) {
        console.error('Update backup storage error:', err);
        res.status(500).json({ success: false, error: 'Failed to save backup storage settings: ' + err.message });
    }
});

// Test offsite backup storage: PUT a tiny probe object, then DELETE it.
// Uses the submitted form values (falls back to the stored secret when the
// secret field is left blank) so admins can validate before saving.
app.post('/admin/settings/backup-storage/test', requireAdmin, async (req, res) => {
    try {
        const b = req.body || {};
        const stored = getBackupStorageConfig() || {};
        const cfg = {
            enabled: true,
            endpoint: String(b.endpoint || '').trim().replace(/\/+$/, ''),
            region: String(b.region || stored.region || 'us-east-1').trim() || 'us-east-1',
            bucket: String(b.bucket || '').trim(),
            prefix: String(b.prefix || stored.prefix || 'aegispanel-backups/').trim() || 'aegispanel-backups/',
            accessKeyId: String(b.accessKeyId || '').trim() || stored.accessKeyId || '',
            secretAccessKey: String(b.secretAccessKey || '') || stored.secretAccessKey || '',
            pathStyle: b.pathStyle === true || b.pathStyle === 'true' || b.pathStyle === 'on'
        };
        if (cfg.prefix && !cfg.prefix.endsWith('/')) cfg.prefix += '/';
        cfg.prefix = cfg.prefix.replace(/^\/+/, '');
        const cfgErr = validateBackupStorageConfig(cfg);
        if (cfgErr) return res.json({ success: false, error: cfgErr });
        const probeKey = `${cfg.prefix}.aegispanel-probe-${Date.now()}.txt`;
        const probeTimeout = { timeoutMs: 30000 };
        await s3SignedRequest(cfg, 'PUT', probeKey, Object.assign({ buffer: Buffer.from('aegispanel backup storage probe\n'), contentType: 'text/plain' }, probeTimeout));
        try { await s3SignedRequest(cfg, 'DELETE', probeKey, probeTimeout); } catch (delErr) {
            // The write succeeded, which is what the admin needs to know; report the leftover probe.
            return res.json({ success: true, warning: `Write OK, but could not delete probe object ${probeKey}: ${delErr.message}. Delete it manually.` });
        }
        res.json({ success: true, message: 'Write and delete probe object both succeeded.' });
    } catch (err) {
        res.json({ success: false, error: err.message });
    }
});

app.post('/admin/settings/renewal', requireAdmin, async (req, res) => {
    try {
        const { userRenewalEnabled, userRenewalDays, defaultLeaseDays } = req.body;

        globalSettings.userRenewalEnabled = userRenewalEnabled === true || userRenewalEnabled === 'true';

        let renewDays = parseInt(userRenewalDays, 10);
        if (isNaN(renewDays) || renewDays < 1 || renewDays > 3650) renewDays = 30;
        globalSettings.userRenewalDays = renewDays;

        let leaseDays = parseInt(defaultLeaseDays, 10);
        if (isNaN(leaseDays) || leaseDays < 0 || leaseDays > 36500) leaseDays = 0;
        globalSettings.defaultLeaseDays = leaseDays;

        await saveGlobalSettings();

        res.json({ success: true, message: 'Server renewal settings updated', settings: globalSettings });
    } catch (err) {
        console.error('Update renewal settings error:', err);
        res.status(500).json({ error: 'Failed to update renewal settings: ' + err.message });
    }
});

// Save SMTP settings (outbound mail: node-offline, backup-failure, renewals)
app.post('/admin/settings/smtp', requireAdmin, async (req, res) => {
    try {
        const b = req.body || {};
        const cfg = {
            enabled: b.enabled === true || b.enabled === 'true' || b.enabled === 'on',
            host: String(b.host || '').trim().slice(0, 200),
            port: Math.min(65535, Math.max(1, parseInt(b.port, 10) || 587)),
            secure: b.secure === true || b.secure === 'true' || b.secure === 'on',
            user: String(b.user || '').trim().slice(0, 200),
            pass: b.pass == null ? '' : String(b.pass).slice(0, 400),
            from: String(b.from || '').trim().slice(0, 200),
            fromName: String(b.fromName || 'AegisPanel').trim().slice(0, 80) || 'AegisPanel'
        };
        if (cfg.enabled) {
            if (!cfg.host) return res.status(400).json({ success: false, error: 'SMTP host is required when mail is enabled.' });
            if (!cfg.from) return res.status(400).json({ success: false, error: 'From address is required when mail is enabled.' });
            if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cfg.from)) return res.status(400).json({ success: false, error: 'From address does not look like an email address.' });
        }
        const reminderDays = parseInt(b.renewalReminderDays, 10);
        globalSettings.smtpConfig = cfg;
        globalSettings.renewalReminderDays = Number.isFinite(reminderDays) ? Math.min(365, Math.max(0, reminderDays)) : 7;
        await dbRun('INSERT OR REPLACE INTO panel_settings (key, value) VALUES (?, ?)', ['smtpConfig', JSON.stringify(cfg)]);
        await dbRun('INSERT OR REPLACE INTO panel_settings (key, value) VALUES (?, ?)', ['renewalReminderDays', JSON.stringify(globalSettings.renewalReminderDays)]);
        logAudit(req, 'settings.smtp_update', 'settings', 'smtpConfig', { enabled: cfg.enabled, host: cfg.host, port: cfg.port, secure: cfg.secure, user: cfg.user ? '***' : '', from: cfg.from });
        res.json({ success: true, message: 'SMTP settings saved', smtpReady: smtpReady() });
    } catch (err) {
        console.error('Update SMTP settings error:', err);
        res.status(500).json({ success: false, error: 'Failed to save SMTP settings: ' + err.message });
    }
});

// Send a test email — defaults to the logged-in admin's own address
app.post('/admin/settings/smtp/test', requireAdmin, async (req, res) => {
    try {
        let to = String((req.body && req.body.to) || '').trim();
        if (!to) {
            try {
                const me = await dbGet('SELECT email FROM users WHERE id = ?', [req.session.user.id]);
                to = (me && me.email) || '';
            } catch { /* handled below */ }
        }
        if (!to) return res.json({ success: false, error: 'Enter a recipient, or give your admin account an email address.' });
        const result = await sendMail({
            to,
            subject: '[AegisPanel] SMTP test',
            text: `This is a test email from your AegisPanel panel (${new Date().toISOString()}).\n\nIf you received it, node-offline alerts, backup-failure alerts and renewal reminders will reach your admins.`
        });
        res.json(result.ok
            ? { success: true, message: `Test email sent to ${to}.` }
            : { success: false, error: result.error || 'Send failed' });
    } catch (err) {
        res.json({ success: false, error: err.message });
    }
});

// Save DDoS protection settings — DISABLED by default; the arming decision
// happens at panel boot, so enabling requires a restart (as documented).
app.post('/admin/settings/ddos', requireAdmin, async (req, res) => {
    try {
        const b = req.body || {};
        const cfg = {
            enabled: b.enabled === true || b.enabled === 'true' || b.enabled === 'on',
            provider: ['webhook'].includes(String(b.provider)) ? String(b.provider) : 'webhook',
            webhookUrl: String(b.webhookUrl || '').trim().slice(0, 500),
            webhookSecret: b.webhookSecret == null ? '' : String(b.webhookSecret).slice(0, 400),
            notes: String(b.notes || '').trim().slice(0, 500)
        };
        if (cfg.enabled && !/^https?:\/\//i.test(cfg.webhookUrl)) {
            return res.status(400).json({ success: false, error: 'DDoS protection needs an http(s) webhook URL when enabled (your shield provider endpoint, e.g. via n8n).' });
        }
        globalSettings.ddosConfig = cfg;
        await dbRun('INSERT OR REPLACE INTO panel_settings (key, value) VALUES (?, ?)', ['ddosConfig', JSON.stringify(cfg)]);
        logAudit(req, 'settings.ddos_update', 'settings', 'ddosConfig', { enabled: cfg.enabled, provider: cfg.provider, webhookUrl: cfg.webhookUrl });
        res.json({ success: true, message: cfg.enabled ? 'DDoS settings saved — restart the panel to arm protection.' : 'DDoS settings saved — disabled. Restart the panel to fully disarm.', armed: DDOS_ARMED });
    } catch (err) {
        console.error('Update DDoS settings error:', err);
        res.status(500).json({ success: false, error: 'Failed to save DDoS settings: ' + err.message });
    }
});

// Save Discord OAuth settings — saved from Admin → Settings → System → Discord.
// Note: saving any field switches Discord login from the env vars to these
// settings; logging in via Discord then needs enabled=true + id + secret.
app.post('/admin/settings/discord', requireAdmin, async (req, res) => {
    try {
        const b = req.body || {};
        const cfg = {
            enabled: b.enabled === true || b.enabled === 'true' || b.enabled === 'on',
            clientId: String(b.clientId || '').trim().slice(0, 40),
            clientSecret: b.clientSecret == null ? '' : String(b.clientSecret).replace(/[\r\n\t]+/g, '').trim().slice(0, 200),
            panelUrl: String(b.panelUrl || '').trim().slice(0, 300).replace(/\/+$/, ''),
            saved: true // markers: this row was written from the settings page
        };
        if (cfg.clientId && !/^\d{15,22}$/.test(cfg.clientId)) {
            return res.status(400).json({ success: false, error: 'Client ID must be the 17–20 digit application ID from the Discord Developer Portal → General Information.' });
        }
        if (cfg.panelUrl && !/^https?:\/\/[^\s]+$/i.test(cfg.panelUrl)) {
            return res.status(400).json({ success: false, error: 'Public panel URL must be an http(s) URL, e.g. https://panel.example.com' });
        }
        if (cfg.enabled && (!cfg.clientId || !cfg.clientSecret)) {
            return res.status(400).json({ success: false, error: 'Client ID and Client Secret are both required to enable Discord login.' });
        }
        globalSettings.discordConfig = cfg;
        await dbRun('INSERT OR REPLACE INTO panel_settings (key, value) VALUES (?, ?)', ['discordConfig', JSON.stringify(cfg)]);
        logAudit(req, 'settings.discord_update', 'settings', 'discordConfig', { enabled: cfg.enabled, clientIdTail: cfg.clientId ? cfg.clientId.slice(-4) : '', panelUrl: cfg.panelUrl, hasSecret: !!cfg.clientSecret });
        res.json({ success: true, message: cfg.enabled ? 'Discord login enabled.' : 'Discord settings saved — the login button stays hidden until enabled.', discordReady: discordEnabled() });
    } catch (err) {
        console.error('Update Discord settings error:', err);
        res.status(500).json({ success: false, error: 'Failed to save Discord settings: ' + err.message });
    }
});

// Validate the entered/saved credentials against Discord itself (HTTP Basic auth
// on the application endpoint). The secret is never logged or returned.
// Validate the Client ID/Secret pair against Discord itself. There is no
// dedicated "ping" endpoint for OAuth2 apps — the documented way to check a
// client_id:client_secret pair is the client credentials grant against the
// token endpoint (HTTP Basic auth). We never store or log the returned token.
// NOTE: GET /oauth2/applications/@me is the *Bot token* endpoint; it 401s for
// valid client secrets — do not "simplify" back to it.
app.post('/admin/settings/discord/test', requireAdmin, async (req, res) => {
    try {
        const b = req.body || {};
        const stored = (globalSettings && globalSettings.discordConfig) || {};
        const clientId = (String(b.clientId || '').replace(/[\r\n\t]+/g, '').trim() || String(stored.clientId || '').trim());
        const clientSecret = (String(b.clientSecret || '').replace(/[\r\n\t]+/g, '').trim() || String(stored.clientSecret || '').replace(/[\r\n\t]+/g, '').trim());
        if (!clientId || !clientSecret) {
            return res.json({ success: false, error: 'Enter both Client ID and Client Secret first (or save them).' });
        }
        // Step 1: client credentials grant (scope identify is allowed for all apps, including teams)
        const tokenRes = await axios.post('https://discord.com/api/v10/oauth2/token',
            new URLSearchParams({ grant_type: 'client_credentials', scope: 'identify' }).toString(), {
                auth: { username: clientId, password: clientSecret },
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                timeout: 10000,
                validateStatus: () => true
            });
        if (tokenRes.status === 401) {
            return res.json({ success: false, error: 'Discord rejected the pair (401). Client ID and Client Secret do not match. Copy the Client Secret from Developer Portal → OAuth2 (the "Client Secret" field — NOT the Bot Token), and make sure you did not reset it after saving (a reset invalidates the old value). Also re-check for a stray space when pasting.' });
        }
        if (tokenRes.status !== 200 || !tokenRes.data || !tokenRes.data.access_token) {
            const msg = tokenRes.data && (tokenRes.data.error_description || tokenRes.data.message || tokenRes.data.error);
            return res.json({ success: false, error: `Discord answered HTTP ${tokenRes.status}${msg ? ': ' + msg : ''}` });
        }
        // Step 2 (best effort): identify the app for a friendlier confirmation.
        let appNote = '';
        try {
            const meRes = await axios.get('https://discord.com/api/v10/oauth2/@me', {
                headers: { Authorization: `Bearer ${tokenRes.data.access_token}` },
                timeout: 10000,
                validateStatus: () => true
            });
            const app = meRes.status === 200 && meRes.data ? meRes.data.application : null;
            if (app && app.name) appNote = ` — app “${app.name}”${app.id ? ' (id ' + app.id + ')' : ''}`;
        } catch { /* identification is best effort only */ }
        const expectedRedirect = `${publicPanelUrl(req)}/auth/discord/callback`;
        return res.json({ success: true, message: `Credentials OK${appNote}. Now register this exact redirect URL in Developer Portal → OAuth2 → Redirects: ${expectedRedirect} (scopes identify + email).` });
    } catch (err) {
        res.json({ success: false, error: 'Could not reach discord.com: ' + err.message });
    }
});

app.post('/admin/settings/general', requireAdmin, async (req, res) => {
    try {
        const { panelName, panelDescription, footerText, registrationEnabled } = req.body;
     
        globalSettings.panelName = panelName || globalSettings.panelName;
        globalSettings.panelDescription = panelDescription || globalSettings.panelDescription;
        globalSettings.footerText = footerText || globalSettings.footerText;
        globalSettings.registrationEnabled = registrationEnabled === 'true' || registrationEnabled === true;
     
        saveGlobalSettings();
     
        res.json({ success: true, message: 'General settings updated', settings: globalSettings });
    } catch (err) {
        console.error('Update general settings error:', err);
        res.status(500).json({ error: 'Failed to update settings: ' + err.message });
    }
});
app.post('/admin/settings/icons', requireAdmin, upload.fields([
    { name: 'siteIcon', maxCount: 1 },
    { name: 'headerIcon', maxCount: 1 }
]), async (req, res) => {
    try {
        const publicDir = path.join(__dirname, 'public');
     
        if (req.files && req.files.siteIcon && req.files.siteIcon.length > 0) {
            const file = req.files.siteIcon[0];
            const ext = path.extname(file.originalname);
            const destPath = path.join(publicDir, 'site-icon' + ext);
         
            fs.renameSync(file.path, destPath);
            globalSettings.siteIcon = '/site-icon' + ext;
        }
     
        if (req.files && req.files.headerIcon && req.files.headerIcon.length > 0) {
            const file = req.files.headerIcon[0];
            const ext = path.extname(file.originalname);
            const destPath = path.join(publicDir, 'header-icon' + ext);
         
            fs.renameSync(file.path, destPath);
            globalSettings.headerIcon = '/header-icon' + ext;
        }
     
        saveGlobalSettings();
     
        res.json({ success: true, message: 'Icons updated successfully', settings: globalSettings });
    } catch (err) {
        console.error('Update icons error:', err);
        res.status(500).json({ error: 'Failed to update icons: ' + err.message });
    }
});
app.post('/admin/settings/theme', requireAdmin, async (req, res) => {
    try {
        const { theme, customCss } = req.body;
     
        globalSettings.theme = theme || 'default';
     
        if (customCss) {
            const cssPath = path.join(__dirname, 'public', 'custom-theme.css');
            fs.writeFileSync(cssPath, customCss, 'utf8');
        }
     
        saveGlobalSettings();
     
        res.json({ success: true, message: 'Theme updated successfully', settings: globalSettings });
    } catch (err) {
        console.error('Update theme error:', err);
        res.status(500).json({ error: 'Failed to update theme: ' + err.message });
    }
});

// Video Background Settings
app.post('/admin/settings/video-background', requireAdmin, async (req, res) => {
    try {
        const { videoBackgroundUrl } = req.body;
        
        // Validate URL format if provided
        if (videoBackgroundUrl && videoBackgroundUrl.trim() !== '') {
            const urlPattern = /^https?:\/\/.+\.(mp4|webm|ogg)$/i;
            if (!urlPattern.test(videoBackgroundUrl)) {
                return res.status(400).json({ 
                    error: 'Invalid video URL. Must be a direct link to .mp4, .webm, or .ogg file' 
                });
            }
        }
        
        // Update global settings
        globalSettings.videoBackgroundUrl = videoBackgroundUrl && videoBackgroundUrl.trim() !== '' 
            ? videoBackgroundUrl.trim() 
            : null;
        
        saveGlobalSettings();
        
        res.json({ 
            success: true, 
            message: videoBackgroundUrl ? 'Video background updated successfully' : 'Video background removed successfully'
        });
    } catch (err) {
        console.error('Update video background error:', err);
        res.status(500).json({ error: 'Failed to update video background' });
    }
});

// API endpoint to validate and fix all server ports (admin only)
app.post('/admin/validate-ports', requireAdmin, async (req, res) => {
    try {
        const result = await validateAndFixAllServerPorts();
        res.json({
            success: true,
            message: 'Port validation completed successfully',
            ...result
        });
    } catch (err) {
        console.error('Error validating ports:', err);
        res.status(500).json({ error: 'Failed to validate ports: ' + err.message });
    }
});

// ================================================
// SERVER RENEW / EXPIRY ROUTES
// ================================================

// User self-renewal (and unrestricted admin renewal) for a server's lease.
// Rules (enforced here, never client-side):
//   - Global toggle userRenewalEnabled must be ON for non-admins
//   - Regular users (owner only) may consume ONE self-renewal per server,
//     tracked by servers.user_renewed_at — further renews are admin-only
//   - An expired/suspended server can be revived once per server by its owner
//     (one-time renewal), or by an administrator (unlimited)
//   - Each renewal extends the expiry by globalSettings.userRenewalDays
//   - Admins bypass the toggle and the one-time limit
app.post('/servers/:id/renew', requireAuth, async (req, res) => {
    try {
        const serverId = parseInt(req.params.id, 10);
        if (!serverId || serverId < 1) return res.status(400).json({ error: 'Invalid server ID' });

        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });

        const user = req.session.user;
        const isAdmin = user.role === 'admin';
        const isOwner = server.owner_id === user.id;
        if (!isAdmin && !isOwner) {
            return res.status(403).json({ error: 'Only the server owner or an administrator can renew this server.' });
        }

        if (!server.expires_at) {
            return res.status(400).json({ error: 'This server has no expiry date, so there is nothing to renew.' });
        }

        // Note: an expired server can still be revived by a regular user's single
        // UNUSED one-time renewal (per panel policy). The checks below enforce
        // toggle + one-time-per-server; admins are unrestricted.
        const addDays = Math.max(1, parseInt(globalSettings.userRenewalDays, 10) || 30);
        const base = Math.max(Date.now(), Date.parse(server.expires_at) || 0);
        const newExpiry = new Date(base + addDays * 86400000).toISOString();

        if (isAdmin) {
            await dbRun("UPDATE servers SET expires_at = ?, expiry_suspended = 0, expiry_reminder_sent_at = NULL, status = CASE WHEN status = 'suspended' THEN 'stopped' ELSE status END WHERE id = ?", [newExpiry, serverId]);
            await createNotification(server.owner_id, 'Server Renewed',
                `Your server "${server.name}" was renewed until ${new Date(newExpiry).toLocaleString()}.`,
                'success', { icon: 'clock', type: 'server', server_id: serverId, action_url: `/servers/${serverId}/dashboard`, action_text: 'Open Server' });
            return res.json({ success: true, expires_at: newExpiry, message: `Server renewed until ${new Date(newExpiry).toLocaleString()}` });
        }

        // Regular user — one-time self-renewal, gated by the global toggle
        if (!globalSettings.userRenewalEnabled) {
            return res.status(403).json({ error: 'Self-renewal is disabled. Please contact an administrator for further renewal.' });
        }
        if (server.user_renewed_at) {
            return res.status(403).json({ error: 'You have already used your one-time server renewal. Please contact an administrator for further renewal.' });
        }

        // Atomic one-time guard: the UPDATE only lands if the renewal was unused,
        // so concurrent requests can't both consume it.
        const renewed = await dbRun("UPDATE servers SET expires_at = ?, expiry_suspended = 0, expiry_reminder_sent_at = NULL, status = CASE WHEN status = 'suspended' THEN 'stopped' ELSE status END, user_renewed_at = CURRENT_TIMESTAMP WHERE id = ? AND user_renewed_at IS NULL", [newExpiry, serverId]);
        if (!renewed || renewed.changes === 0) {
            return res.status(403).json({ error: 'You have already used your one-time server renewal. Please contact an administrator for further renewal.' });
        }
        await createNotification(user.id, 'Server Renewed',
            `Your one-time renewal was applied to "${server.name}". It now expires on ${new Date(newExpiry).toLocaleString()}.`,
            'success', { icon: 'clock', type: 'server', server_id: serverId, action_url: `/servers/${serverId}/dashboard`, action_text: 'Open Server' });
        res.json({ success: true, expires_at: newExpiry, message: `Renewed until ${new Date(newExpiry).toLocaleString()}` });
    } catch (err) {
        console.error('[servers/renew] error:', err);
        res.status(500).json({ error: 'Failed to renew server' });
    }
});

// Admin renewal — unrestricted: custom day extension or clear expiry (lifetime).
// Does NOT touch the user's one-time self-renewal state.
app.post('/admin/servers/:id/renew', requireAdmin, async (req, res) => {
    try {
        const serverId = parseInt(req.params.id, 10);
        if (!serverId || serverId < 1) return res.status(400).json({ error: 'Invalid server ID' });

        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });

        const body = req.body || {};

        if (body.lifetime === true || body.lifetime === 'true') {
            await dbRun("UPDATE servers SET expires_at = NULL, expiry_suspended = 0, expiry_reminder_sent_at = NULL, status = CASE WHEN status = 'suspended' THEN 'stopped' ELSE status END WHERE id = ?", [serverId]);
            await createNotification(server.owner_id, 'Server Renewed',
                `Your server "${server.name}" is now a lifetime server and will never expire.`,
                'success', { icon: 'infinity', type: 'server', server_id: serverId, action_url: `/servers/${serverId}/dashboard`, action_text: 'Open Server' });
            return res.json({ success: true, lifetime: true, message: 'Expiry cleared — the server is now lifetime.' });
        }

        const days = parseInt(body.days, 10);
        if (!days || days < 1 || days > 36500) {
            return res.status(400).json({ error: 'Provide days between 1 and 36500, or lifetime=true.' });
        }
        if (!server.expires_at) {
            return res.status(400).json({ error: 'This server is lifetime and has no expiry to extend. Set an expiry date first.' });
        }
        const base = Math.max(Date.now(), Date.parse(server.expires_at || '') || 0);
        const newExpiry = new Date(base + days * 86400000).toISOString();
        await dbRun("UPDATE servers SET expires_at = ?, expiry_suspended = 0, expiry_reminder_sent_at = NULL, status = CASE WHEN status = 'suspended' THEN 'stopped' ELSE status END WHERE id = ?", [newExpiry, serverId]);
        await createNotification(server.owner_id, 'Server Renewed',
            `Your server "${server.name}" was renewed by an administrator until ${new Date(newExpiry).toLocaleString()}.`,
            'success', { icon: 'clock', type: 'server', server_id: serverId, action_url: `/servers/${serverId}/dashboard`, action_text: 'Open Server' });
        res.json({ success: true, expires_at: newExpiry, message: `Extended by ${days} day(s) — now expires ${new Date(newExpiry).toLocaleString()}.` });
    } catch (err) {
        console.error('[admin/servers/renew] error:', err);
        res.status(500).json({ error: 'Failed to renew server' });
    }
});

// ================================================
// SERVER MANAGEMENT ROUTES
// ================================================
// Server dashboard
app.get('/servers/:id/dashboard', requireAuth, async (req, res) => {
  try {
      const serverId = req.params.id;
      // Check authorization
      if (!await isAuthorized(req, serverId)) {
          return res.status(403).send('Access denied'); // simple fallback
      }
      // Fetch server with node info
      let server = await dbGet('SELECT s.*, n.name AS node_name, n.ip_address AS node_ip, n.ip_alias AS node_ip_alias FROM servers s LEFT JOIN nodes n ON s.node_id = n.id WHERE s.id = ?', [serverId]);
      if (!server) {
          return res.status(404).send('Server not found'); // simple fallback
      }
      
      // ✅ Correct server status if node is offline
      const { status: actualStatus } = await getServerStatus(serverId);
      server.status = actualStatus;
      
      // Get stats using the proper method (handles remote nodes)
      const stats = await getServerStats(serverId);
      
      // Format uptime for display
      let uptime = 'Offline';
      let uptimeSeconds = 0;
      let cpu = 'N/A';
      let memory = 'N/A';
      let onlineCount = 0;
      const running = server.status === 'running';
      
      if (running && stats && stats.uptime > 0) {
          uptimeSeconds = Math.floor(stats.uptime / 1000);
          const days = Math.floor(uptimeSeconds / 86400);
          const hrs = Math.floor((uptimeSeconds % 86400) / 3600);
          const mins = Math.floor((uptimeSeconds % 3600) / 60);
          const secs = uptimeSeconds % 60;
          
          if (days > 0) {
              uptime = `${days}d ${hrs}h ${mins}m`;
          } else if (hrs > 0) {
              uptime = `${hrs}h ${mins}m ${secs}s`;
          } else if (mins > 0) {
              uptime = `${mins}m ${secs}s`;
          } else {
              uptime = `${secs}s`;
          }
          
          // Set CPU and memory from stats
          cpu = (stats.cpu || 0).toFixed(1);
          memory = (stats.ram * 1024 || 0).toFixed(1); // Convert GB to MB
      } else {
          uptime = 'Offline';
      }
      
      onlineCount = onlinePlayers[serverId]?.length || 0;
      
      // Read max-players from server.properties - Remote-only architecture
      let maxPlayers = 20;
      
      // Remote-only: all servers must have node_id
      if (!server.node_id) {
          console.warn(`⚠️ Server ${serverId} has no node_id assigned - using default max-players of 20`);
      } else {
          // Fetch max-players from remote node stats (more reliable, already reads from server.properties)
          try {
              const statsRemote = await remoteNodeRequest(server.node_id, 'GET', `/servers/${serverId}/stats`, { timeoutMs: 5000 });
              if (statsRemote?.maxPlayers) {
                  maxPlayers = Number(statsRemote.maxPlayers) || 20;
                  console.log(`✅ Dashboard: Fetched maxPlayers=${maxPlayers} from stats endpoint`);
              }
          } catch (err) {
              console.warn(`Failed to fetch max-players from remote node ${server.node_id}:`, err.message);
          }
      }
      
      // Load existing latest.log history immediately; Socket.IO appends new lines live.
      let logContent = '';
      try {
          logContent = (await readServerLogLines(serverId, 10000)).join('\n');
      } catch (logErr) {
          console.warn(`Dashboard: could not load latest.log for server ${serverId}:`, logErr.message);
      }
      // Get total servers for footer
      const allServers = await dbAll('SELECT * FROM servers'); // or filter by owner if needed
      const totalServers = allServers.length;
      // Render dashboard
      res.render('servers/dashboard', await getTemplateVars(req, server, {
          uptime,
          cpu,
          memory,
          logContent,
          onlineCount,
          maxPlayers,
          totalServers,
          onlinePlayers: onlinePlayers[serverId] || [],
          currentPage: 'server-dashboard',
          activePage: 'dashboard',
          query: req.query,
          liveStats: liveStats[serverId] || {},
          title: `${server.name} - Dashboard`
      }));
  } catch (err) {
      console.error('Server dashboard error:', err);
      res.status(500).send('Failed to load dashboard'); // fallback to avoid missing error view
  }
});

// Server stats API endpoint
app.get('/servers/:id/stats', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        
        // Check authorization
        if (!await isAuthorized(req, serverId)) {
            return res.status(403).json({ success: false, error: 'Access denied' });
        }
        
        // Fetch server info
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) {
            return res.status(404).json({ success: false, error: 'Server not found' });
        }
        
        // Get stats from getServerStats (which handles remote nodes properly with uptime tracking)
        const stats = await getServerStats(serverId);
        
        // Format response for dashboard
        const response = {
            cpu: Math.round(stats.cpu * 10) / 10 || 0,
            memory: (stats.ram * 1024) || 0, // Convert GB back to MB for display
            memoryPercent: ((stats.ram * 1024) / (server.ram || 8192)) * 100 || 0,
            disk: stats.disk || 0, // Already in percentage
            diskMB: 0, // Not used in current dashboard
            uptime: stats.uptime || 0, // Milliseconds from our tracking system
            players: stats.players || 0,
            maxPlayers: stats.maxPlayers || 20,
            status: server.status || 'stopped'
        };
        
        res.json({ success: true, stats: response });
        
    } catch (err) {
        console.error('Server stats error:', err);
        res.status(500).json({ success: false, error: 'Failed to fetch stats' });
    }
});

// Get initial logs for console page - use query param to avoid routing issues
app.post('/api/console/logs', requireAuth, async (req, res) => {
  try {
    const serverId = req.body.serverId;
    console.log(`📋 Loading initial logs for server ${serverId}`);
    
    if (!await isAuthorized(req, serverId)) {
      return res.status(403).json({ success: false, error: 'Access denied' });
    }
    
    // Remote-only architecture: fetch logs from remote node API
    const logs = await readServerLogLines(serverId, 10000);
    res.json({ success: true, logs });
  } catch (err) {
    console.error('Error getting logs:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Server console
app.get('/servers/:id/console', requireAuth, requirePermission('console'), async (req, res) => {
  try {
      const serverId = req.params.id;
      if (!await isAuthorized(req, serverId)) {
          return res.status(403).render('error', await getTemplateVars(req, null, {
              message: 'Access denied', status: 403, title: 'Error'
          }));
      }

      const server = await dbGet('SELECT s.*, n.name AS node_name, n.ip_address AS node_ip, n.ip_alias AS node_ip_alias FROM servers s LEFT JOIN nodes n ON s.node_id = n.id WHERE s.id = ?', [serverId]);
      let logContent = '';
      try {
          logContent = (await readServerLogLines(serverId, 300)).join('\n');
      } catch (logErr) {
          console.error(`Failed to load initial console log for server ${serverId}:`, logErr.message);
          logContent = '[Waiting for server logs...]\n';
      }

      const totalServersRow = await dbGet('SELECT COUNT(*) AS count FROM servers');
      const totalServers = totalServersRow ? totalServersRow.count : 0;

      return res.render('servers/console', await getTemplateVars(req, server, {
          logContent,
          activePage: 'console',
          currentPage: 'console',
          totalServers,
          liveStats: liveStats[serverId] || {},
          remoteNode: !!(server.node_id),
          title: `${server.name} - Console`
      }));
  } catch (err) {
      console.error('Console page error:', err);
      res.status(500).render('error', await getTemplateVars(req, null, {
          message: 'Failed to load console',
          status: 500,
          title: 'Error'
      }));
  }
});

app.get('/api/servers/:id/console-logs', requireAuth, requirePermission('console'), async (req, res) => {
  try {
      const serverId = req.params.id;
      if (!await isAuthorized(req, serverId)) {
          return res.status(403).json({ error: 'Access denied' });
      }

      const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
      if (!server) return res.status(404).json({ error: 'Server not found' });

      const requestedLines = Math.min(Math.max(parseInt(req.query.lines || 200, 10), 1), 5000);
      const rawLogs = await readServerLogLines(serverId, requestedLines);
      
      // Logs already have ANSI colors from daemon - pass through as-is
      res.json({
          serverId,
          logs: rawLogs,
          totalLines: rawLogs.length,
          source: server.node_id
              ? `remote-node:${server.node_id}/servers/${serverId}/logs/latest.log`
              : `local-node:/servers/${serverId}/logs/latest.log`
      });
  } catch (err) {
      console.error('Console logs API error:', err);
      res.status(500).json({ error: 'Failed to fetch console logs', details: err.message });
  }
});

// Alias for console page history loading (load full log by default)
app.get('/servers/:id/console-history', requireAuth, requirePermission('console'), async (req, res) => {
  try {
      const serverId = req.params.id;
      if (!await isAuthorized(req, serverId)) {
          return res.status(403).json({ error: 'Access denied' });
      }

      const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
      if (!server) return res.status(404).json({ error: 'Server not found' });

      // Return the actual current logs/latest.log snapshot without synthetic output or time-based filtering.
      const rawLogs = await readServerLogLines(serverId, Math.min(Math.max(Number.parseInt(req.query.lines, 10) || 10000, 1), 50000));
      
      // Logs already have ANSI colors from daemon - pass through as-is
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      // Send as JSON with proper handling of binary escape sequences
      res.json({ 
        serverId: Number(serverId), 
        logs: rawLogs,
        totalLines: rawLogs.length, 
        source: 'logs/latest.log',
        // Include metadata about color encoding
        encoding: 'ANSI-UTF8'
      });
  } catch (err) {
      console.error('Console history API error:', err);
      res.status(500).json({ error: 'Failed to fetch console history', details: err.message });
  }
});

// ================================================
// LIVE SERVER STATUS CHECK (for console page)
// ================================================
app.get('/servers/:id/status', requireAuth, requirePermission('console'), async (req, res) => {
  try {
      const serverId = req.params.id;
      if (!await isAuthorized(req, serverId)) {
          return res.status(403).json({ error: 'Access denied' });
      }

      const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
      if (!server) return res.status(404).json({ error: 'Server not found' });

      // Get ACTUAL current status (checks node freshness for remote servers)
      const { status: actualStatus, online } = await getServerStatus(serverId);
      
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.json({ 
          serverId: Number(serverId),
          status: actualStatus,
          online: online,
          timestamp: new Date().toISOString()
      });
  } catch (err) {
      console.error('Server status API error:', err);
      res.status(500).json({ error: 'Failed to fetch status', details: err.message });
  }
});

// Server control commands
app.post('/servers/:id/start', requireAuth, requirePermission('start'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) {
            return res.status(403).json({ error: 'Access denied' });
        }
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) {
            return res.status(404).json({ error: 'Server not found' });
        }
        if (await isServerRunning(serverId)) {
            return res.status(400).json({ error: 'Server already running' });
        }
        
        // Reset uptime tracker when starting server
        if (!global.localUptimeTracker) global.localUptimeTracker = {};
        global.localUptimeTracker[serverId] = {
            startTime: null,
            lastRemoteUptime: 0,
            lastStatus: 'offline',
            receivedTime: Date.now()
        };
        console.log(`🔄 Reset uptime tracker for server ${serverId} before start`);
        
        await startServer(serverId);
        
        // Create notification
        await createNotification(req.session.user.id, 'Server Started', `Server "${server.name}" has been started`, 'success', {
            icon: 'play-circle',
            type: 'server',
            server_id: serverId,
            action_url: `/servers/${serverId}/dashboard`,
            action_text: 'View Server'
        });
        
        res.json({ success: true, message: 'Server started' });
    } catch (err) {
        console.error('Start server error:', err);
        res.status(err.status || 500).json({ error: err.message || 'Failed to start server' });
    }
});
app.post('/servers/:id/stop', requireAuth, requirePermission('stop'), async (req, res) => {
    try {
        const serverId = req.params.id;
     
        if (!await isAuthorized(req, serverId)) {
            return res.status(403).json({ error: 'Access denied' });
        }
        
        // Reset uptime tracker when stopping server
        if (!global.localUptimeTracker) global.localUptimeTracker = {};
        global.localUptimeTracker[serverId] = {
            startTime: null,
            lastRemoteUptime: 0,
            lastStatus: 'offline',
            receivedTime: Date.now()
        };
        console.log(`🔄 Reset uptime tracker for server ${serverId} (stopped)`);
     
        await stopServer(serverId, false);
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        
        // Create notification
        await createNotification(req.session.user.id, 'Server Stopped', `Server "${server?.name || 'Unknown'}" has been stopped`, 'warning', {
            icon: 'stop-circle',
            type: 'server',
            server_id: serverId,
            action_url: `/servers/${serverId}/dashboard`,
            action_text: 'View Server'
        });
     
        res.json({ success: true, message: 'Server stopped' });
    } catch (err) {
        console.error('Stop server error:', err);
        res.status(err.status || 500).json({ error: err.message || 'Failed to stop server' });
    }
});
app.post('/servers/:id/kill', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
     
        if (!await isAuthorized(req, serverId)) {
            return res.status(403).json({ error: 'Access denied' });
        }
     
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) {
            return res.status(404).json({ error: 'Server not found' });
        }
     
        const success = await stopServer(serverId, true);
        if (success) {
            res.json({ success: true, message: 'Server killed' });
        } else {
            res.status(500).json({ error: 'Failed to kill server' });
        }
    } catch (err) {
        console.error('Kill server error:', err);
        res.status(500).json({ error: 'Failed to kill server' });
    }
});
app.post('/servers/:id/restart', requireAuth, requirePermission('restart'), async (req, res) => {
    try {
        const serverId = req.params.id;
     
        if (!await isAuthorized(req, serverId)) {
            return res.status(403).json({ error: 'Access denied' });
        }
     
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) {
            return res.status(404).json({ error: 'Server not found' });
        }
     
        if (server.node_id) {
            if (server.status !== 'running') return res.status(400).json({ error: 'Server not running' });
        }
     
        // Stop the server first
        const stopped = await stopServer(serverId);
        if (!stopped) {
            return res.status(500).json({ error: 'Failed to stop server' });
        }
        
        // Wait a bit before starting
        await new Promise(resolve => setTimeout(resolve, 2000));
        
        // Start the server again
        const started = await startServer(serverId);
        if (started) {
            res.json({ success: true, message: 'Server restarted successfully' });
        } else {
            res.status(500).json({ error: 'Failed to start server after stopping' });
        }
    } catch (err) {
        console.error('Restart server error:', err);
        res.status(500).json({ error: 'Failed to restart server' });
    }
});
app.post('/servers/:id/command', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        const { command } = req.body;
     
        if (!await isAuthorized(req, serverId)) {
            return res.status(403).json({ error: 'Access denied' });
        }
     
        if (!command) {
            return res.status(400).json({ error: 'Command required' });
        }
     
        if (!await isServerRunning(serverId)) {
            return res.status(400).json({ error: 'Server not running' });
        }
        
        // Use sendCommand which has RCON fallback for reconnected servers
        const result = await sendCommand(serverId, command);
        
        // If command failed and we don't have stdin, try to auto-enable RCON
        if (!result.success) {
            const serverProcess = global.serverProcesses && global.serverProcesses[serverId];
            const hasStdin = serverProcess && !serverProcess.killed && serverProcess.stdin && serverProcess.stdin.writable;
            
            if (!hasStdin) {
                console.log(`Attempting to auto-enable RCON for server ${serverId}...`);
                const rconEnabled = await autoEnableRcon(serverId);
                
                if (rconEnabled) {
                    return res.status(400).json({ 
                        error: 'RCON has been automatically enabled. Please restart the server for changes to take effect.',
                        autoFixed: true,
                        action: 'restart'
                    });
                } else {
                    const _srv = await dbGet('SELECT server_type, egg_config FROM servers WHERE id = ?', [serverId]).catch(() => null);
                    if (isEggOrRuntimeServer(_srv)) {
                        return res.status(400).json({
                            error: 'This server type does not support RCON — console commands are not available for it from here.'
                        });
                    }
                    return res.status(400).json({ 
                        error: 'Could not enable RCON automatically. Please enable RCON manually in server.properties.',
                        hint: 'Add: enable-rcon=true, rcon.port=25575, rcon.password=admin123'
                    });
                }
            } else {
                return res.status(500).json({ error: 'Failed to send command. Please try again.' });
            }
        }
        
        res.json({ success: true, message: 'Command sent successfully', response: result.response });
    } catch (err) {
        console.error('Send command error:', err);
        res.status(500).json({ error: 'Failed to send command' });
    }
});

// ================================================
// PLAYER MANAGEMENT ROUTES  
// ================================================
app.post('/servers/:id/players/action', requireAuth, requirePermission('players'), async (req, res) => {
    try {
        const serverId = req.params.id;
        const { action, player, reason, hours } = req.body;
        
        if (!await isAuthorized(req, serverId)) {
            return res.status(403).json({ success: false, error: 'Access denied' });
        }
        
        if (!action || !player) {
            return res.status(400).json({ success: false, error: 'Action and player name required' });
        }
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ success: false, error: 'Server not found' });
        
        // Send command via RCON or stdin
        let command = '';
        
        switch(action) {
            case 'op':
                command = `op ${player}`;
                break;
            case 'deop':
                command = `deop ${player}`;
                break;
            case 'kick':
                command = reason ? `kick ${player} ${reason}` : `kick ${player}`;
                break;
            case 'ban':
                command = reason ? `ban ${player} ${reason}` : `ban ${player}`;
                break;
            case 'unban':
                command = `pardon ${player}`;
                break;
            default:
                return res.status(400).json({ success: false, error: 'Unknown action' });
        }
        
        if (!await isServerRunning(serverId)) {
            return res.status(400).json({ success: false, error: 'Server is not running' });
        }
        
        const result = await sendCommand(serverId, command);
        
        if (result.success) {
            res.json({ success: true, message: `Action '${action}' executed for player '${player}'` });
        } else {
            res.status(500).json({ success: false, error: 'Failed to execute command on server' });
        }
    } catch (err) {
        console.error('Player action error:', err);
        res.status(500).json({ success: false, error: err.message || 'Failed to perform player action' });
    }
});

// ================================================
// FILE MANAGER ROUTES
// ================================================
app.get('/servers/:id/files', requireAuth, requirePermission('files'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).send('Access denied');
        const currentPath = req.query.path || '/';
        const server = await dbGet('SELECT s.*, n.name AS node_name, n.ip_address AS node_ip, n.ip_alias AS node_ip_alias FROM servers s LEFT JOIN nodes n ON s.node_id = n.id WHERE s.id = ?', [serverId]);
        if (!server) return res.status(404).send('Server not found');
        
        let files = [];
        
        try {
            try {
                const remote = await remoteNodeRequest(
                    server.node_id,
                    'GET',
                    `/servers/${serverId}/files?path=${encodeURIComponent(currentPath)}`,
                    { timeoutMs: 15000 }
                );
                files = normalizeRemoteFiles(remote, currentPath);
            } catch (directErr) {
                console.warn(`Direct remote file-list failed for server ${serverId}; using command queue:`, directErr.message);
                const command = await remoteCommand(
                    server.node_id,
                    serverId,
                    'file-list',
                    { path: currentPath },
                    30000
                );
                files = normalizeRemoteFiles(command.result, currentPath);
            }
        } catch (remoteErr) {
            console.error(`Remote file list failed for node ${server.node_id}:`, remoteErr.message);
            return res.status(502).render('error', await getTemplateVars(req, server, {
                message: 'Remote node file manager is unavailable',
                error: remoteErr.message,
                status: 502,
                title: 'Remote Node Error'
            }));
        }
        
        res.render('servers/filemanager', await getTemplateVars(req, server, {
            files, currentPath, path, serverId: server.id, currentPage: 'files', activePage: 'files',
            remoteNode: true,
            title: `${server.name} - File Manager`
        }));
    } catch (err) {
        console.error('files list error', err);
        res.status(500).send('Error listing files');
    }
});
app.get('/servers/:id/files/view', requireAuth, requirePermission('files'), async (req, res) => {
    try {
        const { id: serverId } = req.params;
        if (!await isAuthorized(req, serverId)) return res.status(403).send('Access denied');
        const filePath = req.query.path;
        
        if (!filePath) {
            const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
            return res.status(400).render('error', await getTemplateVars(req, server, {
                message: 'File path is required',
                error: 'Please specify a file to view',
                status: 400,
                title: 'Error'
            }));
        }

        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).send('Server not found');
        
        try {
            const command = await remoteCommand(server.node_id, serverId, 'file-read', { path: filePath }, 20000);
            const content = extractRemoteFileContent(command.result);
            if (content === '' && !command.result?.content && !command.result?.text) throw new Error('Remote agent returned no file content');
            return res.render('servers/fileview', await getTemplateVars(req, server, { content, filePath, path: require('path'), serverId: server.id, activePage: 'files', remoteNode: true, title: `${server.name} - ${path.basename(filePath)}` }));
        } catch (remoteErr) {
            return res.status(502).render('error', await getTemplateVars(req, server, { message: 'Remote file could not be read', error: remoteErr.message, status: 502, title: 'Error' }));
        }
    } catch (err) {
        console.error('file view error', err);
        res.status(500).send('Error viewing file: ' + err.message);
    }
});
app.get('/servers/:id/files/download', requireAuth, requirePermission('files_download'), async (req, res) => {
    try {
        const { id: serverId } = req.params;
        if (!await isAuthorized(req, serverId)) return res.status(403).send('Access denied');
        const { path: filePath } = req.query;
        if (!filePath) return res.status(400).send('File path is required');
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).send('Server not found');
        
        try {
            const command = await remoteCommand(server.node_id, serverId, 'file-download', { path: filePath }, 60000);
            const buffer = extractRemoteDownload(command.result);
            if (!buffer) return res.status(502).send('Remote agent did not return downloadable file data');
            res.setHeader('Content-Disposition', `attachment; filename="${path.basename(filePath).replace(/"/g, '')}"`);
            res.setHeader('Content-Type', 'application/octet-stream');
            return res.send(buffer);
        } catch (remoteErr) {
            return res.status(502).send(`Remote download failed: ${remoteErr.message}`);
        }
    } catch (err) {
        console.error('download error', err);
        res.status(500).send('Error downloading file');
    }
});
app.post('/servers/:id/files/rename', requireAuth, requirePermission('files'), async (req, res) => {
    try {
        const { id: serverId } = req.params;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        const { oldPath, newName } = req.body;
        if (!oldPath || !newName) return res.status(400).json({ error: 'Old path and new name are required' });
        const sanitizedNewName = sanitize(newName);
        if (!sanitizedNewName) return res.status(400).json({ error: 'Invalid new name' });
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        
        try {
            await remoteCommand(server.node_id, serverId, 'file-rename', { oldPath, newName: sanitizedNewName }, 30000);
            return res.json({ success: true, message: 'File renamed on remote node' });
        } catch (remoteErr) { return res.status(502).json({ error: remoteErr.message }); }
    } catch (err) {
        console.error('rename error', err);
        res.status(500).json({ error: 'Failed to rename' });
    }
});
app.post('/servers/:id/files/delete', requireAuth, requirePermission('files_delete'), async (req, res) => {
    try {
        const { id: serverId } = req.params;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        
        const { path: targetPath } = req.body;
        if (!targetPath) return res.status(400).json({ error: 'Path is required' });
        
        const opId = typeof req.body?.opId === 'string' ? req.body.opId.slice(0, 64) : null;
        try {
            const commandId = await queueNodeAction(server.node_id, serverId, 'file-delete', {
                path: targetPath
            });
            if (opId) commandOpMap.set(commandId, { opId });
            try {
                const cmd = await waitForNodeCommand(server.node_id, commandId, 120000);
                return res.json({ success: true, remote: true, result: cmd.result });
            } finally {
                if (opId) commandOpMap.delete(commandId);
            }
        } catch (remoteErr) {
            return res.status(502).json({ error: remoteErr.message });
        }
        
    } catch (err) {
        console.error('delete error', err);
        return res.status(500).json({ 
            error: err.code === 'EBUSY' || err.code === 'EPERM' 
                ? 'File is locked. Stop the server and try again.' 
                : 'Failed to delete' 
        });
    }
});

app.post('/servers/:id/files/delete-bulk', requireAuth, requirePermission('files_delete'), async (req, res) => {
    try {
        const { id: serverId } = req.params;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        const { paths } = req.body;
        if (!paths || !Array.isArray(paths) || paths.length === 0) {
            return res.status(400).json({ error: 'Paths array is required' });
        }
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        
        const opId = typeof req.body?.opId === 'string' ? req.body.opId.slice(0, 64) : null;
        try {
            const results = [];
            for (let i = 0; i < paths.length; i++) {
                const commandId = await queueNodeAction(server.node_id, serverId, 'file-delete', { path: paths[i] });
                if (opId) commandOpMap.set(commandId, { opId, bulk: true, index: i, total: paths.length, path: paths[i] });
                try {
                    const cmd = await waitForNodeCommand(server.node_id, commandId, 120000);
                    results.push({ path: paths[i], result: cmd.result });
                } finally {
                    if (opId) commandOpMap.delete(commandId);
                }
            }
            return res.json({ success: true, deletedCount: results.length, remote: true, results });
        } catch (remoteErr) { return res.status(502).json({ error: remoteErr.message }); }
        
    } catch (err) {
        console.error('delete-bulk error', err);
        return res.status(500).json({ error: 'Failed to delete files' });
    }
});

app.post('/servers/:id/files/zip', requireAuth, requirePermission('files'), async (req, res) => {
    try {
        const { id: serverId } = req.params;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        const { path: targetPath } = req.body;
        if (!targetPath) return res.status(400).json({ error: 'Path is required' });
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        
        try {
            const cmd = await remoteCommand(server.node_id, serverId, 'file-zip', { path: targetPath }, 120000);
            return res.json({ success: true, remote: true, result: cmd.result });
        } catch (remoteErr) { return res.status(502).json({ error: remoteErr.message }); }
    } catch (err) {
        console.error('zip error', err);
        res.status(500).json({ error: 'Failed to create zip' });
    }
});
app.post('/servers/:id/files/unzip', requireAuth, requirePermission('files'), async (req, res) => {
    try {
        const { id: serverId } = req.params;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        const { path: targetPath } = req.body;
        if (!targetPath) return res.status(400).json({ error: 'Path is required' });
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        
        try {
            const cmd = await remoteCommand(server.node_id, serverId, 'file-unzip', { path: targetPath }, 120000);
            return res.json({ success: true, remote: true, result: cmd.result });
        } catch (remoteErr) { return res.status(502).json({ error: remoteErr.message }); }
    } catch (err) {
        console.error('unzip error', err);
        res.status(500).json({ error: 'Failed to unzip' });
    }
});
app.post('/servers/:id/files/upload', requireAuth, upload.single('file'), requirePermission('files_upload'), async (req, res) => {
    try {
        const { id: serverId } = req.params;
        console.log(`📤 Upload request - Server: ${serverId}, File: ${req.file?.originalname}`);
        
        if (!await isAuthorized(req, serverId)) {
            console.log(`❌ Upload unauthorized - Server: ${serverId}`);
            return res.status(403).json({ error: 'Access denied' });
        }
        
        if (!req.file) {
            console.log(`❌ Upload no file - Server: ${serverId}`);
            return res.status(400).json({ error: 'No file uploaded' });
        }
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) {
            if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
            return res.status(404).json({ error: 'Server not found' });
        }
        

        if (server.node_id) {
            const node = await getNodeRecord(server.node_id);
            if (!nodeIsFresh(node) || node.status !== 'online') {
                throw new Error(`Node "${node.name}" is offline or heartbeat is stale`);
            }
            console.log(`📤 Streaming file upload to node ${node.name} (${node.ip_address}:${node.daemon_port}) for server ${serverId}`);

            const targetDir = req.body.path || '/';
            const filename = sanitize(req.file.originalname);
            const fileSize = req.file.size;

            await new Promise((resolve, reject) => {
                const stream = fs.createReadStream(req.file.path);
                axios.post(`http://${node.ip_address}:${node.daemon_port}/servers/${serverId}/files/upload`, stream, {
                    headers: {
                        'x-daemon-token': node.token,
                        'x-target-dir': targetDir,
                        'x-filename': filename,
                        'Content-Type': 'application/octet-stream',
                        'Content-Length': fileSize
                    },
                    timeout: 0,
                    maxContentLength: Infinity,
                    maxBodyLength: Infinity
                }).then(r => {
                    if (r.data && r.data.ok) resolve();
                    else reject(new Error((r.data && r.data.error) || 'Node rejected upload'));
                }).catch(err => {
                    reject(new Error((err.response && err.response.data && err.response.data.error) || err.message));
                });
            });

            return res.json({
                success: true,
                message: 'File uploaded to node!'
            });
        }
    } catch (err) {
        console.error('❌ upload error:', err);
        res.status(500).json({ error: 'Failed to upload: ' + err.message });
    } finally {
        if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    }
});

// ================================================
// PULL FILE FROM URL ENDPOINT
// ================================================
app.post('/servers/:id/files/pull', requireAuth, requirePermission('files'), async (req, res) => {
    try {
        const { id: serverId } = req.params;
        const { url, path: targetDir, filename } = req.body;
        
        if (!await isAuthorized(req, serverId)) {
            return res.status(403).json({ error: 'Access denied' });
        }
        
        if (!url) {
            return res.status(400).json({ error: 'URL is required' });
        }
        
        // Validate URL
        try {
            new URL(url);
        } catch (e) {
            return res.status(400).json({ error: 'Invalid URL format' });
        }
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) {
            return res.status(404).json({ error: 'Server not found' });
        }
        
        try {
            const opId = typeof req.body?.opId === 'string' ? req.body.opId.slice(0, 64) : null;
            const commandId = await queueNodeAction(server.node_id, serverId, 'file-pull', { 
                url, 
                path: targetDir || '/',
                filename: filename || ''
            });
            if (opId) commandOpMap.set(commandId, { opId });
            try {
                const cmd = await waitForNodeCommand(server.node_id, commandId, 300000); // 5 minute timeout for large downloads
                return res.json({ success: true, remote: true, result: cmd.result });
            } finally {
                if (opId) commandOpMap.delete(commandId);
            }
        } catch (remoteErr) {
            return res.status(502).json({ error: remoteErr.message });
        }
    } catch (err) {
        console.error('Pull file error:', err);
        res.status(500).json({ error: 'Failed to pull file: ' + err.message });
    }
});

app.post('/servers/:id/files/create', requireAuth, requirePermission('files'), async (req, res) => {
    try {
        const { id: serverId } = req.params;
        const { path: targetPath, filename } = req.body;
        console.log(`📝 Create file request - Server: ${serverId}, File: ${filename}, Path: ${targetPath}`);
        
        if (!await isAuthorized(req, serverId)) {
            console.log(`❌ Create file unauthorized - Server: ${serverId}`);
            return res.status(403).json({ error: 'Access denied' });
        }
        
        if (!filename) {
            console.log(`❌ Create file no filename - Server: ${serverId}`);
            return res.status(400).json({ error: 'Filename is required' });
        }
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        
        const sanitizedFilename = sanitize(filename);
        if (!sanitizedFilename) {
            console.log(`❌ Create file invalid filename - Server: ${serverId}, Input: ${filename}`);
            return res.status(400).json({ error: 'Invalid filename' });
        }
        

        if (server.node_id) {
            console.log(`📤 Queuing file create command for remote node ${server.node_id}, server ${serverId}`);
            await queueNodeAction(server.node_id, serverId, 'file-create', {
                path: targetPath || '/',
                filename: sanitizedFilename
            });
            return res.json({ 
                success: true,
                message: 'File creation queued on remote node!',
                queued: true
            });
        }
    } catch (err) {
        console.error('❌ create file error:', err);
        res.status(500).json({ error: 'Failed to create file: ' + err.message });
    }
});

app.post('/servers/:id/files/create-folder', requireAuth, requirePermission('files'), async (req, res) => {
    try {
        const { id: serverId } = req.params;
        const { path: targetPath, foldername } = req.body;
        console.log(`📁 Create folder request - Server: ${serverId}, Folder: ${foldername}, Path: ${targetPath}`);
        
        if (!await isAuthorized(req, serverId)) {
            console.log(`❌ Create folder unauthorized - Server: ${serverId}`);
            return res.status(403).json({ error: 'Access denied' });
        }
        
        if (!foldername) {
            console.log(`❌ Create folder no name - Server: ${serverId}`);
            return res.status(400).json({ error: 'Folder name is required' });
        }
        
        const sanitizedFoldername = sanitize(foldername);
        if (!sanitizedFoldername) {
            console.log(`❌ Create folder invalid name - Server: ${serverId}, Input: ${foldername}`);
            return res.status(400).json({ error: 'Invalid folder name' });
        }
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        
        try {
            await remoteCommand(server.node_id, serverId, 'file-create', { path: targetPath || '/', filename: sanitizedFoldername, directory: true }, 30000);
            return res.json({ success: true, message: 'Folder created on remote node' });
        } catch (remoteErr) { return res.status(502).json({ error: remoteErr.message }); }
    } catch (err) {
        console.error('❌ create folder error:', err);
        res.status(500).json({ error: 'Failed to create folder: ' + err.message });
    }
});

app.post('/servers/:id/files/bulk-zip', requireAuth, requirePermission('files'), async (req, res) => {
    try {
        const { id: serverId } = req.params;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        const { paths, zipName, currentDir } = req.body;
        if (!paths || !Array.isArray(paths) || paths.length === 0) {
            return res.status(400).json({ error: 'Paths array is required' });
        }
        if (!zipName) return res.status(400).json({ error: 'Zip name is required' });
        
        const sanitizedZipName = sanitize(zipName);
        if (!sanitizedZipName) return res.status(400).json({ error: 'Invalid zip name' });
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        
        try {
            const cmd = await remoteCommand(server.node_id, serverId, 'file-bulk-zip', { paths, zipName: sanitizedZipName, currentDir: currentDir || '/' }, 120000);
            return res.json({ success: true, remote: true, result: cmd.result });
        } catch (remoteErr) { return res.status(502).json({ error: remoteErr.message }); }
    } catch (err) {
        console.error('bulk zip error', err);
        res.status(500).json({ error: 'Failed to create bulk zip' });
    }
});

// ================================================
// EXTRACT ARCHIVE ENDPOINT
// ================================================
app.post('/servers/:id/files/extract', requireAuth, requirePermission('files'), async (req, res) => {
    try {
        const { id: serverId } = req.params;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        
        const { archivePath } = req.body;
        if (!archivePath) return res.status(400).json({ error: 'Archive path is required' });
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        
        const opId = typeof req.body?.opId === 'string' ? req.body.opId.slice(0, 64) : null;
        try {
            const commandId = await queueNodeAction(server.node_id, serverId, 'file-extract', { archivePath });
            if (opId) commandOpMap.set(commandId, { opId });
            try {
                const cmd = await waitForNodeCommand(server.node_id, commandId, 120000);
                return res.json({ success: true, remote: true, result: cmd.result });
            } finally {
                if (opId) commandOpMap.delete(commandId);
            }
        } catch (remoteErr) { return res.status(502).json({ error: remoteErr.message }); }
    } catch (err) {
        console.error('Extract archive error:', err);
        res.status(500).json({ error: 'Failed to extract archive' });
    }
});

// Alias for /files/edit - used by file viewer - Remote-only
app.post('/servers/:id/files/save', requireAuth, requirePermission('files'), async (req, res) => {
    try {
        const { id: serverId } = req.params;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        const { path: filePath, content } = req.body;
        if (!filePath || content === undefined) return res.status(400).json({ error: 'File path and content are required' });
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        
        // Remote-only architecture: all servers must have node_id
        if (!server.node_id) {
            return res.status(400).json({ error: 'Server has no node assigned - remote-only architecture requires all servers to be on a remote node' });
        }
        
        try {
            await remoteCommand(server.node_id, serverId, 'file-write', { path: filePath, content: String(content) }, 30000);
            return res.json({ success: true, message: 'File saved on remote node' });
        } catch (remoteErr) { return res.status(502).json({ error: remoteErr.message }); }
    } catch (err) {
        console.error('File save error:', err);
        res.status(500).json({ error: err.message });
    }
});
app.post('/servers/:id/files/mkdir', requireAuth, requirePermission('files'), async (req, res) => {
    try {
        const { id: serverId } = req.params;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        const { path: parentPath, name } = req.body;
        if (!name) return res.status(400).json({ error: 'Name is required' });
        const sanitizedName = sanitize(name);
        if (!sanitizedName) return res.status(400).json({ error: 'Invalid folder name' });
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        
        // Remote-only architecture: all servers must have node_id
        if (!server.node_id) {
            return res.status(400).json({ error: 'Server has no node assigned - remote-only architecture requires all servers to be on a remote node' });
        }
        
        try {
            await remoteCommand(server.node_id, serverId, 'file-create', { path: parentPath || '/', filename: sanitizedName, directory: true }, 30000);
            return res.json({ success: true, message: 'Folder created on remote node' });
        } catch (remoteErr) { return res.status(502).json({ error: remoteErr.message }); }
    } catch (err) {
        console.error('create folder error', err);
        res.status(500).json({ error: 'Failed to create folder' });
    }
});

// Permission definitions (shared with frontend)
const SUBUSER_PERMISSIONS = {
    console: { label: 'Console Access', desc: 'View and use server console', icon: 'fas fa-terminal', category: 'core' },
    start: { label: 'Start Server', desc: 'Start the server', icon: 'fas fa-play', category: 'core' },
    stop: { label: 'Stop Server', desc: 'Stop the server', icon: 'fas fa-stop', category: 'core' },
    restart: { label: 'Restart Server', desc: 'Restart the server', icon: 'fas fa-redo', category: 'core' },
    files: { label: 'File Manager', desc: 'View, edit, upload, delete files', icon: 'fas fa-folder-open', category: 'files' },
    files_upload: { label: 'Upload Files', desc: 'Upload files to server', icon: 'fas fa-upload', category: 'files' },
    files_delete: { label: 'Delete Files', desc: 'Delete files from server', icon: 'fas fa-trash', category: 'files' },
    plugins: { label: 'Plugin Manager', desc: 'View and manage plugins', icon: 'fas fa-plug', category: 'plugins' },
    plugins_install: { label: 'Install Plugins', desc: 'Install new plugins', icon: 'fas fa-plus', category: 'plugins' },
    plugins_delete: { label: 'Delete Plugins', desc: 'Delete plugins', icon: 'fas fa-trash', category: 'plugins' },
    worlds: { label: 'World Manager', desc: 'View and manage worlds', icon: 'fas fa-globe', category: 'worlds' },
    worlds_upload: { label: 'Upload Worlds', desc: 'Upload world files', icon: 'fas fa-upload', category: 'worlds' },
    worlds_delete: { label: 'Delete Worlds', desc: 'Delete worlds', icon: 'fas fa-trash', category: 'worlds' },
    backups: { label: 'Backup Manager', desc: 'View and manage backups', icon: 'fas fa-archive', category: 'backups' },
    backups_create: { label: 'Create Backups', desc: 'Create new backups', icon: 'fas fa-plus', category: 'backups' },
    backups_delete: { label: 'Delete Backups', desc: 'Delete backups', icon: 'fas fa-trash', category: 'backups' },
    backups_download: { label: 'Download Backups', desc: 'Download backup files', icon: 'fas fa-download', category: 'backups' },
    players: { label: 'Player Manager', desc: 'View and manage players', icon: 'fas fa-users', category: 'players' },
    players_kick: { label: 'Kick Players', desc: 'Kick players from server', icon: 'fas fa-user-minus', category: 'players' },
    players_ban: { label: 'Ban Players', desc: 'Ban players from server', icon: 'fas fa-ban', category: 'players' },
    settings: { label: 'Server Settings', desc: 'View and edit server settings', icon: 'fas fa-cog', category: 'settings' },
    startup: { label: 'Startup Config', desc: 'Edit startup parameters', icon: 'fas fa-rocket', category: 'settings' },
    schedules: { label: 'Schedule Manager', desc: 'Manage scheduled tasks', icon: 'fas fa-clock', category: 'settings' },
    allocations: { label: 'View Network', desc: 'View server network allocations and ports', icon: 'fas fa-network-wired', category: 'network' },
    allocations_manage: { label: 'Manage Network', desc: 'Assign, delete and switch primary allocations', icon: 'fas fa-ethernet', category: 'network' },
};

const SUBUSER_PERMISSION_CATEGORIES = {
    core: { label: 'Core Actions', icon: 'fas fa-bolt', color: 'var(--danger)' },
    files: { label: 'File Management', icon: 'fas fa-folder', color: 'var(--info)' },
    plugins: { label: 'Plugin Management', icon: 'fas fa-puzzle-piece', color: 'var(--purple)' },
    worlds: { label: 'World Management', icon: 'fas fa-globe', color: 'var(--success)' },
    backups: { label: 'Backup Management', icon: 'fas fa-database', color: 'var(--warning)' },
    players: { label: 'Player Management', icon: 'fas fa-users', color: 'var(--pink)' },
    settings: { label: 'Server Settings', icon: 'fas fa-cogs', color: 'var(--amber)' },
    network: { label: 'Network Allocations', icon: 'fas fa-network-wired', color: 'var(--info)' },
};

// ================================================
// SUBUSERS ROUTES
// ================================================
app.get('/servers/:id/subusers', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).send('Server not found');
        // Only owner or admin can manage subusers
        if (server.owner_id !== req.session.user.id && req.session.user.role !== 'admin')
            return res.status(403).send('Access denied');
        const subusers = await dbAll(
            `SELECT subusers.id, subusers.permissions, users.username, users.id as user_id
             FROM subusers
             JOIN users ON subusers.user_id = users.id
             WHERE subusers.server_id = ?`,
            [serverId]
        );
        res.render('servers/subusers', await getTemplateVars(req, server, {
            subusers,
            serverId: server.id,
            activePage: 'subusers',
            currentPage: 'subusers',
            title: `${server.name} - Sub Users`,
            permissions: SUBUSER_PERMISSIONS,
            permissionCategories: SUBUSER_PERMISSION_CATEGORIES
        }));
    } catch (err) {
        console.error('Subusers page error:', err);
        res.status(500).send('Internal server error');
    }
});
app.post('/servers/:id/subusers/add', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        const { username, permissions } = req.body;
        if (!username?.trim())
            return res.status(400).json({ error: 'Username is required' });
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        if (server.owner_id !== req.session.user.id && req.session.user.role !== 'admin')
            return res.status(403).json({ error: 'Access denied' });
        const user = await dbGet('SELECT * FROM users WHERE username = ?', [username.trim()]);
        if (!user) return res.status(404).json({ error: 'User not found' });
        if (user.id === server.owner_id) return res.status(400).json({ error: 'Owner cannot be added as subuser' });
        const existingSub = await dbGet(
            'SELECT * FROM subusers WHERE server_id = ? AND user_id = ?',
            [serverId, user.id]
        );
        if (existingSub) return res.status(400).json({ error: 'User is already a subuser' });
        const permsJson = JSON.stringify(Array.isArray(permissions) ? permissions : []);
        await dbRun('INSERT INTO subusers (server_id, user_id, permissions) VALUES (?, ?, ?)', [serverId, user.id, permsJson]);
        
        // Return JSON for modal, redirect for form submit
        if (req.headers.accept?.includes('application/json') || req.body.permissions) {
            return res.json({ success: true, message: 'Subuser added successfully' });
        }
        res.redirect(`/servers/${serverId}/subusers`);
    } catch (err) {
        console.error('Add subuser error:', err);
        res.status(500).json({ error: 'Failed to add subuser' });
    }
});
app.put('/servers/:id/subusers/:subuserId/permissions', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        const subuserId = req.params.subuserId;
        const { permissions } = req.body;
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        if (server.owner_id !== req.session.user.id && req.session.user.role !== 'admin')
            return res.status(403).json({ error: 'Access denied' });
        
        const subuser = await dbGet('SELECT * FROM subusers WHERE id = ? AND server_id = ?', [subuserId, serverId]);
        if (!subuser) return res.status(404).json({ error: 'Subuser not found' });
        
        const permsJson = JSON.stringify(Array.isArray(permissions) ? permissions : []);
        await dbRun('UPDATE subusers SET permissions = ? WHERE id = ?', [permsJson, subuserId]);
        
        res.json({ success: true, message: 'Permissions updated successfully' });
    } catch (err) {
        console.error('Update subuser permissions error:', err);
        res.status(500).json({ error: 'Failed to update permissions' });
    }
});
app.post('/servers/:id/subusers/remove', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        const { subuserId } = req.body;
        if (!subuserId) return res.status(400).json({ error: 'Subuser ID is required' });
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        if (server.owner_id !== req.session.user.id && req.session.user.role !== 'admin')
            return res.status(403).json({ error: 'Access denied' });
        const deleted = await dbRun(
            'DELETE FROM subusers WHERE id = ? AND server_id = ?',
            [subuserId, serverId]
        );
        if (deleted.changes === 0) return res.status(404).json({ error: 'Subuser not found' });
        
        // Return JSON for modal
        if (req.headers.accept?.includes('application/json')) {
            return res.json({ success: true, message: 'Subuser removed successfully' });
        }
        res.redirect(`/servers/${serverId}/subusers`);
    } catch (err) {
        console.error('Remove subuser error:', err);
        res.status(500).json({ error: 'Failed to remove subuser' });
    }
});

// ================================================
// NETWORK ALLOCATIONS (PTERODACTYL-STYLE)
// ================================================

// Helper: Get all allocations for a server with formatted connection strings
async function getServerAllocations(serverId) {
    const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
    if (!server) return { server: null, node: null, allocations: [], primary: null, availablePorts: [] };

    let node = null;
    if (server.node_id) {
        node = await dbGet('SELECT * FROM nodes WHERE id = ?', [server.node_id]);
    }

    // Ensure the server's primary port is in node_port_allocations marked is_primary=1
    if (server.node_id && server.port) {
        try {
            const hasPrimary = await dbGet(
                'SELECT * FROM node_port_allocations WHERE node_id = ? AND port = ?',
                [server.node_id, server.port]
            );
            if (!hasPrimary) {
                await dbRun(
                    `INSERT INTO node_port_allocations (node_id, port, server_id, protocol, is_primary, notes, ip_address, ip_alias)
                     VALUES (?, ?, ?, 'both', 1, 'Primary Allocation', ?, ?)`,
                    [server.node_id, server.port, server.id, server.server_ip || (node ? node.ip_address : ''), server.ip_alias || (node ? node.ip_alias : '')]
                );
            } else if (hasPrimary.server_id !== server.id || hasPrimary.is_primary !== 1) {
                await dbRun(
                    `UPDATE node_port_allocations
                     SET server_id = ?, is_primary = 1,
                         notes = CASE WHEN notes IS NULL OR notes = '' THEN 'Primary Allocation' ELSE notes END,
                         ip_address = COALESCE(NULLIF(ip_address, ''), ?),
                         ip_alias = COALESCE(NULLIF(ip_alias, ''), ?)
                     WHERE id = ?`,
                    [server.id, server.server_ip || (node ? node.ip_address : ''), server.ip_alias || (node ? node.ip_alias : ''), hasPrimary.id]
                );
            }
        } catch (syncErr) {
            console.warn('[Network] Primary allocation sync warning:', syncErr.message);
        }
    }

    const rawAllocs = await dbAll(
        `SELECT a.*, n.name AS node_name, n.ip_address AS node_ip, n.ip_alias AS node_ip_alias
         FROM node_port_allocations a
         LEFT JOIN nodes n ON a.node_id = n.id
         WHERE a.server_id = ?
         ORDER BY a.is_primary DESC, a.port ASC`,
        [serverId]
    );

    const allocations = rawAllocs.map(a => {
        const ip = a.ip_address || a.node_ip || server.server_ip || '127.0.0.1';
        const alias = a.ip_alias || a.node_ip_alias || server.ip_alias || '';
        const connectionString = (alias || ip) + ':' + a.port;
        const rawString = ip + ':' + a.port;
        const isPrimary = a.is_primary === 1 || a.port === server.port;

        return {
            id: a.id,
            node_id: a.node_id,
            port: a.port,
            protocol: a.protocol || 'both',
            is_primary: isPrimary ? 1 : 0,
            notes: a.notes || (isPrimary ? 'Primary Allocation' : ''),
            ip_address: ip,
            ip_alias: alias,
            connection_string: connectionString,
            raw_string: rawString,
            created_at: a.created_at
        };
    });

    const primary = allocations.find(a => a.is_primary === 1) || allocations[0] || null;

    // Sync additional_ports JSON array on the server record
    const addPorts = allocations.filter(a => a.is_primary !== 1).map(a => a.port);
    try {
        await dbRun('UPDATE servers SET additional_ports = ? WHERE id = ?', [JSON.stringify(addPorts), serverId]);
    } catch (_) {}

    const availablePorts = server.node_id ? await getNodeAvailablePorts(server.node_id) : [];

    return { server, node, allocations, primary, availablePorts };
}

// Check if user has permission to manage allocations (admin, owner, or subuser with allocations_manage)
async function canUserManageAllocations(req, server) {
    if (!req.session?.user || !server) return false;
    if (req.session.user.role === 'admin' || server.owner_id === req.session.user.id) return true;
    return await hasPermission(req, server.id, 'allocations_manage');
}

// Check if user has permission to view allocations (admin, owner, or subuser with allocations/allocations_manage)
async function canUserViewAllocations(req, server) {
    if (!req.session?.user || !server) return false;
    if (req.session.user.role === 'admin' || server.owner_id === req.session.user.id) return true;
    return (await hasPermission(req, server.id, 'allocations')) || (await hasPermission(req, server.id, 'allocations_manage'));
}

// GET /servers/:id/network - Pterodactyl-style Network Allocations view
app.get('/servers/:id/network', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).render('error', await getTemplateVars(req, null, { message: 'Server not found', status: 404, title: 'Error' }));

        if (!await isAuthorized(req, serverId) || !await canUserViewAllocations(req, server)) {
            return res.status(403).render('error', await getTemplateVars(req, null, { message: 'Access denied. You do not have permission to view network allocations.', status: 403, title: 'Error' }));
        }

        const data = await getServerAllocations(serverId);
        const canManage = await canUserManageAllocations(req, server);
        const allocationLimit = Number(server.allocation_limit) > 0 ? Number(server.allocation_limit) : 5;
        const isLimitReached = data.allocations.length >= allocationLimit;

        res.render('servers/network', await getTemplateVars(req, server, {
            server,
            node: data.node,
            allocations: data.allocations,
            primaryAllocation: data.primary,
            availablePorts: data.availablePorts,
            allocationLimit,
            allocationsCount: data.allocations.length,
            isLimitReached,
            canManage,
            activePage: 'network',
            currentPage: 'network',
            title: `${server.name} - Network Allocations`
        }));
    } catch (err) {
        console.error('Server network page error:', err);
        res.status(500).render('error', await getTemplateVars(req, null, { message: 'Failed to load network allocations: ' + err.message, status: 500, title: 'Error' }));
    }
});

// GET /api/servers/:id/network - Return JSON data for real-time frontend updates
app.get('/api/servers/:id/network', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });

        if (!await isAuthorized(req, serverId) || !await canUserViewAllocations(req, server)) {
            return res.status(403).json({ error: 'Access denied' });
        }

        const data = await getServerAllocations(serverId);
        const canManage = await canUserManageAllocations(req, server);
        const allocationLimit = Number(server.allocation_limit) > 0 ? Number(server.allocation_limit) : 5;

        res.json({
            success: true,
            server: {
                id: server.id,
                name: server.name,
                port: server.port,
                server_ip: server.server_ip,
                ip_alias: server.ip_alias,
                allocation_limit: allocationLimit
            },
            node: data.node ? {
                id: data.node.id,
                name: data.node.name,
                ip_address: data.node.ip_address,
                ip_alias: data.node.ip_alias,
                port_ranges: JSON.parse(data.node.port_ranges || '[]')
            } : null,
            allocations: data.allocations,
            primaryAllocation: data.primary,
            availablePorts: data.availablePorts,
            allocationLimit,
            allocationsCount: data.allocations.length,
            isLimitReached: data.allocations.length >= allocationLimit,
            canManage
        });
    } catch (err) {
        console.error('Fetch network allocations error:', err);
        res.status(500).json({ error: 'Failed to fetch network allocations' });
    }
});

// POST /api/servers/:id/network/assign - Assign an additional port to the server
app.post('/api/servers/:id/network/assign', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });

        if (!await isAuthorized(req, serverId) || !await canUserManageAllocations(req, server)) {
            return res.status(403).json({ error: 'Access denied. You do not have permission to manage allocations.' });
        }

        if (!server.node_id) {
            return res.status(400).json({ error: 'Server is not assigned to a node. Cannot allocate network ports.' });
        }

        const node = await dbGet('SELECT * FROM nodes WHERE id = ?', [server.node_id]);
        if (!node) return res.status(404).json({ error: 'Node not found' });

        // Enforce allocation limit
        const allocationLimit = Number(server.allocation_limit) > 0 ? Number(server.allocation_limit) : 5;
        const currentCount = (await dbGet('SELECT COUNT(*) AS c FROM node_port_allocations WHERE server_id = ?', [serverId])).c;
        if (currentCount >= allocationLimit) {
            return res.status(400).json({
                error: `Allocation limit reached (${currentCount}/${allocationLimit}). Contact an administrator to increase the limit.`
            });
        }

        // Determine requested port
        let requestedPort = req.body?.port;
        const availablePorts = await getNodeAvailablePorts(server.node_id);

        if (!requestedPort || requestedPort === 'auto') {
            if (availablePorts.length === 0) {
                return res.status(400).json({ error: 'No available ports remaining on this node.' });
            }
            requestedPort = availablePorts[0];
        } else {
            requestedPort = parseInt(requestedPort);
            if (isNaN(requestedPort) || requestedPort < 1024 || requestedPort > 65535) {
                return res.status(400).json({ error: 'Port must be a valid number between 1024 and 65535.' });
            }
        }

        // Validate port is within node's configured port ranges
        let portRanges = [];
        try {
            portRanges = JSON.parse(node.port_ranges || '[]');
        } catch (_) {}

        if (portRanges.length > 0) {
            const inRange = portRanges.some(r => requestedPort >= r.start && requestedPort <= r.end);
            if (!inRange) {
                return res.status(400).json({
                    error: `Port ${requestedPort} is outside the allowed ranges for node "${node.name}".`
                });
            }
        }

        // PREVENT DUPLICATES: Check if port is already allocated
        const existingAlloc = await dbGet(
            'SELECT * FROM node_port_allocations WHERE node_id = ? AND port = ?',
            [server.node_id, requestedPort]
        );

        if (existingAlloc && existingAlloc.server_id != null) {
            if (existingAlloc.server_id === server.id) {
                return res.status(400).json({ error: `Port ${requestedPort} is already assigned to this server.` });
            } else {
                return res.status(409).json({ error: `Port ${requestedPort} is already assigned to another server.` });
            }
        }

        // Sanitize protocol and notes (default is 'both' = TCP + UDP)
        const rawProto = String(req.body?.protocol || '').toLowerCase().trim();
        const protocol = ['tcp', 'udp', 'both'].includes(rawProto) ? rawProto : (rawProto === 'tcp+udp' ? 'both' : 'both');
        const notes = String(req.body?.notes || '').trim().slice(0, 100);
        const ipAddress = String(req.body?.ip_address || node.ip_address || '').trim();
        const ipAlias = String(req.body?.ip_alias || node.ip_alias || '').trim();

        // Assign port (insert or update)
        if (existingAlloc) {
            await dbRun(
                `UPDATE node_port_allocations
                 SET server_id = ?, protocol = ?, is_primary = 0, notes = ?, ip_address = ?, ip_alias = ?
                 WHERE id = ?`,
                [server.id, protocol, notes, ipAddress, ipAlias, existingAlloc.id]
            );
        } else {
            await dbRun(
                `INSERT INTO node_port_allocations (node_id, port, server_id, protocol, is_primary, notes, ip_address, ip_alias)
                 VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
                [server.node_id, requestedPort, server.id, protocol, notes, ipAddress, ipAlias]
            );
        }

        // Sync additional_ports JSON array
        const allCurrentPorts = (await dbAll('SELECT port FROM node_port_allocations WHERE server_id = ? AND is_primary != 1', [serverId])).map(r => r.port);
        await dbRun('UPDATE servers SET additional_ports = ? WHERE id = ?', [JSON.stringify(allCurrentPorts), serverId]);

        // Sync allocations to remote node daemon if connected
        if (server.node_id) {
            try {
                const fullAllocs = await dbAll('SELECT port, protocol, is_primary FROM node_port_allocations WHERE server_id = ?', [serverId]);
                await queueNodeAction(server.node_id, serverId, 'allocation-sync', {
                    primaryPort: server.port,
                    allocations: fullAllocs
                });
            } catch (_) {}
        }

        // Audit log
        try {
            await dbRun(
                'INSERT INTO node_audit_log (node_id, actor_user_id, action, details) VALUES (?, ?, ?, ?)',
                [server.node_id, req.session.user.id, 'allocation.assigned', JSON.stringify({ server_id: server.id, port: requestedPort, protocol, notes })]
            );
        } catch (_) {}

        res.json({
            success: true,
            message: `Port ${requestedPort} assigned successfully!`,
            port: requestedPort
        });
    } catch (err) {
        console.error('Assign port error:', err);
        res.status(500).json({ error: 'Failed to assign port: ' + err.message });
    }
});

// DELETE /api/servers/:id/network/allocations/:allocId - Remove an additional port
app.all(['/api/servers/:id/network/allocations/:allocId', '/api/servers/:id/network/remove'], requireAuth, async (req, res) => {
    // Only accept DELETE or POST
    if (req.method !== 'DELETE' && req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }
    try {
        const serverId = req.params.id;
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });

        if (!await isAuthorized(req, serverId) || !await canUserManageAllocations(req, server)) {
            return res.status(403).json({ error: 'Access denied. You do not have permission to manage allocations.' });
        }

        const allocId = req.params.allocId || req.body?.allocationId || req.body?.allocId;
        const port = req.body?.port;

        let alloc = null;
        if (allocId) {
            alloc = await dbGet('SELECT * FROM node_port_allocations WHERE id = ? AND server_id = ?', [allocId, serverId]);
        } else if (port) {
            alloc = await dbGet('SELECT * FROM node_port_allocations WHERE port = ? AND server_id = ?', [port, serverId]);
        }

        if (!alloc) {
            return res.status(404).json({ error: 'Allocation not found for this server.' });
        }

        // CANNOT DELETE PRIMARY ALLOCATION
        if (alloc.is_primary === 1 || alloc.port === server.port) {
            return res.status(400).json({
                error: 'Cannot remove the primary allocation. You must switch another port to primary first before removing this one.'
            });
        }

        // Unbind from server
        await dbRun(
            'UPDATE node_port_allocations SET server_id = NULL, is_primary = 0, notes = "" WHERE id = ?',
            [alloc.id]
        );

        // Sync additional_ports JSON
        const allCurrentPorts = (await dbAll('SELECT port FROM node_port_allocations WHERE server_id = ? AND is_primary != 1', [serverId])).map(r => r.port);
        await dbRun('UPDATE servers SET additional_ports = ? WHERE id = ?', [JSON.stringify(allCurrentPorts), serverId]);

        // Sync allocations to remote node daemon if connected
        if (server.node_id) {
            try {
                const fullAllocs = await dbAll('SELECT port, protocol, is_primary FROM node_port_allocations WHERE server_id = ?', [serverId]);
                await queueNodeAction(server.node_id, serverId, 'allocation-sync', {
                    primaryPort: server.port,
                    allocations: fullAllocs
                });
            } catch (_) {}
        }

        // Audit log
        try {
            await dbRun(
                'INSERT INTO node_audit_log (node_id, actor_user_id, action, details) VALUES (?, ?, ?, ?)',
                [alloc.node_id, req.session.user.id, 'allocation.removed', JSON.stringify({ server_id: server.id, port: alloc.port })]
            );
        } catch (_) {}

        res.json({
            success: true,
            message: `Port ${alloc.port} removed successfully and returned to the pool.`
        });
    } catch (err) {
        console.error('Remove allocation error:', err);
        res.status(500).json({ error: 'Failed to remove allocation: ' + err.message });
    }
});

// POST /api/servers/:id/network/primary - Switch Primary Allocation
app.post('/api/servers/:id/network/primary', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });

        if (!await isAuthorized(req, serverId) || !await canUserManageAllocations(req, server)) {
            return res.status(403).json({ error: 'Access denied. You do not have permission to change the primary allocation.' });
        }

        const allocId = req.body?.allocationId || req.body?.allocId;
        const targetPort = req.body?.port;

        let targetAlloc = null;
        if (allocId) {
            targetAlloc = await dbGet('SELECT * FROM node_port_allocations WHERE id = ? AND server_id = ?', [allocId, serverId]);
        } else if (targetPort) {
            targetAlloc = await dbGet('SELECT * FROM node_port_allocations WHERE port = ? AND server_id = ?', [targetPort, serverId]);
        }

        if (!targetAlloc) {
            return res.status(404).json({ error: 'Target allocation not found for this server.' });
        }

        // Already primary?
        if (targetAlloc.is_primary === 1 && targetAlloc.port === server.port) {
            return res.json({ success: true, message: `Port ${targetAlloc.port} is already the primary allocation.` });
        }

        // Switch primary in node_port_allocations
        await dbRun('UPDATE node_port_allocations SET is_primary = 0 WHERE server_id = ?', [serverId]);
        await dbRun('UPDATE node_port_allocations SET is_primary = 1 WHERE id = ?', [targetAlloc.id]);

        // Update servers table
        const newServerIp = targetAlloc.ip_address || server.server_ip;
        const newIpAlias = targetAlloc.ip_alias || server.ip_alias;
        await dbRun(
            'UPDATE servers SET port = ?, server_ip = ?, ip_alias = ? WHERE id = ?',
            [targetAlloc.port, newServerIp, newIpAlias, serverId]
        );

        // Sync additional_ports JSON
        const allCurrentPorts = (await dbAll('SELECT port FROM node_port_allocations WHERE server_id = ? AND is_primary != 1', [serverId])).map(r => r.port);
        await dbRun('UPDATE servers SET additional_ports = ? WHERE id = ?', [JSON.stringify(allCurrentPorts), serverId]);

        // If server has a node, update port via agent port-update command
        if (server.node_id) {
            try {
                await queueNodeAction(server.node_id, serverId, 'port-update', {
                    port: targetAlloc.port,
                    serverType: server.server_type,
                    allocations: allCurrentPorts
                });
                console.log(`📤 Queued primary port change to ${targetAlloc.port} for node ${server.node_id}`);
            } catch (queueErr) {
                console.warn(`⚠️ Failed to queue port-update on node: ${queueErr.message}`);
            }
        }

        // Audit log
        try {
            await dbRun(
                'INSERT INTO node_audit_log (node_id, actor_user_id, action, details) VALUES (?, ?, ?, ?)',
                [targetAlloc.node_id, req.session.user.id, 'allocation.make_primary', JSON.stringify({ server_id: server.id, old_port: server.port, new_port: targetAlloc.port })]
            );
        } catch (_) {}

        // Notification
        await createNotification(server.owner_id, 'Primary Allocation Changed', `Primary port for "${server.name}" was changed to ${targetAlloc.port}`, 'info', {
            icon: 'network-wired',
            type: 'server',
            server_id: server.id
        });

        res.json({
            success: true,
            message: `Primary allocation switched to port ${targetAlloc.port}! Note: You may need to restart the server for changes to take effect.`,
            primaryPort: targetAlloc.port
        });
    } catch (err) {
        console.error('Make primary error:', err);
        res.status(500).json({ error: 'Failed to switch primary allocation: ' + err.message });
    }
});

// POST /api/servers/:id/network/allocations/:allocId/notes - Update notes/alias for an allocation
app.post('/api/servers/:id/network/allocations/:allocId/notes', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        const allocId = req.params.allocId;
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });

        if (!await isAuthorized(req, serverId) || !await canUserManageAllocations(req, server)) {
            return res.status(403).json({ error: 'Access denied.' });
        }

        const alloc = await dbGet('SELECT * FROM node_port_allocations WHERE id = ? AND server_id = ?', [allocId, serverId]);
        if (!alloc) return res.status(404).json({ error: 'Allocation not found.' });

        const notes = String(req.body?.notes || '').trim().slice(0, 100);
        await dbRun('UPDATE node_port_allocations SET notes = ? WHERE id = ?', [notes, allocId]);

        res.json({
            success: true,
            message: 'Allocation note updated.',
            notes
        });
    } catch (err) {
        console.error('Update allocation notes error:', err);
        res.status(500).json({ error: 'Failed to update notes' });
    }
});

// ================================================
// SERVER SETTINGS ROUTES
// ================================================
app.get('/servers/:id/settings', requireAuth, requirePermission('settings'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).render('error', await getTemplateVars(req, null, { message: 'Access denied', status: 403, title: 'Error' }));
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).render('error', await getTemplateVars(req, null, { message: 'Server not found', status: 404, title: 'Error' }));
        
        const serverSettings = JSON.parse(server.settings || '{}');
        const eggView = await buildEggView(server);
        // App runtimes have no Minecraft version manifest — skip the fetch entirely
        const runtimeKind = !eggView && isAppRuntimeType(server.server_type) ? String(server.server_type).toLowerCase() : null;
        const versions = (eggView || runtimeKind) ? [] : await fetchMinecraftVersions(server.server_type);
        const serverSoftware = (eggView || runtimeKind) ? {} : getAvailableServerSoftware();
        const pythonVersion = normalizePythonVersion(server.python_version || 'any') || 'any';
        const javaVersion = normalizeJavaVersion(server.java_version || 'any') || 'any';
        
        // Disk usage: fetch from remote node stats
        let diskUsage = 0;
        let diskUsagePercent = 0;
        try {
            if (server.node_id) {
                // Fetch disk usage from remote node
                console.log(`📊 Fetching disk stats for server ${serverId} from remote node ${server.node_id}`);
                const stats = await remoteNodeRequest(server.node_id, 'GET', `/servers/${serverId}/stats`, { timeoutMs: 10000 });
                console.log(`📊 Stats from remote node (keys):`, Object.keys(stats));
                
                // Stats can be in different formats
                let diskData = stats;
                if (stats && stats.result) {
                    diskData = stats.result;
                }
                
                if (diskData) {
                    // Get diskUsedMB and convert to bytes
                    const diskUsedMB = diskData.diskUsedMB || 0;
                    diskUsage = diskUsedMB * 1024 * 1024;
                    diskUsagePercent = diskData.disk || diskData.diskPercent || 0;
                    console.log(`✅ Disk: ${diskUsagePercent}% (${diskUsedMB} MB = ${diskUsage} bytes)`);
                }
            }
        } catch (statsErr) {
            console.warn(`⚠️ Failed to fetch disk stats from remote node: ${statsErr.message}`);
        }
        
        // Get template vars with server context
        const templateVars = await getTemplateVars(req, server, {
            serverSettings,
            versions,
            serverSoftware,
            eggView,
            runtimeKind,
            pythonVersion,
            pythonVersionOpts: PYTHON_VERSION_OPTS,
            javaVersion,
            javaVersionOpts: JAVA_VERSION_OPTS,
            diskUsage: formatFileSize(diskUsage),
            diskUsagePercent,
            serverId,
            _mcJarsServer: isMinecraftJarServer(server),
            _serverMaintenance: Number(server.maintenance) === 1,
            query: req.query,
            currentPage: 'settings',
            activePage: 'settings',
            title: `${server.name} - Settings`
        });
        
        // Ensure server is explicitly available at top level for sidebar
        templateVars.server = server;
        
        res.render('servers/settings', templateVars);
    } catch (err) {
        console.error('Settings error:', err);
        res.status(500).render('error', await getTemplateVars(req, null, { message: 'Failed to load settings', status: 500, title: 'Error' }));
    }
});
// Get versions for specific server software
app.get('/servers/:id/settings/versions/:serverType', requireAuth, requirePermission('settings'), async (req, res) => {
    try {
        const serverId = req.params.id;
        const serverType = req.params.serverType;
        
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        
        let versions = [];
        if (!isAppRuntimeType(serverType)) {
            if (SERVER_SOFTWARE[serverType]) {
                versions = await fetchMinecraftVersions(serverType);
            } else {
                const custom = await getCustomType(serverType);
                versions = custom ? await fetchCustomTypeVersions(custom) : [];
            }
        }
        res.json({ success: true, versions });
    } catch (err) {
        console.error('Fetch versions error:', err);
        res.status(500).json({ error: 'Failed to fetch versions' });
    }
});

// Validate custom version
app.post('/servers/:id/settings/validate-version', requireAuth, requirePermission('settings'), async (req, res) => {
    try {
        const serverId = req.params.id;
        const { version, serverType } = req.body;
        
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        
        if (!version) {
            return res.status(400).json({ error: 'Version is required' });
        }
        
        const isValid = isValidMinecraftVersion(version);
        
        if (isValid) {
            res.json({ 
                success: true, 
                valid: true, 
                message: `Version "${version}" is valid for ${serverType}`,
                version: version.trim()
            });
        } else {
            res.json({ 
                success: true, 
                valid: false, 
                message: 'Invalid version format. Use formats like: 1.20.1, 1.19.4, 20w14a, latest, etc.'
            });
        }
    } catch (err) {
        console.error('Validate version error:', err);
        res.status(500).json({ error: 'Failed to validate version' });
    }
});

app.post('/servers/:id/settings/update', requireAuth, requirePermission('settings'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        
        const { name, description, version, serverType, python_version, java_version } = req.body;
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        
        if (!server) {
            return res.status(404).json({ error: 'Server not found' });
        }
        
        // Eggs and app runtimes are not type-swappable from the settings page —
        // their runtime comes from the egg/runtime, not from server_type.
        const allowTypeChange = !!(version && serverType) && !isEggOrRuntimeServer(server);
        if ((version || serverType) && !allowTypeChange) {
            console.log(`Server ${serverId}: ignoring serverType/version change — egg/runtime server (${server.server_type})`);
        }
        
        if (server.owner_id !== req.session.user.id && req.session.user.role !== 'admin') {
            return res.status(403).json({ error: 'Access denied' });
        }
        
        if (!name) {
            return res.status(400).json({ error: 'Server name is required' });
        }
        
        // Update server information
        const updateFields = [name, description || null];
        let updateQuery = 'UPDATE servers SET name = ?, description = ?';
        
        let message = 'Settings updated successfully';
        
        // If version and serverType are provided, update them too (MC-like servers only)
        if (allowTypeChange) {
            updateQuery += ', version = ?, server_type = ?';
            updateFields.push(version, serverType);
            
            // DO NOT change port when server type changes - keep existing port
            // Only update configuration files to match the new server type
            if (serverType !== server.server_type) {
                console.log(`Server ${serverId} type changed from ${server.server_type} to ${serverType}, keeping existing port ${server.port}`);
                message += ` Server type updated. Port ${server.port} preserved.`;
            }
            
            message += '. Server software and version updated - restart server to apply changes.';
        }
        
        // Python runtime selection for pythonapp servers — validated against the
        // same allowlist the create flow uses; needs a reinstall/restart to move
        // an existing install onto the new interpreter.
        if (python_version !== undefined) {
            const py = normalizePythonVersion(python_version);
            if (py === null) {
                return res.status(400).json({ error: `Invalid Python version — pick one of: ${PYTHON_VERSION_OPTS.join(', ')}` });
            }
            updateQuery += ', python_version = ?';
            updateFields.push(py);
            if (String(server.server_type).toLowerCase() === 'pythonapp') {
                message += ' Python runtime set to ' + (py === 'any' ? 'the system python3' : 'Python ' + py) + ' — takes effect on the next (re)start.';
            }
        }
        
        // Java runtime selection for plain Minecraft servers (Pterodactyl-style
        // JDK switch) — the agent resolves the matching java on the node.
        if (java_version !== undefined) {
            const jv = normalizeJavaVersion(java_version);
            if (jv === null) {
                return res.status(400).json({ error: `Invalid Java version — pick one of: ${JAVA_VERSION_OPTS.join(', ')}` });
            }
            updateQuery += ', java_version = ?';
            updateFields.push(jv);
            if (!isEggOrRuntimeServer(server)) {
                message += ' Java runtime set to ' + (jv === 'any' ? 'the system default (java)' : 'Java ' + jv) + ' — takes effect on the next start.';
            }
        }

        updateQuery += ' WHERE id = ?';
        updateFields.push(serverId);
        
        await dbRun(updateQuery, updateFields);
        
        // If server type changed, update configuration files with existing port
        if (allowTypeChange && serverType !== server.server_type) {
            try {
                // Use the existing port (don't change it)
                await updateServerConfigurationPort(serverId, serverType, server.port);
                console.log(`Updated configuration files for server ${serverId} (${serverType}) with existing port ${server.port}`);
            } catch (configErr) {
                console.error(`Failed to update configuration files for server ${serverId}:`, configErr);
                // Don't fail the entire request for config file issues
            }
        }
        
        res.json({ success: true, message });
    } catch (err) {
        console.error('Update settings error:', err);
        res.status(500).json({ error: 'Failed to update settings' });
    }
});

// ================================================
// VELOCITY CONFIGURATION MANAGEMENT SYSTEM
// ================================================

// Velocity configuration page
app.get('/servers/:id/velocity', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!(await isAuthorized(req, serverId))) {
            return res.status(403).send('Access denied');
        }

        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) {
            return res.status(404).send('Server not found');
        }

        // Only allow for Velocity servers
        if (server.server_type !== 'velocity') {
            return res.status(400).send('This server is not a Velocity proxy server');
        }

        res.render('servers/velocity', await getTemplateVars(req, server, {
            activePage: 'velocity',
            currentPage: 'velocity-config'
        }));
    } catch (err) {
        console.error('Velocity config page error:', err);
        res.status(500).send('Internal server error');
    }
});

// Get current Velocity configuration as JSON
app.get('/servers/:id/velocity/get', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!(await isAuthorized(req, serverId))) {
            return res.status(403).json({ error: 'Access denied' });
        }

        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) {
            return res.status(404).json({ error: 'Server not found' });
        }

        if (server.server_type !== 'velocity') {
            return res.status(400).json({ error: 'This server is not a Velocity proxy server' });
        }

        const configPath = resolveServerPath(serverId, 'velocity.toml');
        let config = {};

        if (fs.existsSync(configPath)) {
            try {
                const content = fs.readFileSync(configPath, 'utf8');
                config = parseVelocityToml(content);
            } catch (err) {
                console.error('Error reading velocity.toml:', err);
                config = getDefaultVelocityConfig(server);
            }
        } else {
            config = getDefaultVelocityConfig(server);
            await updateVelocityConfig(serverId, config);
        }

        res.json({ success: true, config });
    } catch (err) {
        console.error('Get Velocity config error:', err);
        res.status(500).json({ error: 'Failed to load Velocity configuration' });
    }
});

// Save Velocity configuration
app.post('/servers/:id/velocity/save', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!(await isAuthorized(req, serverId))) {
            return res.status(403).json({ error: 'Access denied' });
        }

        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) {
            return res.status(404).json({ error: 'Server not found' });
        }

        if (server.server_type !== 'velocity') {
            return res.status(400).json({ error: 'This server is not a Velocity proxy server' });
        }

        const { config } = req.body;
        if (!config || typeof config !== 'object') {
            return res.status(400).json({ error: 'Invalid configuration data' });
        }

        // Ensure bind port is protected
        config.bind = `0.0.0.0:${server.port}`;

        const configPath = resolveServerPath(serverId, 'velocity.toml');
        
        // Write configuration to file
        writeVelocityToml(config, configPath);

        console.log(`Velocity configuration saved for server ${serverId}`);
        
        res.json({ 
            success: true, 
            message: 'Velocity configuration saved successfully!',
            warning: 'Bind port is protected and managed automatically'
        });
    } catch (err) {
        console.error('Save Velocity config error:', err);
        res.status(500).json({ error: 'Failed to save Velocity configuration' });
    }
});

// Reset Velocity configuration to defaults
app.post('/servers/:id/velocity/reset', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!(await isAuthorized(req, serverId))) {
            return res.status(403).json({ error: 'Access denied' });
        }

        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) {
            return res.status(404).json({ error: 'Server not found' });
        }

        if (server.server_type !== 'velocity') {
            return res.status(400).json({ error: 'This server is not a Velocity proxy server' });
        }

        const defaultConfig = getDefaultVelocityConfig(server);
        await updateVelocityConfig(serverId, defaultConfig);

        console.log(`Velocity configuration reset to defaults for server ${serverId}`);
        
        res.json({ 
            success: true, 
            message: 'Velocity configuration reset to defaults!',
            config: defaultConfig
        });
    } catch (err) {
        console.error('Reset Velocity config error:', err);
        res.status(500).json({ error: 'Failed to reset Velocity configuration' });
    }
});

// ================================================
// VELOCITY CONFIGURATION HELPER FUNCTIONS
// ================================================

// Parse Velocity TOML configuration
function parseVelocityToml(content) {
    const config = {};
    const lines = content.split('\n');
    let currentSection = null;
    
    for (const line of lines) {
        const trimmed = line.trim();
        
        // Skip comments and empty lines
        if (!trimmed || trimmed.startsWith('#')) continue;
        
        // Handle sections
        if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
            currentSection = trimmed.slice(1, -1);
            if (!config[currentSection]) config[currentSection] = {};
            continue;
        }
        
        // Handle key-value pairs
        const equalIndex = trimmed.indexOf('=');
        if (equalIndex === -1) continue;
        
        const key = trimmed.substring(0, equalIndex).trim();
        let value = trimmed.substring(equalIndex + 1).trim();
        
        // Parse value types
        if (value.startsWith('"') && value.endsWith('"')) {
            value = value.slice(1, -1); // String
        } else if (value === 'true' || value === 'false') {
            value = value === 'true'; // Boolean
        } else if (!isNaN(value)) {
            value = parseInt(value); // Number
        } else if (value.startsWith('[') && value.endsWith(']')) {
            // Array
            value = value.slice(1, -1).split(',').map(v => v.trim().replace(/"/g, ''));
        }
        
        if (currentSection) {
            config[currentSection][key] = value;
        } else {
            config[key] = value;
        }
    }
    
    return config;
}

// Generate default Velocity configuration
function getDefaultVelocityConfig(server) {
    return {
        // Main configuration
        'config-version': '2.6',
        'bind': `0.0.0.0:${server.port}`,
        'motd': server.name || 'A Velocity Server',
        'show-max-players': 500,
        'online-mode': true,
        'prevent-client-proxy-connections': false,
        'player-info-forwarding-mode': 'MODERN',
        'forwarding-secret-file': 'forwarding.secret',
        'announce-forge': false,
        'kick-existing-players': false,
        'ping-passthrough': 'DISABLED',
        'enable-player-address-logging': true,
        'bungee-plugin-message-channel': true,
        'show-ping-requests': false,
        'failover-on-unexpected-server-disconnect': true,
        'announce-proxy-commands': true,
        'log-command-executions': false,
        'log-player-connections': true,
        
        // Servers section
        'servers': {
            'lobby': 'localhost:25565',
            'survival': 'localhost:25566'
        },
        
        // Try section
        'try': ['lobby'],
        
        // Forced hosts
        'forced-hosts': {},
        
        // Advanced section
        'advanced': {
            'compression-threshold': 256,
            'compression-level': -1,
            'login-ratelimit': 3000,
            'connection-timeout': 5000,
            'read-timeout': 30000,
            'haproxy-protocol': false,
            'tcp-fast-open': false,
            'bungee-plugin-message-channel': true,
            'show-ping-requests': false,
            'failover-on-unexpected-server-disconnect': true,
            'announce-proxy-commands': true,
            'log-command-executions': false,
            'log-player-connections': true
        },
        
        // Query section
        'query': {
            'enabled': false,
            'port': server.port + 1,
            'map': 'Velocity',
            'show-plugins': false
        }
    };
}

// Write Velocity TOML configuration
function writeVelocityToml(config, filePath) {
    let content = '# Velocity Configuration\n';
    content += '# Generated by Minecraft Server Panel\n\n';
    
    // Write main configuration values
    const mainKeys = ['config-version', 'bind', 'motd', 'show-max-players', 'online-mode', 
                     'prevent-client-proxy-connections', 'player-info-forwarding-mode', 
                     'forwarding-secret-file', 'announce-forge', 'kick-existing-players',
                     'ping-passthrough', 'enable-player-address-logging', 'bungee-plugin-message-channel',
                     'show-ping-requests', 'failover-on-unexpected-server-disconnect',
                     'announce-proxy-commands', 'log-command-executions', 'log-player-connections'];
    
    for (const key of mainKeys) {
        if (config[key] !== undefined) {
            content += `${key} = ${formatTomlValue(config[key])}\n`;
        }
    }
    
    content += '\n';
    
    // Write servers section
    if (config.servers) {
        content += '[servers]\n';
        for (const [name, address] of Object.entries(config.servers)) {
            content += `${name} = "${address}"\n`;
        }
        content += '\n';
    }
    
    // Write try section
    if (config.try && Array.isArray(config.try)) {
        content += `try = [${config.try.map(s => `"${s}"`).join(', ')}]\n\n`;
    }
    
    // Write forced-hosts section
    if (config['forced-hosts']) {
        content += '[forced-hosts]\n';
        for (const [host, server] of Object.entries(config['forced-hosts'])) {
            content += `"${host}" = "${server}"\n`;
        }
        content += '\n';
    }
    
    // Write advanced section
    if (config.advanced) {
        content += '[advanced]\n';
        for (const [key, value] of Object.entries(config.advanced)) {
            content += `${key} = ${formatTomlValue(value)}\n`;
        }
        content += '\n';
    }
    
    // Write query section
    if (config.query) {
        content += '[query]\n';
        for (const [key, value] of Object.entries(config.query)) {
            content += `${key} = ${formatTomlValue(value)}\n`;
        }
        content += '\n';
    }
    
    fs.writeFileSync(filePath, content, 'utf8');
}

// Format value for TOML
function formatTomlValue(value) {
    if (typeof value === 'string') {
        return `"${value}"`;
    } else if (typeof value === 'boolean') {
        return value.toString();
    } else if (typeof value === 'number') {
        return value.toString();
    } else if (Array.isArray(value)) {
        return `[${value.map(v => `"${v}"`).join(', ')}]`;
    }
    return `"${value}"`;
}

// Update Velocity configuration file
async function updateVelocityConfig(serverId, config) {
    const configPath = resolveServerPath(serverId, 'velocity.toml');
    writeVelocityToml(config, configPath);
}

// Server delete route
app.post('/servers/:id/delete', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        
        // ONLY ADMIN can delete servers
        if (req.session.user.role !== 'admin') {
            return res.status(403).json({ error: 'Only administrators can delete servers' });
        }
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        
        if (!server) {
            return res.status(404).json({ error: 'Server not found' });
        }
        
        // Stop server if running
        await stopServer(serverId, true);
        
        // If remote server, queue action to daemon
        if (server.node_id) {
            console.log(`📤 Queuing delete command for remote node ${server.node_id}, server ${serverId}`);
            const delEgg = parseEggSpec(server);
            await queueNodeAction(server.node_id, serverId, 'delete', { ...(delEgg ? { egg: delEgg } : {}) });
            // Delete from database
            await dbRun('DELETE FROM servers WHERE id = ?', [serverId]);
            return res.json({ success: true, message: 'Server deletion queued on remote node' });
        }
        
        // Delete from database
        await dbRun('DELETE FROM servers WHERE id = ?', [serverId]);
        
        // Remote-only architecture: server files are deleted on remote node via agent
        // No local files to clean up
        
        // Clean up any remaining references
        delete global.serverProcesses[serverId];
        delete serverStartTimes[serverId];
        delete onlinePlayers[serverId];
        delete liveStats[serverId];
        
        res.json({ success: true, message: 'Server deleted successfully' });
    } catch (err) {
        console.error('Delete server error:', err);
        res.status(500).json({ error: 'Failed to delete server' });
    }
});
app.post('/servers/:id/settings/reinstall', requireAuth, requirePermission('settings'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) {
            return res.status(404).json({ error: 'Server not found' });
        }
        
        if (server.owner_id !== req.session.user.id && req.session.user.role !== 'admin') {
            return res.status(403).json({ error: 'Access denied' });
        }
        
        // Stop server if running
        if (await isServerRunning(serverId)) {
            await stopServer(serverId, true);
        }
        

        if (server.node_id) {
            console.log(`📤 Queuing reinstall command for remote node ${server.node_id}, server ${serverId}`);
            const _rtType = String(req.body.server_type || server.server_type || '');
            const _egg = parseEggSpec(server);
            await queueNodeAction(server.node_id, serverId, 'reinstall', {
                version: req.body.version || server.version,
                serverType: _rtType,
                ...(isAppRuntimeType(_rtType) ? { runtime: { kind: _rtType, ...(_rtType === 'pythonapp' ? { python: normalizePythonVersion(server.python_version || 'any') || 'any' } : {}) } } : {}),
                ...(((_rtType === 'nodeapp' || _rtType === 'pythonapp') && server.startup_command) ? { startup_command: server.startup_command } : {}),
                ...(_egg ? { egg: _egg } : {})
            });
            return res.json({ 
                success: true, 
                message: '✅ Server reinstall queued on remote node!' 
            });
        }
        
        // Remote-only: a server without a node cannot be reinstalled
        return res.status(400).json({ error: 'Server has no node assigned and this panel is remote-only' });
    } catch (err) {
        console.error('Server reinstall error:', err);
        res.status(500).json({ error: 'Failed to reinstall server: ' + err.message });
    }
});
// ================================================
// STARTUP ROUTES
// ================================================
// Single source of truth for server.properties: the file on the node, read as
// raw strings in file order so the editor mirrors exactly what is on disk.
async function loadLiveProperties(server, timeoutMs = 6000) {
    if (!server || !server.node_id) return { ok: false, reason: 'not_remote', entries: [] };
    try {
        const data = await remoteNodeRequest(server.node_id, 'GET', `/servers/${server.id}/properties`, { timeoutMs });
        const entries = (Array.isArray(data && data.entries) ? data.entries : []).map(propertyEntryView);
        if (!entries.length) {
            return { ok: false, reason: data && data.exists === false ? 'file_missing' : 'no_data', entries: [] };
        }
        return { ok: true, entries, mtime: (data && data.mtime) || null };
    } catch (err) {
        return { ok: false, reason: 'daemon_unreachable', error: err.message, entries: [] };
    }
}

// Mirror a partial properties change into the settings.properties snapshot the
// startup page falls back on (the node file stays the source of truth).
async function mirrorSettingsProperties(server, changes) {
    try {
        let settings = {};
        try { settings = JSON.parse(server.settings || '{}'); } catch { settings = {}; }
        const merged = { ...(settings.properties || {}), ...changes };
        settings.properties = merged;
        await dbRun('UPDATE servers SET settings = ? WHERE id = ?', [JSON.stringify(settings), server.id]);
    } catch (err) {
        console.warn(`[properties] snapshot mirror failed for server ${server.id}:`, err.message);
    }
}

// Keys the panel owns: changing them here would desynchronise the allocated
// port and the node's connection data, so they stay read-only.
const PANEL_OWNED_PROPERTY_KEYS = ['server-port', 'server-ip'];

function propertyEntryView(entry) {
    const key = String(entry && entry.key != null ? entry.key : '');
    const value = String(entry && entry.value != null ? entry.value : '');
    return { key, value, boolean: value === 'true' || value === 'false', readonly: PANEL_OWNED_PROPERTY_KEYS.includes(key) };
}

// Group keys into readable sections; anything unmatched falls into "Other",
// so a modded server's custom properties still show up.
const PROPERTY_GROUPS = [
    { name: 'Session & Players', test: k => /^(online-mode|max-players|white-list|enforce-whitelist|player-idle-timeout|spawn-protection|force-gamemode|gamemode|difficulty|hardcore|hide-online-players|op-permission-level|view-distance|simulation-distance)$/.test(k) },
    { name: 'World', test: k => /^(level-name|level-seed|level-type|generator-settings|generate-structures|max-world-size|region-file-compression|initial-enabled-packs|initial-disabled-packs|accepts-transfers)$/.test(k) },
    { name: 'Network', test: k => /^(rcon|query|broadcast|network-compression-threshold|rate-limit|status-heartbeat-interval|server-ip|server-port)/.test(k) || k === 'prevent-proxy-connections' },
    { name: 'Messages & Branding', test: k => /^(motd|server-name|bug-report-link|text-filtering)/.test(k) },
    { name: 'Resource Pack', test: k => /^resource-pack|require-resource-pack/.test(k) },
    { name: 'Performance', test: k => /^(max-tick-time|max-chained-neighbor-updates|sync-chunk-writes|use-native-transport|pause-when-empty-seconds|function-permission-level|entity-broadcast-range-percentage|debug)$/.test(k) },
    { name: 'Management Server', test: k => /^management-server/.test(k) },
    { name: 'Security & Privacy', test: k => /^(enforce-secure-profile|log-ips|enable-status|enable-query|enable-rcon)$/.test(k) }
];

function groupPropertyEntries(entries) {
    const buckets = PROPERTY_GROUPS.map(g => ({ name: g.name, test: g.test, items: [] }));
    const other = { name: 'Other', test: null, items: [] };
    for (const entry of entries) {
        const bucket = buckets.find(g => g.test(entry.key));
        (bucket || other).items.push(entry);
    }
    return buckets.concat([other])
        .filter(g => g.items.length)
        .map(g => ({ name: g.name, items: g.items }));
}

app.get('/servers/:id/startup', requireAuth, requirePermission('startup'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).send('Access denied');
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).send('Server not found');

        const eggView = await buildEggView(server);

        // App runtimes (pythonapp/nodeapp/static) have no server.properties —
        // render the runtime view instead of an empty, broken-looking editor.
        const runtimeKindOnStartup = isAppRuntimeType(server.server_type) ? String(server.server_type).toLowerCase() : null;
        if (runtimeKindOnStartup) {
            return res.render('servers/startup', await getTemplateVars(req, server, {
                startup: resolveStartupForDisplay(server.startup_command, server),
                runtimeView: {
                    kind: runtimeKindOnStartup,
                    python: normalizePythonVersion(server.python_version || 'any') || 'any',
                    pythonVersionOpts: PYTHON_VERSION_OPTS
                },
                source: 'runtime',
                sourceError: null,
                fileMtime: null,
                groupedPropsJson: '[]',
                success: req.query.success,
                error: req.query.error,
                serverId: server.id,
                activePage: 'startup',
                currentPage: 'startup',
                title: `${server.name} - Startup`
            }));
        }

        // Egg servers have no server.properties — skip the live-read entirely
        // and hand the template the egg runtime instead of an empty editor.
        if (eggView) {
            return res.render('servers/startup', await getTemplateVars(req, server, {
                startup: eggView.startupRaw,
                eggView,
                source: 'egg',
                sourceError: null,
                fileMtime: null,
                groupedPropsJson: '[]',
                success: req.query.success,
                error: req.query.error,
                serverId: server.id,
                activePage: 'startup',
                currentPage: 'startup',
                title: `${server.name} - Startup`
            }));
        }

        const startup = resolveStartupForDisplay(server.startup_command, server);

        const live = await loadLiveProperties(server);
        let entries = live.entries;
        let source = live.ok ? 'live' : 'stored';

        // Honest fallback: the last values this panel wrote, never invented
        // defaults, and the page labels it so the user knows it isn't the file.
        if (!live.ok) {
            let storedSettings = {};
            try { storedSettings = JSON.parse(server.settings || '{}'); } catch (e) { storedSettings = {}; }
            const stored = storedSettings.properties || {};
            entries = Object.keys(stored).map(key => propertyEntryView({ key, value: stored[key] }));
        }

        res.render('servers/startup', await getTemplateVars(req, server, {
            startup,
            source,
            sourceError: live.error || live.reason || null,
            fileMtime: live.mtime || null,
            groupedPropsJson: JSON.stringify(groupPropertyEntries(entries)),
            javaVersion: normalizeJavaVersion(server.java_version || 'any') || 'any',
            javaVersionOpts: JAVA_VERSION_OPTS,
            success: req.query.success,
            error: req.query.error,
            serverId: server.id,
            activePage: 'startup',
            currentPage: 'startup',
            title: `${server.name} - Startup`
        }));
    } catch (err) {
        console.error('Startup page error', err);
        res.status(500).send('Internal error');
    }
});

// Live re-read for the editor (called by the page's refresh + auto-poll)
app.get('/servers/:id/startup/properties', requireAuth, requirePermission('startup'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ ok: false, error: 'Access denied' });
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ ok: false, error: 'Server not found' });
        if (isEggOrRuntimeServer(server)) return res.status(400).json({ ok: false, error: 'server.properties is only available for Minecraft servers' });

        const live = await loadLiveProperties(server);
        if (!live.ok) return res.status(502).json({ ok: false, reason: live.reason, error: live.error || 'server.properties is not readable' });

        res.json({ ok: true, source: 'live', mtime: live.mtime, entries: live.entries });
    } catch (err) {
        console.error('Startup properties refresh error', err);
        res.status(500).json({ ok: false, error: err.message });
    }
});
app.post('/servers/:id/startup/update', requireAuth, requirePermission('startup'), async (req, res) => {
    const serverId = req.params.id;
    const wantsJson = req.xhr === true || req.accepts(['html', 'json']) === 'json';
    const fail = (status, message) => {
        if (wantsJson) return res.status(status).json({ ok: false, error: message });
        return res.redirect(`/servers/${serverId}/startup?error=${encodeURIComponent(message)}`);
    };
    try {
        if (!await isAuthorized(req, serverId)) return fail(403, 'Access denied');
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return fail(404, 'Server not found');

        const body = req.body || {};

        // ---- Egg servers: this route edits the egg's environment variables ----
        // (user_editable only, per the egg type — never keys the egg did not opt
        // into). The node picks them up on the next (re)start from egg_config.
        const eggSpec = parseEggSpec(server);
        if (eggSpec) {
            const type = eggSpec.egg_key ? await getCustomType(eggSpec.egg_key) : null;
            let typeVars = [];
            try { typeVars = JSON.parse((type && type.variables) || '[]') || []; } catch { typeVars = []; }
            if (!Array.isArray(typeVars)) typeVars = [];
            const editable = new Map();
            for (const v of typeVars) {
                const key = String(v.env_variable || '').trim();
                if (key && v.user_editable !== false) editable.set(key, v);
            }
            const currentEnv = (eggSpec.env && typeof eggSpec.env === 'object') ? { ...eggSpec.env } : {};
            const submitted = body.egg_env && typeof body.egg_env === 'object' ? body.egg_env : {};
            let changed = 0;
            for (const [key, raw] of Object.entries(submitted)) {
                if (!editable.has(key)) continue; // not egg-editable, or not an egg variable — ignored
                const value = Array.isArray(raw) ? raw[raw.length - 1] : raw;
                const clean = String(value == null ? '' : value).replace(/[\r\n\0]/g, '').slice(0, 500);
                if (String(currentEnv[key] == null ? '' : currentEnv[key]) !== clean) {
                    currentEnv[key] = clean;
                    changed++;
                }
            }
            // Optional runtime image switch (Pterodactyl-style "Docker Image"
            // select). The option list is the egg type's declared docker_images
            // — never an arbitrary string from the form.
            let imageChanged = false;
            const submittedImage = typeof body.egg_image === 'string' ? body.egg_image.trim().slice(0, 300) : '';
            if (submittedImage) {
                const allowed = new Set([String(eggSpec.image || '')]);
                try {
                    const di = JSON.parse((type && type.docker_images) || '{}') || {};
                    for (const img of Object.values(di)) {
                        if (typeof img === 'string' && img.trim()) allowed.add(img.trim());
                    }
                } catch {}
                if (!allowed.has(submittedImage)) {
                    return fail(400, "That image is not one of the egg's declared Docker images");
                }
                if (submittedImage !== String(eggSpec.image || '')) {
                    eggSpec.image = submittedImage;
                    imageChanged = true;
                }
            }
            if (changed) eggSpec.env = currentEnv;
            if (changed || imageChanged) {
                const mirror = String(eggSpec.startup_raw || '').trim();
                if (mirror) {
                    await dbRun('UPDATE servers SET egg_config = ?, startup_command = ? WHERE id = ?',
                        [JSON.stringify(eggSpec), mirror, serverId]);
                } else {
                    await dbRun('UPDATE servers SET egg_config = ? WHERE id = ?', [JSON.stringify(eggSpec), serverId]);
                }
            }
            const parts = [];
            if (changed) parts.push(`${changed} environment variable${changed === 1 ? '' : 's'} saved`);
            if (imageChanged) parts.push('image changed');
            const message = parts.length
                ? parts.join('; ') + ' — restart the server to apply'
                : 'No environment changes were needed';
            if (wantsJson) return res.json({ ok: true, message, changed, imageChanged });
            return res.redirect(`/servers/${serverId}/startup?success=${encodeURIComponent(message)}`);
        }

        // The file on the node is the baseline: nothing is written blind and no
        // key the file doesn't have can be injected through this form.
        const live = await loadLiveProperties(server);
        if (!live.ok) {
            return fail(502, live.reason === 'daemon_unreachable'
                ? 'The node daemon is unreachable, so server.properties could not be read or saved'
                : 'server.properties is not readable on this node');
        }

        const fileValues = new Map(live.entries.map(e => [e.key, e.value]));
        const editable = new Set(live.entries.filter(e => !e.readonly).map(e => e.key));

        let booleanKeys = [];
        try {
            const parsed = JSON.parse(typeof body.boolean_keys === 'string' ? body.boolean_keys : '[]');
            if (Array.isArray(parsed)) booleanKeys = parsed.map(String);
        } catch (e) { booleanKeys = []; }

        const submitted = body.properties && typeof body.properties === 'object' ? body.properties : {};
        const wanted = new Map();
        for (const [key, raw] of Object.entries(submitted)) {
            if (!editable.has(key)) continue;
            // Duplicate names (a stray hidden field) must never become an array
            const value = Array.isArray(raw) ? raw[raw.length - 1] : raw;
            wanted.set(key, booleanKeys.includes(key) ? (String(value) === 'true' ? 'true' : 'false') : String(value == null ? '' : value));
        }

        // An unchecked checkbox submits nothing at all. Only treat a missing
        // boolean key as false when this submission is the complete current
        // form (sentinel present); a stale form must not blank the file.
        if (body.toggle_fields) {
            for (const key of booleanKeys) {
                if (editable.has(key) && !wanted.has(key)) wanted.set(key, 'false');
            }
        }

        const changes = {};
        for (const [key, value] of wanted) {
            if (fileValues.get(key) !== value) changes[key] = value;
        }
        const changeCount = Object.keys(changes).length;

        // Await the node so the page can never show a pre-save file
        if (changeCount) {
            const commandId = await queueNodeAction(server.node_id, serverId, 'properties-save', { properties: changes });
            await waitForNodeCommand(server.node_id, commandId, 30000);
        }

        // Re-read the real file; the database snapshot mirrors it exactly
        const after = await loadLiveProperties(server);
        const fileNow = after.ok ? after.entries : live.entries.map(e =>
            propertyEntryView({ key: e.key, value: changes[e.key] !== undefined ? changes[e.key] : e.value }));

        let settings = {};
        try { settings = JSON.parse(server.settings || '{}'); } catch (e) { settings = {}; }
        settings.properties = Object.fromEntries(fileNow.map(e => [e.key, e.boolean ? e.value === 'true' : e.value]));

        // The startup command is not editable here: it belongs to the admin
        // server create/edit pages, so this route only ever touches properties.
        await dbRun('UPDATE servers SET settings = ? WHERE id = ?', [JSON.stringify(settings), serverId]);

        const message = changeCount
            ? `${changeCount} propert${changeCount === 1 ? 'y' : 'ies'} written to server.properties`
            : 'No property changes were needed';

        if (wantsJson) {
            return res.json({ ok: true, message, changed: Object.keys(changes), mtime: after.mtime, entries: fileNow });
        }
        return res.redirect(`/servers/${serverId}/startup?success=${encodeURIComponent(message)}`);
    } catch (err) {
        console.error('Update startup error', err);
        return fail(500, err.message || 'Failed to update startup or server properties');
    }
});

// Pterodactyl-style JDK switch for plain Minecraft servers.
app.post('/servers/:id/startup/java-version', requireAuth, requirePermission('startup'), async (req, res) => {
    const serverId = req.params.id;
    try {
        if (!await isAuthorized(req, serverId)) return res.status(403).send('Access denied');
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).send('Server not found');
        if (isEggOrRuntimeServer(server)) {
            return res.redirect('/servers/' + serverId + '/startup?error=' + encodeURIComponent('Java Runtime only applies to plain Minecraft servers — egg/runtime servers use their own image selection.'));
        }
        const jv = normalizeJavaVersion(req.body && req.body.java_version);
        if (jv === null) {
            return res.redirect('/servers/' + serverId + '/startup?error=' + encodeURIComponent('Invalid Java version — pick one of: ' + JAVA_VERSION_OPTS.join(', ')));
        }
        await dbRun('UPDATE servers SET java_version = ? WHERE id = ?', [jv, serverId]);
        logAudit(req, 'server.java_version_set', 'server', serverId, { java_version: jv });
        const msg = jv === 'any'
            ? 'Java Runtime set to the system default (java). Applies on next start.'
            : 'Java Runtime set to Java ' + jv + '. Applies on next start — the agent resolves the matching interpreter on the node.';
        return res.redirect('/servers/' + serverId + '/startup?success=' + encodeURIComponent(msg));
    } catch (err) {
        console.error('Java runtime save error', err);
        return res.redirect('/servers/' + serverId + '/startup?error=' + encodeURIComponent('Failed to save the Java Runtime selection.'));
    }
});

// Python runtime switch for pythonapp servers (same shape as the JDK switch;
// the Settings page also offers this — both save the same column).
app.post('/servers/:id/startup/python-version', requireAuth, requirePermission('startup'), async (req, res) => {
    const serverId = req.params.id;
    try {
        if (!await isAuthorized(req, serverId)) return res.status(403).send('Access denied');
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).send('Server not found');
        if (String(server.server_type || '').toLowerCase() !== 'pythonapp') {
            return res.redirect('/servers/' + serverId + '/startup?error=' + encodeURIComponent('Python Runtime only applies to Python App servers.'));
        }
        const py = normalizePythonVersion(req.body && req.body.python_version);
        if (py === null) {
            return res.redirect('/servers/' + serverId + '/startup?error=' + encodeURIComponent('Invalid Python version — pick one of: ' + PYTHON_VERSION_OPTS.join(', ')));
        }
        await dbRun('UPDATE servers SET python_version = ? WHERE id = ?', [py, serverId]);
        logAudit(req, 'server.python_version_set', 'server', serverId, { python_version: py });
        const msg = py === 'any'
            ? 'Python Runtime set to the system default (python3). Applies on next start.'
            : 'Python Runtime set to Python ' + py + '. Applies on next start — the agent resolves the matching interpreter on the node.';
        return res.redirect('/servers/' + serverId + '/startup?success=' + encodeURIComponent(msg));
    } catch (err) {
        console.error('Python runtime save error', err);
        return res.redirect('/servers/' + serverId + '/startup?error=' + encodeURIComponent('Failed to save the Python Runtime selection.'));
    }
});
// ================================================
// BACKUPS ROUTES
// ================================================
app.post('/servers/:id/backups/create', requireAuth, requirePermission('backups_create'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        
        const { name, description } = req.body;
        const backupName = name || `Backup ${new Date().toLocaleString()}`;
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        
        // Check backup limit
        const backupLimit = server.backup_limit || 10;
        if (backupLimit > 0) {
            const backupDir = path.join(__dirname, 'daemon', 'backups', serverId.toString());
            let backupCount = 0;
            if (fs.existsSync(backupDir)) {
                try {
                    const files = fs.readdirSync(backupDir);
                    backupCount = files.filter(f => f.endsWith('.zip')).length;
                } catch (err) {
                    console.warn('Error counting backups:', err.message);
                }
            }
            
            if (backupCount >= backupLimit) {
                return res.status(409).json({ 
                    error: `Backup limit reached! You have ${backupCount} backup(s) but your limit is ${backupLimit}. Delete old backups to create new ones.` 
                });
            }
        }
        

        if (server.node_id) {
            console.log(`📤 Queuing backup create command for remote node ${server.node_id}, server ${serverId}`);
            
            // Store pending backup in database with placeholder so it shows up in the UI
            const fileName = `backup-${Date.now()}.zip`;
            try {
                await dbRun('INSERT INTO backups (server_id, file, name, description, size, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
                    serverId, fileName, backupName, description || null, 'Creating...', new Date().toISOString()
                ]);
                console.log(`💾 Stored backup record in database for tracking: ${fileName}`);
            } catch (dbErr) {
                console.warn(`Failed to store backup in database: ${dbErr.message}`);
            }
            
            // Queue to remote node
            await queueNodeAction(server.node_id, serverId, 'backup-create', {
                name: backupName,
                description: description || null,
                backup_limit: server.backup_limit || 10
            });
            return res.json({ 
                success: true, 
                message: 'Backup creation queued on remote node!',
                queued: true
            });
        }
        
        // Local Node: create backup locally
        // Store backups in /daemon/backups/:id/ for consistency
        const backupDir = path.join(__dirname, 'daemon', 'backups', serverId.toString());
        fs.mkdirSync(backupDir, { recursive: true });
        const fileName = `backup-${Date.now()}.zip`;
        const filePath = path.join(backupDir, fileName);
        
        let wasRunning = false;
        let responseSent = false;
        
        // Check if server is running
        if (server.status === 'running') {
            wasRunning = true;
            console.log(`Stopping server ${serverId} for backup...`);
            
            // Stop the server
            await stopServer(serverId);
            
            // Wait for server to fully stop
            await new Promise(resolve => setTimeout(resolve, 3000));
        }
        
        // Create backup
        const output = fs.createWriteStream(filePath);
        const archive = archiver('zip', { zlib: { level: 9 } });
        
        output.on('close', async () => {
            if (responseSent) return;
            responseSent = true;
            
            try {
                // Get file size
                const stats = fs.statSync(filePath);
                const sizeInBytes = stats.size;
                const sizeInMB = (sizeInBytes / (1024 * 1024)).toFixed(2);
                const sizeInGB = (sizeInBytes / (1024 * 1024 * 1024)).toFixed(2);
                const sizeStr = sizeInGB >= 1 ? `${sizeInGB} GB` : `${sizeInMB} MB`;
                
                await dbRun('INSERT INTO backups (server_id, file, name, description, size, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
                    serverId, fileName, backupName, description || null, sizeStr, new Date().toISOString()
                ]);
                
                // Cleanup old backups if limit is exceeded
                const backupLimit = server.backup_limit || 10;
                if (backupLimit > 0) {
                    try {
                        // Get all backups for this server, ordered by creation date (newest first)
                        const allBackups = await dbAll(
                            'SELECT id, file FROM backups WHERE server_id = ? ORDER BY created_at DESC',
                            [serverId]
                        );
                        
                        // Delete backups beyond the limit
                        if (allBackups.length > backupLimit) {
                            const backupsToDelete = allBackups.slice(backupLimit);
                            
                            for (const backup of backupsToDelete) {
                                try {
                                    // Delete from filesystem
                                    const backupFilePath = path.join(backupDir, backup.file);
                                    if (fs.existsSync(backupFilePath)) {
                                        fs.unlinkSync(backupFilePath);
                                        console.log(`🗑️ Deleted old backup: ${backup.file}`);
                                    }
                                    
                                    // Delete from database
                                    await dbRun('DELETE FROM backups WHERE id = ?', [backup.id]);
                                } catch (deleteErr) {
                                    console.warn(`Failed to delete backup ${backup.file}:`, deleteErr.message);
                                }
                            }
                            
                            console.log(`✅ Cleanup: Deleted ${backupsToDelete.length} backups (kept ${backupLimit})`);
                        }
                    } catch (cleanupErr) {
                        console.warn('Backup cleanup error:', cleanupErr.message);
                        // Don't fail the backup creation if cleanup fails
                    }
                }
                
                // Restart server if it was running
                if (wasRunning) {
                    console.log(`Restarting server ${serverId} after backup...`);
                    setTimeout(async () => {
                        try {
                            await startServer(serverId);
                        } catch (err) {
                            console.error(`Failed to restart server ${serverId}:`, err);
                        }
                    }, 1000);
                }
                
                res.json({ 
                    success: true, 
                    message: wasRunning ? 'Backup created (server restarted)' : 'Backup created', 
                    file: fileName,
                    size: sizeStr
                });
            } catch (err) {
                console.error('Backup DB insert error:', err);
                res.status(500).json({ error: 'Failed to save backup record' });
            }
        });
        
        archive.on('error', async (err) => {
            if (responseSent) return;
            responseSent = true;
            console.error('Archive error:', err);
            
            // Restart server if it was running
            if (wasRunning) {
                console.log(`Restarting server ${serverId} after backup error...`);
                try {
                    await startServer(serverId);
                } catch (restartErr) {
                    console.error(`Failed to restart server ${serverId}:`, restartErr);
                }
            }
            
            res.status(500).json({ error: 'Failed to create backup: ' + err.message });
        });
        
        archive.pipe(output);
        // Exclude the backups directory from being backed up
        archive.glob('**/*', { cwd: serverDir, ignore: ['*.pid', '*.lock', 'logs/latest.log'] });
        archive.finalize();
        
    } catch (err) {
        console.error('Backup create error', err);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Failed to create backup' });
        }
    }
});
app.get('/servers/:id/backups', requireAuth, requirePermission('backups'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).send('Access denied');
        const server = await dbGet('SELECT s.*, n.name AS node_name, n.ip_address AS node_ip, n.ip_alias AS node_ip_alias FROM servers s LEFT JOIN nodes n ON s.node_id = n.id WHERE s.id = ?', [serverId]);
        
        let backups = [];
        
        // Remote-only architecture: fetch backups from remote node
        if (server.node_id) {
            try {
                console.log(`📥 Fetching backups for server ${serverId} from remote node ${server.node_id}`);
                
                // Try the new /servers/:id/backups endpoint first
                try {
                    const remote = await remoteNodeRequest(server.node_id, 'GET', `/servers/${serverId}/backups`, { timeoutMs: 15000 });
                    console.log(`📥 Backups response from remote node:`, JSON.stringify(remote, null, 2).substring(0, 500));
                    
                    if (Array.isArray(remote?.backups) && remote.backups.length > 0) {
                        backups = remote.backups.map(backup => ({
                            id: Math.random().toString(36).substr(2, 9),
                            server_id: serverId,
                            name: backup.name || backup.file?.replace('backup-', '').replace('.zip', '') || 'Backup',
                            file: backup.file || backup.filename || '',
                            size: backup.size || backup.sizeFormatted || '0 MB',
                            created_at: backup.created_at || backup.modified || backup.timestamp || new Date().toISOString(),
                            description: null
                        }));
                        backups.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
                        console.log(`✅ Retrieved ${backups.length} backups from /servers/:id/backups endpoint`);
                    }
                } catch (backupErr) {
                    console.log(`⚠️ New backups endpoint not available (${backupErr.message}), trying file-list endpoint...`);
                    
                    // Fallback: Use /servers/:id/files endpoint with path parameter to list backups
                    try {
                        const fileList = await remoteNodeRequest(server.node_id, 'GET', `/servers/${serverId}/files?path=%2Fbackups`, { timeoutMs: 10000 });
                        console.log(`📋 File list response:`, JSON.stringify(fileList, null, 2).substring(0, 500));
                        
                        let files = [];
                        if (Array.isArray(fileList?.result)) {
                            files = fileList.result;
                        } else if (Array.isArray(fileList)) {
                            files = fileList;
                        }
                        
                        const backupFiles = files.filter(f => {
                            const fname = String(f.name || f.filename || '');
                            const isDir = Boolean(f.isDirectory || f.directory);
                            return fname.endsWith('.zip') && !isDir;
                        });
                        
                        if (backupFiles.length > 0) {
                            backups = backupFiles.map(file => ({
                                id: Math.random().toString(36).substr(2, 9),
                                server_id: serverId,
                                name: (file.name || '').replace('backup-', '').replace('.zip', ''),
                                file: file.name || file.filename || '',
                                size: file.size || file.sizeFormatted || '0 MB',
                                created_at: file.modified || file.mtime || new Date().toISOString(),
                                description: null
                            }));
                            backups.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
                            console.log(`✅ Retrieved ${backups.length} backups from file-list endpoint`);
                        }
                    } catch (fileErr) {
                        console.log(`⚠️ File-list endpoint also failed: ${fileErr.message}`);
                    }
                }
                
                // Database fallback if remote didn't return anything
                if (backups.length === 0) {
                    try {
                        console.log(`💾 Trying database fallback for server ${serverId}`);
                        const dbBackups = await dbAll('SELECT id, file, name, description, size, created_at FROM backups WHERE server_id = ? ORDER BY created_at DESC LIMIT 50', [serverId]);
                        if (dbBackups && dbBackups.length > 0) {
                            console.log(`✅ Retrieved ${dbBackups.length} backups from database`);
                            backups = dbBackups;
                        }
                    } catch (dbErr) {
                        console.log(`Database lookup failed: ${dbErr.message}`);
                    }
                }
            } catch (err) {
                console.warn(`❌ Unexpected error fetching backups: ${err.message}`);
                backups = [];
            }
        } else {
            // Fallback: Local filesystem (for local servers only)
            console.log(`📂 Fetching backups for server ${serverId} from local filesystem`);
            const backupDirPath = path.join(__dirname, 'daemon', 'backups', serverId.toString());
            if (fs.existsSync(backupDirPath)) {
                try {
                    const files = fs.readdirSync(backupDirPath);
                    backups = files
                        .filter(f => f.endsWith('.zip'))
                        .map(file => {
                            const filePath = path.join(backupDirPath, file);
                            const stats = fs.statSync(filePath);
                            const sizeInBytes = stats.size;
                            const sizeInMB = (sizeInBytes / (1024 * 1024)).toFixed(2);
                            const sizeInGB = (sizeInBytes / (1024 * 1024 * 1024)).toFixed(2);
                            const sizeStr = sizeInGB >= 1 ? `${sizeInGB} GB` : `${sizeInMB} MB`;
                            
                            return {
                                id: Math.random().toString(36).substr(2, 9),
                                server_id: serverId,
                                name: file.replace('backup-', '').replace('.zip', ''),
                                file: file,
                                size: sizeStr,
                                created_at: new Date(stats.mtime).toISOString()
                            };
                        })
                        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
                } catch (err) {
                    console.error(`Error reading backup directory for server ${serverId}:`, err);
                }
            }
        }
        
        res.render('servers/backups', await getTemplateVars(req, server, {
            backups: backups, 
            backupLimit: server.backup_limit || 10,
            backupCount: backups.length,
            isBackupLimitReached: backups.length >= (server.backup_limit || 10),
            serverId: server.id, 
            activePage: 'backups',
            currentPage: 'backups',
            title: `${server.name} - Backups`
        }));
    } catch (err) {
        console.error('Backups page error', err);
        res.status(500).send('Internal error');
    }
});
app.get('/servers/:id/backups/download/:filename', requireAuth, requirePermission('backups_download'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).send('Access denied');
        
        const filename = decodeURIComponent(req.params.filename);
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).send('Server not found');
        
        // Remote-only architecture: download backup from remote node
        if (server.node_id) {
            try {
                console.log(`📥 Downloading backup ${filename} from remote node ${server.node_id}`);
                
                // Try direct download endpoint first (if available)
                try {
                    const node = await getNodeRecord(server.node_id);
                    const url = `http://${node.ip_address}:${node.daemon_port}/servers/${serverId}/backups/download/${encodeURIComponent(filename)}`;
                    const headers = {
                        'Authorization': `Bearer ${node.token}`,
                        'x-daemon-token': node.token
                    };
                    
                    const response = await axios({
                        method: 'GET',
                        url,
                        headers,
                        responseType: 'stream',
                        timeout: 300000,
                        validateStatus: () => true
                    });
                    
                    if (response.status === 200) {
                        res.setHeader('Content-Type', 'application/octet-stream');
                        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
                        return response.data.pipe(res);
                    } else {
                        throw new Error(`Remote returned HTTP ${response.status}`);
                    }
                } catch (directErr) {
                    console.log(`⚠️ Direct download failed (${directErr.message}), trying file-download command...`);
                    
                    // Fallback: use file-download command
                    const result = await remoteCommand(
                        server.node_id,
                        serverId,
                        'file-download',
                        { path: `/backups/${filename}` },
                        300000
                    );
                    
                    if (result.ok && result.result) {
                        const buffer = Buffer.from(result.result.base64 || result.result, 'base64');
                        res.setHeader('Content-Type', 'application/octet-stream');
                        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
                        res.setHeader('Content-Length', buffer.length);
                        return res.send(buffer);
                    }
                    
                    throw new Error('Download failed');
                }
            } catch (err) {
                console.error(`Failed to download backup: ${err.message}`);
                return res.status(500).send(`Download failed: ${err.message}`);
            }
        } else {
            // Local fallback
            const backupDir = path.join(__dirname, 'daemon', 'backups', serverId.toString());
            const filePath = path.join(backupDir, filename);
            
            const resolved = path.resolve(filePath);
            const rel = path.relative(path.resolve(backupDir), resolved);
            if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
                return res.status(403).send('Invalid backup path');
            }
            
            if (!fs.existsSync(filePath)) {
                return res.status(404).send('Backup file not found');
            }
            
            res.download(filePath, filename);
        }
    } catch (err) {
        console.error('Download backup error:', err);
        res.status(500).send('Download failed');
    }
});
app.post('/servers/:id/backups/delete', requireAuth, requirePermission('backups_delete'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        
        const { filename } = req.body;
        if (!filename) return res.status(400).json({ error: 'Filename required' });
        
        if (server.node_id) {
            console.log(`📤 Queuing backup delete command for remote node ${server.node_id}, server ${serverId}`);
            await queueNodeAction(server.node_id, serverId, 'server-backup-delete', {
                fileName: filename
            });
            return res.json({ 
                success: true,
                message: 'Backup deletion queued on remote node!',
                queued: true
            });
        }
        
        // Local Node: delete locally
        // Use /daemon/backups/:id/ directory
        const backupDir = path.join(__dirname, 'daemon', 'backups', serverId.toString());
        const filePath = path.join(backupDir, filename);
        
        // Security check - ensure path is within backup directory
        const resolved = path.resolve(filePath);
        const rel = path.relative(path.resolve(backupDir), resolved);
        if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
            return res.status(403).json({ error: 'Invalid backup path' });
        }
        
        // Delete file with retry logic to handle EBUSY errors
        if (fs.existsSync(filePath)) {
            let retries = 5;
            let deleted = false;
            
            while (retries > 0 && !deleted) {
                try {
                    // Force garbage collection to release any file handles
                    if (global.gc) {
                        global.gc();
                    }
                    
                    // Try to delete the file
                    await fs.promises.unlink(filePath);
                    deleted = true;
                    console.log(`Successfully deleted backup file: ${filename}`);
                    
                } catch (unlinkErr) {
                    retries--;
                    
                    if (unlinkErr.code === 'EBUSY' || unlinkErr.code === 'EPERM') {
                        if (retries > 0) {
                            console.log(`File is busy, retrying... (${retries} attempts left)`);
                            // Wait before retrying (exponential backoff)
                            await new Promise(resolve => setTimeout(resolve, 1000 * (6 - retries)));
                        } else {
                            // If all retries failed, try using rmSync with force option
                            console.log('All retries failed, trying rmSync with force...');
                            try {
                                fs.rmSync(filePath, { force: true, maxRetries: 3, retryDelay: 1000 });
                                deleted = true;
                                console.log(`Successfully deleted backup file using rmSync: ${filename}`);
                            } catch (rmErr) {
                                console.error('rmSync also failed:', rmErr);
                                throw new Error(`File is locked and cannot be deleted. Please close any programs that might be using this file and try again. (${unlinkErr.code})`);
                            }
                        }
                    } else {
                        // Different error, throw immediately
                        throw unlinkErr;
                    }
                }
            }
        }
        
        res.json({ success: true, message: 'Backup deleted successfully' });
        
    } catch (err) {
        console.error('Delete backup error', err);
        res.status(500).json({ error: 'Failed to delete backup: ' + err.message });
    }
});

app.post('/servers/:id/backups/validate', requireAuth, requirePermission('backups'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        
        const { backupId } = req.body;
        if (!backupId) return res.status(400).json({ error: 'Backup ID required' });
        
        const backup = await dbGet('SELECT * FROM backups WHERE id = ? AND server_id = ?', [backupId, serverId]);
        if (!backup) return res.status(404).json({ error: 'Backup not found' });
        
        const backupFile = path.join(resolveServerPath(serverId), 'backups', backup.file);
        
        // Check if file exists
        if (!fs.existsSync(backupFile)) {
            return res.json({ 
                valid: false, 
                error: 'Backup file not found on disk',
                canRestore: false
            });
        }
        
        // Check file size
        const stats = fs.statSync(backupFile);
        if (stats.size === 0) {
            return res.json({ 
                valid: false, 
                error: 'Backup file is empty',
                canRestore: false
            });
        }
        
        // Try to open and validate the zip file
        try {
            const directory = await unzipper.Open.file(backupFile);
            if (!directory || !directory.files || directory.files.length === 0) {
                return res.json({ 
                    valid: false, 
                    error: 'Backup file contains no files',
                    canRestore: false
                });
            }
            
            const fileCount = directory.files.length;
            
            // Force close the directory handle by setting to null and triggering GC
            directory.close && directory.close();
            
            // Small delay to ensure file handle is released
            await new Promise(resolve => setTimeout(resolve, 100));
            
            return res.json({ 
                valid: true, 
                fileCount: fileCount,
                size: backup.size,
                canRestore: true,
                message: `Backup is valid and contains ${fileCount} files`
            });
            
        } catch (zipErr) {
            console.error('Zip validation error:', zipErr);
            return res.json({ 
                valid: false, 
                error: `Backup file is corrupted: ${zipErr.message}`,
                canRestore: false
            });
        }
        
    } catch (err) {
        console.error('Validate backup error:', err);
        res.status(500).json({ error: 'Failed to validate backup: ' + err.message });
    }
});
app.post('/servers/:id/backups/restore', requireAuth, requirePermission('backups'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        
        const { filename } = req.body;
        if (!filename) return res.status(400).json({ error: 'Backup filename required' });
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        
        // Get the node for this server
        const node = await dbGet('SELECT * FROM nodes WHERE id = ?', [server.node_id]);
        if (!node) return res.status(404).json({ error: 'Remote node not found' });
        
        console.log(`Queueing backup restore for server ${serverId}: ${filename} on node ${server.node_id}...`);
        
        // Queue restore command to remote node
        try {
            const commandId = await queueNodeAction(server.node_id, serverId, 'restore-backup', {
                filename: filename
            });
            
            console.log(`✅ Queued restore-backup command (ID: ${commandId}) for server ${serverId}`);
            
            res.json({ 
                success: true, 
                message: 'Backup restore queued. The server will be stopped and restored. Please wait and then manually start the server.',
                commandId: commandId
            });
        } catch (queueErr) {
            console.error(`Failed to queue restore command:`, queueErr);
            return res.status(500).json({ 
                error: 'Failed to queue backup restore on remote node: ' + queueErr.message
            });
        }
        
    } catch (err) {
        console.error('Restore backup error:', err);
        res.status(500).json({ 
            error: 'Failed to restore backup: ' + err.message,
            details: err.code || 'Unknown error'
        });
    }
});
// ================================================
// PLUGINS ROUTES
// ================================================
app.get('/servers/:id/plugins/marketplace', requireAuth, requirePermission('plugins'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).send('Access denied');
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        const query = req.query.q || '';
        const page = parseInt(req.query.page) || 1;
        const provider = req.query.provider || 'all';
        const limit = 16;
        const { plugins, totalHits } = await searchPlugins(query, page, limit, provider);
        res.render('servers/plugins_marketplace', await getTemplateVars(req, server, {
            serverId,
            plugins,
            query,
            page,
            provider,
            hasMore: page * limit < totalHits,
            success: req.query.success,
            currentPage: 'plugins',
            activePage: 'plugins',
            error: req.query.error,
            title: `${server.name} - Plugin Marketplace`
        }));
    } catch (err) {
        console.error('Marketplace error', err);
        res.status(500).send('Error loading marketplace');
    }
});

// API endpoint to get plugin versions
app.get('/servers/:id/plugins/marketplace/versions', requireAuth, requirePermission('plugins'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        
        const { source, projectId, resourceId } = req.query;
        let versions = [];
        
        if (source === 'modrinth' && projectId) {
            versions = await getModrinthVersions(projectId);
        } else if (source === 'spiget' && resourceId) {
            versions = await getSpigetVersions(resourceId);
        } else if (source === 'hangar' && projectId) {
            versions = await getHangarVersions(projectId);
        } else if (source === 'bukkit' && projectId) {
            versions = await getBukkitVersions(projectId);
        }
        
        res.json({ versions });
    } catch (err) {
        console.error('Versions fetch error:', err);
        res.status(500).json({ error: 'Failed to fetch versions' });
    }
});
app.post('/servers/:id/plugins/marketplace/install', requireAuth, requirePermission('plugins_install'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        
        const { pluginName, source, projectId, resourceId, versionId, fileId } = req.body;
        
        if (!pluginName || !source) {
            return res.status(400).json({ error: 'Missing plugin information' });
        }
        

        if (server.node_id) {
            let downloadInfo = null;
            if (source === 'modrinth' && projectId) downloadInfo = await getModrinthDownloadUrl(projectId, versionId);
            else if (source === 'spiget' && resourceId) downloadInfo = await getSpigetDownloadUrl(resourceId, versionId);
            else if (source === 'hangar' && projectId) downloadInfo = await getHangarDownloadUrl(projectId, versionId);
            else if (source === 'bukkit' && projectId) downloadInfo = await getBukkitDownloadUrl(projectId, fileId);
            if (!downloadInfo?.url) return res.status(400).json({ error: 'Could not resolve plugin download URL' });
            await queueNodeAction(server.node_id, serverId, 'plugin-install', {
                pluginName,
                url: downloadInfo.url,
                filename: downloadInfo.filename || `${sanitize(pluginName)}.jar`,
                version: downloadInfo.version || versionId || 'latest'
            });
            return res.json({ success: true, message: `${pluginName} installation queued on remote node!`, queued: true });
        }

        console.log(`Installing plugin: ${pluginName} from ${source}${versionId ? ` (version: ${versionId})` : ''}`);
        console.log(`Project ID: ${projectId}, Resource ID: ${resourceId}`);
        
        // Get download URL based on source
        let downloadInfo = null;
        
        try {
            if (source === 'modrinth' && projectId) {
                downloadInfo = await getModrinthDownloadUrl(projectId, versionId);
            } else if (source === 'spiget' && resourceId) {
                downloadInfo = await getSpigetDownloadUrl(resourceId, versionId);
            } else if (source === 'hangar' && projectId) {
                downloadInfo = await getHangarDownloadUrl(projectId, versionId);
            } else if (source === 'bukkit' && projectId) {
                downloadInfo = await getBukkitDownloadUrl(projectId, fileId);
            } else {
                return res.status(400).json({ error: 'Invalid source or missing identifiers' });
            }
        } catch (err) {
            console.error('Error fetching download URL:', err);
            return res.status(500).json({ error: `Failed to get download URL: ${err.message}` });
        }
        
        if (!downloadInfo) {
            return res.status(400).json({ error: 'Could not retrieve download information from provider' });
        }
        
        if (!downloadInfo.url) {
            return res.status(400).json({ error: 'Download URL not available for this plugin' });
        }
        
        console.log(`Download URL: ${downloadInfo.url}`);
        console.log(`Filename: ${downloadInfo.filename}`);
        
        // Prepare destination path
        const pluginsDir = resolveServerPath(serverId, 'plugins');
        if (!fs.existsSync(pluginsDir)) {
            fs.mkdirSync(pluginsDir, { recursive: true });
        }
        
        const sanitizedName = downloadInfo.filename || (sanitize(pluginName) + '.jar');
        const destPath = path.join(pluginsDir, sanitizedName);
        
        // Check if plugin already exists
        if (fs.existsSync(destPath)) {
            return res.status(400).json({ error: 'Plugin already installed. Delete the old version first.' });
        }
        
        // Download the plugin
        try {
            await downloadPluginJar(downloadInfo.url, destPath);
        } catch (downloadErr) {
            console.error('Download failed:', downloadErr);
            return res.status(500).json({ error: `Download failed: ${downloadErr.message}` });
        }
        
        console.log(`Plugin installed successfully: ${sanitizedName}`);
        return res.json({ 
            success: true, 
            message: `${pluginName} installed successfully!`,
            filename: sanitizedName,
            version: downloadInfo.version
        });
        
    } catch (err) {
        console.error('Plugin install error:', err);
        return res.status(500).json({ error: err.message || 'Failed to install plugin' });
    }
});
app.post('/servers/:id/plugins/delete', requireAuth, requirePermission('plugins_delete'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });
        
        const { filename } = req.body;
        if (!filename) {
            return res.status(400).json({ error: 'Invalid plugin filename' });
        }
        

        if (server.node_id) {
            console.log(`📤 Queuing plugin delete command for remote node ${server.node_id}, server ${serverId}`);
            await queueNodeAction(server.node_id, serverId, 'plugin-delete', {
                filename: sanitize(filename)
            });
            return res.json({ 
                success: true, 
                message: 'Plugin deletion queued on remote node!',
                queued: true
            });
        }

        // Check if server is running
        const running = await isServerRunning(serverId);
        if (running) {
            return res.status(400).json({ 
                error: 'Cannot delete plugins while server is running. Please stop the server first.' 
            });
        }
        
        const sanitizedName = sanitize(filename);
        const pluginsDir = resolveServerPath(serverId, 'plugins');
        const pluginPath = path.join(pluginsDir, sanitizedName);
        
        if (!fs.existsSync(pluginPath)) {
            return res.status(404).json({ error: 'Plugin not found' });
        }
        
        // Try to delete with retry logic for Windows file locking
        let attempts = 0;
        const maxAttempts = 3;
        let lastError = null;
        
        while (attempts < maxAttempts) {
            try {
                // Check if it's a directory or file
                const stats = fs.statSync(pluginPath);
                if (stats.isDirectory()) {
                    fs.rmSync(pluginPath, { recursive: true, force: true });
                } else {
                    fs.unlinkSync(pluginPath);
                }
                
                return res.json({ success: true, message: 'Plugin deleted successfully' });
            } catch (err) {
                lastError = err;
                
                // If EBUSY error (file locked), wait and retry
                if (err.code === 'EBUSY' || err.code === 'EPERM') {
                    attempts++;
                    if (attempts < maxAttempts) {
                        await new Promise(resolve => setTimeout(resolve, 500)); // Wait 500ms
                        continue;
                    }
                } else {
                    // Other errors, don't retry
                    throw err;
                }
            }
        }
        
        // If we get here, all retries failed
        if (lastError && (lastError.code === 'EBUSY' || lastError.code === 'EPERM')) {
            return res.status(400).json({ 
                error: 'Plugin files are locked. The server may still be running or shutting down. Please wait a moment and try again.' 
            });
        }
        
        throw lastError;
        
    } catch (err) {
        console.error('Plugin delete error:', err.message);
        return res.status(500).json({ 
            error: err.code === 'EBUSY' || err.code === 'EPERM' 
                ? 'Plugin files are locked. Please stop the server and try again.' 
                : 'Failed to delete plugin: ' + err.message 
        });
    }
});
app.post('/servers/:id/plugins/upload', requireAuth, upload.single('plugin'), requirePermission('plugins_install'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) {
            return res.status(403).json({ error: 'Access denied' });
        }
        
        if (!req.file) {
            return res.status(400).json({ error: 'No file uploaded' });
        }
        
        // Validate file is a JAR
        if (!req.file.originalname.endsWith('.jar')) {
            // Delete uploaded file
            fs.unlinkSync(req.file.path);
            return res.status(400).json({ error: 'Only .jar files are allowed' });
        }
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) {
            fs.unlinkSync(req.file.path);
            return res.status(404).json({ error: 'Server not found' });
        }
        

        if (server.node_id) {
            console.log(`📤 Queuing plugin upload command for remote node ${server.node_id}, server ${serverId}`);
            
            // Read the file and pass as base64 or path
            const fileBuffer = fs.readFileSync(req.file.path);
            const fileBase64 = fileBuffer.toString('base64');
            
            // Clean up temp file
            fs.unlinkSync(req.file.path);
            
            await queueNodeAction(server.node_id, serverId, 'plugin-upload', {
                filename: sanitize(req.file.originalname),
                fileData: fileBase64
            });
            return res.json({ 
                success: true, 
                message: 'Plugin upload queued on remote node!',
                filename: sanitize(req.file.originalname),
                queued: true
            });
        }

        const pluginsDir = resolveServerPath(serverId, 'plugins');
        if (!fs.existsSync(pluginsDir)) {
            fs.mkdirSync(pluginsDir, { recursive: true });
        }
        
        const sanitizedName = sanitize(req.file.originalname);
        const destPath = path.join(pluginsDir, sanitizedName);
        
        // Check if plugin already exists
        if (fs.existsSync(destPath)) {
            fs.unlinkSync(req.file.path);
            return res.status(400).json({ error: 'Plugin already exists. Delete the old version first.' });
        }
        
        // Move file to plugins directory
        fs.renameSync(req.file.path, destPath);
        
        console.log(`Plugin uploaded: ${sanitizedName}`);
        return res.json({ 
            success: true, 
            message: 'Plugin uploaded successfully',
            filename: sanitizedName
        });
        
    } catch (err) {
        console.error('Plugin upload error:', err);
        
        // Clean up uploaded file on error
        if (req.file && fs.existsSync(req.file.path)) {
            try {
                fs.unlinkSync(req.file.path);
            } catch (cleanupErr) {
                console.error('Cleanup error:', cleanupErr);
            }
        }
        
        return res.status(500).json({ error: err.message || 'Failed to upload plugin' });
    }
});

app.get('/servers/:id/plugins', requireAuth, requirePermission('plugins'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) {
            return res.status(403).send('Access denied');
        }
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).send('Server not found');
        if (isEggOrRuntimeServer(server)) {
            return res.redirect(`/servers/${serverId}/startup?error=${encodeURIComponent('Plugins are only available for Minecraft servers')}`);
        }
        

        if (server.node_id) {
            try {
                const remote = await remoteNodeRequest(server.node_id, 'GET', `/servers/${serverId}/plugins`, { timeoutMs: 20000 });
                return res.render('servers/plugins', await getTemplateVars(req, server, {
                    plugins: Array.isArray(remote?.plugins) ? remote.plugins : [],
                    success: req.query.success,
                    error: req.query.error,
                    activePage: 'plugins',
                    currentPage: 'server',
                    remoteNode: true,
                    title: `${server.name} - Plugins`
                }));
            } catch (remoteErr) {
                console.error('Remote plugins page error:', remoteErr.message);
                return res.status(502).send(`Remote node plugin manager error: ${remoteErr.message}`);
            }
        }

        const pluginsDir = resolveServerPath(serverId, 'plugins');
        let plugins = [];
        
        if (fs.existsSync(pluginsDir)) {
            const files = fs.readdirSync(pluginsDir);
            
            for (const file of files) {
                const fullPath = path.join(pluginsDir, file);
                const stat = fs.statSync(fullPath);
                
                // Only include .jar files, skip directories
                if (!stat.isDirectory() && file.endsWith('.jar')) {
                    const pluginInfo = await extractPluginInfo(fullPath, file);
                    plugins.push({
                        name: pluginInfo.name || file.replace('.jar', ''),
                        filename: file,
                        version: pluginInfo.version || 'Unknown',
                        description: pluginInfo.description || null,
                        author: pluginInfo.author || null,
                        website: pluginInfo.website || null,
                        size: stat.size,
                        formattedSize: formatFileSize(stat.size),
                        enabled: !file.endsWith('.disabled.jar'),
                        isDirectory: false
                    });
                }
            }
            
            // Sort plugins alphabetically
            plugins.sort((a, b) => a.name.localeCompare(b.name));
        }
        
        res.render('servers/plugins', await getTemplateVars(req, server, {
            plugins,
            success: req.query.success,
            error: req.query.error,
            activePage: 'plugins',
            currentPage: 'server',
            title: `${server.name} - Plugins`
        }));
    } catch (err) {
        console.error('Plugins page error:', err);
        res.status(500).send('Error loading plugins');
    }
});

// Helper function to extract plugin info from JAR file
async function extractPluginInfo(jarPath, filename) {
    try {
        const AdmZip = require('adm-zip');
        const zip = new AdmZip(jarPath);
        
        // Try to find plugin.yml (Bukkit/Spigot) or paper-plugin.yml (Paper)
        let pluginYml = zip.getEntry('plugin.yml');
        if (!pluginYml) {
            pluginYml = zip.getEntry('paper-plugin.yml');
        }
        if (!pluginYml) {
            pluginYml = zip.getEntry('bungee.yml'); // BungeeCord plugins
        }
        
        if (pluginYml) {
            const content = zip.readAsText(pluginYml);
            const yaml = require('js-yaml');
            const data = yaml.load(content);
            
            return {
                name: data.name || filename.replace('.jar', ''),
                version: data.version || 'Unknown',
                description: data.description || null,
                author: data.author || (data.authors && data.authors[0]) || null,
                website: data.website || null,
                main: data.main || null
            };
        }
        
        // If no plugin.yml, try to extract from manifest
        const manifest = zip.getEntry('META-INF/MANIFEST.MF');
        if (manifest) {
            const content = zip.readAsText(manifest);
            const versionMatch = content.match(/Implementation-Version:\s*(.+)/i);
            if (versionMatch) {
                return {
                    name: filename.replace('.jar', ''),
                    version: versionMatch[1].trim(),
                    description: null,
                    author: null,
                    website: null
                };
            }
        }
        
        return {
            name: filename.replace('.jar', ''),
            version: 'Unknown',
            description: null,
            author: null,
            website: null
        };
    } catch (err) {
        console.error(`Error extracting plugin info from ${filename}:`, err.message);
        return {
            name: filename.replace('.jar', ''),
            version: 'Unknown',
            description: null,
            author: null,
            website: null
        };
    }
}
// ================================================
// PLAYERS ROUTES
// ================================================
app.get('/servers/:id/players', requireAuth, requirePermission('players'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).send('Access denied');
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).send('Server not found');
        if (isEggOrRuntimeServer(server)) {
            return res.redirect(`/servers/${serverId}/startup?error=${encodeURIComponent('Players are only available for Minecraft servers')}`);
        }
        let ops, whitelist, bannedPlayers, bannedIps, online, whitelistEnabled = false, maxPlayers = 20;

        if (server.node_id) {
            try {
                const remote = await remoteNodeRequest(server.node_id, 'GET', `/servers/${serverId}/players`, { timeoutMs: 15000 });
                ops = Array.isArray(remote?.ops) ? remote.ops : [];
                whitelist = Array.isArray(remote?.whitelist) ? remote.whitelist : [];
                bannedPlayers = Array.isArray(remote?.banned) ? remote.banned : [];
                bannedIps = Array.isArray(remote?.bannedIps) ? remote.bannedIps : [];
                online = Array.isArray(remote?.online) ? remote.online : [];
                whitelistEnabled = Boolean(remote?.whitelistEnabled);
            } catch (err) {
                console.warn(`Failed to fetch player data from remote node: ${err.message}`);
                ops = [];
                whitelist = [];
                bannedPlayers = [];
                bannedIps = [];
                online = [];
            }
            
            // Fetch maxPlayers from stats endpoint (more reliable)
            try {
                const statsRemote = await remoteNodeRequest(server.node_id, 'GET', `/servers/${serverId}/stats`, { timeoutMs: 5000 });
                if (statsRemote?.maxPlayers) {
                    maxPlayers = Number(statsRemote.maxPlayers) || 20;
                    console.log(`✅ Fetched maxPlayers=${maxPlayers} from stats endpoint`);
                }
            } catch (err) {
                console.warn(`Could not fetch maxPlayers from stats: ${err.message}, using default 20`);
            }
        } else {
            // Remote-only architecture: no local fallback for player files
            ops = [];
            whitelist = [];
            bannedPlayers = [];
            bannedIps = [];
            online = [];
        }
        
        console.log(`📄 [Players] Rendering page with maxPlayers=${maxPlayers} (type: ${typeof maxPlayers}) for serverId=${serverId}`);
        res.render('servers/players', await getTemplateVars(req, server, {
            ops: ops || [],
            whitelist: whitelist || [],
            banned: bannedPlayers || [],
            bannedPlayers: bannedPlayers || [],
            bannedIps: bannedIps || [],
            whitelistEnabled,
            maxPlayers: Number(maxPlayers) || 20,  // Ensure it's a number
            online: online || [],
            currentPage: 'players',
            success: req.query.success,
            serverId: server.id,
            activePage: 'players',
            error: req.query.error,
            query: req.query,
            title: `${server.name} - Players`
        }));
    } catch (err) {
        console.error(`Players page error for server ${req.params.id}:`, err);
        res.status(500).send('Server error');
    }
});
app.get('/servers/:id/players/online', requireAuth, requirePermission('players'), async (req, res) => {
    const serverId = req.params.id;
    if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
    res.json(getOnlinePlayers(serverId));
});
app.post('/servers/:id/players/online/refresh', requireAuth, requirePermission('players'), async (req, res) => {
    const serverId = req.params.id;
    if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
    
    const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
    let success;
    if (server?.node_id) {
        try {
            const remote = await remoteNodeRequest(server.node_id, 'GET', `/servers/${serverId}/players`, { timeoutMs: 10000 });
            const players = Array.isArray(remote?.online) ? remote.online : [];
            global.remoteServerStats = global.remoteServerStats || {};
            global.remoteServerStats[serverId] = { ...(global.remoteServerStats[serverId] || {}), playerList: players, players: players.length };
            io.to(`server:${serverId}`).emit('playersUpdated', { onlinePlayers: players, count: players.length });
            success = true;
        } catch (e) {
            success = false;
        }
    } else {
        // Local node: query online players by sending /list command.
        success = await queryOnlinePlayers(serverId);
    }
    
    if (success) {
        res.sendStatus(200);
    } else {
        res.status(400).json({ error: 'Server is offline' });
    }
});
app.post('/servers/:id/players/whitelist/toggle', requireAuth, requirePermission('players'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        const { enabled } = req.body;
        const isEnabled = enabled === 'true' || enabled === true;
        
        // Remote-only architecture: send command to remote node
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (server?.node_id) {
            // Queue the operation to remote node
            try {
                await queueNodeAction(server.node_id, serverId, 'player-action', { 
                    action: 'whitelist-toggle',
                    enabled: isEnabled
                });
                return res.json({ success: true, message: 'Whitelist ' + (isEnabled ? 'enabled' : 'disabled'), queued: true });
            } catch (err) {
                console.error(`Whitelist toggle error for server ${serverId}:`, err);
                return res.status(500).json({ error: 'Failed to toggle whitelist: ' + err.message });
            }
        }
        
        return res.status(400).json({ error: 'Server must be assigned to a remote node' });
    } catch (err) {
        console.error(`Toggle whitelist error for server ${req.params.id}`, err);
        return res.status(500).json({ error: 'Failed to toggle whitelist: ' + err.message });
    }
});
app.post('/servers/:id/players/op/add', requireAuth, requirePermission('players'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        const { name, level = 4 } = req.body;
        if (!name) return res.status(400).json({ error: 'Name required' });
        
        console.log(`Adding OP: ${name} to server ${serverId}`);
        
        // Always try to send command first (works for both local and remote)
        const commandSent = await sendCommand(serverId, `op ${name}`);
        
        if (commandSent?.success) {
            return res.json({ success: true, message: 'Operator added successfully' });
        }
        
        // If command failed, try updating file directly (for local servers only)
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (server?.node_id) {
            // Remote server - queue the operation
            try {
                await queueNodeAction(server.node_id, serverId, 'op-add', { name: name, level: parseInt(level) || 4 });
                return res.json({ success: true, message: 'Operator add queued successfully' });
            } catch (queueErr) {
                console.error('Queue OP error:', queueErr);
                return res.status(500).json({ error: 'Failed to queue operator addition on remote node' });
            }
        }
        
        // Local server - update file
        let ops = readPlayerFile(serverId, 'ops.json');
        if (ops.find(o => o.name.toLowerCase() === name.toLowerCase())) {
            return res.status(400).json({ error: 'Player already OP' });
        }
        
        // Try to get UUID
        let uuid = null;
        try {
            uuid = await getUUID(name);
        } catch (err) {
            console.log('Could not fetch UUID, using placeholder');
            uuid = '00000000-0000-0000-0000-000000000000';
        }
        
        ops.push({ 
            uuid: uuid, 
            name: name, 
            level: parseInt(level) || 4, 
            bypassesPlayerLimit: false 
        });
        writePlayerFile(serverId, 'ops.json', ops);
        
        return res.json({ success: true, message: 'Operator added successfully' });
    } catch (err) {
        console.error(`Add OP error for server ${serverId}:`, err);
        return res.status(500).json({ error: 'Failed to add OP: ' + err.message });
    }
});

app.post('/servers/:id/players/op/remove', requireAuth, requirePermission('players'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        const { name } = req.body;
        if (!name) return res.status(400).json({ error: 'Name required' });
        
        console.log(`Removing OP: ${name} from server ${serverId}`);
        
        // Try to send command to running server
        const commandSent = await sendCommand(serverId, `deop ${name}`);
        
        if (!commandSent?.success) {
            // Server not running or command failed, update file directly
            let ops = readPlayerFile(serverId, 'ops.json');
            ops = ops.filter(o => o.name.toLowerCase() !== name.toLowerCase());
            writePlayerFile(serverId, 'ops.json', ops);
        }
        
        return res.json({ success: true, message: 'Operator removed successfully' });
    } catch (err) {
        console.error(`Remove OP error for server ${serverId}:`, err);
        return res.status(500).json({ error: 'Failed to remove OP' });
    }
});

app.post('/servers/:id/players/whitelist/add', requireAuth, requirePermission('players'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        const { name } = req.body;
        if (!name) return res.status(400).json({ error: 'Name required' });
        
        console.log(`Adding to whitelist: ${name} on server ${serverId}`);
        
        // Always try to send command first
        const commandSent = await sendCommand(serverId, `whitelist add ${name}`);
        
        if (commandSent?.success) {
            return res.json({ success: true, message: 'Player added to whitelist' });
        }
        
        // If command failed, try for remote server
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (server?.node_id) {
            try {
                await queueNodeAction(server.node_id, serverId, 'whitelist-add', { name: name });
                return res.json({ success: true, message: 'Whitelist add queued successfully' });
            } catch (queueErr) {
                console.error('Queue whitelist error:', queueErr);
                return res.status(500).json({ error: 'Failed to queue whitelist addition on remote node' });
            }
        }
        
        // Local server - update file
        let whitelist = readPlayerFile(serverId, 'whitelist.json');
        if (whitelist.find(w => w.name.toLowerCase() === name.toLowerCase())) {
            return res.status(400).json({ error: 'Player already whitelisted' });
        }
        
        // Try to get UUID (optional)
        let uuid = null;
        try {
            uuid = await getUUID(name);
        } catch (err) {
            console.log('Could not fetch UUID, using placeholder');
            uuid = '00000000-0000-0000-0000-000000000000';
        }
        
        whitelist.push({ uuid: uuid, name: name });
        writePlayerFile(serverId, 'whitelist.json', whitelist);
        
        return res.json({ success: true, message: 'Player added to whitelist' });
    } catch (err) {
        console.error(`Add whitelist error for server ${serverId}:`, err);
        return res.status(500).json({ error: 'Failed to add to whitelist: ' + err.message });
    }
});

app.post('/servers/:id/players/whitelist/remove', requireAuth, requirePermission('players'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        const { name } = req.body;
        if (!name) return res.status(400).json({ error: 'Name required' });
        
        console.log(`Removing from whitelist: ${name} on server ${serverId}`);
        
        // Try to send command to running server
        const commandSent = await sendCommand(serverId, `whitelist remove ${name}`);
        
        if (!commandSent?.success) {
            // Server not running or command failed, update file directly
            let whitelist = readPlayerFile(serverId, 'whitelist.json');
            whitelist = whitelist.filter(w => w.name.toLowerCase() !== name.toLowerCase());
            writePlayerFile(serverId, 'whitelist.json', whitelist);
        }
        
        return res.json({ success: true, message: 'Player removed from whitelist' });
    } catch (err) {
        console.error(`Remove whitelist error for server ${serverId}:`, err);
        return res.status(500).json({ error: 'Failed to remove from whitelist' });
    }
});

app.post('/servers/:id/players/ban/add', requireAuth, requirePermission('players_ban'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        const { name, reason = 'Banned by an operator' } = req.body;
        if (!name) return res.status(400).json({ error: 'Name required' });
        
        console.log(`Banning player: ${name} on server ${serverId}`);
        
        // Always try to send command first
        const commandSent = await sendCommand(serverId, `ban ${name} ${reason}`);
        
        if (commandSent?.success) {
            return res.json({ success: true, message: 'Player banned successfully' });
        }
        
        // If command failed, try for remote server
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (server?.node_id) {
            try {
                await queueNodeAction(server.node_id, serverId, 'ban-add', { name: name, reason: reason });
                return res.json({ success: true, message: 'Ban queued successfully' });
            } catch (queueErr) {
                console.error('Queue ban error:', queueErr);
                return res.status(500).json({ error: 'Failed to queue ban on remote node' });
            }
        }
        
        // Local server - update file
        let banned = readPlayerFile(serverId, 'banned-players.json');
        if (banned.find(b => b.name.toLowerCase() === name.toLowerCase())) {
            return res.status(400).json({ error: 'Player already banned' });
        }
        
        // Try to get UUID (optional)
        let uuid = null;
        try {
            uuid = await getUUID(name);
        } catch (err) {
            console.log('Could not fetch UUID, using placeholder');
            uuid = '00000000-0000-0000-0000-000000000000';
        }
        
        banned.push({
            uuid: uuid,
            name: name,
            created: new Date().toISOString(),
            source: 'Panel',
            expires: 'forever',
            reason: reason
        });
        writePlayerFile(serverId, 'banned-players.json', banned);
        
        return res.json({ success: true, message: 'Player banned successfully' });
    } catch (err) {
        console.error(`Ban player error for server ${serverId}:`, err);
        return res.status(500).json({ error: 'Failed to ban player: ' + err.message });
    }
});

app.post('/servers/:id/players/ban/remove', requireAuth, requirePermission('players_ban'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        const { name } = req.body;
        if (!name) return res.status(400).json({ error: 'Name required' });
        
        console.log(`Unbanning player: ${name} on server ${serverId}`);
        
        // Try to send command to running server
        const commandSent = await sendCommand(serverId, `pardon ${name}`);
        
        if (!commandSent?.success) {
            // Server not running or command failed, update file directly
            let banned = readPlayerFile(serverId, 'banned-players.json');
            banned = banned.filter(b => b.name.toLowerCase() !== name.toLowerCase());
            writePlayerFile(serverId, 'banned-players.json', banned);
        }
        
        return res.json({ success: true, message: 'Player unbanned successfully' });
    } catch (err) {
        console.error(`Unban player error for server ${serverId}:`, err);
        return res.status(500).json({ error: 'Failed to unban player' });
    }
});

app.post('/servers/:id/players/ban-ip/add', requireAuth, requirePermission('players_ban'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        const { ip, reason = 'Banned by an operator' } = req.body;
        if (!ip) return res.status(400).json({ error: 'IP required' });
        if (!/^((\d{1,3}\.){3}\d{1,3})$/.test(ip)) {
            return res.status(400).json({ error: 'Invalid IP address' });
        }
        
        console.log(`Banning IP: ${ip} on server ${serverId}`);
        
        // Try to send command to running server
        const commandSent = await sendCommand(serverId, `ban-ip ${ip} ${reason}`);
        
        if (!commandSent?.success) {
            // Server not running or command failed, update file directly
            let bannedIps = readPlayerFile(serverId, 'banned-ips.json');
            if (bannedIps.find(b => b.ip === ip)) {
                return res.status(400).json({ error: 'IP already banned' });
            }
            
            bannedIps.push({
                ip: ip,
                created: new Date().toISOString(),
                source: 'Panel',
                expires: 'forever',
                reason: reason
            });
            writePlayerFile(serverId, 'banned-ips.json', bannedIps);
        }
        
        return res.json({ success: true, message: 'IP banned successfully' });
    } catch (err) {
        console.error(`Ban IP error for server ${serverId}:`, err);
        return res.status(500).json({ error: 'Failed to ban IP' });
    }
});

app.post('/servers/:id/players/ban-ip/remove', requireAuth, requirePermission('players_ban'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        const { ip } = req.body;
        if (!ip) return res.status(400).json({ error: 'IP required' });
        
        console.log(`Unbanning IP: ${ip} on server ${serverId}`);
        
        // Try to send command to running server
        const commandSent = await sendCommand(serverId, `pardon-ip ${ip}`);
        
        if (!commandSent?.success) {
            // Server not running or command failed, update file directly
            let bannedIps = readPlayerFile(serverId, 'banned-ips.json');
            bannedIps = bannedIps.filter(b => b.ip !== ip);
            writePlayerFile(serverId, 'banned-ips.json', bannedIps);
        }
        
        return res.json({ success: true, message: 'IP unbanned successfully' });
    } catch (err) {
        console.error(`Unban IP error for server ${serverId}:`, err);
        return res.status(500).json({ error: 'Failed to unban IP' });
    }
});

// Kick player
app.post('/servers/:id/players/kick', requireAuth, requirePermission('players_kick'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        const { name, reason = 'Kicked by an operator' } = req.body;
        if (!name) return res.status(400).json({ error: 'Name required' });
        
        console.log(`Kicking player: ${name} from server ${serverId}`);
        
        // Send kick command to running server
        const commandSent = await sendCommand(serverId, `kick ${name} ${reason}`);
        
        if (!commandSent?.success) {
            return res.status(400).json({ error: 'Server is not running or player is not online' });
        }
        
        return res.json({ success: true, message: 'Player kicked successfully' });
    } catch (err) {
        console.error(`Kick player error for server ${serverId}:`, err);
        return res.status(500).json({ error: 'Failed to kick player' });
    }
});

// Get all players (combined list)
app.get('/servers/:id/players/all', requireAuth, requirePermission('players'), async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (server?.node_id) {
            const remote = await remoteNodeRequest(server.node_id, 'GET', `/servers/${serverId}/players`, { timeoutMs: 15000 });
            return res.json({
                success: true,
                online: Array.isArray(remote?.online) ? remote.online : [],
                ops: Array.isArray(remote?.ops) ? remote.ops : [],
                whitelist: Array.isArray(remote?.whitelist) ? remote.whitelist : [],
                banned: Array.isArray(remote?.banned) ? remote.banned : [],
                bannedIps: Array.isArray(remote?.bannedIps) ? remote.bannedIps : []
            });
        }

        const ops = readPlayerFile(serverId, 'ops.json') || [];
        const whitelist = readPlayerFile(serverId, 'whitelist.json') || [];
        const banned = readPlayerFile(serverId, 'banned-players.json') || [];
        const online = getOnlinePlayers(serverId) || [];
        
        return res.json({
            success: true,
            online,
            ops,
            whitelist,
            banned
        });
    } catch (err) {
        console.error('Get all players error:', err);
        return res.status(500).json({ error: 'Failed to get players' });
    }
});


// Get lifetime players from usercache.json
// Get lifetime players from the remote node's playerdata directory.
app.get('/servers/:id/players/lifetime', requireAuth, requirePermission('players'), async (req, res) => {
  try {
    const serverId = req.params.id;
    if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
    const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
    if (!server) return res.status(404).json({ error: 'Server not found' });

    if (server.node_id) {
      const remote = await remoteNodeRequest(server.node_id, 'GET', `/servers/${encodeURIComponent(serverId)}/players/lifetime`, { timeoutMs: 30000 });
      return res.json({ success: true, players: Array.isArray(remote.players) ? remote.players : [], totalPlayers: Number(remote.totalPlayers) || 0 });
    }

    // Legacy local fallback.
    const playerDataDir = path.join(__dirname, '..', 'daemon', 'servers', String(serverId), 'world', 'playerdata');
    if (!fs.existsSync(playerDataDir)) return res.json({ success: true, players: [], totalPlayers: 0 });
    const cache = new Map();
    try {
      const rows = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'daemon', 'servers', String(serverId), 'usercache.json'), 'utf8'));
      if (Array.isArray(rows)) rows.forEach(row => { if (row?.uuid && row?.name) cache.set(String(row.uuid).replace(/-/g, '').toLowerCase(), String(row.name)); });
    } catch {}
    const players = fs.readdirSync(playerDataDir).filter(f => /^[a-f0-9-]{36}\.dat$/i.test(f)).map(file => {
      const uuid = file.slice(0, -4); const stat = fs.statSync(path.join(playerDataDir, file));
      return { uuid, name: cache.get(uuid.replace(/-/g, '').toLowerCase()) || uuid, lastSeen: stat.mtime.toISOString(), fileSize: stat.size, fileSizeBytes: stat.size };
    }).sort((a,b) => Date.parse(b.lastSeen) - Date.parse(a.lastSeen));
    return res.json({ success: true, players, totalPlayers: players.length });
  } catch (err) {
    console.error('Get lifetime players error:', err);
    return res.status(500).json({ success: false, error: 'Failed to get lifetime players', details: err.message });
  }
});

// Get detailed player data from .dat file
app.get('/servers/:id/players/data/:uuid', requireAuth, requirePermission('players'), async (req, res) => {
    try {
        const serverId = req.params.id;
        const uuid = req.params.uuid;
        
        // Validate UUID format
        if (!/^[a-f0-9-]{36}$/i.test(uuid)) {
            return res.status(400).json({ error: 'Invalid UUID format' });
        }
        
        if (!await isAuthorized(req, serverId)) return res.status(403).json({ error: 'Access denied' });
        
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return res.status(404).json({ error: 'Server not found' });

        if (server.node_id) {
            const remote = await remoteNodeRequest(server.node_id, 'GET', `/servers/${encodeURIComponent(serverId)}/players/data/${encodeURIComponent(uuid)}`, { timeoutMs: 30000 });
            return res.json({ success: true, playerFound: remote.playerFound !== false, playerName: remote.playerName || uuid, data: remote.data, fileSize: remote.fileSize, lastModified: remote.lastModified });
        }

        // Read player data directly from .dat file (legacy local fallback)
        const playerDataDir = path.join(__dirname, '..', 'daemon', 'servers', String(serverId), 'world', 'playerdata');
        const playerDataFile = path.join(playerDataDir, `${uuid}.dat`);

        // Security: Verify file is within playerdata directory
        if (!playerDataFile.startsWith(playerDataDir)) {
            return res.status(400).json({ error: 'Invalid player data file path' });
        }

        if (!fs.existsSync(playerDataFile)) {
            return res.status(404).json({ error: 'Player data not found', playerFound: false });
        }

        try {
            // Parse NBT data
            const fileBuffer = fs.readFileSync(playerDataFile);
            let playerData = {};
            let playerName = 'Unknown';
            
            try {
                // prismarine-nbt automatically handles gzip-compressed .dat files
                const parsed = await nbtParse(fileBuffer);
                if (parsed && parsed.value) {
                    playerData = parsed.value;
                    
                    // Extract player name
                    if (playerData.name) {
                        playerName = getValue(playerData.name) || 'Unknown';
                    }
                }
            } catch (nbtErr) {
                console.error('NBT parsing error:', nbtErr.message);
                playerData = { error: 'Failed to parse NBT data', message: nbtErr.message };
            }

            return res.json({
                success: true,
                playerFound: true,
                playerName: String(playerName),
                data: playerData
            });
        } catch (err) {
            console.error(`Error reading player data file:`, err.message);
            return res.status(500).json({ error: 'Failed to read player data file', details: err.message });
        }
    } catch (err) {
        console.error('Get player data error:', err);
        return res.status(500).json({ error: 'Failed to get player data', details: err.message });
    }
    
    // Helper function to extract value from NBT tag
    function getValue(tag) {
        if (!tag) return null;
        if (typeof tag === 'string') return tag;
        if (tag.value !== undefined) return tag.value;
        return tag;
    };
});

// ================================================
// WORLDS ROUTES (FIXED: all paths now /servers/:id/, router removed, db fixed, no extra files, live ready)
// ================================================
app.get('/servers/:id/worlds', requireAuth, requirePermission('worlds'), async (req, res) => {
    const serverId = req.params.id;
    if (!(await isAuthorized(req, serverId))) return res.status(403).send('Access denied');
    try {
      const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
      if (server && isEggOrRuntimeServer(server)) {
          return res.redirect(`/servers/${serverId}/startup?error=${encodeURIComponent('Worlds are only available for Minecraft servers')}`);
      }
      

      if (server.node_id) {
        try {
          const remote = await remoteNodeRequest(server.node_id, 'GET', `/servers/${serverId}/worlds`, { timeoutMs: 20000 });
          return res.render('servers/worlds', await getTemplateVars(req, server, {
            worlds: Array.isArray(remote?.worlds) ? remote.worlds : [],
            currentWorld: remote?.currentWorld || 'world',
            backups: Array.isArray(remote?.backups) ? remote.backups : [],
            serverId: server.id,
            activePage: 'worlds',
            currentPage: 'worlds',
            remoteNode: true,
            title: `${server.name} - Worlds`
          }));
        } catch (remoteErr) {
          return res.status(502).render('error', await getTemplateVars(req, server, {
            message: 'Remote node worlds manager is unavailable',
            error: remoteErr.message,
            status: 502,
            title: 'Remote Node Error'
          }));
        }
      }
      
      const serverDir = resolveServerPath(serverId);
      const files = fs.readdirSync(serverDir, { withFileTypes: true });
      const worlds = [];
      for (const file of files) {
        if (file.isDirectory()) {
          const worldDir = path.join(serverDir, file.name);
          // Check for level.dat OR other Minecraft world indicators
          const hasLevelDat = fs.existsSync(path.join(worldDir, 'level.dat'));
          const hasUidDat = fs.existsSync(path.join(worldDir, 'uid.dat'));
          const hasSessionLock = fs.existsSync(path.join(worldDir, 'session.lock'));
          const hasDataFolder = fs.existsSync(path.join(worldDir, 'data'));
          const hasPlayerData = fs.existsSync(path.join(worldDir, 'playerdata'));
          const hasDimensions = fs.existsSync(path.join(worldDir, 'DIM-1')) || fs.existsSync(path.join(worldDir, 'DIM1'));
          
          // Consider it a world if it has level.dat OR multiple world indicators
          const isWorld = hasLevelDat || (hasUidDat && (hasSessionLock || hasDataFolder || hasPlayerData || hasDimensions));
          
          if (isWorld) {
            const sizeBytes = getDirSize(worldDir);
            const sizeGB = sizeBytes / 1024 / 1024 / 1024;
            const sizeMB = sizeBytes / 1024 / 1024;
            const sizeKB = sizeBytes / 1024;
            
            let sizeStr;
            if (sizeGB >= 1) {
              sizeStr = sizeGB.toFixed(2) + ' GB';
            } else if (sizeMB >= 1) {
              sizeStr = sizeMB.toFixed(2) + ' MB';
            } else if (sizeKB >= 1) {
              sizeStr = sizeKB.toFixed(2) + ' KB';
            } else {
              sizeStr = sizeBytes + ' B';
            }
            
            worlds.push({ 
              name: file.name, 
              size: sizeStr,
              sizeBytes: sizeBytes
            });
          }
        }
      }
      
      let currentWorld = 'world';
      const propertiesPath = path.join(serverDir, 'server.properties');
      if (fs.existsSync(propertiesPath)) {
        const content = fs.readFileSync(propertiesPath, 'utf8');
        const match = content.match(/^level-name=(.*)$/m);
        if (match) currentWorld = match[1].trim();
      }
      
      const backupsDir = path.join(serverDir, 'backups');
      if (!fs.existsSync(backupsDir)) fs.mkdirSync(backupsDir, { recursive: true });
      const backups = fs.readdirSync(backupsDir)
        .filter(f => f.endsWith('.zip'))
        .map(f => ({
          name: f,
          size: (fs.statSync(path.join(backupsDir, f)).size / 1024 / 1024).toFixed(2) + ' MB'
        }));
        
      res.render('servers/worlds', await getTemplateVars(req, server, {
        worlds,
        currentWorld,
        backups,
        success: req.query.success,
        serverId: server.id,
        activePage: 'worlds',
        error: req.query.error,
        currentPage: 'worlds',
        title: `${server.name} - Worlds`
      }));
    } catch (err) {
      console.error(`Worlds page error for server ${serverId}`, err);
      res.status(500).render('error', await getTemplateVars(req, null, {
        message: 'Failed to load worlds',
        error: err.message,
        status: 500,
        title: 'Error'
      }));
    }
  });
 
  // Set Active World
  app.post('/servers/:id/worlds/set', requireAuth, requirePermission('worlds'), async (req, res) => {
    const serverId = req.params.id;
    if (!(await isAuthorized(req, serverId))) return res.status(403).json({ error: 'Access denied' });
    const { worldName } = req.body;
    if (!worldName) return res.status(400).json({ error: 'World name required' });
    try {
      const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
      if (!server) return res.redirect(`/servers/${serverId}/worlds?error=Server not found`);
      // The node file is the single source of truth — queue the change there
      // instead of writing a local copy the remote server never sees.
      if (!server.node_id) return res.redirect(`/servers/${serverId}/worlds?error=Server has no node — cannot switch worlds remotely`);
      await queueNodeAction(server.node_id, serverId, 'properties-save', { properties: { 'level-name': worldName } });
      await mirrorSettingsProperties(server, { 'level-name': worldName });
      res.redirect(`/servers/${serverId}/worlds?success=Active world set to ${worldName} (queued on node)`);
    } catch (err) {
      console.error(`Set world error for server ${serverId}`, err);
      res.redirect(`/servers/${serverId}/worlds?error=Failed to set active world`);
    }
  });
 
  // Download World
  app.get('/servers/:id/worlds/download/:worldName', requireAuth, requirePermission('worlds_download'), async (req, res) => {
    const serverId = req.params.id;
    if (!(await isAuthorized(req, serverId))) return res.status(403).send('Access denied');
    const worldName = req.params.worldName;
    try {
      const worldDir = resolveServerPath(serverId, worldName);
      if (!fs.existsSync(worldDir)) {
        return res.status(404).send('World not found');
      }
      
      // Check if world has level.dat (is generated)
      if (!fs.existsSync(path.join(worldDir, 'level.dat'))) {
        return res.status(404).send('World not found or not yet generated');
      }
      
      const zipName = `${worldName}-${Date.now()}.zip`;
      res.setHeader('Content-Disposition', `attachment; filename="${zipName}"`);
      res.setHeader('Content-Type', 'application/zip');
      
      const archive = archiver('zip', { zlib: { level: 9 } });
      
      archive.on('error', (err) => {
        console.error('Archive error:', err);
        if (!res.headersSent) {
          res.status(500).send('Failed to create archive');
        }
      });
      
      archive.pipe(res);
      
      // Add all files from world directory into a folder named "world"
      // This makes it ready to use directly in Minecraft servers
      const files = fs.readdirSync(worldDir);
      for (const file of files) {
        const filePath = path.join(worldDir, file);
        const stat = fs.statSync(filePath);
        
        if (stat.isDirectory()) {
          // Archive directory with "world" as the parent folder
          archive.directory(filePath, `world/${file}`);
        } else {
          // Archive file with "world" as the parent folder
          archive.file(filePath, { name: `world/${file}` });
        }
      }
      
      await archive.finalize();
      console.log(`World downloaded: ${worldName} (packaged as "world" folder)`);
    } catch (err) {
      console.error(`Download world error for server ${serverId}`, err);
      if (!res.headersSent) {
        res.status(500).send('Download failed: ' + err.message);
      }
    }
  });
 
  // Delete World
  app.post('/servers/:id/worlds/delete', requireAuth, requirePermission('worlds_delete'), async (req, res) => {
    const serverId = req.params.id;
    if (!(await isAuthorized(req, serverId))) return res.status(403).json({ error: 'Access denied' });
    
    const { worldName } = req.body;
    if (!worldName) return res.status(400).json({ error: 'World name required' });
    
    try {
      const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
      if (!server) return res.status(404).json({ error: 'Server not found' });
      

      if (server.node_id) {
        console.log(`📤 Queuing world delete command for remote node ${server.node_id}, server ${serverId}`);
        await queueNodeAction(server.node_id, serverId, 'world-delete', {
          worldName: sanitize(worldName)
        });
        return res.json({ 
          success: true, 
          message: 'World deletion queued on remote node!',
          queued: true
        });
      }
      
      // Local Node: handle locally
      const propertiesPath = resolveServerPath(serverId, 'server.properties');
      let currentWorld = 'world';
      
      if (fs.existsSync(propertiesPath)) {
        const content = fs.readFileSync(propertiesPath, 'utf8');
        const match = content.match(/^level-name=(.*)$/m);
        if (match) currentWorld = match[1].trim();
      }
      
      if (worldName === currentWorld) {
        return res.status(400).json({ error: 'Cannot delete active world' });
      }
      
      const worldDir = resolveServerPath(serverId, worldName);
      if (fs.existsSync(worldDir)) {
        fs.rmSync(worldDir, { recursive: true, force: true });
        res.json({ success: true, message: 'World deleted successfully' });
      } else {
        res.status(404).json({ error: 'World not found' });
      }
    } catch (err) {
      console.error('Delete world error:', err);
      res.status(500).json({ error: 'Failed to delete world' });
    }
  });
  
  // Upload World
  app.post('/servers/:id/worlds/upload', requireAuth, upload.single('worldFile'), requirePermission('worlds_upload'), async (req, res) => {
    const serverId = req.params.id;
    if (!(await isAuthorized(req, serverId))) return res.status(403).json({ error: 'Access denied' });
    
    const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
    if (!server) {
      if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(404).json({ error: 'Server not found' });
    }
    
    if (!req.file) return res.status(400).json({ error: 'World file required' });

    // World name optional: auto-generate from the archive file name (daemon uniquifies on collision)
    const { worldName } = req.body;
    let uploadName = worldName || req.body.name;
    if (!uploadName && req.file && req.file.originalname) {
      const base = path.basename(req.file.originalname)
        .replace(/\.(zip|rar|7z|tar|tar\.gz|tgz|tar\.bz2|tbz2|tbz)$/i, '')
        .trim();
      uploadName = sanitize(base || 'world') || 'world';
    }
    if (!uploadName) uploadName = 'world';
    

    if (server.node_id) {
      console.log(`📤 Queuing world upload command for remote node ${server.node_id}, server ${serverId}`);
      
      // Read the file and pass as base64
      const fileBuffer = fs.readFileSync(req.file.path);
      const fileBase64 = fileBuffer.toString('base64');
      
      // Clean up temp file
      fs.unlinkSync(req.file.path);
      
      await queueNodeAction(server.node_id, serverId, 'world-upload', {
        worldName: sanitize(uploadName),
        filename: (req.file.originalname || 'world.zip'),
        fileData: fileBase64
      });
      return res.json({ 
        success: true, 
        message: `World upload queued on remote node as "${uploadName}"!`,
        worldName: uploadName,
        queued: true
      });
    }
    
    // Local Node: handle locally
    try {
      const baseName = sanitize(uploadName);
      
      // Auto-generate a unique folder name so existing worlds are never overwritten
      let finalName = baseName;
      let i = 2;
      while (fs.existsSync(resolveServerPath(serverId, finalName))) {
        finalName = `${baseName}-${i}`;
        i++;
      }
      const worldDir = resolveServerPath(serverId, finalName);
      
      // Create world directory
      fs.mkdirSync(worldDir, { recursive: true });
      
      // Extract uploaded ZIP safely (immune to Zip Slip)
      try {
        await safeExtractZip(req.file.path, worldDir);
      } catch (extractErr) {
        try { fs.rmSync(worldDir, { recursive: true, force: true }); } catch (e) {}
        throw extractErr;
      }
      
      // Clean up uploaded file
      fs.unlinkSync(req.file.path);
      
      res.json({
        success: true,
        message: finalName !== baseName ? `World uploaded as "${finalName}" (name already existed)` : 'World uploaded successfully',
        worldName: finalName,
        renamed: finalName !== baseName
      });
    } catch (err) {
      console.error('Upload world error:', err);
      if (req.file && fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
      res.status(500).json({ error: 'Failed to upload world' });
    }
  });
  
  // Switch World
  app.post('/servers/:id/worlds/switch', requireAuth, requirePermission('worlds'), async (req, res) => {
    const serverId = req.params.id;
    if (!(await isAuthorized(req, serverId))) return res.status(403).json({ error: 'Access denied' });
    
    const { worldName } = req.body;
    if (!worldName) return res.status(400).json({ error: 'World name required' });
    
    try {
      const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
      if (!server) return res.status(404).json({ error: 'Server not found' });
      
      if (server.node_id) {
        // Remote node - queue the action
        console.log(`📤 Queuing world switch command for remote node ${server.node_id}, server ${serverId}`);
        await queueNodeAction(server.node_id, serverId, 'world-switch', {
          worldName: sanitize(worldName)
        });
        return res.json({ 
          success: true, 
          message: 'World switch queued on remote node!',
          queued: true
        });
      }
      
      // Local Node: handle directly
      const worldDir = resolveServerPath(serverId, worldName);
      if (!fs.existsSync(worldDir)) {
        return res.status(404).json({ error: 'World not found' });
      }
      
      // Rename the selected world to "world" for easy deployment
      const targetWorldDir = resolveServerPath(serverId, 'world');
      
      // If "world" already exists and it's not the same as the selected world, back it up
      if (fs.existsSync(targetWorldDir) && worldName !== 'world') {
        const backupName = `world_backup_${Date.now()}`;
        const backupDir = resolveServerPath(serverId, backupName);
        console.log(`Backing up current world to: ${backupName}`);
        fs.renameSync(targetWorldDir, backupDir);
      }
      
      // Rename the selected world to "world"
      if (worldName !== 'world') {
        console.log(`Renaming ${worldName} to world`);
        fs.renameSync(worldDir, targetWorldDir);
      }
      
      // Update server.properties to use "world"
      const propertiesPath = resolveServerPath(serverId, 'server.properties');
      if (fs.existsSync(propertiesPath)) {
        let content = fs.readFileSync(propertiesPath, 'utf8');
        content = content.replace(/^level-name=.*$/m, `level-name=world`);
        fs.writeFileSync(propertiesPath, content);
      }
      
      res.json({ 
        success: true, 
        message: 'World switched successfully! The selected world has been renamed to "world" and set as active.' 
      });
    } catch (err) {
      console.error('Switch world error:', err);
      res.status(500).json({ error: 'Failed to switch world: ' + err.message });
    }
  });
 
  // Upload World
  // Upload World from URL (FIXED: use axios instead of fetch for compatibility)
  app.post('/servers/:id/worlds/upload_url', requireAuth, requirePermission('worlds_upload'), async (req, res) => {
    const serverId = req.params.id;
    if (!(await isAuthorized(req, serverId))) return res.status(403).json({ error: 'Access denied' });
    const { url, name } = req.body;
    if (!url || !name) return res.status(400).json({ error: 'URL and name required' });
    const worldName = sanitize(name);
    if (!worldName) return res.status(400).json({ error: 'Invalid world name' });
    
    // SSRF Protection: validate external download URL
    let safeUrl;
    try {
      safeUrl = await assertSafeDownloadUrl(url);
    } catch (urlErr) {
      return res.status(400).json({ error: 'Invalid or forbidden download URL: ' + urlErr.message });
    }

    let tempPath = path.join(os.tmpdir(), `world-${Date.now()}.zip`);
    let targetDir = resolveServerPath(serverId, worldName);
    try {
      const response = await axios({
        url: safeUrl,
        method: 'GET',
        responseType: 'stream',
        timeout: 60000,
        maxRedirects: 5
      });
      const fileStream = fs.createWriteStream(tempPath);
      await new Promise((resolve, reject) => {
        response.data.pipe(fileStream);
        response.data.on('error', reject);
        fileStream.on('finish', resolve);
      });
      if (fs.existsSync(targetDir)) throw new Error('World already exists');
      await safeExtractZip(tempPath, targetDir);
      // Normalize directory structure if needed
      if (!fs.existsSync(path.join(targetDir, 'level.dat'))) {
        const subdirs = fs.readdirSync(targetDir, { withFileTypes: true }).filter(d => d.isDirectory());
        if (subdirs.length === 1) {
          const subDirPath = path.join(targetDir, subdirs[0].name);
          if (fs.existsSync(path.join(subDirPath, 'level.dat'))) {
            fs.readdirSync(subDirPath).forEach(f => {
              fs.renameSync(path.join(subDirPath, f), path.join(targetDir, f));
            });
            fs.rmdirSync(subDirPath);
          }
        }
      }
      if (!fs.existsSync(path.join(targetDir, 'level.dat'))) {
        fs.rmSync(targetDir, { recursive: true, force: true });
        throw new Error('Not a valid Minecraft world');
      }
      res.redirect(`/servers/${serverId}/worlds?success=World uploaded from URL`);
    } catch (err) {
      console.error(`Upload URL error for server ${serverId}`, err);
      if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
      res.redirect(`/servers/${serverId}/worlds?error=Failed to upload from URL: ${err.message}`);
    } finally {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    }
  });
 
  // Create Backup
  app.post('/servers/:id/worlds/backup', requireAuth, requirePermission('worlds'), async (req, res) => {
    const serverId = req.params.id;
    if (!(await isAuthorized(req, serverId))) return res.status(403).json({ error: 'Access denied' });
    const { worldName } = req.body;
    if (!worldName) return res.status(400).json({ error: 'World name required' });
    try {
      const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
      const worldDir = resolveServerPath(serverId, worldName);
      if (!fs.existsSync(path.join(worldDir, 'level.dat'))) return res.redirect(`/servers/${serverId}/worlds?error=Invalid world`);
      const backupsDir = path.join(resolveServerPath(serverId), 'backups');
      if (!fs.existsSync(backupsDir)) fs.mkdirSync(backupsDir, { recursive: true });
      const timestamp = new Date().toISOString().replace(/:/g, '-');
      const zipName = `${worldName}-${timestamp}.zip`;
      const zipPath = path.join(backupsDir, zipName);
      const output = fs.createWriteStream(zipPath);
      const archive = archiver('zip', { zlib: { level: 9 } });
      archive.pipe(output);
      archive.directory(worldDir, false);
      await archive.finalize();
      res.redirect(`/servers/${serverId}/worlds?success=Backup created: ${zipName}`);
    } catch (err) {
      console.error(`Backup error for server ${serverId}`, err);
      res.redirect(`/servers/${serverId}/worlds?error=Failed to create backup`);
    }
  });
 
  // Download Backup
  app.get('/servers/:id/worlds/backup/download/:backupName', requireAuth, requirePermission('worlds_download'), async (req, res) => {
    const serverId = req.params.id;
    if (!(await isAuthorized(req, serverId))) return res.status(403).send('Access denied');
    const safeBackupName = sanitize(String(req.params.backupName || ''));
    if (!safeBackupName) return res.status(400).send('Invalid backup name');
    try {
      const backupsDir = resolveServerPath(serverId, 'backups');
      const zipPath = path.join(backupsDir, safeBackupName);
      const rel = path.relative(backupsDir, zipPath);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return res.status(403).send('Access denied: Invalid backup path');
      }
      if (!fs.existsSync(zipPath)) return res.status(404).send('Backup not found');
      res.download(zipPath);
    } catch (err) {
      console.error(`Download backup error for server ${serverId}`, err);
      res.status(500).send('Download failed');
    }
  });
 
  // Delete Backup
  app.post('/servers/:id/worlds/backup/delete', requireAuth, requirePermission('worlds_delete'), async (req, res) => {
    const serverId = req.params.id;
    if (!(await isAuthorized(req, serverId))) return res.status(403).json({ error: 'Access denied' });
    
    const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
    if (!server) return res.status(404).json({ error: 'Server not found' });
    
    const { backupName } = req.body;
    const safeBackupName = sanitize(String(backupName || ''));
    if (!safeBackupName) return res.status(400).json({ error: 'Valid backup name required' });
    

    if (server.node_id) {
      console.log(`📤 Queuing backup delete command for remote node ${server.node_id}, server ${serverId}`);
      await queueNodeAction(server.node_id, serverId, 'backup-delete', {
        backupName: safeBackupName
      });
      return res.json({ 
        success: true, 
        message: 'Backup deletion queued on remote node!',
        queued: true
      });
    }
    
    // Local Node: handle locally
    try {
      const backupsDir = resolveServerPath(serverId, 'backups');
      const zipPath = path.join(backupsDir, safeBackupName);
      const rel = path.relative(backupsDir, zipPath);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return res.status(403).json({ error: 'Access denied: Invalid backup path' });
      }
      if (fs.existsSync(zipPath)) {
        fs.unlinkSync(zipPath);
        res.redirect(`/servers/${serverId}/worlds?success=Backup deleted`);
      } else {
        res.redirect(`/servers/${serverId}/worlds?error=Backup not found`);
      }
    } catch (err) {
      console.error(`Delete backup error for server ${serverId}`, err);
      res.redirect(`/servers/${serverId}/worlds?error=Failed to delete backup`);
    }
  });
 
  // Restore from Backup
  app.post('/servers/:id/worlds/backup/restore', requireAuth, requirePermission('worlds'), async (req, res) => {
    const serverId = req.params.id;
    if (!(await isAuthorized(req, serverId))) return res.status(403).json({ error: 'Access denied' });
    const { backupName, worldName } = req.body;
    if (!backupName || !worldName) return res.status(400).json({ error: 'Backup and world name required' });
    const sanitizedWorldName = sanitize(worldName);
    const sanitizedBackupName = sanitize(backupName);
    if (!sanitizedWorldName || !sanitizedBackupName) return res.status(400).json({ error: 'Invalid world or backup name' });
    try {
      const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
      const targetDir = resolveServerPath(serverId, sanitizedWorldName);
      if (fs.existsSync(targetDir)) return res.redirect(`/servers/${serverId}/worlds?error=World already exists`);
      const backupsDir = resolveServerPath(serverId, 'backups');
      const zipPath = path.join(backupsDir, sanitizedBackupName);
      const rel = path.relative(backupsDir, zipPath);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return res.redirect(`/servers/${serverId}/worlds?error=Invalid backup path`);
      }
      if (!fs.existsSync(zipPath)) return res.redirect(`/servers/${serverId}/worlds?error=Backup not found`);
      await safeExtractZip(zipPath, targetDir);
      // Normalize directory structure if needed
      if (!fs.existsSync(path.join(targetDir, 'level.dat'))) {
        const subdirs = fs.readdirSync(targetDir, { withFileTypes: true }).filter(d => d.isDirectory());
        if (subdirs.length === 1) {
          const subDirPath = path.join(targetDir, subdirs[0].name);
          if (fs.existsSync(path.join(subDirPath, 'level.dat'))) {
            fs.readdirSync(subDirPath).forEach(f => {
              fs.renameSync(path.join(subDirPath, f), path.join(targetDir, f));
            });
            fs.rmdirSync(subDirPath);
          }
        }
      }
      if (!fs.existsSync(path.join(targetDir, 'level.dat'))) {
        fs.rmSync(targetDir, { recursive: true, force: true });
        return res.redirect(`/servers/${serverId}/worlds?error=Not a valid Minecraft world`);
      }
      res.redirect(`/servers/${serverId}/worlds?success=Restored from backup`);
    } catch (err) {
      console.error(`Restore error for server ${serverId}`, err);
      if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
      res.redirect(`/servers/${serverId}/worlds?error=Failed to restore`);
    }
  });
 
  // Rename World
  app.post('/servers/:id/worlds/rename', requireAuth, requirePermission('worlds'), async (req, res) => {
    const serverId = req.params.id;
    if (!(await isAuthorized(req, serverId))) return res.status(403).json({ error: 'Access denied' });
    
    let { oldName, newName } = req.body;
    if (!oldName || !newName) return res.status(400).json({ error: 'Old and new names required' });
    
    const sanitizedNewName = sanitize(newName);
    if (!sanitizedNewName || oldName === sanitizedNewName) return res.status(400).json({ error: 'Invalid new name' });
    
    try {
      const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
      if (!server) return res.status(404).json({ error: 'Server not found' });
      
      // Queue rename action to remote node
      await queueNodeAction(server.node_id, serverId, 'world-rename', {
        oldName: oldName,
        newName: sanitizedNewName
      });
      
      return res.json({ success: true, message: `World renamed to ${sanitizedNewName}` });
    } catch (err) {
      console.error(`Rename error for server ${serverId}`, err);
      return res.status(500).json({ error: err.message || 'Failed to rename world' });
    }
  });
 
  // Change World Seed
  app.post('/servers/:id/worlds/change_seed', requireAuth, requirePermission('worlds'), async (req, res) => {
    const serverId = req.params.id;
    if (!(await isAuthorized(req, serverId))) return res.status(403).json({ error: 'Access denied' });
    const { worldName, newSeed } = req.body;
    if (!worldName || !newSeed) return res.status(400).json({ error: 'World name and seed required' });
    try {
      const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
      const worldDir = resolveServerPath(serverId, worldName);
      const levelDatPath = path.join(worldDir, 'level.dat');
      
      // level.dat only exists once the world is generated; a local check tells us
      // nothing about a remote world, so worlds remotely fall back to
      // server.properties (which only applies to ungenerated worlds anyway).
      if (!server.node_id && fs.existsSync(levelDatPath)) {
        await setWorldSeed(worldDir, newSeed);
        res.redirect(`/servers/${serverId}/worlds?success=Seed changed to ${newSeed}`);
      } else {
        // If level.dat doesn't exist, update server.properties on the node instead
        if (!server.node_id) {
          return res.redirect(`/servers/${serverId}/worlds?error=Server has no node — cannot set seed remotely`);
        }
        await queueNodeAction(server.node_id, serverId, 'properties-save', { properties: { 'level-seed': String(newSeed) } });
        await mirrorSettingsProperties(server, { 'level-seed': String(newSeed) });
        res.redirect(`/servers/${serverId}/worlds?success=Seed set to ${newSeed} on the node (applies to ungenerated world only)`);
      }
    } catch (err) {
      console.error(`Change seed error for server ${serverId}`, err);
      res.redirect(`/servers/${serverId}/worlds?error=Failed to change seed: ${err.message}`);
    }
  });

  // World Marketplace - View
  app.get('/servers/:id/worlds/marketplace', requireAuth, requirePermission('worlds'), async (req, res) => {
    const serverId = req.params.id;
    if (!(await isAuthorized(req, serverId))) return res.status(403).send('Access denied');
    
    try {
      const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
      if (!server) return res.status(404).send('Server not found');
      
      res.render('servers/worlds_marketplace', await getTemplateVars(req, server, {
        serverId: server.id,
        activePage: 'worlds',
        currentPage: 'worlds_marketplace',
        title: `${server.name} - World Marketplace`
      }));
    } catch (err) {
      console.error('World marketplace page error:', err);
      res.status(500).send('Server error');
    }
  });

  // World Marketplace API - Multi-provider support
  app.get('/servers/:id/worlds/marketplace/api', requireAuth, requirePermission('worlds'), async (req, res) => {
    const serverId = req.params.id;
    if (!(await isAuthorized(req, serverId))) return res.status(403).json({ error: 'Access denied' });
    
    const { provider = 'curseforge', search = '', page = 1 } = req.query;
    
    try {
      let worlds = [];
      
      switch (provider) {
        case 'curseforge':
          worlds = await fetchCurseForgeWorlds(search, page);
          break;
        case 'planetminecraft':
          worlds = await fetchPlanetMinecraftWorlds(search, page);
          break;
        case 'minecraftmaps':
          worlds = await fetchMinecraftMapsWorlds(search, page);
          break;
        case 'modrinth':
          worlds = await fetchModrinthWorlds(search, page);
          break;
        case '9minecraft':
          worlds = await fetchNineMinecraftWorlds(search, page);
          break;
        default:
          worlds = await fetchCurseForgeWorlds(search, page);
      }
      
      res.json({
        success: true,
        worlds: worlds,
        provider: provider,
        page: parseInt(page)
      });
      
    } catch (err) {
      console.error(`[Worlds Marketplace] ${provider} error:`, err.message);
      res.status(500).json({
        success: false,
        error: `Failed to fetch worlds from ${provider}`,
        details: err.message
      });
    }
  });

  // World Download endpoint - Multi-provider support
  app.post('/servers/:id/worlds/marketplace/download', requireAuth, requirePermission('worlds_download'), async (req, res) => {
    const serverId = req.params.id;
    if (!(await isAuthorized(req, serverId))) return res.status(403).json({ error: 'Access denied' });
    
    const { worldId, worldName, provider, downloadUrl } = req.body;
    
    try {
      let downloadLink = downloadUrl;
      
      switch (provider) {
        case 'CurseForge':
          downloadLink = await getCurseForgeDownloadLink(worldId);
          break;
        case 'Planet Minecraft':
          downloadLink = `https://www.planetminecraft.com/project/view/${worldId}`;
          break;
        case 'MinecraftMaps':
          downloadLink = `https://www.minecraftmaps.com/world/${worldId}`;
          break;
        case 'Modrinth':
          downloadLink = `https://modrinth.com/worlds/${worldId}`;
          break;
        case '9Minecraft':
          downloadLink = `https://www.9minecraft.net/world/${worldId}/`;
          break;
      }
      
      res.json({
        success: true,
        downloadLink: downloadLink,
        worldName: worldName,
        instructions: `Download from ${provider} and use Files section to upload`
      });
      
    } catch (err) {
      console.error('[World Download]', err.message);
      res.status(500).json({ error: 'Failed to get download link' });
    }
  });

  // One-click world install endpoint
  app.post('/servers/:id/worlds/marketplace/install', requireAuth, requirePermission('worlds'), async (req, res) => {
    try {
      const serverId = req.params.id;
      const { worldId, worldName, provider } = req.body;
      
      const server = await dbGet('SELECT * FROM servers WHERE id=?', [serverId]);
      if (!server) return res.status(404).json({ error: 'Server not found' });
      if (!(await isAuthorized(req, serverId))) return res.status(403).json({ error: 'Access denied' });
      
      let downloadUrl = null;
      
      // Get download URL from provider
      if (provider === 'CurseForge') {
        // Get the latest file info from CurseForge API
        const apiKey = (getCurseForgeKey() || '');
        if (!apiKey) { console.warn('[curseforge] CURSEFORGE_API_KEY not set — cannot resolve world download'); return res.status(503).json({ error: 'CurseForge API key not configured — set CURSEFORGE_API_KEY env var' }); }
        try {
          const modRes = await axios.get(`https://api.curseforge.com/v1/mods/${worldId}/files?pageSize=1`, {
            headers: { 'x-api-key': apiKey },
            timeout: 10000
          });
          if (modRes.data?.data?.[0]?.downloadUrl) {
            downloadUrl = modRes.data.data[0].downloadUrl;
          }
        } catch (err) {
          console.error('[CurseForge Download] Error:', err.message);
        }
      } else if (provider === 'Modrinth') {
        // For Modrinth, get the latest version download URL
        try {
          const modRes = await axios.get(`https://api.modrinth.com/v2/project/${worldId}/latest_version`, { timeout: 10000 });
          if (modRes.data?.files?.[0]?.url) {
            downloadUrl = modRes.data.files[0].url;
          }
        } catch (err) {
          console.error('[Modrinth Download] Error:', err.message);
        }
      }
      
      if (!downloadUrl) {
        return res.status(400).json({ error: 'Could not resolve world download URL from ' + provider });
      }
      
      // Queue the world installation on remote node
      await queueNodeAction(server.node_id, serverId, 'world-install', {
        worldId,
        worldName,
        provider,
        url: downloadUrl
      });
      
      return res.json({ success: true, message: `${worldName} installation queued on remote node!`, queued: true });
      
    } catch (err) {
      console.error('[World Install]', err.message);
      res.status(500).json({ error: err.message || 'Failed to install world' });
    }
  });

// ============================================================
// MULTI-PROVIDER WORLD FETCHERS
// ============================================================

async function fetchCurseForgeWorlds(search = '', page = 1) {
  const apiKey = (getCurseForgeKey() || '');
  if (!apiKey) { console.warn('[curseforge] CURSEFORGE_API_KEY not set — skipping CurseForge worlds'); return []; }
  const params = {
    gameId: 432, // Minecraft
    classId: 17, // Worlds
    sortField: 2, // Popularity
    sortOrder: 'desc',
    index: (page - 1) * 20,
    pageSize: 20
  };
  
  if (search) params.searchFilter = search;
  
  try {
    const response = await axios.get('https://api.curseforge.com/v1/mods/search', {
      headers: {
        'x-api-key': apiKey,
        'Accept': 'application/json',
        'User-Agent': 'MinecraftServerPanel/1.0'
      },
      params: params,
      timeout: 15000
    });
    
    return response.data.data.map(mod => {
      const latestFile = mod.latestFiles && mod.latestFiles.length > 0 ? mod.latestFiles[0] : null;
      return {
        id: mod.id,
        name: mod.name,
        description: (mod.summary || 'No description').substring(0, 150),
        author: mod.authors && mod.authors.length > 0 ? mod.authors[0].name : 'Unknown',
        downloads: mod.downloadCount || 0,
        image: mod.logo ? mod.logo.url : '',
        downloadUrl: mod.links?.websiteUrl || `https://www.curseforge.com/minecraft/worlds/${mod.slug}`,
        provider: 'CurseForge'
      };
    });
  } catch (err) {
    console.error('[CurseForge]', err.message);
    return [];
  }
}

async function fetchPlanetMinecraftWorlds(search = '', page = 1) {
  try {
    // Planet Minecraft doesn't have a public API, but we can construct search URLs
    // In production, you'd use web scraping here
    console.log('[PlanetMinecraft] Fetching worlds for search:', search);
    
    // Since we can't scrape easily, return curated popular worlds
    const popularWorlds = [
      {
        id: 'planet-1',
        name: 'Floating Islands Adventure',
        description: 'Explore beautiful floating islands with custom terrain',
        author: 'PlanetMinecraft Community',
        downloads: 50000,
        image: 'https://media.forgecdn.net/avatars/thumbnails/default.png',
        downloadUrl: 'https://www.planetminecraft.com/project/view/',
        provider: 'Planet Minecraft'
      },
      {
        id: 'planet-2',
        name: 'Custom Dimension World',
        description: 'Experience new dimensions and challenges',
        author: 'PlanetMinecraft Community',
        downloads: 35000,
        image: 'https://media.forgecdn.net/avatars/thumbnails/default.png',
        downloadUrl: 'https://www.planetminecraft.com/project/view/',
        provider: 'Planet Minecraft'
      }
    ];
    
    if (search) {
      return popularWorlds.filter(w => 
        w.name.toLowerCase().includes(search.toLowerCase()) ||
        w.description.toLowerCase().includes(search.toLowerCase())
      );
    }
    
    return popularWorlds;
  } catch (err) {
    console.error('[PlanetMinecraft]', err.message);
    return [];
  }
}

async function fetchMinecraftMapsWorlds(search = '', page = 1) {
  try {
    // MinecraftMaps.com doesn't have public API
    // Return popular worlds as examples
    console.log('[MinecraftMaps] Fetching worlds for search:', search);
    
    const popularWorlds = [
      {
        id: 'mcmaps-1',
        name: 'Fantasy Adventure Map',
        description: 'Epic fantasy world with quests and exploration',
        author: 'MinecraftMaps Community',
        downloads: 45000,
        image: 'https://media.forgecdn.net/avatars/thumbnails/default.png',
        downloadUrl: 'https://www.minecraftmaps.com/world/view/',
        provider: 'MinecraftMaps'
      },
      {
        id: 'mcmaps-2',
        name: 'Horror Survival Map',
        description: 'Survive in a dark and mysterious world',
        author: 'MinecraftMaps Community',
        downloads: 32000,
        image: 'https://media.forgecdn.net/avatars/thumbnails/default.png',
        downloadUrl: 'https://www.minecraftmaps.com/world/view/',
        provider: 'MinecraftMaps'
      }
    ];
    
    if (search) {
      return popularWorlds.filter(w => 
        w.name.toLowerCase().includes(search.toLowerCase()) ||
        w.description.toLowerCase().includes(search.toLowerCase())
      );
    }
    
    return popularWorlds;
  } catch (err) {
    console.error('[MinecraftMaps]', err.message);
    return [];
  }
}

async function fetchModrinthWorlds(search = '', page = 1) {
  try {
    // Modrinth API for worlds - use facets for proper filtering
    const offset = (page - 1) * 20;
    const searchQuery = search || 'world';
    
    const response = await axios.get('https://api.modrinth.com/v2/search', {
      params: {
        query: searchQuery,
        facets: '[["project_type:world"]]',
        limit: 20,
        offset: offset,
        index: 'relevance'
      },
      timeout: 15000
    });
    
    return response.data.hits.map(proj => ({
      id: proj.slug,
      name: proj.title,
      description: (proj.description || '').substring(0, 150),
      author: proj.author || 'Unknown',
      downloads: proj.downloads || 0,
      image: proj.icon_url || '',
      downloadUrl: `https://modrinth.com/worlds/${proj.slug}`,
      provider: 'Modrinth'
    }));
  } catch (err) {
    console.error('[Modrinth]', err.message);
    return [];
  }
}

async function fetchNineMinecraftWorlds(search = '', page = 1) {
  try {
    // 9Minecraft.net doesn't have a public API
    // Return popular worlds as examples
    console.log('[9Minecraft] Fetching worlds for search:', search);
    
    const popularWorlds = [
      {
        id: '9mc-1',
        name: 'City Build World',
        description: 'Build and expand your own city',
        author: '9Minecraft Community',
        downloads: 55000,
        image: 'https://media.forgecdn.net/avatars/thumbnails/default.png',
        downloadUrl: 'https://www.9minecraft.net/world/',
        provider: '9Minecraft'
      },
      {
        id: '9mc-2',
        name: 'Parkour Challenge World',
        description: 'Test your parkour skills with multiple challenges',
        author: '9Minecraft Community',
        downloads: 28000,
        image: 'https://media.forgecdn.net/avatars/thumbnails/default.png',
        downloadUrl: 'https://www.9minecraft.net/world/',
        provider: '9Minecraft'
      },
      {
        id: '9mc-3',
        name: 'Survival Island',
        description: 'Survive on a mysterious island',
        author: '9Minecraft Community',
        downloads: 41000,
        image: 'https://media.forgecdn.net/avatars/thumbnails/default.png',
        downloadUrl: 'https://www.9minecraft.net/world/',
        provider: '9Minecraft'
      }
    ];
    
    if (search) {
      return popularWorlds.filter(w => 
        w.name.toLowerCase().includes(search.toLowerCase()) ||
        w.description.toLowerCase().includes(search.toLowerCase())
      );
    }
    
    return popularWorlds;
  } catch (err) {
    console.error('[9Minecraft]', err.message);
    return [];
  }
}

async function getCurseForgeDownloadLink(worldId) {
  try {
    const apiKey = (getCurseForgeKey() || '');
    if (!apiKey) { console.warn('[curseforge] CURSEFORGE_API_KEY not set — skipping CurseForge world details'); return null; }
    
    const response = await axios.get(`https://api.curseforge.com/v1/mods/${worldId}`, {
      headers: {
        'x-api-key': apiKey,
        'Accept': 'application/json',
        'User-Agent': 'MinecraftServerPanel/1.0'
      },
      timeout: 10000
    });
    
    return response.data.data?.links?.websiteUrl || `https://www.curseforge.com/minecraft/worlds`;
  } catch (err) {
    return `https://www.curseforge.com/minecraft/worlds`;
  }
}

  // Direct download route - Shows CurseForge policy message
  app.get('/servers/:id/worlds/download/:worldId/:fileId', requireAuth, requirePermission('worlds_download'), async (req, res) => {
    const serverId = req.params.id;
    const { worldId, fileId } = req.params;
    
    try {
      // Check authorization
      const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
      if (!server) {
        return res.status(404).json({ success: false, error: 'Server not found' });
      }
      
      // CurseForge API key
      const apiKey = (getCurseForgeKey() || '');
      let fileName = `world-${worldId}-${fileId}.zip`;
      let curseForgeUrl = `https://www.curseforge.com/minecraft/worlds/`;
      
      try {
        // Get file info from CurseForge API
        const fileInfoResponse = await axios.get(`https://api.curseforge.com/v1/mods/${worldId}/files/${fileId}`, {
          headers: {
            'x-api-key': apiKey,
            'Accept': 'application/json',
            'User-Agent': 'MinecraftServerPanel/1.0'
          },
          timeout: 10000
        });
        
        const fileInfo = fileInfoResponse.data.data;
        fileName = fileInfo.fileName || fileName;
        
        // Get mod name for direct link
        const modResponse = await axios.get(`https://api.curseforge.com/v1/mods/${worldId}`, {
          headers: {
            'x-api-key': apiKey,
            'Accept': 'application/json',
            'User-Agent': 'MinecraftServerPanel/1.0'
          },
          timeout: 10000
        });
        
        const modData = modResponse.data.data;
        curseForgeUrl = modData.links?.websiteUrl || `https://www.curseforge.com/minecraft/worlds`;
        
      } catch (apiError) {
        console.log(`[World Download] Could not fetch file info: ${apiError.message}`);
      }
      
      // Return user-friendly message about CurseForge policy
      return res.json({
        success: false,
        error: 'CurseForge Automated Downloads Not Available',
        reason: 'curseforge_policy',
        message: 'CurseForge does not allow automated downloads for worlds. Please download manually from CurseForge.',
        fileName: fileName,
        downloadLink: curseForgeUrl,
        instructions: [
          '1. Click the link above to open the world page on CurseForge',
          '2. Click the "Files" tab',
          '3. Find the latest version and click "Download"',
          '4. You can then upload the ZIP file using the Files manager'
        ]
      });
      
    } catch (err) {
      console.error('[World Download] Error:', err.message);
      return res.status(500).json({
        success: false,
        error: 'Failed to fetch world information',
        message: err.message
      });
    }
  });

  // List downloaded worlds
  app.get('/servers/:id/worlds/downloaded', requireAuth, requirePermission('worlds'), async (req, res) => {
    const serverId = req.params.id;
    
    try {
      const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
      if (!server) {
        return res.status(404).json({ error: 'Server not found' });
      }
      
      const serverDir = resolveServerPath(serverId);
      
      if (!fs.existsSync(serverDir)) {
        return res.json({ success: true, worlds: [] });
      }
      
      const files = fs.readdirSync(serverDir);
      const zipFiles = files.filter(f => f.endsWith('.zip'));
      
      const worlds = zipFiles.map(fileName => {
        const filePath = path.join(serverDir, fileName);
        const stats = fs.statSync(filePath);
        const fileSizeMB = (stats.size / (1024 * 1024)).toFixed(2);
        
        return {
          fileName: fileName,
          filePath: `servers/${serverId}/${fileName}`,
          fileSize: `${fileSizeMB} MB`,
          downloadedAt: stats.mtime
        };
      });
      
      res.json({ success: true, worlds: worlds });
      
    } catch (err) {
      console.error('Error listing downloaded worlds:', err);
      res.status(500).json({ error: 'Failed to list downloaded worlds' });
    }
  });


// ================================================
// SERVER PROPERTIES ROUTES
// ================================================

// Properties editor page
app.get('/servers/:id/properties', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!(await isAuthorized(req, serverId))) {
            return res.status(403).send('Access denied');
        }

        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) {
            return res.status(404).send('Server not found');
        }
        if (isEggOrRuntimeServer(server)) {
            return res.redirect(`/servers/${serverId}/startup?error=${encodeURIComponent('server.properties is only available for Minecraft servers')}`);
        }

        res.render('servers/properties', await getTemplateVars(req, server, {
            activePage: 'properties',
            currentPage: 'server-properties'
        }));
    } catch (err) {
        console.error('Properties page error:', err);
        res.status(500).send('Internal server error');
    }
});

// Get current properties as JSON
app.get('/servers/:id/properties/get', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!(await isAuthorized(req, serverId))) {
            return res.status(403).json({ error: 'Access denied' });
        }

        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) {
            return res.status(404).json({ error: 'Server not found' });
        }
        if (isEggOrRuntimeServer(server)) {
            return res.status(400).json({ error: 'server.properties is only available for Minecraft servers' });
        }

        // Same live source the startup editor uses. The old local read could only
        // ever invent defaults here, because this panel keeps files on the node.
        const live = await loadLiveProperties(server);
        let properties = {};
        if (live.ok) {
            for (const e of live.entries) properties[e.key] = e.boolean ? e.value === 'true' : e.value;
            return res.json({ success: true, properties, source: 'live', mtime: live.mtime });
        }

        let storedSettings = {};
        try { storedSettings = JSON.parse(server.settings || '{}'); } catch (e) { storedSettings = {}; }
        properties = storedSettings.properties || {};
        res.json({ success: true, properties, source: 'stored', reason: live.reason, warning: 'server.properties could not be read from the node, showing the last saved values' });
    } catch (err) {
        console.error('Get properties error:', err);
        res.status(500).json({ error: 'Failed to load properties' });
    }
});

// Save properties
app.post('/servers/:id/properties/save', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!(await isAuthorized(req, serverId))) {
            return res.status(403).json({ error: 'Access denied' });
        }

        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) {
            return res.status(404).json({ error: 'Server not found' });
        }

        if (isEggOrRuntimeServer(server)) {
            return res.status(400).json({ error: 'server.properties is only available for Minecraft servers' });
        }

        const { properties } = req.body;
        if (!properties || typeof properties !== 'object') {
            return res.status(400).json({ error: 'Invalid properties data' });
        }

        // Ensure server port is protected
        properties['server-port'] = server.port;


        if (server.node_id) {
            console.log(`📤 Queuing properties save command for remote node ${server.node_id}, server ${serverId}`);
            await queueNodeAction(server.node_id, serverId, 'properties-save', {
                properties: properties
            });
            return res.json({ 
                success: true, 
                message: 'Properties save queued on remote node!',
                queued: true,
                warning: 'Server port was protected and not changed'
            });
        }

        // Remote-only: the node file is the single source of truth
        return res.status(400).json({ error: 'Server has no node assigned and this panel is remote-only' });
    } catch (err) {
        console.error('Save properties error:', err);
        res.status(500).json({ error: 'Failed to save properties' });
    }
});

// Reset properties to defaults
app.post('/servers/:id/properties/reset', requireAuth, async (req, res) => {
    try {
        const serverId = req.params.id;
        if (!(await isAuthorized(req, serverId))) {
            return res.status(403).json({ error: 'Access denied' });
        }

        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) {
            return res.status(404).json({ error: 'Server not found' });
        }
        if (isEggOrRuntimeServer(server)) {
            return res.status(400).json({ error: 'server.properties is only available for Minecraft servers' });
        }

        // Get default properties and ensure correct port
        const defaultProperties = getDefaultProperties(server);
        defaultProperties['server-port'] = server.port;


        if (server.node_id) {
            console.log(`📤 Queuing properties reset command for remote node ${server.node_id}, server ${serverId}`);
            await queueNodeAction(server.node_id, serverId, 'properties-reset', {
                properties: defaultProperties
            });
            return res.json({ 
                success: true, 
                message: 'Properties reset queued on remote node!',
                queued: true
            });
        }

        // Remote-only: the node file is the single source of truth
        return res.status(400).json({ error: 'Server has no node assigned and this panel is remote-only' });
    } catch (err) {
        console.error('Reset properties error:', err);
        res.status(500).json({ error: 'Failed to reset properties' });
    }
});

// Helper function to get default server properties
function getDefaultProperties(server) {
    return {
        'server-ip': '',
        'server-port': server.port,
        'motd': server.name || 'Minecraft Server',
        'max-players': 20,
        'gamemode': 'survival',
        'difficulty': 'normal',
        'hardcore': false,
        'pvp': true,
        'allow-flight': false,
        'level-name': 'world',
        'level-seed': '',
        'level-type': 'minecraft:normal',
        'generate-structures': true,
        'spawn-animals': true,
        'spawn-monsters': true,
        'view-distance': 10,
        'simulation-distance': 10,
        'max-tick-time': 60000,
        'online-mode': true,
        'white-list': false,
        'enforce-whitelist': false,
        'spawn-protection': 16,
        'enable-command-block': false,
        'function-permission-level': 2,
        'op-permission-level': 4,
        'resource-pack': '',
        'resource-pack-sha1': ''
    };
}
 
// Socket access gate: sockets are session-authenticated (io.use above) but
// not otherwise authorized. Admit only the owner, subusers, or admins — and
// refuse non-admins entirely on expired servers (full lockout, same as HTTP).
async function socketServerAccess(socket, serverId) {
    try {
        const user = socket.request && socket.request.session && socket.request.session.user;
        if (!user) return { ok: false, error: 'Not authenticated' };
        const server = await dbGet('SELECT id, owner_id, expires_at, expiry_suspended FROM servers WHERE id = ?', [serverId]);
        if (!server) return { ok: false, error: 'Server not found' };
        if (user.role !== 'admin') {
            if (isServerExpired(server)) {
                return { ok: false, error: 'This server has expired. An administrator must renew it before you can use it again.' };
            }
            if (server.owner_id !== user.id) {
                const subuser = await dbGet('SELECT 1 AS ok FROM subusers WHERE server_id = ? AND user_id = ?', [serverId, user.id]);
                if (!subuser) return { ok: false, error: 'Access denied' };
            }
        }
        return { ok: true, server, user };
    } catch (err) {
        console.error('[socket] access check error:', err.message);
        return { ok: false, error: 'Access check failed' };
    }
}

// ================================================
// SOCKET.IO HANDLERS (enhanced with live stats)
// ================================================
io.on('connection', (socket) => {
    // Client connected - log silently unless debugging
   
    // ================================================
    // PING/PONG KEEPALIVE
    // ================================================
    
    socket.on('ping', (data) => {
        socket.emit('pong', { timestamp: Date.now() });
    });
    
    // ================================================
    // JOIN/LEAVE SERVER ROOMS
    // ================================================
    
    socket.on('join-server', async (serverId) => {
        // Generation token prevents overlapping async join requests from starting duplicate streams.
        if (!socket.consoleStreamGenerations) socket.consoleStreamGenerations = {};
        const streamGeneration = (socket.consoleStreamGenerations[serverId] || 0) + 1;
        socket.consoleStreamGenerations[serverId] = streamGeneration;
        // Replace existing per-socket streams instead of creating duplicate intervals.
        if (socket.streams && socket.streams[serverId]) {
            clearInterval(socket.streams[serverId]);
            delete socket.streams[serverId];
        }
        if (socket.consoleStreams && socket.consoleStreams[serverId]) {
            // consoleStreams stores {stop} controls, not interval ids — the old
            // loop keeps emitting (duplicate lines) unless stop() is called.
            if (typeof socket.consoleStreams[serverId].stop === 'function') {
                socket.consoleStreams[serverId].stop();
            }
            delete socket.consoleStreams[serverId];
        }
        console.log(`\n========== JOIN-SERVER HANDLER ==========`);
        console.log(`Socket ID: ${socket.id}`);
        console.log(`Server ID: ${serverId}`);
        console.log(`Current rooms BEFORE join:`, Array.from(socket.rooms));
        
        {
            const _sid = Number(serverId);
            if (!Number.isSafeInteger(_sid) || _sid < 1) {
                socket.emit('console:error', { serverId: null, message: 'Invalid server id' });
                return;
            }
            const access = await socketServerAccess(socket, _sid);
            if (!access.ok) {
                socket.emit('console:error', { serverId: _sid, message: access.error });
                return;
            }
        }
        socket.join(`server:${serverId}`);
        
        console.log(`Current rooms AFTER join:`, Array.from(socket.rooms));
        console.log(`Room successfully joined: server:${serverId}`);
        console.log(`=========================================\n`);
        
        try {
            // Get initial stats and status
            const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
            if (!server) {
                console.warn(`Server ${serverId} not found`);
                return;
            }
            
    
            if (server.node_id) {
                try {
                    await refreshRemoteServerStats(server);
                } catch (err) {
                    console.warn(`Failed to fetch remote stats for server ${serverId}:`, err.message);
                }
            }
            
            // Send initial stats immediately
            const initialStats = await getServerStats(serverId);
            const initialStatus = await getServerStatus(serverId);
            const serverStats = {
                serverId: serverId,
                serverName: server.name,
                cpu: Number(initialStats.cpu || 0),
                ram: Number(initialStats.ram || 0),  // Already in GB from getServerStats
                disk: Number(initialStats.disk || 0),
                diskUsedMB: Number(initialStats.diskUsedMB || 0),
                tps: (initialStats.tps === null || initialStats.tps === undefined) ? null : Number(initialStats.tps),
                uptime: Number(initialStats.uptime || 0),
                players: Number(initialStats.players || 0),
                status: initialStatus.status || 'offline',
                online: initialStatus.online || false,
                timestamp: Date.now()
            };
            console.log(`[INITIAL STATS] Server ${serverId}: CPU=${serverStats.cpu}%, RAM=${serverStats.ram.toFixed(2)}GB, Disk=${serverStats.disk.toFixed(2)}%, Status=${initialStatus.status}`);
            socket.emit('server-stats', serverStats);
            console.log(`📊 Sent initial stats to client`);
            
            // A newer join request may have arrived while the stats were being fetched.
            if (socket.consoleStreamGenerations[serverId] !== streamGeneration) return;

            // Live online-player list: push the current list immediately (the page
            // renders a snapshot on load) and keep it fresh while anyone watches.
            syncOnlinePlayers(server, socket)
                .catch(err => console.warn(`[player-sync] initial sync failed for server ${serverId}:`, err.message));
            ensurePlayerSync(server);

            // Start live streaming stats for this socket/server combo
            // Generate unique stream ID for this connection
            const streamId = `${socket.id}:${serverId}`;
            
            // Create streaming interval for this specific client watching this server
            const streamInterval = setInterval(async () => {
                try {
                    // Only stream if socket is still connected and in room
                    if (!socket.connected || !socket.rooms.has(`server:${serverId}`)) {
                        clearInterval(streamInterval);
                        // Stream stopped silently
                        return;
                    }
                    
                    // Get fresh stats
                    const stats = await getServerStats(serverId);
                    const status = await getServerStatus(serverId);
                    
                    // Build stats object - ensure consistent types
                    const liveStats = {
                        serverId: serverId,
                        serverName: server.name,
                        cpu: Number(stats.cpu || 0),
                        ram: Number(stats.ram || 0),  // Already in GB from getServerStats
                        disk: Number(stats.disk || 0),  // Percentage
                        diskUsedMB: Number(stats.diskUsedMB || 0),
                        tps: (stats.tps === null || stats.tps === undefined) ? null : Number(stats.tps),
                        uptime: Number(stats.uptime || 0),
                        players: Number(stats.players || 0),
                        status: status.status || 'offline',
                        online: status.online || false,
                        timestamp: Date.now()
                    };
                    
                    // Streaming stats silently - only log errors
                    
                    // Send ONLY to this specific client (not broadcast to all)
                    socket.emit('server-stats', liveStats);
                    
                } catch (err) {
                    console.error(`Stream error for ${streamId}:`, err.message);
                }
            }, 1000); // Stream every 1 second for smooth real-time updates
            
            // Store interval ID on socket so we can clean it up
            if (!socket.streams) socket.streams = {};
            socket.streams[serverId] = streamInterval;
            
            // ================================================
            // START CONSOLE LOG STREAMING (PURE LIVE, NO BUFFERING)
            // ================================================
            // CRITICAL CHANGE: Direct live streaming with NO polling delays
            // When agent emits console data → app.js receives it → immediately broadcast to browser
            // This achieves the same behavior as Start-Process terminal output
            
            if (server.node_id) {
                // REMOTE SERVER: Pull from agent's endpoint on demand, emit immediately
                // No polling interval - instead use a continuous async loop that feeds data instantly
                
                let offset = null;
                let partial = '';
                let streamSequence = 0;
                let isStreaming = false;
                
                // Live stream function - called once, loops internally
                const startLiveStream = async () => {
                    if (isStreaming) return;
                    isStreaming = true;
                    
                    while (socket.connected && socket.rooms.has(`server:${serverId}`) && isStreaming
                           && socket.consoleStreamGenerations[serverId] === streamGeneration) {
                        try {
                            const res = await remoteNodeRequest(
                                server.node_id,
                                'GET',
                                `/servers/${server.id}/console/stream?offset=${offset === null ? 'tail' : offset}`,
                                { timeoutMs: 5000 }
                            );
                            
                            if (!res || typeof res.chunk !== 'string') {
                                // No new data yet, short pause before retry
                                await new Promise(r => setTimeout(r, 100));
                                continue;
                            }
                            
                            if (res.reset) {
                                offset = Number(res.baseOffset) || 0;
                                partial = '';
                            }
                            
                            const nextOffset = Number(res.offset);
                            if (Number.isFinite(nextOffset) && nextOffset >= offset) offset = nextOffset;
                            
                            const pieces = (partial + res.chunk).split(/\r?\n/);
                            partial = pieces.pop() || '';
                            
                            // EMIT EACH LINE IMMEDIATELY - NO BUFFERING
                            for (const rawLine of pieces) {
                                if (!rawLine.trim()) continue;
                                
                                const plainLine = terminalColorParser.stripColors(rawLine);
                                const lineLevel = terminalColorParser.detectLogLevel(plainLine);

                                // Feed join/leave/list lines into the shared player tracker
                                // so the players page updates instantly, without a reload.
                                try { processLogLine(serverId, plainLine); } catch (e) {}

                                // Normalize literal/Minecraft color codes and fall back to
                                // level based ANSI colors so the console is never plain white.
                                socket.emit('console:output', {
                                    serverId: Number(serverId),
                                    sequence: ++streamSequence,
                                    message: terminalColorParser.processLine(rawLine, lineLevel),
                                    plainMessage: plainLine,
                                    level: lineLevel,
                                    source: 'process-stdout',
                                    timestamp: Date.now()
                                });
                            }
                            
                            // CRITICAL: Very short delay before next poll to keep it responsive
                            // This is faster than intervals which batch requests
                            await new Promise(r => setTimeout(r, 50));
                            
                        } catch (err) {
                            if (process.env.DEBUG_CONSOLE_STREAM === '1') {
                                console.warn(`[console-stream] server ${serverId}: ${err.message}`);
                            }
                            // Retry on error with short delay
                            await new Promise(r => setTimeout(r, 100));
                        }
                    }
                    
                    isStreaming = false;
                };
                
                // Start streaming immediately in background - don't await
                startLiveStream().catch(err => console.error(`Stream error: ${err.message}`));
                
                // Store flag so we can stop it on leave-server
                if (!socket.consoleStreams) socket.consoleStreams = {};
                socket.consoleStreams[serverId] = { 
                    stop: () => { isStreaming = false; } 
                };
                
            } else {
                // LOCAL SERVER: Watch file directly - emit immediately on new data
                const logPath = resolveServerPath(serverId) + '/logs/latest.log';
                let lastSize = 0;
                let isWatching = false;
                
                // Get initial file size
                try {
                    if (fs.existsSync(logPath)) {
                        const stat = fs.statSync(logPath);
                        lastSize = stat.size;
                    }
                } catch {}
                
                // Watch file in continuous loop - emit immediately
                const startFileWatch = async () => {
                    if (isWatching) return;
                    isWatching = true;
                    
                    while (socket.connected && socket.rooms.has(`server:${serverId}`) && isWatching
                           && socket.consoleStreamGenerations[serverId] === streamGeneration) {
                        try {
                            if (!fs.existsSync(logPath)) {
                                // Wait and retry if file doesn't exist yet
                                await new Promise(r => setTimeout(r, 100));
                                continue;
                            }
                            
                            const stat = fs.statSync(logPath);
                            if (stat.size > lastSize) {
                                // New content added - read and emit IMMEDIATELY
                                const newBytes = stat.size - lastSize;
                                const fd = fs.openSync(logPath, 'r');
                                const buffer = Buffer.alloc(newBytes);
                                fs.readSync(fd, buffer, 0, newBytes, lastSize);
                                fs.closeSync(fd);
                                
                                const newContent = buffer.toString('utf8');
                                const newLines = newContent.split('\n').filter(line => line.trim());
                                
                                // Emit each line immediately as it's read
                                for (const line of newLines) {
                                    const rawLine = line.replace(/\r$/, '');
                                    if (!rawLine.trim()) continue;
                                    
                                    const plainLine = terminalColorParser.stripColors(rawLine);
                                    const lineLevel = terminalColorParser.detectLogLevel(plainLine);

                                    try { processLogLine(serverId, plainLine); } catch (e) {}

                                    socket.emit('console:output', {
                                        serverId: Number(serverId),
                                        message: terminalColorParser.processLine(rawLine, lineLevel),
                                        plainMessage: plainLine,
                                        level: lineLevel,
                                        source: 'latest.log',
                                        timestamp: Date.now()
                                    });
                                }
                                
                                lastSize = stat.size;
                            }
                            
                            // Very short poll - 50ms keeps responsiveness high
                            await new Promise(r => setTimeout(r, 50));
                            
                        } catch (err) {
                            console.error(`File watch error: ${err.message}`);
                            // Retry with delay
                            await new Promise(r => setTimeout(r, 100));
                        }
                    }
                    
                    isWatching = false;
                };
                
                // Start watching immediately in background
                startFileWatch().catch(err => console.error(`Watch error: ${err.message}`));
                
                // Store control so we can stop it
                if (!socket.consoleStreams) socket.consoleStreams = {};
                socket.consoleStreams[serverId] = { 
                    stop: () => { isWatching = false; } 
                };
            }
            
        } catch (err) {
            console.error('join-server error:', err);
        }
    });
   
    socket.on('leave-server', (serverId) => {
        socket.leave(`server:${serverId}`);
        console.log(`🔌 Socket ${socket.id} left server ${serverId} - stopping live stats stream`);
        
        // Clean up the streaming intervals for this server
        if (socket.streams && socket.streams[serverId]) {
            clearInterval(socket.streams[serverId]);
            delete socket.streams[serverId];
            console.log(`✅ Cleaned up stats stream for server ${serverId}`);
        }
        
        // Stop console streaming loop
        if (socket.consoleStreams && socket.consoleStreams[serverId]) {
            // Call stop function if it exists, otherwise clear interval
            if (typeof socket.consoleStreams[serverId].stop === 'function') {
                socket.consoleStreams[serverId].stop();
            } else if (typeof socket.consoleStreams[serverId] === 'number') {
                clearInterval(socket.consoleStreams[serverId]);
            }
            delete socket.consoleStreams[serverId];
            console.log(`✅ Cleaned up console stream for server ${serverId}`);
        }
    });
    
    // ================================================
    // REQUEST STATS - DISABLED (Using live streaming instead)
    // ================================================
    // Old polling-based approach is replaced by per-client streaming via join-server
    // Do NOT re-enable this handler - it causes duplicate conflicting emissions
    
    // ================================================
    // CONSOLE COMMANDS
    // ================================================
    
    socket.on('console:command', async (payload = {}) => {
        const serverId = Number(payload.serverId);
        const command = typeof payload.command === 'string' ? payload.command.trim() : '';
        try {
            if (!Number.isSafeInteger(serverId) || serverId < 1) throw new Error('Invalid server id');
            if (!command || command.length > 2048 || /[\r\n\u0000]/.test(command)) {
                throw new Error('Command must be a single line of at most 2048 characters');
            }
            const access = await socketServerAccess(socket, serverId);
            if (!access.ok) throw new Error(access.error);
            const server = await dbGet('SELECT id, node_id FROM servers WHERE id = ?', [serverId]);
            if (!server || !server.node_id) throw new Error('Server not found or no node assigned');
            const result = await sendCommand(serverId, command);
            if (!result.success) throw new Error(result.response || 'Command could not be sent');

            // Do not echo commands into the console UI. The console displays only
            // lines actually written by the agent to servers/<id>/logs/latest.log.
        } catch (err) {
            console.error('Socket command error:', err);
            socket.emit('console:error', {
                serverId: serverId,
                message: 'Failed to execute command: ' + err.message
            });
        }
    });
    
    // ================================================
    // PLAYER MONITORING
    // ================================================
    
    socket.on('request:players', async (serverId) => {
        try {
            const _sid = Number(serverId);
            if (!Number.isSafeInteger(_sid) || _sid < 1) return;
            const access = await socketServerAccess(socket, _sid);
            if (!access.ok) return;
            const players = await getServerPlayers(serverId);
            socket.emit('players:update', {
                serverId: serverId,
                players: players,
                count: players.length,
                maxPlayers: 20 // Get from server config
            });
        } catch (err) {
            console.error('request:players error:', err);
        }
    });
    
    // ================================================
    // DISCONNECT
    // ================================================
    
    socket.on('disconnect', () => {
        // Client disconnected - clean up all streams
        
        // Clean up all stats streaming intervals for this socket
        if (socket.streams) {
            for (const serverId in socket.streams) {
                clearInterval(socket.streams[serverId]);
            }
            socket.streams = {};
        }
        
        // Stop all console streaming loops
        if (socket.consoleStreams) {
            for (const serverId in socket.consoleStreams) {
                const stream = socket.consoleStreams[serverId];
                // Call stop function if it exists
                if (typeof stream.stop === 'function') {
                    stream.stop();
                } else if (typeof stream === 'number') {
                    clearInterval(stream);
                }
            }
            socket.consoleStreams = {};
        }
    });
});

// ================================================
// HELPER FUNCTIONS FOR SOCKET.IO
// ================================================

// Helper function to get folder size recursively (cross-platform)
// This function calculates the actual size of all files in a folder
function getFolderSizeSync(folderPath) {
    let totalSize = 0;
    let fileCount = 0;
    let dirCount = 0;
    let errorCount = 0;
    
    try {
        if (!fs.existsSync(folderPath)) {
            console.error(`[SIZE] Folder does not exist: ${folderPath}`);
            return 0;
        }
        
        const walk = (dir, depth = 0) => {
            try {
                const files = fs.readdirSync(dir);
                
                for (const file of files) {
                    try {
                        const filePath = path.join(dir, file);
                        const stat = fs.lstatSync(filePath);
                        
                        if (stat.isDirectory()) {
                            dirCount++;
                            // Recursively walk subdirectories
                            walk(filePath, depth + 1);
                        } else if (stat.isFile()) {
                            fileCount++;
                            totalSize += stat.size;
                        }
                    } catch (err) {
                        errorCount++;
                    }
                }
            } catch (err) {
                console.error(`[SIZE] Error reading directory ${dir}:`, err.message);
            }
        };
        
        console.log(`[SIZE] Starting scan of ${folderPath}`);
        walk(folderPath);
        console.log(`[SIZE] Scan complete: ${fileCount} files, ${dirCount} dirs, ${errorCount} errors, total=${totalSize} bytes`);
        
        return Math.max(0, totalSize);
        
    } catch (err) {
        console.error(`[SIZE] CRITICAL ERROR in getFolderSizeSync for ${folderPath}:`, err.message);
        return 0;
    }
}

// Helper function to get disk space info (cross-platform)
// Uses spawnSync with an argument array (no shell), so path values can
// never be interpreted as shell syntax.
function getDiskSpaceSync(folderPath) {
    try {
        const { spawnSync } = require('child_process');
        let totalSpace = 100 * 1024 * 1024 * 1024; // Default 100GB
        let freeSpace = 50 * 1024 * 1024 * 1024;   // Default 50GB free
        const folder = String(folderPath || '');
        if (folder.includes('\0')) return { totalSpace, freeSpace };

        if (process.platform === 'win32') {
            const driveMatch = /^[A-Za-z]:/.exec(folder);
            if (driveMatch) {
                const drive = driveMatch[0];
                const result = spawnSync(
                    'wmic',
                    ['logicaldisk', 'where', `name="${drive}"`, 'get', 'size,freespace', '/value'],
                    { encoding: 'utf-8', timeout: 5000 }
                );
                const output = result && result.stdout ? String(result.stdout) : '';
                const sizeMatch = /Size=(\d+)/.exec(output);
                const freeMatch = /FreeSpace=(\d+)/.exec(output);
                if (sizeMatch && sizeMatch[1]) totalSpace = parseInt(sizeMatch[1]);
                if (freeMatch && freeMatch[1]) freeSpace = parseInt(freeMatch[1]);
            }
        } else {
            // Linux/Mac: Use df with the path as a single argument (no shell)
            const result = spawnSync('df', ['-k', folder], { encoding: 'utf-8', timeout: 5000 });
            const output = result && result.stdout ? String(result.stdout).trim() : '';
            const lines = output.split('\n').filter(Boolean);
            const parts = lines.length ? lines[lines.length - 1].split(/\s+/) : [];
            if (parts.length >= 4) {
                totalSpace = parseInt(parts[1]) * 1024; // Convert to bytes
                freeSpace = parseInt(parts[3]) * 1024;  // Convert to bytes
            }
        }

        return { totalSpace, freeSpace };
    } catch (err) {
        return { totalSpace: 100 * 1024 * 1024 * 1024, freeSpace: 50 * 1024 * 1024 * 1024 };
    }
}

async function getServerStats(serverId) {
    try {
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return { cpu: 0, ram: 0, disk: 0, tps: 0, uptime: 0, players: 0, warning: null };


        if (server.node_id) {
            try {
                // Always try to fetch fresh stats for remote nodes
                const r = await remoteNodeRequest(server.node_id, 'GET', `/servers/${server.id}/stats`, { timeoutMs: 8000 });
                if (r) {
                    // Process the remote response - parse all response fields
                    const cpu = Number(r.cpu ?? r.cpuPercent ?? r.cpu_usage ?? 0) || 0;
                    const ramGb = Number(r.ramGb ?? r.ramUsed ?? r.memoryGb ?? r.ram ?? ((Number(r.memory ?? 0) || 0) / 1024 / 1024 / 1024)) || 0;
                    const ramMax = Number(r.ramMax ?? 0) || 0;
                    const disk = Number(r.diskPercent ?? r.disk_percentage ?? r.disk ?? 0) || 0;
                    const diskUsedMB = Number(r.diskUsedMB ?? 0) || 0;
                    const players = Number(r.players ?? r.playerCount ?? r.onlinePlayers?.length ?? 0) || 0;
                    const playerList = Array.isArray(r.playerList) ? r.playerList : (Array.isArray(r.onlinePlayers) ? r.onlinePlayers : []);
                    const remoteUptime = Number(r.uptime ?? r.uptimeMs ?? 0) || 0;
                    const maxPlayers = Number(r.maxPlayers ?? 20) || 20;
                    
                    // CRITICAL FIX: Use persistent uptime tracking via remote node files
                    // The remote node persists .server.starttime file so uptime survives agent restarts
                    if (!global.localUptimeTracker) global.localUptimeTracker = {};
                    if (!global.localUptimeTracker[serverId]) {
                        global.localUptimeTracker[serverId] = {
                            startTime: null,
                            lastRemoteUptime: remoteUptime,
                            lastStatus: 'offline',
                            receivedTime: Date.now()
                        };
                    }
                    
                    const tracker = global.localUptimeTracker[serverId];
                    
                    // CRITICAL: Check actual server status
                    const serverStatus = await getServerStatus(serverId);
                    const isLive = serverStatus && (serverStatus.status === 'running' || serverStatus.status === 'starting');
                    
                    // If server is live (running or starting), use the uptime from remote node (which is persisted)
                    // The remote node already has the correct uptime calculation from persistent files
                    let uptime = 0;
                    
                    if (isLive && remoteUptime > 0) {
                        // Server is live - use the uptime from remote node
                        // This uptime comes from persistent .server.starttime file
                        uptime = remoteUptime;
                        
                        // Initialize our tracker if needed
                        if (!tracker.startTime) {
                            console.log(`✅ Server ${serverId} detected as running with uptime ${Math.floor(remoteUptime/1000)}s from remote node`);
                            tracker.startTime = Date.now() - remoteUptime; // Back-calculate start time
                            tracker.lastStatus = 'running';
                        } else if (tracker.lastStatus === 'offline') {
                            // Server was offline, now running
                            console.log(`🔄 Server ${serverId} detected as running (was offline). Using remote uptime.`);
                            tracker.startTime = Date.now() - remoteUptime;
                            tracker.lastStatus = 'running';
                        } else if (remoteUptime < (tracker.lastRemoteUptime - 10000)) {
                            // Server restarted (uptime dropped significantly)
                            console.log(`🔄 Server ${serverId} detected restart (remote uptime dropped: ${tracker.lastRemoteUptime}ms -> ${remoteUptime}ms).`);
                            tracker.startTime = Date.now() - remoteUptime;
                        }
                    } else {
                        // Server is NOT running - reset tracker and return 0 uptime
                        if (tracker.lastStatus === 'running') {
                            console.log(`⏹️ Server ${serverId} stopped. Resetting uptime to 0.`);
                        }
                        tracker.startTime = null;
                        tracker.lastStatus = 'offline';
                        uptime = 0;
                    }
                    
                    tracker.lastRemoteUptime = remoteUptime;
                    tracker.receivedTime = Date.now();
                    
                    const snapshot = {
                        cpu,
                        ram: ramGb,
                        disk,
                        diskUsedMB,  // Add actual used MB
                        tps: (r.tps === null || r.tps === undefined) ? null : Number(r.tps),
                        uptime,  // Use remote uptime which is persistent
                        uptimeSeconds: Math.floor(uptime/1000),
                        players,
                        maxPlayers,
                        playerList,
                        warning: r.warning || null,
                        ramUsed: Number(r.ramUsed ?? ramGb).toFixed(2),
                        ramMax: Number(server.ram/1024).toFixed(2),
                        diskPercentage: disk.toFixed(1)
                    };
                    
                    // Cache it
                    global.remoteServerStats = global.remoteServerStats || {};
                    global.remoteServerStats[serverId] = snapshot;
                    return snapshot;
                }
            } catch (err) {
                console.debug(`[getServerStats] Failed to fetch remote stats for server ${serverId}:`, err.message);
            }
            
            // Fallback to cached data if available
            const cached = global.remoteServerStats?.[serverId];
            if (cached) return cached;
            
            // Return empty stats if nothing is available
            return { cpu: 0, ram: 0, disk: 0, tps: 0, uptime: 0, players: 0, warning: null };
        }
        
        // Local server stats
        const serverDir = resolveServerPath(serverId);
        let cpuUsage = 0, memUsage = 0, diskUsage = 0;
        let warning = null;
        
        // Try to get CPU/RAM from process if available
        const process = global.serverProcesses && global.serverProcesses[serverId];
        if (process && process.pid) {
            try {
                const stats = await pidusage(process.pid);
                cpuUsage = stats.cpu || 0;
                memUsage = stats.memory || 0;
            } catch (err) {
                // Process might not be running, that's ok
            }
        }
        
        // Calculate disk usage - NO CACHING for live streaming (get real-time values)
        try {
            // Check if server folder exists
            if (!fs.existsSync(serverDir)) {
                console.warn(`⚠️ Server folder missing for server ${serverId}: ${serverDir}`);
                diskUsage = 0;
            } else {
                // Calculate folder size silently
                const serverFolderSizeBytes = getFolderSizeSync(serverDir);
                
                if (serverFolderSizeBytes === 0) {
                    console.warn(`⚠️ [DISK] WARNING: Server ${serverId} folder size is 0 bytes! May be empty or inaccessible`);
                }
                
                const serverFolderSizeMB = serverFolderSizeBytes / (1024 * 1024);
                // Ensure disk allocation is always valid (minimum 512 MB, default 10GB)
                const allocatedDiskMB = Math.max(512, server.disk || 10240);
                
                diskUsage = allocatedDiskMB > 0 ? (serverFolderSizeMB / allocatedDiskMB) * 100 : 0;
                diskUsage = Math.min(Math.max(diskUsage, 0), 100);
                
                // Only log disk warnings if usage is high
                if (diskUsage > 90) {
                    console.warn(`🔴 [DISK] Server ${serverId}: CRITICAL USAGE ${diskUsage.toFixed(2)}% (${serverFolderSizeMB.toFixed(2)}MB/${allocatedDiskMB}MB)`);
                }
            }
        } catch (err) {
            console.error(`[DISK ERROR] Disk calculation failed for server ${serverId}:`, err.message);
            diskUsage = 0;
        }
        
        // CHECK RESOURCE LIMITS
        const ramGB = memUsage / (1024 * 1024 * 1024);
        const allocatedRamMB = server.ram || 8192;
        const allocatedRamGB = allocatedRamMB / 1024;
        
        if (ramGB > (allocatedRamGB * 0.9)) {
            warning = `⚠️ HIGH RAM USAGE: ${ramGB.toFixed(2)}GB/${allocatedRamGB.toFixed(2)}GB (${((ramGB/allocatedRamGB)*100).toFixed(1)}%)`;
        }
        
        if (cpuUsage > 95) {
            warning = `⚠️ HIGH CPU USAGE: ${cpuUsage.toFixed(1)}%`;
        }
        
        if (diskUsage > 90) {
            warning = `⚠️ CRITICAL DISK USAGE: ${diskUsage.toFixed(1)}% - Cannot upload more files!`;
        }
        
        // Get start time - ensure consistency and persistence
        // CRITICAL: Always use the ACTUAL current start time from memory/file, not cached old values
        let startTime = serverStartTimes[serverId];
        if (!startTime) {
            startTime = loadServerStartTime(serverId);
            if (startTime) {
                serverStartTimes[serverId] = startTime; // Cache in memory
                // Start time loaded silently
            } else {
                // If no start time available, use NOW (server just started or was already running)
                startTime = serverStartTimes[serverId] = Date.now();
                console.warn(`⚠️ No start time for server ${serverId}, using current time as reference.`);
            }
        }
        
        // SANITY CHECK: If uptime is way too high (more than 90 days), it's definitely stale
        // This catches old .server.starttime files that weren't updated
        const calculatedUptime = Date.now() - startTime;
        if (calculatedUptime > 90 * 24 * 60 * 60 * 1000) {  // 90 days
            console.warn(`⚠️ STALE UPTIME DETECTED: ${calculatedUptime}ms (${Math.floor(calculatedUptime/1000/60/60/24)} days)`);
            console.warn(`⚠️ Resetting start time to NOW`);
            startTime = serverStartTimes[serverId] = Date.now();
            saveServerStartTime(serverId, startTime);
        }
        
        // Get player count from onlinePlayers array
        let players = 0;
        if (onlinePlayers[serverId] && Array.isArray(onlinePlayers[serverId])) {
            players = onlinePlayers[serverId].length;
        }
        
        // CRITICAL FIX: Only return uptime if server is actually running
        // Otherwise return 0 uptime for stopped servers
        const isRunning = await isServerRunning(serverId);
        const uptime = isRunning ? (Date.now() - startTime) : 0;
        const uptimeSeconds = isRunning ? Math.floor((Date.now() - startTime) / 1000) : 0;
        
        // Calculate diskUsedMB from the percentage
        const allocatedDiskMB = Math.max(512, server.disk || 10240);
        const diskUsedMB = (diskUsage / 100) * allocatedDiskMB;
        
        // Stats calculated silently - only log on errors or if explicitly enabled
        
        return {
            cpu: isRunning ? cpuUsage : 0,
            ram: isRunning ? (memUsage / (1024 * 1024 * 1024)) : 0, // Convert to GB
            disk: diskUsage, // Percentage 0-100 (disk stays same even if stopped)
            diskUsedMB: diskUsedMB, // Actual MB used
            tps: 20, // Default TPS
            uptime: uptime, // Time elapsed in milliseconds (ONLY if running)
            uptimeSeconds: uptimeSeconds, // For reference (ONLY if running)
            players: isRunning ? players : 0,
            warning: warning,
            ramUsed: isRunning ? ramGB.toFixed(2) : '0',
            ramMax: allocatedRamGB.toFixed(2),
            diskPercentage: diskUsage.toFixed(1)
        };
    } catch (err) {
        console.error('getServerStats error:', err);
        return { cpu: 0, ram: 0, disk: 0, tps: 0, uptime: 0, players: 0, warning: null };
    }
}

async function getServerStatus(serverId) {
    try {
        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
        if (!server) return { status: 'stopped', online: false };
        if (isServerExpired(server)) {
            return { status: 'suspended', online: false, message: 'Server is suspended (lease expired)' };
        }
        
        let isRunning = false;
        let actualStatus = 'stopped';
        
        if (server.node_id) {
            // FOR REMOTE SERVERS: Check if node is fresh (alive) first
            try {
                const node = await dbGet('SELECT * FROM nodes WHERE id = ?', [server.node_id]);
                const nodeIsFresh = node?.last_heartbeat && (Date.now() - new Date(node.last_heartbeat).getTime()) <= NODE_HEARTBEAT_TIMEOUT_MS;
                
                if (!nodeIsFresh) {
                    // Node heartbeat stale - but try ONE verification attempt before giving up
                    console.warn(`⚠️ Server ${serverId} node (${server.node_id}) heartbeat stale - attempting verification...`);
                    
                    try {
                        // Try to get fresh stats even though heartbeat is old
                        const stats = await remoteNodeRequest(server.node_id, 'GET', `/servers/${server.id}/stats`, { timeoutMs: 3000 });
                        if (stats && stats.status) {
                            actualStatus = ['running', 'starting', 'stopped'].includes(stats.status) ? stats.status : 'stopped';
                            isRunning = actualStatus === 'running';
                            console.log(`✅ Server ${serverId} verified via direct request: ${actualStatus}`);
                        } else {
                            actualStatus = 'stopped';
                            isRunning = false;
                            console.log(`❌ Server ${serverId} node not responding - marked as stopped`);
                        }
                    } catch (verifyErr) {
                        // Verification attempt failed - node is truly offline
                        actualStatus = 'stopped';
                        isRunning = false;
                        console.log(`❌ Server ${serverId} verification failed: ${verifyErr.message} - marked as stopped`);
                    }
                } else {
                    // Node is fresh - verify against live daemon stats (cached 1s daemon-side, cheap)
                    // so "starting" → "running" transitions reach the UI without waiting for a viewer join.
                    try {
                        const stats = await remoteNodeRequest(server.node_id, 'GET', `/servers/${server.id}/stats`, { timeoutMs: 3000 });
                        if (stats && stats.status) {
                            actualStatus = ['running', 'starting', 'stopped'].includes(stats.status) ? stats.status : 'stopped';
                        } else {
                            actualStatus = ['running', 'starting', 'stopped'].includes(server.status) ? server.status : 'stopped';
                        }
                    } catch (statsErr) {
                        actualStatus = ['running', 'starting', 'stopped'].includes(server.status) ? server.status : 'stopped';
                    }
                    isRunning = actualStatus === 'running';
                }
            } catch (err) {
                console.warn(`Failed to check node status for server ${serverId}:`, err.message);
                isRunning = false;
                actualStatus = 'stopped';
            }
        } else {
            // FOR LOCAL SERVERS: Use standard check
            isRunning = await isServerRunning(serverId);
            actualStatus = isRunning ? 'running' : 'stopped';
        }
        
        // CRITICAL FIX: If database status is wrong, update it
        const dbStatus = server.status || 'stopped';
        if (dbStatus !== actualStatus) {
            console.warn(`🔧 STATUS MISMATCH: DB says '${dbStatus}' but actual is '${actualStatus}' - correcting...`);
            await dbRun('UPDATE servers SET status = ? WHERE id = ?', [actualStatus, serverId]);
        }
        
        // Return consistent status: 'running' or 'stopped' (not 'online')
        return {
            status: actualStatus,
            online: isRunning,
            message: isRunning ? 'Server is running' : 'Server is offline'
        };
    } catch (err) {
        console.error('getServerStatus error:', err);
        return { status: 'stopped', online: false };
    }
}

async function getServerPlayers(serverId) {
    const server = await dbGet('SELECT * FROM servers WHERE id = ?', [serverId]);
    if (server?.node_id) return global.remoteServerStats?.[serverId]?.playerList || [];
    return onlinePlayers[serverId] || [];
}

// Remote server live-stat cache. The node agent owns the real process/filesystem; the panel only stores the latest snapshot.
global.remoteServerStats = global.remoteServerStats || {};
async function refreshRemoteServerStats(server) {
  if (!server?.node_id) return null;
  if (isServerExpired(server)) return null; // suspended: keep status, don't refresh from daemon
  try {
    const r = await remoteNodeRequest(server.node_id, 'GET', `/servers/${server.id}/stats`, { timeoutMs: 8000 });
    const cpu = Number(r.cpu ?? r.cpuPercent ?? r.cpu_usage ?? 0) || 0;
    const ramGb = Number(r.ramGb ?? r.memoryGb ?? r.ram ?? ((Number(r.memory ?? 0) || 0) / 1024 / 1024 / 1024)) || 0;
    const disk = Number(r.diskPercent ?? r.disk_percentage ?? r.disk ?? 0) || 0;
    const players = Number(r.players ?? r.playerCount ?? r.onlinePlayers?.length ?? 0) || 0;
    const playerList = Array.isArray(r.playerList) ? r.playerList : (Array.isArray(r.onlinePlayers) ? r.onlinePlayers : []);
    const uptime = Number(r.uptime ?? r.uptimeMs ?? 0) || 0;
    const maxPlayers = Number(r.maxPlayers ?? 20) || 20;
    const snapshot = { cpu, ram: ramGb, disk, tps: (r.tps === null || r.tps === undefined) ? null : Number(r.tps), uptime, uptimeSeconds: Math.floor(uptime/1000), players, maxPlayers, playerList, warning: r.warning || null, ramUsed: Number(r.ramUsed ?? ramGb).toFixed(2), ramMax: Number(server.ram/1024).toFixed(2), diskPercentage: disk.toFixed(1) };
    global.remoteServerStats[server.id] = snapshot;
    
    // Update database if status changed
    const remoteStatus = ['running', 'starting', 'stopped'].includes(r.status) ? r.status : server.status;
    if (server.status !== remoteStatus) {
      console.log(`[refreshRemoteServerStats] Status change for server ${server.id}: ${server.status} -> ${remoteStatus}`);
      await dbRun('UPDATE servers SET status=? WHERE id=? AND node_id=?', [remoteStatus, server.id, server.node_id]);
    }
    
    // *** NO BROADCAST HERE - let socket.on('join-server') streaming handle the emission ***
    // This function just fetches and caches remote stats, doesn't broadcast
    return snapshot;
  } catch (err) {
    console.error(`[remote-stats] server ${server.id}:`, err.message);
    // If we can't fetch stats from the remote daemon, mark server as offline
    if (server.status === 'running') {
      console.warn(`[remote-stats] Marking server ${server.id} as stopped due to unreachable daemon`);
      await dbRun('UPDATE servers SET status=? WHERE id=? AND node_id=?', ['stopped', server.id, server.node_id]);
    }
    return global.remoteServerStats?.[server.id] || null;
  }
}
// *** REMOVED: 5-second remote stats polling interval - now using live streaming on socket connection ***
// Remote stats will be fetched on-demand when clients connect to watch a server

// Global broadcast function for all connected clients
// *** DEPRECATED - no longer used ***
// All stats emission now happens via per-client streaming in socket.on('join-server')
function broadcastServerEvent(serverId, eventName, data) {
    io.to(`server:${serverId}`).emit(eventName, {
        ...data,
        serverId: serverId,
        timestamp: new Date()
    });
    // NO CACHING - each client gets fresh stream, no global cache
}

// *** REMOVED: 2-second interval broadcast - now using live socket.io streaming instead ***
// Stats are now calculated and sent ONLY when clients are connected and watching a server
// This eliminates the constant background calculation overhead

// *** REMOVED: 5-second player query interval - now using on-demand queries on socket connection ***
// Players will be queried when clients connect and updated via live streaming
// ================================================
// ERROR HANDLERS
// ================================================
// 404 handler
// ================================================
// Reconnect to running servers on panel startup
async function reconnectToRunningServers() {
  // Remote-only architecture: No local server processes to reconnect to
  // All servers are managed through remote nodes
  console.log('ℹ️ [Remote-Only] Skipping local server reconnection - all servers managed by remote nodes');
}

// ================================================
// MULTI-NODE SYSTEM (additive migration; existing data/features retained)
// ================================================
// crypto is imported at top of app.js
// NODE_PANEL_VERSION and panel_version are configured at the top of app.js
const NODE_HEARTBEAT_TIMEOUT_MS = Number(process.env.NODE_HEARTBEAT_TIMEOUT_MS || 90000);
const NODE_COMMAND_TIMEOUT_MS = Number(process.env.NODE_COMMAND_TIMEOUT_MS || 60000);
let localNodeId = 1;
const nodeRateState = new Map();
// All servers are now remote - no local node checking needed
function nodeTokenHash(token) { return crypto.createHash('sha256').update(String(token)).digest('hex'); }
function safeEqual(a, b) { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); }
function nodeText(v, max=120) { if (typeof v !== 'string') throw new Error('Expected text'); const s=v.trim(); if (!s || s.length>max) throw new Error(`Text must be 1-${max} characters`); return s; }
function nodeInt(v, min, max, name) { const n=Number(v); if (!Number.isSafeInteger(n)||n<min||n>max) throw new Error(`${name} must be an integer between ${min} and ${max}`); return n; }
function nodeRanges(input) {
  if (!Array.isArray(input) || !input.length || input.length>64) throw new Error('portRanges must be a non-empty array of ranges');
  const ranges=input.map(r=>({start:nodeInt(r.start,1024,65535,'range start'),end:nodeInt(r.end,1024,65535,'range end')}));
  for (const r of ranges) if(r.start>r.end) throw new Error('Range start must be <= end');
  const sorted=[...ranges].sort((a,b)=>a.start-b.start);
  for(let i=1;i<sorted.length;i++) if(sorted[i].start<=sorted[i-1].end) throw new Error('Port ranges cannot overlap');
  return sorted;
}
async function nodeMigrate() {
  // Node migration starting silently...
  
  await dbRun(`CREATE TABLE IF NOT EXISTS nodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT DEFAULT '', location TEXT DEFAULT '', country_code TEXT DEFAULT '',
    ip_address TEXT NOT NULL, ip_alias TEXT DEFAULT '', daemon_port INTEGER NOT NULL DEFAULT 8787, port_ranges TEXT NOT NULL DEFAULT '[]',
    ram_mb INTEGER NOT NULL, cpu_cores REAL NOT NULL, disk_mb INTEGER NOT NULL, token_hash TEXT NOT NULL UNIQUE,
    enabled INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'offline', last_heartbeat TEXT, daemon_version TEXT, nodejs_version TEXT,
    os_info TEXT, resources_json TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`);
  // Nodes table created or verified
  
  await dbRun(`CREATE TABLE IF NOT EXISTS node_port_allocations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, node_id INTEGER NOT NULL, port INTEGER NOT NULL, server_id INTEGER,
    protocol TEXT NOT NULL DEFAULT 'both', created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(node_id,port), FOREIGN KEY(node_id) REFERENCES nodes(id) ON DELETE CASCADE)`);
  await dbRun(`CREATE TABLE IF NOT EXISTS node_commands (
    id INTEGER PRIMARY KEY AUTOINCREMENT, node_id INTEGER NOT NULL, server_id INTEGER, action TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'queued', result_json TEXT, error TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(node_id) REFERENCES nodes(id) ON DELETE CASCADE)`);
  await dbRun(`CREATE TABLE IF NOT EXISTS node_audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT,node_id INTEGER,actor_user_id INTEGER,action TEXT NOT NULL,details TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP)`);
  await dbRun(`CREATE TABLE IF NOT EXISTS admin_audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT,actor_user_id INTEGER,actor_name TEXT,action TEXT NOT NULL,entity_type TEXT,entity_id TEXT,details TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP)`);
  await dbRun(`CREATE TABLE IF NOT EXISTS webhook_endpoints (id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,url TEXT NOT NULL,secret TEXT,events TEXT NOT NULL DEFAULT '["*"]',enabled INTEGER DEFAULT 1,last_status TEXT,last_error TEXT,last_fired_at TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP)`);
  
  // Verify & add columns for node_port_allocations (Pterodactyl-style network allocations)
  const allocCols = await dbAll('PRAGMA table_info(node_port_allocations)');
  if (!allocCols.some(c => c.name === 'ip_address')) {
    await dbRun("ALTER TABLE node_port_allocations ADD COLUMN ip_address TEXT DEFAULT ''");
  }
  if (!allocCols.some(c => c.name === 'ip_alias')) {
    await dbRun("ALTER TABLE node_port_allocations ADD COLUMN ip_alias TEXT DEFAULT ''");
  }
  if (!allocCols.some(c => c.name === 'is_primary')) {
    await dbRun("ALTER TABLE node_port_allocations ADD COLUMN is_primary INTEGER DEFAULT 0");
  }
  if (!allocCols.some(c => c.name === 'notes')) {
    await dbRun("ALTER TABLE node_port_allocations ADD COLUMN notes TEXT DEFAULT ''");
  }

  const cols=await dbAll('PRAGMA table_info(servers)');
  if(!cols.some(c=>c.name==='node_id')) await dbRun('ALTER TABLE servers ADD COLUMN node_id INTEGER');
  if(!cols.some(c=>c.name==='description')) {
    // Adding description column to servers table
    await dbRun('ALTER TABLE servers ADD COLUMN description TEXT DEFAULT ""');
  }
  if(!cols.some(c=>c.name==='allocation_limit')) {
    await dbRun('ALTER TABLE servers ADD COLUMN allocation_limit INTEGER DEFAULT 5');
  }
  await dbRun('CREATE INDEX IF NOT EXISTS idx_servers_node_id ON servers(node_id)');
  await dbRun('CREATE INDEX IF NOT EXISTS idx_node_commands_status ON node_commands(node_id,status,id)');
  await dbRun('CREATE INDEX IF NOT EXISTS idx_node_port_allocations_server ON node_port_allocations(server_id)');

  // Auto-sync primary allocations for all servers
  try {
    const allServers = await dbAll('SELECT id, port, server_ip, ip_alias, node_id FROM servers WHERE node_id IS NOT NULL');
    for (const s of allServers) {
      if (!s.port || !s.node_id) continue;
      const existingAlloc = await dbGet('SELECT * FROM node_port_allocations WHERE node_id = ? AND port = ?', [s.node_id, s.port]);
      if (!existingAlloc) {
        await dbRun(
          'INSERT INTO node_port_allocations (node_id, port, server_id, protocol, is_primary, notes, ip_address, ip_alias) VALUES (?, ?, ?, ?, 1, ?, ?, ?)',
          [s.node_id, s.port, s.id, 'both', 'Primary Allocation', s.server_ip || '', s.ip_alias || '']
        );
      } else if (existingAlloc.server_id !== s.id || existingAlloc.is_primary !== 1) {
        await dbRun(
          'UPDATE node_port_allocations SET server_id = ?, is_primary = 1, notes = COALESCE(NULLIF(notes, ""), "Primary Allocation") WHERE id = ?',
          [s.id, existingAlloc.id]
        );
      }
    }
  } catch (syncErr) {
    console.warn('[Network Migration] Sync primary allocations warning:', syncErr.message);
  }
  
  // Resource limits (ram, cpu, disk) are now stored in the database directly.
  // No .ram_mb/.disk_mb files are created.
  
  // Add missing columns to nodes table if they don't exist
  const nodeCols=await dbAll('PRAGMA table_info(nodes)');
  // Migration columns checked silently
  
  try {
    if(!nodeCols.some(c=>c.name==='token')) {
      // Token column added
      await dbRun('ALTER TABLE nodes ADD COLUMN token TEXT');
    }
    if(!nodeCols.some(c=>c.name==='description')) {
      // Description column added
      await dbRun('ALTER TABLE nodes ADD COLUMN description TEXT DEFAULT ""');
    }
    if(!nodeCols.some(c=>c.name==='location')) {
      // Location column added
      await dbRun('ALTER TABLE nodes ADD COLUMN location TEXT DEFAULT ""');
    }
    if(!nodeCols.some(c=>c.name==='country_code')) {
      // Country code column added
      await dbRun('ALTER TABLE nodes ADD COLUMN country_code TEXT DEFAULT ""');
    }
    if(!nodeCols.some(c=>c.name==='ip_alias')) {
      // IP alias column added
      await dbRun('ALTER TABLE nodes ADD COLUMN ip_alias TEXT DEFAULT ""');
    }
    if(!nodeCols.some(c=>c.name==='daemon_version')) {
      // Daemon version column added
      await dbRun('ALTER TABLE nodes ADD COLUMN daemon_version TEXT');
    }
    if(!nodeCols.some(c=>c.name==='nodejs_version')) {
      // Node.js version column added
      await dbRun('ALTER TABLE nodes ADD COLUMN nodejs_version TEXT');
    }
    if(!nodeCols.some(c=>c.name==='os_info')) {
      // OS info column added
      await dbRun('ALTER TABLE nodes ADD COLUMN os_info TEXT');
    }
    if(!nodeCols.some(c=>c.name==='resources_json')) {
      // Resources JSON column added
      await dbRun('ALTER TABLE nodes ADD COLUMN resources_json TEXT');
    }
    // All nodes table columns verified

  } catch (err) {
    console.error(`❌ [Migration] Error adding columns to nodes table:`, err.message);
    throw err;
  }
}
async function getNodeRecord(nodeId) {
  const node = await dbGet('SELECT * FROM nodes WHERE id=?', [Number(nodeId)]);
  if (!node) throw new Error('Node not found');
  if (!node.enabled) throw new Error('Node is disabled');
  return node;
}
function nodeIsFresh(node) {
  if (!node?.last_heartbeat) return false;
  const ts = Date.parse(node.last_heartbeat);
  return Number.isFinite(ts) && (Date.now() - ts) <= NODE_HEARTBEAT_TIMEOUT_MS;
}
// Maps in-flight node command ids to client operation ids for live progress
const commandOpMap = new Map();
async function queueNodeAction(nodeId, serverId, action, payload = {}) {
  const node = await getNodeRecord(nodeId);
  if (!nodeIsFresh(node) || node.status !== 'online') throw new Error(`Node "${node.name}" is offline or heartbeat is stale`);
  const allowed = new Set(['create','start','stop','restart','reinstall','delete','stats','logs','player-list','player-action','plugin-list','file-list','file-read','file-write','file-delete','file-upload','file-pull','file-create','file-rename','file-zip','file-unzip','file-bulk-zip','file-extract','file-download','console-command','plugin-install','plugin-delete','plugin-upload','world-list','world-delete','world-upload','world-install','world-rename','world-switch','backup-delete','backup-create','restore-backup','server-backup-delete','properties-read','properties-save','properties-reset','update-agent','mod-list','mod-install','datapack-list','datapack-install','modpack-install','install-jar','node-exec']);
  if (!allowed.has(action)) throw new Error(`Unsupported node action: ${action}`);
  const result = await dbRun('INSERT INTO node_commands(node_id,server_id,action,payload) VALUES(?,?,?,?)',[nodeId,serverId||null,action,JSON.stringify(payload)]);
  io.to(`node:${nodeId}`).emit('node-command-queued',{id:result.lastID,serverId,action});
  return result.lastID;
}
async function getNodeCommand(commandId, nodeId = null) {
  const sql = nodeId == null ? 'SELECT * FROM node_commands WHERE id=?' : 'SELECT * FROM node_commands WHERE id=? AND node_id=?';
  const row = await dbGet(sql, nodeId == null ? [commandId] : [commandId,nodeId]);
  if (!row) return null;
  let result = null; try { result = JSON.parse(row.result_json || 'null'); } catch { result = null; }
  return { ...row, result };
}
async function waitForNodeCommand(nodeId, commandId, timeoutMs = NODE_COMMAND_TIMEOUT_MS) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const cmd = await getNodeCommand(commandId,nodeId);
    if (!cmd) throw new Error('Remote command disappeared');
    if (cmd.status === 'completed') return cmd;
    if (cmd.status === 'failed') throw new Error(cmd.error || `Remote ${cmd.action} failed`);
    await new Promise(resolve => setTimeout(resolve,500));
  }
  throw new Error(`Remote command timed out after ${Math.round(timeoutMs/1000)} seconds`);
}
async function remoteNodeRequest(nodeId, method, route, options = {}) {
  const node = await getNodeRecord(nodeId);
  if (!nodeIsFresh(node)) throw new Error(`Node "${node.name}" is offline or heartbeat is stale`);
  if (!node.token) throw new Error('Remote node token is not configured. Reset the node token and install the new agent configuration.');
  const timeoutMs = Number(options.timeoutMs || 15000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const target = `http://${node.ip_address}:${node.daemon_port}${route.startsWith('/') ? route : `/${route}`}`;
    const headers = {'Accept':'application/json, text/plain, */*','User-Agent':`MinecraftPanel/${NODE_PANEL_VERSION}`,'Authorization':`Bearer ${node.token}`,'x-daemon-token':node.token,...(options.headers||{})};
    const response = await fetch(target,{method,headers,body:options.body,signal:controller.signal});
    const text = await response.text(); let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!response.ok) { const err = new Error(data?.error || data?.message || `Remote node returned HTTP ${response.status}`); err.status=response.status; err.data=data; throw err; }
    return data;
  } catch (err) { if (err.name === 'AbortError') throw new Error(`Remote node request timed out after ${Math.round(timeoutMs/1000)} seconds`); throw err; }
  finally { clearTimeout(timer); }
}
function normalizeRemoteFiles(data,currentPath='/') {
  const raw = Array.isArray(data) ? data : (data?.files || data?.entries || data?.items || data?.data || []);
  if (!Array.isArray(raw)) return [];
  return raw.map(item => { const name=String(item.name||item.filename||item.fileName||path.basename(item.path||'')); const isDirectory=Boolean(item.isDirectory ?? item.directory ?? item.is_dir ?? item.type==='directory'); const itemPath=item.path || `${currentPath==='/'?'':currentPath}/${name}`; return {name,path:itemPath.startsWith('/')?itemPath:`/${itemPath}`,isDirectory,size:isDirectory?'-':(item.sizeFormatted||item.size||'0 Bytes'),modified:item.modified||item.modifiedAt||item.mtime||item.updatedAt||null}; }).filter(item=>item.name&&item.name!=='.'&&item.name!=='..');
}
async function remoteCommand(nodeId,serverId,action,payload={},timeoutMs=NODE_COMMAND_TIMEOUT_MS) { const commandId=await queueNodeAction(nodeId,serverId,action,payload); return waitForNodeCommand(nodeId,commandId,timeoutMs); }
function extractRemoteFileContent(result) { const value=result?.content ?? result?.text ?? result?.data?.content ?? result?.data?.text ?? result?.file?.content; return typeof value==='string'?value:''; }
function extractRemoteDownload(result) { const base64=result?.base64 ?? result?.fileData ?? result?.data?.base64 ?? result?.data?.fileData; if(!base64||typeof base64!=='string') return null; return Buffer.from(base64,'base64'); }
function requireNodeAgent(req, res, next) {
  const auth = String(req.headers.authorization || '');
  const bearer = auth.match(/^Bearer\s+(.+)$/i)?.[1];
  const supplied = bearer || req.headers['x-daemon-token'];
  if (!supplied) return res.status(401).json({ error: 'Bearer token required' });
  const nodeId = parseInt(req.params.nodeId, 10);
  if (!Number.isInteger(nodeId) || nodeId <= 0) {
    return res.status(400).json({ error: 'Invalid nodeId' });
  }
  dbGet('SELECT * FROM nodes WHERE id = ? AND enabled = 1', [nodeId]).then(node => {
    if (!node || !node.token_hash) return res.status(401).json({ error: 'Invalid node credentials' });
    const suppliedHash = nodeTokenHash(supplied);
    const hashSuppliedBuf = Buffer.from(suppliedHash);
    const hashExpectedBuf = Buffer.from(node.token_hash);
    if (hashSuppliedBuf.length !== hashExpectedBuf.length || !crypto.timingSafeEqual(hashSuppliedBuf, hashExpectedBuf)) {
      return res.status(401).json({ error: 'Invalid node credentials' });
    }
    req.node = node;
    next();
  }).catch(err => {
    console.error('[nodes] auth failure', err);
    res.status(500).json({ error: 'Authentication error' });
  });
}

function nodeError(res,err,status=400) { console.error('[multi-node]',err); return res.status(status).json({error:err.message||'Request failed'}); }

// Admin node CRUD. Token is displayed only once at creation; only its SHA-256 hash is stored.
app.get('/api/nodes', async (req,res)=>{ 
    console.log('[API] GET /api/nodes called');
    try { 
        // Check authentication
        if (!req.session?.user) {
            console.log('[API] Not authenticated');
            return res.status(401).json({ error: 'Not authenticated' });
        }
        
        if (req.session.user.role !== 'admin') {
            console.log('[API] Not admin:', req.session.user.username);
            return res.status(403).json({ error: 'Admin required' });
        }
        
        const rows=await dbAll(`SELECT id,name,description,location,country_code,ip_address,ip_alias,daemon_port,port_ranges,ram_mb,cpu_cores,disk_mb,enabled,status,last_heartbeat,daemon_version,nodejs_version,os_info,resources_json,created_at,updated_at FROM nodes ORDER BY id`); 
        
        // Get server count for each node and recalculate status
        const nodesWithCounts = await Promise.all(rows.map(async (n) => {
            const serverCount = await dbGet(`SELECT COUNT(*) as count FROM servers WHERE node_id = ?`, [n.id]);
            // Recalculate status based on last_heartbeat
            const now = Date.now();
            const lastHeartbeat = n.last_heartbeat ? new Date(n.last_heartbeat).getTime() : null;
            const elapsed = lastHeartbeat ? now - lastHeartbeat : Infinity;
            const stale = !lastHeartbeat || elapsed > NODE_HEARTBEAT_TIMEOUT_MS;
            
            // Debug logging
            if (n.name === 'Local Node') {
                console.log(`[API] Local Node check: last_heartbeat="${n.last_heartbeat}", elapsed=${elapsed}ms, stale=${stale}, timeout=${NODE_HEARTBEAT_TIMEOUT_MS}ms`);
            }
            
            const actualStatus = stale ? 'offline' : 'online';
            return {
                ...n,
                status: actualStatus,
                server_count: serverCount?.count || 0,
                port_ranges: JSON.parse(n.port_ranges||'[]'),
                resources: JSON.parse(n.resources_json||'null')
            };
        }));
        
        res.json({nodes: nodesWithCounts}); 
    } catch(e){
        console.error('[API] Error in /api/nodes:', e);
        res.status(500).json({error: e.message});
    } 
});
app.post('/api/nodes', requireAdmin, async (req,res)=>{ try {
 const b=req.body||{}, name=nodeText(b.name,80), ip=nodeText(b.ipAddress||b.ip_address,253);
 if(net.isIP(ip)!==4 && net.isIP(ip)!==6 && !/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(ip)) throw new Error('Invalid IP address or hostname');
 const ranges=nodeRanges(b.portRanges||[{start:25565,end:25665}]); const cpuCores=Number(b.cpuCores||b.cpu_cores); if(Number.isFinite(cpuCores)&&(cpuCores<=0||cpuCores>4096)) throw new Error('cpuCores must be > 0 and <= 4096'); const token=crypto.randomBytes(32).toString('base64url');
 // Properly handle ramMb and diskMb with defaults
 const ramMb = (b.ramMb || b.ram_mb) ? nodeInt(b.ramMb||b.ram_mb,128,1048576,'ramMb') : 8192; // Default 8GB
 const diskMb = (b.diskMb || b.disk_mb) ? nodeInt(b.diskMb||b.disk_mb,256,104857600,'diskMb') : 102400; // Default 100GB
 const result=await dbRun(`INSERT INTO nodes(name,description,location,country_code,ip_address,ip_alias,daemon_port,port_ranges,ram_mb,cpu_cores,disk_mb,token_hash,token) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,[name,String(b.description||'').slice(0,1000),String(b.location||'').slice(0,120),String(b.countryCode||b.country_code||'').toUpperCase().slice(0,2),ip,String(b.ipAlias||b.ip_alias||'').slice(0,253),nodeInt(b.daemonPort||8787,1,65535,'daemonPort'),JSON.stringify(ranges),ramMb,Number.isFinite(cpuCores)?cpuCores:1,diskMb,nodeTokenHash(token),token]);
 await dbRun('INSERT INTO node_audit_log(node_id,actor_user_id,action,details) VALUES(?,?,?,?)',[result.lastID,req.session.user.id,'node.create',JSON.stringify({name,ip})]);
 res.status(201).json({node:await dbGet('SELECT id,name,ip_address,daemon_port FROM nodes WHERE id=?',[result.lastID]),token,warning:'Save this token now. It cannot be retrieved later.'});
 } catch(e){nodeError(res,e,/UNIQUE/.test(e.message)?409:400);} });
app.get('/api/nodes/:id', requireAdmin, async(req,res)=>{ try { const n=await dbGet('SELECT * FROM nodes WHERE id=?',[nodeInt(req.params.id,1,2147483647,'id')]); if(!n)return res.status(404).json({error:'Node not found'}); 
    
    // Recalculate status based on last_heartbeat (same as in /api/nodes list endpoint)
    const now = Date.now();
    const lastHeartbeat = n.last_heartbeat ? new Date(n.last_heartbeat).getTime() : null;
    const elapsed = lastHeartbeat ? now - lastHeartbeat : Infinity;
    const stale = !lastHeartbeat || elapsed > NODE_HEARTBEAT_TIMEOUT_MS;
    const actualStatus = stale ? 'offline' : 'online';
    
    const ports=await dbAll('SELECT port,server_id,protocol FROM node_port_allocations WHERE node_id=? ORDER BY port',[n.id]); 
    const servers=await dbAll('SELECT id,name,ram,cpu,disk,port,status,server_type,version FROM servers WHERE node_id=? ORDER BY id',[n.id]); 
    res.json({node:{...n,status:actualStatus,token_hash:undefined,token:undefined,port_ranges:JSON.parse(n.port_ranges||'[]'),resources:JSON.parse(n.resources_json||'null')},ports,servers,availablePorts:await getNodeAvailablePorts(n.id)}); }catch(e){nodeError(res,e,500);} });
app.patch('/api/nodes/:id', requireAdmin, async(req,res)=>{ 
  try { 
    const id=nodeInt(req.params.id,1,2147483647,'id');
    const old=await dbGet('SELECT * FROM nodes WHERE id=?',[id]); 
    if(!old)return res.status(404).json({error:'Node not found'}); 
    
    // First, ensure all required columns exist
    const cols = await dbAll('PRAGMA table_info(nodes)');
    const colNames = cols.map(c => c.name);
    const requiredCols = ['description', 'location', 'country_code', 'ip_alias', 'daemon_version', 'nodejs_version', 'os_info', 'resources_json'];
    
    for (const col of requiredCols) {
      if (!colNames.includes(col)) {
        console.log(`[PATCH /api/nodes] Adding missing column: ${col}`);
        try {
          if (col === 'daemon_version' || col === 'nodejs_version' || col === 'os_info' || col === 'resources_json') {
            await dbRun(`ALTER TABLE nodes ADD COLUMN ${col} TEXT`);
          } else {
            await dbRun(`ALTER TABLE nodes ADD COLUMN ${col} TEXT DEFAULT ""`);
          }
        } catch (altErr) {
          console.error(`Failed to add column ${col}:`, altErr.message);
        }
      }
    }
    
    const b=req.body||{}; 
    const fields={
      name:b.name===undefined?old.name:nodeText(b.name,80),
      description:b.description===undefined?(old.description||''):String(b.description).slice(0,1000),
      location:b.location===undefined?(old.location||''):String(b.location).slice(0,120),
      country_code:b.countryCode===undefined?(b.country_code===undefined?(old.country_code||''):String(b.country_code).toUpperCase().slice(0,2)):String(b.countryCode||'').toUpperCase().slice(0,2),
      ip_address:b.ipAddress||b.ip_address||old.ip_address,
      ip_alias:b.ipAlias===undefined?(old.ip_alias||''):String(b.ipAlias).slice(0,120),
      daemon_port:b.daemonPort||b.daemon_port||old.daemon_port||8787,
      port_ranges:JSON.stringify(nodeRanges(b.portRanges||b.port_ranges||[])),
      ram_mb:b.ramMb||b.ram_mb?nodeInt(b.ramMb||b.ram_mb,128,1048576,'ramMb'):old.ram_mb,
      cpu_cores:b.cpuCores||b.cpu_cores?Number(b.cpuCores||b.cpu_cores):old.cpu_cores,
      disk_mb:b.diskMb||b.disk_mb?nodeInt(b.diskMb||b.disk_mb,256,104857600,'diskMb'):old.disk_mb
    };
    if(net.isIP(fields.ip_address)!==4 && net.isIP(fields.ip_address)!==6 && !/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(fields.ip_address)) throw new Error('Invalid IP address or hostname');
    if(fields.ram_mb&&(!Number.isFinite(fields.ram_mb)||fields.ram_mb<=0||fields.ram_mb>1073741824)) throw new Error('ramMb must be > 0');
    if(fields.cpu_cores&&(!Number.isFinite(fields.cpu_cores)||fields.cpu_cores<=0||fields.cpu_cores>4096))throw new Error('Invalid cpuCores'); 
    
    await dbRun(`UPDATE nodes SET name=?,description=?,location=?,country_code=?,ip_address=?,ip_alias=?,daemon_port=?,port_ranges=?,ram_mb=?,cpu_cores=?,disk_mb=?,enabled=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`,[fields.name,fields.description,fields.location,fields.country_code,fields.ip_address,fields.ip_alias,fields.daemon_port,fields.port_ranges,fields.ram_mb,fields.cpu_cores,fields.disk_mb,b.enabled===undefined?old.enabled:b.enabled?1:0,id]);
    
    res.json({ok:true,node:await dbGet('SELECT id,name,ip_address,daemon_port FROM nodes WHERE id=?',[id])});
  }catch(e){nodeError(res,e);} 
});

app.delete('/api/nodes/:id', requireAdmin, async(req,res)=>{ try {const id=nodeInt(req.params.id,1,2147483647,'id'); const n=await dbGet('SELECT id FROM nodes WHERE id=?',[id]);if(!n)return res.status(404).json({error:'Node not found'});const used=await dbGet('SELECT COUNT(*) AS n FROM servers WHERE node_id=?',[id]);if(used.n) return res.status(409).json({error:'Node still has servers; migrate or delete them first'});await dbRun('DELETE FROM nodes WHERE id=?',[id]);await dbRun('INSERT INTO node_audit_log(actor_user_id,action,details) VALUES(?,?,?)',[req.session.user.id,'node.delete',JSON.stringify({id})]);res.json({ok:true});}catch(e){nodeError(res,e);} });

// Reset/Regenerate node token
app.post('/api/nodes/:id/reset-token', requireAdmin, async(req,res)=>{ 
  try {
    const id=nodeInt(req.params.id,1,2147483647,'id');
    const node=await dbGet('SELECT id FROM nodes WHERE id=?',[id]);
    if(!node)return res.status(404).json({error:'Node not found'});
    
    const token=crypto.randomBytes(32).toString('base64url');
    const tokenHash=crypto.createHash('sha256').update(token).digest('hex');
    
    await dbRun('UPDATE nodes SET token_hash=?,token=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',[tokenHash,token,id]);
    await dbRun('INSERT INTO node_audit_log(node_id,actor_user_id,action,details) VALUES(?,?,?,?)',[id,req.session.user.id,'node.token_reset',JSON.stringify({timestamp:new Date().toISOString()})]);
    
    res.json({ok:true,token,warning:'Save this token now. It cannot be retrieved later.'});
  }catch(e){nodeError(res,e);}
});
async function getNodeAvailablePorts(nodeId){const n=await dbGet('SELECT port_ranges FROM nodes WHERE id=?',[nodeId]);if(!n)return [];const used=new Set((await dbAll('SELECT port FROM node_port_allocations WHERE node_id=? AND server_id IS NOT NULL',[nodeId])).map(x=>x.port));const out=[];for(const r of JSON.parse(n.port_ranges||'[]'))for(let p=r.start;p<=r.end&&out.length<5000;p++)if(!used.has(p))out.push(p);return out;}
app.get('/api/nodes/:id/ports',requireAdmin,async(req,res)=>{try{const id=nodeInt(req.params.id,1,2147483647,'id');const node=await dbGet('SELECT id FROM nodes WHERE id=?',[id]);if(!node)return res.status(404).json({error:'Node not found'});res.json({available:await getNodeAvailablePorts(id),allocated:await dbAll('SELECT port,server_id,protocol FROM node_port_allocations WHERE node_id=? ORDER BY port',[id])});}catch(e){nodeError(res,e,500);}});
// Agent-only endpoints: agents make outbound HTTPS requests to the panel; no inbound agent port is required.
// Throttle node_metrics to at most one row per node per minute; heartbeats
// arrive every ~20s and long-term graphs only need minute granularity.
const lastMetricBucketByNode = new Map();

app.post('/api/nodes/:nodeId/heartbeat',requireNodeAgent,async(req,res)=>{
  try{
    const b=req.body||{};
    const now = new Date().toISOString();
    // New agents nest the full resource snapshot under `resources`; older
    // agents sent {cpu: cores, memory:{totalMb}, disk:{totalMb}} flat. Store
    // it under that one key so consumers have a single shape to read.
    const resources = (b.resources && typeof b.resources === 'object')
      ? b.resources
      : { cpu: b.cpu ?? null, memory: b.memory ?? null, disk: b.disk ?? null, uptime: b.uptime ?? null };
    await dbRun(`UPDATE nodes SET status='online', last_heartbeat=?, daemon_version=?, nodejs_version=?, os_info=?, resources_json=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`,
      [now, String(b.daemonVersion||'unknown').slice(0,80), String(b.nodeVersion||'unknown').slice(0,80), String(b.os||'unknown').slice(0,300), JSON.stringify(resources), req.node.id]
    );
    try {
      const bucket = Math.floor(Date.now() / 60000);
      if (lastMetricBucketByNode.get(req.node.id) !== bucket) {
        lastMetricBucketByNode.set(req.node.id, bucket);
        const num = (v) => (v == null ? null : Number(v));
        const r = resources || {};
        await dbRun(
          `INSERT INTO node_metrics (node_id, cpu_percent, memory_percent, disk_percent, load_avg_1m, memory_used_bytes, memory_total_bytes, disk_used_bytes, disk_total_bytes, uptime_sec)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [req.node.id,
           num(r.cpu && typeof r.cpu === 'object' ? r.cpu.percent : null),
           num(r.memory && typeof r.memory === 'object' ? r.memory.percent : null),
           num(r.disk && typeof r.disk === 'object' ? r.disk.percent : null),
           num(r.cpu && r.cpu.loadAvg ? r.cpu.loadAvg.last1m : null),
           num(r.memory && typeof r.memory === 'object' ? r.memory.usedBytes : null),
           num(r.memory && typeof r.memory === 'object' ? r.memory.totalBytes : null),
           num(r.disk && typeof r.disk === 'object' ? r.disk.usedBytes : null),
           num(r.disk && typeof r.disk === 'object' ? r.disk.totalBytes : null),
           num(r.uptime != null ? r.uptime : b.uptime)]
        );
        await dbRun(`DELETE FROM node_metrics WHERE created_at < datetime('now', '-30 days')`);
      }
    } catch (metricErr) {
      console.error('[metrics] failed to record node metric:', metricErr.message);
    }
    io.to(`node:${req.node.id}`).emit('node-status',{nodeId:req.node.id,status:'online',resources:b});
    res.json({ok:true,panelVersion:NODE_PANEL_VERSION,expectedAgentVersion:EXPECTED_AGENT_VERSION,serverTime:new Date().toISOString()});
  }catch(e){nodeError(res,e,500);}
});
app.get('/api/nodes/:nodeId/commands/next',requireNodeAgent,async(req,res)=>{try{const cmd=await dbGet("SELECT * FROM node_commands WHERE node_id=? AND status='queued' ORDER BY id LIMIT 1",[req.node.id]);if(!cmd)return res.json({command:null});await dbRun("UPDATE node_commands SET status='running',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='queued'",[cmd.id]);res.json({command:{id:cmd.id,serverId:cmd.server_id,action:cmd.action,payload:JSON.parse(cmd.payload||'{}')}});}catch(e){nodeError(res,e,500);}});
app.post('/api/nodes/:nodeId/commands/:commandId/result',requireNodeAgent,async(req,res)=>{try{const id=nodeInt(req.params.commandId,1,2147483647,'commandId'),cmd=await dbGet('SELECT * FROM node_commands WHERE id=? AND node_id=?',[id,req.node.id]);if(!cmd)return res.status(404).json({error:'Command not found'});const ok=!!req.body?.ok;await dbRun('UPDATE node_commands SET status=?,result_json=?,error=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',[ok?'completed':'failed',JSON.stringify(req.body?.result||{}),ok?null:String(req.body?.error||'Remote action failed').slice(0,1000),id]);if(cmd.server_id&&['start','stop','restart'].includes(cmd.action)){
  // On start/restart success the JVM is only spawned, not booted — mark 'starting'
  // and let the status sync (daemon port check) promote it to 'running' when ready.
  let status = ok ? (cmd.action === 'stop' ? 'stopped' : 'starting') : (cmd.action === 'stop' ? 'running' : 'stopped');
  try {
    const _srv = await dbGet('SELECT expires_at, expiry_suspended FROM servers WHERE id=?', [cmd.server_id]);
    if (isServerExpired(_srv)) status = 'suspended';
  } catch (e) { console.error('[nodes] expiry check failed:', e.message); }
  await dbRun('UPDATE servers SET status=? WHERE id=? AND node_id=?',[status,cmd.server_id,req.node.id]);
  if (!ok) emitConsoleLog(cmd.server_id, `Remote ${cmd.action} failed: ${req.body && req.body.error ? String(req.body.error).slice(0, 500) : 'Remote action failed'}`, 'error');
}if(cmd.server_id&&ok&&cmd.action==='delete'){await dbRun('DELETE FROM node_port_allocations WHERE node_id=? AND server_id=?',[req.node.id,cmd.server_id]);await dbRun('DELETE FROM servers WHERE id=? AND node_id=?',[cmd.server_id,req.node.id]);}if(cmd.server_id&&ok&&cmd.action==='backup-create'){const _fn=(req.body&&req.body.result&&req.body.result.fileName)||null;if(_fn){offsiteBackupCopy(req.node.id,cmd.server_id,_fn).then(r=>{if(r&&r.ok)console.log('[backup-storage] offsite copy complete:',r.key);}).catch(err=>{console.error('[backup-storage] offsite copy failed:',err.message);logAudit(null,'backup.offsite_copy_failed','server',String(cmd.server_id),{fileName:_fn,error:String(err.message).slice(0,300)});emailAdmins(`[AegisPanel] Offsite backup copy failed — server ${cmd.server_id}`,`The offsite copy of backup "${_fn}" for server ${cmd.server_id} failed:\n\n${String(err.message).slice(0,300)}\n\nThe backup itself is still on the node; only the S3/B2 copy failed. Check Admin → Settings → System → Offsite Backup Storage, or the endpoint/credentials.`).catch(e=>console.error('[smtp] backup-failure mail failed:',e.message));});}}io.to(`node:${req.node.id}`).emit('node-command-result',{id,status:ok?'completed':'failed',serverId:cmd.server_id,action:cmd.action});res.json({ok:true});}catch(e){nodeError(res,e,500);}});
app.post('/api/nodes/:nodeId/commands/:commandId/progress',requireNodeAgent,async(req,res)=>{try{const id=nodeInt(req.params.commandId,1,2147483647,'commandId'),cmd=await dbGet('SELECT id,server_id,action FROM node_commands WHERE id=? AND node_id=?',[id,req.node.id]);if(!cmd)return res.status(404).json({error:'Command not found'});const b=req.body||{};const info=commandOpMap.get(id)||{opId:null};let percent=Number(b.percent)||0,current=Number(b.current)||0,total=Number(b.total)||0;let message=String(b.message||'').slice(0,300);if(info.bulk){percent=Math.round(((info.index+percent/100)/info.total)*100);current=info.index+1;total=info.total;message=`[${info.index+1}/${info.total}] ${info.path} — ${message}`;}if(info.opId&&percent<(info.lastPercent||0))return res.json({ok:true,dropped:'out-of-order'});if(info.opId)info.lastPercent=percent;if(cmd.server_id){io.to(`server:${cmd.server_id}`).emit('file-op-progress',{opId:info.opId||null,commandId:id,action:cmd.action,percent,current,total,message});}res.json({ok:true});}catch(e){nodeError(res,e,500);}});
app.get('/api/nodes/:nodeId/commands/:commandId',requireAdmin,async(req,res)=>{try{const c=await dbGet('SELECT id,node_id,server_id,action,status,result_json,error,created_at,updated_at FROM node_commands WHERE id=? AND node_id=?',[nodeInt(req.params.commandId,1,2147483647,'commandId'),nodeInt(req.params.nodeId,1,2147483647,'nodeId')]);if(!c)return res.status(404).json({error:'Command not found'});res.json({...c,result:JSON.parse(c.result_json||'null')});}catch(e){nodeError(res,e,500);}});
app.post('/api/nodes/:id/servers',requireAdmin,async(req,res)=>{try{const nodeId=nodeInt(req.params.id,1,2147483647,'nodeId'),b=req.body||{},node=await dbGet('SELECT * FROM nodes WHERE id=? AND enabled=1',[nodeId]);if(!node)return res.status(404).json({error:'Node not found or disabled'});const ram=nodeInt(b.ram,128,node.ram_mb,'ram'),cpu=Number(b.cpu||1),disk=nodeInt(b.disk||1024,256,node.disk_mb,'disk');if(!Number.isFinite(cpu)||cpu<=0||cpu>node.cpu_cores)throw new Error('CPU request exceeds node capacity');const used=await dbGet('SELECT COALESCE(SUM(ram),0) ram,COALESCE(SUM(cpu),0) cpu,COALESCE(SUM(disk),0) disk FROM servers WHERE node_id=?',[nodeId]);if(used.ram+ram>node.ram_mb||used.cpu+cpu>node.cpu_cores||used.disk+disk>node.disk_mb) return res.status(409).json({error:'Insufficient node resources'});const ports=await getNodeAvailablePorts(nodeId);const requested=b.port===undefined?ports[0]:nodeInt(b.port,1024,65535,'port');if(!ports.includes(requested))return res.status(409).json({error:'Port is outside node ranges or already allocated'});const name=nodeText(b.name||`Server-${Date.now()}`,100),ownerId=nodeInt(b.ownerId||req.session.user.id,1,2147483647,'ownerId');const owner=await dbGet('SELECT id FROM users WHERE id=?',[ownerId]);if(!owner)throw new Error('Owner user not found');const ins=await dbRun(`INSERT INTO servers(name,owner_id,ram,cpu,disk,port,server_ip,ip_alias,status,version,server_type,node_id,settings) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,[name,ownerId,ram,cpu,disk,requested,node.ip_address,node.ip_alias||null,'stopped',String(b.version||'latest').slice(0,40),String(b.serverType||'paper').slice(0,30),nodeId,JSON.stringify({remote:true})]);const chosenProto = ['tcp', 'udp', 'both'].includes(String(b.protocol).toLowerCase()) ? String(b.protocol).toLowerCase() : 'both';
await dbRun('INSERT INTO node_port_allocations(node_id,port,server_id,protocol,is_primary,notes,ip_address,ip_alias) VALUES(?,?,?,?,1,?,?,?)',[nodeId,requested,ins.lastID,chosenProto,'Primary Allocation',node.ip_address,node.ip_alias||'']);const commandId=await queueNodeAction(nodeId,ins.lastID,'create',{name,ram,cpu,disk,port:requested,serverType:String(b.serverType||'paper'),version:String(b.version||'latest'),serverPath:String(ins.lastID)});res.status(202).json({serverId:ins.lastID,nodeId,port:requested,commandId,status:'queued'});}catch(e){nodeError(res,e,/UNIQUE/.test(e.message)?409:400);}});
app.post('/api/nodes/:nodeId/servers/:serverId/actions/:action',requireAdmin,async(req,res)=>{try{const nodeId=nodeInt(req.params.nodeId,1,2147483647,'nodeId'),serverId=nodeInt(req.params.serverId,1,2147483647,'serverId'),action=req.params.action;const s=await dbGet('SELECT * FROM servers WHERE id=? AND node_id=?',[serverId,nodeId]);if(!s)return res.status(404).json({error:'Remote server not found'});const payload={};const _apiEgg=parseEggSpec(s);if(_apiEgg&&['start','stop','restart','reinstall','delete'].includes(action))payload.egg=_apiEgg;if(action==='reinstall'){payload.serverType=String(req.body?.serverType||s.server_type);payload.version=String(req.body?.version||s.version);payload.ram=s.ram;payload.cpu=s.cpu;payload.disk=s.disk;payload.port=s.port;}if(action.startsWith('file-')){payload.path=String(req.body?.path||'');if(action==='file-write')payload.content=String(req.body?.content||'');}const commandId=await queueNodeAction(nodeId,serverId,action,payload);res.status(202).json({commandId,status:'queued'});}catch(e){nodeError(res,e);}});
app.get('/api/nodes/:id/status',requireAdmin,async(req,res)=>{try{const id=nodeInt(req.params.id,1,2147483647,'id'),n=await dbGet('SELECT id,status,last_heartbeat,daemon_version,nodejs_version,os_info,resources_json,ram_mb,cpu_cores,disk_mb FROM nodes WHERE id=?',[id]);if(!n)return res.status(404).json({error:'Node not found'});const stale=!n.last_heartbeat||Date.now()-Date.parse(n.last_heartbeat)>NODE_HEARTBEAT_TIMEOUT_MS;res.json({nodeId:id,status:stale?'offline':n.status,lastHeartbeat:n.last_heartbeat,daemonVersion:n.daemon_version,nodeVersion:n.nodejs_version,panelVersion:NODE_PANEL_VERSION,os:n.os_info,resources:JSON.parse(n.resources_json||'null'),limits:{ramMb:n.ram_mb,cpuCores:n.cpu_cores,diskMb:n.disk_mb}});}catch(e){nodeError(res,e,500);}});

// Get live node health status from daemon (proxied through panel to avoid CORS issues)
app.get('/api/nodes/:id/health', requireAdmin, async (req, res) => {
    try {
        const nodeId = nodeInt(req.params.id, 1, 2147483647, 'id');
        const node = await dbGet('SELECT id, ip_address, daemon_port, token FROM nodes WHERE id=?', [nodeId]);

        if (!node) {
            return res.status(404).json({ error: 'Node not found' });
        }

        // The daemon only releases system details to a caller presenting the node
        // token; unauthenticated /health replies with a bare liveness signal.
        try {
            const healthRes = await axios.get(`http://${node.ip_address}:${node.daemon_port}/health`, {
                timeout: 5000,
                headers: {
                    'x-daemon-token': node.token,
                    Authorization: `Bearer ${node.token}`
                }
            });

            const data = (healthRes && healthRes.data) || {};
            if (!data.resources) {
                return res.json({
                    ok: false,
                    reason: 'daemon_no_metrics',
                    nodeId: node.id,
                    timestamp: new Date().toISOString()
                });
            }
            return res.json(data);
        } catch (daemonErr) {
            // Report the outage instead of guessing values for the tiles
            console.log(`[health] Daemon unreachable for node ${nodeId}: ${daemonErr.message}`);
            return res.json({
                ok: false,
                reason: 'daemon_unreachable',
                nodeId: node.id,
                timestamp: new Date().toISOString()
            });
        }
    } catch (err) {
        console.error('[health] Error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});


// Remote-only architecture: no local node heartbeat needed
// All servers are managed through remote nodes only
nodeMigrate().then(async () => {
  // Node schema ready - silently continue
  console.log('✅ Remote-only architecture initialized - all servers will be managed through remote nodes');
}).catch(e => {
  console.error('[nodes] migration failed', e);
  process.exitCode = 1;
});

// Recover commands left RUNNING by a crashed/disconnected agent so the UI never stays stuck forever.
setInterval(async()=>{
  try {
    const stale = await dbAll("SELECT id,node_id,server_id,action FROM node_commands WHERE status='running' AND updated_at < datetime('now','-2 minutes')");
    for (const cmd of stale) {
      await dbRun("UPDATE node_commands SET status='failed', error=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='running'", ['Remote node agent stopped responding while executing the command', cmd.id]);
      if (cmd.server_id) {
        let expired = false;
        try {
          const _srv = await dbGet('SELECT expires_at, expiry_suspended FROM servers WHERE id=?', [cmd.server_id]);
          expired = isServerExpired(_srv);
        } catch (e) { /* fall through to legacy behavior */ }
        if (expired) await dbRun("UPDATE servers SET status='suspended' WHERE id=? AND node_id=?", [cmd.server_id, cmd.node_id]);
        else if (['start','restart'].includes(cmd.action)) await dbRun("UPDATE servers SET status='stopped' WHERE id=? AND node_id=?", [cmd.server_id, cmd.node_id]);
        else if (cmd.action==='stop') await dbRun("UPDATE servers SET status='running' WHERE id=? AND node_id=?", [cmd.server_id, cmd.node_id]);
      }
      io.to(`node:${cmd.node_id}`).emit('node-command-result',{id:cmd.id,status:'failed',serverId:cmd.server_id,action:cmd.action});
    }
  } catch(e) { console.error('[nodes] stale command recovery', e.message); }
}, 30000).unref?.();

// Periodically mark stale agents offline without touching local servers.
setInterval(async()=>{try{
  // Staleness must be computed in JS: last_heartbeat is stored as an ISO-8601
  // string while datetime('now') yields sqlite's space-separated format — a raw
  // SQL string comparison between the two never matches and nodes would stay
  // 'online' in the table forever.
  const online = await dbAll("SELECT id, name, last_heartbeat FROM nodes WHERE status='online' AND name != 'Local Node'");
  const cutoff = Date.now() - NODE_HEARTBEAT_TIMEOUT_MS;
  for (const n of online) {
    const t = n.last_heartbeat ? Date.parse(n.last_heartbeat) : NaN;
    if (!Number.isFinite(t) || t < cutoff) {
      await dbRun("UPDATE nodes SET status='offline' WHERE id=?", [n.id]);
      // One-shot alert on the online→offline transition (this sweep only
      // touches rows still marked 'online', so this fires exactly once).
      const subject = `[AegisPanel] Node "${n.name}" is offline`;
      const text = `Node "${n.name}" (id ${n.id}) has not sent a heartbeat within the ${Math.floor(NODE_HEARTBEAT_TIMEOUT_MS / 1000)}s timeout and was marked offline.\n\nLast heartbeat: ${n.last_heartbeat || 'never'}\n\nCheck the node: ssh in, restart the agent, and verify Docker is healthy. The panel will flip it back to ONLINE automatically once heartbeats resume.`;
      emailAdmins(subject, text).catch(err => console.error('[smtp] node-offline mail failed:', err.message));
      fireWebhooks('node.offline', { node_id: n.id, name: n.name, last_heartbeat: n.last_heartbeat || null }).catch(err => console.error('[webhooks] node.offline failed:', err.message));
      logAudit(null, 'node.offline', 'node', n.id, { name: n.name, last_heartbeat: n.last_heartbeat || null });
    }
  }
}catch(e){console.error('[nodes] stale check',e.message);}},30000).unref?.();

// ================================================
// AEGISPANEL API v1 (public, token-authenticated)
//
// Authentication: create a token with a browser admin session via
//   POST /api/admin/api-tokens
// then send:  Authorization: Bearer aep_...
//
// Tokens carry admin privileges identical to the creating admin's
// browser session, and work on ALL /api/* routes. Management of
// tokens themselves requires a browser session — tokens cannot
// mint, list, or revoke tokens.
// ================================================

const sanitizeApiTokenRow = (row) => ({
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    created_by: row.created_by,
    created_by_username: row.created_by_username || undefined,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    revoked_at: row.revoked_at
});

// Create an API token. Plaintext is returned exactly once.
app.post('/api/admin/api-tokens', requireAdmin, rejectApiToken, async (req, res) => {
    try {
        const name = String(req.body?.name || '').trim();

        if (!name || name.length > 80) {
            return res.status(400).json({ error: 'Token name required (1-80 characters)' });
        }

        const rawToken = 'aep_' + crypto.randomBytes(32).toString('base64url');
        const prefix = rawToken.slice(0, 12);
        const tokenHash = sha256Hex(rawToken);

        const result = await dbRun(
            'INSERT INTO api_tokens (name, prefix, token_hash, created_by) VALUES (?, ?, ?, ?)',
            [name, prefix, tokenHash, req.session.user.id]
        );

        const row = await dbGet('SELECT * FROM api_tokens WHERE id = ?', [result.lastID]);

        res.status(201).json({
            ...sanitizeApiTokenRow(row),
            token: rawToken,
            warning: 'Copy this token now. Only its hash is stored; it cannot be retrieved later.'
        });
    } catch (err) {
        console.error('[api-tokens] create error:', err);
        res.status(500).json({ error: 'Failed to create API token' });
    }
});

// List API tokens (never includes hashes or plaintext).
app.get('/api/admin/api-tokens', requireAdmin, rejectApiToken, async (req, res) => {
    try {
        const rows = await dbAll(`
            SELECT t.id, t.name, t.prefix, t.created_by, t.created_at, t.last_used_at, t.revoked_at,
                   u.username AS created_by_username
            FROM api_tokens t
            LEFT JOIN users u ON u.id = t.created_by
            ORDER BY t.id DESC
        `);
        res.json({ tokens: rows.map(sanitizeApiTokenRow) });
    } catch (err) {
        console.error('[api-tokens] list error:', err);
        res.status(500).json({ error: 'Failed to list API tokens' });
    }
});

// Revoke an API token (irreversible; the row is kept for audit).
app.delete('/api/admin/api-tokens/:id', requireAdmin, rejectApiToken, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: 'Invalid token id' });
        }

        const row = await dbGet('SELECT * FROM api_tokens WHERE id = ?', [id]);
        if (!row) return res.status(404).json({ error: 'Token not found' });
        if (row.revoked_at) return res.status(400).json({ error: 'Token already revoked' });

        await dbRun('UPDATE api_tokens SET revoked_at = CURRENT_TIMESTAMP WHERE id = ?', [id]);

        res.json({ success: true, id, revoked_at: new Date().toISOString() });
    } catch (err) {
        console.error('[api-tokens] revoke error:', err);
        res.status(500).json({ error: 'Failed to revoke API token' });
    }
});

// Health/identity check for tokens.
app.get('/api/v1', requireAdmin, (req, res) => {
    res.json({
        api: 'AegisPanel API',
        version: 'v1',
        authenticated_as: req.session.user.username,
        ...(req.apiToken ? { token: { id: req.apiToken.id, name: req.apiToken.name, prefix: req.apiToken.prefix } } : { token: null })
    });
});

// ------------------------------------------------
// v1 SERVERS
// ------------------------------------------------

const V1_SERVER_COLUMNS = 'id,name,description,owner_id,ram,cpu,disk,port,status,server_ip,ip_alias,port_alias,additional_ports,version,server_type,node_id,allocation_limit,created_at,expires_at,expiry_suspended,user_renewed_at';

const serializeV1Server = (s) => {
    let additionalPorts = [];
    try { additionalPorts = JSON.parse(s.additional_ports || '[]'); } catch (_) {}
    return {
        id: s.id,
        name: s.name,
        description: s.description || '',
        owner_id: s.owner_id,
        limits: {
            ram_mb: s.ram,
            cpu: s.cpu,
            disk_mb: s.disk
        },
        port: s.port,
        status: s.status,
        server_ip: s.server_ip || '',
        ip_alias: s.ip_alias || null,
        port_alias: s.port_alias || null,
        additional_ports: additionalPorts,
        allocation_limit: s.allocation_limit ?? 5,
        version: s.version,
        server_type: s.server_type,
        node_id: s.node_id,
        created_at: s.created_at,
        lease: {
            expires_at: s.expires_at || null,
            suspended: Number(s.expiry_suspended) === 1,
            expired: isServerExpired(s),
            user_renewed_at: s.user_renewed_at || null
        }
    };
};

// List all servers (with node name when attached to a node).
app.get('/api/v1/servers', requireAdmin, async (req, res) => {
    try {
        const rows = await dbAll(`
            SELECT s.${V1_SERVER_COLUMNS.split(',').join(', s.')}, n.name AS node_name
            FROM servers s
            LEFT JOIN nodes n ON n.id = s.node_id
            ORDER BY s.id
        `);

        res.json({
            servers: rows.map((s) => ({
                ...serializeV1Server(s),
                node_name: s.node_name || null
            }))
        });
    } catch (err) {
        console.error('[api/v1] list servers error:', err);
        res.status(500).json({ error: 'Failed to list servers' });
    }
});

// Server details.
app.get('/api/v1/servers/:id', requireAdmin, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: 'Invalid server id' });
        }

        const s = await dbGet(`SELECT ${V1_SERVER_COLUMNS} FROM servers WHERE id = ?`, [id]);
        if (!s) return res.status(404).json({ error: 'Server not found' });

        const node = s.node_id
            ? await dbGet('SELECT id, name, ip_address, daemon_port, status FROM nodes WHERE id = ?', [s.node_id])
            : null;

        res.json({ server: serializeV1Server(s), node });
    } catch (err) {
        console.error('[api/v1] get server error:', err);
        res.status(500).json({ error: 'Failed to fetch server' });
    }
});

// Power a server: { action: start | stop | restart | kill }
app.post('/api/v1/servers/:id/power', requireAdmin, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: 'Invalid server id' });
        }

        const action = String(req.body?.action || '').toLowerCase();
        if (!['start', 'stop', 'restart', 'kill'].includes(action)) {
            return res.status(400).json({ error: 'action must be one of: start, stop, restart, kill' });
        }

        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [id]);
        if (!server) return res.status(404).json({ error: 'Server not found' });

        if (action === 'start') {
            if (await isServerRunning(id)) {
                return res.status(400).json({ error: 'Server already running' });
            }
            if (!global.localUptimeTracker) global.localUptimeTracker = {};
            global.localUptimeTracker[id] = {
                startTime: null, lastRemoteUptime: 0, lastStatus: 'offline', receivedTime: Date.now()
            };
            const started = await startServer(id);
            return res.status(started ? 200 : 500).json({ success: !!started, action, message: started ? 'Server started' : 'Failed to start server' });
        }

        if (action === 'stop') {
            const stopped = await stopServer(id);
            return res.status(stopped ? 200 : 500).json({ success: !!stopped, action, message: stopped ? 'Server stopped' : 'Failed to stop server' });
        }

        if (action === 'kill') {
            const killed = await stopServer(id, true);
            return res.status(killed ? 200 : 500).json({ success: !!killed, action, message: killed ? 'Server killed' : 'Failed to kill server' });
        }

        // restart
        if (server.status !== 'running') {
            return res.status(400).json({ error: 'Server not running' });
        }
        const stopped = await stopServer(id);
        if (!stopped) return res.status(500).json({ success: false, action, error: 'Failed to stop server' });
        await new Promise(r => setTimeout(r, 2000));
        const started = await startServer(id);
        res.status(started ? 200 : 500).json({ success: !!started, action, message: started ? 'Server restarted' : 'Failed to start server after stopping' });
    } catch (err) {
        console.error('[api/v1] power error:', err);
        res.status(err.status || 500).json({ error: err.message || 'Failed to change power state' });
    }
});

// Renew a server's lease (admin-scoped). Body: { days: 1..36500 } to extend,
// or { lifetime: true } to clear the expiry entirely. Same rules as the admin
// panel: extending a lifetime server is rejected; renewals revive a suspended
// server (expiry cleared, status suspended -> stopped); expiry-based suspension
// is released for the renewed server. Lifetime clears never touch the owner's
// one-time self-renewal state.
app.post('/api/v1/servers/:id/renew', requireAdmin, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: 'Invalid server id' });
        }

        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [id]);
        if (!server) return res.status(404).json({ error: 'Server not found' });

        const body = req.body || {};

        if (body.lifetime === true || body.lifetime === 'true') {
            await dbRun("UPDATE servers SET expires_at = NULL, expiry_suspended = 0, expiry_reminder_sent_at = NULL, status = CASE WHEN status = 'suspended' THEN 'stopped' ELSE status END WHERE id = ?", [id]);
            await createNotification(server.owner_id, 'Server Renewed',
                `Your server "${server.name}" is now a lifetime server and will never expire.`,
                'success', { icon: 'infinity', type: 'server', server_id: id, action_url: `/servers/${id}/dashboard`, action_text: 'Open Server' });
            return res.json({ success: true, lifetime: true, message: 'Expiry cleared — the server is now lifetime.' });
        }

        const days = parseInt(body.days, 10);
        if (!days || days < 1 || days > 36500) {
            return res.status(400).json({ error: 'Provide days between 1 and 36500, or lifetime=true.' });
        }
        if (!server.expires_at) {
            return res.status(400).json({ error: 'This server is lifetime and has no expiry to extend. Set an expiry date first (PUT /api/v1/servers/:id/expiry), or use lifetime=true.' });
        }
        const base = Math.max(Date.now(), Date.parse(server.expires_at) || 0);
        const newExpiry = new Date(base + days * 86400000).toISOString();
        await dbRun("UPDATE servers SET expires_at = ?, expiry_suspended = 0, expiry_reminder_sent_at = NULL, status = CASE WHEN status = 'suspended' THEN 'stopped' ELSE status END WHERE id = ?", [newExpiry, id]);
        await createNotification(server.owner_id, 'Server Renewed',
            `Your server "${server.name}" was renewed until ${new Date(newExpiry).toLocaleString()}.`,
            'success', { icon: 'clock', type: 'server', server_id: id, action_url: `/servers/${id}/dashboard`, action_text: 'Open Server' });
        res.json({ success: true, expires_at: newExpiry, message: `Extended by ${days} day(s) — now expires ${new Date(newExpiry).toLocaleString()}.` });
    } catch (err) {
        console.error('[api/v1] renew error:', err);
        res.status(500).json({ error: 'Failed to renew server' });
    }
});

// Set (or clear) a server's expiry date explicitly. Body: { expires_at: <ISO-8601 string> } or
// { expires_at: null } (or "") for lifetime. Setting a past date suspends the server
// immediately (same force-stop path as the watchdog). Setting a future date on a suspended
// server revives it. Admin-scoped.
app.put('/api/v1/servers/:id/expiry', requireAdmin, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: 'Invalid server id' });
        }

        const server = await dbGet('SELECT * FROM servers WHERE id = ?', [id]);
        if (!server) return res.status(404).json({ error: 'Server not found' });

        if (!req.body || !Object.prototype.hasOwnProperty.call(req.body, 'expires_at')) {
            return res.status(400).json({ error: 'Provide expires_at (ISO-8601 string) or expires_at: null for lifetime.' });
        }

        const raw = req.body.expires_at;

        // Clear → lifetime
        if (raw === null || String(raw).trim() === '') {
            await dbRun("UPDATE servers SET expires_at = NULL, expiry_suspended = 0, expiry_reminder_sent_at = NULL, status = CASE WHEN status = 'suspended' THEN 'stopped' ELSE status END WHERE id = ?", [id]);
            await createNotification(server.owner_id, 'Server Renewed',
                `Your server "${server.name}" is now a lifetime server and will never expire.`,
                'success', { icon: 'infinity', type: 'server', server_id: id, action_url: `/servers/${id}/dashboard`, action_text: 'Open Server' });
            return res.json({ success: true, lifetime: true, message: 'Expiry cleared — the server is now lifetime.' });
        }

        const parsed = Date.parse(String(raw).trim());
        if (!Number.isFinite(parsed)) {
            return res.status(400).json({ error: 'expires_at must be a valid ISO-8601 date (e.g. 2027-01-31T00:00:00.000Z) or null.' });
        }
        const newExpiry = new Date(parsed).toISOString();
        const inPast = parsed <= Date.now();

        if (inPast) {
            // Set the date first, then suspend so flags/status/notifications/force-stop are consistent.
            await dbRun("UPDATE servers SET expires_at = ? WHERE id = ?", [newExpiry, id]);
            if (Number(server.expiry_suspended) !== 1) {
                await suspendExpiredServer({ ...server, expires_at: newExpiry });
            }
            return res.json({ success: true, expires_at: newExpiry, suspended: true, message: 'Expiry set in the past — the server has been suspended.' });
        }

        // Future date: set expiry; a suspended server is revived (future lease = renewal).
        await dbRun("UPDATE servers SET expires_at = ?, expiry_suspended = 0, expiry_reminder_sent_at = NULL, status = CASE WHEN status = 'suspended' THEN 'stopped' ELSE status END WHERE id = ?", [newExpiry, id]);
        if (Number(server.expiry_suspended) === 1) {
            await createNotification(server.owner_id, 'Server Renewed',
                `Your server "${server.name}" was renewed until ${new Date(newExpiry).toLocaleString()}.`,
                'success', { icon: 'clock', type: 'server', server_id: id, action_url: `/servers/${id}/dashboard`, action_text: 'Open Server' });
        }
        res.json({ success: true, expires_at: newExpiry, suspended: false, message: `Expiry set to ${new Date(newExpiry).toLocaleString()}.` });
    } catch (err) {
        console.error('[api/v1] set expiry error:', err);
        res.status(500).json({ error: 'Failed to set expiry' });
    }
});

// Renewal settings: read the panel-wide renewal policy.
app.get('/api/v1/settings/renewal', requireAdmin, (req, res) => {
    res.json({
        userRenewalEnabled: globalSettings.userRenewalEnabled === true,
        userRenewalDays: parseInt(globalSettings.userRenewalDays, 10) || 30,
        defaultLeaseDays: parseInt(globalSettings.defaultLeaseDays, 10) || 0
    });
});

// Renewal settings: partial update. Accepts any of { userRenewalEnabled, userRenewalDays, defaultLeaseDays }.
// Validation mirrors the admin panel route; changes persist to panel_settings immediately.
app.patch('/api/v1/settings/renewal', requireAdmin, async (req, res) => {
    try {
        const body = req.body || {};

        if (body.userRenewalEnabled !== undefined) {
            globalSettings.userRenewalEnabled = body.userRenewalEnabled === true || body.userRenewalEnabled === 'true';
        }
        if (body.userRenewalDays !== undefined) {
            const days = parseInt(body.userRenewalDays, 10);
            if (isNaN(days) || days < 1 || days > 3650) {
                return res.status(400).json({ error: 'userRenewalDays must be an integer between 1 and 3650' });
            }
            globalSettings.userRenewalDays = days;
        }
        if (body.defaultLeaseDays !== undefined) {
            const lease = parseInt(body.defaultLeaseDays, 10);
            if (isNaN(lease) || lease < 0 || lease > 36500) {
                return res.status(400).json({ error: 'defaultLeaseDays must be an integer between 0 and 36500 (0 = lifetime)' });
            }
            globalSettings.defaultLeaseDays = lease;
        }

        await saveGlobalSettings();

        res.json({
            success: true,
            message: 'Renewal settings updated',
            settings: {
                userRenewalEnabled: globalSettings.userRenewalEnabled === true,
                userRenewalDays: parseInt(globalSettings.userRenewalDays, 10) || 30,
                defaultLeaseDays: parseInt(globalSettings.defaultLeaseDays, 10) || 0
            }
        });
    } catch (err) {
        console.error('[api/v1] renewal settings error:', err);
        res.status(500).json({ error: 'Failed to update renewal settings' });
    }
});

// ------------------------------------------------
// v1 NODES
// ------------------------------------------------

const serializeV1Node = (n) => {
    let portRanges = [];
    let resources = null;
    try { portRanges = JSON.parse(n.port_ranges || '[]'); } catch (_) {}
    try { resources = JSON.parse(n.resources_json || 'null'); } catch (_) {}
    // Never expose token / token_hash.
    return {
        id: n.id,
        name: n.name,
        description: n.description || '',
        location: n.location || '',
        country_code: n.country_code || '',
        ip_address: n.ip_address,
        ip_alias: n.ip_alias || null,
        daemon_port: n.daemon_port,
        port_ranges: portRanges,
        ram_mb: n.ram_mb,
        cpu_cores: n.cpu_cores,
        disk_mb: n.disk_mb,
        enabled: !!n.enabled,
        status: n.status,
        last_heartbeat: n.last_heartbeat,
        daemon_version: n.daemon_version || null,
        nodejs_version: n.nodejs_version || null,
        os_info: n.os_info || null,
        resources,
        created_at: n.created_at
    };
};

const recomputeNodeStatus = (n) => {
    const last = n.last_heartbeat ? new Date(n.last_heartbeat).getTime() : null;
    const stale = !last || (Date.now() - last) > NODE_HEARTBEAT_TIMEOUT_MS;
    return stale ? 'offline' : 'online';
};

// List nodes (token fields are never returned).
app.get('/api/v1/nodes', requireAdmin, async (req, res) => {
    try {
        const rows = await dbAll('SELECT * FROM nodes ORDER BY id');

        const nodes = await Promise.all(rows.map(async (n) => {
            const serverCount = await dbGet('SELECT COUNT(*) AS c FROM servers WHERE node_id = ?', [n.id]);
            return {
                ...serializeV1Node(n),
                status: recomputeNodeStatus(n),
                server_count: serverCount?.c || 0
            };
        }));

        res.json({ nodes });
    } catch (err) {
        console.error('[api/v1] list nodes error:', err);
        res.status(500).json({ error: 'Failed to list nodes' });
    }
});

// Node details with allocations and attached servers.
app.get('/api/v1/nodes/:id', requireAdmin, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: 'Invalid node id' });
        }

        const n = await dbGet('SELECT * FROM nodes WHERE id = ?', [id]);
        if (!n) return res.status(404).json({ error: 'Node not found' });

        const ports = await dbAll('SELECT port, server_id, protocol FROM node_port_allocations WHERE node_id = ? ORDER BY port', [id]);
        const servers = await dbAll('SELECT id, name, ram, cpu, disk, port, status, server_type, version FROM servers WHERE node_id = ? ORDER BY id', [id]);

        res.json({
            node: { ...serializeV1Node(n), status: recomputeNodeStatus(n) },
            ports,
            servers
        });
    } catch (err) {
        console.error('[api/v1] get node error:', err);
        res.status(500).json({ error: 'Failed to fetch node' });
    }
});

// ------------------------------------------------
// v1 USERS
// ------------------------------------------------

const USERNAME_PATTERN = /^[A-Za-z0-9_.-]{3,40}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USER_ROLES = ['user', 'admin'];
const USER_STATUSES = ['active', 'suspended'];

const serializeV1User = (u) => ({
    id: u.id,
    username: u.username,
    email: u.email,
    role: u.role,
    status: u.status,
    display_name: u.display_name || null,
    created_at: u.created_at,
    updated_at: u.updated_at
});

// List users (password hashes are never returned).
app.get('/api/v1/users', requireAdmin, async (req, res) => {
    try {
        const rows = await dbAll('SELECT id, username, email, role, status, display_name, created_at, updated_at FROM users ORDER BY id');
        res.json({ users: rows.map(serializeV1User) });
    } catch (err) {
        console.error('[api/v1] list users error:', err);
        res.status(500).json({ error: 'Failed to list users' });
    }
});

// User details.
app.get('/api/v1/users/:id', requireAdmin, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: 'Invalid user id' });
        }

        const user = await dbGet('SELECT id, username, email, role, status, display_name, created_at, updated_at FROM users WHERE id = ?', [id]);
        if (!user) return res.status(404).json({ error: 'User not found' });

        res.json({ user: serializeV1User(user) });
    } catch (err) {
        console.error('[api/v1] get user error:', err);
        res.status(500).json({ error: 'Failed to fetch user' });
    }
});

// Create a user. Passwords are bcrypt-hashed (cost 10).
app.post('/api/v1/users', requireAdmin, async (req, res) => {
    try {
        const b = req.body || {};
        const username = String(b.username || '').trim();
        const email = String(b.email || '').trim().toLowerCase();
        const password = String(b.password || '');
        const role = String(b.role || 'user').toLowerCase();
        const status = String(b.status || 'active').toLowerCase();

        if (!USERNAME_PATTERN.test(username)) {
            return res.status(400).json({ error: 'Username must be 3-40 chars: letters, digits, _ . -' });
        }
        if (!EMAIL_PATTERN.test(email) || email.length > 253) {
            return res.status(400).json({ error: 'Invalid email address' });
        }
        if (password.length < 8) {
            return res.status(400).json({ error: 'Password must be at least 8 characters' });
        }
        if (!USER_ROLES.includes(role)) {
            return res.status(400).json({ error: 'role must be "user" or "admin"' });
        }
        if (!USER_STATUSES.includes(status)) {
            return res.status(400).json({ error: 'status must be "active" or "suspended"' });
        }

        const existing = await dbGet('SELECT id FROM users WHERE username = ? OR email = ?', [username, email]);
        if (existing) {
            return res.status(409).json({ error: 'Username or email already exists' });
        }

        const hashedPassword = await bcrypt.hash(password, 10);
        const result = await dbRun(
            'INSERT INTO users (username, email, password, role, status) VALUES (?, ?, ?, ?, ?)',
            [username, email, hashedPassword, role, status]
        );

        const user = await dbGet('SELECT id, username, email, role, status, display_name, created_at, updated_at FROM users WHERE id = ?', [result.lastID]);

        res.status(201).json({ user: serializeV1User(user) });
    } catch (err) {
        console.error('[api/v1] create user error:', err);
        res.status(500).json({ error: 'Failed to create user' });
    }
});

// Update a user's role/status (at least one of role|status required).
app.patch('/api/v1/users/:id', requireAdmin, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: 'Invalid user id' });
        }

        const existing = await dbGet('SELECT id, role, status FROM users WHERE id = ?', [id]);
        if (!existing) return res.status(404).json({ error: 'User not found' });

        const b = req.body || {};
        const updates = [];
        const values = [];

        if (b.role !== undefined) {
            const role = String(b.role).toLowerCase();
            if (!USER_ROLES.includes(role)) {
                return res.status(400).json({ error: 'role must be "user" or "admin"' });
            }
            // Guard against locking ourselves out: demoting the last admin is rejected.
            if (role !== 'admin' && existing.role === 'admin') {
                const admins = await dbGet(`SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND status = 'active'`);
                if ((admins?.c || 0) <= 1) {
                    return res.status(400).json({ error: 'Cannot demote the last active admin' });
                }
            }
            updates.push('role = ?');
            values.push(role);
        }

        if (b.status !== undefined) {
            const status = String(b.status).toLowerCase();
            if (!USER_STATUSES.includes(status)) {
                return res.status(400).json({ error: 'status must be "active" or "suspended"' });
            }
            updates.push('status = ?');
            values.push(status);
        }

        if (updates.length === 0) {
            return res.status(400).json({ error: 'Provide role and/or status to update' });
        }

        updates.push("updated_at = datetime('now')");
        values.push(id);

        await dbRun(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, values);

        const user = await dbGet('SELECT id, username, email, role, status, display_name, created_at, updated_at FROM users WHERE id = ?', [id]);

        res.json({ user: serializeV1User(user) });
    } catch (err) {
        console.error('[api/v1] update user error:', err);
        res.status(500).json({ error: 'Failed to update user' });
    }
});

// START SERVER
// ================================================
server.listen(port, async () => {
    logger.success(`AegisPanel running on http://localhost:${port}`);
    logger.info(`Admin login: admin / admin123`);
    
    // Reconnect to any servers that are still running
    await reconnectToRunningServers();
    
    // Smart Port Protection: Available but not forced on startup
    // Use POST /admin/validate-ports to manually validate if needed
    logger.success('Smart Port Protection system ready (conservative mode)');
    logger.info('Use POST /admin/validate-ports to manually validate server ports if needed');
    
    // Periodic status check every 30 seconds to keep database in sync
    let statusSyncRunning = false;
    setInterval(async () => {
        // Re-entrancy guard: if a previous sweep is still running (a slow or
        // unreachable node can make it overrun the 30s period), skip this tick
        // instead of piling up overlapping sweeps that hammer the daemon and DB.
        if (statusSyncRunning) return;
        statusSyncRunning = true;
        try {
            const servers = await dbAll('SELECT * FROM servers');
            
            // Bounded-concurrency fan-out: every server is independent (own id and
            // own tracking-map keys), so parallelising turns N sequential remote
            // status checks into ~ceil(N/8) rounds — a tick stays well under 30s
            // even with many servers, instead of N x (up to 3s node timeout).
            await runWithConcurrency(servers, 8, async (server) => {
                const serverId = server.id;
                if (isServerExpired(server)) return; // suspended — watchdog owns this state
                
                // Use getServerStatus which properly checks if node is online
                const { status: actualStatus } = await getServerStatus(serverId);
                const dbStatus = server.status;
                
                // Update database if status doesn't match reality
                if (actualStatus === 'running' && (dbStatus === 'stopped' || dbStatus === 'stopping' || dbStatus === 'starting')) {
                    console.log(`✅ Server ${serverId} is running but marked as ${dbStatus}, correcting...`);
                    await dbRun('UPDATE servers SET status = ? WHERE id = ?', ['running', serverId]);
                    
                    // Reinitialize tracking if needed
                    if (!onlinePlayers[serverId]) {
                        onlinePlayers[serverId] = [];
                    }
                    if (!serverStartTimes[serverId]) {
                        serverStartTimes[serverId] = Date.now();
                    }
                    
                    // Start log tailing if not already started (local servers only)
                    if (!server.node_id && !serverLogWatchers[serverId]) {
                        startLogTail(serverId);
                    }
                    
                    // Query online players to update the list
                    setTimeout(() => {
                        queryOnlinePlayers(serverId);
                    }, 2000);
                } else if (actualStatus === 'starting' && dbStatus !== 'starting') {
                    console.log(`🔄 Server ${serverId} is starting but marked as ${dbStatus}, correcting...`);
                    await dbRun('UPDATE servers SET status = ? WHERE id = ?', ['starting', serverId]);
                } else if (actualStatus === 'stopped' && (dbStatus === 'running' || dbStatus === 'starting')) {
                    console.log(`⏹️ Server ${serverId} is stopped but marked as ${dbStatus}, correcting...`);
                    await dbRun('UPDATE servers SET status = ? WHERE id = ?', ['stopped', serverId]);
                    
                    // Clean up tracking
                    delete serverStartTimes[serverId];
                    onlinePlayers[serverId] = [];
                    
                    if (serverLogWatchers[serverId]) {
                        serverLogWatchers[serverId].close();
                        delete serverLogWatchers[serverId];
                    }
                }
            });
        } catch (err) {
            console.error('Error in periodic status check:', err);
        } finally {
            statusSyncRunning = false;
        }
    }, 30000); // Check every 30 seconds
});
// Suspend an expired server: lock it (flag + status), best-effort force-stop on
// its node, and notify the owner and active admins. Shared by the watchdog and
// the v1 expiry endpoint so both paths behave identically.
async function suspendExpiredServer(server) {
    if (!server || !server.id) return false;
    // Atomic claim: only the caller that flips the flag proceeds to force-stop
    // and notify — the watchdog and the v1 expiry endpoint can't double-fire.
    const claimed = await dbRun("UPDATE servers SET expiry_suspended = 1, status = 'suspended' WHERE id = ? AND expiry_suspended = 0", [server.id]);
    if (!claimed || claimed.changes === 0) return false;
    console.log(`[expiry] Server ${server.id} ("${server.name}") expired — suspended`);

    if (server.node_id) {
        try {
            await queueNodeAction(server.node_id, server.id, 'stop', { force: true });
        } catch (stopErr) {
            console.error(`[expiry] Failed to force-stop server ${server.id} on node ${server.node_id}:`, stopErr.message);
        }
    }

    await createNotification(server.owner_id, 'Server Expired',
        `Your server "${server.name}" reached its expiry date and was suspended. Contact an administrator to renew it.`,
        'error', { icon: 'hourglass-end', type: 'server', server_id: server.id });

    try {
        const admins = await dbAll("SELECT id FROM users WHERE role = 'admin' AND status = 'active'");
        for (const admin of admins) {
            if (admin.id === server.owner_id) continue;
            await createNotification(admin.id, 'Server Expired',
                `Server "${server.name}" (#${server.id}) expired and was suspended automatically.`,
                'warning', { icon: 'hourglass-end', type: 'server', server_id: server.id, action_url: `/admin/servers/${server.id}/edit`, action_text: 'Manage' });
        }
    } catch (notifyErr) {
        console.error('[expiry] admin notify error:', notifyErr.message);
    }
    return true;
}

// ================================================
// RENEWAL REMINDERS
// Once per server per lease: email the owner renewalReminderDays before
// expires_at (0 disables reminders). The expiry_reminder_sent_at column is
// the durable record — renewal clears it so the next lease reminds again.
// ================================================
let lastReminderSweep = 0;
setInterval(async () => {
    try {
        const days = Number(globalSettings.renewalReminderDays ?? 7);
        if (!Number.isFinite(days) || days <= 0) return;
        if (Date.now() - lastReminderSweep < 5 * 60 * 1000) return; // checked every 5 minutes at most
        lastReminderSweep = Date.now();
        const cutoff = new Date(Date.now() + days * 86400000).toISOString();
        const rows = await dbAll(
            `SELECT s.id, s.name, s.expires_at, s.owner_id, u.email AS owner_email, u.username AS owner_username
             FROM servers s LEFT JOIN users u ON u.id = s.owner_id
             WHERE s.expires_at IS NOT NULL AND s.expiry_suspended = 0
               AND s.expiry_reminder_sent_at IS NULL
               AND s.expires_at <= ?`, [cutoff]);
        for (const s of rows) {
            const expiryText = s.expires_at ? new Date(s.expires_at).toUTCString() : 'unknown';
            if (s.owner_email) {
                await sendMail({
                    to: s.owner_email,
                    subject: `[AegisPanel] Server "${s.name}" expires soon`,
                    text: `Hello ${s.owner_username || ''},\n\nYour server "${s.name}" (id ${s.id}) is scheduled to expire at:\n\n    ${expiryText}\n\nRenew it from the server page before then, or contact an administrator if you need more time.\n\n— AegisPanel`
                }).catch(err => console.error('[smtp] renewal reminder failed:', err.message));
            } else {
                console.log(`[renewal] reminder for server ${s.id} — owner has no email on file, skipping mail`);
            }
            await dbRun('UPDATE servers SET expiry_reminder_sent_at = CURRENT_TIMESTAMP WHERE id = ?', [s.id]);
        }
        if (rows.length) console.log(`[renewal] sent ${rows.length} expiry reminder(s)`);
    } catch (err) {
        console.error('[renewal] reminder sweep error:', err.message);
    }
}, 60000);

// ================================================
// SERVER EXPIRY WATCHDOG
// Every 30s: find servers whose lease has run out and suspend them
// (best-effort force-stop on the node + lock via expiry_suspended).
// Non-admin access is blocked by the expiry lockout middleware.
// ================================================
setInterval(async () => {
    try {
        const candidates = await dbAll(
            `SELECT id, owner_id, name, node_id, expires_at FROM servers
             WHERE expires_at IS NOT NULL AND expiry_suspended = 0`,
            []
        );
        for (const server of candidates) {
            if (!server.expires_at) continue;
            if (Date.parse(server.expires_at) > Date.now()) continue;
            await suspendExpiredServer(server);
        }
    } catch (err) {
        console.error('[expiry] watchdog error:', err.message);
    }
}, 30000);

// Graceful shutdown
process.on('SIGINT', () => {
    console.log('Shutting down panel...');
   
    // DO NOT stop servers - let them continue running in background
    console.log('Servers will continue running in background');
    
    // Just detach from server processes
    if (global.serverProcesses) {
        Object.keys(global.serverProcesses).forEach(serverId => {
            const proc = global.serverProcesses[serverId];
            if (proc && !proc.killed) {
                console.log(`Detaching from server ${serverId}...`);
                // Unref to allow panel to exit without killing server
                // Check if unref exists (pseudo-processes from reconnection don't have it)
                if (typeof proc.unref === 'function') {
                    proc.unref();
                }
            }
        });
    }
   
    // Close database
    db.close((err) => {
        if (err) console.error('Error closing database:', err);
        else console.log('Database closed');
        console.log('Panel stopped. Servers are still running.');
        process.exit(0);
    });
});


// 404 handler (MUST be before error handler)
app.use(async (req, res) => {
    // API callers get JSON, not the HTML error page — mirror the 500 handler.
    const isApiRequest = req.path.startsWith('/api/')
        || req.xhr
        || (req.headers.accept || '').toLowerCase().includes('application/json')
        || (req.headers['content-type'] || '').toLowerCase().includes('application/json');
    if (isApiRequest) {
        return res.status(404).json({ error: 'Not found', path: req.path });
    }
    res.status(404).render('error', await getTemplateVars(req, null, {
        message: 'Page not found',
        status: 404,
        title: 'Error'
    }));
});

// Global error handler (MUST be last)
app.use(async (err, req, res, next) => {
    console.error('[ERROR] Server error:', err);
    
    // Check if this is an API request
    const isApiRequest = req.xhr || 
                       req.headers.accept?.toLowerCase().includes('application/json') || 
                       req.headers['content-type']?.toLowerCase().includes('application/json') ||
                       req.path.startsWith('/api/');
    
    if (isApiRequest) {
        return res.status(500).json({ 
            error: 'Internal server error',
            message: process.env.NODE_ENV === 'development' ? err.message : undefined
        });
    }
    
    try {
        res.status(500).render('error', await getTemplateVars(req, null, {
            message: 'Internal server error',
            status: 500,
            error: process.env.NODE_ENV === 'development' ? err : null,
            title: 'Error'
        }));
    } catch (renderErr) {
        res.status(500).json({ error: 'Internal server error' });
    }
});
