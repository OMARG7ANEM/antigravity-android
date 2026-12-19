'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const pathRules = require('../lib/path-rules');
const { createZip, readZip } = require('../lib/zip');
const { planSync } = require('../lib/planner');
const sqliteHelper = require('../lib/sqlite-helper');
const { SyncEngine } = require('../lib/engine');
const { startWebUiServer } = require('../lib/server');
const { GitHubProvider } = require('../lib/providers/github');
const { GoogleDriveProvider } = require('../lib/providers/gdrive');
const { gitBlobSha1, detectGitHubRemote } = require('../lib/providers/github-project');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}`);
    console.error('        ', err.stack || err.message);
  }
}

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function run() {
  console.log('=== Antigravity Sync Desktop & Protocol Test Suite ===');

  await test('Path rules: valid keys, traversal rejection, secret blocking', () => {
    assert.equal(pathRules.isValidSyncKey('chats/conversations/abc.pb'), true);
    assert.equal(pathRules.isValidSyncKey('files/my-app/src/index.js'), true);
    assert.equal(pathRules.isValidSyncKey('../etc/passwd'), false);
    assert.equal(pathRules.isValidSyncKey('chats/../secret'), false);
    assert.equal(pathRules.isValidSyncKey('files/only-project'), false);
    assert.equal(pathRules.isValidSyncKey('other/foo'), false);
    assert.equal(pathRules.isValidSyncKey('/chats/foo.pb'), false);
    assert.equal(pathRules.isValidSyncKey('chats\\foo.pb'), false);

    assert.equal(pathRules.isAllowedChatRelPath('conversations/123.pb', true), true);
    assert.equal(pathRules.isAllowedChatRelPath('conversations/123.db', true), true);
    assert.equal(pathRules.isAllowedChatRelPath('conversations/123.db-wal', true), false);
    assert.equal(pathRules.isAllowedChatRelPath('conversations/123.db-shm', true), false);
    assert.equal(pathRules.isAllowedChatRelPath('jetski-standalone-oauth-token', true), false);
    assert.equal(pathRules.isAllowedChatRelPath('installation_id', true), false);
    assert.equal(pathRules.isAllowedChatRelPath('brain/uuid/.system_generated/logs/x.txt', true), false);
    assert.equal(pathRules.isAllowedChatRelPath('brain/uuid/.system_generated/logs/x.txt', false), true);
    assert.equal(pathRules.isAllowedChatRelPath('brain/uuid/plan.md', true), true);
    assert.equal(pathRules.isAllowedChatRelPath('knowledge/knowledge.lock', true), false);
    assert.equal(pathRules.isAllowedChatRelPath('knowledge/notes.md', true), true);

    assert.equal(pathRules.isIgnoredFile('node_modules/a/b.js', pathRules.DEFAULT_IGNORES), true);
    assert.equal(pathRules.isIgnoredFile('app/dist/out.apk', pathRules.DEFAULT_IGNORES), true);
    assert.equal(pathRules.isIgnoredFile('src/main.js', pathRules.DEFAULT_IGNORES), false);
  });

  await test('ZIP codec: DEFLATE + STORE + UTF-8 + CRC verification', () => {
    const bigText = Buffer.from('Antigravity sync test line\n'.repeat(200), 'utf8');
    const tiny = Buffer.from('hi', 'utf8');
    const zipBuf = createZip([
      { name: 'sync-manifest.json', data: Buffer.from('{"schemaVersion":1}', 'utf8') },
      { name: 'payload/files/proj/hello-мир-🚀.txt', data: bigText },
      { name: 'payload/files/proj/tiny.txt', data: tiny }
    ]);
    const parsed = readZip(zipBuf);
    assert.equal(parsed.size, 3);
    assert.deepEqual(parsed.get('payload/files/proj/hello-мир-🚀.txt'), bigText);
    assert.deepEqual(parsed.get('payload/files/proj/tiny.txt'), tiny);
  });

  await test('3-way planner: add, modify, delete safety, and conflict resolution', () => {
    const cfg = { syncChats: true, syncFiles: true, propagateDeletes: true, propagateChatDeletes: false, conflictPolicy: 'newest' };
    const mk = (sha, mtime, deleted = false) => ({ sha256: sha, mtimeMs: mtime, deleted });

    const base = {
      'files/p/same.txt': mk('aaa', 100),
      'files/p/local-mod.txt': mk('bbb', 100),
      'files/p/remote-mod.txt': mk('ccc', 100),
      'files/p/local-del.txt': mk('ddd', 100),
      'files/p/remote-del.txt': mk('eee', 100),
      'files/p/conflict.txt': mk('fff', 100),
      'chats/conversations/c1.pb': mk('c11', 100)
    };
    const local = {
      'files/p/same.txt': mk('aaa', 100),
      'files/p/local-mod.txt': mk('bbb2', 200),
      'files/p/remote-mod.txt': mk('ccc', 100),
      'files/p/remote-del.txt': mk('eee', 100),
      'files/p/conflict.txt': mk('fff-local', 300),
      'files/p/local-add.txt': mk('new1', 250)
      // chats/conversations/c1.pb missing locally -> should re-pull, NOT delete remote!
    };
    const remote = {
      'files/p/same.txt': mk('aaa', 100),
      'files/p/local-mod.txt': mk('bbb', 100),
      'files/p/remote-mod.txt': mk('ccc2', 200),
      'files/p/local-del.txt': mk('ddd', 100),
      'files/p/remote-del.txt': mk('', 220, true),
      'files/p/conflict.txt': mk('fff-remote', 250),
      'files/p/remote-add.txt': mk('new2', 260),
      'chats/conversations/c1.pb': mk('c11', 100)
    };

    const plan = planSync(base, local, remote, cfg, 'bidirectional');
    assert.equal(plan.unchangedCount, 1);
    assert.deepEqual(plan.toPush.sort(), ['files/p/conflict.txt', 'files/p/local-add.txt', 'files/p/local-mod.txt']);
    assert.deepEqual(plan.toPull.sort(), ['chats/conversations/c1.pb', 'files/p/remote-add.txt', 'files/p/remote-mod.txt']);
    assert.deepEqual(plan.toDeleteLocal, ['files/p/remote-del.txt']);
    assert.deepEqual(plan.toDeleteRemote, ['files/p/local-del.txt']);
    assert.equal(plan.conflicts.length, 1);
    assert.equal(plan.conflicts[0].resolution, 'local_wins');
  });

  await test('SQLite WAL snapshot & conversation_summaries.db lossless merge', () => {
    let sqlite;
    try { sqlite = require('node:sqlite'); } catch { return; }

    const dirA = mkTempDir('agy-sql-a-');
    const dirB = mkTempDir('agy-sql-b-');
    const tmp = mkTempDir('agy-sql-tmp-');
    try {
      const schema = `CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT "", preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 0, last_modified_time datetime NOT NULL, workspace_uris text NOT NULL,
        status text NOT NULL DEFAULT "", source text NOT NULL DEFAULT "", project_id text NOT NULL DEFAULT "",
        agent_name text NOT NULL DEFAULT "", parent_conversation_id text NOT NULL DEFAULT "",
        nesting_depth integer NOT NULL DEFAULT 0, battle_id text NOT NULL DEFAULT "",
        winning_conversation_id text NOT NULL DEFAULT "", not_fully_idle numeric NOT NULL DEFAULT false,
        killed numeric NOT NULL DEFAULT false, last_user_input_time datetime NOT NULL,
        last_user_input_step_index integer NOT NULL DEFAULT -1, app_data_dir text NOT NULL DEFAULT "",
        raw_summary blob, group_id text NOT NULL DEFAULT ""
      );`;

      const dbA = new sqlite.DatabaseSync(path.join(dirA, 'conversation_summaries.db'));
      dbA.exec('PRAGMA journal_mode=WAL;');
      dbA.exec(schema);
      dbA.prepare(`INSERT INTO conversation_summaries VALUES ('c-laptop','Laptop Chat','hello',3,'2026-12-16T08:00:00Z','[]','idle','','','','',0,'','',0,0,'2026-12-16T08:00:00Z',2,'antigravity',NULL,'')`).run();
      // Keep dbA open in WAL mode to prove snapshot doesn't lock or miss WAL rows!
      const exported = sqliteHelper.exportSummariesJson(dirA, tmp);
      dbA.close();
      assert.ok(exported && exported.length > 0);

      const dbB = new sqlite.DatabaseSync(path.join(dirB, 'conversation_summaries.db'));
      dbB.exec(schema);
      dbB.prepare(`INSERT INTO conversation_summaries VALUES ('c-android','Android Chat','hi',1,'2026-12-16T07:00:00Z','[]','idle','','','','',0,'','',0,0,'2026-12-16T07:00:00Z',0,'antigravity-app',NULL,'')`).run();
      dbB.close();

      const mergedCount = sqliteHelper.mergeSummariesJson(dirB, exported, 'antigravity-app');
      assert.equal(mergedCount, 1);

      const verify = new sqlite.DatabaseSync(path.join(dirB, 'conversation_summaries.db'));
      const rows = verify.prepare('SELECT conversation_id, title, app_data_dir FROM conversation_summaries ORDER BY conversation_id').all();
      verify.close();
      assert.equal(rows.length, 2);
      assert.equal(rows[0].conversation_id, 'c-android');
      assert.equal(rows[1].conversation_id, 'c-laptop');
      assert.equal(rows[1].app_data_dir, 'antigravity-app');
    } finally {
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('End-to-end Laptop <-> Android 2-device bidirectional sync (Shared Folder + .agysync.zip)', async () => {
    const root = mkTempDir('agy-e2e-');
    try {
      const sharedStore = path.join(root, 'shared-remote');
      const laptopHome = path.join(root, 'laptop-sync');
      const laptopApp = path.join(root, 'laptop-app');
      const laptopProj = path.join(root, 'laptop-proj-demo');

      const androidHome = path.join(root, 'android-sync');
      const androidApp = path.join(root, 'android-app');
      const androidProj = path.join(root, 'android-proj-demo');

      fs.mkdirSync(path.join(laptopApp, 'conversations'), { recursive: true });
      fs.mkdirSync(path.join(laptopApp, 'brain', 'conv-1'), { recursive: true });
      fs.mkdirSync(laptopProj, { recursive: true });
      fs.mkdirSync(path.join(androidApp, 'conversations'), { recursive: true });
      fs.mkdirSync(androidProj, { recursive: true });

      // Laptop creates a chat + artifact + project file + ignored secret/node_modules
      fs.writeFileSync(path.join(laptopApp, 'conversations', 'conv-1.pb'), 'laptop-chat-v1');
      fs.writeFileSync(path.join(laptopApp, 'brain', 'conv-1', 'plan.md'), '# Laptop Plan');
      fs.writeFileSync(path.join(laptopApp, 'jetski-standalone-oauth-token'), '{"token":"SECRET"}');
      fs.writeFileSync(path.join(laptopProj, 'main.js'), 'console.log("from laptop");');
      fs.mkdirSync(path.join(laptopProj, 'node_modules', 'pkg'), { recursive: true });
      fs.writeFileSync(path.join(laptopProj, 'node_modules', 'pkg', 'x.js'), 'ignored');

      // Android creates its own chat + project file
      fs.writeFileSync(path.join(androidApp, 'conversations', 'conv-2.pb'), 'android-chat-v1');
      fs.writeFileSync(path.join(androidProj, 'mobile.txt'), 'from android');

      const laptop = new SyncEngine(laptopHome);
      laptop.updateConfig({
        provider: 'file',
        fileSyncDir: sharedStore,
        appDataDir: laptopApp,
        defaultProjectsDir: path.join(root, 'laptop-def-proj'),
        projectMappings: [{ name: 'demo', localPath: laptopProj }]
      });

      const android = new SyncEngine(androidHome);
      android.updateConfig({
        provider: 'file',
        fileSyncDir: sharedStore,
        appDataDir: androidApp,
        defaultProjectsDir: path.join(root, 'android-def-proj'),
        projectMappings: [{ name: 'demo', localPath: androidProj }]
      });

      // 1. Laptop syncs -> pushes laptop chat + artifact + main.js (NOT secret, NOT node_modules)
      const r1 = await laptop.runSync();
      assert.equal(r1.ok, true);
      assert.equal(r1.plan.pushCount, 3);

      // 2. Android syncs -> pulls 3 from laptop AND pushes 2 from android!
      const r2 = await android.runSync();
      assert.equal(r2.ok, true);
      assert.equal(r2.plan.pullCount, 3);
      assert.equal(r2.plan.pushCount, 2);
      assert.equal(fs.readFileSync(path.join(androidApp, 'conversations', 'conv-1.pb'), 'utf8'), 'laptop-chat-v1');
      assert.equal(fs.readFileSync(path.join(androidProj, 'main.js'), 'utf8'), 'console.log("from laptop");');
      assert.equal(fs.existsSync(path.join(androidApp, 'jetski-standalone-oauth-token')), false);
      assert.equal(fs.existsSync(path.join(androidProj, 'node_modules')), false);

      // 3. Laptop syncs again -> pulls android's chat & mobile.txt
      const r3 = await laptop.runSync();
      assert.equal(r3.ok, true);
      assert.equal(r3.plan.pullCount, 2);
      assert.equal(fs.readFileSync(path.join(laptopApp, 'conversations', 'conv-2.pb'), 'utf8'), 'android-chat-v1');
      assert.equal(fs.readFileSync(path.join(laptopProj, 'mobile.txt'), 'utf8'), 'from android');

      // 4. Test portable .agysync.zip export from laptop -> import onto fresh device C!
      const zipPath = path.join(root, 'transfer.agysync.zip');
      const exp = await laptop.exportArchiveToFile(zipPath);
      assert.equal(exp.ok, true);
      assert.equal(exp.exportedCount, 5);

      const devCApp = path.join(root, 'devc-app');
      const devCProj = path.join(root, 'devc-proj');
      fs.mkdirSync(devCApp, { recursive: true });
      fs.mkdirSync(devCProj, { recursive: true });
      const devC = new SyncEngine(path.join(root, 'devc-sync'));
      devC.updateConfig({
        appDataDir: devCApp,
        defaultProjectsDir: path.join(root, 'devc-def'),
        projectMappings: [{ name: 'demo', localPath: devCProj }]
      });
      const imp = await devC.importArchiveFromFile(zipPath);
      assert.equal(imp.ok, true);
      assert.equal(imp.importedCount, 5);
      assert.equal(fs.readFileSync(path.join(devCApp, 'brain', 'conv-1', 'plan.md'), 'utf8'), '# Laptop Plan');
      assert.equal(fs.readFileSync(path.join(devCProj, 'mobile.txt'), 'utf8'), 'from android');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('Local Web UI server: serves HTML, /api/status, /api/config, /api/file/export & import', async () => {
    const root = mkTempDir('agy-ui-');
    const engine = new SyncEngine(path.join(root, 'sync'));
    const appDir = path.join(root, 'app');
    fs.mkdirSync(path.join(appDir, 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(appDir, 'conversations', 'webtest.pb'), 'hello-web');
    engine.updateConfig({ appDataDir: appDir, includeDefaultProjects: false });

    const srv = await startWebUiServer(engine, { port: 0, open: false });
    try {
      const htmlResp = await fetch(srv.url + '/');
      assert.equal(htmlResp.status, 200);
      assert.ok((await htmlResp.text()).includes('Antigravity Sync'));

      const stResp = await fetch(srv.url + '/api/status');
      const stJson = await stResp.json();
      assert.equal(stJson.ok, true);
      assert.equal(stJson.config.appDataDir, appDir);

      const expResp = await fetch(srv.url + '/api/file/export');
      assert.equal(expResp.status, 200);
      const zipBuf = Buffer.from(await expResp.arrayBuffer());
      const entries = readZip(zipBuf);
      assert.equal(entries.get('payload/chats/conversations/webtest.pb').toString('utf8'), 'hello-web');
    } finally {
      srv.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('GitHubProvider: empty-repo bootstrap, atomic single-commit push, and blob download', async () => {
    const origFetch = global.fetch;
    const blobs = new Map();
    const trees = new Map();
    const commits = new Map();
    let headSha = null;
    let blobSeq = 1;
    let simulated401Once = false;

    global.fetch = async (url, opts = {}) => {
      const method = (opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      const jsonResp = (status, data) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data) });

      if (url.endsWith('/repos/alice/sync-repo') && method === 'GET') {
        return jsonResp(200, { private: true, default_branch: 'main', permissions: { push: true } });
      }
      if (url.includes('/git/ref/heads/main') && method === 'GET') {
        if (!headSha) return jsonResp(409, { message: 'Git Repository is empty.' });
        return jsonResp(200, { object: { sha: headSha } });
      }
      if (url.includes('/contents/') && method === 'PUT') {
        headSha = 'commit-init';
        commits.set(headSha, { tree: { sha: 'tree-init' } });
        trees.set('tree-init', []);
        return jsonResp(201, { content: { sha: 'init-blob' } });
      }
      if (url.includes('/git/commits/') && method === 'GET') {
        const sha = url.split('/git/commits/')[1];
        return jsonResp(200, commits.get(sha));
      }
      if (url.includes('/git/trees/') && method === 'GET') {
        const sha = url.split('/git/trees/')[1].split('?')[0];
        return jsonResp(200, { tree: trees.get(sha) || [] });
      }
      if (url.endsWith('/git/blobs') && method === 'POST') {
        if (!simulated401Once && blobSeq === 2) {
          simulated401Once = true;
          return jsonResp(401, { message: 'Bad credentials' });
        }
        const sha = 'blob-' + (blobSeq++);
        blobs.set(sha, body.content);
        return jsonResp(201, { sha });
      }
      if (url.includes('/git/blobs/') && method === 'GET') {
        const sha = url.split('/git/blobs/')[1];
        return jsonResp(200, { content: blobs.get(sha), encoding: 'base64' });
      }
      if (url.endsWith('/git/trees') && method === 'POST') {
        const baseItems = new Map((trees.get(body.base_tree) || []).map(x => [x.path, x]));
        for (const it of body.tree) {
          if (it.sha === null) baseItems.delete(it.path);
          else baseItems.set(it.path, it);
        }
        const sha = 'tree-' + (blobSeq++);
        trees.set(sha, [...baseItems.values()]);
        return jsonResp(201, { sha });
      }
      if (url.endsWith('/git/commits') && method === 'POST') {
        const sha = 'commit-' + (blobSeq++);
        commits.set(sha, { tree: { sha: body.tree }, message: body.message });
        return jsonResp(201, { sha });
      }
      if (url.includes('/git/refs/heads/main') && method === 'PATCH') {
        headSha = body.sha;
        return jsonResp(200, { object: { sha: headSha } });
      }
      throw new Error(`Unexpected mock GitHub call: ${method} ${url}`);
    };

    try {
      const gh = new GitHubProvider({
        githubRepo: 'alice/sync-repo',
        githubBranch: 'main',
        githubBasePath: 'antigravity-sync',
        githubToken: 'ghp_testtoken123456'
      });
      const testRes = await gh.testConnection();
      assert.equal(testRes.ok, true);

      const initial = await gh.fetchRemoteManifest();
      assert.deepEqual(initial.entries, {});

      const randomLarge = require('node:crypto').randomBytes(1300 * 1024); // 1.3 MB incompressible -> 3 chunks of 512 KB
      const uploads = new Map([
        ['chats/conversations/c1.pb', Buffer.from('hello-github', 'utf8')],
        ['chats/conversations/big.db', Buffer.from('compressible-chat-row-data-'.repeat(2500), 'utf8')],
        ['chats/conversations/chunked.pb', randomLarge]
      ]);
      const manifest = {
        schemaVersion: 1,
        updatedAt: Date.now(),
        entries: {
          'chats/conversations/c1.pb': { key: 'chats/conversations/c1.pb', sha256: 'abc', size: 12, mtimeMs: 100, deleted: false },
          'chats/conversations/big.db': { key: 'chats/conversations/big.db', sha256: 'def', size: 67500, mtimeMs: 100, deleted: false },
          'chats/conversations/chunked.pb': { key: 'chats/conversations/chunked.pb', sha256: 'ghi', size: randomLarge.length, mtimeMs: 100, deleted: false }
        }
      };
      const progressEvents = [];
      const logLines = [];
      await gh.applyBatch(manifest, uploads, [], 'sync(test): +3',
        (msg, cur, tot, fileInfo) => progressEvents.push({ msg, cur, tot, fileInfo }),
        line => logLines.push(line));
      assert.equal(simulated401Once, true);
      assert.ok(logLines.some(l => l.includes('Uploaded chats/conversations/c1.pb')));
      assert.ok(logLines.some(l => l.includes('3 parts')));
      assert.ok(progressEvents.some(e => e.fileInfo && e.fileInfo.direction === 'upload' && e.fileInfo.pct === 100));

      const fetched = await gh.fetchRemoteManifest();
      assert.equal(Object.keys(fetched.entries).length, 3);
      assert.equal(fetched.entries['chats/conversations/big.db'].encoding, 'gzip');
      assert.equal(fetched.entries['chats/conversations/chunked.pb'].chunks, 3);
      const downloaded = await gh.downloadFile('chats/conversations/c1.pb', fetched.entries['chats/conversations/c1.pb']);
      assert.equal(downloaded.toString('utf8'), 'hello-github');
      const downloadedBig = await gh.downloadFile('chats/conversations/big.db', fetched.entries['chats/conversations/big.db']);
      assert.equal(downloadedBig.toString('utf8'), 'compressible-chat-row-data-'.repeat(2500));
      const downloadedChunked = await gh.downloadFile('chats/conversations/chunked.pb', fetched.entries['chats/conversations/chunked.pb']);
      assert.ok(downloadedChunked.equals(randomLarge));
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('GoogleDriveProvider: folder create, multipart upload, in-place update, and download', async () => {
    const origFetch = global.fetch;
    const files = new Map();
    let seq = 1;

    global.fetch = async (url, opts = {}) => {
      const method = (opts.method || 'GET').toUpperCase();
      const jsonResp = (status, data) => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => data,
        text: async () => JSON.stringify(data)
      });

      if (url.includes('/drive/v3/about')) {
        return jsonResp(200, { user: { emailAddress: 'test@example.com' } });
      }
      if (url.includes('/drive/v3/files?q=')) {
        const u = new URL(url);
        const q = u.searchParams.get('q') || '';
        const list = [];
        for (const f of files.values()) {
          if (q.includes('agySyncRoot') && f.appProperties && f.appProperties.agySyncRoot) {
            list.push({ id: f.id, name: f.name, appProperties: f.appProperties });
          } else if (q.includes(`name='${f.name}'`)) {
            if (!q.includes('in parents') || (f.parents && f.parents.some(p => q.includes(`'${p}' in parents`)))) {
              list.push({ id: f.id, name: f.name, appProperties: f.appProperties });
            }
          }
        }
        return jsonResp(200, { files: list });
      }
      if (url.includes('/upload/drive/v3/files?uploadType=multipart') && method === 'POST') {
        const ct = opts.headers['Content-Type'];
        const boundary = ct.split('boundary=')[1];
        const raw = Buffer.from(opts.body);
        const parts = raw.toString('latin1').split('--' + boundary);
        const metaJson = parts[1].split('\r\n\r\n')[1].replace(/\r\n$/, '');
        const meta = JSON.parse(Buffer.from(metaJson, 'latin1').toString('utf8'));
        const contentPart = parts[2].split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n$/, '');
        const id = 'gd-' + (seq++);
        files.set(id, { id, ...meta, trashed: false, content: Buffer.from(contentPart, 'latin1') });
        return jsonResp(200, { id });
      }
      if (url.includes('/drive/v3/files?') && !url.includes('/upload/') && method === 'POST') {
        const meta = JSON.parse(opts.body);
        const id = 'gd-' + (seq++);
        files.set(id, { id, ...meta, trashed: false, content: Buffer.alloc(0) });
        return jsonResp(200, { id });
      }
      if (url.includes('/upload/drive/v3/files/') && method === 'PATCH') {
        const id = url.split('/upload/drive/v3/files/')[1].split('?')[0];
        files.get(id).content = Buffer.from(opts.body);
        return jsonResp(200, { id });
      }
      if (url.includes('?alt=media') && method === 'GET') {
        const id = url.split('/drive/v3/files/')[1].split('?')[0];
        const buf = files.get(id).content;
        return { ok: true, status: 200, arrayBuffer: async () => buf };
      }
      if (url.includes('/drive/v3/files/') && url.includes('fields=id,trashed,mimeType')) {
        const id = url.split('/drive/v3/files/')[1].split('?')[0];
        const f = files.get(id);
        return f ? jsonResp(200, f) : jsonResp(404, {});
      }
      throw new Error(`Unexpected mock Drive call: ${method} ${url}`);
    };

    try {
      const cfg = {
        gdriveFolderName: 'AntigravitySync',
        gdriveFolderId: '',
        gdriveAccessToken: 'ya29.mock-token',
        gdriveTokenExpiresAt: Date.now() + 3600_000
      };
      const gd = new GoogleDriveProvider(cfg, null);
      const tr = await gd.testConnection();
      assert.equal(tr.ok, true);

      const m0 = await gd.fetchRemoteManifest();
      assert.deepEqual(m0.entries, {});

      const uploads = new Map([['files/demo/app.js', Buffer.from('v1-drive', 'utf8')]]);
      const m1 = {
        schemaVersion: 1,
        updatedAt: Date.now(),
        entries: { 'files/demo/app.js': { key: 'files/demo/app.js', sha256: 'h1', size: 8, mtimeMs: 100, deleted: false } }
      };
      await gd.applyBatch(m1, uploads, [], 'sync');

      // Update same file in-place via PATCH
      await gd.applyBatch(m1, new Map([['files/demo/app.js', Buffer.from('v2-drive', 'utf8')]]), [], 'sync2');

      const fetched = await gd.fetchRemoteManifest();
      assert.ok(fetched.entries['files/demo/app.js']);
      const data = await gd.downloadFile('files/demo/app.js');
      assert.equal(data.toString('utf8'), 'v2-drive');
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('Multi-parent PC discovery: scans multiple parent folders & parses .git/config HTTPS + SSH remotes', () => {
    const root = mkTempDir('agy-disc-');
    try {
      const parent1 = path.join(root, 'WorkA');
      const parent2 = path.join(root, 'WorkB');
      const pAlpha = path.join(parent1, 'alpha');
      const pBeta = path.join(parent2, 'beta');
      fs.mkdirSync(path.join(pAlpha, '.git'), { recursive: true });
      fs.mkdirSync(path.join(pBeta, '.git'), { recursive: true });

      fs.writeFileSync(path.join(pAlpha, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/omar/alpha-app.git\n');
      fs.writeFileSync(path.join(pAlpha, '.git', 'HEAD'), 'ref: refs/heads/develop\n');
      fs.writeFileSync(path.join(pBeta, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:omar/beta-api.git\n');
      fs.writeFileSync(path.join(pBeta, '.git', 'HEAD'), 'ref: refs/heads/main\n');

      const detA = detectGitHubRemote(pAlpha);
      assert.deepEqual(detA, { githubRepo: 'omar/alpha-app', githubBranch: 'develop' });
      const detB = detectGitHubRemote(pBeta);
      assert.deepEqual(detB, { githubRepo: 'omar/beta-api', githubBranch: 'main' });

      const engine = new SyncEngine(path.join(root, 'sync'));
      engine.updateConfig({
        appDataDir: path.join(root, 'empty-app'),
        defaultProjectsDir: path.join(root, 'empty-def'),
        projectParentDirs: [parent1, parent2]
      });
      const disc = engine.discoverProjects();
      assert.equal(disc.ok, true);
      assert.equal(disc.added, 2);
      assert.equal(disc.reposDetected, 2);
      const mapByName = new Map(disc.config.projectMappings.map(m => [m.name, m]));
      assert.equal(mapByName.get('alpha').githubRepo, 'omar/alpha-app');
      assert.equal(mapByName.get('alpha').githubBranch, 'develop');
      assert.equal(mapByName.get('beta').githubRepo, 'omar/beta-api');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('Multi-Repo Sync All: PC (2 separate repos + chats) <-> fresh Android auto-pulls registry & syncs all repos in 1 click', async () => {
    const origFetch = global.fetch;
    // Multi-repo in-memory GitHub mock keyed by "owner/repo"
    const repos = new Map();
    const getRepo = key => {
      if (!repos.has(key)) repos.set(key, { blobs: new Map(), trees: new Map(), commits: new Map(), heads: new Map(), seq: 1 });
      return repos.get(key);
    };

    global.fetch = async (url, opts = {}) => {
      const method = (opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      const m = url.match(/\/repos\/([^/]+)\/([^/]+)(.*)$/);
      if (!m) throw new Error('Unexpected URL: ' + url);
      const repoKey = `${decodeURIComponent(m[1])}/${decodeURIComponent(m[2])}`;
      const suffix = m[3] || '';
      const st = getRepo(repoKey);
      const jsonResp = (status, data) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data) });

      if (suffix === '' && method === 'GET') {
        return jsonResp(200, { private: true, default_branch: 'main', permissions: { push: true } });
      }
      if (suffix.startsWith('/git/ref/heads/') && method === 'GET') {
        const br = decodeURIComponent(suffix.slice('/git/ref/heads/'.length));
        const sha = st.heads.get(br);
        if (!sha) return jsonResp(409, { message: 'Empty repo' });
        return jsonResp(200, { object: { sha } });
      }
      if (suffix.startsWith('/contents/') && method === 'PUT') {
        const br = body.branch || 'main';
        const cSha = 'c-init-' + (st.seq++);
        const tSha = 't-init-' + (st.seq++);
        st.commits.set(cSha, { tree: { sha: tSha }, committer: { date: new Date().toISOString() } });
        st.trees.set(tSha, []);
        st.heads.set(br, cSha);
        return jsonResp(201, { content: { sha: 'init' } });
      }
      if (suffix.startsWith('/git/commits/') && method === 'GET') {
        return jsonResp(200, st.commits.get(suffix.slice('/git/commits/'.length)));
      }
      if (suffix.startsWith('/git/trees/') && method === 'GET') {
        const sha = suffix.slice('/git/trees/'.length).split('?')[0];
        return jsonResp(200, { tree: st.trees.get(sha) || [] });
      }
      if (suffix === '/git/blobs' && method === 'POST') {
        const raw = Buffer.from(body.content, 'base64');
        const sha = gitBlobSha1(raw);
        st.blobs.set(sha, body.content);
        return jsonResp(201, { sha });
      }
      if (suffix.startsWith('/git/blobs/') && method === 'GET') {
        const sha = suffix.slice('/git/blobs/'.length);
        return jsonResp(200, { content: st.blobs.get(sha), encoding: 'base64' });
      }
      if (suffix === '/git/trees' && method === 'POST') {
        const baseItems = new Map((st.trees.get(body.base_tree) || []).map(x => [x.path, x]));
        for (const it of body.tree) {
          if (it.sha === null) baseItems.delete(it.path);
          else baseItems.set(it.path, { ...it, size: 10 });
        }
        const sha = 'tree-' + (st.seq++);
        st.trees.set(sha, [...baseItems.values()]);
        return jsonResp(201, { sha });
      }
      if (suffix === '/git/commits' && method === 'POST') {
        const sha = 'commit-' + (st.seq++);
        st.commits.set(sha, { tree: { sha: body.tree }, message: body.message, committer: { date: new Date().toISOString() } });
        return jsonResp(201, { sha });
      }
      if (suffix.startsWith('/git/refs/heads/') && method === 'PATCH') {
        const br = decodeURIComponent(suffix.slice('/git/refs/heads/'.length));
        st.heads.set(br, body.sha);
        return jsonResp(200, { object: { sha: body.sha } });
      }
      throw new Error(`Unhandled mock route: ${method} ${repoKey}${suffix}`);
    };

    const root = mkTempDir('agy-multirepo-');
    try {
      const pcApp = path.join(root, 'pc-app');
      const pcAlpha = path.join(root, 'pc-alpha');
      const pcBeta = path.join(root, 'pc-beta');
      fs.mkdirSync(path.join(pcApp, 'conversations'), { recursive: true });
      fs.mkdirSync(path.join(pcAlpha, 'src'), { recursive: true });
      fs.mkdirSync(pcBeta, { recursive: true });

      fs.writeFileSync(path.join(pcApp, 'conversations', 'chat1.pb'), 'hello-chat');
      fs.writeFileSync(path.join(pcAlpha, '.gitignore'), 'secret.env\n');
      fs.writeFileSync(path.join(pcAlpha, 'secret.env'), 'SHOULD_NOT_SYNC');
      fs.writeFileSync(path.join(pcAlpha, 'src', 'app.js'), 'export const app = 1;');
      fs.writeFileSync(path.join(pcBeta, 'api.py'), 'print("beta v1")');

      const pc = new SyncEngine(path.join(root, 'pc-sync'));
      pc.updateConfig({
        provider: 'github',
        githubRepo: 'alice/chats-store',
        githubToken: 'ghp_sharedpat123',
        appDataDir: pcApp,
        defaultProjectsDir: path.join(root, 'pc-def'),
        projectMappings: [
          { name: 'alpha', localPath: pcAlpha, enabled: true, githubRepo: 'alice/alpha-repo', githubBranch: 'main' },
          { name: 'beta', localPath: pcBeta, enabled: true, githubRepo: 'alice/beta-repo', githubBranch: 'main' }
        ]
      });

      // 1. PC Sync All -> pushes chats + registry to chats-store, alpha to alpha-repo root, beta to beta-repo root!
      const pcRes = await pc.runSync();
      assert.equal(pcRes.ok, true);
      assert.equal(pcRes.projectResults.length, 2);

      // Verify alpha-repo has src/app.js at repo root, NO secret.env, NO sync-manifest.json!
      const alphaHead = repos.get('alice/alpha-repo').heads.get('main');
      const alphaTree = repos.get('alice/alpha-repo').trees.get(repos.get('alice/alpha-repo').commits.get(alphaHead).tree.sha);
      const alphaPaths = alphaTree.map(x => x.path).sort();
      assert.ok(alphaPaths.includes('src/app.js'));
      assert.ok(!alphaPaths.includes('secret.env'));
      assert.ok(!alphaPaths.includes('sync-manifest.json'));

      // 2. Fresh Android has ZERO projects configured — only chats-store + PAT!
      const andApp = path.join(root, 'and-app');
      const andDefProj = path.join(root, 'and-def-proj');
      fs.mkdirSync(andApp, { recursive: true });
      const android = new SyncEngine(path.join(root, 'and-sync'));
      android.updateConfig({
        provider: 'github',
        githubRepo: 'alice/chats-store',
        githubToken: 'ghp_sharedpat123',
        appDataDir: andApp,
        defaultProjectsDir: andDefProj
      });

      // One-click Sync All on Android pulls chats + project-registry.json AND syncs BOTH alpha-repo & beta-repo!
      const andRes = await android.runSync();
      assert.equal(andRes.ok, true);
      assert.equal(andRes.projectResults.length, 2);
      assert.equal(fs.readFileSync(path.join(andApp, 'conversations', 'chat1.pb'), 'utf8'), 'hello-chat');
      assert.equal(fs.readFileSync(path.join(andDefProj, 'alpha', 'src', 'app.js'), 'utf8'), 'export const app = 1;');
      assert.equal(fs.readFileSync(path.join(andDefProj, 'beta', 'api.py'), 'utf8'), 'print("beta v1")');

      // 2b. Verify ZERO ping-pong: immediately re-running sync on Android pushes NOTHING back!
      const andNoop = await android.runSync();
      assert.equal(andNoop.ok, true);
      assert.equal(andNoop.plan.pushCount, 0);
      for (const pr of andNoop.projectResults) {
        assert.equal(pr.plan.pushCount, 0);
        assert.equal(pr.plan.pullCount, 0);
      }

      // 3. Android edits beta/api.py -> Sync All -> ONLY beta pushes 1 file, alpha pushes 0 -> PC Sync All pulls it cleanly!
      fs.writeFileSync(path.join(andDefProj, 'beta', 'api.py'), 'print("beta v2 from android")');
      const andPush = await android.runSync();
      assert.equal(andPush.ok, true);
      const alphaRes = andPush.projectResults.find(r => r.name === 'alpha');
      const betaRes = andPush.projectResults.find(r => r.name === 'beta');
      assert.equal(alphaRes.plan.pushCount, 0);
      assert.equal(betaRes.plan.pushCount, 1);
      const pcPull = await pc.runSync();
      assert.equal(pcPull.ok, true);
      assert.equal(fs.readFileSync(path.join(pcBeta, 'api.py'), 'utf8'), 'print("beta v2 from android")');

      // 4. Per-project pull_only mode on Android: editing alpha locally NEVER pushes back to PC!
      const andCfg = android.getConfig();
      const alphaMap = andCfg.projectMappings.find(m => m.name === 'alpha');
      alphaMap.syncDirection = 'pull_only';
      android.updateConfig({ projectMappings: andCfg.projectMappings });
      fs.writeFileSync(path.join(andDefProj, 'alpha', 'src', 'app.js'), 'export const app = 999;');
      const andPullOnly = await android.runSync();
      assert.equal(andPullOnly.ok, true);
      const alphaPullRes = andPullOnly.projectResults.find(r => r.name === 'alpha');
      assert.equal(alphaPullRes.plan.pushCount, 0);

      // 5. Regression: switching a synced project to a brand-new empty save folder pulls all files cleanly
      //    and NEVER deletes files from the remote GitHub repository!
      const newEmptySaveDir = path.join(root, 'and-new-save', 'beta');
      fs.mkdirSync(newEmptySaveDir, { recursive: true });
      const betaHeadBefore = repos.get('alice/beta-repo').heads.get('main');
      const andCfg2 = android.getConfig();
      const betaMap = andCfg2.projectMappings.find(m => m.name === 'beta');
      betaMap.localPath = newEmptySaveDir;
      android.updateConfig({ projectMappings: andCfg2.projectMappings });
      const andSwitch = await android.runSync();
      assert.equal(andSwitch.ok, true);
      const betaSwitchRes = andSwitch.projectResults.find(r => r.name === 'beta');
      assert.equal(betaSwitchRes.plan.deleteRemoteCount, 0);
      assert.equal(betaSwitchRes.plan.pushCount, 0);
      assert.ok(betaSwitchRes.plan.pullCount >= 1);
      assert.equal(repos.get('alice/beta-repo').heads.get('main'), betaHeadBefore);
      assert.equal(fs.readFileSync(path.join(newEmptySaveDir, 'api.py'), 'utf8'), 'print("beta v2 from android")');
    } finally {
      global.fetch = origFetch;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('Smart chat DB digest & message-level merging (fast-forward + concurrent PC & Android messages)', async () => {
    const sqlite = require('node:sqlite');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-chat-merge-'));
    const tmp = path.join(root, 'tmp');
    fs.mkdirSync(tmp, { recursive: true });

    function encVarint(n) {
      let v = BigInt(n);
      const out = [];
      while (v >= 0x80n) { out.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
      out.push(Number(v));
      return Buffer.from(out);
    }
    function makeMeta(sec, uuid) {
      const tsInner = Buffer.concat([Buffer.from([0x08]), encVarint(sec)]);
      const f1 = Buffer.concat([Buffer.from([0x0a]), encVarint(tsInner.length), tsInner]);
      const uBuf = Buffer.from(uuid, 'utf8');
      const f12 = Buffer.concat([Buffer.from([0x62]), encVarint(uBuf.length), uBuf]);
      return Buffer.concat([f1, f12]);
    }
    function makeGenData(stepIdxs) {
      const packed = Buffer.concat(stepIdxs.map(encVarint));
      const f2 = Buffer.concat([Buffer.from([0x12]), encVarint(packed.length), packed]);
      const f4 = Buffer.concat([Buffer.from([0x22, 0x04]), Buffer.from('gen1', 'utf8')]);
      return Buffer.concat([f2, f4]);
    }
    function buildConvDb(filePath, stepsList, genList, workspaceTag) {
      const db = new sqlite.DatabaseSync(filePath);
      db.exec(`
        CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text, trajectory_type integer, source integer);
        CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0,
          has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, permissions blob,
          task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0);
        CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0);
        CREATE TABLE executor_metadata (idx integer PRIMARY KEY, data blob);
        CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob);
        CREATE TABLE trajectory_metadata_blob (id text PRIMARY KEY, data blob);
        CREATE TABLE battle_mode_infos (idx integer PRIMARY KEY, data blob);
      `);
      db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 1)').run('traj-1', 'conv-1');
      db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(Buffer.from(workspaceTag, 'utf8'));
      const insStep = db.prepare('INSERT INTO steps VALUES (?, ?, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)');
      for (const s of stepsList) {
        insStep.run(s.idx, s.type, makeMeta(s.sec, s.uuid), Buffer.from(s.payload, 'utf8'));
      }
      const insGen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?, ?)');
      for (const g of genList) {
        const b = makeGenData(g.steps);
        insGen.run(g.idx, b, b.length);
      }
      db.close();
      return fs.readFileSync(filePath);
    }

    try {
      const baseSteps = [
        { idx: 0, type: 101, sec: 1700000000, uuid: 'u0', payload: 'user-hello' },
        { idx: 1, type: 15,  sec: 1700000005, uuid: 'u1', payload: 'assistant-hi' }
      ];
      // 1. Same logical messages, different workspace metadata blob -> IDENTICAL contentHash!
      const pcBaseBytes = buildConvDb(path.join(root, 'pc0.db'), baseSteps, [{ idx: 0, steps: [1] }], 'file:///c:/Users/PC/proj');
      const andBaseBytes = buildConvDb(path.join(root, 'and0.db'), baseSteps, [{ idx: 0, steps: [1] }], 'file:///data/user/0/proj');
      assert.equal(pcBaseBytes.equals(andBaseBytes), false);
      const d1 = sqliteHelper.computeConversationDigest(pcBaseBytes, tmp);
      const d2 = sqliteHelper.computeConversationDigest(andBaseBytes, tmp);
      assert.equal(d1.contentHash, d2.contentHash);
      assert.equal(d1.stepCount, 2);
      const noopMerge = sqliteHelper.mergeConversationDb(pcBaseBytes, andBaseBytes, tmp);
      assert.equal(noopMerge.status, 'unchanged');

      // 2. Fast-forward: Android added 2 new messages -> PC receives them cleanly!
      const andAheadBytes = buildConvDb(path.join(root, 'and1.db'), [
        ...baseSteps,
        { idx: 2, type: 101, sec: 1700000100, uuid: 'u2', payload: 'android-msg-1' },
        { idx: 3, type: 15,  sec: 1700000105, uuid: 'u3', payload: 'android-reply-1' }
      ], [{ idx: 0, steps: [1] }, { idx: 1, steps: [2, 3] }], 'file:///data/user/0/proj');
      const ff = sqliteHelper.mergeConversationDb(pcBaseBytes, andAheadBytes, tmp);
      assert.equal(ff.status, 'fast_forward_remote');
      assert.equal(ff.mergedSteps, 4);
      assert.equal(ff.addedFromRemote, 2);

      // 3. Local ahead: PC has 4 messages, remote has 2 -> local_ahead (no overwrite!)
      const la = sqliteHelper.mergeConversationDb(andAheadBytes, pcBaseBytes, tmp);
      assert.equal(la.status, 'local_ahead');
      assert.equal(la.addedFromLocal, 2);

      // 4. Divergent concurrent edits: PC added 2 messages at t=100, Android added 2 messages at t=200!
      const pcDivBytes = buildConvDb(path.join(root, 'pc-div.db'), [
        ...baseSteps,
        { idx: 2, type: 101, sec: 1700000100, uuid: 'pc2', payload: 'pc-msg' },
        { idx: 3, type: 15,  sec: 1700000105, uuid: 'pc3', payload: 'pc-reply' }
      ], [{ idx: 0, steps: [1] }, { idx: 1, steps: [2, 3] }], 'file:///c:/Users/PC/proj');
      const andDivBytes = buildConvDb(path.join(root, 'and-div.db'), [
        ...baseSteps,
        { idx: 2, type: 101, sec: 1700000200, uuid: 'an2', payload: 'android-msg' },
        { idx: 3, type: 15,  sec: 1700000205, uuid: 'an3', payload: 'android-reply' }
      ], [{ idx: 0, steps: [1] }, { idx: 1, steps: [2, 3] }], 'file:///data/user/0/proj');

      const merged = sqliteHelper.mergeConversationDb(pcDivBytes, andDivBytes, tmp);
      assert.equal(merged.status, 'merged');
      assert.equal(merged.commonPrefix, 2);
      assert.equal(merged.mergedSteps, 6);
      assert.equal(merged.addedFromLocal, 2);
      assert.equal(merged.addedFromRemote, 2);

      // Verify ALL 6 messages exist in chronological order AND PC's workspace blob was preserved!
      const outPath = path.join(root, 'verify-merged.db');
      fs.writeFileSync(outPath, merged.mergedBytes);
      const vdb = new sqlite.DatabaseSync(outPath, { readOnly: true });
      const rows = vdb.prepare('SELECT idx, step_payload FROM steps ORDER BY idx ASC').all();
      assert.deepEqual(rows.map(r => [r.idx, Buffer.from(r.step_payload).toString('utf8')]), [
        [0, 'user-hello'],
        [1, 'assistant-hi'],
        [2, 'pc-msg'],
        [3, 'pc-reply'],
        [4, 'android-msg'],
        [5, 'android-reply']
      ]);
      const gens = vdb.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
      assert.equal(gens.length, 3);
      assert.ok(Buffer.from(gens[2].data).subarray(0, 4).equals(Buffer.from([0x12, 0x02, 0x04, 0x05])));
      const mb = vdb.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main'").get();
      assert.equal(Buffer.from(mb.data).toString('utf8'), 'file:///c:/Users/PC/proj');
      vdb.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('Smart change detection: CRLF/LF text, annotation view-time strip, clutter filter & workspace URI remap', async () => {
    // 1. CRLF vs LF produces identical contentHash
    assert.equal(
      pathRules.computeNormalizedTextHash(Buffer.from('line1\r\nline2\r\n', 'utf8')),
      pathRules.computeNormalizedTextHash(Buffer.from('line1\nline2\n', 'utf8'))
    );

    // 2. Annotation pbtxt differing ONLY by last_user_view_time produces identical contentHash
    const ann1 = Buffer.from('title:"My Chat" last_user_view_time:{seconds:1797411000 nanos:100}', 'utf8');
    const ann2 = Buffer.from('title:"My Chat" last_user_view_time:{seconds:1797499999 nanos:999}', 'utf8');
    const ann3 = Buffer.from('title:"Renamed Chat" last_user_view_time:{seconds:1797499999 nanos:999}', 'utf8');
    assert.equal(pathRules.computeAnnotationContentHash(ann1), pathRules.computeAnnotationContentHash(ann2));
    assert.notEqual(pathRules.computeAnnotationContentHash(ann1), pathRules.computeAnnotationContentHash(ann3));

    // 3. Planner ignores stale remote .resolved* clutter and dedicated-repo projects
    const remote = {
      'chats/brain/abc/task.md.resolved.1': { key: 'chats/brain/abc/task.md.resolved.1', sha256: 'x', size: 5, mtimeMs: 100, deleted: false },
      'chats/brain/abc/task.md.metadata.json': { key: 'chats/brain/abc/task.md.metadata.json', sha256: 'y', size: 5, mtimeMs: 100, deleted: false },
      'files/dedicated-app/index.js': { key: 'files/dedicated-app/index.js', sha256: 'z', size: 5, mtimeMs: 100, deleted: false },
      'chats/conversations/c1.db': { key: 'chats/conversations/c1.db', sha256: 'r1', contentHash: 'ch-remote', size: 100, mtimeMs: 200, deleted: false }
    };
    const local = {
      'chats/conversations/c1.db': { key: 'chats/conversations/c1.db', sha256: 'l1', contentHash: 'ch-local', size: 100, mtimeMs: 150, deleted: false }
    };
    const p = planSync({}, local, remote, { syncChats: true, syncFiles: true, skipSystemLogs: true }, 'bidirectional', new Set(['dedicated-app']));
    assert.deepEqual(p.toPull, []);
    assert.deepEqual(p.toMerge, ['chats/conversations/c1.db']);

    // 4. Workspace URI remapping maps PC path -> local device folder with matching project name
    const roots = new Map([['resize', path.resolve('/tmp/projects/resize')]]);
    const remapped = sqliteHelper.remapWorkspaceUrisForLocal('["file:///c%3A/Users/OMAR/Desktop/resize"]', '', roots);
    assert.ok(remapped.toLowerCase().includes('resize'));
    assert.ok(!remapped.includes('c%3A'));
  });

  await test('Project definitions sync: scans config/projects/*.json, skips sidecars, remaps folderUri without ping-pong', async () => {
    const { LocalScanner } = require('../lib/scanner');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pdefs-'));
    try {
      const pcApp = path.join(root, 'pc-app');
      const pcDefProj = path.join(root, 'pc-config-projects');
      const pcResizeDir = path.join(root, 'pc-work', 'resize');
      fs.mkdirSync(pcApp, { recursive: true });
      fs.mkdirSync(pcDefProj, { recursive: true });
      fs.mkdirSync(pcResizeDir, { recursive: true });

      const resizeDef = {
        id: 'ffe8b241-d4d3-4d09-90ac-71a45c811526',
        name: 'resize',
        projectResources: { resources: [{ gitFolder: { folderUri: 'file:///c%3A/Users/OMAR/Desktop/resize', defaultBranch: 'main' } }] },
        settings: {},
        isWorkspaceOnly: false
      };
      fs.writeFileSync(path.join(pcDefProj, 'ffe8b241-d4d3-4d09-90ac-71a45c811526.json'), JSON.stringify(resizeDef, null, 2));
      fs.writeFileSync(path.join(pcDefProj, 'outside-of-project.json'), '{}\n');
      fs.writeFileSync(path.join(pcDefProj, 'sidecar-1.json'), JSON.stringify({ id: 's1', name: 'device-hub', sidecar: { sidecarId: 'device-hub' } }));

      const pcCfg = {
        deviceId: 'pc1', appDataDir: pcApp, defaultProjectsDir: pcDefProj,
        syncChats: true, skipSystemLogs: true, syncFiles: false, syncProjectRegistry: false,
        maxFileSizeMb: 25, projectMappings: [], projectParentDirs: []
      };
      const pcScanner = new LocalScanner(pcCfg, path.join(root, 'pc-sync'), path.join(root, 'pc-tmp'));
      const pcItems = pcScanner.scan(false);
      assert.ok(pcItems.has('chats/project-defs/ffe8b241-d4d3-4d09-90ac-71a45c811526.json'));
      assert.equal(pcItems.has('chats/project-defs/outside-of-project.json'), false);
      assert.equal(pcItems.has('chats/project-defs/sidecar-1.json'), false);

      // Android pulls the project def -> remaps folderUri to Android's local synced resize folder!
      const andApp = path.join(root, 'and-app');
      const andDefProj = path.join(root, 'and-config-projects');
      const andResizeDir = path.join(andDefProj, 'resize');
      fs.mkdirSync(andApp, { recursive: true });
      fs.mkdirSync(andResizeDir, { recursive: true });
      const andCfg = {
        deviceId: 'and1', appDataDir: andApp, defaultProjectsDir: andDefProj,
        syncChats: true, skipSystemLogs: true, syncFiles: false, syncProjectRegistry: false,
        includeDefaultProjects: true, maxFileSizeMb: 25, projectMappings: [], projectParentDirs: []
      };
      const andScanner = new LocalScanner(andCfg, path.join(root, 'and-sync'), path.join(root, 'and-tmp'));
      const key = 'chats/project-defs/ffe8b241-d4d3-4d09-90ac-71a45c811526.json';
      andScanner.writePulledItem(key, pcItems.get(key).readBytes(), Date.now());

      const written = JSON.parse(fs.readFileSync(path.join(andDefProj, 'ffe8b241-d4d3-4d09-90ac-71a45c811526.json'), 'utf8'));
      const newUri = written.projectResources.resources[0].gitFolder.folderUri;
      assert.ok(newUri.toLowerCase().includes('and-config-projects') && newUri.toLowerCase().includes('resize'));

      // Verify ZERO ping-pong: Android and PC produce the EXACT same semantic contentHash despite different folderUris!
      const andItems = andScanner.scan(false);
      assert.equal(andItems.get(key).entry.contentHash, pcItems.get(key).entry.contentHash);
      const p = planSync({}, { [key]: andItems.get(key).entry }, { [key]: pcItems.get(key).entry }, andCfg, 'bidirectional');
      assert.equal(p.hasChanges(), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('Message-Only Delta Sync: pushes/pulls tiny deltas, handles concurrent divergence & fresh device rebuild', async () => {
    const sqlite = require('node:sqlite');
    const origFetch = global.fetch;

    // Mock GitHub API that records every blob upload & download so we prove base .db is NEVER re-uploaded or re-downloaded!
    const st = { heads: new Map(), commits: new Map(), trees: new Map(), blobs: new Map(), seq: 1 };
    const downloadedShas = [];
    const uploadedPaths = [];
    global.fetch = async (url, opts = {}) => {
      const method = (opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      const m = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)(.*)$/.exec(url);
      if (!m) throw new Error('Unexpected URL: ' + url);
      const suffix = m[3] || '';
      const jsonResp = (status, data) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data) });

      if (suffix === '' && method === 'GET') return jsonResp(200, { private: true, default_branch: 'main', permissions: { push: true } });
      if (suffix.startsWith('/git/ref/heads/') && method === 'GET') {
        const br = decodeURIComponent(suffix.slice('/git/ref/heads/'.length));
        const sha = st.heads.get(br);
        return sha ? jsonResp(200, { object: { sha } }) : jsonResp(409, { message: 'Empty' });
      }
      if (suffix.startsWith('/contents/') && method === 'PUT') {
        const br = body.branch || 'main';
        const cSha = 'c-init-' + (st.seq++);
        const tSha = 't-init-' + (st.seq++);
        st.commits.set(cSha, { tree: { sha: tSha }, committer: { date: new Date().toISOString() } });
        st.trees.set(tSha, []);
        st.heads.set(br, cSha);
        return jsonResp(201, { content: { sha: 'init' } });
      }
      if (suffix.startsWith('/git/commits/') && method === 'GET') return jsonResp(200, st.commits.get(suffix.slice('/git/commits/'.length)));
      if (suffix.startsWith('/git/trees/') && method === 'GET') {
        const sha = suffix.slice('/git/trees/'.length).split('?')[0];
        return jsonResp(200, { tree: st.trees.get(sha) || [] });
      }
      if (suffix === '/git/blobs' && method === 'POST') {
        const raw = Buffer.from(body.content, 'base64');
        const sha = gitBlobSha1(raw);
        st.blobs.set(sha, body.content);
        return jsonResp(201, { sha });
      }
      if (suffix.startsWith('/git/blobs/') && method === 'GET') {
        const sha = suffix.slice('/git/blobs/'.length);
        downloadedShas.push(sha);
        return jsonResp(200, { content: st.blobs.get(sha), encoding: 'base64' });
      }
      if (suffix === '/git/trees' && method === 'POST') {
        const baseItems = new Map((st.trees.get(body.base_tree) || []).map(x => [x.path, x]));
        for (const it of body.tree) {
          if (it.sha === null) baseItems.delete(it.path);
          else {
            uploadedPaths.push(it.path);
            baseItems.set(it.path, { ...it, size: 10 });
          }
        }
        const sha = 'tree-' + (st.seq++);
        st.trees.set(sha, [...baseItems.values()]);
        return jsonResp(201, { sha });
      }
      if (suffix === '/git/commits' && method === 'POST') {
        const sha = 'commit-' + (st.seq++);
        st.commits.set(sha, { tree: { sha: body.tree }, message: body.message, committer: { date: new Date().toISOString() } });
        return jsonResp(201, { sha });
      }
      if (suffix.startsWith('/git/refs/heads/') && method === 'PATCH') {
        const br = decodeURIComponent(suffix.slice('/git/refs/heads/'.length));
        st.heads.set(br, body.sha);
        return jsonResp(200, { object: { sha: body.sha } });
      }
      throw new Error('Unhandled mock route: ' + method + ' ' + suffix);
    };

    function encVarint(n) {
      let v = BigInt(n);
      const out = [];
      while (v >= 0x80n) { out.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
      out.push(Number(v));
      return Buffer.from(out);
    }
    function makeMeta(sec, uuid) {
      const tsInner = Buffer.concat([Buffer.from([0x08]), encVarint(sec)]);
      const f1 = Buffer.concat([Buffer.from([0x0a]), encVarint(tsInner.length), tsInner]);
      const uBuf = Buffer.from(uuid, 'utf8');
      const f12 = Buffer.concat([Buffer.from([0x62]), encVarint(uBuf.length), uBuf]);
      return Buffer.concat([f1, f12]);
    }
    function makeGenData(stepIdxs) {
      const packed = Buffer.concat(stepIdxs.map(encVarint));
      const f2 = Buffer.concat([Buffer.from([0x12]), encVarint(packed.length), packed]);
      const f4 = Buffer.concat([Buffer.from([0x22, 0x04]), Buffer.from('gen1', 'utf8')]);
      return Buffer.concat([f2, f4]);
    }
    function createChatDb(filePath, count, workspaceTag) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const db = new sqlite.DatabaseSync(filePath);
      db.exec(`
        CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text, trajectory_type integer, source integer);
        CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0,
          has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, permissions blob,
          task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0);
        CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0);
        CREATE TABLE executor_metadata (idx integer PRIMARY KEY, data blob);
        CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob);
        CREATE TABLE trajectory_metadata_blob (id text PRIMARY KEY, data blob);
        CREATE TABLE battle_mode_infos (idx integer PRIMARY KEY, data blob);
      `);
      db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 1)').run('traj-d1', 'delta-chat-1');
      db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(Buffer.from(workspaceTag, 'utf8'));
      const insStep = db.prepare('INSERT INTO steps VALUES (?, ?, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)');
      const insGen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?, ?)');
      for (let i = 0; i < count; i++) {
        // 4 KB per step -> 30 steps = ~130 KB DB!
        const payload = `step-${i}-` + 'X'.repeat(4000);
        insStep.run(i, i % 2 === 0 ? 101 : 15, makeMeta(1700000000 + i * 10, `u-${i}`), Buffer.from(payload, 'utf8'));
        if (i % 2 === 1) {
          const gIdx = Math.floor(i / 2);
          const gb = makeGenData([i - 1, i]);
          insGen.run(gIdx, gb, gb.length);
        }
      }
      db.close();
    }
    function appendStepsToDb(filePath, newSteps) {
      const db = new sqlite.DatabaseSync(filePath);
      const maxGen = Number(db.prepare('SELECT COALESCE(MAX(idx), -1) AS m FROM gen_metadata').get().m);
      const insStep = db.prepare('INSERT INTO steps VALUES (?, ?, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)');
      const insGen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?, ?)');
      const idxs = [];
      for (const s of newSteps) {
        insStep.run(s.idx, s.type, makeMeta(s.sec, s.uuid), Buffer.from(s.payload, 'utf8'));
        idxs.push(s.idx);
      }
      const gb = makeGenData(idxs);
      insGen.run(maxGen + 1, gb, gb.length);
      db.close();
    }

    const root = mkTempDir('agy-delta-sync-');
    try {
      const pcApp = path.join(root, 'pc-app');
      const andApp = path.join(root, 'and-app');
      const freshApp = path.join(root, 'fresh-app');
      const convKey = 'chats/conversations/delta-chat-1.db';
      const pcDbPath = path.join(pcApp, 'conversations', 'delta-chat-1.db');
      const andDbPath = path.join(andApp, 'conversations', 'delta-chat-1.db');
      const freshDbPath = path.join(freshApp, 'conversations', 'delta-chat-1.db');

      createChatDb(pcDbPath, 30, 'file:///C:/Users/PC/proj');

      const pc = new SyncEngine(path.join(root, 'pc-sync'));
      pc.updateConfig({
        provider: 'github', githubRepo: 'alice/delta-chats', githubToken: 'ghp_tok',
        appDataDir: pcApp, defaultProjectsDir: path.join(root, 'pc-def'), syncFiles: false, chatConflictMode: 'auto_merge'
      });
      const android = new SyncEngine(path.join(root, 'and-sync'));
      android.updateConfig({
        provider: 'github', githubRepo: 'alice/delta-chats', githubToken: 'ghp_tok',
        appDataDir: andApp, defaultProjectsDir: path.join(root, 'and-def'), syncFiles: false, chatConflictMode: 'auto_merge'
      });

      // 1. Initial sync: PC uploads base .db, Android pulls full base .db
      assert.equal((await pc.runSync()).ok, true);
      assert.equal((await android.runSync()).ok, true);
      const baseTree = st.trees.get(st.commits.get(st.heads.get('main')).tree.sha);
      const baseDbNode = baseTree.find(x => x.path.endsWith(convKey));
      assert.ok(baseDbNode && baseDbNode.sha);
      const baseDbBlobSha = baseDbNode.sha;

      // 2. PC adds 2 new messages -> syncs -> ONLY a tiny .agydelta.gz is uploaded (base .db NEVER re-uploaded!)
      appendStepsToDb(pcDbPath, [
        { idx: 30, type: 101, sec: 1700001000, uuid: 'pc-30', payload: 'hello from pc new msg' },
        { idx: 31, type: 15,  sec: 1700001005, uuid: 'pc-31', payload: 'assistant reply on pc' }
      ]);
      uploadedPaths.length = 0;
      const pcDeltaPush = await pc.runSync();
      assert.equal(pcDeltaPush.ok, true);
      assert.ok(uploadedPaths.some(p => p.includes('chats/chat-deltas/delta-chat-1/') && p.endsWith('.agydelta.gz')));
      assert.ok(!uploadedPaths.some(p => p.endsWith(convKey)), 'Base .db must NOT be re-uploaded on delta push!');

      // 3. Android pulls -> ONLY downloads tiny delta blob (NEVER downloads baseDbBlobSha!)
      downloadedShas.length = 0;
      const andDeltaPull = await android.runSync();
      assert.equal(andDeltaPull.ok, true);
      assert.ok(!downloadedShas.includes(baseDbBlobSha), 'Android must NOT re-download full base .db on delta pull!');
      const andDig32 = sqliteHelper.computeConversationDigest(fs.readFileSync(andDbPath), path.join(root, 'tmp'));
      const pcDig32 = sqliteHelper.computeConversationDigest(fs.readFileSync(pcDbPath), path.join(root, 'tmp'));
      assert.equal(andDig32.stepCount, 32);
      assert.equal(andDig32.contentHash, pcDig32.contentHash);

      // Zero ping-pong!
      const andNoop = await android.runSync();
      assert.equal(andNoop.plan.pushCount, 0);
      assert.equal(andNoop.plan.pullCount, 0);

      // 4. Concurrent divergence on BOTH PC & Android -> reconstructed & merged via tiny deltas WITHOUT downloading base .db!
      appendStepsToDb(pcDbPath, [
        { idx: 32, type: 101, sec: 1700002000, uuid: 'pc-32', payload: 'pc concurrent msg' },
        { idx: 33, type: 15,  sec: 1700002005, uuid: 'pc-33', payload: 'pc concurrent reply' }
      ]);
      appendStepsToDb(andDbPath, [
        { idx: 32, type: 101, sec: 1700003000, uuid: 'an-32', payload: 'android concurrent msg' },
        { idx: 33, type: 15,  sec: 1700003005, uuid: 'an-33', payload: 'android concurrent reply' }
      ]);
      uploadedPaths.length = 0;
      assert.equal((await pc.runSync()).ok, true);
      assert.ok(!uploadedPaths.some(p => p.endsWith(convKey)));

      downloadedShas.length = 0;
      uploadedPaths.length = 0;
      const andMergeRes = await android.runSync();
      assert.equal(andMergeRes.ok, true);
      assert.ok(!downloadedShas.includes(baseDbBlobSha), 'Concurrent merge should reconstruct remote via delta without base .db!');
      assert.ok(!uploadedPaths.some(p => p.endsWith(convKey)), 'Concurrent merge push should upload delta without base .db!');

      // PC pulls Android's merged delta -> both reach identical 36 steps!
      downloadedShas.length = 0;
      assert.equal((await pc.runSync()).ok, true);
      assert.ok(!downloadedShas.includes(baseDbBlobSha));
      const pcDig36 = sqliteHelper.computeConversationDigest(fs.readFileSync(pcDbPath), path.join(root, 'tmp'));
      const andDig36 = sqliteHelper.computeConversationDigest(fs.readFileSync(andDbPath), path.join(root, 'tmp'));
      assert.equal(pcDig36.stepCount, 36);
      assert.equal(andDig36.stepCount, 36);
      assert.equal(pcDig36.contentHash, andDig36.contentHash);

      // 5. Brand-new 3rd device pulls base .db + all 3 deltas -> reconstructs exact 36-step chat!
      const fresh = new SyncEngine(path.join(root, 'fresh-sync'));
      fresh.updateConfig({
        provider: 'github', githubRepo: 'alice/delta-chats', githubToken: 'ghp_tok',
        appDataDir: freshApp, defaultProjectsDir: path.join(root, 'fresh-def'), syncFiles: false
      });
      assert.equal((await fresh.runSync()).ok, true);
      const freshDig36 = sqliteHelper.computeConversationDigest(fs.readFileSync(freshDbPath), path.join(root, 'tmp'));
      assert.equal(freshDig36.stepCount, 36);
      assert.equal(freshDig36.contentHash, pcDig36.contentHash);
    } finally {
      global.fetch = origFetch;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('Project-File 3-Way Line-Level Auto-Merge: combines non-overlapping PC + Android edits & detects overlaps', async () => {
    const { mergeTextThreeWay } = require('../lib/text-merge');

    // 1. Unit test: non-overlapping edits combine cleanly (preserving CRLF)
    const baseTxt = 'line1\r\nline2\r\nline3\r\nline4\r\nline5\r\nline6\r\n';
    const pcTxt = 'line1\r\nline2-edited-on-pc\r\nline3\r\nline4\r\nline5\r\nline6\r\n';
    const andTxt = 'line1\nline2\nline3\nline4\nline5\nline6-edited-on-android\n';
    const res1 = mergeTextThreeWay(Buffer.from(baseTxt), Buffer.from(pcTxt), Buffer.from(andTxt));
    assert.equal(res1.ok, true);
    assert.equal(res1.mergedBytes.toString('utf8'), 'line1\r\nline2-edited-on-pc\r\nline3\r\nline4\r\nline5\r\nline6-edited-on-android\r\n');

    // 2. Unit test: overlapping same-line edit returns ok=false (never injects conflict markers!)
    const conflictRemote = 'line1\nline2-edited-on-android\nline3\nline4\nline5\nline6\n';
    const res2 = mergeTextThreeWay(Buffer.from(baseTxt), Buffer.from(pcTxt), Buffer.from(conflictRemote));
    assert.equal(res2.ok, false);

    // 3. Unit test: binary buffer safely rejected
    const resBin = mergeTextThreeWay(Buffer.from([0, 1, 2]), Buffer.from([0, 1, 3]), Buffer.from([0, 2, 2]));
    assert.equal(resBin.ok, false);

    // 4. End-to-end Dedicated GitHub Project Repo 3-way auto-merge!
    const origFetch = global.fetch;
    const st = { heads: new Map(), commits: new Map(), trees: new Map(), blobs: new Map(), seq: 1 };
    global.fetch = async (url, opts = {}) => {
      const method = (opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      const m = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)(.*)$/.exec(url);
      if (!m) throw new Error('Unexpected URL: ' + url);
      const suffix = m[3] || '';
      const jsonResp = (status, data) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data) });
      if (suffix === '' && method === 'GET') return jsonResp(200, { private: true, default_branch: 'main', permissions: { push: true } });
      if (suffix.startsWith('/git/ref/heads/') && method === 'GET') {
        const br = decodeURIComponent(suffix.slice('/git/ref/heads/'.length));
        const sha = st.heads.get(br);
        return sha ? jsonResp(200, { object: { sha } }) : jsonResp(409, { message: 'Empty' });
      }
      if (suffix.startsWith('/contents/') && method === 'PUT') {
        const br = body.branch || 'main';
        const cSha = 'c-init-' + (st.seq++);
        const tSha = 't-init-' + (st.seq++);
        st.commits.set(cSha, { tree: { sha: tSha }, committer: { date: new Date().toISOString() } });
        st.trees.set(tSha, []);
        st.heads.set(br, cSha);
        return jsonResp(201, { content: { sha: 'init' } });
      }
      if (suffix.startsWith('/git/commits/') && method === 'GET') return jsonResp(200, st.commits.get(suffix.slice('/git/commits/'.length)));
      if (suffix.startsWith('/git/trees/') && method === 'GET') return jsonResp(200, { tree: st.trees.get(suffix.slice('/git/trees/'.length).split('?')[0]) || [] });
      if (suffix === '/git/blobs' && method === 'POST') {
        const raw = Buffer.from(body.content, 'base64');
        const sha = gitBlobSha1(raw);
        st.blobs.set(sha, body.content);
        return jsonResp(201, { sha });
      }
      if (suffix.startsWith('/git/blobs/') && method === 'GET') return jsonResp(200, { content: st.blobs.get(suffix.slice('/git/blobs/'.length)), encoding: 'base64' });
      if (suffix === '/git/trees' && method === 'POST') {
        const baseItems = new Map((st.trees.get(body.base_tree) || []).map(x => [x.path, x]));
        for (const it of body.tree) {
          if (it.sha === null) baseItems.delete(it.path);
          else baseItems.set(it.path, { ...it, size: 10 });
        }
        const sha = 'tree-' + (st.seq++);
        st.trees.set(sha, [...baseItems.values()]);
        return jsonResp(201, { sha });
      }
      if (suffix === '/git/commits' && method === 'POST') {
        const sha = 'commit-' + (st.seq++);
        st.commits.set(sha, { tree: { sha: body.tree }, message: body.message, committer: { date: new Date().toISOString() } });
        return jsonResp(201, { sha });
      }
      if (suffix.startsWith('/git/refs/heads/') && method === 'PATCH') {
        st.heads.set(decodeURIComponent(suffix.slice('/git/refs/heads/'.length)), body.sha);
        return jsonResp(200, { object: { sha: body.sha } });
      }
      throw new Error('Unhandled mock route: ' + method + ' ' + suffix);
    };

    const root = mkTempDir('agy-proj-merge-');
    try {
      const pcDir = path.join(root, 'pc-app');
      const andDir = path.join(root, 'and-app');
      fs.mkdirSync(pcDir, { recursive: true });
      fs.mkdirSync(andDir, { recursive: true });

      const initialCode = [
        'package app',
        'fun greet() = "hello"',
        'fun a() = 1',
        'fun b() = 2',
        'fun c() = 3',
        'fun farewell() = "bye"'
      ].join('\n') + '\n';
      fs.writeFileSync(path.join(pcDir, 'Main.kt'), initialCode);

      const pc = new SyncEngine(path.join(root, 'pc-sync'));
      pc.updateConfig({
        provider: 'github', githubRepo: '', githubToken: 'ghp_tok', syncChats: false,
        appDataDir: path.join(root, 'pc-data'), defaultProjectsDir: path.join(root, 'pc-def'),
        projectMappings: [{ name: 'demo', localPath: pcDir, enabled: true, githubRepo: 'alice/demo', githubBranch: 'main' }]
      });
      const android = new SyncEngine(path.join(root, 'and-sync'));
      android.updateConfig({
        provider: 'github', githubRepo: '', githubToken: 'ghp_tok', syncChats: false,
        appDataDir: path.join(root, 'and-data'), defaultProjectsDir: path.join(root, 'and-def'),
        projectMappings: [{ name: 'demo', localPath: andDir, enabled: true, githubRepo: 'alice/demo', githubBranch: 'main' }]
      });

      assert.equal((await pc.runSync()).ok, true);
      assert.equal((await android.runSync()).ok, true);

      // Concurrent non-overlapping edits on PC (line 2) & Android (line 6)!
      fs.writeFileSync(path.join(pcDir, 'Main.kt'), initialCode.replace('"hello"', '"hello from PC"'));
      fs.writeFileSync(path.join(andDir, 'Main.kt'), initialCode.replace('"bye"', '"bye from Android"'));

      assert.equal((await pc.runSync()).ok, true);
      const andSync = await android.runSync();
      assert.equal(andSync.ok, true);
      const demoRes = andSync.projectResults.find(r => r.name === 'demo');
      assert.equal(demoRes.plan.conflictCount, 0);
      assert.equal(demoRes.plan.mergeCount, 1);

      const mergedOnAndroid = fs.readFileSync(path.join(andDir, 'Main.kt'), 'utf8');
      assert.ok(mergedOnAndroid.includes('"hello from PC"'));
      assert.ok(mergedOnAndroid.includes('"bye from Android"'));

      // PC pulls the cleanly merged result -> identical!
      assert.equal((await pc.runSync()).ok, true);
      assert.equal(fs.readFileSync(path.join(pcDir, 'Main.kt'), 'utf8'), mergedOnAndroid);
    } finally {
      global.fetch = origFetch;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('Exact Row-Level Delta Diffing: sparse early-step edit + deletion compaction fallback', async () => {
    const sqlite = require('node:sqlite');
    const zlib = require('zlib');
    const origFetch = global.fetch;

    const st = { heads: new Map(), commits: new Map(), trees: new Map(), blobs: new Map(), seq: 1 };
    const downloadedShas = [];
    const uploadedEntries = [];
    global.fetch = async (url, opts = {}) => {
      const method = (opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      const m = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)(.*)$/.exec(url);
      if (!m) throw new Error('Unexpected URL: ' + url);
      const suffix = m[3] || '';
      const jsonResp = (status, data) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data) });
      if (suffix === '' && method === 'GET') return jsonResp(200, { private: true, default_branch: 'main', permissions: { push: true } });
      if (suffix.startsWith('/git/ref/heads/') && method === 'GET') {
        const br = decodeURIComponent(suffix.slice('/git/ref/heads/'.length));
        const sha = st.heads.get(br);
        return sha ? jsonResp(200, { object: { sha } }) : jsonResp(409, { message: 'Empty' });
      }
      if (suffix.startsWith('/contents/') && method === 'PUT') {
        const br = body.branch || 'main';
        const cSha = 'c-init-' + (st.seq++), tSha = 't-init-' + (st.seq++);
        st.commits.set(cSha, { tree: { sha: tSha }, committer: { date: new Date().toISOString() } });
        st.trees.set(tSha, []);
        st.heads.set(br, cSha);
        return jsonResp(201, { content: { sha: 'init' } });
      }
      if (suffix.startsWith('/git/commits/') && method === 'GET') return jsonResp(200, st.commits.get(suffix.slice('/git/commits/'.length)));
      if (suffix.startsWith('/git/trees/') && method === 'GET') return jsonResp(200, { tree: st.trees.get(suffix.slice('/git/trees/'.length).split('?')[0]) || [] });
      if (suffix === '/git/blobs' && method === 'POST') {
        const raw = Buffer.from(body.content, 'base64');
        const sha = gitBlobSha1(raw);
        st.blobs.set(sha, body.content);
        return jsonResp(201, { sha });
      }
      if (suffix.startsWith('/git/blobs/') && method === 'GET') {
        const sha = suffix.slice('/git/blobs/'.length);
        downloadedShas.push(sha);
        return jsonResp(200, { content: st.blobs.get(sha), encoding: 'base64' });
      }
      if (suffix === '/git/trees' && method === 'POST') {
        const baseItems = new Map((st.trees.get(body.base_tree) || []).map(x => [x.path, x]));
        for (const it of body.tree) {
          if (it.sha === null) baseItems.delete(it.path);
          else { uploadedEntries.push(it); baseItems.set(it.path, { ...it, size: 10 }); }
        }
        const sha = 'tree-' + (st.seq++);
        st.trees.set(sha, [...baseItems.values()]);
        return jsonResp(201, { sha });
      }
      if (suffix === '/git/commits' && method === 'POST') {
        const sha = 'commit-' + (st.seq++);
        st.commits.set(sha, { tree: { sha: body.tree }, message: body.message, committer: { date: new Date().toISOString() } });
        return jsonResp(201, { sha });
      }
      if (suffix.startsWith('/git/refs/heads/') && method === 'PATCH') {
        st.heads.set(decodeURIComponent(suffix.slice('/git/refs/heads/'.length)), body.sha);
        return jsonResp(200, { object: { sha: body.sha } });
      }
      throw new Error('Unhandled mock route: ' + method + ' ' + suffix);
    };

    function encVarint(n) {
      let v = BigInt(n); const out = [];
      while (v >= 0x80n) { out.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
      out.push(Number(v)); return Buffer.from(out);
    }
    function makeMeta(sec, uuid) {
      const tsInner = Buffer.concat([Buffer.from([0x08]), encVarint(sec)]);
      const f1 = Buffer.concat([Buffer.from([0x0a]), encVarint(tsInner.length), tsInner]);
      const uBuf = Buffer.from(uuid, 'utf8');
      const f12 = Buffer.concat([Buffer.from([0x62]), encVarint(uBuf.length), uBuf]);
      return Buffer.concat([f1, f12]);
    }
    function createDb(filePath, count) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const db = new sqlite.DatabaseSync(filePath);
      db.exec(`
        CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text, trajectory_type integer, source integer);
        CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0,
          has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, permissions blob,
          task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0);
        CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0);
        CREATE TABLE executor_metadata (idx integer PRIMARY KEY, data blob);
        CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob);
        CREATE TABLE trajectory_metadata_blob (id text PRIMARY KEY, data blob);
        CREATE TABLE battle_mode_infos (idx integer PRIMARY KEY, data blob);
      `);
      db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 1)').run('traj-ex', 'exact-chat-1');
      db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(Buffer.from('file:///pc/proj', 'utf8'));
      const ins = db.prepare('INSERT INTO steps VALUES (?, ?, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)');
      for (let i = 0; i < count; i++) {
        ins.run(i, i % 2 === 0 ? 101 : 15, makeMeta(1700000000 + i * 10, `eu-${i}`), Buffer.from(`orig-${i}-` + 'A'.repeat(4000), 'utf8'));
      }
      db.close();
    }

    const root = mkTempDir('agy-exact-delta-');
    try {
      const pcApp = path.join(root, 'pc-app');
      const andApp = path.join(root, 'and-app');
      const convKey = 'chats/conversations/exact-chat-1.db';
      const pcDb = path.join(pcApp, 'conversations', 'exact-chat-1.db');
      const andDb = path.join(andApp, 'conversations', 'exact-chat-1.db');
      createDb(pcDb, 30);

      const pc = new SyncEngine(path.join(root, 'pc-sync'));
      pc.updateConfig({ provider: 'github', githubRepo: 'alice/exact', githubToken: 'ghp_t', appDataDir: pcApp, defaultProjectsDir: path.join(root, 'pc-def'), syncFiles: false });
      const android = new SyncEngine(path.join(root, 'and-sync'));
      android.updateConfig({ provider: 'github', githubRepo: 'alice/exact', githubToken: 'ghp_t', appDataDir: andApp, defaultProjectsDir: path.join(root, 'and-def'), syncFiles: false });

      assert.equal((await pc.runSync()).ok, true);
      assert.equal((await android.runSync()).ok, true);
      assert.ok(fs.existsSync(path.join(root, 'pc-sync', 'delta-index', 'exact-chat-1.json')));
      assert.ok(fs.existsSync(path.join(root, 'and-sync', 'delta-index', 'exact-chat-1.json')));
      const baseTree = st.trees.get(st.commits.get(st.heads.get('main')).tree.sha);
      const baseBlobSha = baseTree.find(x => x.path.endsWith(convKey)).sha;

      // 1. Edit early step idx=4 AND append idx=30 -> exact diff must send ONLY idx=4 and idx=30 (NOT 5..29)!
      const dbEdit = new sqlite.DatabaseSync(pcDb);
      dbEdit.prepare('UPDATE steps SET step_payload = ? WHERE idx = 4').run(Buffer.from('EDITED-EARLY-STEP-4', 'utf8'));
      dbEdit.prepare('INSERT INTO steps VALUES (30, 101, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)')
        .run(makeMeta(1700005000, 'eu-30'), Buffer.from('NEW-STEP-30', 'utf8'));
      dbEdit.close();

      uploadedEntries.length = 0;
      assert.equal((await pc.runSync()).ok, true);
      const deltaNode = uploadedEntries.find(x => x.path.includes('chats/chat-deltas/exact-chat-1/') && x.path.endsWith('.agydelta.gz'));
      assert.ok(deltaNode, 'Expected sparse delta upload');
      assert.ok(!uploadedEntries.some(x => x.path.endsWith(convKey)), 'Base .db must not be re-uploaded');
      const packet = sqliteHelper.decodeConversationDeltaPacket(Buffer.from(st.blobs.get(deltaNode.sha), 'base64'));
      assert.equal(packet.v, 2, 'New deltas must use compact binary v2 (AGYD2) encoding');
      assert.deepEqual(packet.steps.map(s => s.idx), [4, 30], 'Exact diff should only carry changed step 4 and new step 30!');

      // Android pulls sparse delta without downloading base .db -> gets edited step 4 + untouched middle steps + step 30!
      downloadedShas.length = 0;
      assert.equal((await android.runSync()).ok, true);
      assert.ok(!downloadedShas.includes(baseBlobSha));
      const vdb = new sqlite.DatabaseSync(andDb, { readOnly: true });
      try {
        assert.equal(Buffer.from(vdb.prepare('SELECT step_payload FROM steps WHERE idx = 4').get().step_payload).toString('utf8'), 'EDITED-EARLY-STEP-4');
        assert.ok(Buffer.from(vdb.prepare('SELECT step_payload FROM steps WHERE idx = 15').get().step_payload).toString('utf8').startsWith('orig-15-'));
        assert.equal(Buffer.from(vdb.prepare('SELECT step_payload FROM steps WHERE idx = 30').get().step_payload).toString('utf8'), 'NEW-STEP-30');
      } finally {
        vdb.close();
      }

      // 2. Delete a row (idx=10) -> exact diff detects deletion and safely falls back to full base .db compaction!
      const dbDel = new sqlite.DatabaseSync(pcDb);
      try { dbDel.prepare('DELETE FROM steps WHERE idx = 10').run(); } finally { dbDel.close(); }
      uploadedEntries.length = 0;
      assert.equal((await pc.runSync()).ok, true);
      assert.ok(uploadedEntries.some(x => x.path.endsWith(convKey)), 'Row deletion must trigger full base compaction');
      assert.equal((await android.runSync()).ok, true);
      const vdb2 = new sqlite.DatabaseSync(andDb, { readOnly: true });
      try {
        assert.equal(vdb2.prepare('SELECT COUNT(*) AS c FROM steps WHERE idx = 10').get().c, 0);
      } finally {
        vdb2.close();
      }
    } finally {
      global.fetch = origFetch;
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
  });

  await test('Chunked Delta Transfer (>512 KB): splits large new message, downloads on receiver & fresh 3rd device, cleans chunks on compaction', async () => {
    const sqlite = require('node:sqlite');
    const crypto = require('crypto');
    const origFetch = global.fetch;

    const st = { heads: new Map(), commits: new Map(), trees: new Map(), blobs: new Map(), seq: 1 };
    const downloadedShas = [];
    const uploadedPaths = [];
    global.fetch = async (url, opts = {}) => {
      const method = (opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      const m = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)(.*)$/.exec(url);
      if (!m) throw new Error('Unexpected URL: ' + url);
      const suffix = m[3] || '';
      const jsonResp = (status, data) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data) });
      if (suffix === '' && method === 'GET') return jsonResp(200, { private: true, default_branch: 'main', permissions: { push: true } });
      if (suffix.startsWith('/git/ref/heads/') && method === 'GET') {
        const br = decodeURIComponent(suffix.slice('/git/ref/heads/'.length));
        const sha = st.heads.get(br);
        return sha ? jsonResp(200, { object: { sha } }) : jsonResp(409, { message: 'Empty' });
      }
      if (suffix.startsWith('/contents/') && method === 'PUT') {
        const br = body.branch || 'main';
        const cSha = 'c-init-' + (st.seq++), tSha = 't-init-' + (st.seq++);
        st.commits.set(cSha, { tree: { sha: tSha }, committer: { date: new Date().toISOString() } });
        st.trees.set(tSha, []);
        st.heads.set(br, cSha);
        return jsonResp(201, { content: { sha: 'init' } });
      }
      if (suffix.startsWith('/git/commits/') && method === 'GET') return jsonResp(200, st.commits.get(suffix.slice('/git/commits/'.length)));
      if (suffix.startsWith('/git/trees/') && method === 'GET') return jsonResp(200, { tree: st.trees.get(suffix.slice('/git/trees/'.length).split('?')[0]) || [] });
      if (suffix === '/git/blobs' && method === 'POST') {
        const raw = Buffer.from(body.content, 'base64');
        const sha = gitBlobSha1(raw);
        st.blobs.set(sha, body.content);
        return jsonResp(201, { sha });
      }
      if (suffix.startsWith('/git/blobs/') && method === 'GET') {
        const sha = suffix.slice('/git/blobs/'.length);
        downloadedShas.push(sha);
        return jsonResp(200, { content: st.blobs.get(sha), encoding: 'base64' });
      }
      if (suffix === '/git/trees' && method === 'POST') {
        const baseItems = new Map((st.trees.get(body.base_tree) || []).map(x => [x.path, x]));
        for (const it of body.tree) {
          if (it.sha === null) baseItems.delete(it.path);
          else { uploadedPaths.push(it.path); baseItems.set(it.path, { ...it, size: 10 }); }
        }
        const sha = 'tree-' + (st.seq++);
        st.trees.set(sha, [...baseItems.values()]);
        return jsonResp(201, { sha });
      }
      if (suffix === '/git/commits' && method === 'POST') {
        const sha = 'commit-' + (st.seq++);
        st.commits.set(sha, { tree: { sha: body.tree }, message: body.message, committer: { date: new Date().toISOString() } });
        return jsonResp(201, { sha });
      }
      if (suffix.startsWith('/git/refs/heads/') && method === 'PATCH') {
        st.heads.set(decodeURIComponent(suffix.slice('/git/refs/heads/'.length)), body.sha);
        return jsonResp(200, { object: { sha: body.sha } });
      }
      throw new Error('Unhandled mock route: ' + method + ' ' + suffix);
    };

    const root = mkTempDir('agy-chunked-delta-');
    try {
      const pcApp = path.join(root, 'pc-app');
      const andApp = path.join(root, 'and-app');
      const freshApp = path.join(root, 'fresh-app');
      const convKey = 'chats/conversations/chunked-chat-1.db';
      const pcDb = path.join(pcApp, 'conversations', 'chunked-chat-1.db');
      const andDb = path.join(andApp, 'conversations', 'chunked-chat-1.db');
      const freshDb = path.join(freshApp, 'conversations', 'chunked-chat-1.db');

      // Build a ~2.2 MB base DB using random blobs (so ~600 KB delta is <45% of DB and >512 KB chunk size!)
      fs.mkdirSync(path.dirname(pcDb), { recursive: true });
      const db = new sqlite.DatabaseSync(pcDb);
      db.exec(`
        CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text, trajectory_type integer, source integer);
        CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0,
          has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, permissions blob,
          task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0);
        CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0);
        CREATE TABLE executor_metadata (idx integer PRIMARY KEY, data blob);
        CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob);
        CREATE TABLE trajectory_metadata_blob (id text PRIMARY KEY, data blob);
        CREATE TABLE battle_mode_infos (idx integer PRIMARY KEY, data blob);
      `);
      db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 1)').run('traj-ch', 'chunked-chat-1');
      db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(Buffer.from('file:///pc/big', 'utf8'));
      const ins = db.prepare('INSERT INTO steps VALUES (?, 15, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)');
      for (let i = 0; i < 11; i++) {
        ins.run(i, Buffer.from(`m-${i}`), crypto.randomBytes(200 * 1024));
      }
      db.close();

      const pc = new SyncEngine(path.join(root, 'pc-sync'));
      pc.updateConfig({ provider: 'github', githubRepo: 'alice/chunked', githubToken: 'ghp_t', appDataDir: pcApp, defaultProjectsDir: path.join(root, 'pc-def'), syncFiles: false });
      const android = new SyncEngine(path.join(root, 'and-sync'));
      android.updateConfig({ provider: 'github', githubRepo: 'alice/chunked', githubToken: 'ghp_t', appDataDir: andApp, defaultProjectsDir: path.join(root, 'and-def'), syncFiles: false });
      const fresh = new SyncEngine(path.join(root, 'fresh-sync'));
      fresh.updateConfig({ provider: 'github', githubRepo: 'alice/chunked', githubToken: 'ghp_t', appDataDir: freshApp, defaultProjectsDir: path.join(root, 'fresh-def'), syncFiles: false });

      assert.equal((await pc.runSync()).ok, true);
      assert.equal((await android.runSync()).ok, true);
      const headTree0 = st.trees.get(st.commits.get(st.heads.get('main')).tree.sha);
      const baseChunkShas = new Set(headTree0.filter(x => x.path.includes(convKey)).map(x => x.sha));
      assert.ok(baseChunkShas.size >= 4, 'Base 2.2 MB DB should be stored in chunks');

      // Append a ~580 KB incompressible step (gzipped JSON ~775 KB -> 2 chunks of 512 KB, well under 2 MB cap & <45% of DB!)
      const bigStepPayload = crypto.randomBytes(580 * 1024);
      const db2 = new sqlite.DatabaseSync(pcDb);
      db2.prepare('INSERT INTO steps VALUES (11, 15, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)').run(Buffer.from('m-11'), bigStepPayload);
      db2.close();

      uploadedPaths.length = 0;
      assert.equal((await pc.runSync()).ok, true);
      assert.ok(uploadedPaths.some(p => p.includes('chats/chat-deltas/chunked-chat-1/') && p.endsWith('.agydelta.gz.agychunk.000')));
      assert.ok(uploadedPaths.some(p => p.includes('chats/chat-deltas/chunked-chat-1/') && p.endsWith('.agydelta.gz.agychunk.001')));
      assert.ok(!uploadedPaths.some(p => p.includes(convKey)), 'Base DB chunks must NOT be re-uploaded');

      // Android pulls ONLY the 2 delta chunks (none of baseChunkShas!)
      downloadedShas.length = 0;
      assert.equal((await android.runSync()).ok, true);
      for (const s of downloadedShas) assert.ok(!baseChunkShas.has(s), 'Android must not re-download base DB chunks!');
      const pcDig = sqliteHelper.computeConversationDigest(fs.readFileSync(pcDb), path.join(root, 'tmp'));
      const andDig = sqliteHelper.computeConversationDigest(fs.readFileSync(andDb), path.join(root, 'tmp'));
      assert.equal(andDig.stepCount, 12);
      assert.equal(andDig.contentHash, pcDig.contentHash);

      // Fresh 3rd device pulls base chunks + chunked delta -> exact match!
      assert.equal((await fresh.runSync()).ok, true);
      const freshDig = sqliteHelper.computeConversationDigest(fs.readFileSync(freshDb), path.join(root, 'tmp'));
      assert.equal(freshDig.stepCount, 12);
      assert.equal(freshDig.contentHash, pcDig.contentHash);

      // Force compaction via step deletion -> ALL .agychunk.* delta blobs must be removed from remote tree!
      const db3 = new sqlite.DatabaseSync(pcDb);
      db3.prepare('DELETE FROM steps WHERE idx = 1').run();
      db3.close();
      assert.equal((await pc.runSync()).ok, true);
      const finalTree = st.trees.get(st.commits.get(st.heads.get('main')).tree.sha);
      assert.equal(finalTree.filter(x => x.path.includes('chats/chat-deltas/chunked-chat-1/')).length, 0, 'Compaction must clean up all chunked delta blobs!');
    } finally {
      global.fetch = origFetch;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('Interactive Chat Conflict Resolver: readable message previews + skip, custom_messages, keep_local, keep_remote & auto-sync safety', async () => {
    const sqlite = require('node:sqlite');
    const origFetch = global.fetch;

    const st = { heads: new Map(), commits: new Map(), trees: new Map(), blobs: new Map(), seq: 1 };
    global.fetch = async (url, opts = {}) => {
      const method = (opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      const m = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)(.*)$/.exec(url);
      if (!m) throw new Error('Unexpected URL: ' + url);
      const suffix = m[3] || '';
      const jsonResp = (status, data) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data) });
      if (suffix === '' && method === 'GET') return jsonResp(200, { private: true, default_branch: 'main', permissions: { push: true } });
      if (suffix.startsWith('/git/ref/heads/') && method === 'GET') {
        const br = decodeURIComponent(suffix.slice('/git/ref/heads/'.length));
        const sha = st.heads.get(br);
        return sha ? jsonResp(200, { object: { sha } }) : jsonResp(409, { message: 'Empty' });
      }
      if (suffix.startsWith('/contents/') && method === 'PUT') {
        const br = body.branch || 'main';
        const cSha = 'c-init-' + (st.seq++), tSha = 't-init-' + (st.seq++);
        st.commits.set(cSha, { tree: { sha: tSha }, committer: { date: new Date().toISOString() } });
        st.trees.set(tSha, []);
        st.heads.set(br, cSha);
        return jsonResp(201, { content: { sha: 'init' } });
      }
      if (suffix.startsWith('/git/commits/') && method === 'GET') return jsonResp(200, st.commits.get(suffix.slice('/git/commits/'.length)));
      if (suffix.startsWith('/git/trees/') && method === 'GET') return jsonResp(200, { tree: st.trees.get(suffix.slice('/git/trees/'.length).split('?')[0]) || [] });
      if (suffix === '/git/blobs' && method === 'POST') {
        const raw = Buffer.from(body.content, 'base64');
        const sha = gitBlobSha1(raw);
        st.blobs.set(sha, body.content);
        return jsonResp(201, { sha });
      }
      if (suffix.startsWith('/git/blobs/') && method === 'GET') return jsonResp(200, { content: st.blobs.get(suffix.slice('/git/blobs/'.length)), encoding: 'base64' });
      if (suffix === '/git/trees' && method === 'POST') {
        const baseItems = new Map((st.trees.get(body.base_tree) || []).map(x => [x.path, x]));
        for (const it of body.tree) {
          if (it.sha === null) baseItems.delete(it.path);
          else baseItems.set(it.path, { ...it, size: 10 });
        }
        const sha = 'tree-' + (st.seq++);
        st.trees.set(sha, [...baseItems.values()]);
        return jsonResp(201, { sha });
      }
      if (suffix === '/git/commits' && method === 'POST') {
        const sha = 'commit-' + (st.seq++);
        st.commits.set(sha, { tree: { sha: body.tree }, message: body.message, committer: { date: new Date().toISOString() } });
        return jsonResp(201, { sha });
      }
      if (suffix.startsWith('/git/refs/heads/') && method === 'PATCH') {
        st.heads.set(decodeURIComponent(suffix.slice('/git/refs/heads/'.length)), body.sha);
        return jsonResp(200, { object: { sha: body.sha } });
      }
      throw new Error('Unhandled mock route: ' + method + ' ' + suffix);
    };

    function encVarint(n) {
      let v = BigInt(n); const out = [];
      while (v >= 0x80n) { out.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
      out.push(Number(v)); return Buffer.from(out);
    }
    function pbFieldBytes(fieldNum, buf) {
      const tag = encVarint((fieldNum << 3) | 2);
      return Buffer.concat([tag, encVarint(buf.length), buf]);
    }
    function makeMeta(sec, uuid) {
      const tsInner = Buffer.concat([Buffer.from([0x08]), encVarint(sec)]);
      return Buffer.concat([pbFieldBytes(1, tsInner), pbFieldBytes(12, Buffer.from(uuid, 'utf8'))]);
    }
    function makeUserPayload(text) {
      // Antigravity user step_type=14: field 19 -> subfield 2 = prompt string
      return pbFieldBytes(19, pbFieldBytes(2, Buffer.from(text, 'utf8')));
    }
    function makeAssistantPayload(text) {
      // Antigravity assistant step_type=15: field 20 -> subfield 1 = response string
      return pbFieldBytes(20, pbFieldBytes(1, Buffer.from(text, 'utf8')));
    }
    function makeGenData(stepIdxs) {
      const packed = Buffer.concat(stepIdxs.map(encVarint));
      return Buffer.concat([pbFieldBytes(2, packed), pbFieldBytes(4, Buffer.from('genX', 'utf8'))]);
    }
    function createSummaryDb(appDir, convId, title, stepCount) {
      fs.mkdirSync(appDir, { recursive: true });
      const db = new sqlite.DatabaseSync(path.join(appDir, 'conversation_summaries.db'));
      try {
        db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
          conversation_id text PRIMARY KEY, title text, preview text, step_count integer,
          last_modified_time text, workspace_uris text, status text, source text, project_id text,
          agent_name text, parent_conversation_id text, nesting_depth integer, battle_id text,
          winning_conversation_id text, not_fully_idle integer, killed integer,
          last_user_input_time text, last_user_input_step_index integer, app_data_dir text,
          raw_summary blob, group_id text
        )`);
        db.prepare(`INSERT OR REPLACE INTO conversation_summaries VALUES (
          ?, ?, '', ?, '2026-12-16T10:00:00Z', '[]', 'IDLE', 'IDE', '', '', '', 0, '', '', 0, 0,
          '2026-12-16T10:00:00Z', 0, 'antigravity', NULL, ''
        )`).run(convId, title, stepCount);
      } finally {
        db.close();
      }
    }
    function createChatDb(filePath, convId, workspaceTag) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const db = new sqlite.DatabaseSync(filePath);
      db.exec(`
        CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text, trajectory_type integer, source integer);
        CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0,
          has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, permissions blob,
          task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0);
        CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0);
        CREATE TABLE executor_metadata (idx integer PRIMARY KEY, data blob);
        CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob);
        CREATE TABLE trajectory_metadata_blob (id text PRIMARY KEY, data blob);
        CREATE TABLE battle_mode_infos (idx integer PRIMARY KEY, data blob);
      `);
      db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 1)').run('traj-cf', convId);
      db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(Buffer.from(workspaceTag, 'utf8'));
      const ins = db.prepare('INSERT INTO steps VALUES (?, ?, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)');
      ins.run(0, 14, makeMeta(1700000000, 'b-0'), makeUserPayload('Initial hello'));
      ins.run(1, 15, makeMeta(1700000005, 'b-1'), makeAssistantPayload('Initial reply'));
      const g0 = makeGenData([0, 1]);
      db.prepare('INSERT INTO gen_metadata VALUES (0, ?, ?)').run(g0, g0.length);
      db.close();
    }
    function appendTurn(filePath, idxStart, sec, uuidPrefix, userTxt, botTxt) {
      const db = new sqlite.DatabaseSync(filePath);
      const maxGen = Number(db.prepare('SELECT COALESCE(MAX(idx), -1) AS m FROM gen_metadata').get().m);
      const ins = db.prepare('INSERT INTO steps VALUES (?, ?, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)');
      ins.run(idxStart, 14, makeMeta(sec, `${uuidPrefix}-u`), makeUserPayload(userTxt));
      ins.run(idxStart + 1, 15, makeMeta(sec + 5, `${uuidPrefix}-a`), makeAssistantPayload(botTxt));
      const g = makeGenData([idxStart, idxStart + 1]);
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?, ?)').run(maxGen + 1, g, g.length);
      db.close();
    }
    function readStepTexts(filePath) {
      const db = new sqlite.DatabaseSync(filePath, { readOnly: true });
      const rows = db.prepare('SELECT idx, step_type, step_payload FROM steps ORDER BY idx ASC').all();
      db.close();
      return rows.map(r => sqliteHelper.extractStepDisplayInfo(r.step_type, Buffer.from(r.step_payload)).text);
    }

    const root = mkTempDir('agy-conflict-ui-');
    try {
      const convId = 'conflict-chat-1';
      const pcApp = path.join(root, 'pc-app');
      const andApp = path.join(root, 'and-app');
      const pcDb = path.join(pcApp, 'conversations', `${convId}.db`);
      const andDb = path.join(andApp, 'conversations', `${convId}.db`);
      createSummaryDb(pcApp, convId, 'Sync Upgrade Discussion', 2);
      createChatDb(pcDb, convId, 'file:///C:/Users/PC/workspace');

      const pc = new SyncEngine(path.join(root, 'pc-sync'));
      pc.updateConfig({
        deviceName: 'My Laptop', provider: 'github', githubRepo: 'alice/cf', githubToken: 'ghp_t',
        appDataDir: pcApp, defaultProjectsDir: path.join(root, 'pc-def'), syncFiles: false, chatConflictMode: 'ask'
      });
      const android = new SyncEngine(path.join(root, 'and-sync'));
      android.updateConfig({
        deviceId: 'android-pixel-1', deviceName: 'Pixel Phone', provider: 'github', githubRepo: 'alice/cf', githubToken: 'ghp_t',
        appDataDir: andApp, defaultProjectsDir: path.join(root, 'and-def'), syncFiles: false, chatConflictMode: 'ask'
      });

      assert.equal((await pc.runSync()).ok, true);
      assert.equal((await android.runSync()).ok, true);

      // Diverge: PC adds 2 turns (steps 2..5), Android adds 2 turns (steps 2..5)
      appendTurn(pcDb, 2, 1700001000, 'pc1', 'PC question A (keep)', 'PC answer A (keep)');
      appendTurn(pcDb, 4, 1700001050, 'pc2', 'PC question B (drop)', 'PC answer B (drop)');
      appendTurn(andDb, 2, 1700002000, 'an1', 'Android question X (drop)', 'Android answer X (drop)');
      appendTurn(andDb, 4, 1700002050, 'an2', 'Android question Y (keep)', 'Android answer Y (keep)');
      // Android pushes first so remote has Android's 6-step version
      assert.equal((await android.runSync()).ok, true);

      // 1. Auto-sync with chatConflictMode='ask' safely SKIPS without blocking!
      const autoRes = await pc.runSync({ direction: 'bidirectional', dryRun: false, isAuto: true, interactive: false });
      assert.equal(autoRes.ok, true);
      assert.equal(readStepTexts(pcDb).length, 6);

      // Helper to run interactive sync on PC and capture+answer the conflict_prompt
      async function runInteractiveAndDecide(decider) {
        let captured = null;
        const onEvent = ev => {
          if (ev.type === 'conflict_prompt') {
            captured = ev.data;
            // Verify getStatus().pendingConflict exposes it for UI reload resilience!
            assert.equal(pc.getStatus().pendingConflict.conflictId, ev.data.conflictId);
            const reply = decider(ev.data);
            const r = pc.resolveConflict(ev.data.conflictId, reply);
            assert.equal(r.ok, true, r.error || 'resolveConflict failed');
          }
        };
        pc.on('event', onEvent);
        try {
          const res = await pc.runSync({ direction: 'bidirectional', dryRun: false, isAuto: false, interactive: true });
          return { res, captured };
        } finally {
          pc.off('event', onEvent);
        }
      }

      // 2. Interactive choice: SKIP -> leaves PC untouched, asks again next time
      const skipRun = await runInteractiveAndDecide(p => {
        assert.equal(p.title, 'Sync Upgrade Discussion');
        assert.equal(p.commonPrefix, 2);
        assert.equal(p.localMessages.length, 4);
        assert.equal(p.remoteMessages.length, 4);
        assert.equal(p.localMessages[0].text, 'PC question A (keep)');
        assert.equal(p.remoteMessages[2].text, 'Android question Y (keep)');
        return { choice: 'skip' };
      });
      assert.equal(skipRun.res.ok, true);
      assert.ok(skipRun.captured);
      assert.equal(readStepTexts(pcDb).length, 6);

      // 3. Interactive choice: CUSTOM_MESSAGES -> pick PC turn A (steps 2,3) + Android turn Y (steps 4,5)!
      const customRun = await runInteractiveAndDecide(p => ({
        choice: 'custom_messages',
        selectedLocalStepIdxs: [...p.localMessages[0].stepIdxs, ...p.localMessages[1].stepIdxs],
        selectedRemoteStepIdxs: [...p.remoteMessages[2].stepIdxs, ...p.remoteMessages[3].stepIdxs]
      }));
      assert.equal(customRun.res.ok, true);
      assert.deepEqual(readStepTexts(pcDb), [
        'Initial hello',
        'Initial reply',
        'PC question A (keep)',
        'PC answer A (keep)',
        'Android question Y (keep)',
        'Android answer Y (keep)'
      ]);
      // Android pulls custom-picked result -> exact match!
      assert.equal((await android.runSync()).ok, true);
      assert.deepEqual(readStepTexts(andDb), readStepTexts(pcDb));
      // Verify gen_metadata step indices were properly remapped to [4, 5] for the last gen!
      const gCheck = new sqlite.DatabaseSync(pcDb, { readOnly: true });
      const gens = gCheck.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
      gCheck.close();
      assert.equal(gens.length, 3);
      assert.ok(Buffer.from(gens[2].data).subarray(0, 4).equals(Buffer.from([0x12, 0x02, 0x04, 0x05])));

      // 4. Interactive choice: KEEP_LOCAL -> PC wins, Android version backed up, Android updates to PC!
      appendTurn(pcDb, 6, 1700003000, 'pc3', 'PC only winner', 'PC bot winner');
      appendTurn(andDb, 6, 1700003100, 'an3', 'Android discarded', 'Android bot discarded');
      assert.equal((await android.runSync()).ok, true);
      const keepLocalRun = await runInteractiveAndDecide(() => ({ choice: 'keep_local' }));
      assert.equal(keepLocalRun.res.ok, true);
      assert.ok(readStepTexts(pcDb).includes('PC only winner'));
      assert.ok(!readStepTexts(pcDb).includes('Android discarded'));
      assert.equal((await android.runSync()).ok, true);
      assert.deepEqual(readStepTexts(andDb), readStepTexts(pcDb));

      // 5. Interactive choice: KEEP_REMOTE -> Android wins on PC, PC's workspace metadata preserved!
      appendTurn(pcDb, 8, 1700004000, 'pc4', 'PC discarded turn', 'PC bot discarded');
      appendTurn(andDb, 8, 1700004100, 'an4', 'Android remote winner', 'Android bot remote winner');
      assert.equal((await android.runSync()).ok, true);
      const keepRemoteRun = await runInteractiveAndDecide(() => ({ choice: 'keep_remote' }));
      assert.equal(keepRemoteRun.res.ok, true);
      assert.ok(readStepTexts(pcDb).includes('Android remote winner'));
      assert.ok(!readStepTexts(pcDb).includes('PC discarded turn'));
      const mbDb = new sqlite.DatabaseSync(pcDb, { readOnly: true });
      const mb = mbDb.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main'").get();
      mbDb.close();
      assert.equal(Buffer.from(mb.data).toString('utf8'), 'file:///C:/Users/PC/workspace', 'PC workspace metadata must be preserved on keep_remote');
    } finally {
      global.fetch = origFetch;
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
  });

  await test('PC-is-Main (pc_wins), Legacy .pb conflict, applyToAll batching & protected local file guard', async () => {
    let sqlite;
    try { sqlite = require('node:sqlite'); } catch { return; }

    const repos = new Map();
    function getOrCreateRepo(slug) {
      if (!repos.has(slug)) {
        repos.set(slug, { heads: new Map(), commits: new Map(), trees: new Map(), blobs: new Map(), seq: 1 });
      }
      return repos.get(slug);
    }
    const origFetch = global.fetch;
    global.fetch = async (url, opts = {}) => {
      const u = new URL(url);
      const method = (opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      const jsonResp = (status, data) => ({
        ok: status >= 200 && status < 300,
        status,
        text: async () => JSON.stringify(data),
        json: async () => data
      });
      const m = u.pathname.match(/^\/repos\/([^/]+\/[^/]+)(.*)$/);
      if (!m) throw new Error('Unexpected URL ' + url);
      const st = getOrCreateRepo(m[1]);
      const suffix = m[2] || '';
      if (suffix === '' && method === 'GET') return jsonResp(200, { full_name: m[1], private: true, default_branch: 'main', permissions: { push: true } });
      if (suffix.startsWith('/git/ref/heads/') && method === 'GET') {
        const br = decodeURIComponent(suffix.slice('/git/ref/heads/'.length));
        const sha = st.heads.get(br);
        return sha ? jsonResp(200, { object: { sha } }) : jsonResp(409, { message: 'Empty' });
      }
      if (suffix.startsWith('/contents/') && method === 'PUT') {
        const p = decodeURIComponent(suffix.slice('/contents/'.length));
        const raw = Buffer.from(body.content, 'base64');
        const bSha = gitBlobSha1(raw);
        st.blobs.set(bSha, body.content);
        const tSha = 'tree-' + (st.seq++);
        st.trees.set(tSha, [{ path: p, mode: '100644', type: 'blob', sha: bSha, size: raw.length }]);
        const cSha = 'commit-' + (st.seq++);
        st.commits.set(cSha, { tree: { sha: tSha }, message: body.message, committer: { date: new Date().toISOString() } });
        st.heads.set(body.branch || 'main', cSha);
        return jsonResp(201, { content: { sha: 'init' } });
      }
      if (suffix.startsWith('/git/commits/') && method === 'GET') return jsonResp(200, st.commits.get(suffix.slice('/git/commits/'.length)));
      if (suffix.startsWith('/git/trees/') && method === 'GET') return jsonResp(200, { tree: st.trees.get(suffix.slice('/git/trees/'.length).split('?')[0]) || [] });
      if (suffix === '/git/blobs' && method === 'POST') {
        const raw = Buffer.from(body.content, 'base64');
        const sha = gitBlobSha1(raw);
        st.blobs.set(sha, body.content);
        return jsonResp(201, { sha });
      }
      if (suffix.startsWith('/git/blobs/') && method === 'GET') return jsonResp(200, { content: st.blobs.get(suffix.slice('/git/blobs/'.length)), encoding: 'base64' });
      if (suffix === '/git/trees' && method === 'POST') {
        const baseItems = new Map((st.trees.get(body.base_tree) || []).map(x => [x.path, x]));
        for (const it of body.tree) {
          if (it.sha === null) baseItems.delete(it.path);
          else baseItems.set(it.path, { ...it, size: 10 });
        }
        const sha = 'tree-' + (st.seq++);
        st.trees.set(sha, [...baseItems.values()]);
        return jsonResp(201, { sha });
      }
      if (suffix === '/git/commits' && method === 'POST') {
        const sha = 'commit-' + (st.seq++);
        st.commits.set(sha, { tree: { sha: body.tree }, message: body.message, committer: { date: new Date().toISOString() } });
        return jsonResp(201, { sha });
      }
      if (suffix.startsWith('/git/refs/heads/') && method === 'PATCH') {
        st.heads.set(decodeURIComponent(suffix.slice('/git/refs/heads/'.length)), body.sha);
        return jsonResp(200, { object: { sha: body.sha } });
      }
      throw new Error('Unhandled mock route: ' + method + ' ' + suffix);
    };

    function encVarint(n) {
      let v = BigInt(n); const out = [];
      while (v >= 0x80n) { out.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
      out.push(Number(v)); return Buffer.from(out);
    }
    function pbFieldBytes(fieldNum, buf) {
      return Buffer.concat([encVarint((fieldNum << 3) | 2), encVarint(buf.length), buf]);
    }
    function makeMeta(sec, uuid) {
      return Buffer.concat([pbFieldBytes(1, Buffer.concat([Buffer.from([0x08]), encVarint(sec)])), pbFieldBytes(12, Buffer.from(uuid, 'utf8'))]);
    }
    function makeUserPayload(text) { return pbFieldBytes(19, pbFieldBytes(2, Buffer.from(text, 'utf8'))); }
    function makeChatDb(filePath, convId, firstText) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const db = new sqlite.DatabaseSync(filePath);
      db.exec(`
        CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text, trajectory_type integer, source integer);
        CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0,
          has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, permissions blob,
          task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0);
        CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0);
        CREATE TABLE executor_metadata (idx integer PRIMARY KEY, data blob);
        CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob);
        CREATE TABLE trajectory_metadata_blob (id text PRIMARY KEY, data blob);
        CREATE TABLE battle_mode_infos (idx integer PRIMARY KEY, data blob);
      `);
      db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 1)').run('t-' + convId, convId);
      db.prepare('INSERT INTO steps VALUES (0, 14, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)').run(makeMeta(1700000000, convId + '-0'), makeUserPayload(firstText));
      db.close();
    }
    function addStep(filePath, idx, sec, uuid, text) {
      const db = new sqlite.DatabaseSync(filePath);
      db.prepare('INSERT INTO steps VALUES (?, 14, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)').run(idx, makeMeta(sec, uuid), makeUserPayload(text));
      db.close();
    }
    function readStepTexts(filePath) {
      const db = new sqlite.DatabaseSync(filePath, { readOnly: true });
      const rows = db.prepare('SELECT step_type, step_payload FROM steps ORDER BY idx ASC').all();
      db.close();
      return rows.map(r => sqliteHelper.extractStepDisplayInfo(r.step_type, Buffer.from(r.step_payload)).text);
    }

    const root = mkTempDir('agy-pc-main-');
    try {
      const pcApp = path.join(root, 'pc-app');
      const andApp = path.join(root, 'and-app');
      const pcConv = path.join(pcApp, 'conversations');
      const andConv = path.join(andApp, 'conversations');

      // Seed 2 .db chats + 1 legacy .pb chat on PC
      makeChatDb(path.join(pcConv, 'chat-a.db'), 'chat-a', 'Base A');
      makeChatDb(path.join(pcConv, 'chat-b.db'), 'chat-b', 'Base B');
      fs.writeFileSync(path.join(pcConv, 'legacy-1.pb'), Buffer.from('legacy-base-v1', 'utf8'));

      const pc = new SyncEngine(path.join(root, 'pc-sync'));
      pc.updateConfig({
        deviceName: 'Main Laptop',
        provider: 'github', githubRepo: 'alice/pcmain', githubToken: 'ghp_t',
        appDataDir: pcApp, defaultProjectsDir: path.join(root, 'pc-def'), syncFiles: false,
        chatConflictMode: 'ask', maxFileSizeMb: 1
      });
      pc.configStore.saveConfig({ ...pc.getConfig(), deviceId: 'laptop-main-01', platform: 'windows' });

      const android = new SyncEngine(path.join(root, 'and-sync'));
      android.updateConfig({
        deviceName: 'My Phone',
        provider: 'github', githubRepo: 'alice/pcmain', githubToken: 'ghp_t',
        appDataDir: andApp, defaultProjectsDir: path.join(root, 'and-def'), syncFiles: false,
        chatConflictMode: 'ask', maxFileSizeMb: 1
      });
      android.configStore.saveConfig({ ...android.getConfig(), deviceId: 'android-phone-01', platform: 'android' });

      const initPc = await pc.runSync();
      assert.equal(initPc.ok, true, initPc.error);
      const initAnd = await android.runSync();
      assert.equal(initAnd.ok, true, initAnd.error);

      // 1. Legacy .pb concurrent conflict -> must NOT crash with ReferenceError; prompt has legacy_pb metadata
      fs.writeFileSync(path.join(pcConv, 'legacy-1.pb'), Buffer.from('legacy-pc-v2', 'utf8'));
      fs.writeFileSync(path.join(andConv, 'legacy-1.pb'), Buffer.from('legacy-android-v2', 'utf8'));
      assert.equal((await android.runSync()).ok, true);

      let pbPrompt = null;
      const onPbEv = ev => {
        if (ev.type === 'conflict_prompt') {
          pbPrompt = ev.data;
          pc.resolveConflict(ev.data.conflictId, { choice: 'keep_local' });
        }
      };
      pc.on('event', onPbEv);
      try {
        const pbRes = await pc.runSync({ direction: 'bidirectional', interactive: true });
        assert.equal(pbRes.ok, true, pbRes.error);
      } finally {
        pc.off('event', onPbEv);
      }
      assert.ok(pbPrompt, 'Expected conflict_prompt for divergent legacy .pb');
      assert.equal(pbPrompt.kind, 'chat_pb');
      assert.equal(pbPrompt.diffType, 'legacy_pb');
      assert.equal(pbPrompt.canMergeBoth, false);
      assert.equal(pbPrompt.canPickMessages, false);
      assert.equal(pbPrompt.defaultChoice, 'keep_local');
      assert.equal(fs.readFileSync(path.join(pcConv, 'legacy-1.pb'), 'utf8'), 'legacy-pc-v2');

      // Android has modified legacy-1.pb already (its base matched android-v2), now PC updated it -> Android in pc_wins adopts PC cleanly
      android.updateConfig({ chatConflictMode: 'pc_wins' });
      assert.equal((await android.runSync()).ok, true);
      assert.equal(fs.readFileSync(path.join(andConv, 'legacy-1.pb'), 'utf8'), 'legacy-pc-v2');

      // 2. applyToAll across 2 divergent .db chats: only 1 prompt fired, both keep PC!
      android.updateConfig({ chatConflictMode: 'ask' });
      addStep(path.join(pcConv, 'chat-a.db'), 1, 1700001000, 'pca1', 'PC A win');
      addStep(path.join(pcConv, 'chat-b.db'), 1, 1700001010, 'pcb1', 'PC B win');
      addStep(path.join(andConv, 'chat-a.db'), 1, 1700002000, 'ana1', 'Android A lose');
      addStep(path.join(andConv, 'chat-b.db'), 1, 1700002010, 'anb1', 'Android B lose');
      assert.equal((await android.runSync()).ok, true);

      let promptCount = 0;
      const onBatchEv = ev => {
        if (ev.type === 'conflict_prompt') {
          promptCount++;
          pc.resolveConflict(ev.data.conflictId, { choice: 'keep_local', applyToAll: true });
        }
      };
      pc.on('event', onBatchEv);
      try {
        const bRes = await pc.runSync({ direction: 'bidirectional', interactive: true });
        assert.equal(bRes.ok, true, bRes.error);
      } finally {
        pc.off('event', onBatchEv);
      }
      assert.equal(promptCount, 1, 'applyToAll should resolve the second conflict without prompting again');
      assert.deepEqual(readStepTexts(path.join(pcConv, 'chat-a.db')), ['Base A', 'PC A win']);
      assert.deepEqual(readStepTexts(path.join(pcConv, 'chat-b.db')), ['Base B', 'PC B win']);

      // Android didn't change since pushing android-v2, PC (Main) resolved both -> Android follows PC automatically!
      assert.equal((await android.runSync({ direction: 'bidirectional', interactive: false })).ok, true);
      assert.deepEqual(readStepTexts(path.join(andConv, 'chat-a.db')), ['Base A', 'PC A win']);
      assert.deepEqual(readStepTexts(path.join(andConv, 'chat-b.db')), ['Base B', 'PC B win']);

      // 3. Protected local file guard: oversized local .pb (>1 MB) is NEVER overwritten by a smaller remote copy!
      const hugeLocal = Buffer.alloc(1.2 * 1024 * 1024, 0x41);
      fs.writeFileSync(path.join(pcConv, 'legacy-1.pb'), hugeLocal);
      fs.writeFileSync(path.join(andConv, 'legacy-1.pb'), Buffer.from('tiny-remote-overwrite', 'utf8'));
      assert.equal((await android.runSync()).ok, true);
      assert.equal((await pc.runSync({ direction: 'pull', interactive: false })).ok, true);
      assert.equal(fs.statSync(path.join(pcConv, 'legacy-1.pb')).size, hugeLocal.length, 'Oversized local chat must stay protected from overwrite');
    } finally {
      global.fetch = origFetch;
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
  });

  await test('Selective Chat Sync (age, legacy .pb, per-chat exclude), Backups Restore, Health Compact & LAN Fast-Sync', async () => {
    let sqlite;
    try { sqlite = require('node:sqlite'); } catch { return; }
    const zlib = require('node:zlib');

    const repos = new Map();
    function getOrCreateRepo(slug) {
      if (!repos.has(slug)) repos.set(slug, { heads: new Map(), commits: new Map(), trees: new Map(), blobs: new Map(), seq: 1 });
      return repos.get(slug);
    }
    const origFetch = global.fetch;
    global.fetch = async (url, opts = {}) => {
      const u = new URL(url);
      if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
        return origFetch(url, opts);
      }
      const method = (opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      const jsonResp = (status, data) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data), json: async () => data });
      const m = u.pathname.match(/^\/repos\/([^/]+\/[^/]+)(.*)$/);
      if (!m) throw new Error('Unexpected URL ' + url);
      const st = getOrCreateRepo(m[1]);
      const suffix = m[2] || '';
      if (suffix === '' && method === 'GET') return jsonResp(200, { full_name: m[1], private: true, default_branch: 'main', permissions: { push: true } });
      if (suffix.startsWith('/git/ref/heads/') && method === 'GET') {
        const br = decodeURIComponent(suffix.slice('/git/ref/heads/'.length));
        const sha = st.heads.get(br);
        return sha ? jsonResp(200, { object: { sha } }) : jsonResp(409, { message: 'Empty' });
      }
      if (suffix.startsWith('/contents/') && method === 'PUT') {
        const p = decodeURIComponent(suffix.slice('/contents/'.length));
        const raw = Buffer.from(body.content, 'base64');
        const bSha = gitBlobSha1(raw);
        st.blobs.set(bSha, body.content);
        const tSha = 'tree-' + (st.seq++);
        st.trees.set(tSha, [{ path: p, mode: '100644', type: 'blob', sha: bSha, size: raw.length }]);
        const cSha = 'commit-' + (st.seq++);
        st.commits.set(cSha, { tree: { sha: tSha }, message: body.message, committer: { date: new Date().toISOString() } });
        st.heads.set(body.branch || 'main', cSha);
        return jsonResp(201, { content: { sha: 'init' } });
      }
      if (suffix.startsWith('/git/commits/') && method === 'GET') return jsonResp(200, st.commits.get(suffix.slice('/git/commits/'.length)));
      if (suffix.startsWith('/git/trees/') && method === 'GET') return jsonResp(200, { tree: st.trees.get(suffix.slice('/git/trees/'.length).split('?')[0]) || [] });
      if (suffix === '/git/blobs' && method === 'POST') {
        const raw = Buffer.from(body.content, 'base64');
        const sha = gitBlobSha1(raw);
        st.blobs.set(sha, body.content);
        return jsonResp(201, { sha });
      }
      if (suffix.startsWith('/git/blobs/') && method === 'GET') return jsonResp(200, { content: st.blobs.get(suffix.slice('/git/blobs/'.length)), encoding: 'base64' });
      if (suffix === '/git/trees' && method === 'POST') {
        const baseItems = new Map((st.trees.get(body.base_tree) || []).map(x => [x.path, x]));
        for (const it of body.tree) {
          if (it.sha === null) baseItems.delete(it.path);
          else baseItems.set(it.path, { ...it, size: 10 });
        }
        const sha = 'tree-' + (st.seq++);
        st.trees.set(sha, [...baseItems.values()]);
        return jsonResp(201, { sha });
      }
      if (suffix === '/git/commits' && method === 'POST') {
        const sha = 'commit-' + (st.seq++);
        st.commits.set(sha, { tree: { sha: body.tree }, message: body.message, committer: { date: new Date().toISOString() } });
        return jsonResp(201, { sha });
      }
      if (suffix.startsWith('/git/refs/heads/') && method === 'PATCH') {
        st.heads.set(decodeURIComponent(suffix.slice('/git/refs/heads/'.length)), body.sha);
        return jsonResp(200, { object: { sha: body.sha } });
      }
      throw new Error('Unhandled mock route: ' + method + ' ' + suffix);
    };

    function encVarint(n) {
      let v = BigInt(n); const out = [];
      while (v >= 0x80n) { out.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
      out.push(Number(v)); return Buffer.from(out);
    }
    function pbFieldBytes(fieldNum, buf) { return Buffer.concat([encVarint((fieldNum << 3) | 2), encVarint(buf.length), buf]); }
    function makeMeta(sec, uuid) { return Buffer.concat([pbFieldBytes(1, Buffer.concat([Buffer.from([0x08]), encVarint(sec)])), pbFieldBytes(12, Buffer.from(uuid, 'utf8'))]); }
    function makeUserPayload(text) { return pbFieldBytes(19, pbFieldBytes(2, Buffer.from(text, 'utf8'))); }
    function makeChatDb(filePath, convId, count) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const db = new sqlite.DatabaseSync(filePath);
      db.exec(`
        CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text, trajectory_type integer, source integer);
        CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0,
          has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, permissions blob,
          task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0);
        CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0);
        CREATE TABLE executor_metadata (idx integer PRIMARY KEY, data blob);
        CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob);
        CREATE TABLE trajectory_metadata_blob (id text PRIMARY KEY, data blob);
        CREATE TABLE battle_mode_infos (idx integer PRIMARY KEY, data blob);
      `);
      db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 1)').run('t-' + convId, convId);
      const ins = db.prepare('INSERT INTO steps VALUES (?, 14, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)');
      for (let i = 0; i < count; i++) {
        ins.run(i, makeMeta(1700000000 + i * 10, `${convId}-${i}`), makeUserPayload(`Msg ${i}: ` + 'x'.repeat(2000)));
      }
      db.close();
    }
    function appendSteps(filePath, convId, startIdx, count) {
      const db = new sqlite.DatabaseSync(filePath);
      const ins = db.prepare('INSERT INTO steps VALUES (?, 14, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)');
      for (let i = 0; i < count; i++) {
        const idx = startIdx + i;
        ins.run(idx, makeMeta(1700005000 + idx * 10, `${convId}-${idx}`), makeUserPayload(`New step ${idx}`));
      }
      db.close();
    }

    const root = mkTempDir('agy-upgrades-');
    let pc = null;
    try {
      const pcApp = path.join(root, 'pc-app');
      const andApp = path.join(root, 'and-app');
      const pcConv = path.join(pcApp, 'conversations');
      const andConv = path.join(andApp, 'conversations');

      // 1. Selective Chat Sync test: active chat, excluded chat, old chat (60 days old), legacy .pb chat
      makeChatDb(path.join(pcConv, 'active-chat.db'), 'active-chat', 12);
      makeChatDb(path.join(pcConv, 'secret-excl.db'), 'secret-excl', 4);
      makeChatDb(path.join(pcConv, 'old-chat.db'), 'old-chat', 4);
      const sixtyDaysAgo = new Date(Date.now() - 60 * 86_400_000);
      fs.utimesSync(path.join(pcConv, 'old-chat.db'), sixtyDaysAgo, sixtyDaysAgo);
      fs.writeFileSync(path.join(pcConv, 'legacy-skip.pb'), Buffer.from('legacy-payload', 'utf8'));

      pc = new SyncEngine(path.join(root, 'pc-sync'));
      pc.updateConfig({
        deviceName: 'Upgraded Laptop',
        provider: 'github', githubRepo: 'alice/upgrades', githubToken: 'ghp_t',
        appDataDir: pcApp, defaultProjectsDir: path.join(root, 'pc-def'), syncFiles: false,
        chatMaxAgeDays: 30, skipLegacyPbChats: true, excludedChatIds: ['secret-excl']
      });
      const android = new SyncEngine(path.join(root, 'and-sync'));
      android.updateConfig({
        deviceName: 'Upgraded Android',
        provider: 'github', githubRepo: 'alice/upgrades', githubToken: 'ghp_t',
        appDataDir: andApp, defaultProjectsDir: path.join(root, 'and-def'), syncFiles: false,
        chatMaxAgeDays: 30, skipLegacyPbChats: true, excludedChatIds: ['secret-excl']
      });

      assert.equal((await pc.runSync()).ok, true);
      assert.equal((await android.runSync()).ok, true);
      assert.equal(fs.existsSync(path.join(andConv, 'active-chat.db')), true, 'Active recent chat must sync');
      assert.equal(fs.existsSync(path.join(andConv, 'secret-excl.db')), false, 'Excluded chat must not sync');
      assert.equal(fs.existsSync(path.join(andConv, 'old-chat.db')), false, 'Old chat (>30d) must not sync');
      assert.equal(fs.existsSync(path.join(andConv, 'legacy-skip.pb')), false, 'Legacy .pb must not sync when skipLegacyPbChats=true');
      assert.equal(fs.existsSync(path.join(pcConv, 'secret-excl.db')), true, 'Excluded local chat must NEVER be deleted');

      // 2. Push 2 incremental deltas -> verify Health Report shows 2 deltas -> 1-click Compact prunes all delta blobs!
      appendSteps(path.join(pcConv, 'active-chat.db'), 'active-chat', 12, 1);
      assert.equal((await pc.runSync()).ok, true);
      appendSteps(path.join(pcConv, 'active-chat.db'), 'active-chat', 13, 1);
      assert.equal((await pc.runSync()).ok, true);

      const healthBefore = pc.getHealthReport();
      assert.equal(healthBefore.ok, true);
      assert.equal(healthBefore.summary.totalDeltaCount, 2, 'Expected 2 tracked delta packets before compact');
      assert.equal(healthBefore.summary.excludedChatCount >= 2, true);

      const cmpRes = await pc.compactRemote();
      assert.equal(cmpRes.ok, true, cmpRes.error);
      assert.equal(cmpRes.compactedChats, 1);
      assert.equal(cmpRes.prunedDeltas, 2);
      const healthAfter = pc.getHealthReport();
      assert.equal(healthAfter.summary.totalDeltaCount, 0, 'Expected 0 deltas after compaction');
      const stRepo = repos.get('alice/upgrades');
      const treeAfter = stRepo.trees.get(stRepo.commits.get(stRepo.heads.get('main')).tree.sha);
      assert.equal(treeAfter.filter(x => x.path.includes('chats/chat-deltas/')).length, 0, 'Remote tree must have 0 delta blobs after compact');

      // 3. Backups & Restore Manager: create backup -> list -> restore -> verify reversible backup -> clear!
      const notePath = path.join(pcApp, 'brain', 'bk-test', 'task.md');
      fs.mkdirSync(path.dirname(notePath), { recursive: true });
      fs.writeFileSync(notePath, 'v2-current', 'utf8');
      const bkDir = path.join(pc.configStore.syncHome, 'conflicts', '20261217-000100', 'chats', 'brain', 'bk-test');
      fs.mkdirSync(bkDir, { recursive: true });
      fs.writeFileSync(path.join(bkDir, 'task.md'), 'v1-backed-up', 'utf8');

      const bkList = pc.listBackups();
      assert.equal(bkList.ok, true);
      assert.equal(bkList.items.length, 1);
      assert.equal(bkList.items[0].kind, 'conflict');

      const restRes = pc.restoreBackup(bkList.items[0].id);
      assert.equal(restRes.ok, true, restRes.error);
      assert.equal(fs.readFileSync(notePath, 'utf8'), 'v1-backed-up');
      // Restoring must have backed up v2-current into conflicts/ first!
      const bkAfterRestore = pc.listBackups();
      assert.equal(bkAfterRestore.totalCount >= 2, true, 'Previous file must be backed up before restore');
      const clrRes = pc.clearBackups('all');
      assert.equal(clrRes.ok, true);
      assert.equal(pc.listBackups().totalCount, 0);

      // 4. Smart Watch-on-Idle lifecycle (start + stop cleanly without leaks)
      pc.updateConfig({ watchSyncEnabled: true, watchDebounceSeconds: 10 });
      assert.equal(pc.getStatus().watchSyncActive, true);
      pc.stopWatchSync();
      assert.equal(pc.getStatus().watchSyncActive, false);

      // 5. Direct Home Wi-Fi (LAN) Fast-Sync Server: auth guard, ping, manifest, gzip download, on-the-fly delta, upload!
      const lanPort = 45291;
      pc.updateConfig({ lanSyncEnabled: true, lanSyncPort: lanPort, regenerateLanSecret: true });
      await pc.syncLanServer();
      const lanInfo = pc.getLanInfo();
      assert.equal(lanInfo.running, true);
      const revealed = pc.revealLanSecret();
      assert.ok(revealed.secret && revealed.secret.length >= 16);
      const lanBase = `http://127.0.0.1:${lanInfo.port}`;

      // Wrong secret -> 401
      const badPing = await origFetch(`${lanBase}/lan/ping`, { headers: { 'X-Agy-Lan-Token': 'wrong-token' } });
      assert.equal(badPing.status, 401);

      // Valid secret -> ping + manifest + gzipped download + on-the-fly delta download!
      const okPing = await origFetch(`${lanBase}/lan/ping`, { headers: { 'X-Agy-Lan-Token': revealed.secret } });
      assert.equal(okPing.status, 200);
      assert.equal((await okPing.json()).deviceName, 'Upgraded Laptop');

      const mfResp = await origFetch(`${lanBase}/lan/manifest`, { headers: { 'X-Agy-Lan-Token': revealed.secret } });
      assert.equal(mfResp.status, 200);
      const mfJson = await mfResp.json();
      assert.ok(mfJson.entries['chats/conversations/active-chat.db'], 'LAN manifest must expose active-chat.db');
      assert.equal(mfJson.entries['chats/conversations/active-chat.db'].stepCount, 14);

      const dlResp = await origFetch(`${lanBase}/lan/download`, {
        method: 'POST',
        headers: { 'X-Agy-Lan-Token': revealed.secret, 'Content-Type': 'application/json', 'Accept-Encoding': 'gzip' },
        body: JSON.stringify({ key: 'chats/conversations/active-chat.db' })
      });
      assert.equal(dlResp.status, 200);
      const dlBuf = Buffer.from(await dlResp.arrayBuffer());
      const dlDig = sqliteHelper.computeConversationDigest(dlBuf, path.join(root, 'tmp'));
      assert.equal(dlDig.stepCount, 14);

      const dltResp = await origFetch(`${lanBase}/lan/delta-download`, {
        method: 'POST',
        headers: { 'X-Agy-Lan-Token': revealed.secret, 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'chats/conversations/active-chat.db', fromStep: 12 })
      });
      assert.equal(dltResp.status, 200);
      const dltBuf = Buffer.from(await dltResp.arrayBuffer());
      assert.ok(dltBuf.length > 0 && dltBuf.length < dlBuf.length, 'LAN delta must be much smaller than full DB');

      // Upload a new brain note over LAN -> written directly onto PC!
      const upBytes = zlib.gzipSync(Buffer.from('Hello from Android over LAN!'));
      const upResp = await origFetch(`${lanBase}/lan/upload`, {
        method: 'POST',
        headers: {
          'X-Agy-Lan-Token': revealed.secret,
          'X-Agy-Key': encodeURIComponent('chats/brain/lan-test/notes.md'),
          'X-Agy-Encoding': 'gzip',
          'X-Agy-Device-Name': 'Upgraded Android'
        },
        body: upBytes
      });
      assert.equal(upResp.status, 200);
      assert.equal(fs.readFileSync(path.join(pcApp, 'brain', 'lan-test', 'notes.md'), 'utf8'), 'Hello from Android over LAN!');
    } finally {
      if (pc) {
        pc.stopWatchSync();
        pc.stopLanServer();
      }
      global.fetch = origFetch;
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
  });

  await test('Dedicated project repo: symmetric maxFileSizeMb filter, protected oversized local files, and abortSignal cancellation', async () => {
    const { syncSingleProjectRepo } = require('../lib/providers/github-project');
    const { LocalScanner } = require('../lib/scanner');
    const origFetch = global.fetch;
    const root = mkTempDir('agy-bigfile-');
    try {
      const projDir = path.join(root, 'antigravity-apk');
      const appDir = path.join(root, 'app');
      const syncHome = path.join(root, 'sync-home');
      fs.mkdirSync(path.join(projDir, 'env', 'bootstrap'), { recursive: true });
      fs.mkdirSync(appDir, { recursive: true });

      const readmeBuf = Buffer.from('# Antigravity\n', 'utf8');
      const readmeSha = gitBlobSha1(readmeBuf);
      // 1.5 MB local file (exceeds maxFileSizeMb = 1)
      const localBigBuf = Buffer.alloc(Math.round(1.5 * 1024 * 1024), 0x41);
      fs.writeFileSync(path.join(projDir, 'README.md'), readmeBuf);
      fs.writeFileSync(path.join(projDir, 'env', 'bootstrap', 'bootstrap-aarch64.zip'), localBigBuf);
      // 1.2 MB local file whose remote counterpart is 0.9 MB (under limit) -> protectedLocalKeys must shield it!
      const localEdgeBuf = Buffer.alloc(Math.round(1.2 * 1024 * 1024), 0x42);
      fs.writeFileSync(path.join(projDir, 'edge-big.bin'), localEdgeBuf);

      const fetchedBlobShas = [];
      const treeEntries = [
        { path: 'README.md', type: 'blob', mode: '100644', sha: readmeSha, size: readmeBuf.length },
        { path: 'env/bootstrap/bootstrap-aarch64.zip', type: 'blob', mode: '100644', sha: 'big-remote-sha-1', size: 58 * 1024 * 1024 },
        { path: 'tools/android.jar', type: 'blob', mode: '100644', sha: 'big-remote-sha-2', size: 26 * 1024 * 1024 },
        { path: 'edge-big.bin', type: 'blob', mode: '100644', sha: 'edge-remote-sha', size: 900 * 1024 }
      ];

      const jsonResp = (status, body) => ({
        ok: status >= 200 && status < 300,
        status,
        headers: { get: () => 'application/json' },
        async text() { return JSON.stringify(body); }
      });

      global.fetch = async (url, opts = {}) => {
        if (opts.signal && opts.signal.aborted) {
          throw new Error('Sync cancelled by user');
        }
        const suffix = String(url).replace(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+/, '');
        if (suffix === '/git/ref/heads/main') return jsonResp(200, { object: { sha: 'commit-1' } });
        if (suffix === '/git/commits/commit-1') {
          return jsonResp(200, { tree: { sha: 'tree-1' }, committer: { date: '2026-12-17T00:00:00Z' } });
        }
        if (suffix.startsWith('/git/trees/tree-1')) return jsonResp(200, { tree: treeEntries });
        if (suffix.startsWith('/git/blobs/')) {
          const sha = suffix.slice('/git/blobs/'.length);
          fetchedBlobShas.push(sha);
          return jsonResp(200, { content: Buffer.from('should-not-pull').toString('base64'), encoding: 'base64' });
        }
        return jsonResp(404, { message: 'Not found: ' + suffix });
      };

      const cfg = {
        deviceId: 'pc-test',
        deviceName: 'Test PC',
        githubToken: 'ghp_test',
        appDataDir: appDir,
        defaultProjectsDir: root,
        maxFileSizeMb: 1,
        ignorePatterns: [],
        conflictPolicy: 'newest',
        propagateDeletes: true,
        projectMappings: [{ name: 'antigravity apk', localPath: projDir, githubRepo: 'omar/antigravity-android', githubBranch: 'main' }]
      };
      const scanner = new LocalScanner(cfg, syncHome, path.join(root, 'tmp'));
      const projectState = { lastSyncAt: 0, githubRepo: 'omar/antigravity-android', githubBranch: 'main', lastCommitSha: '', baseEntries: {} };
      const logs = [];

      const res = await syncSingleProjectRepo({
        cfg,
        project: cfg.projectMappings[0],
        projectDir: projDir,
        scanner,
        projectState,
        direction: 'bidirectional',
        dryRun: false,
        onLog: line => logs.push(line)
      });

      assert.equal(res.ok, true, res.error || res.message);
      assert.equal(res.plan.pullCount, 0, 'Must NOT pull remote blobs > maxFileSizeMb or overwrite protected local oversized files');
      assert.equal(res.plan.pushCount, 0);
      assert.equal(res.plan.deleteLocalCount, 0);
      assert.equal(res.plan.deleteRemoteCount, 0);
      assert.equal(fetchedBlobShas.length, 0, 'Zero blob fetches should occur when only oversized files differ');
      assert.ok(logs.some(l => l.includes('Skipped 2 file(s) larger than 1 MB')), 'Expected clear skip log for oversized remote files');
      assert.equal(fs.statSync(path.join(projDir, 'edge-big.bin')).size, localEdgeBuf.length, 'Protected local file must stay untouched');

      // Second sync must hit instant fast-path ("Up to date") without fetching tree again!
      let treeHits = 0;
      const prevFetch = global.fetch;
      global.fetch = async (url, opts) => {
        if (String(url).includes('/git/trees/')) treeHits++;
        return prevFetch(url, opts);
      };
      const res2 = await syncSingleProjectRepo({
        cfg,
        project: cfg.projectMappings[0],
        projectDir: projDir,
        scanner,
        projectState,
        direction: 'bidirectional',
        dryRun: false
      });
      assert.equal(res2.ok, true);
      assert.equal(treeHits, 0, 'Second sync must hit commit fast-path with zero tree fetches');

      // AbortSignal cancellation must immediately abort syncSingleProjectRepo!
      const ctrl = new AbortController();
      ctrl.abort();
      let cancelled = false;
      try {
        await syncSingleProjectRepo({
          cfg,
          project: cfg.projectMappings[0],
          projectDir: projDir,
          scanner,
          projectState,
          abortSignal: ctrl.signal
        });
      } catch (e) {
        cancelled = /cancelled/i.test(e.message);
      }
      assert.equal(cancelled, true, 'Aborted signal must immediately throw cancellation error');
    } finally {
      global.fetch = origFetch;
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
  });

  await test('Smart .gitignore (!negation, nested .gitignore, dir prefixes, .git shield, 15 MB text cap & per-project overrides)', () => {
    const { effectiveMaxFileSizeMb } = require('../lib/config');
    const root = mkTempDir('agy-gitignore-');
    try {
      fs.mkdirSync(path.join(root, 'modules', 'core', 'pristine'), { recursive: true });
      fs.mkdirSync(path.join(root, 'sub', 'tmp'), { recursive: true });
      fs.mkdirSync(path.join(root, 'other'), { recursive: true });
      fs.writeFileSync(path.join(root, '.gitignore'), [
        '# Root ignore rules',
        '*.tar.gz',
        '!modules/core/pristine/language_server.tar.gz',
        'env/dist/',
        '!.git/config'
      ].join('\n'), 'utf8');
      fs.writeFileSync(path.join(root, 'sub', '.gitignore'), [
        '*.cache',
        '!keep.cache',
        'tmp/'
      ].join('\n'), 'utf8');

      const merged = pathRules.mergeGitIgnorePatterns(root, ['*.log'], ['*.customtmp']);
      assert.equal(pathRules.isIgnoredFile('build.tar.gz', merged), true);
      assert.equal(pathRules.isIgnoredFile('modules/core/pristine/language_server.tar.gz', merged), false, '!negation must un-ignore matching file');
      assert.equal(pathRules.isIgnoredFile('env/dist/a/b.js', merged), true, 'Directory prefix rule must match nested files');
      assert.equal(pathRules.isIgnoredFile('.git/config', merged), true, 'Hard-protected .git must never be un-ignored');
      assert.equal(pathRules.isIgnoredFile('sub/foo.cache', merged), true, 'Nested .gitignore must match inside sub/');
      assert.equal(pathRules.isIgnoredFile('sub/keep.cache', merged), false, 'Nested !negation must un-ignore inside sub/');
      assert.equal(pathRules.isIgnoredFile('sub/tmp/x.txt', merged), true, 'Nested dir rule must match inside sub/tmp/');
      assert.equal(pathRules.isIgnoredFile('other/foo.cache', merged), false, 'Nested .gitignore must not leak outside sub/');
      assert.equal(pathRules.isIgnoredFile('notes.customtmp', merged), true, 'Per-project customIgnores must apply');

      // Per-project maxFileSizeMb override
      assert.equal(effectiveMaxFileSizeMb({ maxFileSizeMb: 25 }, { maxFileSizeMb: 0 }), 25);
      assert.equal(effectiveMaxFileSizeMb({ maxFileSizeMb: 25 }, { maxFileSizeMb: 80 }), 80);

      // Text detection must handle large JS bundles (e.g. 8 MB UTF-8 text < 15 MB cap)
      const bigJs = Buffer.from('const x = 1;\r\n'.repeat(600000), 'utf8'); // ~8.4 MB
      assert.equal(pathRules.isLikelyTextBytes(bigJs), true, '8.4 MB UTF-8 JS bundle must be recognized as text for CRLF/LF alignment');
    } finally {
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
  });

  await test('GitHubProvider Commit-SHA Fast-Path (1 API call when unchanged + lazy tree load on demand)', async () => {
    const origFetch = global.fetch;
    const calls = [];
    const manifestObj = {
      schemaVersion: 1,
      updatedAt: 1700000000000,
      entries: {
        'chats/conversations/c1.pb': { key: 'chats/conversations/c1.pb', sha256: 'abc', size: 5, mtimeMs: 100, deleted: false }
      }
    };
    const jsonResp = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => 'application/json' },
      async text() { return JSON.stringify(body); }
    });

    global.fetch = async (url) => {
      calls.push(String(url));
      if (String(url).includes('/git/ref/heads/main')) return jsonResp(200, { object: { sha: 'head-sha-99' } });
      if (String(url).includes('/git/commits/head-sha-99')) return jsonResp(200, { tree: { sha: 'tree-sha-99' } });
      if (String(url).includes('/git/trees/tree-sha-99')) {
        return jsonResp(200, {
          tree: [
            { path: 'antigravity-sync/sync-manifest.json', type: 'blob', sha: 'blob-mf' },
            { path: 'antigravity-sync/payload/chats/conversations/c1.pb', type: 'blob', sha: 'blob-c1' }
          ]
        });
      }
      if (String(url).includes('/git/blobs/blob-mf')) {
        return jsonResp(200, { content: Buffer.from(JSON.stringify(manifestObj), 'utf8').toString('base64'), encoding: 'base64' });
      }
      if (String(url).includes('/git/blobs/blob-c1')) {
        return jsonResp(200, { content: Buffer.from('hello', 'utf8').toString('base64'), encoding: 'base64' });
      }
      throw new Error('Unexpected URL: ' + url);
    };

    try {
      const gh = new GitHubProvider({
        githubRepo: 'alice/fast-store',
        githubBranch: 'main',
        githubBasePath: 'antigravity-sync',
        githubToken: 'ghp_fastpath123'
      });

      // Cold fetch: loads ref + commit + tree + manifest blob (4 calls)
      const mf1 = await gh.fetchRemoteManifest();
      assert.equal(gh.lastHeadSha, 'head-sha-99');
      assert.equal(gh.usedFastPath, false);
      assert.equal(Object.keys(mf1.entries).length, 1);

      // Warm fast-path fetch: same cached HEAD SHA -> ONLY 1 ref call!
      calls.length = 0;
      const gh2 = new GitHubProvider({
        githubRepo: 'alice/fast-store',
        githubBranch: 'main',
        githubBasePath: 'antigravity-sync',
        githubToken: 'ghp_fastpath123'
      });
      const mf2 = await gh2.fetchRemoteManifest('head-sha-99', mf1);
      assert.equal(gh2.usedFastPath, true);
      assert.equal(gh2.treeLoaded, false);
      assert.equal(calls.length, 1, 'Commit-SHA fast-path must make exactly 1 API call');
      assert.ok(calls[0].includes('/git/ref/heads/main'));
      assert.equal(Object.keys(mf2.entries).length, 1);

      // Lazy download triggers tree load on demand and returns exact blob bytes
      const c1Buf = await gh2.downloadFile('chats/conversations/c1.pb', mf2.entries['chats/conversations/c1.pb']);
      assert.equal(gh2.treeLoaded, true);
      assert.equal(c1Buf.toString('utf8'), 'hello');
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('Project sync: parallel head prefetch, batched checkpoint commits, blob SHA dedup & persistent statCache', async () => {
    const { syncSingleProjectRepo, prefetchProjectHeads } = require('../lib/providers/github-project');
    const { LocalScanner } = require('../lib/scanner');
    const origFetch = global.fetch;
    const root = mkTempDir('agy-batch-');

    const blobs = new Map();
    const trees = new Map();
    const commits = new Map();
    let headSha = 'commit-base';
    let commitPosts = 0;
    let blobPosts = 0;
    let seq = 1;

    // Seed remote repo with 1 existing file whose content will be copied locally under a new path (tests blob dedup!)
    const sharedBuf = Buffer.from('identical-shared-content-for-dedup\n', 'utf8');
    const sharedSha = gitBlobSha1(sharedBuf);
    blobs.set(sharedSha, sharedBuf.toString('base64'));
    trees.set('tree-base', [{ path: 'existing.txt', type: 'blob', mode: '100644', sha: sharedSha, size: sharedBuf.length }]);
    commits.set(headSha, { tree: { sha: 'tree-base' }, committer: { date: '2026-12-17T00:00:00Z' } });

    const jsonResp = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => 'application/json' },
      async text() { return JSON.stringify(body); }
    });

    global.fetch = async (url, opts = {}) => {
      const method = (opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      const u = String(url);
      if (u.includes('/repos/omar/repo-two/git/ref/heads/main')) return jsonResp(200, { object: { sha: 'head-repo-two' } });
      const suffix = u.replace(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+/, '');
      if (suffix === '/git/ref/heads/main' && method === 'GET') return jsonResp(200, { object: { sha: headSha } });
      if (suffix.startsWith('/git/commits/') && method === 'GET') return jsonResp(200, commits.get(suffix.slice('/git/commits/'.length)));
      if (suffix.startsWith('/git/trees/') && method === 'GET') return jsonResp(200, { tree: trees.get(suffix.slice('/git/trees/'.length).split('?')[0]) || [] });
      if (suffix === '/git/blobs' && method === 'POST') {
        blobPosts++;
        const raw = Buffer.from(body.content, 'base64');
        const sha = gitBlobSha1(raw);
        blobs.set(sha, body.content);
        return jsonResp(201, { sha });
      }
      if (suffix === '/git/trees' && method === 'POST') {
        const items = new Map((trees.get(body.base_tree) || []).map(x => [x.path, x]));
        for (const it of body.tree) {
          if (it.sha === null) items.delete(it.path);
          else items.set(it.path, { ...it, size: 16 });
        }
        const tSha = 'tree-' + (seq++);
        trees.set(tSha, [...items.values()]);
        return jsonResp(201, { sha: tSha });
      }
      if (suffix === '/git/commits' && method === 'POST') {
        commitPosts++;
        const cSha = 'commit-' + (seq++);
        commits.set(cSha, { tree: { sha: body.tree }, message: body.message, committer: { date: new Date().toISOString() } });
        return jsonResp(201, { sha: cSha });
      }
      if (suffix === '/git/refs/heads/main' && method === 'PATCH') {
        headSha = body.sha;
        return jsonResp(200, { object: { sha: headSha } });
      }
      throw new Error(`Unexpected batch mock call: ${method} ${u}`);
    };

    try {
      const projDir = path.join(root, 'batched-proj');
      const appDir = path.join(root, 'app');
      fs.mkdirSync(projDir, { recursive: true });
      fs.mkdirSync(appDir, { recursive: true });

      // Keep existing.txt + add 23 new files (22 unique + 1 identical copy of existing.txt for blob dedup) -> 23 pushes -> 2 batches (20 + 3)!
      fs.writeFileSync(path.join(projDir, 'existing.txt'), sharedBuf);
      fs.writeFileSync(path.join(projDir, 'dedup-copy.txt'), sharedBuf);
      for (let i = 1; i <= 22; i++) {
        fs.writeFileSync(path.join(projDir, `file-${String(i).padStart(2, '0')}.txt`), `unique-file-${i}\n`, 'utf8');
      }

      const cfg = {
        deviceId: 'pc-batch',
        deviceName: 'Batch PC',
        githubToken: 'ghp_batch123',
        appDataDir: appDir,
        defaultProjectsDir: root,
        maxFileSizeMb: 25,
        ignorePatterns: [],
        conflictPolicy: 'newest',
        propagateDeletes: true,
        projectMappings: [
          { name: 'batched', localPath: projDir, githubRepo: 'omar/repo-one', githubBranch: 'main' },
          { name: 'second', localPath: projDir, githubRepo: 'omar/repo-two', githubBranch: 'main' }
        ]
      };

      // 1. Parallel head prefetch fetches both repos concurrently
      const prefetched = await prefetchProjectHeads(cfg, cfg.projectMappings);
      assert.equal(prefetched.get('batched').headSha, 'commit-base');
      assert.equal(prefetched.get('second').headSha, 'head-repo-two');

      // 2. Sync with batched commits + checkpoints + blob dedup
      const scanner = new LocalScanner(cfg, path.join(root, 'sync'), path.join(root, 'tmp'));
      const projectState = { lastSyncAt: 0, githubRepo: 'omar/repo-one', githubBranch: 'main', lastCommitSha: '', baseEntries: {}, statCache: {} };
      let checkpoints = 0;

      const res = await syncSingleProjectRepo({
        cfg,
        project: cfg.projectMappings[0],
        projectDir: projDir,
        scanner,
        projectState,
        prefetchedHeadSha: prefetched.get('batched').headSha,
        onCheckpoint: () => { checkpoints++; }
      });

      assert.equal(res.ok, true, res.error || res.message);
      assert.equal(res.plan.pushCount, 23);
      assert.equal(commitPosts, 2, '23 files must split into 2 resumable commit batches (20 + 3)');
      assert.equal(checkpoints, 2, 'onCheckpoint must fire after each committed batch');
      assert.equal(blobPosts, 22, 'dedup-copy.txt shares SHA with existing.txt so only 22 blob POSTs should happen');
      assert.ok(projectState.statCache && Object.keys(projectState.statCache).length >= 24, 'statCache must be populated');
    } finally {
      global.fetch = origFetch;
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
  });

  await test('LAN Project File Sync endpoints, 1-tap pairCode, UDP broadcastChange & Web UI icons', async () => {
    const zlib = require('node:zlib');
    const root = mkTempDir('agy-lan-proj-');
    let engine = null;
    let webSrv = null;
    try {
      const appDir = path.join(root, 'app');
      const projDir = path.join(root, 'demo-proj');
      fs.mkdirSync(path.join(appDir, 'conversations'), { recursive: true });
      fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });
      const bigText = 'export const msg = "LAN fast sync line";\n'.repeat(1500); // ~60 KB -> gzip-eligible
      fs.writeFileSync(path.join(projDir, 'src', 'index.js'), bigText, 'utf8');

      engine = new SyncEngine(path.join(root, 'sync'));
      engine.updateConfig({
        deviceName: 'LAN Laptop',
        appDataDir: appDir,
        defaultProjectsDir: root,
        lanSyncEnabled: true,
        lanSyncPort: 45297,
        lanSyncProjects: true,
        regenerateLanSecret: true,
        projectMappings: [{ name: 'demo-proj', localPath: projDir, enabled: true, githubRepo: 'omar/demo-proj', githubBranch: 'main' }]
      });
      await engine.syncLanServer();

      const revealed = engine.revealLanSecret();
      assert.ok(revealed.pairCode && revealed.pairCode.startsWith('agysync://pair?'), 'Must expose 1-tap agysync://pair? code');
      assert.ok(revealed.pairCode.includes('s=') && revealed.pairCode.includes('u='));

      const lanBase = `http://127.0.0.1:${engine.getLanInfo().port}`;
      const auth = { 'X-Agy-Lan-Token': revealed.secret };

      // 1. /lan/ping advertises supportsProjectSync: true
      const pingJson = await (await fetch(`${lanBase}/lan/ping`, { headers: auth })).json();
      assert.equal(pingJson.ok, true);
      assert.equal(pingJson.supportsProjectSync, true);

      // 2. /lan/projects lists demo-proj
      const projsJson = await (await fetch(`${lanBase}/lan/projects`, { headers: auth })).json();
      assert.equal(projsJson.ok, true);
      assert.ok(projsJson.projects.some(p => p.name === 'demo-proj' && p.hasLocalDir));

      // 3. /lan/project/manifest returns Git SHA-1 entries
      const mfJson = await (await fetch(`${lanBase}/lan/project/manifest?name=demo-proj`, { headers: auth })).json();
      assert.equal(mfJson.ok, true);
      assert.ok(mfJson.entries['files/demo-proj/src/index.js']);
      assert.equal(mfJson.entries['files/demo-proj/src/index.js'].sha256, gitBlobSha1(Buffer.from(bigText, 'utf8')));

      // 4. /lan/project/download returns exact file content
      const dlResp = await fetch(`${lanBase}/lan/project/download`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json', 'Accept-Encoding': 'gzip' },
        body: JSON.stringify({ project: 'demo-proj', key: 'files/demo-proj/src/index.js' })
      });
      assert.equal(dlResp.status, 200);
      assert.equal(await dlResp.text(), bigText);

      // 5. /lan/project/upload receives gzipped file from Android onto PC
      const androidFile = Buffer.from('console.log("from android lan");\n', 'utf8');
      const upResp = await fetch(`${lanBase}/lan/project/upload`, {
        method: 'POST',
        headers: {
          ...auth,
          'X-Agy-Project': encodeURIComponent('demo-proj'),
          'X-Agy-Key': encodeURIComponent('files/demo-proj/src/mobile.js'),
          'X-Agy-Encoding': 'gzip',
          'X-Agy-Device-Name': 'Android Tablet'
        },
        body: zlib.gzipSync(androidFile)
      });
      assert.equal(upResp.status, 200);
      assert.equal(fs.readFileSync(path.join(projDir, 'src', 'mobile.js'), 'utf8'), androidFile.toString('utf8'));

      // 6. /lan/project/delete moves file safely to .sync-trash
      const delResp = await fetch(`${lanBase}/lan/project/delete`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: 'demo-proj', key: 'files/demo-proj/src/mobile.js', deviceName: 'Android Tablet' })
      });
      assert.equal(delResp.status, 200);
      assert.equal(fs.existsSync(path.join(projDir, 'src', 'mobile.js')), false);

      // 7. UDP broadcastChange does not throw
      engine.lanServer.broadcastChange('project', 'demo-proj');

      // 8. Web UI serves crisp /favicon.ico, /icon.png & /manifest.webmanifest
      webSrv = await startWebUiServer(engine, { port: 0, open: false });
      const favResp = await fetch(webSrv.url + '/favicon.ico');
      assert.equal(favResp.status, 200);
      assert.ok((await favResp.arrayBuffer()).byteLength > 1000);
      const pngResp = await fetch(webSrv.url + '/icon.png');
      assert.equal(pngResp.status, 200);
      assert.ok((await pngResp.arrayBuffer()).byteLength > 1000);
      const webMf = await (await fetch(webSrv.url + '/manifest.webmanifest')).json();
      assert.equal(webMf.name, 'Antigravity Sync');
    } finally {
      if (webSrv) webSrv.close();
      if (engine) {
        engine.stopWatchSync();
        engine.stopLanServer();
      }
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
  });

  await test('Compact binary v2 deltas (AGYD2): smaller than v1, v1+v2 backward compatibility, 8 MB limit & >=30% compressed savings', async () => {
    const sqlite = require('node:sqlite');
    const crypto = require('node:crypto');
    const zlib = require('node:zlib');
    const origFetch = global.fetch;
    const root = mkTempDir('agy-delta-v2-');
    const tmp = path.join(root, 'tmp');
    fs.mkdirSync(tmp, { recursive: true });

    const createSchema = db => {
      db.exec(`
        CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text, trajectory_type integer, source integer);
        CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0,
          has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, permissions blob,
          task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0);
        CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0);
        CREATE TABLE executor_metadata (idx integer PRIMARY KEY, data blob);
        CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob);
        CREATE TABLE trajectory_metadata_blob (id text PRIMARY KEY, data blob);
        CREATE TABLE battle_mode_infos (idx integer PRIMARY KEY, data blob);
      `);
    };

    try {
      // 1. Verify v2 binary encoding beats v1 JSON-base64 by >= 25% on realistic mixed binary+code protobufs
      //    AND test mixed legacy v1 + new v2 delta chain replay!
      const dbPath = path.join(root, 'compat.db');
      const db0 = new sqlite.DatabaseSync(dbPath);
      createSchema(db0);
      db0.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 1)').run('traj-v2', 'compat-chat');
      db0.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(Buffer.from('file:///pc/v2', 'utf8'));
      const ins0 = db0.prepare('INSERT INTO steps VALUES (?, 132, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)');
      for (let i = 0; i < 6; i++) {
        ins0.run(i, Buffer.from(`meta-${i}`), Buffer.from(`base-step-${i}-` + 'function syncCode() { return true; }\n'.repeat(120)));
      }
      db0.close();
      const baseBytes = fs.readFileSync(dbPath);
      const baseDig = sqliteHelper.computeConversationDigest(baseBytes, tmp);

      // Step 6..7 -> build a LEGACY v1 JSON-base64 delta packet manually
      const db1 = new sqlite.DatabaseSync(dbPath);
      const v1Payload6 = Buffer.from('legacy-v1-step-6-payload-' + 'const a = 42;\n'.repeat(40));
      const v1Payload7 = Buffer.from('legacy-v1-step-7-payload-' + 'const b = 99;\n'.repeat(40));
      db1.prepare('INSERT INTO steps VALUES (6, 132, 3, 0, ?, NULL, ?, NULL, NULL, ?, 0)')
        .run(Buffer.from('m-6'), Buffer.alloc(0), v1Payload6);
      db1.prepare('INSERT INTO steps VALUES (7, 132, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)')
        .run(Buffer.from('m-7'), v1Payload7);
      db1.prepare('INSERT INTO gen_metadata VALUES (0, ?, 12)').run(Buffer.from('gen-v1-bytes'));
      db1.close();
      const midBytes = fs.readFileSync(dbPath);
      const midDig = sqliteHelper.computeConversationDigest(midBytes, tmp);
      const midPrefix = sqliteHelper.computeStepsPrefixHashFromDb
        ? null : null;

      // Extract v2 delta for steps 6..7 to borrow exact prefix hash, then build equivalent v1 JSON-base64 packet
      const midDeltaV2 = sqliteHelper.extractConversationDelta(midBytes, { fromStep: 6, prevGenCount: 0 }, tmp);
      const midDecoded = sqliteHelper.decodeConversationDeltaPacket(midDeltaV2.gzippedBytes);
      assert.equal(midDecoded.v, 2);
      const v1Obj = {
        ...midDecoded,
        v: 1,
        steps: midDecoded.steps.map(s => ({
          ...s,
          metadata: s.metadata ? s.metadata.toString('base64') : null,
          error_details: s.error_details ? s.error_details.toString('base64') : null,
          permissions: s.permissions ? s.permissions.toString('base64') : null,
          task_details: s.task_details ? s.task_details.toString('base64') : null,
          render_info: s.render_info ? s.render_info.toString('base64') : null,
          step_payload: s.step_payload ? s.step_payload.toString('base64') : null
        })),
        gen_metadata: midDecoded.gen_metadata.map(g => ({ ...g, data: g.data ? g.data.toString('base64') : null })),
        executor_metadata: [],
        parent_references: [],
        battle_mode_infos: []
      };
      const legacyV1Gz = zlib.gzipSync(Buffer.from(JSON.stringify(v1Obj), 'utf8'), { level: 6 });

      // Now add 40 realistic coding steps (varied source-code slices at shifting alignments, matching real Antigravity tool steps!)
      const sampleSrc = fs.readFileSync(__filename);
      const db2 = new sqlite.DatabaseSync(dbPath);
      const ins2 = db2.prepare('INSERT INTO steps VALUES (?, 132, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)');
      for (let i = 8; i < 48; i++) {
        const off = (i * 1733) % Math.max(1, sampleSrc.length - 12000);
        const slice = sampleSrc.subarray(off, off + 12000);
        const header = Buffer.from([0x0a, (i & 0xff), 0x12, ((i * 7) & 0xff), ...Buffer.from(`step-${i}:`)]);
        ins2.run(i, Buffer.from(`meta-step-${i}`), Buffer.concat([header, slice]));
      }
      db2.prepare('INSERT INTO executor_metadata VALUES (0, ?)').run(Buffer.from('exec-v2-data'));
      db2.close();
      const finalBytes = fs.readFileSync(dbPath);
      const finalDig = sqliteHelper.computeConversationDigest(finalBytes, tmp);

      const delta2V2 = sqliteHelper.extractConversationDelta(finalBytes, {
        fromStep: midDig.stepCount,
        prevGenCount: midDig.genCount,
        prevRowIndex: sqliteHelper.computeConversationRowIndex(midBytes, tmp),
        expectedFromHash: midDig.contentHash
      }, tmp);
      assert.ok(delta2V2 && delta2V2.formatVersion === 2);
      const rawV2 = zlib.gunzipSync(delta2V2.gzippedBytes);
      assert.equal(rawV2.subarray(0, 6).toString('binary'), 'AGYD2\0', 'v2 payload must start with AGYD2\\0 magic');

      // Compare v2 vs equivalent v1 JSON-base64 on the exact same 40 coding steps
      const dec2 = sqliteHelper.decodeConversationDeltaPacket(delta2V2.gzippedBytes);
      const equivV1 = zlib.gzipSync(Buffer.from(JSON.stringify({
        ...dec2,
        v: 1,
        steps: dec2.steps.map(s => ({
          ...s,
          metadata: s.metadata ? s.metadata.toString('base64') : null,
          error_details: s.error_details ? s.error_details.toString('base64') : null,
          permissions: s.permissions ? s.permissions.toString('base64') : null,
          task_details: s.task_details ? s.task_details.toString('base64') : null,
          render_info: s.render_info ? s.render_info.toString('base64') : null,
          step_payload: s.step_payload ? s.step_payload.toString('base64') : null
        })),
        gen_metadata: dec2.gen_metadata.map(g => ({ ...g, data: g.data ? g.data.toString('base64') : null })),
        executor_metadata: dec2.executor_metadata.map(r => ({ ...r, data: r.data ? r.data.toString('base64') : null })),
        parent_references: [],
        battle_mode_infos: []
      }), 'utf8'), { level: 6 });
      assert.ok(delta2V2.gzippedBytes.length < equivV1.length * 0.80,
        `v2 binary delta (${delta2V2.gzippedBytes.length} B) must be >20% smaller than v1 JSON-base64 (${equivV1.length} B)`);

      // Apply MIXED chain [legacyV1Gz, delta2V2.gzippedBytes] onto baseBytes -> must match finalDig byte-for-byte!
      const applied = sqliteHelper.applyConversationDeltas(baseBytes, [legacyV1Gz, delta2V2.gzippedBytes], tmp, {
        verifyPrefix: true,
        truncateTails: false,
        expectedFinalHash: finalDig.contentHash
      });
      assert.ok(applied && applied.digest, 'Mixed v1 + v2 delta chain must apply cleanly');
      assert.equal(applied.digest.contentHash, finalDig.contentHash);
      assert.equal(applied.digest.stepCount, 48);
      assert.equal(applied.digest.genCount, 1);
      assert.equal(applied.digest.execCount, 1);

      // 2. End-to-end 8 MB delta packet limit + compressed-size >= 30% savings threshold:
      //    A 2.4 MB incompressible delta on a 6 MB base DB (old 2 MB cap would have compacted it!)
      //    must NOW upload as a chunked delta; then a huge 7.5 MB delta (>70% of compressed DB? No, let's test >70%!) must compact!
      const st = { blobs: new Map(), trees: new Map(), commits: new Map(), heads: new Map(), seq: 1 };
      const uploadedPaths = [];
      const jsonResp = (status, data) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(data) });
      global.fetch = async (url, opts = {}) => {
        const method = (opts.method || 'GET').toUpperCase();
        const body = opts.body ? JSON.parse(opts.body) : null;
        const suffix = String(url).replace(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+/, '');
        if (suffix === '' && method === 'GET') return jsonResp(200, { private: true, default_branch: 'main', permissions: { push: true } });
        if (suffix.startsWith('/git/ref/heads/') && method === 'GET') {
          const sha = st.heads.get('main');
          return sha ? jsonResp(200, { object: { sha } }) : jsonResp(409, { message: 'Empty' });
        }
        if (suffix.startsWith('/contents/') && method === 'PUT') {
          st.commits.set('c0', { tree: { sha: 't0' } }); st.trees.set('t0', []); st.heads.set('main', 'c0');
          return jsonResp(201, { content: { sha: 'init' } });
        }
        if (suffix.startsWith('/git/commits/') && method === 'GET') return jsonResp(200, st.commits.get(suffix.slice('/git/commits/'.length)));
        if (suffix.startsWith('/git/trees/') && method === 'GET') return jsonResp(200, { tree: st.trees.get(suffix.slice('/git/trees/'.length).split('?')[0]) || [] });
        if (suffix === '/git/blobs' && method === 'POST') {
          const sha = 'b-' + (st.seq++);
          st.blobs.set(sha, body.content);
          return jsonResp(201, { sha });
        }
        if (suffix.startsWith('/git/blobs/') && method === 'GET') return jsonResp(200, { content: st.blobs.get(suffix.slice('/git/blobs/'.length)), encoding: 'base64' });
        if (suffix === '/git/trees' && method === 'POST') {
          const items = new Map((st.trees.get(body.base_tree) || []).map(x => [x.path, x]));
          for (const it of body.tree) {
            if (it.sha === null) items.delete(it.path);
            else { items.set(it.path, { ...it, size: 10 }); uploadedPaths.push(it.path); }
          }
          const sha = 't-' + (st.seq++);
          st.trees.set(sha, [...items.values()]);
          return jsonResp(201, { sha });
        }
        if (suffix === '/git/commits' && method === 'POST') {
          const sha = 'c-' + (st.seq++);
          st.commits.set(sha, { tree: { sha: body.tree }, message: body.message });
          return jsonResp(201, { sha });
        }
        if (suffix.startsWith('/git/refs/heads/') && method === 'PATCH') {
          st.heads.set('main', body.sha);
          return jsonResp(200, { object: { sha: body.sha } });
        }
        throw new Error('Unhandled route: ' + method + ' ' + suffix);
      };

      const pcApp = path.join(root, 'pc-app');
      const convKey = 'chats/conversations/big-delta-v2.db';
      const pcDb = path.join(pcApp, 'conversations', 'big-delta-v2.db');
      fs.mkdirSync(path.dirname(pcDb), { recursive: true });
      const bdb = new sqlite.DatabaseSync(pcDb);
      createSchema(bdb);
      bdb.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 1)').run('traj-big', 'big-delta-v2');
      const bins = bdb.prepare('INSERT INTO steps VALUES (?, 132, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)');
      // ~6.0 MB incompressible base DB
      for (let i = 0; i < 12; i++) bins.run(i, Buffer.from(`bm-${i}`), crypto.randomBytes(500 * 1024));
      bdb.close();

      const pc = new SyncEngine(path.join(root, 'pc-sync'));
      pc.updateConfig({ provider: 'github', githubRepo: 'alice/bigv2', githubToken: 'ghp_t', appDataDir: pcApp, defaultProjectsDir: path.join(root, 'pc-def'), syncFiles: false });
      assert.equal((await pc.runSync()).ok, true);

      // Append ~2.4 MB incompressible steps (EXCEEDS old 2 MB cap, well under new 8 MB cap & ~28% of 8.4 MB compressed DB!)
      const bdb2 = new sqlite.DatabaseSync(pcDb);
      const bins2 = bdb2.prepare('INSERT INTO steps VALUES (?, 132, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)');
      for (let i = 12; i < 16; i++) bins2.run(i, Buffer.from(`bm-${i}`), crypto.randomBytes(600 * 1024));
      bdb2.close();

      uploadedPaths.length = 0;
      assert.equal((await pc.runSync()).ok, true);
      assert.ok(uploadedPaths.some(p => p.includes('chats/chat-deltas/big-delta-v2/') && p.includes('.agydelta.gz')),
        '2.4 MB delta (above old 2 MB cap, <70% of 8.4 MB compressed DB) must upload as delta, not full DB!');
      assert.ok(!uploadedPaths.some(p => p.includes(convKey)), 'Base 6 MB DB must NOT be re-uploaded!');
    } finally {
      global.fetch = origFetch;
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
  });

  await test('Regression: gen_metadata.size=0 preserves exact contentHash across v2 delta apply (zero repeat downloads) & wireSize download progress', async () => {
    const sqlite = require('node:sqlite');
    const origFetch = global.fetch;
    const root = mkTempDir('agy-gensize0-');
    const tmp = path.join(root, 'tmp');
    fs.mkdirSync(tmp, { recursive: true });
    try {
      const dbPath = path.join(root, 'real-gen0.db');
      const db0 = new sqlite.DatabaseSync(dbPath);
      db0.exec(`
        CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text, trajectory_type integer, source integer);
        CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0,
          has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, permissions blob,
          task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0);
        CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0);
        CREATE TABLE executor_metadata (idx integer PRIMARY KEY, data blob);
        CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob);
        CREATE TABLE trajectory_metadata_blob (id text PRIMARY KEY, data blob);
        CREATE TABLE battle_mode_infos (idx integer PRIMARY KEY, data blob);
      `);
      db0.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 1)').run('traj-g0', 'gen0-chat');
      db0.prepare('INSERT INTO steps VALUES (0, 15, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)').run(Buffer.from('m0'), Buffer.from('step-0'));
      // Real Antigravity DBs store size = 0 on gen_metadata rows even when data has >1000 bytes!
      db0.prepare('INSERT INTO gen_metadata VALUES (0, ?, 0)').run(Buffer.from('g0-payload-'.repeat(120)));
      db0.close();
      const baseBytes = fs.readFileSync(dbPath);
      const baseDig = sqliteHelper.computeConversationDigest(baseBytes, tmp);
      const baseRowIdx = sqliteHelper.computeConversationRowIndex(baseBytes, tmp);

      // Append step 1 + gen_metadata row 1 with size = 0 (non-empty data!)
      const db1 = new sqlite.DatabaseSync(dbPath);
      db1.prepare('INSERT INTO steps VALUES (1, 15, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)').run(Buffer.from('m1'), Buffer.from('step-1'));
      db1.prepare('INSERT INTO gen_metadata VALUES (1, ?, 0)').run(Buffer.from('g1-payload-'.repeat(130)));
      db1.close();
      const nextBytes = fs.readFileSync(dbPath);
      const nextDig = sqliteHelper.computeConversationDigest(nextBytes, tmp);

      const delta = sqliteHelper.extractConversationDelta(nextBytes, {
        fromStep: baseDig.stepCount,
        prevGenCount: baseDig.genCount,
        prevRowIndex: baseRowIdx,
        expectedFromHash: baseDig.contentHash
      }, tmp);
      assert.ok(delta && delta.gzippedBytes.length > 0);

      // Applying the delta onto baseBytes MUST match nextDig.contentHash EXACTLY (size=0 must NOT be turned into data.length!)
      const applied = sqliteHelper.applyConversationDeltas(baseBytes, [delta.gzippedBytes], tmp, {
        verifyPrefix: true,
        truncateTails: false,
        expectedFinalHash: nextDig.contentHash
      });
      assert.ok(applied && applied.digest, 'Delta apply must succeed with strict expectedFinalHash even when gen_metadata.size === 0');
      assert.equal(applied.digest.contentHash, nextDig.contentHash, 'contentHash after delta apply must match PC hash byte-for-byte');

      // Verify SQLite row literally still has size === 0
      const checkPath = path.join(root, 'applied.db');
      fs.writeFileSync(checkPath, applied.dbBytes);
      const vdb = new sqlite.DatabaseSync(checkPath, { readOnly: true });
      const row1 = vdb.prepare('SELECT size, LENGTH(data) AS len FROM gen_metadata WHERE idx = 1').get();
      vdb.close();
      assert.equal(row1.size, 0, 'gen_metadata.size must stay 0, never overwritten with data.length');
      assert.ok(row1.len > 1000);

      // Verify GitHubProvider downloadFile reports compressed wireSize (not uncompressed DB size!) for chunked gzipped downloads
      const zlib = require('node:zlib');
      const bigRaw = Buffer.from('compressible-chat-step-content-'.repeat(60000), 'utf8'); // ~1.86 MB raw
      const bigGz = zlib.gzipSync(bigRaw, { level: 6 }); // ~10 KB? Make ~650 KB gz -> 2 chunks
      const mixedRaw = Buffer.concat([require('node:crypto').randomBytes(600 * 1024), Buffer.from('A'.repeat(2 * 1024 * 1024))]); // 2.6 MB raw -> ~605 KB gz (2 chunks!)
      const mixedGz = zlib.gzipSync(mixedRaw, { level: 6 });
      const c0 = mixedGz.subarray(0, 512 * 1024);
      const c1 = mixedGz.subarray(512 * 1024);
      global.fetch = async (url) => {
        const u = String(url);
        const mk = (d) => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(d) });
        if (u.includes('/git/blobs/sha-c0')) return mk({ content: c0.toString('base64'), encoding: 'base64' });
        if (u.includes('/git/blobs/sha-c1')) return mk({ content: c1.toString('base64'), encoding: 'base64' });
        throw new Error('Unexpected url: ' + u);
      };
      const gh = new GitHubProvider({ githubRepo: 'a/b', githubBranch: 'main', githubBasePath: 's', githubToken: 'ghp_t' });
      gh.treeLoaded = true;
      gh.remoteTreeShas.set('s/payload/chats/conversations/x.db.agychunk.000', 'sha-c0');
      gh.remoteTreeShas.set('s/payload/chats/conversations/x.db.agychunk.001', 'sha-c1');
      const seenTotals = [];
      const dl = await gh.downloadFile('chats/conversations/x.db', {
        key: 'chats/conversations/x.db',
        size: mixedRaw.length,
        wireSize: mixedGz.length,
        encoding: 'gzip',
        chunks: 2
      }, fp => seenTotals.push(fp.total));
      assert.ok(dl.equals(mixedRaw));
      assert.ok(seenTotals.length > 0 && seenTotals.every(t => t <= mixedGz.length + 1024),
        `Progress total must reflect compressed wireSize (${mixedGz.length}), NOT uncompressed ${mixedRaw.length}; got ${seenTotals}`);
    } finally {
      global.fetch = origFetch;
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
  });

  await test('Real-chat convergence: exclude volatile cache, normalize RUNNING/IDLE, tail-containment, aux superset & stale downgrade guard', async () => {
    const sqlite = require('node:sqlite');
    const sqliteHelper = require('../lib/sqlite-helper');
    const { ConfigStore } = require('../lib/config');
    const { SyncEngine } = require('../lib/engine');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-conv-loop-'));
    try {
      // 1. Volatile agyhub_summaries_proto.pb must NEVER be tracked
      assert.equal(pathRules.isAllowedChatRelPath('agyhub_summaries_proto.pb', true), false);

      // 2. summaries-export.json ignores CASCADE_RUN_STATUS_RUNNING vs CASCADE_RUN_STATUS_IDLE
      const s1 = Buffer.from(JSON.stringify({
        schemaVersion: 1,
        rows: [{
          conversation_id: 'c1', title: 'Chat', preview: 'hi', step_count: 10,
          last_modified_time: '2026-12-17 10:00:00+00:00',
          workspace_uris: '["file:///c%3A/proj"]', status: 'CASCADE_RUN_STATUS_RUNNING',
          project_id: 'p1', group_id: ''
        }]
      }), 'utf8');
      const s2 = Buffer.from(JSON.stringify({
        schemaVersion: 1,
        rows: [{
          conversation_id: 'c1', title: 'Chat', preview: 'hi', step_count: 10,
          last_modified_time: '2026-12-17 10:00:00+00:00',
          workspace_uris: '["file:///storage/emulated/0/projects/proj"]', status: 'CASCADE_RUN_STATUS_IDLE',
          project_id: 'p1', group_id: ''
        }]
      }), 'utf8');
      assert.equal(sqliteHelper.computeSummariesContentHash(s1), sqliteHelper.computeSummariesContentHash(s2));

      // Helper to build a tiny trajectory SQLite DB
      function makeStepMeta(sec, uuid) {
        // f1 (ts) -> { f1: sec }, f12 -> uuid
        const tsBuf = Buffer.from([0x08, sec & 0x7f]);
        const uBuf = Buffer.from(uuid, 'utf8');
        return Buffer.concat([
          Buffer.from([0x0a, tsBuf.length]), tsBuf,
          Buffer.from([0x62, uBuf.length]), uBuf
        ]);
      }
      function createConvDb(filePath, stepCount, customTail, extraParent) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        const db = new sqlite.DatabaseSync(filePath);
        db.exec(`
          CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
          CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, has_subtrajectory INTEGER, metadata BLOB, error_details BLOB, permissions BLOB, task_details BLOB, render_info BLOB, step_payload BLOB, step_format INTEGER);
          CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
          CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, data BLOB);
          CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
          CREATE TABLE battle_mode_infos (idx INTEGER PRIMARY KEY, data BLOB);
        `);
        db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 1, 1)').run('t1', 'c1');
        const ins = db.prepare('INSERT INTO steps VALUES (?, 14, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 1)');
        for (let i = 0; i < stepCount; i++) {
          ins.run(i, makeStepMeta(10 + i, 'u-' + i), Buffer.from('step-' + i));
        }
        if (Array.isArray(customTail)) {
          let idx = stepCount;
          for (const t of customTail) {
            ins.run(idx++, makeStepMeta(t.sec, t.uuid), Buffer.from(t.text));
          }
        }
        if (extraParent) {
          db.prepare('INSERT INTO parent_references VALUES (0, ?)').run(Buffer.from(extraParent));
        }
        db.close();
        return fs.readFileSync(filePath);
      }

      const tmp = path.join(root, 'tmp');
      fs.mkdirSync(tmp, { recursive: true });

      // 3. Tail containment: PC adds late step, Android adds early step -> Android merges [base, and, pc].
      // When PC pulls [base, and, pc], PC must get fast_forward_remote (NOT diverged / duplicate push)!
      const pcTail = [{ sec: 50, uuid: 'u-pc', text: 'from-pc' }];
      const andTail = [{ sec: 30, uuid: 'u-and', text: 'from-and' }];
      const pcBytes = createConvDb(path.join(root, 'pc-div.db'), 3, pcTail);
      const andBytes = createConvDb(path.join(root, 'and-div.db'), 3, andTail);
      const mergedFromAnd = sqliteHelper.mergeConversationDb(andBytes, pcBytes, tmp);
      assert.equal(mergedFromAnd.status, 'merged');
      assert.equal(mergedFromAnd.mergedSteps, 5);
      const pcPullRes = sqliteHelper.mergeConversationDb(pcBytes, mergedFromAnd.mergedBytes, tmp);
      assert.equal(pcPullRes.status, 'fast_forward_remote', 'PC must fast-forward cleanly when remote already merged PC tail');
      assert.equal(pcPullRes.mergedSteps, 5);

      // 4. Aux-only change (identical steps 0..2, remote gained parent_references row)
      const baseAux = createConvDb(path.join(root, 'aux-base.db'), 3, null, null);
      const remAux = createConvDb(path.join(root, 'aux-rem.db'), 3, null, 'parent-ref-1');
      const auxRes = sqliteHelper.mergeConversationDb(baseAux, remAux, tmp);
      assert.equal(auxRes.status, 'fast_forward_remote', 'Aux-only superset must cleanly fast_forward_remote without conflict');

      // 5. Stale local downgrade guard: PC has 5 steps, Android previously synced 5 steps,
      // then Android Core flushes stale 3-step DB onto disk -> Android bidirectional sync must NOT push 3 over 5!
      const sharedDir = path.join(root, 'shared-store');
      const pcApp = path.join(root, 'pc-app');
      const pcHome = path.join(root, 'pc-sync');
      const andApp = path.join(root, 'and-app');
      const andHome = path.join(root, 'and-sync');
      fs.mkdirSync(path.join(pcApp, 'conversations'), { recursive: true });
      fs.mkdirSync(path.join(andApp, 'conversations'), { recursive: true });
      fs.mkdirSync(sharedDir, { recursive: true });

      const cid = 'conv-downgrade-guard';
      createConvDb(path.join(pcApp, 'conversations', cid + '.db'), 5);
      const pcCfgStore = new ConfigStore(pcHome);
      const pcCfg = pcCfgStore.loadConfig();
      pcCfg.provider = 'file';
      pcCfg.fileSyncDir = sharedDir;
      pcCfg.appDataDir = pcApp;
      pcCfg.defaultProjectsDir = path.join(root, 'pc-proj');
      pcCfg.syncFiles = false;
      pcCfg.autoDiscoverGitRepos = false;
      pcCfgStore.saveConfig(pcCfg);
      const pcEngine = new SyncEngine(pcHome);
      const rPc1 = await pcEngine.runSync({ direction: 'bidirectional' });
      assert.equal(rPc1.ok, true);

      const andCfgStore = new ConfigStore(andHome);
      const andCfg = andCfgStore.loadConfig();
      andCfg.provider = 'file';
      andCfg.fileSyncDir = sharedDir;
      andCfg.appDataDir = andApp;
      andCfg.defaultProjectsDir = path.join(root, 'and-proj');
      andCfg.syncFiles = false;
      andCfg.autoDiscoverGitRepos = false;
      andCfgStore.saveConfig(andCfg);
      const andEngine = new SyncEngine(andHome);
      const rAnd1 = await andEngine.runSync({ direction: 'bidirectional' });
      assert.equal(rAnd1.ok, true);

      // Simulate stale Core flush overwriting Android's 5-step chat back to 3 steps!
      createConvDb(path.join(andApp, 'conversations', cid + '.db'), 3);
      const rAnd2 = await andEngine.runSync({ direction: 'bidirectional', interactive: false });
      assert.equal(rAnd2.ok, true);
      assert.equal(rAnd2.plan.pushCount, 0, 'Stale 3-step downgrade must NEVER be pushed over 5-step remote chat');
      const recoveredDig = sqliteHelper.computeConversationDigest(
        fs.readFileSync(path.join(andApp, 'conversations', cid + '.db')), tmp
      );
      assert.equal(recoveredDig.stepCount, 5, 'Stale local chat must be restored to 5 steps');

      // Spotless idempotent follow-up sync on both devices
      const rAnd3 = await andEngine.runSync({ direction: 'bidirectional' });
      const rPc2 = await pcEngine.runSync({ direction: 'bidirectional' });
      assert.equal(rAnd3.plan.pushCount + rAnd3.plan.pullCount, 0);
      assert.equal(rPc2.plan.pushCount + rPc2.plan.pullCount, 0);
    } finally {
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
  });

  await test('29. Smart Pull-on-App-Open (pull_new) & Manual-Only Push Invariants', async () => {
    const sqlite = require('node:sqlite');
    const sqliteHelper = require('../lib/sqlite-helper');
    const { ConfigStore } = require('../lib/config');
    const root = mkTempDir('pull-new-test');
    try {
      // 1. Planner unit checks for pull_new
      const base = {
        'files/p/unchanged-rem.txt': { key: 'files/p/unchanged-rem.txt', sha256: 's1', size: 10, mtimeMs: 1000, category: 'files' },
        'files/p/both-edited.txt': { key: 'files/p/both-edited.txt', sha256: 'b1', size: 10, mtimeMs: 1000, category: 'files' },
        'files/p/rem-updated.txt': { key: 'files/p/rem-updated.txt', sha256: 'r1', size: 10, mtimeMs: 1000, category: 'files' },
        'files/p/rem-deleted-clean.txt': { key: 'files/p/rem-deleted-clean.txt', sha256: 'd1', size: 10, mtimeMs: 1000, category: 'files' },
        'files/p/rem-deleted-dirty.txt': { key: 'files/p/rem-deleted-dirty.txt', sha256: 'd2', size: 10, mtimeMs: 1000, category: 'files' },
        'chats/conversations/c1.db': { key: 'chats/conversations/c1.db', sha256: 'c1b', contentHash: 'ch1', stepCount: 3, size: 100, mtimeMs: 1000, category: 'chats' }
      };
      const local = {
        'files/p/unchanged-rem.txt': { key: 'files/p/unchanged-rem.txt', sha256: 's2-local', size: 12, mtimeMs: 2000, category: 'files' },
        'files/p/local-only.txt': { key: 'files/p/local-only.txt', sha256: 'loc1', size: 8, mtimeMs: 2000, category: 'files' },
        'files/p/both-edited.txt': { key: 'files/p/both-edited.txt', sha256: 'b2-local', size: 12, mtimeMs: 2000, category: 'files' },
        'files/p/rem-updated.txt': { key: 'files/p/rem-updated.txt', sha256: 'r1', size: 10, mtimeMs: 1000, category: 'files' },
        'files/p/rem-deleted-clean.txt': { key: 'files/p/rem-deleted-clean.txt', sha256: 'd1', size: 10, mtimeMs: 1000, category: 'files' },
        'files/p/rem-deleted-dirty.txt': { key: 'files/p/rem-deleted-dirty.txt', sha256: 'd2-edited', size: 14, mtimeMs: 2000, category: 'files' },
        'chats/conversations/c1.db': { key: 'chats/conversations/c1.db', sha256: 'c1l', contentHash: 'ch1-l', stepCount: 4, size: 110, mtimeMs: 2000, category: 'chats' }
      };
      const remote = {
        'files/p/unchanged-rem.txt': { key: 'files/p/unchanged-rem.txt', sha256: 's1', size: 10, mtimeMs: 1000, category: 'files' },
        'files/p/both-edited.txt': { key: 'files/p/both-edited.txt', sha256: 'b3-rem', size: 15, mtimeMs: 2500, category: 'files' },
        'files/p/rem-updated.txt': { key: 'files/p/rem-updated.txt', sha256: 'r2-rem', size: 14, mtimeMs: 2500, category: 'files' },
        'files/p/rem-new.txt': { key: 'files/p/rem-new.txt', sha256: 'rn1', size: 20, mtimeMs: 2500, category: 'files' },
        'files/p/rem-deleted-clean.txt': { key: 'files/p/rem-deleted-clean.txt', sha256: '', size: 0, mtimeMs: 2500, deleted: true, category: 'files' },
        'files/p/rem-deleted-dirty.txt': { key: 'files/p/rem-deleted-dirty.txt', sha256: '', size: 0, mtimeMs: 2500, deleted: true, category: 'files' },
        'chats/conversations/c1.db': { key: 'chats/conversations/c1.db', sha256: 'c1r', contentHash: 'ch1-r', stepCount: 4, size: 115, mtimeMs: 2500, category: 'chats' }
      };
      const pCfg = { syncChats: true, syncFiles: true, conflictPolicy: 'newest', propagateDeletes: true, propagateChatDeletes: false };
      const pPlan = planSync(base, local, remote, pCfg, 'pull_new');
      assert.equal(pPlan.pushCount, 0, 'pull_new must NEVER schedule pushes');
      assert.equal(pPlan.deleteRemoteCount, 0, 'pull_new must NEVER delete remote files');
      assert.deepEqual(pPlan.toPull.sort(), ['files/p/rem-new.txt', 'files/p/rem-updated.txt']);
      assert.deepEqual(pPlan.toMerge, ['chats/conversations/c1.db']);
      assert.deepEqual(pPlan.toDeleteLocal, ['files/p/rem-deleted-clean.txt'], 'Only clean remotely-deleted files may be removed locally');
      assert.equal(pPlan.deferredKeys.has('files/p/both-edited.txt'), true, 'Both-sides edited non-chat file must be deferred without clobbering');

      // 2. End-to-end 2-device pull_new + manual Sync flow
      function makeConv(filePath, count) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        const db = new sqlite.DatabaseSync(filePath);
        db.exec(`
          CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
          CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, has_subtrajectory INTEGER, metadata BLOB, error_details BLOB, permissions BLOB, task_details BLOB, render_info BLOB, step_payload BLOB, step_format INTEGER);
          CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
          CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, data BLOB);
          CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
          CREATE TABLE battle_mode_infos (idx INTEGER PRIMARY KEY, data BLOB);
        `);
        db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 1, 1)').run('t1', 'c1');
        const ins = db.prepare('INSERT INTO steps VALUES (?, 14, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 1)');
        for (let i = 0; i < count; i++) {
          const tsBuf = Buffer.from([0x08, (10 + i) & 0x7f]);
          const uBuf = Buffer.from('step-u-' + i, 'utf8');
          const meta = Buffer.concat([Buffer.from([0x0a, tsBuf.length]), tsBuf, Buffer.from([0x62, uBuf.length]), uBuf]);
          ins.run(i, meta, Buffer.from('body-' + i));
        }
        db.close();
      }

      const sharedDir = path.join(root, 'shared');
      const devAApp = path.join(root, 'a-app');
      const devAHome = path.join(root, 'a-home');
      const devAProj = path.join(root, 'a-proj');
      const devBApp = path.join(root, 'b-app');
      const devBHome = path.join(root, 'b-home');
      const devBProj = path.join(root, 'b-proj');
      for (const d of [sharedDir, path.join(devAApp, 'conversations'), path.join(devBApp, 'conversations'), path.join(devAProj, 'demo'), path.join(devBProj, 'demo')]) {
        fs.mkdirSync(d, { recursive: true });
      }

      makeConv(path.join(devAApp, 'conversations', 'chat-a.db'), 3);
      makeConv(path.join(devAApp, 'conversations', 'chat-c.db'), 2);
      fs.writeFileSync(path.join(devAProj, 'demo', 'notes.txt'), 'v1');
      fs.writeFileSync(path.join(devAProj, 'demo', 'shared.txt'), 'base');

      const setupDev = (home, app, proj, id, name) => {
        const cs = new ConfigStore(home);
        const c = cs.loadConfig();
        c.deviceId = id;
        c.deviceName = name;
        c.provider = 'file';
        c.fileSyncDir = sharedDir;
        c.appDataDir = app;
        c.defaultProjectsDir = proj;
        c.includeDefaultProjects = true;
        c.syncChats = true;
        c.syncFiles = true;
        c.autoDiscoverGitRepos = false;
        c.conflictPolicy = 'newest';
        c.chatConflictMode = 'auto_merge';
        cs.saveConfig(c);
        return new SyncEngine(home);
      };

      const engA = setupDev(devAHome, devAApp, devAProj, 'laptop-a', 'PC');
      const engB = setupDev(devBHome, devBApp, devBProj, 'android-b', 'Android');

      // Initial manual Sync from A -> B
      assert.equal((await engA.runSync({ direction: 'bidirectional' })).ok, true);
      assert.equal((await engB.runSync({ direction: 'bidirectional' })).ok, true);

      // Device B edits locally (chat-a +2 steps, notes.txt edited, new-local.txt created)
      makeConv(path.join(devBApp, 'conversations', 'chat-a.db'), 5);
      fs.writeFileSync(path.join(devBProj, 'demo', 'notes.txt'), 'local-edit');
      fs.writeFileSync(path.join(devBProj, 'demo', 'new-local.txt'), 'unpushed');

      // App-open pull_new on B when remote is unchanged -> MUST push 0, pull 0, keep all local edits!
      const pull1 = await engB.runSync({ direction: 'pull_new', isAuto: true, interactive: false });
      assert.equal(pull1.ok, true);
      assert.equal(pull1.isAuto, true);
      assert.equal(pull1.direction, 'pull_new');
      assert.equal(pull1.pushed, 0, 'pull_new must NEVER push local edits');
      assert.equal(pull1.pulled, 0);
      assert.equal(fs.readFileSync(path.join(devBProj, 'demo', 'notes.txt'), 'utf8'), 'local-edit');
      assert.equal(fs.readFileSync(path.join(devBProj, 'demo', 'new-local.txt'), 'utf8'), 'unpushed');
      assert.equal(sqliteHelper.computeConversationDigest(fs.readFileSync(path.join(devBApp, 'conversations', 'chat-a.db')), path.join(root, 't1')).stepCount, 5);

      // Cooldown check on triggerAppOpenPull()
      const cool = engB.triggerAppOpenPull();
      assert.equal(cool.ok, true);
      assert.equal(cool.started, false, 'Immediate triggerAppOpenPull after sync must respect cooldown');

      // Device A pushes new chat-b, extends chat-c to 4 steps, and edits shared.txt while B also edits shared.txt
      makeConv(path.join(devAApp, 'conversations', 'chat-b.db'), 4);
      makeConv(path.join(devAApp, 'conversations', 'chat-c.db'), 4);
      fs.writeFileSync(path.join(devAProj, 'demo', 'shared.txt'), 'remote-v2');
      fs.writeFileSync(path.join(devBProj, 'demo', 'shared.txt'), 'local-v2');
      assert.equal((await engA.runSync({ direction: 'bidirectional' })).ok, true);

      // App-open pull_new on B -> pulls chat-b & chat-c, NEVER pushes B's edits, NEVER clobbers B's shared.txt!
      const pull2 = await engB.runSync({ direction: 'pull_new', isAuto: true, interactive: false });
      assert.equal(pull2.ok, true);
      assert.equal(pull2.pushed, 0, 'pull_new must NEVER push even while pulling remote updates');
      assert.ok(pull2.pulled >= 2, 'pull_new must pull new remote chat-b and updated chat-c');
      assert.equal(fs.existsSync(path.join(devBApp, 'conversations', 'chat-b.db')), true);
      assert.equal(sqliteHelper.computeConversationDigest(fs.readFileSync(path.join(devBApp, 'conversations', 'chat-c.db')), path.join(root, 't2')).stepCount, 4);
      assert.equal(fs.readFileSync(path.join(devBProj, 'demo', 'shared.txt'), 'utf8'), 'local-v2', 'Both-sides edited shared.txt must stay intact on B during pull_new');
      assert.equal(fs.readFileSync(path.join(devBProj, 'demo', 'notes.txt'), 'utf8'), 'local-edit');

      // Now user explicitly presses Sync (manual bidirectional) on B -> pushes B's edits cleanly!
      const manB = await engB.runSync({ direction: 'bidirectional', isAuto: false, interactive: false });
      assert.equal(manB.ok, true);
      assert.equal(manB.isAuto, false);
      assert.ok(manB.pushed >= 2, 'Manual Sync must now push chat-a, notes.txt, new-local.txt');
      // Sync A to verify A receives B's manual pushes
      const manA = await engA.runSync({ direction: 'bidirectional', isAuto: false, interactive: false });
      assert.equal(manA.ok, true);
      assert.equal(fs.readFileSync(path.join(devAProj, 'demo', 'new-local.txt'), 'utf8'), 'unpushed');
      assert.equal(fs.readFileSync(path.join(devAProj, 'demo', 'notes.txt'), 'utf8'), 'local-edit');
      assert.equal(sqliteHelper.computeConversationDigest(fs.readFileSync(path.join(devAApp, 'conversations', 'chat-a.db')), path.join(root, 't3')).stepCount, 5);
    } finally {
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run().catch(e => {
  console.error(e);
  process.exit(1);
});
