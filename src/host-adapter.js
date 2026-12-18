import { fail } from './config.js';

const bindings = new WeakMap();
const roots = new WeakMap();
const adapters = new Set();
const loadedAdapters = new WeakMap();
const FILTERED_NATIVE_APIS = new Set(['0.3.0-rc.3', '0.3.0-rc.4']);
const original = Symbol.for('cordis.original');
const identity = value => value?.[original] ?? value;

/** Bind only after the caller has verified the physical Host/version. */
export function bindHostContext(ctx, adapter) {
  if (!ctx || !adapters.has(adapter)) fail('HOST_CONTRACT_UNAVAILABLE');
  const previous = bindings.get(ctx);
  if (previous && previous !== adapter) fail('HOST_CONTRACT_CHANGED');
  bindings.set(ctx, adapter);
  const root = adapter.rootContext(ctx);
  if (root && (typeof root === 'object' || typeof root === 'function')) {
    const installed = roots.get(root);
    if (installed && installed.version !== adapter.version) fail('HOST_CONTRACT_CHANGED');
    roots.set(root, installed ?? adapter);
  }
  return adapter;
}

export function hostAdapter(ctx) {
  const own = bindings.get(ctx);
  if (own) return own;
  for (const adapter of adapters) {
    const root = adapter.rootContext(ctx);
    const found = root && roots.get(root);
    if (found) return found;
  }
  fail('HOST_CONTRACT_UNAVAILABLE');
}

export function inheritHostContext(parent, child) {
  return bindHostContext(child, hostAdapter(parent));
}

/** New Hosts revoke from their live service; an absent service never means legacy. */
export function readAuthorizedRoutes(ctx, session) {
  const adapter = hostAdapter(ctx);
  if (!adapter.registry) {
    if (typeof ctx.sessionProjections?.stateOf !== 'function') fail('HOST_CONTRACT_UNAVAILABLE');
    return ctx.sessionProjections.stateOf(session, 'subagentModelSelectionPolicy');
  }
  const service = typeof ctx.get === 'function' ? ctx.get('subagentModelSelection') : ctx.subagentModelSelection;
  if (typeof service?.allowedRoutes !== 'function') fail('HOST_CONTRACT_UNAVAILABLE');
  return service.allowedRoutes();
}

/** The resolver owns where modules come from; this function never searches another installation. */
export async function loadHostAdapter({ version, load }) {
  const registry = registryVersion(version);
  const [{ Context }, scopeApi, pipeline, nativeRoot] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-scope'),
    registry ? load('@deepseek-ai/dsh-tools/pipeline') : undefined,
    FILTERED_NATIVE_APIS.has(version) ? load('@deepseek-ai/dsh-tool-registry-native') : undefined,
  ]);
  if ((typeof Context !== 'object' || Context === null) && typeof Context !== 'function') fail('HOST_CONTRACT_UNAVAILABLE');
  let loaded = loadedAdapters.get(Context);
  if (!loaded) { loaded = []; loadedAdapters.set(Context, loaded); }
  const prior = loaded.find(record => record.version === version && record.scopeApi === scopeApi
    && record.pipeline === pipeline && record.nativeRoot === nativeRoot);
  if (prior) return prior.adapter;
  const adapter = createHostAdapter({ version, Context, scopeApi, nativeRoot, ...pipeline });
  loaded.push({ version, scopeApi, pipeline, nativeRoot, adapter });
  return adapter;
}

function registryVersion(version) {
  if (version === '0.2.2-rc.2' || version === '0.2.2-rc.5') return false;
  if (version === '0.3.0-rc.1' || version === '0.3.0-rc.2' || FILTERED_NATIVE_APIS.has(version)) return true;
  fail('UNSUPPORTED_HOST_API_VERSION');
}

/** Explicit legacy/new contracts; missing APIs on the selected contract are failures. */
export function createHostAdapter({ version, Context, scopeApi, nativeRoot, ToolStep, NativeToolRegistry,
  AgentToolRegistry, ToolExecutionPipeline, executeToolBatch }) {
  const registry = registryVersion(version);
  const views = new WeakMap(), childViews = new WeakMap(), frames = new WeakMap();
  const maskViews = new WeakMap(), maskOwners = new WeakMap(), guardedDefinitions = new WeakMap(), guardedNames = new WeakMap();
  const configurationViews = new WeakMap(), configurationViewers = new WeakSet(), configurable = new WeakSet();
  const requireRegistry = () => {
    if (typeof scopeApi?.createScope !== 'function' || typeof scopeApi.bindScopeParent !== 'function'
      || typeof NativeToolRegistry !== 'function') fail('HOST_CONTRACT_UNAVAILABLE');
  };
  function view(ctx) {
    const tools = identity(ctx.tools);
    let state = views.get(ctx);
    if (state) {
      if (state.tools !== tools || state.disposed) fail('HOST_CONTRACT_CHANGED');
      return state.registry;
    }
    if (typeof ctx.tools?.setRoot !== 'function' || typeof ctx.effect !== 'function') fail('HOST_CONTRACT_UNAVAILABLE');
    // This inert sibling has no Agent or model. The public setRoot contract
    // includes the same live scoped registrations in its native registry.
    // Reading that registry with the *caller's* scope preserves masks and
    // AgentToolRegistry activation without changing the caller's Native/PTC root.
    const scope = scopeApi.createScope(ctx, {});
    const catalog = new NativeToolRegistry('Team scoped registration catalog');
    scope.ctx.tools.setRoot(catalog);
    state = { tools, registry: catalog, disposed: false };
    views.set(ctx, state);
    ctx.effect(() => async () => {
      state.disposed = true;
      await scope.dispose();
    }, 'dsh-team-registration-catalog');
    return catalog;
  }
  function available(ctx, scope) {
    if (typeof ctx.tools?.getAll !== 'function') fail('HOST_CONTRACT_UNAVAILABLE');
    // Read the selected root first so an unloaded root still fails closed.
    const entries = ctx.tools.getAll(scope);
    requireRegistry();
    if (FILTERED_NATIVE_APIS.has(version)) {
      // These Hosts apply native "allow" at the root, after scoped registration.
      // Only PTC needs the separate catalog. Its sole entry is reserved by the Host.
      const ptc = entries.length === 1 && entries[0].name === 'run_code';
      if (!ptc) return ctx.tools;
    }
    return view(ctx);
  }
  const adapter = {
    version, registry,
    restrictRoleTools(ctx, allow) {
      ctx.tools.restrict({ allow });
      if (FILTERED_NATIVE_APIS.has(version)) {
        // The inherited mask exempts agent-local registrations. The
        // native root also filters tools added directly to this Team member.
        if (typeof nativeRoot?.apply !== 'function') fail('HOST_CONTRACT_UNAVAILABLE');
        nativeRoot.apply(ctx, { allow });
      }
    },
    rootContext(ctx) {
      if (registry) return Context?.root === undefined ? undefined : ctx?.[Context.root];
      return Context?.root === undefined ? ctx?.root : ctx?.[Context.root];
    },
    definitions(ctx, scope, toolSet) {
      if (registry) return available(ctx, scope).getAll(scope).filter(definition => {
        const owner = guardedDefinitions.get(definition);
        return owner === undefined || adapter.maskAllows(ctx, owner, definition.name, definition);
      });
      if (typeof ctx.tools?.definitions !== 'function') fail('TEAM_TOOL_CATALOG_UNAVAILABLE');
      return ctx.tools.definitions(scope, toolSet);
    },
    /** Only owned delegates opt in. This private descendant is never an Agent
     * or execution root; inherited masks and same-name shadows still apply. */
    configurableDefinitions(ctx, owner) {
      if (!registry || owner === undefined) return [];
      const catalog = available(ctx, owner);
      let key = configurationViews.get(owner);
      if (!key) {
        key = {}; scopeApi.bindScopeParent(key, owner);
        configurationViews.set(owner, key); configurationViewers.add(key);
      }
      return catalog.getAll(key).filter(definition => configurable.has(definition));
    },
    get(ctx, name, scope) {
      if (registry) {
        const definition = available(ctx, scope).get(name, scope);
        const owner = definition && guardedDefinitions.get(definition);
        return owner === undefined || adapter.maskAllows(ctx, owner, name, definition) ? definition : undefined;
      }
      if (typeof ctx.tools?.get !== 'function') fail('HOST_CONTRACT_UNAVAILABLE');
      return ctx.tools.get(name, scope);
    },
    unconditional(ctx, name, scope) {
      if (!registry) return ctx.tools?.executable?.(name, scope);
      const catalog = available(ctx, scope);
      if (scope === undefined) return catalog.get(name);
      // Agent-specific entries are not inherited by a fresh descendant key;
      // unconditional registrations are. Never copy a parent's activated tool.
      let key = childViews.get(scope);
      if (!key) { key = {}; scopeApi.bindScopeParent(key, scope); childViews.set(scope, key); }
      return catalog.get(name, key);
    },
    selected(ctx, exec) {
      if (!registry) return exec.toolSet === undefined
        ? ctx.tools.executable?.(exec.name, exec.agent)
        : ctx.tools.get(exec.name, exec.agent, exec.toolSet);
      const current = adapter.get(ctx, exec.name, exec.agent);
      return exec.definition === current ? current : undefined;
    },
    /** Read through a fresh descendant: the owner's own contributions now inherit its masks. */
    maskAllows(ctx, owner, name, definition) {
      let key = maskViews.get(owner);
      if (!key) {
        key = {}; scopeApi.bindScopeParent(key, owner);
        maskViews.set(owner, key); maskOwners.set(key, owner);
      }
      return available(ctx, owner).get(name, key) === definition;
    },
    guardDefinition(definition, owner) {
      guardedDefinitions.set(definition, owner);
      let names = guardedNames.get(owner);
      if (!names) { names = new Set(); guardedNames.set(owner, names); }
      names.add(definition.name);
    },
    hasGuardedDefinition(owner, name) { return guardedNames.get(owner)?.has(name) === true; },
    async capture(ctx, agent, modelSelection, signal) {
      if (!registry) {
        const toolSet = await ctx.tools.resolve({ agent, modelSelection, signal });
        let names;
        try { names = [...toolSet.view(agent).keys()]; }
        catch (error) { try { toolSet.dispose(); } catch { /* Preserve the capture failure. */ } throw error; }
        const frame = { input: { toolSet }, names, dispose: () => toolSet.dispose() };
        frames.set(frame, { tools: identity(ctx.tools), agent });
        return frame;
      }
      if (typeof ToolStep?.capture !== 'function') fail('HOST_CONTRACT_UNAVAILABLE');
      const catalog = available(ctx, agent), toolStep = ToolStep.capture(catalog, agent);
      const rootStep = ToolStep.capture(ctx.tools, agent);
      let disposed = false;
      const frame = { input: { toolStep }, names: toolStep.declarations.map(tool => tool.name), dispose() { disposed = true; } };
      frames.set(frame, { tools: identity(ctx.tools), agent, catalog, toolStep, rootStep, disposed: () => disposed });
      return frame;
    },
    async execute(ctx, frame, input) {
      const state = frames.get(frame);
      if (!state || state.agent !== input.agent || state.tools !== identity(ctx.tools)) fail('HOST_CONTRACT_CHANGED');
      if (!registry) return ctx.tools.execute({ ...input, ...frame.input });
      if (state.disposed()) fail('HOST_CONTRACT_CHANGED');
      const currentRoots = new Map(ctx.tools.getAll(state.agent).map(tool => [tool.name, tool]));
      for (const definition of state.rootStep.declarations) {
        if (currentRoots.get(definition.name) !== definition) fail('HOST_CONTRACT_CHANGED');
      }
      if (input.calls.every(call => currentRoots.has(call.name))) {
        return ctx.tools.execute({ ...input, toolStep: state.rootStep });
      }
      // Internal launcher calls are native orchestration, including while the
      // model speaks PTC. Keep the model's selected root intact and use the
      // official complete policy/approval/guard/cancellation pipeline against
      // the same scoped, pinned registrations. This is not a model entry point.
      if (typeof ToolExecutionPipeline !== 'function' || typeof executeToolBatch !== 'function'
        || !currentRoots.has('run_code')) fail('HOST_CONTRACT_UNAVAILABLE');
      const pipeline = new ToolExecutionPipeline(ctx, { get(name, scope, step) {
        const rootsNow = new Map(ctx.tools.getAll(scope).map(tool => [tool.name, tool]));
        for (const definition of state.rootStep.declarations) {
          if (rootsNow.get(definition.name) !== definition) fail('HOST_CONTRACT_CHANGED');
        }
        const definition = state.catalog.get(name, scope);
        return definition !== undefined && step?.declares(definition) ? definition : undefined;
      } });
      return executeToolBatch({ ...input, toolStep: state.toolStep }, pipeline);
    },
    registerConditional(ctx, definition, when, { configurable: declarable = false } = {}) {
      if (!registry) return ctx.tools.register(definition, { when });
      if (typeof AgentToolRegistry !== 'function') fail('HOST_CONTRACT_UNAVAILABLE');
      const source = new AgentToolRegistry();
      source.register(definition);
      if (declarable) configurable.add(definition);
      const sync = scope => {
        if (scope !== undefined) source.set(scope,
          (declarable && configurationViewers.has(scope)) || when({ agent: maskOwners.get(scope) ?? scope })
            ? [definition.name] : []);
      };
      return ctx.tools.include({
        get(name, scope) { sync(scope); return source.get(name, scope); },
        getAll(scope) { sync(scope); return source.getAll(scope); },
      });
    },
    /** Capture only the public contributions made by the exact verified Host module. */
    async mountModule(ctx, module, config) {
      const contributions = [];
      const fiber = ctx.plugin({ name: `dsh-team-capture-${module.name}`,
        inject: module.inject,
        apply(injected) {
          const tools = injected.tools;
          const registration = new Proxy(tools, { get(target, property) {
            if (property === 'register') return (definition, ...args) => {
              const dispose = tools.register(definition, ...args);
              contributions.push({ getAll: () => [definition] });
              return dispose;
            };
            if (property === 'include') return source => {
              const dispose = tools.include(source);
              contributions.push(source);
              return dispose;
            };
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          } });
          const delegated = new Proxy(injected, { get(target, property) {
            if (property === 'tools') return registration;
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          } });
          return module.apply(delegated, config);
        } });
      await fiber;
      return { fiber, definitions: () => contributions.flatMap(source => source.getAll()) };
    },
  };
  adapters.add(adapter);
  return Object.freeze(adapter);
}
