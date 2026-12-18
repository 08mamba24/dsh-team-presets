import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as contract from '../.github/scripts/upstream-contract.mjs';
import { bindHostContext, createHostAdapter, loadHostAdapter, readAuthorizedRoutes } from '../src/host-adapter.js';

test('native export contracts follow separate registry and session package migrations', () => {
  assert.deepEqual(contract.contractExportsFor('0.2.2-rc.5'), contract.CONTRACT_EXPORTS);
  const alpha2 = contract.contractExportsFor('0.2.3-alpha.2');
  assert.deepEqual(alpha2['dsh-tool-executor-native'], ['NativeToolExecutor']);
  const alpha3 = contract.contractExportsFor('0.2.3-alpha.3');
  assert.equal(alpha3['dsh-tool-executor-native'], undefined);
  assert.deepEqual(alpha3['dsh-tool-registry-native'], ['NativeToolRegistry']);
  assert.equal(alpha3['dsh-session-store'], undefined);
  for (const version of ['0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0']) {
    const next = contract.contractExportsFor(version);
    assert.deepEqual(next['dsh-session-store'], ['SessionStore']);
    assert.deepEqual(next['dsh-session-data-persisted'], ['PersistedSessionDataService']);
    assert.equal(next['dsh-tool-executor-native'], undefined);
  }
});

test('reviewed registry APIs keep separate adapters and read the live model policy', async () => {
  const Context = { root: Symbol('root') };
  const modules = new Map([
    ['@deepseek-ai/cordis', { Context }],
    ['@deepseek-ai/dsh-scope', {}],
    ['@deepseek-ai/dsh-tools/pipeline', {}],
  ]);
  const load = name => modules.get(name);
  const versions = ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4'];
  const adapters = new Set();
  for (const version of versions) {
    const adapter = await loadHostAdapter({ version, load });
    assert.equal(adapter.version, version);
    assert.equal(adapter.registry, true);
    adapters.add(adapter);
    let routes = [{ provider: 'fixture', model: 'one' }];
    const ctx = { [Context.root]: {}, subagentModelSelection: { allowedRoutes: () => routes } };
    bindHostContext(ctx, adapter);
    assert.deepEqual(readAuthorizedRoutes(ctx, {}), routes);
    routes = [];
    assert.deepEqual(readAuthorizedRoutes(ctx, {}), []);
    delete ctx.subagentModelSelection;
    assert.throws(() => readAuthorizedRoutes(ctx, {}), { code: 'HOST_CONTRACT_UNAVAILABLE' });
  }
  assert.equal(adapters.size, versions.length);
});

test('unrecognized Host API versions fail before loading any Host modules', async () => {
  const load = () => assert.fail('unexpected Host module load');
  for (const version of ['0.3.0-rc.5', '0.3.0-rc.40', '0.3.0', 'v0.3.0-rc.4', '0.3.0-rc.4 ']) {
    await assert.rejects(loadHostAdapter({ version, load }), { code: 'UNSUPPORTED_HOST_API_VERSION' });
  }
});

const tool = name => ({ name });
/** The Team plugin's registrations: the names its catalog lists. */
const TEAM = ['read', 'write', 'launcher'];
const team = TEAM.map(tool);
const [read, write, launcher] = team;
const runCode = tool('run_code');

/**
 * The filtered native Host reduced to the two answers an adapter read can take. `root`
 * answers `ctx.tools.get/getAll` for a scope: the native root that scope
 * selects, its `allow` list already applied. `catalog` is what the adapter's
 * own registry of scoped registrations lists. The real Host's scope chain,
 * root changes, revocation and execution stay with the native probes.
 */
function plugin(version, root, catalog = team) {
  const Context = { root: Symbol('root') };
  const ctx = { [Context.root]: {}, tools: {
    getAll: root, get: (name, scope) => root(scope).find(definition => definition.name === name), setRoot() {},
  }, effect() {} };
  const scopeApi = { createScope: () => ({ ctx: { tools: { setRoot() {} } }, dispose: async () => {} }), bindScopeParent() {} };
  class NativeToolRegistry {
    getAll() { return catalog; }
    get(name) { return catalog.find(definition => definition.name === name); }
  }
  return { adapter: createHostAdapter({ version, Context, scopeApi, NativeToolRegistry }), ctx };
}

/** What `definitions` lists and `get` finds for one scope, as names. */
function offered({ adapter, ctx }, scope) {
  return {
    all: adapter.definitions(ctx, scope).map(definition => definition.name),
    get: TEAM.filter(name => adapter.get(ctx, name, scope) !== undefined),
  };
}

for (const version of ['0.3.0-rc.3', '0.3.0-rc.4']) {
  test(version + ' offers only what the selected root lists for each scope', () => {
    const chat = {}, agent = {}, other = {};
    // Sibling scopes keep their own lists: an empty one offers nothing, a subset leaves out the rest.
    const roots = new Map([[chat, []], [agent, [read, launcher]], [other, [write]]]);
    const host = plugin(version, scope => roots.get(scope));
    assert.deepEqual(offered(host, chat), { all: [], get: [] });
    assert.deepEqual(offered(host, agent), { all: ['read', 'launcher'], get: ['read', 'launcher'] });
    assert.deepEqual(offered(host, other), { all: ['write'], get: ['write'] });
  });

  test(version + ' keeps its catalog only where the scope selects the PTC root', () => {
    const model = {}, neighbour = {};
    const roots = new Map([[model, [runCode]], [neighbour, [read]]]);
    const host = plugin(version, scope => roots.get(scope));
    // The model's program entry leaves every Team tool readable …
    assert.deepEqual(offered(host, model), { all: TEAM, get: TEAM });
    // … and does not widen what a neighbouring scope's filtered root offers.
    assert.deepEqual(offered(host, neighbour), { all: ['read'], get: ['read'] });
  });
}

test('a native root without an allow list offers the full catalog', () => {
  for (const version of ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4']) {
    assert.deepEqual(offered(plugin(version, () => team), {}), { all: TEAM, get: TEAM }, version);
  }
});

test('an absent host fails in setup before a product verdict is possible', t => {
  const lab = mkdtempSync(join(tmpdir(), 'dsh-contract-test-'));
  t.after(() => rmSync(lab, { recursive: true, force: true }));
  const receipt = join(lab, 'result.json');
  mkdirSync(join(lab, 'node_modules'));
  const run = spawnSync(process.execPath, ['scripts/probe-upstream-interfaces.mjs',
    '--modules', join(lab, 'node_modules'), '--plugin', resolve('.'), '--output', receipt], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  const result = JSON.parse(readFileSync(receipt, 'utf8'));
  assert.equal(result.passed, false);
  assert.equal(result.stage, 'setup');
  assert.equal(result.status, 'infrastructure-error');
  assert.ok(result.errors.length > 0);
  assert.deepEqual(result.checks, []);
});
