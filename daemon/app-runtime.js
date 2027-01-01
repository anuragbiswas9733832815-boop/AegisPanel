// ============================================================
// AegisPanel - Static Site Runtime
// ============================================================
// Spawned by the daemon as the "server process" for server_type=static.
// Serves a document root over HTTP with no dependencies.
//
//   node app-runtime.js <rootDir> <port>
//
// Behavior:
//  - GET/HEAD only
//  - path traversal outside the root is rejected (403)
//  - directories serve their index.html if present
//  - extensionless paths fall back to <root>/index.html (SPA routing);
//    paths that look like files (with an extension) get a real 404
//  - SIGTERM/SIGINT close the listener and exit 0 so the daemon's
//    graceful stop path works
// ============================================================

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const root = path.resolve(process.argv[2] || '.');
const port = parseInt(process.argv[3], 10);

if (!Number.isFinite(port) || port < 1 || port > 65535) {
    console.error(`[static] invalid port: ${process.argv[3]}`);
    process.exit(1);
}
if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    console.error(`[static] document root does not exist: ${root}`);
    process.exit(1);
}

const TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.txt': 'text/plain; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.pdf': 'application/pdf',
    '.xml': 'application/xml; charset=utf-8',
    '.webmanifest': 'application/manifest+json',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mp3': 'audio/mpeg',
    '.wasm': 'application/wasm'
};

function resolveInside(rawPath) {
    let urlPath;
    try { urlPath = decodeURIComponent(rawPath.split('?')[0].split('#')[0]); } catch { return null; }
    const resolved = path.resolve(root, '.' + urlPath);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
    return resolved;
}

function sendFile(res, filePath, method) {
    let st;
    try { st = fs.statSync(filePath); } catch { return false; }
    if (!st.isFile()) return false;
    res.writeHead(200, {
        'Content-Type': TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Content-Length': st.size,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff'
    });
    if (method === 'HEAD') { res.end(); return true; }
    fs.createReadStream(filePath).pipe(res);
    return true;
}

const server = http.createServer((req, res) => {
    try {
        const method = String(req.method || 'GET').toUpperCase();
        if (method !== 'GET' && method !== 'HEAD') {
            res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end('Method Not Allowed');
        }
        const resolved = resolveInside(req.url || '/');
        if (!resolved) {
            res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end('Forbidden');
        }

        let target = resolved;
        let st = null;
        try { st = fs.statSync(target); } catch { st = null; }
        if (st && st.isDirectory()) {
            target = path.join(target, 'index.html');
            try { fs.accessSync(target, fs.constants.R_OK); } catch {
                res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
                return res.end('Directory listing is disabled');
            }
        }
        if (sendFile(res, target, method)) return;

        // SPA fallback only for extensionless paths — missing assets must 404
        if (!path.extname(resolved)) {
            const fallback = path.join(root, 'index.html');
            if (sendFile(res, fallback, method)) return;
        }
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 Not Found');
    } catch (err) {
        console.error('[static] request error:', err.message);
        try { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Internal Server Error'); } catch {}
    }
});

server.listen(port, '0.0.0.0', () => {
    console.log(`[static] serving ${root} on 0.0.0.0:${port}`);
});

function shutdown() {
    console.log('[static] shutting down');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
