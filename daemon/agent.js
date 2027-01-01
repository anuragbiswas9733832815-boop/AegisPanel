// ============================================================
// AegisPanel - Remote Node Agent
// ============================================================
// Polls the panel for commands, executes them, and reports back.
// Also serves read-only HTTP endpoints used directly by the panel.
// ============================================================

'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const dns = require('dns');
const zlib = require('zlib');
const { spawn, exec, execFile } = require('child_process');
const util = require('util');
const execAsync = util.promisify(exec);
const execFileAsync = util.promisify(execFile);
const axios = require('axios');
// Shared keep-alive agents: reuse TCP/TLS connections across downloads
// instead of a fresh handshake per request (big win for consecutive installs)
const https = require('https');
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 4 });
const archiver = require('archiver');
const unzipper = require('unzipper');
const pidusage = require('pidusage');
const sanitize = require('sanitize-filename');
const AdmZip = require('adm-zip');
const yaml = require('js-yaml');
const NBT = require('prismarine-nbt');

// ------------------------------------------------------------
// Configuration
// ------------------------------------------------------------
const ROOT = __dirname;
const SERVERS_ROOT = path.join(ROOT, 'servers');
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB — matches panel upload limit
const LOG_DIR = path.join(ROOT, 'logs');
const CONFIG_FILE = path.join(ROOT, 'config.json');

let config = {
  panelUrl: process.env.PANEL_URL || 'http://localhost:3000',
  nodeId: Number(process.env.NODE_ID || 1),
  token: process.env.NODE_TOKEN || '',
  port: Number(process.env.DAEMON_PORT || 8787),
  bindHost: process.env.BIND_HOST || '0.0.0.0',
  heartbeatIntervalMs: 20000,
  commandPollIntervalMs: 1000,
};

if (fs.existsSync(CONFIG_FILE)) {
  try {
    config = { ...config, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
  } catch (e) {
    console.error('[config] Failed to parse config.json:', e.message);
  }
}

// Normalize panelUrl: the daemon builds every panel route by appending
// "/api/..." to this value, so a base URL that itself ends in /api
// (a common config mistake) 404s EVERY call to the panel. Strip any
// trailing slashes and any trailing /api segments, and say so loudly.
{
  const before = String(config.panelUrl || '').trim();
  const normalized = before.replace(/\/+$/, '').replace(/(\/api)+$/i, '');
  if (normalized !== before && normalized) {
    console.error(`[config] panelUrl "${before}" ends in /api — normalized to "${normalized}". The daemon appends /api/... itself; keeping /api in the base URL would make every panel call return HTTP 404.`);
  }
  if (normalized) config.panelUrl = normalized;
}

if (!config.token) {
  console.error('[config] FATAL: No node token configured. Set NODE_TOKEN or config.json token.');
  process.exit(1);
}

// Placeholder-token detection. If Wings was previously installed from a git
// checkout where daemon/config.json was tracked, an update can revert the live
// config to the shipped placeholder. The daemon then starts normally but every
// panel heartbeat is rejected (401) and the panel shows this node as offline.
// Fail loudly here instead of dying silently at the first heartbeat.
const PLACEHOLDER_TOKENS = new Set(['your-node-token', 'PASTE_YOUR_NODE_TOKEN_HERE', 'REPLACE_WITH_YOUR_NODE_TOKEN']);
if (PLACEHOLDER_TOKENS.has(String(config.token).trim())) {
  console.error('[config] WARNING: config.json contains a placeholder token.');
  console.error('[config] The panel will reject every heartbeat and show this node as offline.');
  console.error('[config] Fix: open the panel -> Nodes -> this node -> Reset Token, copy the new');
  console.error('[config] token into the "token" field of ' + CONFIG_FILE + ' (mode 600), then run:');
  console.error('[config]   pm2 restart aegispanel-wings');
}

// ------------------------------------------------------------
// Logging
// ------------------------------------------------------------
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
const agentLogPath = path.join(LOG_DIR, 'agent.log');

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(agentLogPath, line + '\n'); } catch {}
}

// ------------------------------------------------------------
// Runtime state
// ------------------------------------------------------------
const serverProcesses = new Map();
let driftWarned = false; // set true after logging the first version-drift warning (one line per boot) // serverId -> ChildProcess
const consoleOutputBuffers = new Map(); // ANSI-preserving live stdout/stderr, never written to latest.log
const serverStartTimes = new Map(); // serverId -> ms timestamp
const serverStopFlags = new Map(); // serverId -> boolean (true = user requested stop)
const serverCpuHistory = new Map(); // serverId -> array of recent CPU samples for averaging
const logWriteStreams = new Map(); // Reserved for compatibility; latest.log is owned by Minecraft.

// ------------------------------------------------------------
// Panel API helpers
// ------------------------------------------------------------
function panelHeaders() {
  return {
    'Authorization': `Bearer ${config.token}`,
    'x-daemon-token': config.token,
    'Content-Type': 'application/json',
    'User-Agent': `MinecraftPanelAgent/1.0`,
  };
}

async function panelFetch(method, route, body = undefined, timeoutMs = 15000) {
  const url = `${config.panelUrl.replace(/\/$/, '')}${route}`;
  try {
    const res = await axios({
      method,
      url,
      data: body,
      headers: panelHeaders(),
      timeout: timeoutMs,
      validateStatus: () => true,
    });
    return { status: res.status, data: res.data };
  } catch (err) {
    return { status: 0, data: { error: err.message } };
  }
}

async function sendHeartbeat() {
  const cpu = os.cpus().length;
  const totalMem = Math.floor(os.totalmem() / (1024 * 1024));
  const freeMem = Math.floor(os.freemem() / (1024 * 1024));
  const usedMem = totalMem - freeMem;
  const loadAvg = os.loadavg();
  const diskBytes = await getDiskBytes();
  // Full resource snapshot — the panel's Node Monitor and `node_metrics`
  // history read this shape (percent figures included). The previous
  // heartbeat sent bare {cpu: cores, memory:{totalMb…}} which the monitor
  // could not graph, and reports '1.0.0' hardcoded regardless of the shipped
  // agent build.
  const body = {
    daemonVersion: require('./package.json').version,
    nodeVersion: process.version,
    os: `${os.platform()} ${os.release()} ${os.arch()}`,
    resources: {
      cpu: {
        percent: cpuUsagePercent,
        loadAvg: os.platform() === 'win32' ? null : {
          last1m: Math.round(loadAvg[0] * 100) / 100,
          last5m: Math.round(loadAvg[1] * 100) / 100,
          last15m: Math.round(loadAvg[2] * 100) / 100,
        },
        cores: cpu,
      },
      memory: {
        totalBytes: os.totalmem(),
        usedBytes: os.totalmem() - os.freemem(),
        percent: Math.round(((os.totalmem() - os.freemem()) / os.totalmem()) * 100),
      },
      disk: diskBytes ? {
        totalBytes: diskBytes.total,
        usedBytes: diskBytes.used,
        freeBytes: diskBytes.free,
        percent: diskBytes.total > 0 ? Math.round((diskBytes.used / diskBytes.total) * 100) : null,
      } : null,
      uptime: os.uptime(),
    },
    uptime: os.uptime(),
  };
  const r = await panelFetch('POST', `/api/nodes/${config.nodeId}/heartbeat`, body, 10000);
  if (r.status !== 200) {
    if (r.status === 401) {
      log('[heartbeat] failed (401 Unauthorized): node token was rejected by the panel — this usually means the live config.json reverted to the placeholder after an update. Re-issue the token in the panel (Nodes -> Reset Token) and put it in ' + CONFIG_FILE);
    } else {
      log(`[heartbeat] failed (status ${r.status}):`, JSON.stringify(r.data).slice(0, 200));
    }
  } else {
    log(`[heartbeat] ok`);
    const expected = r.data && r.data.expectedAgentVersion;
    const own = require('./package.json').version;
    if (expected && expected !== own && !driftWarned) {
      driftWarned = true;
      log(`[agent] VERSION DRIFT: this agent reports v${own} but the panel expects v${expected}. Pull the panel repo on this node and restart the agent (pm2 restart aegispanel-wings), or use Admin → Node Monitor → Update Agent.`);
    }
  }
}

// fs.statfs returns real filesystem counters on every platform, so neither the
// heartbeat nor /health needs a shell-out or a guessed "1 TB default".
// null means "not measurable", never an estimate.
async function getDiskBytes() {
  const probe = fs.existsSync(SERVERS_ROOT) ? SERVERS_ROOT : ROOT;
  try {
    const s = await fs.promises.statfs(probe);
    const total = s.bsize * s.blocks;
    const free = s.bsize * s.bavail;
    if (!Number.isFinite(total) || total <= 0) return null;
    return { total, free, used: Math.max(0, total - free) };
  } catch {
    return null;
  }
}

// System-wide CPU utilisation from os.cpus() tick deltas. os.loadavg() is
// [0,0,0] on Windows and pidusage(process.pid) only covers this daemon
// process, so the delta sampler is the only real system figure available.
let cpuTickSample = null;
let cpuUsagePercent = null;

function sampleCpuUsage() {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle +
      (t.irq || 0) + (t.softirq || 0) + (t.dpc || 0) + (t.interrupt || 0);
  }
  const prev = cpuTickSample;
  cpuTickSample = { idle, total };
  if (!prev || total <= prev.total) return;
  const deltaTotal = total - prev.total;
  if (deltaTotal <= 0) return;
  cpuUsagePercent = Math.max(0, Math.min(100, Math.round((1 - (idle - prev.idle) / deltaTotal) * 1000) / 10));
}
sampleCpuUsage();
setInterval(sampleCpuUsage, 2000).unref();

// ------------------------------------------------------------
// Command poll loop
// ------------------------------------------------------------
let polling = false;
let stopping = false;

async function pollCommands() {
  if (polling || stopping) return;
  polling = true;
  try {
    const r = await panelFetch('GET', `/api/nodes/${config.nodeId}/commands/next`, undefined, 10000);
    if (r.status !== 200 || !r.data || !r.data.command) {
      return;
    }
    const cmd = r.data.command;
    log(`[command] received #${cmd.id} action=${cmd.action} server=${cmd.serverId || '-'}`);
    let result = { ok: true, result: {} };
    let lastProgressAt = 0;
    const reportProgress = (percent, current, total, message) => {
      const now = Date.now();
      if (percent < 100 && now - lastProgressAt < 300) return;
      lastProgressAt = now;
      panelFetch(
        'POST',
        `/api/nodes/${config.nodeId}/commands/${cmd.id}/progress`,
        { percent: Math.round(percent), current, total, message: String(message || '') },
        5000
      ).catch(() => {});
    };
    try {
      result = await executeCommand(cmd, reportProgress);
    } catch (err) {
      log(`[command] #${cmd.id} FAILED:`, err.message);
      result = { ok: false, error: err.message };
    }
    await panelFetch(
      'POST',
      `/api/nodes/${config.nodeId}/commands/${cmd.id}/result`,
      { ok: result.ok, result: result.result || {}, error: result.error || null },
      15000
    );
    log(`[command] #${cmd.id} reported ok=${result.ok}`);
  } catch (err) {
    log(`[poll] error:`, err.message);
  } finally {
    polling = false;
  }
}

// ------------------------------------------------------------
// Command dispatch
// ------------------------------------------------------------
async function executeCommand(cmd, onProgress) {
  const { action, serverId, payload } = cmd;
  switch (action) {
    case 'create':             return await cmdCreate(serverId, payload);
    case 'start':              return await cmdStart(serverId, payload);
    case 'stop':               return await cmdStop(serverId, payload);
    case 'restart':            return await cmdRestart(serverId, payload);
    case 'reinstall':          return await cmdReinstall(serverId, payload);
    case 'delete':             return await cmdDelete(serverId, payload);
    case 'stats':              return await cmdStats(serverId);
    case 'logs':               return await cmdLogs(serverId, payload);
    case 'player-list':        return await cmdPlayerList(serverId);
    case 'player-action':      return await cmdPlayerAction(serverId, payload);
    case 'plugin-list':        return await cmdPluginList(serverId);
    case 'plugin-install':     return await cmdPluginInstall(serverId, payload);
    case 'plugin-delete':      return await cmdPluginDelete(serverId, payload);
    case 'plugin-upload':      return await cmdPluginUpload(serverId, payload);
    case 'mod-list':           return await cmdListDirAddons(serverId, 'mods');
    case 'mod-install':        return await cmdInstallDirAddon(serverId, 'mods', payload, '.jar');
    case 'datapack-list':      return await cmdListDirAddons(serverId, path.join('world', 'datapacks'));
    case 'datapack-install':   return await cmdInstallDirAddon(serverId, path.join('world', 'datapacks'), payload, '.zip');
    case 'modpack-install':    return await cmdModpackInstall(serverId, payload);
    case 'install-jar':        return await cmdInstallJar(serverId, payload);
    case 'node-exec':          return await cmdNodeExec(payload);
    case 'file-list':          return await cmdFileList(serverId, payload);
    case 'file-read':          return await cmdFileRead(serverId, payload);
    case 'file-write':         return await cmdFileWrite(serverId, payload);
    case 'file-delete':        return await cmdFileDelete(serverId, payload, onProgress);
    case 'file-upload':        return await cmdFileUpload(serverId, payload);
    case 'file-pull':          return await cmdFilePull(serverId, payload, onProgress);
    case 'file-create':        return await cmdFileCreate(serverId, payload);
    case 'file-rename':        return await cmdFileRename(serverId, payload);
    case 'file-zip':           return await cmdFileZip(serverId, payload);
    case 'file-unzip':         return await cmdFileUnzip(serverId, payload);
    case 'file-bulk-zip':      return await cmdFileBulkZip(serverId, payload);
    case 'file-extract':       return await cmdFileExtract(serverId, payload, onProgress);
    case 'file-download':      return await cmdFileDownload(serverId, payload);
    case 'console-command':    return await cmdConsoleCommand(serverId, payload);
    case 'lifetime-players':   return await cmdLifetimePlayers(serverId);
    case 'player-data':        return await cmdPlayerData(serverId, payload.uuid);
    case 'world-list':         return await cmdWorldList(serverId);
    case 'world-delete':       return await cmdWorldDelete(serverId, payload);
    case 'world-upload':       return await cmdWorldUpload(serverId, payload);
    case 'world-install':      return await cmdWorldInstall(serverId, payload);
    case 'world-rename':       return await cmdWorldRename(serverId, payload);
    case 'world-switch':       return await cmdWorldSwitch(serverId, payload);
    case 'backup-create':      return await cmdBackupCreate(serverId, payload);
    case 'backup-delete':      return await cmdBackupDelete(serverId, payload);
    case 'restore-backup':     return await cmdRestoreBackup(serverId, payload);
    case 'server-backup-delete': return await cmdServerBackupDelete(serverId, payload);
    case 'properties-read':    return await cmdPropertiesRead(serverId);
    case 'properties-save':    return await cmdPropertiesSave(serverId, payload);
    case 'properties-reset':   return await cmdPropertiesReset(serverId, payload);
    case 'port-update':        return await cmdPortUpdate(serverId, payload);
    case 'allocation-sync':    return await cmdAllocationSync(serverId, payload);
    case 'update-agent':       return await cmdUpdateAgent(payload);
    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

// ------------------------------------------------------------
// Path safety
// ------------------------------------------------------------
function isPathInside(base, full) {
  const rel = path.relative(base, full);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function serverDir(serverId) {
  const dir = path.resolve(SERVERS_ROOT, String(serverId));
  if (!isPathInside(SERVERS_ROOT, dir)) throw new Error('Invalid server path');
  return dir;
}

function safeJoin(serverId, relPath = '') {
  const raw = String(relPath || '');
  if (raw.includes('\0')) throw new Error('Invalid path');
  const base = serverDir(serverId);
  const full = path.resolve(base, raw.replace(/^[/\\]+/, ''));
  if (!isPathInside(base, full)) throw new Error('Path escapes server directory');
  return full;
}

// Returns a free folder name inside the server dir: name, name-2, name-3, ...
function uniqueTarget(serverId, name) {
  let candidate = name;
  let i = 2;
  while (fs.existsSync(safeJoin(serverId, candidate))) {
    candidate = `${name}-${i}`;
    i++;
  }
  return { name: candidate, target: safeJoin(serverId, candidate) };
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

// Recursively find a file by name under root
function findFile(root, filename) {
  let found = null;
  const stack = [root];
  while (stack.length && !found) {
    const dir = stack.pop();
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
    for (const it of items) {
      const p = path.join(dir, it.name);
      if (it.isDirectory()) stack.push(p);
      else if (it.name === filename) { found = p; break; }
    }
  }
  return found;
}

// Post-extraction normalization:
//  - Reject archives that contain no level.dat anywhere (not a real Minecraft world)
//  - Flatten wrapper folder(s) so the world files (level.dat, region, ...) sit directly in the target
function normalizeWorldExtraction(target) {
  if (!findFile(target, 'level.dat')) {
    fs.rmSync(target, { recursive: true, force: true });
    throw new Error('Not a valid Minecraft world: no level.dat found inside the archive');
  }
  let guard = 0;
  while (guard++ < 10 && !fs.existsSync(path.join(target, 'level.dat'))) {
    const lvl = findFile(target, 'level.dat');
    if (!lvl) break;
    const parts = path.relative(target, lvl).split(path.sep);
    if (parts.length <= 1) break;
    const wrapper = path.join(target, parts[0]);
    for (const item of fs.readdirSync(wrapper)) {
      try { fs.renameSync(path.join(wrapper, item), path.join(target, item)); } catch (e) {}
    }
    try { fs.rmdirSync(wrapper); } catch (e) {}
  }
  if (!fs.existsSync(path.join(target, 'level.dat'))) {
    fs.rmSync(target, { recursive: true, force: true });
    throw new Error('Not a valid Minecraft world: level.dat must be at the archive root or inside a single folder');
  }
}

// ------------------------------------------------------------
// SSRF protection for URL downloads (plugins, worlds, file pull)
// ------------------------------------------------------------
function isPrivateIpv4(ip) {
  const parts = String(ip).split('.').map(Number);
  if (parts.length !== 4 || parts.some(p => !Number.isInteger(p) || p < 0 || p > 255)) return true;
  const [a, b] = parts;
  if (a === 127 || a === 0 || a === 10) return true;          // loopback/self, "this" net, private
  if (a === 172 && b >= 16 && b <= 31) return true;           // private
  if (a === 192 && b === 168) return true;                    // private
  if (a === 169 && b === 254) return true;                    // link-local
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
    throw new Error('Only http(s) URLs are allowed');
  }
  const host = String(u.hostname || '').replace(/^\[|\]$/g, '');
  if (!host) throw new Error('Invalid URL host');
  const results = await dns.promises.lookup(host, { all: true });
  for (const r of results) {
    const privateAddr = r.family === 4 ? isPrivateIpv4(r.address) : isPrivateIpv6(r.address);
    if (privateAddr) throw new Error('Private or internal addresses are not allowed');
  }
  return u.toString();
}

// ------------------------------------------------------------
// SERVER LIFECYCLE
// ------------------------------------------------------------
const SERVER_DOWNLOADERS = {
  vanilla: async (version) => {
    const manifest = (await axios.get('https://launchermeta.mojang.com/mc/game/version_manifest.json')).data;
    const v = version === 'latest' ? manifest.latest.release : version;
    const entry = manifest.versions.find(x => x.id === v);
    if (!entry) throw new Error(`Vanilla version ${v} not found`);
    const meta = (await axios.get(entry.url)).data;
    return { url: meta.downloads.server.url, version: v, filename: 'server.jar' };
  },
  paper: async (version) => {
    try {
      const userAgent = 'MinecraftPanel/1.0.0 (https://github.com/anuragbiswas9733832815-boop/AegisPanel)';
      
      // Parse version and optional build number (e.g., "1.21.4-150" or "1.21.4")
      let targetVersion = version;
      let targetBuild = null;
      
      if (version && version.includes('-')) {
        const parts = version.split('-');
        targetVersion = parts[0];
        targetBuild = parseInt(parts[1], 10);
      }
      
      if (version === 'latest' || !version) {
        // Fetch all available Paper versions using new v3 API
        const projects = (await axios.get('https://fill.papermc.io/v3/projects/paper', { 
          timeout: 10000,
          headers: { 'User-Agent': userAgent }
        })).data;
        
        if (!projects.versions) {
          throw new Error('No Paper versions available from API');
        }
        
        // Get latest version (versions is an object with version groups)
        const allVersions = [];
        Object.values(projects.versions).forEach(group => {
          if (Array.isArray(group)) {
            allVersions.push(...group);
          }
        });
        
        if (allVersions.length === 0) {
          throw new Error('No Paper versions available');
        }
        
        targetVersion = allVersions[0]; // Latest version
      }
      
      // Fetch builds for this version using new v3 API
      const builds = (await axios.get(`https://fill.papermc.io/v3/projects/paper/versions/${targetVersion}/builds`, {
        timeout: 10000,
        headers: { 'User-Agent': userAgent }
      })).data;
      
      if (!Array.isArray(builds) || builds.length === 0) {
        throw new Error(`No Paper builds found for version ${targetVersion}`);
      }
      
      // Get the build to use (latest or specified)
      let build;
      if (targetBuild) {
        build = builds.find(b => b.id === targetBuild);
        if (!build) {
          console.error(`[download] Paper build ${targetBuild} not found, using latest`);
          build = builds[0]; // Latest build first in new API
        }
      } else {
        build = builds[0]; // Latest build
      }
      
      // Extract download URL from new v3 API structure
      const downloadUrl = build.downloads?.['server:default']?.url;
      if (!downloadUrl) {
        throw new Error(`No download URL found for Paper ${targetVersion} build ${build.id}`);
      }
      
      return {
        url: downloadUrl,
        version: targetVersion,
        buildNumber: build.id,
        filename: 'server.jar',
      };
    } catch (err) {
      throw new Error(`Failed to download Paper: ${err.message}`);
    }
  },
  purpur: async (version) => {
    const projects = (await axios.get('https://api.purpurmc.org/v2/purpur')).data;
    const v = version === 'latest' ? projects.versions[projects.versions.length - 1] : version;
    const latest = (await axios.get(`https://api.purpurmc.org/v2/purpur/${v}/latest`)).data;
    return { url: `https://api.purpurmc.org/v2/purpur/${v}/${latest.build}/download`, version: v, filename: 'server.jar' };
  },
  velocity: async (version) => {
    const projects = (await axios.get('https://api.papermc.io/v2/projects/velocity')).data;
    const v = version === 'latest' ? projects.versions[projects.versions.length - 1] : version;
    const builds = (await axios.get(`https://api.papermc.io/v2/projects/velocity/versions/${v}/builds`)).data;
    const build = builds.builds[builds.builds.length - 1];
    return {
      url: `https://api.papermc.io/v2/projects/velocity/versions/${v}/builds/${build.build}/downloads/velocity-${v}-${build.build}.jar`,
      version: v, filename: 'server.jar',
    };
  },
  waterfall: async (version) => {
    const projects = (await axios.get('https://api.papermc.io/v2/projects/waterfall')).data;
    const v = version === 'latest' ? projects.versions[projects.versions.length - 1] : version;
    const builds = (await axios.get(`https://api.papermc.io/v2/projects/waterfall/versions/${v}/builds`)).data;
    const build = builds.builds[builds.builds.length - 1];
    return {
      url: `https://api.papermc.io/v2/projects/waterfall/versions/${v}/builds/${build.build}/downloads/waterfall-${v}-${build.build}.jar`,
      version: v, filename: 'server.jar',
    };
  },
  fabric: async (version) => {
    const gameVersions = (await axios.get('https://meta.fabricmc.net/v2/versions/game')).data;
    const v = version === 'latest' ? gameVersions.find(x => x.stable)?.version : version;
    const loaders = (await axios.get('https://meta.fabricmc.net/v2/versions/loader')).data;
    return { url: `https://meta.fabricmc.net/v2/versions/loader/${v}/${loaders[0].version}/server/jar`, version: v, filename: 'server.jar' };
  },
  quilt: async (version) => {
    const gameVersions = (await axios.get('https://meta.quiltmc.org/v3/versions/game')).data;
    const v = version === 'latest' ? gameVersions.find(x => x.stable)?.version : version;
    const loaders = (await axios.get('https://meta.quiltmc.org/v3/versions/loader')).data;
    return { url: `https://meta.quiltmc.org/v3/versions/loader/${v}/${loaders[0].version}/server/jar`, version: v, filename: 'server.jar' };
  },
  forge: async (version) => {
    if (version === 'latest') throw new Error('Forge requires explicit version');
    return {
      url: `https://maven.minecraftforge.net/net/minecraftforge/forge/${version}/forge-${version}-installer.jar`,
      version, filename: 'forge-installer.jar', postInstall: 'forge',
    };
  },
  bungeecord: async () => ({
    url: 'https://ci.md-5.net/job/BungeeCord/lastSuccessfulBuild/artifact/bootstrap/target/BungeeCord.jar',
    version: 'latest', filename: 'server.jar',
  }),
  mohist: async (version) => {
    if (version === 'latest') throw new Error('Mohist requires explicit version');
    return { url: `https://mohistmc.com/api/v2/projects/mohist/${version}/builds/latest/download`, version, filename: 'server.jar' };
  },
};

async function downloadServer(serverId, serverType, version) {
  const dl = SERVER_DOWNLOADERS[serverType];
  if (!dl) throw new Error(`Unsupported server type: ${serverType}`);
  const info = await dl(version);
  const dir = serverDir(serverId);
  ensureDir(dir);
  const target = path.join(dir, info.filename);
  log(`[download] ${serverType} ${info.version} from ${info.url}`);
  const res = await axios({ url: info.url, method: 'GET', responseType: 'stream', timeout: 300000, maxRedirects: 10,
    headers: { 'User-Agent': 'MinecraftPanelAgent/1.0' } });
  await new Promise((resolve, reject) => {
    const w = fs.createWriteStream(target);
    res.data.pipe(w);
    res.data.on('error', reject);
    w.on('finish', resolve);
    w.on('error', reject);
  });
  log(`[download] saved ${target} (${fs.statSync(target).size} bytes)`);
  if (info.isZip) {
    log(`[download] extracting ${info.filename}`);
    await new Promise((resolve, reject) => {
      fs.createReadStream(target).pipe(unzipper.Extract({ path: dir })).on('close', resolve).on('error', reject);
    });
    fs.unlinkSync(target);
  }
  if (info.postInstall === 'forge') {
    log(`[download] running forge installer`);
    await runProcess('java', ['-jar', path.basename(target), '--installServer'], dir, 300000);
  }
  return info;
}

async function ensureEula(serverId) {
  const eula = safeJoin(serverId, 'eula.txt');
  if (!fs.existsSync(eula)) fs.writeFileSync(eula, 'eula=true\n');
}

async function writeDefaultConfig(serverId, serverType, port, name) {
  const dir = serverDir(serverId);
  if (['vanilla', 'paper', 'purpur', 'spigot', 'bukkit', 'fabric', 'forge', 'quilt', 'mohist', 'catserver'].includes(serverType)) {
    const p = path.join(dir, 'server.properties');
    if (!fs.existsSync(p)) {
      fs.writeFileSync(p, `server-port=${port}\nserver-ip=\nmotd=${name || 'Minecraft Server'}\nonline-mode=true\nmax-players=20\nview-distance=10\nsimulation-distance=10\n`);
    } else {
      const cur = parseProperties(fs.readFileSync(p, 'utf8'));
      const updates = {
        'server-port': port,
        'server-ip': '',
        'motd': cur['motd'] || name || 'Minecraft Server',
        'online-mode': cur['online-mode'] !== undefined ? cur['online-mode'] : 'true',
        'max-players': cur['max-players'] || 20,
        'view-distance': cur['view-distance'] || 10,
        'simulation-distance': cur['simulation-distance'] || 10
      };
      applyPropertyUpdates(p, updates);
    }
  } else if (serverType === 'velocity') {
    const p = path.join(dir, 'velocity.toml');
    if (!fs.existsSync(p)) {
      fs.writeFileSync(p, `# Velocity configuration\nbind = "0.0.0.0:${port}"\nmotd = "${name || 'Velocity'}"\nshow-max-players = 500\nonline-mode = true\nplayer-info-forwarding-mode = "MODERN"\n[servers]\nlobby = "localhost:25565"\ntry = ["lobby"]\n`);
    } else {
      let c = fs.readFileSync(p, 'utf8');
      c = c.replace(/bind\s*=\s*"[^"]*"/g, `bind = "0.0.0.0:${port}"`);
      fs.writeFileSync(p, c);
    }
  } else if (serverType === 'bungeecord' || serverType === 'waterfall') {
    const p = path.join(dir, 'config.yml');
    if (!fs.existsSync(p)) {
      fs.writeFileSync(p, `listeners:\n- host: 0.0.0.0:${port}\n  motd: 'BungeeCord'\n  max_players: 100\nonline_mode: true\n`);
    } else {
      let c = fs.readFileSync(p, 'utf8');
      c = c.replace(/host:\s*[^\n\r]*/g, `host: 0.0.0.0:${port}`);
      fs.writeFileSync(p, c);
    }
  } else if (serverType === 'bedrock') {
    const p = path.join(dir, 'server.properties');
    if (!fs.existsSync(p)) {
      fs.writeFileSync(p, `server-port=${port}\nserver-portv6=${port}\nserver-name=${name || 'Bedrock Server'}\n`);
    } else {
      applyPropertyUpdates(p, { 'server-port': port, 'server-portv6': port, 'server-name': name || 'Bedrock Server' });
    }
  } else if (serverType === 'nukkit') {
    const p = path.join(dir, 'nukkit.yml');
    if (!fs.existsSync(p)) fs.writeFileSync(p, `server-port: ${port}\nserver-ip: "0.0.0.0"\n`);
  }
}

function parseProperties(content) {
  const out = {};
  content.split('\n').forEach(line => {
    line = line.trim();
    if (!line || line.startsWith('#')) return;
    const idx = line.indexOf('=');
    if (idx === -1) return;
    const k = line.slice(0, idx).trim();
    let v = line.slice(idx + 1).trim();
    if (v === 'true' || v === 'false') v = v === 'true';
    else if (/^-?\d+$/.test(v)) v = parseInt(v, 10);
    out[k] = v;
  });
  return out;
}

// server.properties line order, comments and line endings belong to the file,
// not to the panel. Only the keys in `updates` are rewritten in place; every
// other line is copied verbatim so Minecraft's own header stays intact.
function applyPropertyUpdates(filePath, updates) {
  const clean = {};
  for (const [key, value] of Object.entries(updates || {})) {
    if (!/^[A-Za-z0-9_.\-]+$/.test(key)) continue;
    if (value === null || value === undefined) clean[key] = '';
    else if (typeof value === 'boolean') clean[key] = value ? 'true' : 'false';
    else clean[key] = String(value);
  }

  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const applied = new Set();
  const lines = existing.split(/\r?\n/).map(line => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const idx = trimmed.indexOf('=');
    if (idx < 0) return line;
    const key = trimmed.slice(0, idx).trim();
    if (!(key in clean)) return line;
    applied.add(key);
    return `${key}=${clean[key]}`;
  });

  for (const [key, value] of Object.entries(clean)) {
    if (applied.has(key)) continue;
    lines.push(`${key}=${value}`);
  }

  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  fs.writeFileSync(filePath, lines.join(eol) + eol, 'utf8');
  return Object.keys(clean).length;
}

async function cmdCreate(serverId, payload) {
  const dir = serverDir(serverId);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) {
    // Re-run create = reinstall (preserve config files)
    log(`[create] server ${serverId} already exists; refreshing software`);
  }
  ensureDir(dir);
  const type = payload.serverType || 'vanilla';
  const version = payload.version || 'latest';
  const port = payload.port || 25565;
  const name = payload.name || `Server-${serverId}`;
  const ram = payload.ram || 1024;
  const disk = payload.disk || 10240;  // in MB
  
  const dirPath = serverDir(serverId);
  if (payload.egg) {
    const egg = payload.egg;
    if (!eggDockerAvailable()) {
      throw new Error('Docker is required for egg servers — install Docker on this node (e.g. apt install docker.io) and restart the agent');
    }
    if (egg.install && egg.install.script) {
      await eggRunInstall(serverId, egg, dirPath);
    } else {
      log(`[egg] server ${serverId}: no trusted install script — skipping install step`);
    }
    // Pelican semantics: the install script may generate server.properties — patch AFTER it runs.
    applyEggConfigFiles(dirPath, egg.config_files, { port, env: egg.env || {} });
    if (Array.isArray(egg.features) && egg.features.includes('eula')) await ensureEula(serverId);
    writeTypeMarker(dirPath, { key: egg.egg_key || 'egg', configTemplate: 'none', egg: true });
    fs.writeFileSync(path.join(dir, '.ram_mb'), String(ram), 'utf8');
    fs.writeFileSync(path.join(dir, '.disk_mb'), String(disk), 'utf8');
    await eggFixPermissions(dirPath, 'create', (egg.install && egg.install.image) || egg.image);
    log(`[create] egg server ${serverId} ready (${egg.egg_key || 'egg'}, port ${port})`);
    return { ok: true, result: { serverId, type: 'egg', egg: egg.egg_key || 'egg', port } };
  }
  if (payload.runtime && APP_RUNTIME_KINDS.includes(String(payload.runtime.kind || ''))) {
    const dir = serverDir(serverId);
    const kind = String(payload.runtime.kind);
    const fallbackNumber = (filePath, fallback) => {
      try {
        const v = Number(fs.readFileSync(path.join(dir, filePath), 'utf8').trim());
        return Number.isFinite(v) && v > 0 ? v : fallback;
      } catch { return fallback; }
    };
    // cmdCreate passes ram/disk/port; reinstall does not — reuse persisted values there
    const ramOut = (typeof ram !== 'undefined' && ram) ? ram : fallbackNumber('.ram_mb', 1024);
    const diskOut = (typeof disk !== 'undefined' && disk) ? disk : fallbackNumber('.disk_mb', 10240);
    const portOut = (payload.port !== undefined && Number(payload.port) > 0)
      ? Number(payload.port)
      : (readRuntimePort(dir) || (typeof port !== 'undefined' ? Number(port) : 0) || 25565);
    let note = '';
    let markerVenv = null;
    if (kind === 'static') {
      const www = path.join(dir, 'www');
      ensureDir(www);
      const indexPath = path.join(www, 'index.html');
      if (!fs.existsSync(indexPath)) {
        const safeName = String(name).replace(/[<&>]/g, '');
        fs.writeFileSync(indexPath, `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${safeName}</title>\n<style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#0f172a;color:#e2e8f0}main{text-align:center;padding:2rem}code{background:#1e293b;padding:2px 8px;border-radius:6px}</style>\n</head>\n<body>\n<main>\n<h1>${safeName}</h1>\n<p>Your site is ready. Upload your HTML/CSS/JS into <code>www/</code> via the Files tab, then restart.</p>\n</main>\n</body>\n</html>\n`, 'utf8');
        note = 'placeholder www/index.html created — upload your site via the Files tab';
      }
    } else if (kind === 'nodeapp') {
      if (fs.existsSync(path.join(dir, 'package.json'))) {
        try {
          await runNpmInstall(dir);
          note = 'npm install completed';
        } catch (npmErr) {
          note = `npm install failed (${npmErr.message}) — fix dependencies and reinstall`;
          log(`[runtime] nodeapp npm install for server ${serverId} failed: ${npmErr.message}`);
        }
      } else {
        note = 'no package.json — upload your app, then reinstall to run npm install';
      }
    } else if (kind === 'pythonapp') {
      const want = String((payload.runtime && payload.runtime.python) || 'any');
      const resolved = resolvePythonBinary(want);
      if (!resolved) {
        note = `no Python runtime found on this node (wanted ${want}) — install python3 + python3-pip (or ensurepip) and reinstall`;
        log(`[runtime] pythonapp for server ${serverId}: no python3 interpreter found (wanted ${want})`);
      } else {
        const pyHint = pythonVersionHint(resolved);
        if (pyHint) log(`[runtime] pythonapp for server ${serverId}: ${pyHint}`);
        if (fs.existsSync(path.join(dir, 'requirements.txt'))) {
          try {
            let pipBin = null;
            let venvErr = null;
            try {
              pipBin = await ensureVenv(dir, resolved);
            } catch (err) {
              venvErr = err;
              log(`[runtime] pythonapp for server ${serverId}: venv creation failed (${err.message}) — falling back to --user install`);
            }
            if (pipBin) {
              await runPipInstall(dir, pipBin);
              markerVenv = resolved.version || true;
              note = `pip install completed (.venv — created with ${resolved.version || resolved.bin})`;
            } else {
              await runPipInstall(dir, resolved.bin, ['--user']);
              note = `pip install completed (${resolved.bin} --user; venv unavailable: ${venvErrMessageSafe(venvErr)})`;
            }
          } catch (pipErr) {
            note = `pip install failed (${pipErr.message}) — fix requirements.txt and reinstall`;
            log(`[runtime] pythonapp pip install for server ${serverId} failed: ${pipErr.message}`);
          }
        } else {
          note = 'no requirements.txt — upload your app, then reinstall to run pip install';
        }
      }
    }
    fs.writeFileSync(path.join(dir, RUNTIME_MARKER), JSON.stringify({ kind, python: kind === 'pythonapp' ? String((payload.runtime && payload.runtime.python) || 'any') : undefined, ...(kind === 'pythonapp' && markerVenv ? { venvPython: resolvedPythonVersionForMarker(markerVenv) } : {}), updatedAt: new Date().toISOString() }) + '\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.port'), String(portOut), 'utf8');
    writeTypeMarker(dir, { key: kind, configTemplate: 'none', runtime: true });
    fs.writeFileSync(path.join(dir, '.ram_mb'), String(ramOut), 'utf8');
    fs.writeFileSync(path.join(dir, '.disk_mb'), String(diskOut), 'utf8');
    log(`[create] app runtime ${kind} ready for server ${serverId} (port ${portOut})${note ? ' — ' + note : ''}`);
    return { ok: true, result: { serverId, type: kind, port: portOut, note } };
  }
  if (payload.custom_download) {
    await installCustomServer(serverId, {
      url: payload.custom_download,
      filename: payload.custom_filename || 'server.jar',
      configTemplate: payload.custom_config || 'mc_properties',
      typeKey: payload.custom_key || 'custom'
    });
    if (String(payload.custom_config || 'mc_properties') === 'mc_properties') await ensureEula(serverId);
    writeDefaultConfig(serverId, templateToBuiltin(payload.custom_config || 'mc_properties'), port, name);
  } else {
    await downloadServer(serverId, type, version);
    await ensureEula(serverId);
    writeDefaultConfig(serverId, type, port, name);
    writeTypeMarker(dirPath, { key: type, configTemplate: templateForBuiltin(type) });
  }
  
  // Write allocated RAM and DISK to files for stats calculation
  fs.writeFileSync(path.join(dir, '.ram_mb'), String(ram), 'utf8');
  fs.writeFileSync(path.join(dir, '.disk_mb'), String(disk), 'utf8');
  
  log(`[create] server ${serverId} ready (${type} ${version}, port ${port}, ram ${ram}MB, disk ${disk}MB)`);
  return { ok: true, result: { serverId, type, version, port } };
}

async function cmdStart(serverId, payload) {
  if (serverProcesses.has(serverId)) {
    return { ok: true, result: { alreadyRunning: true } };
  }
  const dir = serverDir(serverId);
  if (!fs.existsSync(dir)) throw new Error('Server directory missing; reinstall first');
  // Collected in the egg branch below and injected into the console buffer
  // right after it exists — the console is what the user reads, and a
  // permission failure used to be visible only in this agent's log.
  let eggPermNote = null;
  let runtimeNote = null;

  // CRITICAL: Validate and enforce server port from payload BEFORE starting
  const typeMarker = readTypeMarker(dir);
  const skipProps = typeMarker && String(typeMarker.configTemplate || '') === 'none';
  if (payload.port && !skipProps) {
    try {
      const propsFile = path.join(dir, 'server.properties');
      if (fs.existsSync(propsFile)) {
        const content = fs.readFileSync(propsFile, 'utf8');
        const props = parseProperties(content);

        if (String(props['server-port']) !== String(payload.port)) {
          log(`[start] Enforcing port ${payload.port} for server ${serverId} (was ${props['server-port']})`);
          applyPropertyUpdates(propsFile, { 'server-port': payload.port });
          log(`[start] ✅ Port corrected in server.properties to ${payload.port}`);
        } else {
          log(`[start] ✅ Port ${payload.port} confirmed in server.properties`);
        }
      }
    } catch (portErr) {
      log(`[start] Warning: Could not validate port in server.properties: ${portErr.message}`);
    }
  }

  logWriteStreams.delete(serverId);
  serverLineBuffers.delete(serverId);

  // Determine type from existing files
  let type = 'vanilla';
  if (fs.existsSync(path.join(dir, 'velocity.toml'))) type = 'velocity';
  else if (fs.existsSync(path.join(dir, 'nukkit.yml'))) type = 'nukkit';
  else if (fs.existsSync(path.join(dir, 'bedrock_server')) || fs.existsSync(path.join(dir, 'bedrock_server.exe'))) type = 'bedrock';

  serverStopFlags.set(serverId, false);
  let child;
  if (payload.egg) {
    const egg = payload.egg;
    if (!eggDockerAvailable()) {
      throw new Error('Docker is required for egg servers — install Docker on this node (e.g. apt install docker.io) and restart the agent');
    }
    // Pelican semantics: config files are patched before EVERY boot.
    applyEggConfigFiles(dir, egg.config_files, { port: payload.port || 25565, env: egg.env || {} });
    // The container runs as the image's non-root user (uid 1000 on stock yolks)
    // while this agent creates files as root — hand the directory over before
    // every boot, not just after install, so files added via the file manager
    // or upload since the last start stay writable too. The outcome is surfaced
    // in the server console (see consoleOutputBuffers below).
    const permOutcome = (await eggFixPermissions(dir, 'start', (egg.install && egg.install.image) || egg.image)) || { ok: true };
    eggPermNote = permOutcome.ok
      ? `[aegispanel] permission check: ${permOutcome.detail || 'server directory is writable by the container user'}\n`
      : `[aegispanel] WARNING: ${permOutcome.detail}\n`;
    const startup = eggSubstitution(egg.startup_raw || '', { port: payload.port || 25565, env: egg.env || {} }).trim();
    if (!startup) throw new Error('Egg startup command is empty — re-import the egg');
    const containerName = eggContainerName(serverId);
    // Runtime layout matches the wings convention eggs are written for:
    // server files at /home/container. /mnt/server and /data are mounted too
    // for eggs that reference those paths (and for backwards compatibility).
    // The startup is run through bash because catalog eggs routinely contain
    // bashisms ([[ … ]]) and ${VAR} expansions resolved from the egg env that
    // the panel injected via -e. Signal stop falls back to docker kill after
    // the usual grace period if bash stays in the foreground.
    // Agent is not root: the server directory was chowned to the agent's own
    // uid/gid (host chown can't touch root-owned install artifacts, so a
    // throwaway root container did it). Start the runtime as the same uid/gid
    // — otherwise the container (image default: non-root `container` user, or
    // root with npm privilege-drop) cannot write the directory again.
    const agentIdentity = eggAgentUidGid();
    const runAsAgent = !!(agentIdentity && !(typeof process.getuid === 'function' && process.getuid() === 0));
    if (runAsAgent) {
      log(`[egg] agent is not root — running the egg container as ${agentIdentity.uid}:${agentIdentity.gid} so it matches the directory ownership`);
    }
    const dockerArgs = [
      'run', '--rm', '-i',
      '--name', containerName,
      '--network', 'host',
      ...(runAsAgent ? ['--user', `${agentIdentity.uid}:${agentIdentity.gid}`] : []),
      '-v', `${dir}:/home/container`,
      '-v', `${dir}:/mnt/server`,
      '-v', `${dir}:/data`,
      '-w', '/home/container',
      ...eggEnvArgs(egg.env || {}),
      String(egg.image || ''),
      '/bin/bash', '-c', startup
    ];
    log(`[egg] starting ${containerName} from ${egg.image}: ${startup}`);
    child = spawn('docker', dockerArgs, {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env }
    });
    type = 'egg';
  } else if (payload.runtime || readRuntimeMarker(dir)) {
    const rt = payload.runtime || readRuntimeMarker(dir) || {};
    const kind = String(rt.kind || 'static');
    const rtPort = Number(payload.port) || readRuntimePort(dir) || 25565;
    // Dependencies before boot: see installRuntimeDeps. Never blocks the start.
    try {
      const wantPython = String((rt && rt.python) || (payload.runtime && payload.runtime.python) || 'any');
      const depNote = await installRuntimeDeps(dir, rt, { python: wantPython });
      if (depNote) appendConsoleOutput(Buffer.from('[aegispanel] dependencies: ' + depNote + '\n'));
      log('[runtime] dependencies for ' + kind + ': ' + (depNote || 'nothing to do'));
    } catch (depErr) {
      const msg = depErr && depErr.message ? String(depErr.message).split('\n')[0] : String(depErr);
      appendConsoleOutput(Buffer.from('[aegispanel] dependencies: install FAILED — ' + msg + ' (server will still start; fix it and restart)\n'));
      log('[runtime] dependency install at start failed for server ' + serverId + ': ' + msg);
    }
    if (kind === 'static') {
      const rootDir = path.join(dir, 'www');
      if (!fs.existsSync(rootDir)) throw new Error('Static site directory (www/) is missing — reinstall the server');
      child = spawn(process.execPath, [path.join(__dirname, 'app-runtime.js'), rootDir, String(rtPort)], {
        cwd: dir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PORT: String(rtPort) }
      });
      type = 'static';
      log(`[runtime] static site serving ${rootDir} on port ${rtPort}`);
    } else if (kind === 'nodeapp') {
      const cmd = String(payload.startup_command || '').trim() || 'npm start';
      const parts = cmd.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
      const exe = parts[0];
      if (!exe) throw new Error('App start command is empty');
      const args = parts.slice(1).map(a => a.replace(/^"|"$/g, ''));
      child = spawn(exe, args, {
        cwd: dir,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: process.platform === 'win32',
        // Own process group on POSIX so stop can signal the wrapper (npm)
        // and the app it spawned together instead of orphaning the app.
        detached: process.platform !== 'win32',
        env: { ...process.env, PORT: String(rtPort), SERVER_PORT: String(rtPort), HOST: '0.0.0.0', NODE_ENV: process.env.NODE_ENV || 'production' }
      });
      type = 'nodeapp';
      log(`[runtime] nodeapp starting "${cmd}" with PORT=${rtPort}`);
    } else if (kind === 'pythonapp') {
      const want = String((rt && rt.python) || (payload.runtime && payload.runtime.python) || 'any');
      const resolved = resolvePythonBinary(want);
      if (!resolved) {
        throw new Error(`pythonapp: no Python runtime found on this node (wanted "${want}"). Install python3 (or a versioned interpreter such as python3.12) and restart the agent.`);
      }
      const venvPy = venvPythonPath(dir);
      const markerInfo = readRuntimeMarker(dir) || {};
      const effectiveBin = fs.existsSync(venvPy) ? venvPy : resolved.bin;
      const pyNote = pythonVersionHint(resolved);
      let mismatchNote = null;
      if (fs.existsSync(venvPy) && want !== 'any' && markerInfo.venvPython && markerInfo.venvPython !== 'venv' && !String(markerInfo.venvPython).includes(String(want))) {
        mismatchNote = `runtime selector ${want} but .venv was built with ${markerInfo.venvPython} — reinstall the server to rebuild it with the selected interpreter`;
      }
      runtimeNote = `[aegispanel] python runtime: python ${resolved.version.replace(/^Python /, '')} via ${effectiveBin}${fs.existsSync(venvPy) ? ' (venv)' : ''}${pyNote ? ' — ' + pyNote : ''}${mismatchNote ? ' — WARNING: ' + mismatchNote : ''}\n`;
      // The default start command is `python3 app.py`; when the user picked a
      // specific runtime, make python/python3/py actually mean that interpreter.
      const cmd = String(payload.startup_command || '').trim() || 'python3 app.py';
      const parts = cmd.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
      if (!parts.length || !parts[0]) throw new Error('App start command is empty');
      if (/^(?:python|python3|py)(?:\.\d+)?$/.test(parts[0])) parts[0] = effectiveBin;
      const args = parts.slice(1).map(a => a.replace(/^"|"$/g, ''));
      child = spawn(parts[0], args, {
        cwd: dir,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: process.platform === 'win32',
        // Own process group on POSIX so stop can signal the wrapper (python)
        // and the app it spawned together instead of orphaning the app.
        detached: process.platform !== 'win32',
        env: { ...process.env, PORT: String(rtPort), SERVER_PORT: String(rtPort), HOST: '0.0.0.0', PYTHONUNBUFFERED: '1' }
      });
      type = 'pythonapp';
      log(`[runtime] pythonapp starting "${cmd}" with PORT=${rtPort} (${effectiveBin})`);
    } else {
      throw new Error(`Unknown app runtime kind: ${kind}`);
    }
  } else if (type === 'bedrock') {
    const exe = process.platform === 'win32' ? 'bedrock_server.exe' : path.join(dir, 'bedrock_server');
    if (process.platform !== 'win32' && fs.existsSync(path.join(dir, 'bedrock_server'))) {
      try { fs.chmodSync(path.join(dir, 'bedrock_server'), 0o755); } catch {}
    }
    child = spawn(exe, [], { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
  } else {
    // Find jar
    const jars = fs.readdirSync(dir).filter(f => f.endsWith('.jar') && !f.includes('installer'));
    if (jars.length === 0) throw new Error('No server jar found; reinstall server');
    const jar = jars[0];
    const ram = payload.ram || 1024;
    const xms = Math.max(64, Math.floor(ram / 2));
    
    const javaWant = String((payload && payload.java) || 'any').trim().toLowerCase();
    const javaResolved = resolveJavaBinary(javaWant);
    if (!javaResolved) {
      const tried = 'java' + javaWant + ', /usr/lib/jvm/*' + javaWant + '*/bin/java';
      const msg = `[aegispanel] java runtime: Java ${javaWant} was requested but no matching java binary exists on this node (tried: ${tried}). Install OpenJDK ${javaWant} (e.g. apt install openjdk-${javaWant}-jre-headless) or set the server's Java Runtime back to System default.`;
      appendConsoleOutput(Buffer.from(msg + '\n'));
      log(msg);
      throw new Error(`Java ${javaWant} not found on this node`);
    }
    if (javaWant !== 'any') {
      appendConsoleOutput(Buffer.from(`[aegispanel] java runtime: Java ${javaWant} via ${javaResolved.bin}\n`));
      log(`[java] server ${serverId}: using ${javaResolved.bin} (requested Java ${javaWant})`);
    }

    let startupCmd = payload.startup_command || `java -Xms${xms}M -Xmx${ram}M -jar ${jar} nogui`;
    startupCmd = startupCmd.replace(/{xms}/g, xms).replace(/{ram}/g, ram).replace(/{jar}/g, jar);
    
    const parts = startupCmd.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
    const args = parts.slice(1);
    
    // Spawn java directly (no shell). With shell:true Windows tracks the cmd.exe
    // wrapper instead of the JVM, so pidusage reported ~4 MB RSS and 0% CPU.
    // The binary is the panel's Java Runtime selection (System default -> 'java').
    child = spawn(javaResolved.bin, args, {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, FORCE_COLOR: '1', CLICOLOR_FORCE: '1', TERM: process.env.TERM || 'xterm-256color' } // Encourage ANSI output while keeping native Log4j logging enabled
    });
  }

  serverProcesses.set(serverId, child);
  serverStartTimes.set(serverId, Date.now());
  
  // Persist start time and PID
  const serverDir_persist = serverDir(serverId);
  try {
    fs.writeFileSync(path.join(serverDir_persist, '.server.starttime'), String(Date.now()), 'utf8');
    fs.writeFileSync(path.join(serverDir_persist, '.server.pid'), String(child.pid), 'utf8');
    log(`[start] Persisted start time and PID for server ${serverId} (pid=${child.pid})`);
  } catch (err) {
    log(`[start] Warning: Failed to persist start time/pid for server ${serverId}: ${err.message}`);
  }

  // IMPORTANT: Minecraft's Log4j logger is the single owner of logs/latest.log.
  // Do NOT create, truncate, or write to that file from this agent. Mixing Log4j
  // with process stdout creates duplicate/mangled lines in servers/<id>/logs/latest.log.
  // Keep native Log4j as the sole writer of latest.log, but preserve the raw
  // process output separately for live console ANSI colors.
  const logsDir = path.join(serverDir_persist, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  // Egg containers run as uid 1000 — don't leave a root-owned logs/ in the way
  // of apps that write their own log files into the server directory.
  if (payload.egg) await eggFixPermissions(logsDir, 'logs dir', (payload.egg.install && payload.egg.install.image) || payload.egg.image);
  consoleOutputBuffers.set(serverId, { data: Buffer.alloc(0), baseOffset: 0, totalOffset: 0 });
  const appendConsoleOutput = (chunk) => {
    const state = consoleOutputBuffers.get(serverId);
    if (!state) return;
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    state.data = Buffer.concat([state.data, incoming]);
    state.totalOffset += incoming.length;
    const maxBytes = 2 * 1024 * 1024;
    if (state.data.length > maxBytes) {
      const removeBytes = state.data.length - maxBytes;
      state.data = state.data.subarray(removeBytes);
      state.baseOffset += removeBytes;
    }
  };
  if (eggPermNote) appendConsoleOutput(Buffer.from(eggPermNote));
  if (runtimeNote) appendConsoleOutput(Buffer.from(runtimeNote));
  if (child.stdout) child.stdout.on('data', appendConsoleOutput);
  if (child.stderr) child.stderr.on('data', appendConsoleOutput);

  child.on('exit', (code, signal) => {
    log(`[start] server ${serverId} exited code=${code} signal=${signal}`);
    
    // Close the log stream
    try {
      logStream.end();
    } catch {}
    
    serverProcesses.delete(serverId);
    serverStartTimes.delete(serverId);
    logWriteStreams.delete(serverId);
    serverLineBuffers.delete(serverId);
    consoleOutputBuffers.delete(serverId);
    
    try {
      fs.unlinkSync(path.join(serverDir_persist, '.server.pid'));
    } catch {}
    
    if (!serverStopFlags.get(serverId)) {
      log(`[start] server ${serverId} crashed unexpectedly`);
    }
  });

  return { ok: true, result: { pid: child.pid, type } };
}

function eggStopSignal(scRaw) {
  const sc = String(scRaw || '^C').trim().toUpperCase();
  switch (sc) {
    case '^C': case '^SIGINT': case 'SIGINT': return 'INT';
    case '^TERM': case '^SIGTERM': case 'SIGTERM': return 'TERM';
    case '^KILL': case '^SIGKILL': case 'SIGKILL': return 'KILL';
    case '^STOP': case '^SIGSTOP': case 'SIGSTOP': return 'STOP';
    default: return 'INT';
  }
}

async function cmdStop(serverId, payload) {
  payload = payload || {};
  const child = serverProcesses.get(serverId);
  if (!child) {
    if (payload.egg) {
      // Agent was restarted; kill the orphaned container by its stable name.
      log(`[stop] egg server ${serverId} detached; killing container ${eggContainerName(serverId)}`);
      try {
        require('child_process').spawnSync('docker', ['kill', '--signal=' + eggStopSignal(payload.egg.stop_command), eggContainerName(serverId)], { timeout: 15000 });
        rotateServerLog(serverId);
        return { ok: true, result: { detachedKilled: true, egg: true } };
      } catch (err) {
        log(`[stop] docker kill failed for ${eggContainerName(serverId)}: ${err.message}`);
      }
    }
    // The agent was restarted while the server kept running, so the original
    // stdin pipe is gone and a graceful "stop" cannot be delivered. Terminate
    // the detached JVM that is listening on the server port instead.
    let port = getServerPort(serverId);
    if (!port) port = readRuntimePort(serverDir(serverId));
    const listenerPid = await findListeningPid(port);
    if (!listenerPid) return { ok: true, result: { alreadyStopped: true } };

    log(`[stop] Server ${serverId} is detached (pid=${listenerPid}); terminating process`);
    try {
      process.kill(listenerPid);
      log(`[stop] Detached process ${listenerPid} terminated`);
    } catch (err) {
      // ss(1) can hand us a pid that has just exited (stale listener or a
      // socket in TIME_WAIT still attributed to it). ESRCH means the process
      // is already gone — treat it as stopped instead of failing the stop
      // (and, worse, blocking reinstalls/transfers behind a ghost pid).
      if (err && (err.code === 'ESRCH' || /no such process/i.test(String(err.message || '')))) {
        log(`[stop] Detached pid ${listenerPid} already gone — treating as stopped`);
        try { fs.unlinkSync(path.join(serverDir(serverId), '.server.pid')); } catch {}
        try { fs.unlinkSync(path.join(serverDir(serverId), '.server.starttime')); } catch {}
        rotateServerLog(serverId);
        return { ok: true, result: { alreadyStopped: true } };
      }
      log(`[stop] Failed to terminate detached pid ${listenerPid}: ${err.message}`);
      throw new Error(`Could not stop detached server process: ${err.message}`);
    }

    try { fs.unlinkSync(path.join(serverDir(serverId), '.server.pid')); } catch {}
    try { fs.unlinkSync(path.join(serverDir(serverId), '.server.starttime')); } catch {}
    rotateServerLog(serverId);
    return { ok: true, result: { detachedKilled: true } };
  }
  serverStopFlags.set(serverId, true);
  const force = !!payload.force;
  if (payload.egg) {
    const containerName = eggContainerName(serverId);
    if (force) {
      try { require('child_process').spawnSync('docker', ['kill', containerName], { timeout: 15000 }); } catch (err) { log(`[stop] docker kill failed: ${err.message}`); }
    } else {
      const sc = String(payload.egg.stop_command || '^C').trim();
      if (sc.startsWith('^')) {
        // Signal-style stop (e.g. ^C → SIGINT), the wings convention for eggs
        try { require('child_process').spawnSync('docker', ['kill', '--signal=' + eggStopSignal(sc), containerName], { timeout: 15000 }); } catch (err) { log(`[stop] docker signal failed: ${err.message}`); }
        const stopped = await waitForExit(child, 30000);
        if (!stopped) {
          log(`[stop] graceful egg stop timed out for server ${serverId}; killing container`);
          try { require('child_process').spawnSync('docker', ['kill', containerName], { timeout: 15000 }); } catch {}
        }
      } else {
        // Command-style stop (e.g. "stop"): write the literal command to the console
        try { child.stdin.write(sc + '\n'); } catch {}
        const stopped = await waitForExit(child, 30000);
        if (!stopped) {
          log(`[stop] graceful egg stop timed out for server ${serverId}; killing container`);
          try { require('child_process').spawnSync('docker', ['kill', containerName], { timeout: 15000 }); } catch {}
        }
      }
    }
    rotateServerLog(serverId);
    return { ok: true, result: { egg: true } };
  }
  const runtimeStop = readRuntimeMarker(serverDir(serverId));
  if (runtimeStop) {
    const signalGroup = (signal) => {
      if (process.platform !== 'win32' && child.pid) {
        try { process.kill(-child.pid, signal); return true; } catch {}
      }
      try { child.kill(signal); return true; } catch {}
      return false;
    };
    signalGroup('SIGTERM');
    const stopped = await waitForExit(child, 15000);
    if (!stopped) signalGroup('SIGKILL');
    rotateServerLog(serverId);
    return { ok: true, result: { runtime: runtimeStop.kind, signal: stopped ? 'SIGTERM' : 'SIGKILL' } };
  }
  if (!force) {
    try { child.stdin.write('stop\n'); } catch {}
    const stopped = await waitForExit(child, 30000);
    if (!stopped) {
      log(`[stop] graceful stop timed out for server ${serverId}; killing`);
      try { child.kill('SIGKILL'); } catch {}
    }
  } else {
    try { child.kill('SIGKILL'); } catch {}
  }
  
  // Rotate the log file on server stop
  rotateServerLog(serverId);
  
  return { ok: true, result: {} };
}

async function cmdRestart(serverId, payload) {
  await cmdStop(serverId, { force: payload.force, egg: payload && payload.egg });
  await new Promise(r => setTimeout(r, 2000));
  return await cmdStart(serverId, payload);
}

async function cmdReinstall(serverId, payload) {
  await cmdStop(serverId, { force: true, egg: payload.egg });
  const type = payload.serverType || 'vanilla';
  const version = payload.version || 'latest';
  const port = payload.port || 25565;
  const name = payload.name || `Server-${serverId}`;
  // Only refresh software/config, keep world and player data
  if (payload.egg) {
    const egg = payload.egg;
    if (!eggDockerAvailable()) {
      throw new Error('Docker is required for egg servers — install Docker on this node (e.g. apt install docker.io) and restart the agent');
    }
    if (egg.install && egg.install.script) {
      await eggRunInstall(serverId, egg, serverDir(serverId));
    } else {
      log(`[egg] server ${serverId}: no trusted install script — skipping install step on reinstall`);
    }
    applyEggConfigFiles(serverDir(serverId), egg.config_files, { port, env: egg.env || {} });
    writeTypeMarker(serverDir(serverId), { key: egg.egg_key || 'egg', configTemplate: 'none', egg: true });
    await eggFixPermissions(serverDir(serverId), 'reinstall', (egg.install && egg.install.image) || egg.image);
    return { ok: true, result: { type: 'egg', egg: egg.egg_key || 'egg', reinstalled: true } };
  }
  if (payload.runtime && APP_RUNTIME_KINDS.includes(String(payload.runtime.kind || ''))) {
    const dir = serverDir(serverId);
    const kind = String(payload.runtime.kind);
    const fallbackNumber = (filePath, fallback) => {
      try {
        const v = Number(fs.readFileSync(path.join(dir, filePath), 'utf8').trim());
        return Number.isFinite(v) && v > 0 ? v : fallback;
      } catch { return fallback; }
    };
    // cmdCreate passes ram/disk/port; reinstall does not — reuse persisted values there
    const ramOut = (typeof ram !== 'undefined' && ram) ? ram : fallbackNumber('.ram_mb', 1024);
    const diskOut = (typeof disk !== 'undefined' && disk) ? disk : fallbackNumber('.disk_mb', 10240);
    const portOut = (payload.port !== undefined && Number(payload.port) > 0)
      ? Number(payload.port)
      : (readRuntimePort(dir) || (typeof port !== 'undefined' ? Number(port) : 0) || 25565);
    let note = '';
    let markerVenv = null;
    if (kind === 'static') {
      const www = path.join(dir, 'www');
      ensureDir(www);
      const indexPath = path.join(www, 'index.html');
      if (!fs.existsSync(indexPath)) {
        const safeName = String(name).replace(/[<&>]/g, '');
        fs.writeFileSync(indexPath, `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${safeName}</title>\n<style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#0f172a;color:#e2e8f0}main{text-align:center;padding:2rem}code{background:#1e293b;padding:2px 8px;border-radius:6px}</style>\n</head>\n<body>\n<main>\n<h1>${safeName}</h1>\n<p>Your site is ready. Upload your HTML/CSS/JS into <code>www/</code> via the Files tab, then restart.</p>\n</main>\n</body>\n</html>\n`, 'utf8');
        note = 'placeholder www/index.html created — upload your site via the Files tab';
      }
    } else if (kind === 'nodeapp') {
      if (fs.existsSync(path.join(dir, 'package.json'))) {
        try {
          await runNpmInstall(dir);
          note = 'npm install completed';
        } catch (npmErr) {
          note = `npm install failed (${npmErr.message}) — fix dependencies and reinstall`;
          log(`[runtime] nodeapp npm install for server ${serverId} failed: ${npmErr.message}`);
        }
      } else {
        note = 'no package.json — upload your app, then reinstall to run npm install';
      }
    } else if (kind === 'pythonapp') {
      const want = String((payload.runtime && payload.runtime.python) || 'any');
      const resolved = resolvePythonBinary(want);
      if (!resolved) {
        note = `no Python runtime found on this node (wanted ${want}) — install python3 + python3-pip (or ensurepip) and reinstall`;
        log(`[runtime] pythonapp for server ${serverId}: no python3 interpreter found (wanted ${want})`);
      } else {
        const pyHint = pythonVersionHint(resolved);
        if (pyHint) log(`[runtime] pythonapp for server ${serverId}: ${pyHint}`);
        if (fs.existsSync(path.join(dir, 'requirements.txt'))) {
          try {
            let pipBin = null;
            let venvErr = null;
            try {
              pipBin = await ensureVenv(dir, resolved);
            } catch (err) {
              venvErr = err;
              log(`[runtime] pythonapp for server ${serverId}: venv creation failed (${err.message}) — falling back to --user install`);
            }
            if (pipBin) {
              await runPipInstall(dir, pipBin);
              markerVenv = resolved.version || true;
              note = `pip install completed (.venv — created with ${resolved.version || resolved.bin})`;
            } else {
              await runPipInstall(dir, resolved.bin, ['--user']);
              note = `pip install completed (${resolved.bin} --user; venv unavailable: ${venvErrMessageSafe(venvErr)})`;
            }
          } catch (pipErr) {
            note = `pip install failed (${pipErr.message}) — fix requirements.txt and reinstall`;
            log(`[runtime] pythonapp pip install for server ${serverId} failed: ${pipErr.message}`);
          }
        } else {
          note = 'no requirements.txt — upload your app, then reinstall to run pip install';
        }
      }
    }
    fs.writeFileSync(path.join(dir, RUNTIME_MARKER), JSON.stringify({ kind, python: kind === 'pythonapp' ? String((payload.runtime && payload.runtime.python) || 'any') : undefined, ...(kind === 'pythonapp' && markerVenv ? { venvPython: resolvedPythonVersionForMarker(markerVenv) } : {}), updatedAt: new Date().toISOString() }) + '\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.port'), String(portOut), 'utf8');
    writeTypeMarker(dir, { key: kind, configTemplate: 'none', runtime: true });
    fs.writeFileSync(path.join(dir, '.ram_mb'), String(ramOut), 'utf8');
    fs.writeFileSync(path.join(dir, '.disk_mb'), String(diskOut), 'utf8');
    log(`[create] app runtime ${kind} ready for server ${serverId} (port ${portOut})${note ? ' — ' + note : ''}`);
    return { ok: true, result: { serverId, type: kind, port: portOut, note } };
  }
  if (payload.custom_download) {
    await installCustomServer(serverId, {
      url: payload.custom_download,
      filename: payload.custom_filename || 'server.jar',
      configTemplate: payload.custom_config || 'mc_properties',
      typeKey: payload.custom_key || 'custom'
    });
    if (String(payload.custom_config || 'mc_properties') === 'mc_properties') await ensureEula(serverId);
    writeDefaultConfig(serverId, templateToBuiltin(payload.custom_config || 'mc_properties'), port, name);
    return { ok: true, result: { type: payload.custom_key || 'custom', version, custom: true } };
  }
  await downloadServer(serverId, type, version);
  await ensureEula(serverId);
  writeDefaultConfig(serverId, type, port, name);
  writeTypeMarker(serverDir(serverId), { key: type, configTemplate: templateForBuiltin(type) });
  return { ok: true, result: { type, version } };
}

async function cmdDelete(serverId, payload) {
  await cmdStop(serverId, { force: true, egg: payload && payload.egg });
  const dir = serverDir(serverId);
  if (fs.existsSync(dir)) {
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
  }
  return { ok: true, result: {} };
}

// ------------------------------------------------------------
// Egg servers (imported from github.com/pelican-eggs/eggs)
// ------------------------------------------------------------
// Egg servers run as Docker containers. The panel passes a fully-built spec in
// payload.egg: which image, which env vars, the raw startup line, the stop
// command ('^C'-style signal or a literal console command), the config-file
// auto-patch table, and — only if the admin trusted it — the install script.
// Nothing from the catalog ever reaches this file unreviewed.
const EGG_CFG_SUPPORTED = ['properties', 'ini', 'json', 'file'];
const EGG_NAME_PREFIX = 'aegis-';

function eggContainerName(serverId) {
  return `${EGG_NAME_PREFIX}${serverId}`;
}

// {{server.build.default.port}} / {{server.build.env.VAR}} / {{env.VAR}} / bare {{VAR}}
function eggSubstitution(str, ctx) {
  return String(str == null ? '' : str).replace(/\{\{\s*([^}\s][^}]*?)\s*\}\}/g, (whole, innerRaw) => {
    const inner = String(innerRaw).trim();
    const lower = inner.toLowerCase();
    if (lower === 'server.build.default.port') return String(ctx.port == null ? 25565 : ctx.port);
    let m = /^server\.build\.env\.([A-Za-z_][A-Za-z0-9_]*)$/i.exec(inner) || /^env\.([A-Za-z_][A-Za-z0-9_]*)$/i.exec(inner);
    if (m) {
      const v = ctx.env ? ctx.env[m[1]] : undefined;
      return v == null ? whole : String(v);
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(inner)) {
      const v = ctx.env ? ctx.env[inner] : undefined;
      return v == null ? whole : String(v);
    }
    return whole; // unknown placeholder — leave it visible instead of blanking it
  });
}

function eggDockerAvailable() {
  const res = require('child_process').spawnSync('docker', ['--version'], { timeout: 10000 });
  return !res.error && res.status === 0;
}

// ------------------------------------------------------------
// Egg container permissions
// ------------------------------------------------------------
// pelican/pterodactyl yolks images create a non-root `container` user
// (`useradd -m -d /home/container container` — uid/gid 1000 on stock images)
// and run the entrypoint as that user. This agent may run as root OR as a
// non-root user with access to the docker socket; in both cases the container
// must end up able to write the server directory, otherwise npm dies with
// `EACCES: permission denied, mkdir '/home/container/node_modules'`.
//
// ROOT agent  → host `chown -R 1000:1000` before every container start
//               (wings does the same; stock yolks run as uid 1000). The image
//               runs with its default user, which is that uid.
// NON-ROOT    → the host cannot chown root-owned files (e.g. written by the
//               root install container). Instead, a throwaway ROOT container
//               chowns the tree to the agent's own uid/gid, and the runtime
//               container is then started with `--user <agent-uid>:<agent-gid>`
//               so the two always match. (For the install step this is
//               unnecessary from the inside and impossible from the host, so
//               the same throwaway-root-container trick is used after it.)
//
// Running the container as root instead is deliberately NOT a strategy: npm
// drops lifecycle-script privileges to nobody and breaks the same way.
//
// Eggs whose image uses a different uid than 1000 can set
// eggContainerUid/eggContainerGid in config.json or EGG_CONTAINER_UID /
// EGG_CONTAINER_GID in the environment (applies to the root-agent path).
function eggContainerUidGid() {
  const uid = Number(config.eggContainerUid ?? process.env.EGG_CONTAINER_UID ?? 1000);
  const gid = Number(config.eggContainerGid ?? process.env.EGG_CONTAINER_GID ?? 1000);
  return {
    uid: Number.isFinite(uid) && uid >= 0 ? Math.floor(uid) : 1000,
    gid: Number.isFinite(gid) && gid >= 0 ? Math.floor(gid) : 1000,
  };
}

function eggAgentUidGid() {
  if (typeof process.getuid !== 'function' || typeof process.getgid !== 'function') return null;
  return { uid: process.getuid(), gid: process.getgid() };
}

// Docker daemon is always root: a throwaway root container can chown what a
// non-root host agent cannot. Reuses an image that is almost always already
// local (the egg's install or runtime image) — it does not import anything
// new just to change ownership.
function eggFixPermissionsDocker(dir, uid, gid, image) {
  const img = String(image || '').trim();
  if (!img) return { ok: false, detail: 'no local image available for the chown helper' };
  const res = require('child_process').spawnSync('docker',
    ['run', '--rm', '--user', '0:0', '-v', `${dir}:/eggchown`, img, 'chown', '-R', `${uid}:${gid}`, '/eggchown'],
    { timeout: 240000 });
  if (!res.error && res.status === 0) return { ok: true };
  const detail = res.error ? res.error.message : `exit ${res.status}: ${String(res.stderr || '').trim()}`;
  return { ok: false, detail };
}

// Detect the uid/gid the egg image runs its processes as, so the
// chown below can target the real user instead of guessing 1000. Returns
//   { uid, gid }           — Config.User is numeric (or explicitly root, uid 0)
//   { name }               — Config.User is a name we cannot map without /etc/passwd
//   null                   — image not inspectable (not pulled yet, docker missing)
function eggImageUidGid(image) {
  const img = String(image || '').trim();
  if (!img) return null;
  try {
    const r = require('child_process').spawnSync('docker',
      ['image', 'inspect', '--format', '{{.Config.User}}', img], { timeout: 15000, encoding: 'utf8' });
    if (r.error || r.status !== 0) return null;
    const raw = String(r.stdout || '').trim();
    if (!raw) return { uid: 0, gid: 0, label: 'root (image default)' };
    const m = raw.match(/^(\d+)(?::(\d+))?$/);
    if (m) return { uid: Number(m[1]), gid: m[2] != null ? Number(m[2]) : Number(m[1]), label: `uid ${raw} (image Config.User)` };
    // Named user — resolve through the image's own /etc/passwd
    try {
      const id = require('child_process').spawnSync('docker',
        ['run', '--rm', '--entrypoint', '/bin/sh', img, '-c', `id -u ${/^[a-zA-Z0-9._-]+$/.test(raw) ? raw : ''} && id -g ${/^[a-zA-Z0-9._-]+$/.test(raw) ? raw : ''}`],
        { timeout: 60000, encoding: 'utf8' });
      if (!id.error && id.status === 0) {
        const nums = String(id.stdout || '').trim().split('\n').map(s => Number(s.trim()));
        if (Number.isFinite(nums[0])) return { uid: nums[0], gid: Number.isFinite(nums[1]) ? nums[1] : nums[0], label: `user ${raw} (id -u in image)` };
      }
    } catch {}
    return { name: raw };
  } catch { return null; }
}

// Definitive check: can the container user actually create a file in the
// mounted server directory? Chown success on the host does NOT prove this
// (image may run as another uid, a root process may drop privileges, the
// filesystem may be mounted read-only, user namespaces may remap ids).
// Returns { ok: true } | { ok: false, detail } | { ok: null } — null means
// "could not verify" (no shell in the image), callers should not treat it
// as a failure but should not claim success either.
function eggProbeWrite(dir, uid, gid, image) {
  const img = String(image || '').trim();
  if (!img) return { ok: false, detail: 'no local image available for the write test' };
  const shells = ['/bin/sh', '/bin/bash'];
  for (const shell of shells) {
    try {
      const r = require('child_process').spawnSync('docker',
        ['run', '--rm', '-v', `${dir}:/home/container`, '-w', '/home/container', '--user', `${uid}:${gid}`, '--entrypoint', shell, img,
          '-c', 'touch /home/container/.aegispanel-writetest && rm -f /home/container/.aegispanel-writetest'],
        { timeout: 90000, encoding: 'utf8' });
      if (!r.error && r.status === 0) return { ok: true };
      const err = String((r.stderr || '') + ' ' + (r.stdout || '') || (r.error && r.error.message) || '').trim();
      if (/executable file not found|no such file or directory/i.test(err) && shell === '/bin/sh') continue;
      return { ok: false, detail: (err || `exit ${r.status}`).slice(0, 300) };
    } catch (e) { return { ok: false, detail: e.message }; }
  }
  return { ok: null, detail: 'write test skipped (no /bin/sh or /bin/bash in the image)' };
}

// chown -R the server directory so the egg container can write it. `image`
// is an image that is (almost certainly) already pulled, used both for the
// image-user detection and the throwaway-root-container chown. Returns
// { ok, detail } so callers can surface the outcome in the server console.
// Strategy: try (in order) the operator's EGG_CONTAINER_UID override, the
// uid the image actually declares, and stock yolks' 1000 — chown, then
// VERIFY with an in-container write test. The first candidate whose test
// passes wins. This is what catches "chowned to 1000:1000" lines followed
// by EACCES anyway.
async function eggFixPermissions(dir, reason, image) {
  if (process.platform === 'win32') return { ok: true, detail: 'permission check skipped (windows)' };
  if (!dir || !fs.existsSync(dir)) return { ok: true, detail: 'permission check skipped (directory missing)' };
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  const chownTree = async (uid, gid) => {
    const res = require('child_process').spawnSync('chown', ['-R', `${uid}:${gid}`, dir], { timeout: 180000 });
    if (!res.error && res.status === 0) return { ok: true, method: 'chown' };
    const detail = res.error ? res.error.message : `exit ${res.status}: ${String(res.stderr || '').trim()}`;
    log(`[egg] WARNING: chown -R ${uid}:${gid} ${dir} failed (${detail}); trying Node fallback`);
    try {
      await fsp.chown(dir, uid, gid);
      const walk = async (d) => {
        for (const entry of await fsp.readdir(d, { withFileTypes: true })) {
          const p = path.join(d, entry.name);
          try { await fsp.chown(p, uid, gid); } catch {}
          if (entry.isDirectory()) await walk(p);
        }
      };
      await walk(dir);
      return { ok: true, method: 'Node fallback' };
    } catch (err) {
      const d = eggFixPermissionsDocker(dir, uid, gid, image);
      if (d.ok) return { ok: true, method: 'root container' };
      return { ok: false, detail: `chown failed (${detail}); Node fallback failed (${err.message}); root container failed (${d.detail})` };
    }
  };
  const finish = (candidate, how, probe) => {
    const label = candidate.label || `${candidate.uid}:${candidate.gid}`;
    if (probe && probe.ok === true) {
      log(`[egg] ${dir} chowned to ${candidate.uid}:${candidate.gid} (${how}) — write test passed${reason ? ` (${reason})` : ''}`);
      return { ok: true, detail: `directory chowned to ${candidate.uid}:${candidate.gid} — container write test passed (${label})` };
    }
    if (probe && probe.ok === null) {
      log(`[egg] ${dir} chowned to ${candidate.uid}:${candidate.gid} (${how}) — write test skipped${reason ? ` (${reason})` : ''}`);
      return { ok: true, detail: `directory chowned to ${candidate.uid}:${candidate.gid} (${label}); write test skipped (no shell in image)` };
    }
    return null;
  };
  if (isRoot) {
    // Candidate uids, best information first.
    const candidates = [];
    const seen = new Set();
    const push = (uid, gid, label) => {
      const key = `${uid}:${gid}`;
      if (seen.has(key) || !Number.isFinite(uid)) return;
      seen.add(key);
      candidates.push({ uid, gid, label });
    };
    const overrideSet = config.eggContainerUid != null || process.env.EGG_CONTAINER_UID != null || config.eggContainerGid != null || process.env.EGG_CONTAINER_GID != null;
    if (overrideSet) { const o = eggContainerUidGid(); push(o.uid, o.gid, 'EGG_CONTAINER_UID/GID override'); }
    const detected = eggImageUidGid(image);
    if (detected && detected.name) {
      log(`[egg] WARNING: image declares Config.User "${detected.name}" which could not be resolved to a uid inside the image — falling back to numeric candidates`);
    } else if (detected && detected.uid != null) {
      push(detected.uid, detected.gid != null ? detected.gid : detected.uid, detected.label || 'image Config.User');
    }
    const stock = eggContainerUidGid();
    push(stock.uid, stock.gid, 'stock yolks default');
    push(1000, 1000, 'stock yolks default');
    const probeFailures = [];
    for (const cand of candidates) {
      const ch = await chownTree(cand.uid, cand.gid);
      if (!ch.ok) { probeFailures.push(`${cand.uid}:${cand.gid} → chown failed (${ch.detail})`); continue; }
      const probe = eggProbeWrite(dir, cand.uid, cand.gid, image);
      const done = finish(cand, ch.method, probe);
      if (done) return done;
      probeFailures.push(`${cand.uid}:${cand.gid} → ${probe.detail || 'write test failed'}`);
      log(`[egg] WARNING: ${dir} chowned to ${cand.uid}:${cand.gid} but the container write test failed: ${probe.detail || 'unknown'}`);
    }
    const detail = `no uid works for this image (${probeFailures.join(' | ')}). Run on the node: sudo chown -R <uid-of-container-user>:<gid> "${dir}", or set EGG_CONTAINER_UID/EGG_CONTAINER_GID in the agent config and restart the agent`;
    log(`[egg] WARNING: ${detail}`);
    return { ok: false, detail };
  }
  // Non-root agent: the host cannot chown root-owned files at all, so let a
  // throwaway root container chown the tree to the agent's own uid/gid. The
  // runtime container is then started with `--user <agent-uid>:<agent-gid>`
  // in cmdStart, which is what makes npm (and the app) able to write.
  const agent = eggAgentUidGid();
  if (!agent) {
    log(`[egg] WARNING: agent uid/gid cannot be determined on this platform — the egg container will likely hit EACCES. Fix: make the server directory writable by the container user manually.`);
    return { ok: false, detail: 'cannot determine agent uid/gid — make the directory writable by the container user manually' };
  }
  const r = eggFixPermissionsDocker(dir, agent.uid, agent.gid, image);
  if (r.ok) {
    const probe = eggProbeWrite(dir, agent.uid, agent.gid, image);
    if (probe.ok === true) {
      log(`[egg] ${dir} chowned to ${agent.uid}:${agent.gid} via a root container (agent is not root)${reason ? ` (${reason})` : ''} — write test passed`);
      return { ok: true, detail: `directory chowned to ${agent.uid}:${agent.gid} via a root container (runtime starts as ${agent.uid}:${agent.gid}); container write test passed` };
    }
    log(`[egg] WARNING: ${dir} chowned to ${agent.uid}:${agent.gid} but the container write test failed: ${(probe && probe.detail) || 'unverifiable'}`);
    return { ok: false, detail: `chowned to ${agent.uid}:${agent.gid} but the container cannot write the directory (${(probe && probe.detail) || 'write test unavailable'}). Check whether the image declares a different Config.User` };
  }
  const fix = `docker run --rm --user 0:0 -v "${dir}:/d" ${String(image || '').trim() || '<egg-image>'} chown -R ${agent.uid}:${agent.gid} /d`;
  log(`[egg] WARNING: could not chown ${dir} — agent is not root and the root-container helper failed: ${r.detail}. The egg container will run as ${agent.uid}:${agent.gid} and needs the directory to be writable by it. Fix manually: ${fix}`);
  return { ok: false, detail: `could not chown ${dir} (agent is not root; root-container helper failed: ${r.detail}). Run on the node: ${fix}` };
}

function eggEnvArgs(env) {
  const args = [];
  for (const [k, v] of Object.entries(env || {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
    args.push('-e', `${k}=${String(v).replace(/[\r\n\0]/g, '')}`);
  }
  return args;
}

// Resolve a config-file path relative to the server dir, refusing escapes.
function eggSafeConfigPath(dir, fileName) {
  const clean = String(fileName || '').replace(/\\/g, '/');
  if (!clean || clean.startsWith('/')) throw new Error('unsafe config path: ' + fileName);
  const root = path.resolve(dir);
  const target = path.resolve(root, clean);
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error('unsafe config path: ' + fileName);
  return target;
}

function eggCoerceScalar(v) {
  if (typeof v === 'boolean') return v;
  const s = String(v);
  if (/^(true|false)$/i.test(s)) return s.toLowerCase() === 'true';
  if (/^-?\d+$/.test(s)) { const n = parseInt(s, 10); if (Number.isSafeInteger(n)) return n; }
  return s;
}

// JSON: dot-path with [n] array indices. No wildcard support — wings has it,
// we intentionally skip (predictable behavior beats half-applied globs).
function eggJsonSet(doc, matchPath, value, logPrefix) {
  let parts = String(matchPath).split('.').filter(Boolean);
  if (!parts.length) return false;
  let cur = doc;
  for (let i = 0; i < parts.length; i++) {
    let part = parts[i];
    let arrIdx = null;
    const am = /^([^\[\]]+)\[([0-9]+)\]$/.exec(part);
    if (am) { part = am[1]; arrIdx = parseInt(am[2], 10); }
    const last = i === parts.length - 1;
    if (cur == null || typeof cur !== 'object') return false;
    if (Array.isArray(cur)) {
      const idx = parseInt(part, 10);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return false;
      cur = cur[idx];
      continue;
    }
    if (part === '*') { log(logPrefix + ' wildcard in JSON path skipped'); return false; }
    if (last && arrIdx === null) {
      const next = eggCoerceScalar(value);
      cur[part] = next;
      return true;
    }
    if (cur[part] == null || typeof cur[part] !== 'object') {
      cur[part] = (arrIdx !== null) ? [] : {};
    }
    if (arrIdx !== null) {
      const arr = cur[part];
      while (arr.length <= arrIdx) arr.push({});
      cur = arr[arrIdx];
      if (i === parts.length - 1) { cur[part] = eggCoerceScalar(value); }
      continue;
    }
    cur = cur[part];
  }
  return true;
}

function eggApplyJsonFile(target, replaces, ctx, logPrefix) {
  let doc = {};
  if (fs.existsSync(target)) {
    const raw = fs.readFileSync(target, 'utf8');
    if (raw.trim()) {
      try { doc = JSON.parse(raw); } catch (err) { log(`${logPrefix} ${target}: invalid JSON (${err.message}); leaving file untouched`); return; }
    }
  }
  for (const r of replaces) {
    const before = JSON.stringify(doc);
    if (r.if_value) {
      // guard: only replace when the current value matches
      let probe = doc; let ok = true;
      for (const p of String(r.match).split('.')) {
        if (probe == null || typeof probe !== 'object') { ok = false; break; }
        probe = probe[p];
      }
      if (!ok || String(probe) !== String(r.if_value)) continue;
    }
    eggJsonSet(doc, r.match, eggSubstitution(r.replace_with, ctx), logPrefix);
  }
  fs.writeFileSync(target, JSON.stringify(doc, null, 2) + '\n', 'utf8');
}

function eggApplyPropertiesFile(target, replaces, _ctx) {
  const updates = {};
  if (fs.existsSync(target)) {
    const raw = fs.readFileSync(target, 'utf8');
    if (raw.trim()) {
      const current = {};
      for (const line of raw.split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const idx = t.indexOf('=');
        if (idx < 0) continue;
        current[t.slice(0, idx).trim()] = t.slice(idx + 1).trim();
      }
      for (const r of replaces) {
        if (r.if_value && current[r.match] !== undefined && String(current[r.match]) !== String(r.if_value)) continue;
        updates[r.match] = eggResolveScalarForProperties(r.replace_with);
      }
    }
  } else {
    for (const r of replaces) updates[r.match] = eggResolveScalarForProperties(r.replace_with);
  }
  if (Object.keys(updates).length) applyPropertyUpdates(target, updates);
}
function eggResolveScalarForProperties(v) {
  const s = String(v);
  if (/^-?\d+$/.test(s)) return parseInt(s, 10);
  if (/^(true|false)$/i.test(s)) return s.toLowerCase();
  return s;
}

function eggApplyIniFile(target, replaces, _ctx, logPrefix) {
  // sections: "section.key" → [section] key; "key" → default section; "[sec.with.dots].key" bracket form
  const sections = new Map(); // section -> Map(key -> value)
  if (fs.existsSync(target)) {
    let cur = '';
    for (const line of fs.readFileSync(target, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      const sm = /^\[(.+)\]$/.exec(t);
      if (sm) { cur = sm[1].trim(); continue; }
      if (!t || t.startsWith(';') || t.startsWith('#')) continue;
      const eq = t.indexOf('=');
      if (eq < 0) continue;
      const k = t.slice(0, eq).trim();
      const v = t.slice(eq + 1).trim();
      if (!sections.has(cur)) sections.set(cur, new Map());
      sections.get(cur).set(k, v);
    }
  }
  for (const r of replaces) {
    let match = String(r.match);
    let section = '', key = match;
    const bracket = /^\[([^\]]+)\]\.(.+)$/.exec(match);
    if (bracket) { section = bracket[1].trim(); key = bracket[2].trim(); }
    else {
      const dot = match.indexOf('.');
      if (dot >= 0) { section = match.slice(0, dot); key = match.slice(dot + 1); }
    }
    if (!sections.has(section)) sections.set(section, new Map());
    sections.get(section).set(key, eggSubstitution(r.replace_with, _ctx));
  }
  let out = '';
  for (const [section, keys] of sections) {
    if (section) out += `[${section}]\n`;
    for (const [k, v] of keys) out += `${k}=${v}\n`;
    if (section) out += '\n';
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, out, 'utf8');
}

function eggApplyTextFile(target, replaces, ctx) {
  const lines = fs.existsSync(target) ? fs.readFileSync(target, 'utf8').split('\n') : [];
  const out = lines.map(line => {
    for (const r of replaces) {
      if (line.startsWith(r.match)) return eggSubstitution(r.replace_with, ctx);
    }
    return line;
  });
  if (!fs.existsSync(target)) {
    // Wings keeps the file missing; shadow with the replacements only if it would become empty otherwise
    log(`[egg] config patch: ${target} missing — skipping (file parser never creates files)`);
    return;
  }
  fs.writeFileSync(target, out.join('\n'), 'utf8');
}

// Wings-style auto-patch of the egg's declared config files, run before boot.
// Per-file failures are logged and skipped — a broken patch must never block boot.
function applyEggConfigFiles(dir, configFiles, ctx) {
  if (!Array.isArray(configFiles)) return;
  for (const entry of configFiles) {
    const fileName = entry && entry.file;
    try {
      const parser = String(entry.parser || '').toLowerCase();
      if (!EGG_CFG_SUPPORTED.includes(parser)) {
        log(`[egg] config patch: parser "${parser}" for ${fileName} is not supported by this daemon — skipped`);
        continue;
      }
      const target = eggSafeConfigPath(dir, fileName);
      const replaces = (Array.isArray(entry.replace) ? entry.replace : [])
        .filter(r => r && typeof r.match === 'string')
        .map(r => ({ match: String(r.match), if_value: r.if_value ? String(r.if_value) : '', replace_with: String(r.replace_with == null ? '' : r.replace_with) }));
      const logPrefix = `[egg] config patch ${fileName}:`;
      if (parser === 'json') eggApplyJsonFile(target, replaces, ctx, logPrefix);
      else if (parser === 'properties') eggApplyPropertiesFile(target, replaces, ctx);
      else if (parser === 'ini') eggApplyIniFile(target, replaces, ctx, logPrefix);
      else if (parser === 'file') eggApplyTextFile(target, replaces, ctx);
      log(`[egg] config patch applied to ${fileName} (parser=${parser}, ${replaces.length} replace(s))`);
    } catch (err) {
      log(`[egg] config patch failed for ${fileName || '?'}: ${err.message} (non-fatal)`);
    }
  }
}

// Runs the egg's install script inside Docker — only ever called for eggs the
// admin explicitly trusted on the review card (payload.egg.install is set by
// the panel only in that case). Script is piped to the entrypoint on stdin.
async function eggRunInstall(serverId, egg, dir) {
  const image = egg.install.image;
  const entrypoint = egg.install.entrypoint || 'ash';
  const envArgs = eggEnvArgs(egg.env || {});
  const args = [
    'run', '--rm', '-i',
    '--name', eggContainerName(serverId) + '-install',
    '-v', `${dir}:/mnt/server`,
    '-v', `${dir}:/home/container`,
    '-v', `${dir}:/data`,
    '-w', '/mnt/server',
    ...envArgs,
    image,
    entrypoint
  ];
  log(`[egg] running trusted install script in ${image} (entrypoint=${entrypoint}) for server ${serverId}`);
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    const cap = (buf) => {
      const s = buf.toString('utf8');
      out += s;
      if (out.length > 256 * 1024) out = out.slice(-256 * 1024);
      process.stdout.write(`[egg-install ${serverId}] ${s}`);
    };
    child.stdout.on('data', cap);
    child.stderr.on('data', cap);
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('Egg install script timed out after 10 minutes'));
    }, 10 * 60 * 1000);
    child.on('error', (err) => {
      clearTimeout(timer);
      if (err && err.code === 'ENOENT') reject(new Error('Docker is not installed or not on PATH — egg servers require Docker on the node'));
      else reject(err);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) { log(`[egg] install script finished for server ${serverId}`); resolve(out); }
      else reject(new Error(`Egg install script exited with code ${code}`));
    });
    child.stdin.write(egg.install.script);
    child.stdin.end();
  });
}

// ------------------------------------------------------------
// Custom (data-driven) server types
// ------------------------------------------------------------
// The panel resolves the exact download URL at create time; the node only
// streams that one file into the server dir. No manifest fetching here.
const TYPE_MARKER = '.aegispanel-type.json';
const RUNTIME_MARKER = '.aegispanel-runtime.json';
const APP_RUNTIME_KINDS = ['static', 'nodeapp', 'pythonapp'];
const PYTHON_VERSION_OPTS = ['any', '3.13', '3.12', '3.11', '3.10', '3.9', '3.8'];
const JAVA_MAJOR_OPTS = ['8', '11', '16', '17', '21', '25'];

// Pterodactyl-style JDK selection for plain (non-egg) Minecraft servers. The
// panel stores the wanted major on the server row; the agent resolves the
// matching java binary on the node at start time.
function parseJavaMajor(versionOutput) {
  const s = String(versionOutput || '');
  const quoted = s.match(/"([^"]+)"/);       // version token, e.g. "21.0.3+9-LTS"
  const v = (quoted ? quoted[1] : s).trim();
  const arch = v.match(/^1\.(\d+)/);        // "1.8.0_392" -> 8 (only at the start)
  if (arch) return String(parseInt(arch[1], 10));
  const m = v.match(/^(\d+)/);               // "17.0.10" -> 17
  return m ? m[1] : null;
}
function javaBinaryMajor(bin) {
  try {
    const r = require('child_process').spawnSync(bin, ['-version'], { timeout: 10000, encoding: 'utf8' });
    if (r.error || r.status !== 0) return null;
    return parseJavaMajor(String(r.stderr || r.stdout || ''));
  } catch { return null; }
}
function resolveJavaBinary(want) {
  const w = String(want || '').trim().toLowerCase();
  if (!w || w === 'any' || w === 'latest') return { bin: 'java', major: null, requested: 'any', fallback: false, checked: false };
  if (!JAVA_MAJOR_OPTS.includes(w)) return null;
  const candidates = ['java' + w];
  // Debian/Ubuntu layout: /usr/lib/jvm/java-17-openjdk-amd64/bin/java,
  // /usr/lib/jvm/temurin-21-jdk-amd64/bin/java, ...
  try {
    for (const entry of fs.readdirSync('/usr/lib/jvm')) {
      if (new RegExp('(^|[^0-9])' + w + '([^0-9]|$)').test(entry)) {
        candidates.push(path.join('/usr/lib/jvm', entry, 'bin', 'java'));
      }
    }
  } catch { /* no /usr/lib/jvm — rely on PATH candidates only */ }
  for (const bin of candidates) {
    const major = javaBinaryMajor(bin);
    if (major === w) return { bin, major, requested: w, fallback: false, checked: true };
  }
  return null;
}

// Pterodactyl-style Python runtime selection for the no-Docker pythonapp
// type. The panel stores the chosen version on the server row; the agent
// resolves the matching interpreter on the node at install/start time.
function pythonInterpreterCandidates(want) {
  const w = String(want || '').trim().toLowerCase();
  if (!w || w === 'any' || w === 'latest' || w === 'python3') return ['python3'];
  const m = w.match(/^(\d+)(?:\.(\d+))?$/);
  if (!m) return ['python3'];
  const major = m[1];
  const minor = m[2];
  if (minor) return ['python' + major + '.' + minor, 'python' + major, 'python3'];
  return ['python' + major, 'python3'];
}
function resolvePythonBinary(want) {
  const candidates = pythonInterpreterCandidates(want);
  for (let i = 0; i < candidates.length; i++) {
    const bin = candidates[i];
    try {
      const r = require('child_process').spawnSync(bin, ['--version'], { timeout: 10000, encoding: 'utf8' });
      if (!r.error && r.status === 0) {
        return { bin: bin, version: String(r.stdout || r.stderr || '').trim(), requested: candidates[0], fallback: i > 0 };
      }
    } catch (e) {}
  }
  return null;
}
function pythonVersionHint(resolved) {
  if (!resolved) return null;
  if (resolved.fallback) return 'requested ' + resolved.requested + ' not found on this node — using ' + resolved.bin + ' (' + resolved.version + ')';
  return null;
}
function resolvedPythonVersionForMarker(v) {
  if (v === true) return 'venv';
  return String(v).slice(0, 40);
}
function venvErrMessageSafe(err) {
  const m = err && err.message ? String(err.message).split('\n')[0] : String(err || 'unknown');
  return m.slice(0, 200);
}
function venvPythonPath(dir) {
  if (process.platform === 'win32') return path.join(dir, '.venv', 'Scripts', 'python.exe');
  return path.join(dir, '.venv', 'bin', 'python');
}
// A per-server venv is the only thing on modern Debian/Ubuntu that lets pip
// install into a server sandbox: the interpreter still comes from the host,
// but site-packages lives in the server directory and never touches the
// host's externally-managed environment (PEP 668).
async function ensureVenv(dir, resolved) {
  const vp = venvPythonPath(dir);
  if (fs.existsSync(vp)) return vp;
  await execFileAsync(resolved.bin, ['-m', 'venv', '.venv'], {
    cwd: dir,
    timeout: 180000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, PYTHONUNBUFFERED: '1' }
  });
  return vp;
}
// Runtime servers (static sites, Node apps) persist a small marker so start/
// stop/reinstall can find the port and kind without server.properties.
function readRuntimeMarker(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, RUNTIME_MARKER), 'utf8');
    const m = JSON.parse(raw);
    return m && typeof m === 'object' && m.kind ? m : null;
  } catch { return null; }
}
function readRuntimePort(dir) {
  try {
    const p = Number(fs.readFileSync(path.join(dir, '.port'), 'utf8').trim());
    return Number.isFinite(p) && p > 0 ? p : 0;
  } catch { return 0; }
}
async function runNpmInstall(dir) {
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  await execFileAsync(npmBin, ['install', '--omit=dev', '--no-audit', '--no-fund'], {
    cwd: dir,
    timeout: 600000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env }
  });
}
async function runPipInstall(dir, bin, extraArgs) {
  const py = bin || 'python3';
  await execFileAsync(py, ['-m', 'pip', 'install', ...(Array.isArray(extraArgs) ? extraArgs : []), '-r', 'requirements.txt'], {
    cwd: dir,
    timeout: 900000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, PIP_DISABLE_PIP_VERSION_CHECK: '1', PYTHONUNBUFFERED: '1' }
  });
}

// Dependency install on every start (like an egg's `npm install` in its
// startup command): detect the dependency file the app runtime keeps in the
// server root and install it. `requirements.txt` -> pip install (into .venv
// when possible), `package.json` -> npm install --omit=dev. Failures are NOT
// fatal — the app still starts and the console says exactly what failed,
// mirroring how eggs treat their own install step.
async function installRuntimeDeps(dir, rt, opts) {
  const kind = String((rt && rt.kind) || '');
  const t0 = Date.now();
  if (kind === 'nodeapp') {
    if (!fs.existsSync(path.join(dir, 'package.json'))) return 'no package.json — nothing to install';
    await runNpmInstall(dir);
    return 'npm install --omit=dev completed (' + ((Date.now() - t0) / 1000).toFixed(1) + 's)';
  }
  if (kind === 'pythonapp') {
    if (!fs.existsSync(path.join(dir, 'requirements.txt'))) return 'no requirements.txt — nothing to install';
    const wantPython = String((opts && opts.python) || 'any');
    const resolved = resolvePythonBinary(wantPython);
    if (!resolved) return 'pip install SKIPPED — no python interpreter found on this node (wanted ' + wantPython + ')';
    try {
      const pipBin = await ensureVenv(dir, resolved);
      await runPipInstall(dir, pipBin);
      return 'pip install -r requirements.txt completed into .venv (' + (resolved.version || resolved.bin) + ', ' + ((Date.now() - t0) / 1000).toFixed(1) + 's)';
    } catch (venvErr) {
      await runPipInstall(dir, resolved.bin, ['--user']);
      return 'pip install --user completed (venv unavailable: ' + venvErrMessageSafe(venvErr) + ')';
    }
  }
  return ''; // static — no dependencies
}
function readTypeMarker(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, TYPE_MARKER), 'utf8');
    const m = JSON.parse(raw);
    return m && typeof m === 'object' ? m : null;
  } catch { return null; }
}

function writeTypeMarker(dir, info) {
  try {
    fs.writeFileSync(path.join(dir, TYPE_MARKER), JSON.stringify({ ...info, updatedAt: new Date().toISOString() }) + '\n', 'utf8');
  } catch (err) {
    log(`[custom] warning: could not write type marker: ${err.message}`);
  }
}

function templateForBuiltin(type) {
  switch (String(type || '').toLowerCase()) {
    case 'velocity': return 'velocity';
    case 'bungeecord':
    case 'waterfall': return 'bungee';
    case 'nukkit': return 'nukkit';
    case 'bedrock': return 'mc_properties';
    default: return 'mc_properties';
  }
}

function templateToBuiltin(template) {
  switch (String(template || 'mc_properties')) {
    case 'velocity': return 'velocity';
    case 'bungee': return 'bungeecord';
    case 'nukkit': return 'nukkit';
    case 'none': return 'none';
    default: return 'vanilla';
  }
}

async function installCustomServer(serverId, { url, filename, configTemplate, typeKey }) {
  const u = String(url || '').trim();
  if (!/^https?:\/\//i.test(u)) throw new Error('custom_download must be an http(s) URL');
  const dir = serverDir(serverId);
  ensureDir(dir);
  const safeName = path.basename(String(filename || 'server.jar').replace(/\\/g, '/'))
    .replace(/[^\w.\-]+/g, '_').replace(/^\.+/, '') || 'server.jar';
  const target = path.join(dir, safeName);

  log(`[custom] downloading ${u} -> ${safeName}`);
  const res = await axios({
    url: u, method: 'GET', responseType: 'stream', timeout: 600000,
    maxRedirects: 10, maxContentLength: 3 * 1024 * 1024 * 1024,
    headers: { 'User-Agent': 'AegisPanelAgent/1.0' }
  });

  let written = 0;
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(target + '.part');
    res.data.on('data', (chunk) => {
      written += chunk.length;
      if (written > 3 * 1024 * 1024 * 1024) {
        out.destroy(new Error('download exceeded 3 GB'));
      }
    });
    res.data.pipe(out);
    out.on('finish', resolve);
    out.on('error', reject);
    res.data.on('error', reject);
  });
  fs.renameSync(target + '.part', target);
  const size = fs.statSync(target).size;
  log(`[custom] saved ${target} (${size} bytes)`);
  writeTypeMarker(dir, { key: typeKey || 'custom', configTemplate: configTemplate || 'mc_properties' });
  return { filename: safeName, size };
}

// ------------------------------------------------------------
// Stats / logs / players
// ------------------------------------------------------------
// pidusage reports CPU as a delta since the previous call for the same PID, so
// overlapping stats requests would see ~0% CPU. Cache briefly and share one
// in-flight computation so every consumer gets the same real sample.
const statsCache = new Map(); // serverId -> { at, data }
const statsInflight = new Map(); // serverId -> Promise
async function cmdStats(serverId) {
  const cached = statsCache.get(serverId);
  if (cached && Date.now() - cached.at < 1000) return cached.data;
  if (statsInflight.has(serverId)) return statsInflight.get(serverId);

  const pending = computeStats(serverId).then((data) => {
    statsCache.set(serverId, { at: Date.now(), data });
    statsInflight.delete(serverId);
    return data;
  }, (err) => {
    statsInflight.delete(serverId);
    throw err;
  });
  statsInflight.set(serverId, pending);
  return pending;
}

async function computeStats(serverId) {
  const child = serverProcesses.get(serverId);
  const dir = serverDir(serverId);
  let cpu = 0, memBytes = 0;

  const processTracked = child && child.pid && !child.killed;
  const portResponding = await isServerPortListening(serverId);

  // "running" only when the game port accepts connections.
  const isActuallyRunning = portResponding;
  // "starting": the JVM is alive (tracked or detached) but the port is not open yet.
  const javaPid = await findJavaProcessForServer(serverId);
  const isStarting = !isActuallyRunning && javaPid > 0;

  if (isActuallyRunning && !processTracked) {
    if (!detachedLogged.has(serverId)) {
      detachedLogged.add(serverId);
      log(`[stats] Server ${serverId}: Found detached process still running on port`);
    }
  } else {
    detachedLogged.delete(serverId);
  }

  // Collect live process stats while starting too, so CPU/RAM appear in real time during boot
  if (isActuallyRunning || isStarting) {
    try {
      // The tracked child can be a shell wrapper (cmd.exe on Windows), so always
      // prefer the process actually listening on the server port — that is the JVM.
      let port = getServerPort(serverId);
      if (!port) port = readRuntimePort(serverDir(serverId));
      const listenerPid = isActuallyRunning ? await findListeningPid(port) : 0;
      const statsPid = listenerPid || javaPid || (processTracked ? child.pid : 0);

      if (statsPid) {
        const s = await pidusage(statsPid);
        // Get raw CPU from pidusage
        const rawCpu = Math.min(s.cpu || 0, 100);

        // Add to history for smoothing
        if (!serverCpuHistory.has(serverId)) {
          serverCpuHistory.set(serverId, []);
        }
        const history = serverCpuHistory.get(serverId);
        history.push(rawCpu);

        // Keep only last 5 samples (smoother average)
        if (history.length > 5) {
          history.shift();
        }

        // Calculate average CPU for more stable display
        cpu = history.length > 0 ? history.reduce((a, b) => a + b, 0) / history.length : 0;
        cpu = Math.round(cpu * 10) / 10; // Round to 1 decimal

        // Memory: use RSS but only if server seems active
        const start = serverStartTimes.get(serverId);
        const uptime = start ? Date.now() - start : 0;

        // Only report memory if uptime > 1 second (initialization complete)
        if (uptime > 1000) {
          memBytes = s.memory || 0;
        }
      } else {
        // Running but no measurable process - just clear history
        serverCpuHistory.delete(serverId);
      }
    } catch (err) {
      log(`[stats] pidusage error: ${err.message}`);
      // Clear CPU history on error
      serverCpuHistory.delete(serverId);
    }
  } else {
    // Clear history when server stops
    serverCpuHistory.delete(serverId);
    
    // Log why server is stopped
    if (processTracked) {
      log(`[stats] Server ${serverId}: Process tracked but port NOT responding - server crashed`);
    } else {
      log(`[stats] Server ${serverId}: Not tracking and port not responding - server stopped`);
    }
  }
  
  const { diskPercent, diskUsedMB } = await getDirSizeDetailed(dir);
  const ramGb = memBytes / (1024 * 1024 * 1024);
  const start = serverStartTimes.get(serverId);
  const uptime = start && (isActuallyRunning || isStarting) ? Date.now() - start : 0;
  const players = await readOnlinePlayersFromLog(serverId);
  
  // Read maxPlayers from server.properties
  let maxPlayers = 20;
  try {
    const propsFile = path.join(dir, 'server.properties');
    if (fs.existsSync(propsFile)) {
      const content = fs.readFileSync(propsFile, 'utf8');
      const props = parseProperties(content);
      maxPlayers = Number(props['max-players']) || 20;
    }
  } catch (err) {
    log(`[stats] Warning: Could not read max-players from server.properties: ${err.message}`);
  }
  
  const status = isActuallyRunning ? 'running' : (isStarting ? 'starting' : 'stopped');
  return {
    ok: true,
    result: {
      cpu: cpu, // Smoothed CPU usage percentage
      ramGb: ramGb, // Actual RAM in GB
      ramUsed: ramGb.toFixed(2),
      ramMax: ((payloadRamGb(serverId)) || 0).toFixed(2),
      memory: memBytes, // Raw bytes for internal use
      disk: diskPercent,
      diskPercent: diskPercent,
      diskUsedMB: diskUsedMB,
      players: players.length,
      maxPlayers: maxPlayers,
      playerList: players,
      tps: readTpsFromLog(serverId), // Real value from latest.log, null when unknown
      uptime,
      status,
    },
  };
}

function serverIsRunning(serverId) {
  // Check if server process exists and hasn't been terminated
  const child = serverProcesses.get(serverId);
  return child && child.pid && !child.killed;
}

// Check if a Minecraft server is actually listening on its port
async function isServerPortListening(serverId) {
  try {
    const dir = serverDir(serverId);
    const propsFile = path.join(dir, 'server.properties');
    // Runtime servers (static sites, Node apps) have no server.properties —
    // their port lives in the .port marker file written at create time.
    let port = readRuntimePort(dir);
    if (!port) {
      if (!fs.existsSync(propsFile)) {
        return false;
      }
      const content = fs.readFileSync(propsFile, 'utf8');
      const props = parseProperties(content);
      port = Number(props['server-port']) || 25565;
    }
    
    // Try to connect to the port to verify server is listening
    return new Promise((resolve) => {
      const socket = require('net').createConnection({
        host: 'localhost',
        port: port,
        timeout: 2000
      });
      
      socket.on('connect', () => {
        socket.destroy();
        resolve(true);
      });
      
      socket.on('error', () => {
        resolve(false);
      });
      
      socket.on('timeout', () => {
        socket.destroy();
        resolve(false);
      });
    });
  } catch (err) {
    log(`[server-port-check] Error checking port: ${err.message}`);
    return false;
  }
}

function getServerPort(serverId) {
  try {
    const propsFile = path.join(serverDir(serverId), 'server.properties');
    if (!fs.existsSync(propsFile)) return 0;
    return Number(parseProperties(fs.readFileSync(propsFile, 'utf8'))['server-port']) || 0;
  } catch {
    return 0;
  }
}

// Resolve the PID of the process actually listening on the game port. This is
// the JVM even when it was started through a shell wrapper or survived an agent
// restart, which keeps CPU/RAM stats accurate in both cases.
const detachedLogged = new Set();
const listeningPidCache = new Map(); // port -> { pid, at }
function findListeningPid(port) {
  // Strict numeric validation - port is interpolated into a shell command
  // below, so anything non-numeric must be rejected outright.
  port = Number(port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(0);
  const cached = listeningPidCache.get(port);
  if (cached && Date.now() - cached.at < 3000) return Promise.resolve(cached.pid);

  return new Promise((resolve) => {
    const finish = (pid) => {
      const value = Number(pid) || 0;
      listeningPidCache.set(port, { pid: value, at: Date.now() });
      resolve(value);
    };

    if (process.platform === 'win32') {
      execFile('netstat', ['-ano'], { timeout: 4000, windowsHide: true }, (err, stdout) => {
        if (err && !stdout) return finish(0);
        const matchTcp = new RegExp(`TCP\\s+\\S*:${port}\\s+\\S+\\s+LISTENING\\s+(\\d+)`, 'i').exec(String(stdout || ''));
        if (matchTcp) return finish(matchTcp[1]);
        const matchUdp = new RegExp(`UDP\\s+\\S*:${port}\\s+\\S+\\s+(\\d+)`, 'i').exec(String(stdout || ''));
        return finish(matchUdp ? matchUdp[1] : 0);
      });
    } else {
      execFile('ss', ['-lntup'], { timeout: 4000 }, (err, stdout) => {
        if (err && !stdout) return finish(0);
        const match = new RegExp(`:${port}\\s+.*pid=(\\d+)`, 'i').exec(String(stdout || ''));
        return finish(match ? match[1] : 0);
      });
    }
  });
}

function isPidAlive(pid) {
  const p = parseInt(pid, 10);
  if (!Number.isInteger(p) || p <= 0) return false;
  try { process.kill(p, 0); return true; } catch (e) { return false; }
}

function readPersistedServerPid(serverId) {
  try {
    const p = path.join(serverDir(serverId), '.server.pid');
    if (!fs.existsSync(p)) return 0;
    const pid = Number(String(fs.readFileSync(p, 'utf8')).trim());
    return Number.isInteger(pid) && pid > 0 ? pid : 0;
  } catch (e) { return 0; }
}

// Find the java process for a server even while it is still booting (port not
// yet listening) or when the process was detached by an agent restart.
async function findJavaProcessForServer(serverId) {
  const child = serverProcesses.get(serverId);
  if (child && child.pid && !child.killed && isPidAlive(child.pid)) return child.pid;

  const persistedPid = readPersistedServerPid(serverId);
  if (!persistedPid) return 0;
  const cleanPid = parseInt(persistedPid, 10);
  if (!Number.isInteger(cleanPid) || cleanPid <= 0) return 0;
  if (!isPidAlive(cleanPid)) return 0;

  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync('wmic', ['process', 'where', `processid=${cleanPid}`, 'get', 'name', '/value'], { timeout: 6000, windowsHide: true });
      if (/java/i.test(String(stdout || ''))) return cleanPid;
    } else {
      const { stdout } = await execFileAsync('ps', ['-p', String(cleanPid), '-o', 'comm='], { timeout: 6000 });
      if (/java/i.test(String(stdout || ''))) return cleanPid;
    }
  } catch (e) {
    log(`[stats] findJavaProcessForServer ${serverId}: ${e.message}`);
  }
  return 0;
}

// Real TPS: parse the latest.log for the most recent "TPS from last 1m, 5m, 15m"
// line (printed by Paper/Purpur on /tps). Returns null when unknown instead of
// inventing a number.
const tpsCache = new Map(); // serverId -> { at, value }
function readTpsFromLog(serverId) {
  const cached = tpsCache.get(serverId);
  if (cached && Date.now() - cached.at < 30000) return cached.value;

  let value = null;
  try {
    const logFile = path.join(serverDir(serverId), 'logs', 'latest.log');
    if (fs.existsSync(logFile)) {
      const size = fs.statSync(logFile).size;
      const fd = fs.openSync(logFile, 'r');
      const buf = Buffer.alloc(Math.min(size, 256 * 1024));
      fs.readSync(fd, buf, 0, buf.length, Math.max(0, size - buf.length));
      fs.closeSync(fd);
      const text = buf.toString('utf8');
      const re = /TPS from last 1m, 5m, 15m:\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/g;
      let m;
      while ((m = re.exec(text)) !== null) {
        const v = Number(m[1]);
        if (Number.isFinite(v)) value = v;
      }
    }
  } catch (e) {
    log(`[stats] readTpsFromLog ${serverId}: ${e.message}`);
  }
  tpsCache.set(serverId, { at: Date.now(), value });
  return value;
}

function payloadRamGb(serverId) {
  const p = path.join(serverDir(serverId), '.ram_mb');
  try { return Number(fs.readFileSync(p, 'utf8')) / 1024; } catch { return 0; }
}

async function getDirSize(dir) {
  // Returns percentage of allocated disk; falls back to MB used if no limit known
  let total = 0;
  try {
    const walk = async (d) => {
      const entries = await fsp.readdir(d, { withFileTypes: true });
      for (const e of entries) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) await walk(p);
        else if (e.isFile()) total += (await fsp.stat(p)).size;
      }
    };
    if (fs.existsSync(dir)) await walk(dir);
  } catch {}
  // Compute percentage against .disk_mb file if present, otherwise return MB used
  const allocFile = path.join(dir, '.disk_mb');
  let allocMb = 10240;
  try { allocMb = Number(fs.readFileSync(allocFile, 'utf8')) || 10240; } catch {}
  const usedMb = total / (1024 * 1024);
  return Math.min(100, (usedMb / allocMb) * 100);
}

async function getDirSizeDetailed(dir) {
  // Returns both percentage and actual used MB
  let total = 0;
  try {
    const walk = async (d) => {
      const entries = await fsp.readdir(d, { withFileTypes: true });
      for (const e of entries) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) await walk(p);
        else if (e.isFile()) total += (await fsp.stat(p)).size;
      }
    };
    if (fs.existsSync(dir)) await walk(dir);
  } catch {}
  // Compute percentage against .disk_mb file if present
  const allocFile = path.join(dir, '.disk_mb');
  let allocMb = 10240;
  try { allocMb = Number(fs.readFileSync(allocFile, 'utf8')) || 10240; } catch {}
  const usedMb = total / (1024 * 1024);
  const diskPercent = Math.min(100, (usedMb / allocMb) * 100);
  return { diskPercent, diskUsedMB: usedMb };
}

async function cmdLogs(serverId, payload) {
  const lines = payload.lines || 200;
  const logFile = path.join(serverDir(serverId), 'logs', 'latest.log');
  if (!fs.existsSync(logFile)) return { ok: true, result: { logs: [] } };
  const content = await readLastLines(logFile, lines);
  return { ok: true, result: { logs: content } };
}

async function readLastLines(file, maxLines) {
  const stat = await fsp.stat(file);
  const maxBytes = 8 * 1024 * 1024; // Read a large enough tail for real console history (up to 8 MiB).
  const start = Math.max(0, stat.size - maxBytes);
  const fd = await fsp.open(file, 'r');
  const buf = Buffer.alloc(stat.size - start);
  await fd.read(buf, 0, buf.length, start);
  await fd.close();
  return buf.toString('utf8').split('\n').slice(-maxLines);
}

async function readOnlinePlayersFromLog(serverId) {
  // Best-effort: scan latest.log for join/leave and /list responses
  try {
    const logFile = path.join(serverDir(serverId), 'logs', 'latest.log');
    if (!fs.existsSync(logFile)) return [];
    const lines = await readLastLines(logFile, 2000);
    const players = new Set();
    for (const line of lines) {
      const joined = /:\s*(\w+)\s+joined the game/i.exec(line);
      if (joined) players.add(joined[1]);
      const left = /:\s*(\w+)\s+left the game/i.exec(line);
      if (left) players.delete(left[1]);
      const list = /There are \d+(?:\/| of a max of )\d+ players online:\s*(.*)/i.exec(line);
      if (list) {
        players.clear();
        list[1].split(',').map(s => s.trim()).filter(Boolean).forEach(p => players.add(p));
      }
    }
    return [...players];
  } catch { return []; }
}

async function cmdPlayerList(serverId) {
  return { ok: true, result: { players: await readOnlinePlayersFromLog(serverId) } };
}

async function cmdPlayerAction(serverId, payload) {
  const { action, name, reason } = payload;
  
  // Special case: whitelist-toggle modifies server.properties instead of sending command
  if (action === 'whitelist-toggle') {
    return await cmdWhitelistToggle(serverId, payload);
  }
  
  const child = serverProcesses.get(serverId);
  if (!child) throw new Error('Server not running');
  const cmd = buildPlayerCommand(action, name, reason);
  child.stdin.write(cmd + '\n');
  return { ok: true, result: { command: cmd } };
}

async function cmdWhitelistToggle(serverId, payload) {
  const enabled = Boolean(payload.enabled);
  const propertiesPath = path.join(serverDir(serverId), 'server.properties');
  
  if (!fs.existsSync(propertiesPath)) {
    throw new Error('server.properties not found');
  }
  
  try {
    applyPropertyUpdates(propertiesPath, { 'white-list': enabled ? 'true' : 'false' });
    log(`[whitelist-toggle] Whitelist ${enabled ? 'enabled' : 'disabled'}`);
    
    return { ok: true, result: { enabled, message: `Whitelist ${enabled ? 'enabled' : 'disabled'}` } };
  } catch (err) {
    throw new Error(`Failed to update server.properties: ${err.message}`);
  }
}

function buildPlayerCommand(action, name, reason) {
  switch (action) {
    case 'op':         return `op ${name}`;
    case 'deop':       return `deop ${name}`;
    case 'whitelist-add':    return `whitelist add ${name}`;
    case 'whitelist-remove': return `whitelist remove ${name}`;
    case 'whitelist-toggle': 
      // This is handled separately via server.properties modification
      throw new Error('Use cmdWhitelistToggle instead');
    case 'ban':        return `ban ${name} ${reason || ''}`;
    case 'pardon':     return `pardon ${name}`;
    case 'kick':       return `kick ${name} ${reason || ''}`;
    default: throw new Error(`Unknown player action: ${action}`);
  }
}

// ------------------------------------------------------------
// Console
// ------------------------------------------------------------
async function cmdConsoleCommand(serverId, payload) {
  const child = serverProcesses.get(serverId);
  if (!child) {
    let port = getServerPort(serverId);
    if (!port) port = readRuntimePort(serverDir(serverId));
    const listenerPid = await findListeningPid(port);
    if (listenerPid) {
      throw new Error('Server is running detached after an agent restart; restart the server from the panel to re-enable console commands');
    }
    throw new Error('Server not running');
  }
  child.stdin.write(String(payload.command) + '\n');
  return { ok: true, result: { sent: true } };
}

// The agent intentionally does not write stdout/stderr to logs/latest.log.
// The Minecraft server's logging system owns that file; the panel tails it directly.
const serverLineBuffers = new Map();

// Lifetime Players and player NBT data
// ------------------------------------------------------------
function parseJavaPlayerNbt(buffer) {
  return new Promise((resolve, reject) => {
    // .dat files are gzip-compressed, decompress first
    zlib.gunzip(buffer, (err, decompressed) => {
      if (err) {
        // If gzip fails, try parsing as raw NBT
        return NBT.parse(buffer, 'big', (err, parsed) => {
          if (err) return reject(err);
          if (!parsed || !parsed.value) return reject(new Error('NBT parser returned an empty root tag'));
          resolve(parsed);
        });
      }
      // Parse decompressed NBT
      NBT.parse(decompressed, 'big', (err, parsed) => {
        if (err) return reject(err);
        if (!parsed || !parsed.value) return reject(new Error('NBT parser returned an empty root tag'));
        resolve(parsed);
      });
    });
  });
}

function loadUserCache(serverId) {
  const cachePath = safeJoin(serverId, 'usercache.json');
  const map = new Map();
  try {
    const rows = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (row && row.uuid && row.name) {
          map.set(String(row.uuid).replace(/-/g, '').toLowerCase(), String(row.name));
        }
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') log(`[lifetime-players] Could not read usercache.json: ${err.message}`);
  }
  return map;
}

async function cmdLifetimePlayers(serverId) {
  try {
    const playerDataDir = path.join(safeJoin(serverId, 'world'), 'playerdata');
    if (!fs.existsSync(playerDataDir)) return { ok: true, result: { players: [], totalPlayers: 0 } };

    const nameCache = loadUserCache(serverId);
    const players = [];
    const datFiles = fs.readdirSync(playerDataDir).filter(f => /^[a-f0-9-]{36}\.dat$/i.test(f));
    for (const file of datFiles) {
      try {
        const uuid = file.slice(0, -4);
        const filePath = path.join(playerDataDir, file);
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) continue;
        const normalizedUuid = uuid.replace(/-/g, '').toLowerCase();
        const name = nameCache.get(normalizedUuid) || uuid;
        players.push({
          name,
          uuid,
          lastSeen: stat.mtime.toISOString(),
          fileSize: stat.size,
          fileSizeBytes: stat.size,
          lastModified: stat.mtime.toISOString()
        });
      } catch (err) {
        log(`[lifetime-players] Error reading player file ${file}: ${err.message}`);
      }
    }
    players.sort((a, b) => Date.parse(b.lastSeen) - Date.parse(a.lastSeen));
    log(`[lifetime-players] Loaded ${players.length} player files for server ${serverId}`);
    return { ok: true, result: { players, totalPlayers: players.length } };
  } catch (err) {
    log(`[lifetime-players] Error: ${err.message}`);
    throw err;
  }
}

async function cmdPlayerData(serverId, uuid) {
  if (typeof uuid !== 'string' || !/^[a-f0-9-]{36}$/i.test(uuid)) throw new Error('Invalid UUID format');
  const playerDataDir = path.join(safeJoin(serverId, 'world'), 'playerdata');
  const playerDataFile = path.resolve(playerDataDir, `${uuid}.dat`);
  if (!playerDataFile.startsWith(path.resolve(playerDataDir) + path.sep)) throw new Error('Invalid player data path');
  if (!fs.existsSync(playerDataFile)) return { ok: true, result: { playerFound: false, error: 'Player data file not found' } };

  const buffer = await fsp.readFile(playerDataFile);
  const parsed = await parseJavaPlayerNbt(buffer);
  // Keep the complete typed NBT tag tree: the existing viewer reads tag.value fields.
  const data = parsed.value;
  const names = loadUserCache(serverId);
  const playerName = names.get(uuid.replace(/-/g, '').toLowerCase()) || uuid;
  const stat = await fsp.stat(playerDataFile);
  return {
    ok: true,
    result: {
      playerFound: true,
      playerName,
      uuid,
      fileSize: stat.size,
      lastModified: stat.mtime.toISOString(),
      data
    }
  };
}

// ------------------------------------------------------------
// Plugins
// ------------------------------------------------------------
async function cmdPluginList(serverId) {
  const dir = safeJoin(serverId, 'plugins');
  if (!fs.existsSync(dir)) return { ok: true, result: { plugins: [] } };
  const plugins = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.jar')) continue;
    const full = path.join(dir, f);
    const stat = fs.statSync(full);
    const info = extractPluginInfo(full, f);
    plugins.push({
      name: info.name, filename: f, version: info.version,
      description: info.description, author: info.author,
      size: stat.size, formattedSize: formatSize(stat.size),
      enabled: !f.endsWith('.disabled.jar'),
    });
  }
  plugins.sort((a, b) => a.name.localeCompare(b.name));
  return { ok: true, result: { plugins } };
}

function extractPluginInfo(jarPath, filename) {
  try {
    const zip = new AdmZip(jarPath);
    for (const candidate of ['plugin.yml', 'paper-plugin.yml', 'bungee.yml']) {
      const entry = zip.getEntry(candidate);
      if (entry) {
        const data = yaml.load(zip.readAsText(entry));
        if (data) {
          return {
            name: data.name || filename.replace('.jar', ''),
            version: data.version || 'Unknown',
            description: data.description || null,
            author: data.author || (data.authors && data.authors[0]) || null,
          };
        }
      }
    }
  } catch {}
  return { name: filename.replace('.jar', ''), version: 'Unknown', description: null, author: null };
}

async function cmdPluginInstall(serverId, payload) {
  const dir = safeJoin(serverId, 'plugins');
  ensureDir(dir);
  const filename = sanitize(payload.filename || `${payload.pluginName || 'plugin'}.jar`);
  const target = path.join(dir, filename);
  if (fs.existsSync(target)) throw new Error('Plugin already exists');
  const url = await assertSafeDownloadUrl(payload.url);
  log(`[plugin-install] downloading ${url}`);
  const res = await axios({ url, method: 'GET', responseType: 'stream', timeout: 270000, maxRedirects: 10,
    httpAgent, httpsAgent,
    headers: { 'User-Agent': 'MinecraftPanelAgent/1.0' } });
  await new Promise((resolve, reject) => {
    const w = fs.createWriteStream(target);
    res.data.pipe(w);
    res.data.on('error', reject);
    w.on('finish', resolve);
    w.on('error', reject);
  });
  return { ok: true, result: { filename } };
}

async function cmdPluginDelete(serverId, payload) {
  const file = sanitize(payload.filename || '');
  if (!file) throw new Error('Invalid filename');
  const target = safeJoin(serverId, path.join('plugins', file));
  if (!fs.existsSync(target)) throw new Error('Plugin not found');
  fs.unlinkSync(target);
  return { ok: true, result: { deleted: file } };
}

async function cmdPluginUpload(serverId, payload) {
  const dir = safeJoin(serverId, 'plugins');
  ensureDir(dir);
  const filename = sanitize(payload.filename || '');
  if (!filename.endsWith('.jar')) throw new Error('Only .jar files allowed');
  const target = path.join(dir, filename);
  if (fs.existsSync(target)) throw new Error('Plugin already exists');
  fs.writeFileSync(target, Buffer.from(payload.fileData || '', 'base64'));
  return { ok: true, result: { filename } };
}

// ------------------------------------------------------------
// Modrinth modpack (.mrpack) installer. Downloads the pack, then each
// server-relevant file entry (env.server != 'unsupported'), then extracts
// server-overrides/ (server-authoritative) and overrides/ into the server
// directory. Paths are normalized and confined to the server directory.
// ------------------------------------------------------------
async function cmdModpackInstall(serverId, payload) {
  const url = await assertSafeDownloadUrl(payload.url);
  const dir = safeJoin(serverId, '');
  if (!fs.existsSync(dir)) throw new Error('Server directory not found — create the server first');
  const tmp = path.join(dir, `.modpack-${Date.now()}.mrpack`);
  const results = { installed: 0, overrides: 0, skipped: 0, failed: [] };
  const safeRel = (p) => {
    const norm = path.normalize(String(p || '')).replace(/^([/\\])+/, '');
    if (!norm || norm === '.' || norm.startsWith('..')) throw new Error(`Unsafe path in modpack: ${p}`);
    return norm;
  };
  try {
    const res = await axios({ url, method: 'GET', responseType: 'stream', timeout: 270000, maxRedirects: 10,
      httpAgent, httpsAgent, headers: { 'User-Agent': 'MinecraftPanelAgent/1.0' } });
    await new Promise((resolve, reject) => {
      const w = fs.createWriteStream(tmp);
      res.data.on('error', reject);
      w.on('error', reject);
      w.on('finish', resolve);
      res.data.pipe(w);
    });

    const zip = new AdmZip(tmp);
    const indexEntry = zip.getEntry('modrinth.index.json');
    if (!indexEntry) throw new Error('Not a Modrinth modpack (modrinth.index.json missing)');
    const index = JSON.parse(indexEntry.getData().toString('utf8'));
    const files = Array.isArray(index.files) ? index.files : [];
    for (const f of files) {
      const env = (f && f.env && f.env.server) || 'required';
      if (env === 'unsupported') { results.skipped++; continue; }
      const dl = f && Array.isArray(f.downloads) && f.downloads[0];
      if (!dl) { results.failed.push(`no download for ${f && f.path}`); continue; }
      try {
        const rel = safeRel(f.path);
        const dest = path.join(dir, rel);
        ensureDir(path.dirname(dest));
        const r = await axios({ url: await assertSafeDownloadUrl(dl), method: 'GET', responseType: 'stream', timeout: 270000, maxRedirects: 10,
          httpAgent, httpsAgent, headers: { 'User-Agent': 'MinecraftPanelAgent/1.0' } });
        const hash = crypto.createHash('sha1');
        let bytes = 0;
        await new Promise((resolve, reject) => {
          const w = fs.createWriteStream(dest);
          r.data.on('data', (chunk) => { bytes += chunk.length; hash.update(chunk); });
          r.data.on('error', reject);
          w.on('error', reject);
          w.on('finish', resolve);
          r.data.pipe(w);
        });
        const expectedSha1 = f.hashes && f.hashes.sha1;
        if (expectedSha1 && hash.digest('hex') !== String(expectedSha1).toLowerCase()) {
          try { fs.unlinkSync(dest); } catch {}
          throw new Error('SHA-1 mismatch');
        }
        results.installed++;
      } catch (e) {
        results.failed.push(`${f && f.path}: ${String(e.message || e).slice(0, 300)}`);
      }
    }
    // overrides: server-overrides wins; client-only overrides skipped entirely
    const entries = zip.getEntries();
    for (const prefix of ['overrides/', 'server-overrides/']) {
      for (const entry of entries) {
        if (entry.isDirectory) continue;
        if (!entry.entryName.startsWith(prefix)) continue;
        try {
          const rel = safeRel(entry.entryName.slice(prefix.length));
          const dest = path.join(dir, rel);
          ensureDir(path.dirname(dest));
          fs.writeFileSync(dest, entry.getData());
          results.overrides++;
        } catch (e) {
          results.failed.push(`${entry.entryName}: ${String(e.message || e).slice(0, 300)}`);
        }
      }
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
  if (results.failed.length) {
    return { ok: false, result: results, error: `${results.failed.length} file(s) failed: ${results.failed.slice(0, 3).join('; ')}` };
  }
  return { ok: true, result: results };
}

// ------------------------------------------------------------
// Modded/datapack addons (Modrinth marketplace) — same download
// pipeline as plugins, different target dir. Mods are .jar in
// mods/; datapacks are .zip in world/datapacks/.
// ------------------------------------------------------------
async function cmdListDirAddons(serverId, subdir) {
  const dir = safeJoin(serverId, subdir);
  if (!fs.existsSync(dir)) return { ok: true, result: { addons: [], dir: subdir } };
  const addons = [];
  for (const f of fs.readdirSync(dir)) {
    const full = path.join(dir, f);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      // exploded datapack folders (data/ pack.mcmeta) are valid too
      if (fs.existsSync(path.join(full, 'pack.mcmeta'))) {
        addons.push({ name: f, filename: f, size: 0, formattedSize: 'folder', directory: true });
      }
      continue;
    }
    if (!/\.(jar|zip)$/i.test(f)) continue;
    addons.push({ name: f.replace(/\.(jar|zip)$/i, ''), filename: f, size: stat.size, formattedSize: formatSize(stat.size), directory: false });
  }
  addons.sort((a, b) => a.name.localeCompare(b.name));
  return { ok: true, result: { addons, dir: subdir } };
}

async function cmdInstallDirAddon(serverId, subdir, payload, ext) {
  const dir = safeJoin(serverId, subdir);
  ensureDir(dir);
  const fallback = subdir.endsWith('mods') ? 'mod' : 'datapack';
  const filename = sanitize(payload.filename || `${payload.name || fallback}${ext}`);
  if (!filename.toLowerCase().endsWith(ext)) throw new Error(`Only ${ext} files allowed here`);
  const target = path.join(dir, filename);
  if (fs.existsSync(target)) throw new Error(`${filename} already exists`);
  const url = await assertSafeDownloadUrl(payload.url);
  log(`[addon-install] downloading ${url} -> ${subdir}/${filename}`);
  const res = await axios({ url, method: 'GET', responseType: 'stream', timeout: 270000, maxRedirects: 10,
    httpAgent, httpsAgent,
    headers: { 'User-Agent': 'MinecraftPanelAgent/1.0' } });
  const hash = crypto.createHash('sha1');
  await new Promise((resolve, reject) => {
    const w = fs.createWriteStream(target);
    res.data.on('data', (chunk) => { hash.update(chunk); });
    w.on('finish', resolve);
    w.on('error', reject);
    res.data.on('error', reject);
    res.data.pipe(w);
  });
  if (payload.sha1) {
    const actual = hash.digest('hex');
    if (actual !== String(payload.sha1).toLowerCase()) {
      try { fs.unlinkSync(target); } catch {}
      throw new Error('SHA-1 mismatch — file removed');
    }
  }
  return { ok: true, result: { filename, dir: subdir } };
}

// ------------------------------------------------------------
// Install a server jar (MCJars one-click version switch).
// Downloads the build next to the server directory, then atomically
// swaps it into place — the previous jar is kept as <name>.bak-<ts>
// so a bad switch can be rolled back by hand.
// ------------------------------------------------------------
async function cmdInstallJar(serverId, payload) {
  const filename = sanitize(payload.filename || 'server.jar');
  if (!/\.jar$/i.test(filename)) throw new Error('install-jar only accepts .jar files');
  const url = await assertSafeDownloadUrl(payload.url);
  const dir = safeJoin(serverId, '');
  if (!fs.existsSync(dir)) throw new Error('Server directory not found — create the server first');
  const expectedSize = Number(payload.size) || 0;
  const target = path.join(dir, filename);
  const tmp = path.join(dir, `.${filename}.download-${Date.now()}`);
  log(`[install-jar] downloading ${url}`);
  const res = await axios({ url, method: 'GET', responseType: 'stream', timeout: 270000, maxRedirects: 10,
    httpAgent, httpsAgent,
    headers: { 'User-Agent': 'MinecraftPanelAgent/1.0' } });
  let written = 0;
  await new Promise((resolve, reject) => {
    const w = fs.createWriteStream(tmp);
    res.data.on('data', (chunk) => { written += chunk.length; });
    w.on('finish', resolve);
    w.on('error', reject);
    res.data.on('error', reject);
    res.data.pipe(w);
  });
  if (expectedSize > 0 && written !== expectedSize) {
    try { fs.unlinkSync(tmp); } catch {}
    throw new Error(`Download size mismatch: expected ${expectedSize} bytes, got ${written}`);
  }
  const backup = `${target}.bak-${Date.now()}`;
  if (fs.existsSync(target)) {
    try { fs.renameSync(target, backup); } catch (err) { try { fs.unlinkSync(tmp); } catch {} throw new Error(`Could not back up existing ${filename}: ${err.message}`); }
  }
  try {
    fs.renameSync(tmp, target);
  } catch (err) {
    try { fs.renameSync(backup, target); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  const notes = [];
  if (payload.java) notes.push(`declared Java ${payload.java}`);
  if (fs.existsSync(backup)) notes.push(`previous jar kept as ${path.basename(backup)}`);
  log(`[install-jar] installed ${filename} (${written} bytes)${notes.length ? ' — ' + notes.join('; ') : ''}`);
  return { ok: true, result: { filename, size: written, bytes: written, backup: fs.existsSync(backup) ? path.basename(backup) : null, java: payload.java || null } };
}

// ------------------------------------------------------------
// Node diagnostics console — STRICT allowlist, fixed argv, no shell.
// Anything not on this list is rejected. Output capped at 32 KB.
// ------------------------------------------------------------
const NODE_EXEC_COMMANDS = {
  'df':      { argv: ['df', '-h'], label: 'Disk usage (df -h)' },
  'free':    { argv: ['free', '-m'], label: 'Memory (free -m)' },
  'uptime':  { argv: ['uptime'], label: 'Load average' },
  'uname':   { argv: ['uname', '-a'], label: 'Kernel/arch' },
  'node':    { argv: ['node', '--version'], label: 'Node version' },
  'ss':      { argv: ['ss', '-ltn'], label: 'Listening TCP ports' },
  'docker':  { argv: ['docker', 'ps', '--format', 'table {{.Names}}\t{{.Image}}\t{{.Status}}'], label: 'Running docker containers' },
  'ports':   { argv: ['ss', '-ltnp'], label: 'Listening ports with PIDs (needs privileges)', mayFail: true },
  'dmesg-tail': { argv: ['dmesg', '--tail', '20', '--color=never'], label: 'Last kernel messages (needs privileges)', mayFail: true },
};

async function cmdNodeExec(payload) {
  const key = String(payload?.command || '').trim();
  const entry = NODE_EXEC_COMMANDS[key];
  if (!entry) throw new Error(`Command "${key}" is not allowlisted. Allowed: ${Object.keys(NODE_EXEC_COMMANDS).join(', ')}`);
  const MAX_OUT = 32 * 1024;
  try {
    const out = await new Promise((resolve, reject) => {
      execFile(entry.argv[0], entry.argv.slice(1), { timeout: 15000, maxBuffer: MAX_OUT * 2, encoding: 'utf8' }, (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr || err.message || String(err)).toString().trim();
          if (entry.mayFail) return resolve(msg || '(no output)');
          return reject(new Error(msg.slice(0, 2000)));
        }
        resolve(((stdout || '') + (stderr ? '\n[stderr]\n' + stderr : '')).trim() || '(no output)');
      });
    });
    const text = out.length > MAX_OUT ? out.slice(0, MAX_OUT) + `\n… [truncated at ${MAX_OUT} bytes]` : out;
    return { ok: true, result: { command: key, output: text } };
  } catch (err) {
    return { ok: false, result: { command: key, output: String(err.message || err).slice(0, 2000) } };
  }
}

// ------------------------------------------------------------
// File manager
// ------------------------------------------------------------
async function cmdFileList(serverId, payload) {
  const rel = payload.path || '/';
  const dir = safeJoin(serverId, rel);
  if (!fs.existsSync(dir)) return { ok: true, result: { files: [] } };
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    const stat = await fsp.stat(full).catch(() => null);
    files.push({
      name: e.name,
      path: `${rel === '/' ? '' : rel}/${e.name}`,
      isDirectory: e.isDirectory(),
      size: e.isDirectory() ? '-' : formatSize(stat?.size || 0),
      modified: stat?.mtime?.toISOString() || null,
    });
  }
  return { ok: true, result: { files } };
}

async function cmdFileRead(serverId, payload) {
  const target = safeJoin(serverId, payload.path);
  if (!fs.existsSync(target)) throw new Error('File not found');
  const stat = fs.statSync(target);
  if (stat.isDirectory()) throw new Error('Path is a directory');
  if (stat.size > 5 * 1024 * 1024) throw new Error('File too large to read (5MB max)');
  return { ok: true, result: { content: fs.readFileSync(target, 'utf8') } };
}

async function cmdFileWrite(serverId, payload) {
  const target = safeJoin(serverId, payload.path);
  ensureDir(path.dirname(target));
  fs.writeFileSync(target, String(payload.content ?? ''), 'utf8');
  return { ok: true, result: { saved: true } };
}

async function cmdFileDelete(serverId, payload, onProgress) {
  const target = safeJoin(serverId, payload.path);
  if (!fs.existsSync(target)) throw new Error('Not found');
  const stat = fs.statSync(target);

  if (!stat.isDirectory()) {
    fs.unlinkSync(target);
    if (onProgress) onProgress(100, 1, 1, `Deleted ${path.basename(target)}`);
    return { ok: true, result: { deleted: true } };
  }

  const name = path.basename(target);
  let total = 0;
  const countWalk = async (p) => {
    const entries = await fsp.readdir(p, { withFileTypes: true });
    for (const e of entries) {
      total++;
      if (e.isDirectory()) await countWalk(path.join(p, e.name));
    }
  };
  await countWalk(target);
  if (onProgress) onProgress(0, 0, total, `Preparing to delete ${name} (${total} items)…`);

  let done = 0;
  const deleteWalk = async (p) => {
    const entries = await fsp.readdir(p, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(p, e.name);
      if (e.isDirectory()) {
        await deleteWalk(full);
      } else {
        await fsp.rm(full, { force: true, maxRetries: 2, retryDelay: 150 });
      }
      done++;
      if (onProgress) onProgress(Math.round((done / total) * 100), done, total, `Deleting ${done}/${total} items…`);
    }
    await fsp.rmdir(p);
  };
  await deleteWalk(target);

  if (onProgress) onProgress(100, total, total, `Deleted ${name}`);
  return { ok: true, result: { deleted: true } };
}

async function cmdFileUpload(serverId, payload) {
  const dir = safeJoin(serverId, payload.path || '/');
  ensureDir(dir);
  const filename = sanitize(payload.filename || '');
  if (!filename) throw new Error('Invalid filename');
  fs.writeFileSync(path.join(dir, filename), Buffer.from(payload.fileData || '', 'base64'));
  return { ok: true, result: { filename } };
}

async function cmdFilePull(serverId, payload, onProgress) {
  // Validate URL and block private/internal targets (SSRF protection)
  const url = await assertSafeDownloadUrl(payload.url);
  
  const dir = safeJoin(serverId, payload.path || '/');
  ensureDir(dir);
  
  // Determine filename
  let filename = sanitize(payload.filename || '');
  if (!filename) {
    // Extract filename from URL
    try {
      const urlObj = new URL(url);
      filename = sanitize(path.basename(urlObj.pathname));
      if (!filename || filename === '/') {
        filename = `downloaded-${Date.now()}`;
      }
    } catch (e) {
      filename = `downloaded-${Date.now()}`;
    }
  }
  
  if (!filename) throw new Error('Could not determine filename');
  
  const targetPath = path.join(dir, filename);
  const fmt = (n) => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? (n / 1024).toFixed(0) + ' KB' : n + ' B';
  const report = (bytes, total, message) => {
    if (typeof onProgress !== 'function') return;
    const pct = total > 0 ? Math.min(100, (bytes / total) * 100) : 0;
    onProgress(pct, bytes, total, message);
  };
  report(0, 0, 'Connecting…');
  
  try {
    // axios streams + follows redirects (https.get would fail on 302s);
    // keep-alive agents reuse connections across consecutive downloads
    const res = await axios({
      url,
      method: 'GET',
      responseType: 'stream',
      timeout: 270000, // 4.5 min — finishes before the panel's 5 min wait
      maxRedirects: 10,
      httpAgent,
      httpsAgent,
      headers: { 'User-Agent': 'MinecraftPanelAgent/1.0', Accept: '*/*' },
      validateStatus: (s) => s === 200,
    });
    const total = Number(res.headers['content-length']) || 0;
    
    await new Promise((resolve, reject) => {
      let bytes = 0;
      res.data.on('data', (chunk) => {
        bytes += chunk.length;
        report(bytes, total, total > 0
          ? `${fmt(bytes)} / ${fmt(total)} (${Math.round((bytes / total) * 100)}%)`
          : `${fmt(bytes)} received`);
      });
      const writeStream = fs.createWriteStream(targetPath);
      res.data.on('error', reject);
      res.data.pipe(writeStream);
      writeStream.on('finish', resolve);
      writeStream.on('error', reject);
    });
    
    const stats = fs.statSync(targetPath);
    report(stats.size, stats.size, 'Download complete');
    return { ok: true, result: { filename, filesize: stats.size } };
  } catch (err) {
    try { fs.unlinkSync(targetPath); } catch (e) {}
    if (err.response) throw new Error(`HTTP ${err.response.status}: ${err.response.statusText}`);
    if (err.code === 'ECONNABORTED') throw new Error('Download timeout (4.5 minutes exceeded)');
    throw new Error(`Download failed: ${err.message}`);
  }
}

async function cmdFileCreate(serverId, payload) {
  const dir = safeJoin(serverId, payload.path || '/');
  ensureDir(dir);
  const filename = sanitize(payload.filename || '');
  if (!filename) throw new Error('Invalid filename');
  const target = path.join(dir, filename);
  if (fs.existsSync(target)) throw new Error('Already exists');
  if (payload.directory) fs.mkdirSync(target);
  else fs.writeFileSync(target, '');
  return { ok: true, result: { created: filename } };
}

async function cmdFileRename(serverId, payload) {
  const oldPath = safeJoin(serverId, payload.oldPath);
  const parent = path.dirname(oldPath);
  const newName = sanitize(payload.newName || '');
  if (!newName) throw new Error('Invalid name');
  const newPath = path.join(parent, newName);
  if (fs.existsSync(newPath)) throw new Error('Target already exists');
  fs.renameSync(oldPath, newPath);
  return { ok: true, result: { renamed: newName } };
}

async function cmdFileZip(serverId, payload) {
  const target = safeJoin(serverId, payload.path);
  if (!fs.existsSync(target)) throw new Error('Not found');
  const dir = path.dirname(target);
  const base = path.basename(target);
  const zipPath = path.join(dir, `${base}.zip`);
  await zipPathFromPath(target, zipPath, base);
  return { ok: true, result: { zip: `${base}.zip` } };
}

async function cmdFileUnzip(serverId, payload) {
  const target = safeJoin(serverId, payload.path);
  if (!fs.existsSync(target)) throw new Error('Not found');
  const dir = path.dirname(target);
  await extractZipTo(target, dir);
  return { ok: true, result: { extracted: path.basename(target) } };
}

async function cmdFileBulkZip(serverId, payload) {
  const paths = Array.isArray(payload.paths) ? payload.paths : [];
  if (paths.length === 0) throw new Error('No paths provided');
  
  const zipName = sanitize(payload.zipName || `archive-${Date.now()}.zip`);
  const baseDir = serverDir(serverId);
  
  // Find the common directory for all selected paths
  let zipDir = baseDir;
  if (paths.length > 0 && payload.currentDir) {
    // If currentDir is provided, use that as the zip location
    zipDir = safeJoin(serverId, payload.currentDir);
  } else if (paths.length === 1) {
    // Single path: create zip in its parent directory
    const singlePath = paths[0];
    const full = safeJoin(serverId, singlePath);
    const stat = fs.statSync(full);
    zipDir = stat.isDirectory() ? path.dirname(full) : path.dirname(full);
  } else {
    // Multiple paths: find common parent directory
    let commonDir = null;
    for (const p of paths) {
      const full = safeJoin(serverId, p);
      let dir = fs.statSync(full).isDirectory() ? full : path.dirname(full);
      
      if (commonDir === null) {
        commonDir = dir;
      } else {
        // Find common parent
        while (!full.startsWith(commonDir) && commonDir !== baseDir) {
          commonDir = path.dirname(commonDir);
        }
      }
    }
    zipDir = commonDir || baseDir;
  }
  
  const zipPath = path.join(zipDir, zipName);
  
  await new Promise((resolve, reject) => {
    const output = fs.createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: 9 } });
    output.on('close', resolve);
    archive.on('error', reject);
    archive.pipe(output);
    
    for (const p of paths) {
      const full = safeJoin(serverId, p);
      if (!fs.existsSync(full)) continue;
      const stat = fs.statSync(full);
      if (stat.isDirectory()) archive.directory(full, path.basename(full));
      else archive.file(full, { name: path.basename(full) });
    }
    archive.finalize();
  });
  
  // Return the zip path relative to server root so it can be downloaded
  const relativePath = path.relative(baseDir, zipPath).replace(/\\/g, '/');
  return { ok: true, result: { zip: zipName, zipPath: relativePath } };
}

// ------------------------------------------------------------
// Archive extraction helpers — pure Node.js, cross-platform
// ------------------------------------------------------------

// Sequential zip extraction with zip-slip protection.
// (unzipper.Extract stalls on large archives due to its object-mode backpressure,
// so we drive Parse ourselves with the same protections Extract provides.)
async function extractZipTo(zipPath, outDir, onProgress) {
  let total = 0;
  try {
    const directory = await unzipper.Open.file(zipPath);
    total = directory.files.length;
    if (directory.close) directory.close();
  } catch { total = 0; }

  return new Promise((resolve, reject) => {
    let settled = false;
    let done = 0;
    const rootDir = path.resolve(outDir);
    const finish = (fn) => (arg) => { if (!settled) { settled = true; fn(arg); } };

    const writeEntry = (entry) => new Promise((res, rej) => {
      const rel = String(entry.path || '').replace(/\\/g, '/');
      const extractPath = path.resolve(rootDir, rel);
      if (extractPath !== rootDir && !extractPath.startsWith(rootDir + path.sep)) {
        entry.autodrain();
        return res();
      }
      const doneEntry = (err) => { entry.autodrain(); err ? rej(err) : res(); };
      if (entry.type === 'Directory') {
        fs.mkdir(extractPath, { recursive: true }, (e) => doneEntry(e && e.code !== 'EEXIST' ? e : null));
        return;
      }
      fs.mkdir(path.dirname(extractPath), { recursive: true }, (e) => {
        if (e) return doneEntry(e);
        const ws = fs.createWriteStream(extractPath);
        ws.on('error', doneEntry);
        ws.on('close', () => {
          done++;
          if (onProgress && total > 0) onProgress(Math.min(99, Math.round((done / total) * 100)), done, total, `Extracting ${done}/${total} entries…`);
          else if (onProgress) onProgress(0, done, 0, `Extracting ${done} entries…`);
          doneEntry();
        });
        entry.pipe(ws);
      });
    });

    let chain = Promise.resolve();
    const parser = unzipper.Parse();
    parser.on('entry', (entry) => {
      chain = chain.then(() => writeEntry(entry));
    });
    parser.on('error', finish(reject));
    parser.on('close', () => {
      chain.then(() => finish(resolve)()).catch(finish(reject));
    });
    fs.createReadStream(zipPath).pipe(parser);
  });
}

// tar family via node-tar (pure JS). Handles .tar, .tar.gz, .tgz, .tar.bz2, .tbz2, .tbz.
async function extractTarTo(tarPath, outDir, onProgress) {
  const tar = require('tar');
  const isBz2 = /\.(tar\.bz2|tbz2|tbz)$/i.test(tarPath);

  let total = 0;
  const countEntry = () => { total++; };
  try {
    if (isBz2) {
      await new Promise((resolve, reject) => {
        const p = fs.createReadStream(tarPath)
          .pipe(require('unbzip2-stream')())
          .pipe(tar.t({ onentry: countEntry }));
        p.on('error', reject);
        p.on('end', resolve);
        p.resume();
      });
    } else {
      await tar.t({ file: tarPath, onentry: countEntry });
    }
  } catch { total = 0; }

  let done = 0;
  const onEntry = () => {
    done++;
    if (onProgress && total > 0) onProgress(Math.min(99, Math.round((done / total) * 100)), done, total, `Extracting ${done}/${total} entries…`);
    else if (onProgress) onProgress(0, done, 0, `Extracting ${done} entries…`);
  };

  if (isBz2) {
    await new Promise((resolve, reject) => {
      const p = fs.createReadStream(tarPath)
        .pipe(require('unbzip2-stream')())
        .pipe(tar.x({ cwd: outDir, onentry: onEntry }));
      p.on('error', reject);
      p.on('close', resolve);
    });
  } else {
    await tar.x({ file: tarPath, cwd: outDir, onentry: onEntry });
  }
}

// RAR via node-unrar-js (WASM — no external binaries).
async function extractRarTo(rarPath, outDir, onProgress) {
  const { createExtractorFromFile } = require('node-unrar-js');
  const rootDir = path.resolve(outDir);
  const extractor = await createExtractorFromFile({
    filepath: rarPath,
    targetPath: rootDir,
    // Neutralize any path-traversal segments before anything touches the disk.
    filenameTransform: (name) => String(name).replace(/\\/g, '/').split('/').filter(s => s && s !== '..').join('/')
  });
  const files = [...extractor.getFileList().fileHeaders];
  const total = files.length;
  if (files.some(f => f.flags && f.flags.encrypted)) {
    throw new Error('Password-protected RAR archives are not supported.');
  }
  let done = 0;
  try {
    const extracted = extractor.extract({ files: files.map(f => f.name) });
    for (const arcFile of extracted.files) {
      done++;
      if (onProgress && total > 0) onProgress(Math.min(99, Math.round((done / total) * 100)), done, total, `Extracting ${done}/${total} entries…`);
      else if (onProgress) onProgress(0, done, 0, `Extracting ${done} entries…`);
      // WASM decompression runs synchronously and blocks the event loop, so progress
      // HTTP posts would otherwise sit in the queue until extraction finishes.
      if (done % 50 === 0) await new Promise(resolve => setImmediate(resolve));
    }
  } catch (e) {
    throw new Error(`RAR extraction failed: ${e && e.message ? e.message : e}`);
  }
}

// 7z via the 7za binary bundled with the 7zip-min npm package (cross-platform).
async function extract7zTo(archivePath, outDir, onProgress) {
  let tool = null;
  try {
    tool = require('7zip-bin').path7za;
  } catch (e) {
    throw new Error('7za binary not available (7zip-min dependency missing).');
  }
  if (!tool || !fs.existsSync(tool)) throw new Error('7za binary not found.');

  const archiveName = path.basename(archivePath);

  // "l -slt" prints a "Path = ..." line per entry; the first one is the archive itself.
  let total = 0;
  try {
    total = await new Promise((resolve) => {
      const lister = spawn(tool, ['l', '-slt', archiveName], { cwd: outDir, stdio: ['ignore', 'pipe', 'pipe'] });
      let lines = 0;
      let buf = '';
      lister.stdout.on('data', (d) => {
        buf += d;
        const parts = buf.split('\n');
        for (let i = 0; i < parts.length - 1; i++) {
          if (parts[i].trim().startsWith('Path = ')) lines++;
        }
        buf = parts[parts.length - 1];
      });
      lister.on('error', () => resolve(0));
      lister.on('close', () => {
        const tailBuf = buf.trim().startsWith('Path = ') ? 1 : 0;
        resolve(Math.max(0, lines + tailBuf - 1));
      });
    });
  } catch { total = 0; }

  return new Promise((resolve, reject) => {
    // stdin ignored so password/overwrite prompts get EOF instead of hanging.
    const child = spawn(tool, ['x', '-y', '-bb1', archiveName], { cwd: outDir, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let done = 0;
    let outBuf = '';
    const countOut = (d) => {
      outBuf += d;
      const parts = outBuf.split('\n');
      outBuf = parts[parts.length - 1];
      for (let i = 0; i < parts.length - 1; i++) {
        if (/^-\s+\S/.test(parts[i].trim())) done++;
      }
      if (onProgress && total > 0) onProgress(Math.min(99, Math.round((done / total) * 100)), done, total, `Extracting ${done}/${total} entries…`);
      else if (onProgress) onProgress(0, done, 0, `Extracting ${done} entries…`);
    };
    child.stdout.on('data', countOut);
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', err => reject(new Error(`7Z extraction failed: ${err.message}`)));
    child.on('close', code => {
      if (code !== 0 && code !== 1) return reject(new Error(`7Z extraction failed (exit ${code}): ${stderr.trim()}`));
      resolve();
    });
  });
}

async function cmdFileExtract(serverId, payload, onProgress) {
  const target = safeJoin(serverId, payload.archivePath);
  if (!fs.existsSync(target)) throw new Error('Archive not found');

  const dir = path.dirname(target);
  const filename = path.basename(target).toLowerCase();
  const baseName = path.basename(target);

  // Detect archive type by extension
  const isTarGz = filename.endsWith('.tar.gz') || filename.endsWith('.tgz');
  const isTar = /\.(tar|tar\.bz2|tbz2|tbz)$/.test(filename) && !isTarGz;
  const isZip = filename.endsWith('.zip');
  const isRar = filename.endsWith('.rar');
  const is7z = filename.endsWith('.7z');

  if (isTarGz || isTar) {
    await extractTarTo(target, dir, onProgress);
  } else if (isZip) {
    await extractZipTo(target, dir, onProgress);
  } else if (isRar) {
    await extractRarTo(target, dir, onProgress);
  } else if (is7z) {
    await extract7zTo(target, dir, onProgress);
  } else {
    // Unsupported format
    throw new Error(`Unsupported archive format. Supported: .zip, .tar, .tar.gz, .tgz, .tar.bz2, .tbz2, .tbz, .rar, .7z`);
  }

  if (onProgress) onProgress(100, 1, 1, `Extracted ${baseName}`);
  return { ok: true, result: { extracted: baseName } };
}

async function cmdFileDownload(serverId, payload) {
  const target = safeJoin(serverId, payload.path);
  if (!fs.existsSync(target)) throw new Error('File not found');
  const stat = fs.statSync(target);
  if (stat.isDirectory()) throw new Error('Cannot download directory');
  if (stat.size > 1024 * 1024 * 1024) throw new Error('File too large for inline transfer (1GB max)');
  return { ok: true, result: { base64: fs.readFileSync(target).toString('base64') } };
}

function zipPathFromPath(src, zipPath, base) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: 9 } });
    output.on('close', resolve);
    archive.on('error', reject);
    archive.pipe(output);
    const stat = fs.statSync(src);
    if (stat.isDirectory()) archive.directory(src, base);
    else archive.file(src, { name: base });
    archive.finalize();
  });
}

// ------------------------------------------------------------
// Worlds
// ------------------------------------------------------------
async function cmdWorldList(serverId) {
  const base = serverDir(serverId);
  const worlds = [];
  if (fs.existsSync(base)) {
    for (const e of fs.readdirSync(base, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const dir = path.join(base, e.name);
      if (fs.existsSync(path.join(dir, 'level.dat')) || fs.existsSync(path.join(dir, 'uid.dat'))) {
        worlds.push({ name: e.name, size: formatSize(await dirSize(dir)) });
      }
    }
  }
  let currentWorld = 'world';
  const props = path.join(base, 'server.properties');
  if (fs.existsSync(props)) {
    const m = /^level-name=(.*)$/m.exec(fs.readFileSync(props, 'utf8'));
    if (m) currentWorld = m[1].trim();
  }
  const backupsDir = path.join(base, 'backups');
  let backups = [];
  if (fs.existsSync(backupsDir)) {
    backups = fs.readdirSync(backupsDir).filter(f => f.endsWith('.zip'))
      .map(f => ({ name: f, size: formatSize(fs.statSync(path.join(backupsDir, f)).size) }));
  }
  return { ok: true, result: { worlds, currentWorld, backups } };
}

async function dirSize(dir) {
  let total = 0;
  try {
    const walk = async (d) => {
      for (const e of await fsp.readdir(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) await walk(p);
        else total += (await fsp.stat(p)).size;
      }
    };
    await walk(dir);
  } catch {}
  return total;
}

async function cmdWorldDelete(serverId, payload) {
  const name = sanitize(payload.worldName || '');
  if (!name) throw new Error('Invalid world name');
  const target = safeJoin(serverId, name);
  if (!fs.existsSync(target)) throw new Error('World not found');
  await fsp.rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  return { ok: true, result: { deleted: name } };
}

async function cmdWorldUpload(serverId, payload) {
  const name = sanitize(payload.worldName || '');
  if (!name) throw new Error('Invalid world name');
  const { name: finalName, target } = uniqueTarget(serverId, name);
  ensureDir(target);
  
  const filename = payload.filename || 'world.zip';
  const lower = filename.toLowerCase();
  const isTarGz = lower.endsWith('.tar.gz') || lower.endsWith('.tgz');
  const isTar = /\.(tar|tar\.bz2|tbz2|tbz)$/.test(lower) && !isTarGz;
  const isZip = lower.endsWith('.zip');
  const isRar = lower.endsWith('.rar');
  const is7z = lower.endsWith('.7z');

  if (isTarGz || isTar || isZip || isRar || is7z) {
    const tmp = path.join(os.tmpdir(), `world-${Date.now()}-${sanitize(filename)}`);
    fs.writeFileSync(tmp, Buffer.from(payload.fileData || '', 'base64'));
    try {
      if (isTarGz || isTar) await extractTarTo(tmp, target);
      else if (isZip) await extractZipTo(tmp, target);
      else if (isRar) await extractRarTo(tmp, target);
      else await extract7zTo(tmp, target);
      normalizeWorldExtraction(target);
      return { ok: true, result: { worldName: finalName, renamed: finalName !== name } };
    } catch (err) {
      // Extraction failed: remove the empty/partial folder so a retry gets a clean name
      try { fs.rmSync(target, { recursive: true, force: true }); } catch (e) {}
      throw err;
    } finally {
      try { fs.unlinkSync(tmp); } catch (e) {}
    }
  } else {
    throw new Error(`Unsupported world format: ${filename}. Supported: .zip, .tar, .tar.gz, .tgz, .rar, .7z`);
  }
}

// One-click world install from marketplace
async function cmdWorldInstall(serverId, payload) {
  const url = await assertSafeDownloadUrl(payload.url);
  
  const worldName = sanitize(payload.worldName || 'world');
  const { name: finalName, target } = uniqueTarget(serverId, worldName);
  ensureDir(target);
  
  log(`[world-install] downloading from ${url}`);
  
  // Determine file type from the URL so the temp file keeps its extension
  const filename = url.split('?')[0].split('/').pop().toLowerCase() || 'world.zip';
  const tmp = path.join(os.tmpdir(), `world-install-${Date.now()}-${sanitize(filename)}`);
  
  // Download file
  const res = await axios({ 
    url, 
    method: 'GET', 
    responseType: 'stream', 
    timeout: 300000, // 5 minutes
    maxRedirects: 10,
    headers: { 'User-Agent': 'MinecraftPanelAgent/1.0' } 
  });
  
  const fileStream = fs.createWriteStream(tmp);
  res.data.pipe(fileStream);
  
  return new Promise((resolve, reject) => {
    fileStream.on('finish', async () => {
      try {
        const isTarGz = filename.endsWith('.tar.gz') || filename.endsWith('.tgz');
        const isTar = /\.(tar|tar\.bz2|tbz2|tbz)$/.test(filename) && !isTarGz;
        const isZip = filename.endsWith('.zip');
        
        log(`[world-install] extracting ${filename} to ${finalName}`);
        
        try {
          if (isTarGz || isTar) await extractTarTo(tmp, target);
          else if (isZip) await extractZipTo(tmp, target);
          else throw new Error(`Unsupported format: ${filename}`);
          normalizeWorldExtraction(target);
          log(`[world-install] completed: ${finalName}`);
          resolve({ ok: true, result: { worldName: finalName, renamed: finalName !== worldName, filename } });
        } catch (err) {
          try { fs.rmSync(target, { recursive: true, force: true }); } catch (e) {}
          throw err;
        } finally {
          try { fs.unlinkSync(tmp); } catch (e) {}
        }
      } catch (err) {
        try { fs.unlinkSync(tmp); } catch (e) {}
        reject(err);
      }
    });
    
    fileStream.on('error', (err) => {
      try { fs.unlinkSync(tmp); } catch (e) {}
      reject(new Error(`Download failed: ${err.message}`));
    });
    
    res.data.on('error', (err) => {
      try { fs.unlinkSync(tmp); } catch (e) {}
      reject(new Error(`Stream error: ${err.message}`));
    });
  });
}

// World rename handler
async function cmdWorldRename(serverId, payload) {
  const oldName = String(payload.oldName || '').trim();
  const newName = sanitize(payload.newName || '');
  
  if (!oldName) throw new Error('Old world name is required');
  if (!newName) throw new Error('Invalid new world name');
  if (oldName === newName) throw new Error('New name is the same as old name');
  
  const oldPath = safeJoin(serverId, oldName);
  const newPath = safeJoin(serverId, newName);
  
  // Check if old world exists
  if (!fs.existsSync(oldPath)) {
    throw new Error(`World "${oldName}" not found`);
  }
  
  // Check if new name already exists
  if (fs.existsSync(newPath)) {
    throw new Error(`World "${newName}" already exists`);
  }
  
  // Rename the directory
  fs.renameSync(oldPath, newPath);
  log(`[world-rename] ${oldName} → ${newName}`);
  
  // Update server.properties if this is the active world
  const propertiesPath = path.join(serverDir(serverId), 'server.properties');
  if (fs.existsSync(propertiesPath)) {
    try {
      const current = parseProperties(fs.readFileSync(propertiesPath, 'utf8'));
      if (current['level-name'] === oldName) {
        applyPropertyUpdates(propertiesPath, { 'level-name': newName });
      }
    } catch (err) {
      log(`[world-rename] Warning: could not update server.properties: ${err.message}`);
    }
  }
  
  return { ok: true, result: { oldName, newName } };
}

// World switch handler
async function cmdWorldSwitch(serverId, payload) {
  const worldName = String(payload.worldName || '').trim();
  if (!worldName) throw new Error('World name is required');
  
  const worldDir = safeJoin(serverId, worldName);
  if (!fs.existsSync(worldDir)) {
    throw new Error(`World "${worldName}" not found`);
  }
  
  const targetWorldDir = safeJoin(serverId, 'world');
  
  // If "world" already exists and it's not the same as the selected world, back it up
  if (fs.existsSync(targetWorldDir) && worldName !== 'world') {
    const backupName = `world_backup_${Date.now()}`;
    const backupDir = safeJoin(serverId, backupName);
    log(`[world-switch] backing up current world to: ${backupName}`);
    fs.renameSync(targetWorldDir, backupDir);
  }
  
  // Rename the selected world to "world"
  if (worldName !== 'world') {
    log(`[world-switch] renaming ${worldName} to world`);
    fs.renameSync(worldDir, targetWorldDir);
  }
  
  // Update server.properties to use "world"
  const propertiesPath = path.join(serverDir(serverId), 'server.properties');
  if (fs.existsSync(propertiesPath)) {
    try {
      applyPropertyUpdates(propertiesPath, { 'level-name': 'world' });
    } catch (err) {
      log(`[world-switch] Warning: could not update server.properties: ${err.message}`);
    }
  }
  
  log(`[world-switch] completed: ${worldName} → world`);
  return { ok: true, result: { worldName, message: 'World switched successfully' } };
}

// ------------------------------------------------------------
// Backups
// ------------------------------------------------------------
// DEPRECATED: Use the AdmZip version below instead
// async function cmdBackupCreate_OLD(serverId, payload) { ... }

// ------------------------------------------------------------
// Server properties
// ------------------------------------------------------------
async function cmdPropertiesRead(serverId) {
  const p = path.join(serverDir(serverId), 'server.properties');
  if (!fs.existsSync(p)) return { ok: true, result: { properties: {} } };
  return { ok: true, result: { properties: parseProperties(fs.readFileSync(p, 'utf8')) } };
}

async function cmdPropertiesSave(serverId, payload) {
  const p = path.join(serverDir(serverId), 'server.properties');
  // Port-validation nudges from the panel carry {port, action:'update_port'}.
  // They only apply when a properties file already exists — app/egg runtimes
  // have no server.properties and must not grow one at startup.
  if (payload && payload.properties == null && (payload.action === 'update_port' || payload.port != null)) {
    const port = Number(payload.port);
    if (!Number.isFinite(port)) throw new Error('Invalid port for update_port');
    if (!fs.existsSync(p)) {
      log(`[properties] update_port: no server.properties for server ${serverId} — nothing to do`);
      return { ok: true, result: { saved: false, count: 0, skipped: 'no properties file' } };
    }
    const count = applyPropertyUpdates(p, { 'server-port': port });
    log(`[properties] update_port: set server-port=${port} in ${p}`);
    return { ok: true, result: { saved: true, count } };
  }
  const updates = payload.properties || {};
  if (!fs.existsSync(p) && Object.keys(updates).length === 0) {
    return { ok: true, result: { saved: false, count: 0, skipped: 'nothing to apply' } };
  }
  ensureDir(path.dirname(p));

  const count = applyPropertyUpdates(p, updates);
  log(`[properties] Applied ${count} key(s) to ${p} (comments and untouched lines preserved)`);
  return { ok: true, result: { saved: true, count } };
}

async function cmdPropertiesReset(serverId, payload) {
  return await cmdPropertiesSave(serverId, payload);
}

// ------------------------------------------------------------
// Network & Port Allocations
// ------------------------------------------------------------
async function cmdPortUpdate(serverId, payload) {
  const port = Number(payload.port);
  if (!port || isNaN(port)) throw new Error('Invalid port number');
  const dir = serverDir(serverId);
  ensureDir(dir);

  let updatedCount = 0;

  // 1. Standard server.properties (Vanilla, Paper, Purpur, Spigot, Fabric, Forge, etc.)
  const p = path.join(dir, 'server.properties');
  if (fs.existsSync(p)) {
    applyPropertyUpdates(p, { 'server-port': port });
    updatedCount++;
    log(`[port-update] Updated server-port=${port} in ${p}`);
  }

  // 2. Velocity proxy
  const velo = path.join(dir, 'velocity.toml');
  if (fs.existsSync(velo)) {
    let c = fs.readFileSync(velo, 'utf8');
    c = c.replace(/bind\s*=\s*"[^"]*"/g, `bind = "0.0.0.0:${port}"`);
    fs.writeFileSync(velo, c, 'utf8');
    updatedCount++;
    log(`[port-update] Updated bind port=${port} in ${velo}`);
  }

  // 3. BungeeCord / Waterfall proxy
  const bungee = path.join(dir, 'config.yml');
  if (fs.existsSync(bungee)) {
    let c = fs.readFileSync(bungee, 'utf8');
    c = c.replace(/host:\s*[^\n\r]*/g, `host: 0.0.0.0:${port}`);
    fs.writeFileSync(bungee, c, 'utf8');
    updatedCount++;
    log(`[port-update] Updated host port=${port} in ${bungee}`);
  }

  // 4. Nukkit
  const nukkit = path.join(dir, 'nukkit.yml');
  if (fs.existsSync(nukkit)) {
    let c = fs.readFileSync(nukkit, 'utf8');
    c = c.replace(/server-port:\s*\d+/g, `server-port: ${port}`);
    fs.writeFileSync(nukkit, c, 'utf8');
    updatedCount++;
  }

  // 5. Store .port metadata file
  try {
    fs.writeFileSync(path.join(dir, '.port'), String(port), 'utf8');
  } catch (_) {}

  // 6. Write allocations if present in payload
  if (payload.allocations) {
    try {
      fs.writeFileSync(path.join(dir, '.allocations.json'), JSON.stringify(payload.allocations, null, 2), 'utf8');
    } catch (_) {}
  }

  log(`[port-update] Server ${serverId} primary port updated to ${port}`);
  return { ok: true, result: { serverId, port, updatedFiles: updatedCount } };
}

async function cmdAllocationSync(serverId, payload) {
  const dir = serverDir(serverId);
  ensureDir(dir);
  const allocations = payload.allocations || [];
  try {
    fs.writeFileSync(path.join(dir, '.allocations.json'), JSON.stringify(allocations, null, 2), 'utf8');
  } catch (err) {
    log(`[allocation-sync] Warning writing .allocations.json: ${err.message}`);
  }
  return { ok: true, result: { serverId, allocationsCount: allocations.length } };
}

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------
function formatSize(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(2)} ${units[i]}`;
}

function waitForExit(child, timeoutMs) {
  return new Promise(resolve => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    child.once('exit', () => finish(true));
    setTimeout(() => finish(false), timeoutMs);
  });
}

// ============================================================
// BACKUP FUNCTIONS
// ============================================================
async function cmdBackupCreate(serverId, payload) {
  const dir = serverDir(serverId);
  if (!fs.existsSync(dir)) throw new Error('Server directory not found');
  
  // Use configurable backup directory (default: /daemon/backups/:id/)
  const backupDir = path.join(ROOT, 'backups', serverId.toString());
  ensureDir(backupDir);
  
  const backupName = payload.name || `Backup ${new Date().toLocaleString()}`;
  const fileName = `backup-${Date.now()}.zip`;
  const filePath = path.join(backupDir, fileName);
  
  log(`[backup] Creating backup for server ${serverId}: ${fileName}`);
  
  return new Promise((resolve, reject) => {
    try {
      // Use AdmZip instead of archiver (no external dependencies needed)
      const zip = new AdmZip();
      
      // Recursively add all files except certain paths
      const walk = (dir, zipPath = '') => {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          // Skip backup, logs, and temporary files
          if (['backups', 'logs', '.server.pid', '.server.starttime', '.ram_mb', '.disk_mb', 'node_modules'].includes(entry.name)) {
            continue;
          }
          
          const fullPath = path.join(dir, entry.name);
          const entryPath = zipPath ? `${zipPath}/${entry.name}` : entry.name;
          
          if (entry.isDirectory()) {
            walk(fullPath, entryPath);
          } else if (entry.isFile()) {
            const fileData = fs.readFileSync(fullPath);
            zip.addFile(entryPath, fileData);
          }
        }
      };
      
      walk(dir);
      zip.writeZip(filePath);
      
      const stats = fs.statSync(filePath);
      const sizeInBytes = stats.size;
      const sizeInMB = (sizeInBytes / (1024 * 1024)).toFixed(2);
      const sizeInGB = (sizeInBytes / (1024 * 1024 * 1024)).toFixed(2);
      const sizeStr = sizeInGB >= 1 ? `${sizeInGB} GB` : `${sizeInMB} MB`;
      
      log(`[backup] Backup created: ${fileName} (${sizeStr})`);
      
      // Cleanup old backups if limit is specified
      const backupLimit = payload.backup_limit || 10;
      if (backupLimit > 0) {
        try {
          const backups = fs.readdirSync(backupDir)
            .filter(f => f.startsWith('backup-') && f.endsWith('.zip'))
            .map(f => ({
              name: f,
              path: path.join(backupDir, f),
              time: fs.statSync(path.join(backupDir, f)).mtime.getTime()
            }))
            .sort((a, b) => b.time - a.time); // Newest first
          
          if (backups.length > backupLimit) {
            const toDelete = backups.slice(backupLimit);
            for (const backup of toDelete) {
              try {
                fs.unlinkSync(backup.path);
                log(`[backup] Deleted old backup: ${backup.name}`);
              } catch (delErr) {
                log(`[backup] Warning: Failed to delete ${backup.name}: ${delErr.message}`);
              }
            }
            log(`[backup] Cleanup: Deleted ${toDelete.length} backups (kept ${backupLimit})`);
          }
        } catch (cleanupErr) {
          log(`[backup] Warning: Cleanup failed: ${cleanupErr.message}`);
        }
      }
      
      resolve({
        ok: true,
        result: {
          fileName,
          size: sizeStr,
          backupName,
          backupDir: backupDir
        }
      });
    } catch (err) {
      log(`[backup] Error: ${err.message}`);
      reject(err);
    }
  });
}

async function cmdBackupDelete(serverId, payload) {
  const { fileName } = payload;
  if (!fileName) throw new Error('Backup filename required');
  
  const backupPath = path.join(ROOT, 'backups', serverId.toString(), fileName);
  
  // Ensure path is safe
  const backupDir = path.join(ROOT, 'backups', serverId.toString());
  const resolved = path.resolve(backupPath);
  if (!isPathInside(path.resolve(backupDir), resolved)) {
    throw new Error('Invalid backup path');
  }
  
  if (!fs.existsSync(backupPath)) throw new Error('Backup file not found');
  
  fs.unlinkSync(backupPath);
  log(`[backup] Deleted: ${fileName}`);
  
  return { ok: true, result: { deleted: true } };
}

async function cmdServerBackupDelete(serverId, payload) {
  return await cmdBackupDelete(serverId, payload);
}

async function cmdRestoreBackup(serverId, payload) {
  const { filename } = payload;
  if (!filename) throw new Error('Backup filename required');
  
  const dir = serverDir(serverId);
  const backupPath = path.join(ROOT, 'backups', serverId.toString(), filename);
  
  // Security check - ensure path is within backup directory
  const backupDir = path.join(ROOT, 'backups', serverId.toString());
  const resolved = path.resolve(backupPath);
  if (!isPathInside(path.resolve(backupDir), resolved)) {
    throw new Error('Invalid backup path');
  }
  
  if (!fs.existsSync(backupPath)) {
    throw new Error('Backup file not found');
  }
  
  const stats = fs.statSync(backupPath);
  if (stats.size === 0) {
    throw new Error('Backup file is empty or corrupted');
  }
  
  log(`[backup] Restoring backup ${filename} (${(stats.size / (1024 * 1024)).toFixed(2)} MB) for server ${serverId}...`);
  
  // Create a temporary directory for extraction
  const tempDir = path.join(ROOT, 'temp', `restore-${serverId}-${Date.now()}`);
  fs.mkdirSync(tempDir, { recursive: true });
  
  try {
    // Extract backup safely using extractZipTo (immune to Zip Slip)
    log(`[backup] Extracting backup to temp directory safely...`);
    await extractZipTo(backupPath, tempDir);
    log(`[backup] Extraction completed successfully`);
    
    // Verify extraction
    if (!fs.existsSync(tempDir)) {
      throw new Error('Extraction failed - temp directory does not exist');
    }
    
    const extractedFiles = fs.readdirSync(tempDir);
    if (extractedFiles.length === 0) {
      throw new Error('Extraction failed - no files were extracted');
    }
    
    log(`[backup] Successfully extracted ${extractedFiles.length} items`);
    
    // Stop the server if it's running
    log(`[backup] Checking if server is running...`);
    const isRunning = serverProcesses.has(serverId) || (await findJavaProcessForServer(serverId)) > 0;
    
    if (isRunning) {
      log(`[backup] Server is running, stopping it before restore...`);
      try {
        await cmdStop(serverId);
        await new Promise(resolve => setTimeout(resolve, 3000));
      } catch (e) {
        log(`[backup] Warning: Could not stop server cleanly: ${e.message}`);
      }
    }
    
    log(`[backup] Removing old server files...`);
    // Remove all files in server directory with retry logic
    let retries = 3;
    while (retries > 0) {
      try {
        if (fs.existsSync(dir)) {
          const files = fs.readdirSync(dir);
          for (const file of files) {
            const filePath = path.join(dir, file);
            try {
              fs.rmSync(filePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
            } catch (err) {
              log(`[backup] Warning: Failed to delete ${file}: ${err.message}`);
            }
          }
        }
        break;
      } catch (err) {
        retries--;
        if (retries === 0) throw err;
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
    
    log(`[backup] Moving extracted files to server directory...`);
    // Ensure server directory exists
    fs.mkdirSync(dir, { recursive: true });
    
    // Move files from temp to server directory
    for (const file of extractedFiles) {
      const srcPath = path.join(tempDir, file);
      const destPath = path.join(dir, file);
      
      try {
        if (fs.statSync(srcPath).isDirectory()) {
          fs.cpSync(srcPath, destPath, { recursive: true });
        } else {
          fs.copyFileSync(srcPath, destPath);
        }
        log(`[backup] Copied: ${file}`);
      } catch (copyErr) {
        log(`[backup] Error: Failed to copy ${file}: ${copyErr.message}`);
        throw copyErr;
      }
    }
    
    // Clean up temp directory
    log(`[backup] Cleaning up temp directory...`);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (cleanErr) {
      log(`[backup] Warning: Failed to clean temp directory: ${cleanErr.message}`);
    }
    
    log(`[backup] ✅ Backup restored successfully for server ${serverId}`);
    
    return { ok: true, result: { restored: true, wasRunning: isRunning } };
    
  } catch (extractErr) {
    log(`[backup] Error during restore: ${extractErr.message}`);
    
    // Clean up temp directory on error
    if (fs.existsSync(tempDir)) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (cleanErr) {
        log(`[backup] Warning: Failed to clean temp directory after error: ${cleanErr.message}`);
      }
    }
    
    throw extractErr;
  }
}

async function runProcess(cmd, args, cwd, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: 'inherit' });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} reject(new Error('Process timed out')); }, timeoutMs);
    child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`Process exited with ${code}`)); });
    child.on('error', err => { clearTimeout(timer); reject(err); });
  });
}

// ------------------------------------------------------------
// HTTP API (read-only endpoints used directly by the panel)
// ------------------------------------------------------------
const app = express();
app.use(express.json({ limit: '100mb' }));

function auth(req, res, next) {
  const token = req.headers['x-daemon-token'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const expected = String(config.token || '');
  const supplied = String(token || '');
  if (!supplied || !expected) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const hashSupplied = crypto.createHash('sha256').update(supplied).digest();
  const hashExpected = crypto.createHash('sha256').update(expected).digest();
  if (!crypto.timingSafeEqual(hashSupplied, hashExpected)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

app.get('/health', async (req, res) => {
  try {
    // Unauthenticated callers only get a liveness signal; system details
    // (node id, hostname, resource stats) require the daemon token.
    const token = req.headers['x-daemon-token'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const expected = String(config.token || '');
    const supplied = String(token || '');
    let isAuthorized = false;
    if (supplied && expected) {
      const hashSupplied = crypto.createHash('sha256').update(supplied).digest();
      const hashExpected = crypto.createHash('sha256').update(expected).digest();
      isAuthorized = crypto.timingSafeEqual(hashSupplied, hashExpected);
    }
    if (!isAuthorized) {
      return res.json({ ok: true, status: 'ok' });
    }

    // Collect system resources
    const cpus = os.cpus();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const uptime = os.uptime();
    const loadAvg = os.loadavg();
    const platform = os.platform();
    
    // Real measurements only. The CPU figure comes from the rolling os.cpus()
    // sampler and the disk from fs.statfs; anything not measurable reports null
    // so the panel can show "no data" instead of an invented number.
    const cpuUsage = cpuUsagePercent;
    const disk = await getDiskBytes();
    
    // Get running servers count and their aggregate stats
    let serverCount = 0;
    let serverMemoryUsed = 0;
    
    try {
      serverCount = serverProcesses.size;
      // Aggregate memory and CPU from running servers
      for (const [serverId, child] of serverProcesses) {
        try {
          // Try to get memory from server directory if available
          const statsPath = safeJoin(serverId, 'stats.json');
          if (fs.existsSync(statsPath)) {
            const stats = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
            serverMemoryUsed += (stats.memoryUsed || 0);
          }
        } catch (e) {
          // Silently fail
        }
      }
    } catch (e) {
      // Silently fail
    }
    
    const responseData = {
      ok: true,
      nodeId: config.nodeId,
      uptime: Math.round(uptime),
      timestamp: new Date().toISOString(),
      platform: platform,
      arch: os.arch(),
      hostname: os.hostname(),
      
      // System resource information
      resources: {
        // CPU
        cpuCount: cpus.length,
        cpuModel: cpus[0]?.model || 'Unknown',
        cpuUsagePercent: cpuUsage,
        cpuLoadAvg: platform === 'win32' ? null : {
          // os.loadavg() is hardcoded to [0,0,0] on Windows, so reporting it
          // there would be a number with no meaning behind it
          last1m: Math.round(loadAvg[0] * 100) / 100,
          last5m: Math.round(loadAvg[1] * 100) / 100,
          last15m: Math.round(loadAvg[2] * 100) / 100
        },
        
        // Memory (in bytes)
        memoryTotal: totalMem,
        memoryUsed: usedMem,
        memoryFree: freeMem,
        memoryUsagePercent: Math.round((usedMem / totalMem) * 100),
        
        // Disk (in bytes) — null when the filesystem can't be measured
        diskTotal: disk ? disk.total : null,
        diskUsed: disk ? disk.used : null,
        diskFree: disk ? disk.free : null,
        diskUsagePercent: disk && disk.total > 0 ? Math.round((disk.used / disk.total) * 100) : null,
        
        // Network byte counters aren't exposed by Node, so they're reported
        // as unmeasured rather than as a flat 0.
        networkRx: null,
        networkTx: null,
      },
      
      // Server statistics
      servers: {
        count: serverCount,
        memoryUsed: serverMemoryUsed,
      }
    };
    
    res.json(responseData);
  } catch (err) {
    log('[health] failed:', err.message);
    res.status(500).json({
      ok: false,
      error: 'Health collection failed',
      nodeId: config.nodeId,
      timestamp: new Date().toISOString(),
    });
  }
});

app.get('/servers/:id/stats', auth, async (req, res) => {
  try {
    const r = await cmdStats(Number(req.params.id));
    res.json(r.result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Console history MUST come from this server's own logs/latest.log file.
app.get('/servers/:id/logs', auth, async (req, res) => {
  try {
    const serverId = Number(req.params.id);
    if (!Number.isSafeInteger(serverId) || serverId < 1) {
      return res.status(400).json({ error: 'Invalid server id' });
    }
    const logFile = path.join(serverDir(serverId), 'logs', 'latest.log');
    const limit = Math.min(Math.max(Number.parseInt(req.query.lines, 10) || 200, 1), 50000);

    // While the server is running, prefer the ANSI-preserving stdout buffer so
    // history renders with the exact same colors as the live console.
    if (String(req.query.ansi || '') === '1') {
      const state = consoleOutputBuffers.get(serverId);
      if (state && state.data.length) {
        let text = state.data.toString('utf8');
        if (state.baseOffset > 0) {
          const firstNewline = text.indexOf('\n');
          if (firstNewline !== -1) text = text.slice(firstNewline + 1);
        }
        const ansiLines = text.split(/\r?\n/);
        if (ansiLines.length && !text.endsWith('\n')) ansiLines.pop();
        const logs = ansiLines.filter(line => line.length > 0).slice(-limit);
        if (logs.length > 0) {
          return res.json({
            logs,
            totalLines: logs.length,
            source: `/servers/${serverId}/console-buffer (ANSI)`
          });
        }
      }
    }

    if (!fs.existsSync(logFile)) {
      return res.json({ logs: [], totalLines: 0, source: `/servers/${serverId}/logs/latest.log` });
    }
    const content = await fsp.readFile(logFile, 'utf8');
    const logs = content.split(/\r?\n/).filter((line, index, all) =>
      line.length > 0 || index < all.length - 1
    ).slice(-limit);
    
    // Return logs as-is - NO color modification whatsoever
    return res.json({ logs, totalLines: logs.length, source: `/servers/${serverId}/logs/latest.log` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ANSI-preserving live console stream from process stdout/stderr. This is kept
// in memory only and is deliberately separate from logs/latest.log.
app.get('/servers/:id/console/stream', auth, async (req, res) => {
  try {
    const serverId = Number(req.params.id);
    if (!Number.isSafeInteger(serverId) || serverId < 1) {
      return res.status(400).json({ error: 'Invalid server id' });
    }
    const state = consoleOutputBuffers.get(serverId);
    if (!state) return res.json({ chunk: '', offset: 0, baseOffset: 0, size: 0, reset: true });
    const wantsTail = String(req.query.offset || '') === 'tail';
    const requestedOffset = wantsTail ? state.totalOffset : Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
    const reset = requestedOffset < state.baseOffset || requestedOffset > state.totalOffset;
    const start = reset ? state.baseOffset : requestedOffset;
    const localStart = Math.max(0, start - state.baseOffset);
    const maxBytes = 512 * 1024;
    const endLocal = Math.min(state.data.length, localStart + maxBytes);
    const chunk = state.data.subarray(localStart, endLocal).toString('utf8');
    return res.json({ chunk, offset: state.baseOffset + endLocal, baseOffset: state.baseOffset, size: state.totalOffset, reset });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Incremental console stream endpoint. Byte offsets preserve repeated messages
// and avoid lossy snapshot comparison/deduplication in the panel.
app.get('/servers/:id/logs/stream', auth, async (req, res) => {
  let fd;
  try {
    const serverId = Number(req.params.id);
    if (!Number.isSafeInteger(serverId) || serverId < 1) {
      return res.status(400).json({ error: 'Invalid server id' });
    }
    const logFile = path.join(serverDir(serverId), 'logs', 'latest.log');
    if (!fs.existsSync(logFile)) {
      return res.json({ chunk: '', offset: 0, size: 0, reset: true });
    }
    const stat = await fsp.stat(logFile);
    const wantsTail = String(req.query.offset || '') === 'tail';
    const requestedOffset = wantsTail ? stat.size : Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
    const reset = !wantsTail && requestedOffset > stat.size;
    const start = reset ? 0 : requestedOffset;
    const maxBytes = 512 * 1024;
    const end = Math.min(stat.size, start + maxBytes);
    const length = Math.max(0, end - start);
    let chunk = '';
    if (length > 0) {
      fd = await fsp.open(logFile, 'r');
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await fd.read(buffer, 0, length, start);
      chunk = buffer.subarray(0, bytesRead).toString('utf8');
    }
    // Return chunk as-is - NO color modification
    res.json({ chunk, offset: end, size: stat.size, reset });
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    if (fd) await fd.close().catch(() => {});
  }
});

app.get('/servers/:id/files', auth, async (req, res) => {
  try {
    const r = await cmdFileList(Number(req.params.id), { path: req.query.path || '/' });
    res.json(r.result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Streaming file upload (raw body) for large files — bypasses the JSON command queue
app.post('/servers/:id/files/upload', auth, async (req, res) => {
  try {
    const serverId = Number(req.params.id);
    const targetDir = String(req.headers['x-target-dir'] || '/');
    const filename = sanitize(String(req.headers['x-filename'] || ''));
    if (!filename) return res.status(400).json({ error: 'Invalid filename' });
    const contentLength = Number(req.headers['content-length'] || 0);
    if (contentLength > MAX_UPLOAD_BYTES) {
      return res.status(413).json({ error: `File too large (max ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024 / 1024)} GB)` });
    }
    const dir = safeJoin(serverId, targetDir);
    ensureDir(dir);
    const target = path.join(dir, filename);
    let received = 0;
    let tooLarge = false;
    let settled = false;
    const cleanup = () => fs.unlink(target, () => {});
    const ws = fs.createWriteStream(target);
    req.on('data', (chunk) => {
      received += chunk.length;
      if (!tooLarge && received > MAX_UPLOAD_BYTES) {
        tooLarge = true;
        ws.destroy();
        cleanup();
        req.destroy();
        if (!settled) { settled = true; res.status(413).json({ error: `File too large (max ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024 / 1024)} GB)` }); }
      }
    });
    req.on('error', () => { ws.destroy(); cleanup(); });
    ws.on('error', (err) => {
      if (!settled && !res.headersSent) { settled = true; res.status(500).json({ error: err.message }); }
    });
    ws.on('finish', () => {
      if (!tooLarge && !settled) { settled = true; log(`[upload] Saved ${filename} (${received} bytes) for server ${serverId}`); res.json({ ok: true, result: { filename, size: received } }); }
    });
    req.pipe(ws);
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

app.get('/servers/:id/players/lifetime', auth, async (req, res) => {
  try {
    const result = await cmdLifetimePlayers(Number(req.params.id));
    res.json({ success: true, ...result.result });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.get('/servers/:id/players/data/:uuid', auth, async (req, res) => {
  try {
    const result = await cmdPlayerData(Number(req.params.id), req.params.uuid);
    if (!result.result.playerFound) return res.status(404).json({ success: false, ...result.result });
    res.json({ success: true, ...result.result });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.get('/servers/:id/players', auth, async (req, res) => {
  try {
    const serverId = Number(req.params.id);
    const players = await readOnlinePlayersFromLog(serverId);
    // Read ops/whitelist/banned files
    const read = (f) => {
      try { return JSON.parse(fs.readFileSync(safeJoin(serverId, f), 'utf8')); } catch { return []; }
    };
    let whitelistEnabled = false;
    const propsPath = safeJoin(serverId, 'server.properties');
    if (fs.existsSync(propsPath)) {
      const m = /^white-list=(true|false)$/m.exec(fs.readFileSync(propsPath, 'utf8'));
      if (m) whitelistEnabled = m[1] === 'true';
    }
    res.json({
      online: players,
      ops: read('ops.json'),
      whitelist: read('whitelist.json'),
      banned: read('banned-players.json'),
      bannedIps: read('banned-ips.json'),
      whitelistEnabled,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/servers/:id/worlds', auth, async (req, res) => {
  try {
    const r = await cmdWorldList(Number(req.params.id));
    res.json(r.result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/servers/:id/plugins', auth, async (req, res) => {
  try {
    const r = await cmdPluginList(Number(req.params.id));
    res.json(r.result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Server properties endpoint - read server.properties file
app.get('/servers/:id/properties', auth, async (req, res) => {
  try {
    const serverId = Number(req.params.id);
    if (!Number.isSafeInteger(serverId) || serverId < 1) {
      return res.status(400).json({ error: 'Invalid server id' });
    }
    const propsFile = path.join(serverDir(serverId), 'server.properties');
    const exists = fs.existsSync(propsFile);
    const mtime = exists ? fs.statSync(propsFile).mtime.toISOString() : null;

    // Raw strings in file order: the editor must show the same bytes that are
    // on disk, so no boolean/number coercion happens here.
    const entries = [];
    if (exists) {
      fs.readFileSync(propsFile, 'utf8').split(/\r?\n/).forEach(line => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) return;
        const idx = trimmed.indexOf('=');
        if (idx < 0) return;
        const key = trimmed.slice(0, idx).trim();
        const value = trimmed.slice(idx + 1).trim();
        entries.push({ key, value, boolean: value === 'true' || value === 'false' });
      });
    }

    res.json({
      ok: true,
      exists,
      mtime,
      entries,
      properties: Object.fromEntries(entries.map(e => [e.key, e.value]))
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Backups endpoint - list all backups for a server
app.get('/servers/:id/backups', auth, async (req, res) => {
  try {
    const serverId = Number(req.params.id);
    const backupDir = path.join(ROOT, 'backups', serverId.toString());
    let backups = [];
    
    if (fs.existsSync(backupDir)) {
      const files = fs.readdirSync(backupDir);
      backups = files
        .filter(f => f.endsWith('.zip'))
        .map(f => {
          const filePath = path.join(backupDir, f);
          const stats = fs.statSync(filePath);
          const sizeInBytes = stats.size;
          const sizeInMB = (sizeInBytes / (1024 * 1024)).toFixed(2);
          const sizeInGB = (sizeInBytes / (1024 * 1024 * 1024)).toFixed(2);
          const sizeStr = sizeInGB >= 1 ? `${sizeInGB} GB` : `${sizeInMB} MB`;
          
          return {
            file: f,
            name: f.replace('backup-', '').replace('.zip', ''),
            size: sizeStr,
            sizeBytes: sizeInBytes,
            modified: stats.mtime.toISOString(),
            created_at: stats.mtime.toISOString()
          };
        })
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    }
    
    res.json({ backups });
  } catch (err) { 
    res.status(500).json({ error: err.message }); 
  }
});

// Streaming backup upload - used by the PANEL during a server transfer to
// land the source node's archive on the target node. Raw body (not JSON),
// same 5 GB cap as file uploads. The filename must be a plain *.zip basename.
app.post('/servers/:id/backups/upload', auth, async (req, res) => {
  try {
    const serverId = Number(req.params.id);
    const filename = sanitize(String(req.headers['x-filename'] || ''));
    if (!filename || !/^[A-Za-z0-9._-]{1,120}\.zip$/.test(filename)) {
      return res.status(400).json({ error: 'Invalid backup filename (must be a simple *.zip basename)' });
    }
    const contentLength = Number(req.headers['content-length'] || 0);
    if (contentLength > MAX_UPLOAD_BYTES) {
      return res.status(413).json({ error: `File too large (max ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024 / 1024)} GB)` });
    }
    const backupDir = path.join(ROOT, 'backups', serverId.toString());
    ensureDir(backupDir);
    const target = path.join(backupDir, filename);
    let received = 0;
    let tooLarge = false;
    let settled = false;
    const cleanup = () => fs.unlink(target, () => {});
    const ws = fs.createWriteStream(target);
    req.on('data', (chunk) => {
      received += chunk.length;
      if (!tooLarge && received > MAX_UPLOAD_BYTES) {
        tooLarge = true;
        ws.destroy();
        cleanup();
        req.destroy();
        if (!settled) { settled = true; res.status(413).json({ error: `File too large (max 5 GB)` }); }
      }
    });
    req.on('error', () => { ws.destroy(); cleanup(); });
    ws.on('error', (err) => {
      if (!settled && !res.headersSent) { settled = true; res.status(500).json({ error: err.message }); }
    });
    ws.on('finish', () => {
      if (!tooLarge && !settled) { settled = true; log(`[backup-upload] Saved ${filename} (${received} bytes) for server ${serverId}`); res.json({ ok: true, result: { filename, size: received } }); }
    });
    req.pipe(ws);
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// Download backup endpoint - serve backup file
app.get('/servers/:id/backups/download/:filename', auth, async (req, res) => {
  try {
    const serverId = Number(req.params.id);
    const filename = req.params.filename;
    const backupDir = path.join(ROOT, 'backups', serverId.toString());
    const filePath = path.join(backupDir, filename);
    
    // Security check
    const resolved = path.resolve(filePath);
    if (!isPathInside(path.resolve(backupDir), resolved)) {
      return res.status(403).json({ error: 'Invalid path' });
    }
    
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Backup not found' });
    }
    
    res.download(filePath, filename);
  } catch (err) { 
    res.status(500).json({ error: err.message }); 
  }
});

// Startup
// ------------------------------------------------------------
async function main() {
  ensureDir(SERVERS_ROOT);
  
  // Load persisted start times from .server.starttime files
  // This allows uptime tracking to survive agent restarts
  try {
    if (fs.existsSync(SERVERS_ROOT)) {
      const serverDirs = fs.readdirSync(SERVERS_ROOT);
      for (const dir of serverDirs) {
        const serverId = parseInt(dir);
        if (isNaN(serverId)) continue;
        
        const startTimeFile = path.join(SERVERS_ROOT, dir, '.server.starttime');
        if (fs.existsSync(startTimeFile)) {
          try {
            const startTime = parseInt(fs.readFileSync(startTimeFile, 'utf8').trim());
            if (!isNaN(startTime) && startTime > 0) {
              serverStartTimes.set(serverId, startTime);
              log(`[init] Loaded persisted start time for server ${serverId}: ${new Date(startTime).toISOString()}`);
            }
          } catch (err) {
            log(`[init] Failed to load start time for server ${serverId}: ${err.message}`);
          }
        }
      }
    }
  } catch (err) {
    log(`[init] Failed to load persisted start times: ${err.message}`);
  }

  // ================================================
  // RESTORE PREVIOUSLY RUNNING SERVERS
  // ================================================
  async function restoreRunningServers() {
    try {
      log(`[init] Scanning for previously running servers...`);
      const serverDir_base = serverDir('');
      
      if (!fs.existsSync(serverDir_base)) {
        log(`[init] No servers directory found, skipping restoration`);
        return;
      }

      // Scan for .server.pid files that indicate previously running servers
      const dirs = fs.readdirSync(serverDir_base);
      for (const dir of dirs) {
        const pidFile = path.join(serverDir_base, dir, '.server.pid');
        const startTimeFile = path.join(serverDir_base, dir, '.server.starttime');
        
        if (fs.existsSync(pidFile)) {
          try {
            const pidContent = fs.readFileSync(pidFile, 'utf8').trim();
            const oldPid = parseInt(pidContent);
            const serverId = parseInt(dir);
            
            // Check if that process is actually still running
            let processExists = false;
            try {
              process.kill(oldPid, 0);  // Signal 0 just checks if process exists
              processExists = true;
            } catch (err) {
              processExists = false;
            }
            
            if (processExists) {
              log(`[init] Found running process from before restart: server=${dir} pid=${oldPid}`);
              // Don't clean up - process is still running
            } else {
              // Process doesn't exist - but check if server is actually running on its port
              log(`[init] Process ${oldPid} not found for server ${dir}, checking if port is listening...`);
              
              try {
                const isListening = await isServerPortListening(serverId);
                if (isListening) {
                  log(`[init] ✅ Server ${dir} is RUNNING on its port (detached process) - keeping PID file`);
                  // Server is running even though we can't find the process - likely detached
                  // Keep the PID file so we know to track it
                } else {
                  log(`[init] ❌ Server ${dir} not responding on port - cleaning up stale PID file`);
                  try { fs.unlinkSync(pidFile); } catch {}
                  try { fs.unlinkSync(startTimeFile); } catch {}
                }
              } catch (portCheckErr) {
                log(`[init] Error checking port for server ${dir}: ${portCheckErr.message}`);
                // On error, assume process is dead and clean up
                try { fs.unlinkSync(pidFile); } catch {}
                try { fs.unlinkSync(startTimeFile); } catch {}
              }
            }
          } catch (err) {
            log(`[init] Error reading PID file for server ${dir}: ${err.message}`);
          }
        }
      }
    } catch (err) {
      log(`[init] Error restoring servers: ${err.message}`);
    }
  }

  // Call restoration before starting HTTP server
  await restoreRunningServers();

  // Start HTTP server
  http.createServer(app).listen(config.port, config.bindHost, () => {
    log(`[http] listening on ${config.bindHost}:${config.port}`);
  });

  // Heartbeat loop
  setInterval(() => { sendHeartbeat().catch(e => log('[heartbeat] error', e.message)); }, config.heartbeatIntervalMs);
  sendHeartbeat().catch(() => {});

  // Command poll loop
  setInterval(() => { pollCommands().catch(e => log('[poll] error', e.message)); }, config.commandPollIntervalMs);

  log(`[agent] started: nodeId=${config.nodeId} panel=${config.panelUrl}`);
}

process.on('SIGINT', async () => {
  log('[agent] shutting down; servers will continue running in background');
  stopping = true;
  
  // DO NOT STOP SERVERS - Just detach and let them keep running
  // This allows servers to continue even if the agent crashes or is restarted
  for (const [id, child] of serverProcesses) {
    try {
      // Detach child process from agent - let it continue independently
      child.unref();
      log(`[agent] Detached server ${id} (PID ${child.pid}) - will continue running`);
    } catch (err) {
      log(`[agent] Error detaching server ${id}: ${err.message}`);
    }
  }
  
  // Clear server tracking map
  serverProcesses.clear();
  
  log('[agent] All servers detached and running in background. Exiting agent...');
  process.exit(0);
});

main().catch(err => { log('[fatal]', err.message); process.exit(1); });

// Rotate server log file on stop - rename latest.log to timestamped version
function rotateServerLog(serverId) {
  try {
    const dir = serverDir(serverId);
    const logsDir = path.join(dir, 'logs');
    const latestLogPath = path.join(logsDir, 'latest.log');
    
    if (!fs.existsSync(latestLogPath)) return; // No log file to rotate
    
    // Create timestamped filename: latest-2026-10-23_14-30-45.log
    const now = new Date();
    const timestamp = now.getFullYear() + '-' +
                      String(now.getMonth() + 1).padStart(2, '0') + '-' +
                      String(now.getDate()).padStart(2, '0') + '_' +
                      String(now.getHours()).padStart(2, '0') + '-' +
                      String(now.getMinutes()).padStart(2, '0') + '-' +
                      String(now.getSeconds()).padStart(2, '0');
    
    const archivedLogPath = path.join(logsDir, `latest-${timestamp}.log`);
    
    // Rename latest.log to latest-TIMESTAMP.log
    fs.renameSync(latestLogPath, archivedLogPath);
    log(`[rotate] Server ${serverId} log rotated: latest.log → latest-${timestamp}.log`);
  } catch (err) {
    log(`[rotate] Error rotating log for server ${serverId}: ${err.message}`);
  }
}


// ------------------------------------------------------------
// update-agent — panel-pushed self update (Admin -> Node Monitor)
// Mirrors install.sh update-wings: git fetch/reset to the target branch,
// npm install --omit=dev, node --check, then pm2 restart (or exit and let
// the supervisor restart us). config.json is untracked, so reset --hard
// cannot clobber the live node token. On any failure after the reset the
// previous HEAD is restored.
// ------------------------------------------------------------
async function cmdUpdateAgent(payload) {
  payload = payload || {};
  const branch = String(payload.branch || 'main').trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._\/-]{0,120}$/.test(branch)) {
    throw new Error('Invalid branch name (letters, digits, . _ / - only)');
  }
  const daemonDir = ROOT;
  const repoDir = path.resolve(daemonDir, '..');
  const gitDir = path.join(repoDir, '.git');
  if (!fs.existsSync(gitDir)) {
    throw new Error(`${repoDir} is not a git checkout — update this node manually (see daemon/README.md)`);
  }
  const steps = [];
  const run = async (cmd, args, cwd, timeoutMs = 300000) => {
    const { stdout, stderr } = await execFileAsync(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    return { stdout: String(stdout || ''), stderr: String(stderr || '') };
  };
  const step = (name, r) => steps.push({ name, out: (r.stdout || '').trim().slice(0, 400), err: (r.stderr || '').trim().slice(0, 400) });

  const prev = (await run('git', ['rev-parse', 'HEAD'], repoDir)).stdout.trim();
  step('head-before', { stdout: prev, stderr: '' });

  // Back up any locally modified TRACKED files (e.g. an operator hotfix never
  // committed) before the reset --hard discards them. Untracked files (live
  // config.json, daemon/servers) are untouched by resets anyway, so they are
  // not backed up here.
  let backupDir = null;
  try {
    const diff = await run('git', ['diff', '--name-only', 'HEAD'], repoDir);
    const modified = diff.stdout.split('\n').map(t => t.trim()).filter(Boolean);
    if (modified.length) {
      backupDir = path.join(LOG_DIR, `update-backup-${Date.now()}`);
      fs.mkdirSync(backupDir, { recursive: true });
      for (const rel of modified) {
        const src = path.join(repoDir, rel);
        const dst = path.join(backupDir, rel);
        try {
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(src, dst);
        } catch { /* file vanished between diff and copy — non-fatal */ }
      }
      log(`[update-agent] ${modified.length} locally modified file(s) backed up to ${backupDir}`);
      steps.push({ name: 'backup-local-modifications', out: `${modified.length} file(s) -> ${backupDir}`, err: '' });
    }
  } catch (backupErr) {
    // Non-fatal: proceed, but say so loudly so the admin knows a hotfix may be lost.
    log(`[update-agent] warning: could not back up local modifications (${backupErr.message}) — proceeding; any uncommitted changes to tracked files will be discarded`);
    steps.push({ name: 'backup-local-modifications', out: '', err: `backup failed: ${backupErr.message}` });
  }

  step('fetch', await run('git', ['fetch', '--depth', '1', 'origin', branch], repoDir));
  step('checkout', await run('git', ['checkout', '-B', branch, 'origin/' + branch], repoDir));
  step('reset', await run('git', ['reset', '--hard', 'origin/' + branch], repoDir));
  const next = (await run('git', ['rev-parse', 'HEAD'], repoDir)).stdout.trim();
  step('head-after', { stdout: next, stderr: '' });

  if (prev === next) {
    return { ok: true, result: { branch, previousHead: prev, head: next, updated: false, reason: 'already-current', backupDir, steps } };
  }

  try {
    step('npm install', await run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], daemonDir, 600000));
  } catch (npmErr) {
    // node_modules may be half-written; the agent itself is unchanged so it
    // would still boot, but roll the tree back to be consistent.
    await run('git', ['reset', '--hard', prev], repoDir).catch(() => {});
    const backupNote = backupDir ? `; locally modified files backed up at ${backupDir}` : '';
    throw new Error(`npm install failed (rolled back to ${prev.slice(0, 8)}${backupNote}): ${npmErr.message}`);
  }

  try {
    await run(process.execPath, ['--check', path.join(daemonDir, 'agent.js')], daemonDir, 60000);
  } catch (checkErr) {
    await run('git', ['reset', '--hard', prev], repoDir).catch(() => {});
    const backupNote = backupDir ? `; locally modified files backed up at ${backupDir}` : '';
    throw new Error(`agent.js failed syntax check (rolled back to ${prev.slice(0, 8)}${backupNote}): ${checkErr.message}`);
  }

  // Restart. pm2 (aegispanel-wings) is the supported supervisor; if pm2 is
  // missing, exit and rely on whatever supervisor launched us (systemd, docker).
  let restarted = 'pm2';
  try {
    await run('pm2', ['restart', 'aegispanel-wings'], repoDir, 60000);
  } catch (pm2Err) {
    restarted = 'exit-fallback';
    log(`[update-agent] pm2 restart unavailable (${pm2Err.message}) — exiting in 1s; the supervisor is expected to restart the agent`);
    setTimeout(() => process.exit(0), 1000);
  }
  return { ok: true, result: { branch, previousHead: prev, head: next, updated: true, restarted, backupDir, steps } };
}
