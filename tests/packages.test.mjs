import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { ROUTES, PROTOCOL_VERSION as BRIDGE_PV, PROTOCOL_SPEC_URL as BRIDGE_SPEC } from '../bridge.js';
import { PROTOCOL_VERSION, PROTOCOL_SPEC_URL, createUpstreamClient } from '../upstream.js';
import { createBridge } from '../bridge.js';
import { createLifecycle } from '../lifecycle.js';
import * as indexModule from '../index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SPEC_URL = 'https://github.com/caorenmei/vscode-agent-bridge/blob/main/docs/PROTOCOL.md';

function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function readJson(rel) {
  return JSON.parse(readText(rel));
}

function expandFilesEntry(entry) {
  const full = path.join(ROOT, entry);
  if (!entry.includes('*')) return fs.existsSync(full) ? [full] : [];
  const dir = path.dirname(full);
  const basePattern = path.basename(entry).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  const re = new RegExp(`^${basePattern}$`);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => re.test(name)).map((name) => path.join(dir, name));
}

test('package.json manifest conforms to DSH bundle + client + git install rules', () => {
  const pkg = readJson('package.json');
  assert.equal(pkg.name, '@caorenmei/dsh-vscode-connector');
  assert.equal(pkg.version, '0.1.3');
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.author, 'caorenmei');
  assert.equal(pkg.description, 'DSH connector for vscode-agent-bridge: receives file and line references over Agent Bridge Protocol and inserts OpenCode-format references into DSH composer.');
  assert.notEqual(pkg.private, true);
  assert.deepEqual(pkg.repository, {
    type: 'git',
    url: 'https://github.com/caorenmei/dsh-vscode-connector.git'
  });
  assert.equal(pkg.engines?.dsh, '^0.3.0-rc.4 || ^0.4.0-rc.1');

  assert.equal(pkg.dependencies, undefined, 'zero npm runtime dependencies');
  assert.equal(pkg.peerDependencies, undefined);

  assert.deepEqual(pkg.dsh, {
    bundle: { patch: './cordis.patch.yml' },
    client: {
      platform: 'web',
      immediately: true,
      inject: ['@deepseek-ai/dsh-client-ui-conversation']
    }
  });

  assert.deepEqual(pkg.exports, {
    '.': './index.js',
    './client': './client.js',
    './locale/*.json': './locale/*.json',
    './icon': './icon.svg',
    './package.json': './package.json'
  });
  for (const target of Object.values(pkg.exports)) {
    assert.ok(target.startsWith('./'));
    if (target.includes('*')) {
      assert.ok(expandFilesEntry(target.slice(2)).length > 0, `exports wildcard target matches files: ${target}`);
    } else {
      assert.ok(fs.existsSync(path.join(ROOT, target)), `exports target exists: ${target}`);
    }
  }

  const scripts = pkg.scripts ?? {};
  for (const forbidden of ['prepare', 'preinstall', 'install', 'postinstall', 'prepack', 'postpack', 'prepublish', 'prepublishOnly', 'build']) {
    assert.equal(scripts[forbidden], undefined, `install/build script ${forbidden} must not exist`);
  }
  assert.equal(typeof scripts.test, 'string');
  assert.ok(scripts.test.startsWith('node --test '));
  const testFiles = scripts.test.replace('node --test ', '').trim().split(/\s+/);
  assert.ok(testFiles.length >= 5);
  for (const tf of testFiles) {
    assert.ok(tf.endsWith('.test.mjs'));
    assert.ok(fs.existsSync(path.join(ROOT, tf)), `test script file exists: ${tf}`);
  }
});

test('files entries all resolve and include every runtime module and metadata asset', () => {
  const pkg = readJson('package.json');
  assert.ok(Array.isArray(pkg.files));
  for (const required of [
    'index.js', 'session-root.js', 'upstream.js', 'lifecycle.js', 'bridge.js', 'client.js',
    'cordis.patch.yml', 'locale/*.json', 'docs', 'icon.svg',
    'PROTOCOL.md', 'README.md', 'README.en.md', 'LICENSE'
  ]) {
    assert.ok(pkg.files.includes(required), `files includes ${required}`);
  }
  for (const entry of pkg.files) {
    const resolved = expandFilesEntry(entry);
    assert.ok(resolved.length > 0, `files entry resolves to existing path: ${entry}`);
  }
  // Spot check icon is a regular non-symlink file inside the package.
  const stat = fs.lstatSync(path.join(ROOT, 'icon.svg'));
  assert.ok(stat.isFile() && !stat.isSymbolicLink());
});

test('cordis.patch.yml inserts plugin row with matching package name and default autoConnect config', () => {
  const yml = readText('cordis.patch.yml');
  assert.match(yml, /id:\s*dsh-vscode-connector\b/);
  assert.match(yml, /name:\s*['"]?@caorenmei\/dsh-vscode-connector['"]?/);
  assert.match(yml, /autoConnect:\s*true/);
  assert.ok(!yml.includes('my-vscode-agent-bridge'));
});

test('client.js is a pure classic script with route constants matching bridge.ROUTES', () => {
  const src = readText('client.js');
  assert.doesNotMatch(src, /^\s*import\s/m);
  assert.doesNotMatch(src, /^\s*export\s/m);
  new vm.Script(src, { filename: 'client.js' });
  assert.ok(src.includes('window.__ModuleLoader__.load'));
  assert.ok(src.includes("id: '@caorenmei/dsh-vscode-connector'"));

  const extract = (name) => src.match(new RegExp(`const\\s+${name}\\s*=\\s*'([^']+)'`))?.[1];
  assert.equal(extract('EVENT_PATH'), ROUTES.events);
  assert.equal(extract('ACK_PATH'), ROUTES.ack);
  assert.equal(extract('PRESENCE_PATH'), ROUTES.presence);
  assert.equal(extract('MODULE_ID'), '@caorenmei/dsh-vscode-connector');
  for (const routePath of Object.values(ROUTES)) {
    assert.ok(src.includes(`'${routePath}'`), `route literal ${routePath} present verbatim`);
  }
});

test('locales, detail document, and icon satisfy Plugin Manager metadata constraints', () => {
  const en = readJson('locale/en.json');
  const zh = readJson('locale/zh.json');
  for (const loc of [en, zh]) {
    assert.equal(typeof loc.meta?.title, 'string');
    assert.ok(loc.meta.title.length > 0);
    assert.equal(typeof loc.meta?.description, 'string');
    assert.ok(loc.meta.description.length > 0);
    assert.equal(loc.meta.detail, 'docs/DETAIL.md');
  }
  assert.equal(en.meta.title, 'VS Code connector'); // sentence case
  assert.equal(zh.meta.title, 'VS Code 连接器');

  const detailStat = fs.statSync(path.join(ROOT, 'docs/DETAIL.md'));
  assert.ok(detailStat.size > 0 && detailStat.size < 1024 * 1024, 'DETAIL.md under 1 MiB');
  const detail = readText('docs/DETAIL.md');
  assert.ok(!detail.includes('<div'));
  assert.doesNotMatch(detail, /<[a-zA-Z/][^>]*>/, 'DETAIL.md has no raw HTML tags');

  const icon = readText('icon.svg');
  assert.ok(icon.includes('<svg'));
  assert.ok(fs.statSync(path.join(ROOT, 'icon.svg')).size < 256 * 1024, 'icon under 256 KiB');
});

test('Host sources never write discovery files, open anonymous routes, or leak legacy endpoints', () => {
  const idx = readText('index.js');
  assert.ok(idx.includes('opencodeText'), 'index.js uses upstream opencodeText for insertion');
  assert.ok(idx.includes('createSessionRootResolver'), 'index.js resolves session effective workspace root');
  assert.ok(!idx.includes('nativeReference'), 'index.js has no native chip wiring');
  for (const forbidden of ['~/.dsh', '.dsh/ide', 'writeFileSync', 'my-vscode-agent-bridge', "auth: 'anonymous'"]) {
    assert.ok(!idx.includes(forbidden), `index.js must not contain ${forbidden}`);
  }
  assert.ok(!idx.includes('handleHealthRequest') && !idx.includes('handleNotifyRequest'));

  // Connector discovery discipline (spec §4.6): only read operations in upstream.js.
  const up = readText('upstream.js');
  for (const writeOp of ['writeFileSync', 'writeFile(', 'unlinkSync', 'unlink(', 'renameSync', 'rename(', 'mkdirSync', 'mkdir(']) {
    assert.ok(!up.includes(writeOp), `upstream.js must not mutate filesystem via ${writeOp}`);
  }

  // Lifecycle + upstream + bridge interface smoke checks.
  assert.equal(typeof createUpstreamClient, 'function');
  assert.equal(typeof createLifecycle, 'function');
  assert.equal(typeof createBridge, 'function');
  assert.deepEqual(Object.keys(ROUTES).sort(), ['ack', 'events', 'presence']);
});

test('PROTOCOL_VERSION and PROTOCOL_SPEC_URL are consistent and re-exported across modules', () => {
  assert.equal(PROTOCOL_VERSION, 1);
  assert.equal(BRIDGE_PV, 1);
  assert.equal(PROTOCOL_SPEC_URL, SPEC_URL);
  assert.equal(BRIDGE_SPEC, SPEC_URL);
  const bridge = createBridge();
  assert.equal(bridge.subscriberCount(), 0);
  bridge.dispose();
});

test('READMEs, PROTOCOL.md, and DETAIL.md link canonical spec and document protocolVersion 1', () => {
  for (const file of ['README.md', 'README.en.md', 'PROTOCOL.md', 'docs/DETAIL.md']) {
    const text = readText(file);
    assert.ok(text.includes(SPEC_URL), `${file} links canonical spec URL`);
    assert.ok(text.includes('protocolVersion'), `${file} mentions protocolVersion`);
  }
  for (const file of ['README.md', 'PROTOCOL.md']) {
    const text = readText(file);
    assert.match(text, /protocolVersion[^\n]*1/);
  }

  const proto = readText('PROTOCOL.md');
  for (const expected of [
    'POST /v1/connect', 'POST /v1/ack', 'POST /v1/disconnect',
    'agent', 'dsh', 'workspacePolicy', 'any', 'capabilities', 'insert',
    'VSCODE_AGENT_BRIDGE_DISCOVERY_DIR', 'discoveryDir',
    '/v1/rpc', 'auth: \'required\''
  ]) {
    assert.ok(proto.includes(expected), `PROTOCOL.md mentions ${expected}`);
  }
  assert.ok(!proto.includes('GET /v1/health'), 'PROTOCOL.md does not list unused health endpoint as called');

  const readme = readText('README.md');
  for (const expected of [
    'https://github.com/caorenmei/vscode-agent-bridge',
    'https://github.com/caorenmei/opencode-vscode-connector',
    'github:caorenmei/dsh-vscode-connector#main',
    '^0.3.0-rc.4',
    'autoConnect', 'discoveryDir',
    'my-vscode-agent-bridge', 'my-dsh-plugins',
    '## 协议'
  ]) {
    assert.ok(readme.includes(expected), `README.md mentions ${expected}`);
  }

  const gitignore = readText('.gitignore');
  assert.ok(gitignore.includes('node_modules/') && gitignore.includes('*.log'));
});
