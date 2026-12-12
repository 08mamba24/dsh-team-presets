import test from 'node:test';
import assert from 'node:assert/strict';
import { bindHostContext, createHostAdapter, hostAdapter, inheritHostContext, loadHostAdapter, readAuthorizedRoutes } from '../src/host-adapter.js';

test('separate pinned entry resolvers reuse only an identical Host module generation', async () => {
  const Context = { root: Symbol('runtime root') }, scopeApi = {}, pipeline = {};
  const load = async name => name === '@deepseek-ai/cordis' ? { Context }
    : name === '@deepseek-ai/dsh-scope' ? scopeApi : pipeline;
  const [entry, control] = await Promise.all([
    loadHostAdapter({ version: '0.3.0-rc.1', load }), loadHostAdapter({ version: '0.3.0-rc.1', load }),
  ]);
  assert.equal(entry, control);
  const ctx = { [Context.root]: {} };
  bindHostContext(ctx, entry); bindHostContext(ctx, control);
  const differentScope = {};
  const changed = await loadHostAdapter({ version: '0.3.0-rc.1',
    load: name => name === '@deepseek-ai/dsh-scope' ? differentScope : load(name) });
  assert.notEqual(changed, entry);
  assert.throws(() => bindHostContext(ctx, changed), { code: 'HOST_CONTRACT_CHANGED' });
});

test('Host API selection is explicit and never guesses legacy from missing modern services', () => {
  const rootSymbol = Symbol('runtime root');
  const Context = { root: rootSymbol }, root = {};
  const modern = createHostAdapter({ version: '0.3.0-rc.1', Context });
  let active = [{ provider: 'fixture', model: 'one' }], service = { allowedRoutes: () => active };
  let projectionReads = 0;
  const ctx = { [rootSymbol]: root, get: () => service,
    sessionProjections: { stateOf() { projectionReads++; return [{ provider: 'stale', model: 'denied' }]; } } };
  bindHostContext(ctx, modern);
  assert.deepEqual(readAuthorizedRoutes(ctx, {}), active);
  active = [];
  assert.deepEqual(readAuthorizedRoutes(ctx, {}), []);
  service = undefined;
  assert.throws(() => readAuthorizedRoutes(ctx, {}), { code: 'HOST_CONTRACT_UNAVAILABLE' });
  service = {};
  assert.throws(() => readAuthorizedRoutes(ctx, {}), { code: 'HOST_CONTRACT_UNAVAILABLE' });
  assert.equal(projectionReads, 0);
  assert.throws(() => createHostAdapter({ version: '0.3.0-unknown' }), { code: 'UNSUPPORTED_HOST_API_VERSION' });
});

test('separate role contexts inherit only the explicitly bound runtime root', () => {
  const rootSymbol = Symbol('runtime root'), Context = { root: rootSymbol };
  const root = {}, foreign = {}, adapter = createHostAdapter({ version: '0.3.0-rc.1', Context });
  const parent = { [rootSymbol]: root }, child = { [rootSymbol]: root }, unrelated = { [rootSymbol]: foreign };
  bindHostContext(parent, adapter);
  assert.equal(hostAdapter(child), adapter);
  assert.throws(() => hostAdapter(unrelated), { code: 'HOST_CONTRACT_UNAVAILABLE' });
  const scoped = {};
  inheritHostContext(parent, scoped);
  assert.equal(hostAdapter(scoped), adapter);
});

test('rc.5 keeps its projection even when the older similarly named service exists', () => {
  const adapter = createHostAdapter({ version: '0.2.2-rc.5' });
  const routes = [{ provider: 'legacy', model: 'one' }], session = {};
  const ctx = { get: () => ({ prepare() {} }), sessionProjections: { stateOf(actual, key) {
    assert.equal(actual, session); assert.equal(key, 'subagentModelSelectionPolicy'); return routes;
  } } };
  bindHostContext(ctx, adapter);
  assert.equal(readAuthorizedRoutes(ctx, session), routes);
});

test('a failed legacy capture disposes its acquired set without replacing the first failure', async () => {
  const adapter = createHostAdapter({ version: '0.2.2-rc.5' });
  const failure = new Error('view failed');
  let disposed = 0;
  const ctx = { tools: { resolve: async () => ({ view() { throw failure; }, dispose() { disposed++; throw new Error('dispose failed'); } }) } };
  await assert.rejects(adapter.capture(ctx, {}, {}, new AbortController().signal), error => error === failure);
  assert.equal(disposed, 1);
});

test('a capture cannot be executed for another Agent or a replaced tools service', async () => {
  const adapter = createHostAdapter({ version: '0.2.2-rc.5' }), agent = {};
  let bodies = 0;
  const ctx = { tools: { resolve: async () => ({ view: () => new Map([['write', {}]]), dispose() {} }),
    execute: async () => { bodies++; return {}; } } };
  const frame = await adapter.capture(ctx, agent, {}, new AbortController().signal);
  await assert.rejects(adapter.execute(ctx, frame, { agent: {}, calls: [] }), { code: 'HOST_CONTRACT_CHANGED' });
  ctx.tools = { ...ctx.tools };
  await assert.rejects(adapter.execute(ctx, frame, { agent, calls: [] }), { code: 'HOST_CONTRACT_CHANGED' });
  assert.equal(bodies, 0);
  frame.dispose();
});
