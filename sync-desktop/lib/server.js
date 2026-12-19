'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { exec, execFile } = require('node:child_process');

const UI_HTML_PATH = path.join(__dirname, '..', 'ui', 'index.html');
const UI_FAVICON_PATH = path.join(__dirname, '..', 'ui', 'favicon.ico');
const UI_ICON_PNG_PATH = path.join(__dirname, '..', 'ui', 'icon.png');

function readBodyBuffer(req, limitBytes = 250 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error('Request body exceeds size limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const buf = await readBodyBuffer(req, 4 * 1024 * 1024);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function openBrowser(url) {
  if (process.platform === 'win32') {
    exec(`start "" "${url}"`);
  } else if (process.platform === 'darwin') {
    exec(`open "${url}"`);
  } else {
    exec(`xdg-open "${url}"`);
  }
}

/** Opens the native OS folder chooser dialog and resolves to the selected path or null. */
function pickNativeFolder(title = 'Select Folder') {
  return new Promise(resolve => {
    if (process.platform === 'win32') {
      const safeTitle = String(title).replace(/'/g, "''");
      const psScript = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$owner = New-Object System.Windows.Forms.Form',
        '$owner.TopMost = $true',
        '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
        `$dlg.Description = '${safeTitle}'`,
        '$dlg.UseDescriptionForTitle = $true',
        'if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }',
        '$owner.Dispose()'
      ].join('; ');
      execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], { timeout: 120_000 }, (err, stdout) => {
        if (err) return resolve(null);
        const picked = String(stdout || '').trim();
        resolve(picked || null);
      });
      return;
    }
    if (process.platform === 'darwin') {
      const safeTitle = String(title).replace(/"/g, '\\"');
      execFile('osascript', ['-e', `POSIX path of (choose folder with prompt "${safeTitle}")`], { timeout: 120_000 }, (err, stdout) => {
        if (err) return resolve(null);
        const picked = String(stdout || '').trim().replace(/\/$/, '');
        resolve(picked || null);
      });
      return;
    }
    execFile('zenity', ['--file-selection', '--directory', `--title=${title}`], { timeout: 120_000 }, (err, stdout) => {
      if (err) return resolve(null);
      const picked = String(stdout || '').trim();
      resolve(picked || null);
    });
  });
}

function startWebUiServer(engine, { port = 45170, open = true } = {}) {
  const sseClients = new Set();

  const onEvent = ev => {
    const payload = `data: ${JSON.stringify(ev)}\n\n`;
    for (const res of sseClients) {
      try { res.write(payload); } catch { sseClients.delete(res); }
    }
  };
  engine.on('event', onEvent);
  engine.rescheduleAutoSync();
  engine.rescheduleWatchSync();
  engine.syncLanServer().catch(() => {});

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      const pathname = u.pathname;

      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = fs.readFileSync(UI_HTML_PATH, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && pathname === '/favicon.ico') {
        if (fs.existsSync(UI_FAVICON_PATH)) {
          const buf = fs.readFileSync(UI_FAVICON_PATH);
          res.writeHead(200, {
            'Content-Type': 'image/x-icon',
            'Content-Length': buf.length,
            'Cache-Control': 'public, max-age=86400'
          });
          res.end(buf);
          return;
        }
        res.writeHead(404);
        res.end();
        return;
      }

      if (req.method === 'GET' && (pathname === '/icon.png' || pathname === '/apple-touch-icon.png')) {
        if (fs.existsSync(UI_ICON_PNG_PATH)) {
          const buf = fs.readFileSync(UI_ICON_PNG_PATH);
          res.writeHead(200, {
            'Content-Type': 'image/png',
            'Content-Length': buf.length,
            'Cache-Control': 'public, max-age=86400'
          });
          res.end(buf);
          return;
        }
        res.writeHead(404);
        res.end();
        return;
      }

      if (req.method === 'GET' && pathname === '/manifest.webmanifest') {
        const manifest = Buffer.from(JSON.stringify({
          name: 'Antigravity Sync',
          short_name: 'Antigravity Sync',
          start_url: '/',
          display: 'standalone',
          theme_color: '#070b14',
          background_color: '#070b14',
          icons: [
            { src: '/icon.png', sizes: '256x256', type: 'image/png', purpose: 'any' }
          ]
        }), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'application/manifest+json; charset=utf-8',
          'Content-Length': manifest.length,
          'Cache-Control': 'no-store'
        });
        res.end(manifest);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        res.write(`data: ${JSON.stringify({ type: 'hello', data: engine.getStatus() })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        sendJson(res, 200, { ok: true, status: engine.getStatus(), config: engine.getPublicConfig() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/config') {
        const body = await readJsonBody(req);
        const config = engine.updateConfig(body);
        sendJson(res, 200, { ok: true, config, status: engine.getStatus() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/test') {
        const body = await readJsonBody(req);
        const result = await engine.testConnection(body.provider);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sync') {
        const body = await readJsonBody(req);
        const result = await engine.runSync({
          direction: body.direction || 'bidirectional',
          dryRun: Boolean(body.dryRun),
          provider: body.provider || null,
          project: body.project || null,
          interactive: body.interactive !== false
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sync/cancel') {
        sendJson(res, 200, engine.cancelSync());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sync/check-pull') {
        sendJson(res, 200, engine.triggerAppOpenPull());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/conflict/resolve') {
        const body = await readJsonBody(req);
        const result = engine.resolveConflict(body.conflictId || '', {
          choice: body.choice || 'skip',
          applyToAll: Boolean(body.applyToAll),
          selectedLocalStepIdxs: Array.isArray(body.selectedLocalStepIdxs) ? body.selectedLocalStepIdxs : [],
          selectedRemoteStepIdxs: Array.isArray(body.selectedRemoteStepIdxs) ? body.selectedRemoteStepIdxs : []
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/backups') {
        sendJson(res, 200, engine.listBackups());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/backups/restore') {
        const body = await readJsonBody(req);
        sendJson(res, 200, engine.restoreBackup(body.id || ''));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/backups/delete') {
        const body = await readJsonBody(req);
        sendJson(res, 200, engine.deleteBackup(body.id || ''));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/backups/clear') {
        const body = await readJsonBody(req);
        sendJson(res, 200, engine.clearBackups(body.kind || 'all'));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, engine.getHealthReport());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/health/compact') {
        const body = await readJsonBody(req);
        const result = await engine.compactRemote(body.convId || '');
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/lan/info') {
        sendJson(res, 200, { ok: true, info: engine.getLanInfo() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/lan/reveal') {
        sendJson(res, 200, engine.revealLanSecret());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/lan/regenerate') {
        engine.updateConfig({ regenerateLanSecret: true });
        sendJson(res, 200, { ...engine.revealLanSecret(), config: engine.getPublicConfig() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/projects/discover') {
        const body = await readJsonBody(req);
        const result = engine.discoverProjects(body.dir || null);
        sendJson(res, 200, { ...result, status: engine.getStatus() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/projects/test') {
        const body = await readJsonBody(req);
        const result = await engine.testProjectConnection(body.name || '');
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/projects/sync') {
        const body = await readJsonBody(req);
        const result = await engine.runSync({
          direction: body.direction || 'bidirectional',
          dryRun: Boolean(body.dryRun),
          project: body.name || ''
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/pick-folder') {
        const body = await readJsonBody(req);
        const picked = await pickNativeFolder(body.title || 'Select Project Folder');
        if (!picked) {
          sendJson(res, 200, { ok: false, cancelled: true, path: null });
          return;
        }
        sendJson(res, 200, engine.inspectFolder(picked));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/gdrive/auth') {
        const result = await engine.startGoogleAuth();
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/gdrive/disconnect') {
        const config = engine.disconnectGoogle();
        sendJson(res, 200, { ok: true, config });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/file/export') {
        const built = await engine.exportArchiveBuffer();
        const d = new Date();
        const pad = n => String(n).padStart(2, '0');
        const fname = `antigravity-sync-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.agysync.zip`;
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${fname}"`,
          'Content-Length': built.buffer.length
        });
        res.end(built.buffer);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/file/import') {
        const raw = await readBodyBuffer(req);
        const result = await engine.importArchiveBuffer(raw);
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (e) {
      sendJson(res, 500, { ok: false, error: e.message || String(e) });
    }
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const actualPort = server.address().port;
      const url = `http://127.0.0.1:${actualPort}`;
      console.log(`Antigravity Desktop Sync UI running at ${url}`);
      console.log('Press Ctrl+C to stop.');
      if (open) openBrowser(url);
      resolve({
        server,
        url,
        close: () => {
          engine.off('event', onEvent);
          engine.stopAutoSync();
          engine.stopWatchSync();
          engine.stopLanServer();
          for (const c of sseClients) try { c.end(); } catch {}
          server.close();
        }
      });
    });
  });
}

module.exports = { startWebUiServer };
