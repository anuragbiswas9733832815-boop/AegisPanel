// ================================================
// pelican-eggs/eggs catalog integration (trusted source, reviewed import)
// ================================================
// The catalog is refreshed by downloading the pelican-eggs/eggs repo tarball
// (one bounded download) and extracting only egg JSON files into
// panel/eggs-cache/. Nothing from the repo is executed — not at refresh, not
// at import, and not at create time unless the admin explicitly marks the
// egg's install script as trusted on its review card.
//
// Import produces a *draft* custom_server_type (enabled=0) which the admin
// reviews (docker images, variables, install script, config-file auto-patch
// table) before enabling it for server creation.
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const axios = require('axios');
const { execFile } = require('child_process');

const CACHE_DIR = path.join(__dirname, 'eggs-cache');
const INDEX_FILE = path.join(CACHE_DIR, 'index.json');
const EGG_TARBALL_URL = 'https://codeload.github.com/pelican-eggs/eggs/tar.gz/refs/heads/master';

const MAX_TARBALL_BYTES = 150 * 1024 * 1024; // far above the real ~4.5 MB repo
const MAX_EGG_FILES = 5000;                  // extracted .json cap
const MAX_EGG_BYTES = 512 * 1024;            // per egg JSON
const MAX_TOTAL_EXTRACT = 200 * 1024 * 1024; // stop-walk byte cap
const MAX_SCRIPT_BYTES = 64 * 1024;          // install script cap
const MAX_VARIABLES = 100;
const MAX_REPLACES_PER_FILE = 100;
const MAX_CONFIG_FILES = 50;
const MAX_VALUE_BYTES = 2000;

// Config-file parsers the AegisPanel daemon understands (subset of wings).
// yaml/yml/xml/toml appear in the catalog but are dropped at import time with
// a warning — never silently half-applied.
const EGG_CFG_SUPPORTED = ['properties', 'ini', 'json', 'file'];

const UA = 'AegisPanel/1.0 (+https://github.com/anuragbiswas9733832815-boop/AegisPanel)';

function log(...args) { console.log('[eggs]', ...args); }

function safeString(value, maxLen) {
    const s = String(value == null ? '' : value);
    return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function slugify(value) {
    return safeString(value, 80).toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'egg';
}

// ---------- refresh (tarball download + extract + index) ----------

async function downloadTarball(targetPath) {
    const res = await axios({
        url: EGG_TARBALL_URL, method: 'GET', responseType: 'stream',
        timeout: 120000, maxRedirects: 5,
        maxContentLength: MAX_TARBALL_BYTES,
        maxBodyLength: MAX_TARBALL_BYTES,
        headers: { 'User-Agent': UA }
    });
    const contentLength = parseInt(res.headers['content-length'] || '0', 10);
    if (contentLength && contentLength > MAX_TARBALL_BYTES) {
        res.data.destroy();
        throw new Error(`Egg catalog download too large (${contentLength} bytes)`);
    }
    await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(targetPath);
        let written = 0;
        res.data.on('data', (chunk) => {
            written += chunk.length;
            if (written > MAX_TARBALL_BYTES) {
                res.data.destroy(new Error('Egg catalog download exceeded size limit'));
            }
        });
        res.data.pipe(out);
        res.data.on('error', reject);
        out.on('error', reject);
        out.on('finish', resolve);
    });
}

function tarExtract(tarballPath, destDir) {
    return new Promise((resolve, reject) => {
        execFile('tar', ['-xzf', tarballPath, '-C', destDir, '--strip-components=1', '--no-same-owner', '--no-same-permissions'],
            { timeout: 120000 },
            (err, _stdout, stderr) => {
                if (err) reject(new Error('tar extraction failed: ' + (stderr || err.message)));
                else resolve();
            });
    });
}

function walkJson(rootDir) {
    const out = [];
    let totalBytes = 0, fileCount = 0;
    const stack = [rootDir];
    while (stack.length) {
        const dir = stack.pop();
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            // Refuse path traversal through symlinks
            if (entry.isSymbolicLink()) continue;
            if (entry.isDirectory()) {
                if (full.length > 400) continue;
                stack.push(full);
                continue;
            }
            if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue;
            let stat;
            try { stat = fs.statSync(full); } catch { continue; }
            totalBytes += stat.size;
            fileCount++;
            if (fileCount > MAX_EGG_FILES) throw new Error(`Egg catalog has too many JSON files (> ${MAX_EGG_FILES})`);
            if (totalBytes > MAX_TOTAL_EXTRACT) throw new Error('Egg catalog extracted size exceeded limit');
            out.push({ full, rel: path.relative(rootDir, full), size: stat.size });
        }
    }
    return out;
}

// Parses and validates one egg JSON file. Returns {egg, warnings} or throws.
function sanitizeEgg(rawText, sourcePath) {
    const warnings = [];
    if (rawText.length > MAX_EGG_BYTES) throw new Error(`Egg exceeds ${MAX_EGG_BYTES} bytes`);
    let data;
    try { data = JSON.parse(rawText); } catch { throw new Error('Egg JSON is invalid'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Egg JSON must be an object');

    const name = safeString(data.name, 120).trim();
    if (!name) throw new Error('Egg is missing a name');

    // docker_images: {label: image}
    const dockerImages = {};
    const imgSrc = (data.docker_images && typeof data.docker_images === 'object') ? data.docker_images : {};
    for (const [label, image] of Object.entries(imgSrc)) {
        const img = safeString(image, 300).trim();
        if (!img) continue;
        dockerImages[safeString(label, 120).trim() || 'image'] = img;
        if (Object.keys(dockerImages).length >= 20) break;
    }
    if (Object.keys(dockerImages).length === 0) throw new Error('Egg declares no docker images');

    const startup = safeString(data.startup, 1500).trim();
    if (!startup) throw new Error('Egg is missing a startup command');

    const author = safeString(data.author, 200).trim();
    const description = safeString(data.description, 1000).trim();

    const features = Array.isArray(data.features)
        ? data.features.map(f => safeString(f, 60)).filter(Boolean).slice(0, 30)
        : [];

    // variables
    const variables = [];
    if (Array.isArray(data.variables)) {
        for (const v of data.variables.slice(0, MAX_VARIABLES)) {
            if (!v || typeof v !== 'object') continue;
            const envVariable = safeString(v.env_variable, 80).trim();
            if (!envVariable || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envVariable)) continue;
            variables.push({
                name: safeString(v.name, 120).trim() || envVariable,
                description: safeString(v.description, 300).trim(),
                env_variable: envVariable,
                default_value: safeString(v.default_value, 500),
                user_viewable: v.user_viewable !== false,
                user_editable: v.user_editable !== false,
                rules: safeString(v.rules, 200).trim()
            });
        }
    }

    // config.files — supports both the stringified modern format and a plain object
    let cfgFiles = {};
    const rawFiles = data.config && data.config.files;
    if (rawFiles) {
        try {
            cfgFiles = typeof rawFiles === 'string' ? JSON.parse(rawFiles) : rawFiles;
        } catch (err) {
            warnings.push('config.files could not be parsed and was dropped: ' + err.message);
            cfgFiles = {};
        }
    }
    const files = sanitizeEggConfigFiles(cfgFiles, warnings);

    // config.stop — "^C" style signal or a literal command line
    let stopCommand = '^C';
    try {
        if (data.config && data.config.stop != null) stopCommand = safeString(typeof data.config.stop === 'string' ? data.config.stop : JSON.stringify(data.config.stop), 100).trim() || '^C';
    } catch { stopCommand = '^C'; }

    // install script — stored verbatim but NEVER executed unless the admin
    // explicitly marks it trusted on the review card.
    let installScript = null, installImage = null, installEntrypoint = 'ash';
    const installation = data.scripts && data.scripts.installation;
    if (installation && typeof installation === 'object') {
        if (typeof installation.script === 'string' && installation.script.trim()) {
            if (installation.script.length > MAX_SCRIPT_BYTES) {
                warnings.push(`Install script is ${installation.script.length} bytes (> ${MAX_SCRIPT_BYTES}) and was dropped — refusing to import it.`);
            } else {
                installScript = installation.script;
            }
        }
        if (installation.container) installImage = safeString(installation.container, 300).trim();
        if (installation.entrypoint) installEntrypoint = safeString(installation.entrypoint, 60).trim() || 'ash';
    }

    const category = safeString(String(sourcePath || '').split(path.sep)[0] || 'eggs', 80);

    return {
        egg: {
            name, author, description, features, dockerImages, variables,
            files, stopCommand, installScript, installImage, installEntrypoint,
            startup, category: category || 'eggs'
        },
        warnings
    };
}

// Normalize an egg's config.files object into a bounded wings-style list:
//   [{ file, parser, replace: [{ match, if_value, replace_with }] }]
// Drops unsupported parsers and unsafe paths, coerces values to scalars.
function sanitizeEggConfigFiles(cfgFiles, warnings) {
    warnings = warnings || [];
    const out = [];
    if (!cfgFiles || typeof cfgFiles !== 'object') return out;
    for (const [fileName, spec] of Object.entries(cfgFiles)) {
        if (out.length >= MAX_CONFIG_FILES) { warnings.push('Too many config files in egg; rest were dropped'); break; }
        const clean = safeString(fileName, 210).replace(/\\/g, '/');
        if (!clean || clean.startsWith('/') || clean.split('/').includes('..')) {
            warnings.push(`config.files: unsafe path "${fileName}" dropped`);
            continue;
        }
        if (!spec || typeof spec !== 'object') { warnings.push(`config.files: ${clean} has no spec; dropped`); continue; }
        const parser = safeString(spec.parser, 20).toLowerCase().trim();
        if (!EGG_CFG_SUPPORTED.includes(parser)) {
            warnings.push(`config.files: ${clean} uses unsupported parser "${parser}" — skipped (supported: ${EGG_CFG_SUPPORTED.join(', ')})`);
            continue;
        }
        const find = (spec.find && typeof spec.find === 'object') ? spec.find : {};
        const replace = [];
        for (const [match, rawReplace] of Object.entries(find)) {
            if (replace.length >= MAX_REPLACES_PER_FILE) { warnings.push(`config.files: ${clean} has too many replaces; rest dropped`); break; }
            const matchClean = safeString(match, 200);
            if (!matchClean) continue;
            let value = rawReplace;
            if (value !== null && typeof value === 'object') value = JSON.stringify(value);
            const replaceWith = safeString(value == null ? '' : (typeof value === 'boolean' ? String(value) : String(value)), MAX_VALUE_BYTES);
            replace.push({ match: matchClean, if_value: '', replace_with: replaceWith });
        }
        out.push({ file: clean, parser, replace });
    }
    return out;
}

// Refresh = wipe cache, download tarball, extract, re-index.
async function refreshEggsCache() {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const tmp = path.join(os.tmpdir(), `aegispanel-eggs-${Date.now()}.tar.gz`);
    const stage = path.join(os.tmpdir(), `aegispanel-eggs-${Date.now()}-stage`);
    try {
        await downloadTarball(tmp);
        fs.mkdirSync(stage, { recursive: true });
        await tarExtract(tmp, stage);
        const jsonFiles = walkJson(stage);

        // Stage into a fresh dir, then swap in atomically-ish (rename).
        const fresh = CACHE_DIR + '.fresh';
        fs.rmSync(fresh, { recursive: true, force: true });
        fs.mkdirSync(fresh, { recursive: true });

        const index = [];
        let imported = 0, skipped = 0;
        const skippedList = [];
        for (const jf of jsonFiles) {
            const rel = jf.rel;
            // only real eggs (anything with a name + docker_images); READMEs and
            // metadata JSON fail validation safely
            let parsed;
            try {
                parsed = sanitizeEgg(fs.readFileSync(jf.full, 'utf8'), rel);
            } catch (err) {
                skipped++;
                if (skippedList.length < 100) skippedList.push({ path: rel, error: err.message });
                continue;
            }
            const category = rel.split(path.sep)[0] || 'eggs';
            const slug = slugify(parsed.egg.name);
            const key = `egg-${category}-${slug}`.replace(/[^a-z0-9-]+/g, '-').slice(0, 32);
            const target = path.join(fresh, key + '.json');
            fs.writeFileSync(target, JSON.stringify({ key, sourcePath: rel, importedAt: new Date().toISOString(), ...parsed.egg }, null, 2), 'utf8');
            index.push({
                key,
                name: parsed.egg.name,
                author: parsed.egg.author,
                description: parsed.egg.description,
                category,
                hasInstall: !!parsed.egg.installScript,
                parsers: [...new Set(parsed.egg.files.map(f => f.parser))],
                variableCount: parsed.egg.variables.length
            });
            imported++;
        }

        // Swap cache dirs
        const backup = CACHE_DIR + '.old';
        fs.rmSync(backup, { recursive: true, force: true });
        try { fs.renameSync(CACHE_DIR, backup); } catch { /* cache may not exist yet */ }
        fs.renameSync(fresh, CACHE_DIR);
        fs.rmSync(backup, { recursive: true, force: true });

        index.sort((a, b) => (a.category + a.name).localeCompare(b.category + b.name));
        fs.writeFileSync(INDEX_FILE, JSON.stringify({ refreshedAt: new Date().toISOString(), eggs: index }, null, 2), 'utf8');
        log(`cached ${imported} eggs (${skipped} skipped)`);
        return { count: imported, skipped, skippedList };
    } finally {
        fs.rmSync(tmp, { force: true });
        fs.rmSync(stage, { recursive: true, force: true });
    }
}

function listEggs() {
    try {
        const data = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
        return data.eggs || [];
    } catch {
        return [];
    }
}

function cacheInfo() {
    try {
        const data = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
        return { refreshedAt: data.refreshedAt || null, count: (data.eggs || []).length };
    } catch {
        return { refreshedAt: null, count: 0 };
    }
}

function getEgg(key) {
    const clean = safeString(key, 64);
    if (!/^egg-[a-z0-9-]+$/.test(clean)) return null;
    const file = path.join(CACHE_DIR, clean + '.json');
    if (!file.startsWith(CACHE_DIR)) return null;
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
}

module.exports = {
    CACHE_DIR,
    EGG_CFG_SUPPORTED,
    refreshEggsCache,
    listEggs,
    cacheInfo,
    getEgg,
    sanitizeEggConfigFiles
};
