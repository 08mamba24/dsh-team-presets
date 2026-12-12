/** The verifier runs from the monitor checkout, not from the candidate package.
 * Resolve Host classes through the caller's runtime anchor, never our own tree. */
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** New candidates own their adapter binding; historical release packages do not.
 * Absence is checked before importing, so a broken candidate import is never
 * mistaken for the legacy package format. */
export async function pluginHostAdapter(runtime, plugin) {
  const entry = join(plugin, 'src/host-adapter.js');
  try { await stat(entry); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  const api = await import(pathToFileURL(entry).href);
  const require = createRequire(join(runtime, 'package.json'));
  const version = JSON.parse(await readFile(require.resolve('@deepseek-ai/dsh-tools/package.json'), 'utf8')).version;
  const adapter = await api.loadHostAdapter({ version,
    load: name => import(pathToFileURL(require.resolve(name)).href) });
  return { adapter, bind: ctx => api.bindHostContext(ctx, adapter) };
}

export async function nativeRuntime(load) {
  const [{ Context }, { ToolsService }, session] = await Promise.all([
    load('cordis'), load('dsh-tools'), load('dsh-session'),
  ]);
  const registry = typeof ToolsService.prototype.setRoot === 'function';
  const [native, pipeline, store, data] = await Promise.all([
    load(registry ? 'dsh-tool-registry-native' : 'dsh-tool-executor-native'),
    registry && load('dsh-tools/pipeline'),
    session.SessionStore ? session : load('dsh-session-store'),
    !session.SessionStore && load('dsh-session-data-persisted'),
  ]);
  return {
    Context, ToolsService, SessionStore: store.SessionStore,
    ToolStep: registry ? pipeline.ToolStep : undefined,
    NativeToolRegistry: registry ? pipeline.NativeToolRegistry : undefined,
    AgentToolRegistry: registry ? pipeline.AgentToolRegistry : undefined,
    async installSessionData(ctx) {
      if (data) await ctx.plugin(data.PersistedSessionDataService);
    },
    installTools(ctx) {
      if (registry) ctx.tools.setRoot(new native.NativeToolRegistry());
      else ctx.tools.setExecutor(new native.NativeToolExecutor(ctx));
    },
    declarations(tools, scope) {
      return registry ? tools.getAll(scope) : tools.definitions(scope);
    },
    async capture(tools, agent, modelSelection, signal) {
      if (registry) {
        const toolStep = pipeline.ToolStep.capture(tools, agent);
        return { input: { toolStep }, names: toolStep.declarations.map(tool => tool.name), dispose() {} };
      }
      const toolSet = await tools.resolve({ agent, modelSelection, signal });
      return { input: { toolSet }, names: [...toolSet.view(agent).keys()], dispose: () => toolSet.dispose() };
    },
  };
}

/** Verify the capacity fields before reading the list on newer Hosts. */
export function nativeAgentRows(value) {
  if (Array.isArray(value)) return value;
  assert.ok(Number.isSafeInteger(value.running) && value.running >= 0);
  assert.ok(Number.isSafeInteger(value.limit) && value.limit > 0);
  assert.ok(Array.isArray(value.agents));
  return value.agents;
}

/** Only call inside a disposable profile with the official settings service. */
export async function setNativeRoutes(ctx, routes) {
  const ns = 'subagent-model-selection-settings';
  const row = ctx.settings.describe({ redactSecrets: true }).find(item => item.ns === ns);
  assert.ok(row, 'official subagent model selection settings must be active');
  await ctx.settings.mutate(ns, [
    { op: 'set', path: ['enabled'], value: true },
    { op: 'set', path: ['allowedModels'], value: routes },
  ], row.revision);
  assert.deepEqual(ctx.get('subagentModelSelection').allowedRoutes(), routes);
}
