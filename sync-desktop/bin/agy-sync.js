#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { SyncEngine } = require('../lib/engine');
const { startWebUiServer } = require('../lib/server');

function printHelp() {
  console.log(`Antigravity Desktop Sync CLI (Laptop <-> Android)

Usage:
  agy-sync ui [--port 45170] [--no-open]                  Launch built-in local Web UI
  agy-sync sync [--dry-run] [--provider P] [--project N]  Sync Chats + ALL project repos (or 1 project)
  agy-sync push [--dry-run] [--provider P] [--project N]  Push Chats + ALL project repos
  agy-sync pull [--dry-run] [--provider P] [--project N]  Pull Chats + ALL project repos
  agy-sync preview [--provider P] [--project N]           Dry-run preview across all repos
  agy-sync discover [parentDir]                           Auto-discover Antigravity projects & .git repos
  agy-sync add-parent <folder>                            Add a PC parent folder containing multiple projects
  agy-sync add-project <name> <folder> [--repo owner/repo] [--branch main]
  agy-sync test [--provider P] [--project N]              Test global store or a single project repo
  agy-sync export <out.agysync.zip>                       Export portable .agysync.zip archive
  agy-sync import <in.agysync.zip>                        Import & merge portable .agysync.zip archive
  agy-sync auth gdrive                                    Connect Google Drive via browser OAuth 2.0
  agy-sync watch [--interval 15]                          Periodic auto-sync in foreground (minutes)
  agy-sync status                                         Show sync status & per-project states
  agy-sync config [set <key> <value>]                     Show or update sync configuration

Providers (-p / --provider): github | gdrive | file`);
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        flags[k] = next;
        i++;
      } else {
        flags[k] = true;
      }
    } else if (a === '-p' && argv[i + 1]) {
      flags.provider = argv[++i];
    } else if (a === '-h') {
      flags.help = true;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0] || 'ui';
  if (flags.help || cmd === 'help') {
    printHelp();
    return;
  }

  const engine = new SyncEngine(flags['sync-home'] || undefined);

  if (cmd === 'ui') {
    const port = Number(flags.port || 45170);
    await startWebUiServer(engine, { port, open: !flags['no-open'] });
    return;
  }

  if (cmd === 'status') {
    console.log(JSON.stringify(engine.getStatus(), null, 2));
    return;
  }

  if (cmd === 'discover') {
    const res = engine.discoverProjects(positional[1] || null);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'add-parent') {
    if (!positional[1]) {
      console.error('Usage: agy-sync add-parent <folder>');
      process.exit(2);
    }
    const dir = path.resolve(positional[1]);
    const cfg = engine.getConfig();
    const parents = [...new Set([...(cfg.projectParentDirs || []), dir])];
    engine.updateConfig({ projectParentDirs: parents });
    const disc = engine.discoverProjects(dir);
    console.log(JSON.stringify(disc, null, 2));
    return;
  }

  if (cmd === 'add-project') {
    const name = positional[1];
    const folder = positional[2];
    if (!name || !folder) {
      console.error('Usage: agy-sync add-project <name> <folder> [--repo owner/repo] [--branch main]');
      process.exit(2);
    }
    const inspected = engine.inspectFolder(folder);
    const cfg = engine.getConfig();
    const next = (cfg.projectMappings || []).filter(m => m.name !== name);
    next.push({
      name,
      localPath: inspected.path,
      enabled: true,
      githubRepo: flags.repo || inspected.githubRepo || '',
      githubBranch: flags.branch || inspected.githubBranch || 'main',
      githubBasePath: flags['base-path'] || '',
      githubToken: flags.token || ''
    });
    console.log(JSON.stringify(engine.updateConfig({ projectMappings: next }), null, 2));
    return;
  }

  if (cmd === 'config') {
    if (positional[1] === 'set' && positional[2] !== undefined) {
      const key = positional[2];
      let val = positional[3];
      if (val === 'true') val = true;
      else if (val === 'false') val = false;
      else if (/^\d+$/.test(val || '')) val = Number(val);
      console.log(JSON.stringify(engine.updateConfig({ [key]: val }), null, 2));
    } else if (positional[1] === 'add-project' && positional[2] && positional[3]) {
      const inspected = engine.inspectFolder(positional[3]);
      const cfg = engine.getConfig();
      const next = (cfg.projectMappings || []).filter(m => m.name !== positional[2]);
      next.push({
        name: positional[2],
        localPath: inspected.path,
        enabled: true,
        githubRepo: flags.repo || inspected.githubRepo || '',
        githubBranch: flags.branch || inspected.githubBranch || 'main',
        githubBasePath: ''
      });
      console.log(JSON.stringify(engine.updateConfig({ projectMappings: next }), null, 2));
    } else {
      console.log(JSON.stringify(engine.getPublicConfig(), null, 2));
    }
    return;
  }

  if (cmd === 'test') {
    const res = flags.project
      ? await engine.testProjectConnection(flags.project)
      : await engine.testConnection(flags.provider);
    console.log(JSON.stringify(res, null, 2));
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (cmd === 'auth' && positional[1] === 'gdrive') {
    const res = await engine.startGoogleAuth();
    console.log(res.message);
    return;
  }

  if (cmd === 'export') {
    const out = positional[1] || `antigravity-sync-${Date.now()}.agysync.zip`;
    const res = await engine.exportArchiveToFile(out);
    console.log(res.message);
    return;
  }

  if (cmd === 'import') {
    if (!positional[1]) {
      console.error('Missing path to .agysync.zip archive');
      process.exit(2);
    }
    const res = await engine.importArchiveFromFile(positional[1]);
    console.log(res.message);
    return;
  }

  if (cmd === 'sync' || cmd === 'push' || cmd === 'pull' || cmd === 'preview') {
    const direction = cmd === 'push' || cmd === 'pull' ? cmd : 'bidirectional';
    const dryRun = cmd === 'preview' || Boolean(flags['dry-run']);
    engine.on('event', ev => {
      if (ev.type === 'progress') process.stderr.write(`\r${ev.data.phase}                    `);
    });
    const res = await engine.runSync({
      direction,
      dryRun,
      provider: flags.provider || null,
      project: flags.project || null
    });
    process.stderr.write('\n');
    console.log(JSON.stringify(res, null, 2));
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (cmd === 'watch') {
    const mins = Math.max(1, Number(flags.interval || engine.getConfig().autoSyncIntervalMinutes || 15));
    console.log(`Watching and syncing Chats + ALL project repos every ${mins} min (Ctrl+C to stop)...`);
    const tick = async () => {
      const r = await engine.runSync({
        direction: 'bidirectional',
        provider: flags.provider || null,
        project: flags.project || null,
        isAuto: true
      });
      console.log(`[${new Date().toLocaleTimeString()}] ${r.ok ? r.message : 'ERROR: ' + r.error}`);
    };
    await tick();
    setInterval(tick, mins * 60 * 1000);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(2);
}

main().catch(err => {
  console.error('Error:', err.message || err);
  process.exit(1);
});
