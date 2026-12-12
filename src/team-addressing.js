import { readReplacementRecord, replacementCandidateOf } from './member-replacement.js';
import { readReplacementRow } from './replacement-store.js';
import { nativeRoleControlFromHost } from './team-host.js';
import { bindHostContext, hostAdapter } from './host-adapter.js';

// rc.7 compatibility label only: logical names are now every replaced or removed member.
export const LOGICAL_TEAM_ROLES = Object.freeze(['implementer', 'reviewer']);

class TeamAddressingError extends Error {
  constructor(code) {
    super(code);
    this.name = 'TeamAddressingError';
    this.code = code;
  }
}

const fail = code => { throw new TeamAddressingError(code); };
const hasPathPrefix = (value, prefix) => value === prefix || value.startsWith(`${prefix}/`);
const suffixAfter = (value, prefix) => value === prefix ? '' : value.slice(prefix.length + 1);
const CORDIS_ORIGINAL = Symbol.for('cordis.original');
const CORDIS_TRACKER = Symbol.for('cordis.tracker');

// Each Cordis service read can return a fresh traceable use-site proxy.  The
// public original symbol is the stable Host-owned identity behind those views;
// plain fixture/service objects fall back to their own reference.
function serviceIdentity(value) {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') return value;
  return value[CORDIS_ORIGINAL] ?? value;
}

const sameService = (left, right) => serviceIdentity(left) === serviceIdentity(right);

function roleState(record, role) {
  const operations = record.operations.filter(operation => operation.role === role);
  if (operations.length === 0) {
    return { role, mode: 'native', physicalNames: new Set(), retiredIds: new Set() };
  }
  let currentId;
  let currentName = role;
  const physicalNames = new Set([role]);
  const seenIds = new Set();
  for (const operation of operations) {
    currentId ??= operation.oldChildId;
    seenIds.add(operation.oldChildId);
    if (operation.newChildId !== null) seenIds.add(operation.newChildId);
    if (operation.candidateConfig !== undefined) seenIds.add(replacementCandidateOf(operation).childId);
    if (operation.instanceName !== undefined) physicalNames.add(operation.instanceName);
    if (operation.phase === 'active') {
      currentId = operation.newChildId;
      currentName = operation.instanceName;
    }
  }
  const latest = operations.at(-1);
  const terminal = latest.phase === 'active' || latest.phase === 'aborted';
  // Older records may have reached `active` without persisting the physical
  // instance name.  The Session id alone can address the role itself, but it
  // cannot preserve descendant paths or catalog projection.  Treat that
  // incomplete managed coordinate as unavailable instead of guessing a name.
  const addressable = terminal && typeof currentId === 'string'
    && typeof currentName === 'string' && currentName.length > 0;
  const retiredIds = new Set(seenIds);
  if (addressable && currentId !== undefined) retiredIds.delete(currentId);
  return {
    role,
    mode: addressable ? 'addressable' : 'unavailable',
    currentId,
    currentName,
    physicalNames,
    retiredIds,
  };
}

/** Managed logical members: any name with replacement history or an explicit removal.
 * Every other name passes through to the native catalog unchanged. */
function statesOf(value) {
  const record = readReplacementRecord(value);
  const states = [...new Set(record.operations.map(operation => operation.role))].map(role => roleState(record, role));
  for (const removal of (record.membership ?? []).filter(entry => entry.kind === 'remove')) {
    let state = states.find(item => item.role === removal.name);
    if (!state) {
      state = { role: removal.name, physicalNames: new Set(), retiredIds: new Set() };
      states.push(state);
    }
    state.physicalNames.add(removal.name);
    for (const id of [state.currentId, removal.childId]) if (typeof id === 'string') state.retiredIds.add(id);
    state.mode = 'removed';
  }
  return states;
}

function recordAccess(nativeSubagents, { readRecord, fixedRootId, assertCurrent } = {}) {
  if (!nativeSubagents || typeof nativeSubagents.rootOf !== 'function' || typeof readRecord !== 'function') {
    fail('TEAM_ADDRESS_HOST_UNAVAILABLE');
  }
  const current = () => {
    if (assertCurrent !== undefined && !sameService(assertCurrent(), nativeSubagents)) {
      fail('TEAM_ADDRESS_HOST_CHANGED');
    }
  };
  const recordForRoot = rootId => {
    current();
    if (fixedRootId !== undefined && rootId !== fixedRootId) fail('TEAM_ADDRESS_WRONG_ROOT');
    return readReplacementRecord(readRecord(rootId));
  };
  const recordForCaller = caller => {
    current();
    const root = nativeSubagents.rootOf(caller);
    return { root, record: recordForRoot(root.id) };
  };
  return { current, recordForRoot, recordForCaller };
}

function guardedServiceMethod(service, method, current) {
  return (...args) => {
    current();
    const result = method.apply(service, args);
    if (result && typeof result.then === 'function') return Promise.resolve(result).finally(current);
    current();
    return result;
  };
}

function projectionFor(states, name) {
  for (const state of states) {
    if (state.mode === 'native') continue;
    let matched;
    for (const physical of state.physicalNames) {
      if (hasPathPrefix(name, physical)
        && (matched === undefined || physical.length > matched.length)) matched = physical;
    }
    if (matched === undefined) continue;
    if (state.mode !== 'addressable' || matched !== state.currentName) return { managed: true };
    const suffix = suffixAfter(name, matched);
    return { managed: true, name: suffix === '' ? state.role : `${state.role}/${suffix}` };
  }
  return { managed: false, name };
}

/** Resolve a model-visible stable role/path to the current native identity. */
export function resolveLogicalTeamTarget(value, target) {
  if (typeof target !== 'string' || target.length === 0 || target.length > 512 || target.includes('\0')) {
    fail('TEAM_ADDRESS_INVALID');
  }
  const states = statesOf(value);
  for (const state of states) {
    if (!hasPathPrefix(target, state.role)) continue;
    if (state.mode === 'native') return target;
    if (state.mode === 'removed') fail('TEAM_MEMBER_REMOVED');
    if (state.mode !== 'addressable') fail('TEAM_ROLE_ADDRESS_UNAVAILABLE');
    const suffix = suffixAfter(target, state.role);
    if (suffix === '') return state.currentId;
    if (typeof state.currentName !== 'string' || state.currentName.length === 0) {
      fail('TEAM_ROLE_ADDRESS_UNAVAILABLE');
    }
    return `${state.currentName}/${suffix}`;
  }
  for (const state of states) {
    if (state.retiredIds.has(target)) fail('TEAM_MEMBER_RETIRED');
    for (const name of state.physicalNames) {
      if (name !== state.role && hasPathPrefix(target, name)) fail('TEAM_PHYSICAL_ADDRESS_FORBIDDEN');
    }
    if (state.mode !== 'addressable' && target === state.currentId) fail('TEAM_MEMBER_RETIRED');
  }
  return target;
}

/** Project the append-only native catalog onto stable logical role paths. */
export function projectLogicalTeamAgents(value, entries) {
  const envelope = !Array.isArray(entries);
  if (envelope && (!entries || typeof entries !== 'object'
    || Object.keys(entries).sort().join(',') !== 'agents,limit,running'
    || !Number.isSafeInteger(entries.running) || entries.running < 0
    || !Number.isSafeInteger(entries.limit) || entries.limit < 1
    || !Array.isArray(entries.agents))) fail('TEAM_ADDRESS_NATIVE_RESULT_INVALID');
  const rows = envelope ? entries.agents : entries;
  const states = statesOf(value);
  const projected = [];
  for (const entry of rows) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.name !== 'string') {
      fail('TEAM_ADDRESS_NATIVE_RESULT_INVALID');
    }
    const projection = projectionFor(states, entry.name);
    if (!projection.managed) projected.push(entry);
    else if (projection.name !== undefined) projected.push({ ...entry, name: projection.name });
  }
  // Capacity comes from the native tree pool, including pending reservations.
  // Visible catalog length cannot substitute for its running/limit values.
  return envelope ? { ...entries, agents: projected } : projected;
}

/** Project native descendant rows before the original list_agents body renders them. */
export function projectLogicalTeamDescendants(value, entries) {
  if (!Array.isArray(entries)) fail('TEAM_ADDRESS_NATIVE_RESULT_INVALID');
  const states = statesOf(value);
  const projected = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || typeof entry.id !== 'string' || (entry.path !== undefined && typeof entry.path !== 'string')) {
      fail('TEAM_ADDRESS_NATIVE_RESULT_INVALID');
    }
    const retired = states.some(state => state.retiredIds.has(entry.id)
      || (state.mode !== 'addressable' && state.currentId === entry.id));
    if (retired) continue;
    if (entry.path === undefined) {
      projected.push(entry);
      continue;
    }
    const projection = projectionFor(states, entry.path);
    if (!projection.managed) projected.push(entry);
    else if (projection.name !== undefined) {
      const slash = projection.name.lastIndexOf('/');
      projected.push({ ...entry, path: projection.name,
        ...(entry.name === undefined ? {} : { name: slash < 0 ? projection.name : projection.name.slice(slash + 1) }) });
    }
  }
  return projected;
}

/** Project only an active member's self/parent label; Standby identity stays physical for ACK. */
export function projectLogicalTeamName(value, name) {
  if (typeof name !== 'string') fail('TEAM_ADDRESS_NATIVE_RESULT_INVALID');
  const projection = projectionFor(statesOf(value), name);
  return projection.name ?? name;
}

/**
 * Isolated subagent-service view used only by the original native control plugin.
 * Native delivery, interruption, authorization and lifecycle methods stay bound
 * to the original service; only model-facing names/catalog rows are projected.
 */
export function createLogicalSubagents(nativeSubagents, { readRecord, fixedRootId, assertCurrent } = {}) {
  if (!nativeSubagents || typeof nativeSubagents.resolveName !== 'function' || typeof nativeSubagents.listDescendants !== 'function'
    || typeof nativeSubagents.namesOf !== 'function' || typeof readRecord !== 'function') {
    fail('TEAM_ADDRESS_HOST_UNAVAILABLE');
  }
  const { current, recordForRoot, recordForCaller } = recordAccess(nativeSubagents,
    { readRecord, fixedRootId, assertCurrent });
  const bound = new Map();
  return new Proxy(Object.create(null), {
    get(_target, property) {
      // This facade is a distinct isolated service view.  Forwarding Cordis'
      // tracker would make getTraceable wrap it as the original Service and
      // read native prototype methods without entering this proxy's traps.
      if (property === CORDIS_TRACKER || property === CORDIS_ORIGINAL) return undefined;
      if (property === 'resolveName') return async (caller, name, signal) => {
        const { record } = recordForCaller(caller);
        try { return await nativeSubagents.resolveName(caller, resolveLogicalTeamTarget(record, name), signal); }
        finally { current(); }
      };
      if (property === 'listDescendants') return async (rootId, signal) => {
        current();
        const record = recordForRoot(rootId);
        let rows;
        try { rows = await nativeSubagents.listDescendants(rootId, signal); }
        finally { current(); }
        return projectLogicalTeamDescendants(record, rows);
      };
      if (property === 'namesOf') return agent => {
        const { record } = recordForCaller(agent);
        const names = nativeSubagents.namesOf(agent);
        current();
        return {
          self: projectLogicalTeamName(record, names.self),
          ...(names.parent === undefined ? {} : { parent: projectLogicalTeamName(record, names.parent) }),
        };
      };
      const value = Reflect.get(nativeSubagents, property, nativeSubagents);
      if (typeof value !== 'function') return value;
      let callable = bound.get(value);
      if (callable === undefined) {
        callable = guardedServiceMethod(nativeSubagents, value, current);
        bound.set(value, callable);
      }
      return callable;
    },
  });
}

function logicalTaskOwner(states, task) {
  if (!task || typeof task !== 'object' || Array.isArray(task)) fail('TEAM_ADDRESS_NATIVE_RESULT_INVALID');
  if (task.ownerId === undefined) return task;
  if (typeof task.ownerId !== 'string'
    || (task.ownerName !== undefined && typeof task.ownerName !== 'string')) {
    fail('TEAM_ADDRESS_NATIVE_RESULT_INVALID');
  }
  for (const state of states) {
    if (state.currentId === task.ownerId || state.retiredIds.has(task.ownerId)) {
      return { ...task, ownerName: state.role };
    }
  }
  if (task.ownerName === undefined) return task;
  let matched;
  for (const state of states) {
    for (const physical of state.physicalNames) {
      if (hasPathPrefix(task.ownerName, physical)
        && (matched === undefined || physical.length > matched.physical.length)) matched = { state, physical };
    }
  }
  if (matched === undefined) return task;
  const suffix = suffixAfter(task.ownerName, matched.physical);
  return { ...task, ownerName: suffix === '' ? matched.state.role : `${matched.state.role}/${suffix}` };
}

/** Isolated Team-service view that only normalizes model-visible owner names. */
export function createLogicalAgentTeams(nativeAgentTeams, nativeSubagents,
  { readRecord, fixedRootId, assertCurrent, assertSubagentsCurrent } = {}) {
  const methods = ['isEnabled', 'createTask', 'getTask', 'listTasks', 'updateTask'];
  if (!nativeAgentTeams || methods.some(method => typeof nativeAgentTeams[method] !== 'function')) {
    fail('TEAM_ADDRESS_HOST_UNAVAILABLE');
  }
  const { recordForCaller } = recordAccess(nativeSubagents,
    { readRecord, fixedRootId, assertCurrent: assertSubagentsCurrent });
  const current = () => {
    if (assertCurrent !== undefined && !sameService(assertCurrent(), nativeAgentTeams)) {
      fail('TEAM_ADDRESS_HOST_CHANGED');
    }
  };
  const project = (caller, task) => {
    current();
    return logicalTaskOwner(statesOf(recordForCaller(caller).record), task);
  };
  const bound = new Map();
  return new Proxy(Object.create(null), {
    get(_target, property) {
      if (property === CORDIS_TRACKER || property === CORDIS_ORIGINAL) return undefined;
      if (property === 'createTask' || property === 'updateTask') return async (caller, ...args) => {
        current();
        return project(caller, await nativeAgentTeams[property](caller, ...args));
      };
      if (property === 'getTask') return (caller, ...args) => {
        current();
        return project(caller, nativeAgentTeams.getTask(caller, ...args));
      };
      if (property === 'listTasks') return caller => {
        current();
        const tasks = nativeAgentTeams.listTasks(caller);
        current();
        if (!Array.isArray(tasks)) fail('TEAM_ADDRESS_NATIVE_RESULT_INVALID');
        return tasks.map(task => project(caller, task));
      };
      const value = Reflect.get(nativeAgentTeams, property, nativeAgentTeams);
      if (typeof value !== 'function') return value;
      let callable = bound.get(value);
      if (callable === undefined) {
        callable = guardedServiceMethod(nativeAgentTeams, value, current);
        bound.set(value, callable);
      }
      return callable;
    },
  });
}

const CONTROL_NAMES = Object.freeze(['list_agents', 'send_message', 'wait_agent']);
const TASK_NAMES = Object.freeze(['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']);
const OFFICIAL_NATIVE_CONTROL_MODULE = '@deepseek-ai/dsh-tool-subagent-control';
const reusableLogicalTeamTaskDelegates = new WeakMap();

/** True only for the exact task delegate minted by this addressing module. */
export function isReusableLogicalTeamTaskDelegate(definition) {
  return definition !== null && (typeof definition === 'object' || typeof definition === 'function')
    && reusableLogicalTeamTaskDelegates.has(definition);
}

/**
 * Re-register one exact delegate with its original Team-mode activation.
 * The private activation remains step-visible here, while the frozen delegate
 * repeats the same check in its body. Lookalike or copied definitions fail.
 */
export function registerReusableLogicalTeamTaskDelegate(ctx, definition) {
  if (!ctx || typeof ctx.tools?.register !== 'function') fail('TEAM_ADDRESS_NATIVE_CONTROL_UNAVAILABLE');
  const when = isReusableLogicalTeamTaskDelegate(definition)
    ? reusableLogicalTeamTaskDelegates.get(definition) : undefined;
  if (typeof when !== 'function') fail('TEAM_ADDRESS_NATIVE_CONTROL_UNAVAILABLE');
  return hostAdapter(ctx).registerConditional(ctx, definition, when, { configurable: true });
}

function nativeTeamEnabled(nativeAgentTeams, agent) {
  if (agent === undefined) return false;
  try { return nativeAgentTeams.isEnabled(agent) === true; }
  catch (error) {
    if (error?.name === 'SubagentError' && error.code === 'UNAUTHORIZED') return false;
    throw error;
  }
}

function delegatedTaskDefinition(definition, active) {
  if (!definition || typeof definition !== 'object' || typeof definition.execute !== 'function') {
    fail('TEAM_ADDRESS_NATIVE_CONTROL_UNAVAILABLE');
  }
  const descriptors = Object.getOwnPropertyDescriptors(definition);
  const original = descriptors.execute;
  if (!original || typeof original.value !== 'function') fail('TEAM_ADDRESS_NATIVE_CONTROL_UNAVAILABLE');
  descriptors.execute = { configurable: original.configurable, enumerable: original.enumerable,
    writable: original.writable, value: async (args, exec) => {
      if (!active(exec?.agent)) fail('TEAM_TASKS_UNAVAILABLE');
      return definition.execute(args, exec);
    } };
  return Object.freeze(Object.create(Object.getPrototypeOf(definition), descriptors));
}

const scopeParentBindings = new WeakMap();

function bindOwnedScopeParent(scopeApi, key, parent) {
  const previous = scopeApi.scopeParentOf(key);
  let owned = scopeParentBindings.get(key);
  if (owned === undefined) {
    const binding = scopeApi.bindScopeParent(key, parent);
    if (!binding || typeof binding.rebind !== 'function') fail('TEAM_ADDRESS_HOST_CONTRACT_UNAVAILABLE');
    owned = { scopeApi, binding, current: parent, active: true };
    scopeParentBindings.set(key, owned);
  } else {
    if (owned.scopeApi !== scopeApi || owned.active) fail('TEAM_ADDRESS_LAYER_OCCUPIED');
    owned.binding.rebind(parent);
    owned.current = parent;
    owned.active = true;
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    if (!owned.active || owned.current !== parent) return;
    // dsh-scope intentionally keeps parent keys bound after fiber disposal;
    // only the original binding may safely restore and later re-link this key.
    owned.binding.rebind(previous);
    owned.current = previous;
    owned.active = false;
  };
}

function bridgeNativeControl(ctx, nativeSubagents, settings, bridgedDefinitions) {
  return async (exec, next) => {
    if (!bridgedDefinitions.has(exec.name)) return next();
    const current = () => {
      if (!sameService(ctx.get('subagents'), nativeSubagents)) fail('TEAM_ADDRESS_HOST_CHANGED');
    };
    const checkedNext = async () => { try { return await next(); } finally { current(); } };
    current();
    const caller = exec.agent;
    if (caller === undefined) return checkedNext();
    // Bind argument rewriting to the exact official definition admitted at
    // install time and to this step's live activation.  A later Agent-local
    // shadow (including one installed while approval is pending) must not
    // inherit logical-name authority merely by reusing the tool name.
    const selected = exec.toolSet === undefined
      ? ctx.tools.executable(exec.name, caller)
      : ctx.tools.get(exec.name, caller, exec.toolSet);
    if (selected !== bridgedDefinitions.get(exec.name)) {
      fail('TEAM_ADDRESS_NATIVE_CONTROL_UNAVAILABLE');
    }
    if (exec.name === 'wait_agent') return checkedNext();
    const root = nativeSubagents.rootOf(caller);
    const record = readReplacementRow(settings, root.id).value;
    const logicalArguments = exec.arguments;
    if (!logicalArguments || typeof logicalArguments !== 'object' || Array.isArray(logicalArguments)) {
      fail('TEAM_ADDRESS_NATIVE_RESULT_INVALID');
    }
    if (exec.name === 'send_message') {
      exec.arguments = { ...logicalArguments,
        agent: resolveLogicalTeamTarget(record, logicalArguments.agent) };
    }
    let result;
    try {
      result = await checkedNext();
    } finally {
      exec.arguments = logicalArguments;
    }
    if (result?.isError === true) return result;
    if (!result || result.isError !== false) fail('TEAM_ADDRESS_NATIVE_RESULT_INVALID');
    const value = exec.name === 'list_agents'
      ? projectLogicalTeamAgents(record, result.value) : result.value;
    // Returning a detached success makes the native pipeline validate and
    // render again after the logical arguments are restored.  The exact Host
    // definition/body still owns execution and output schemas.
    return { isError: false, value,
      ...(result.additionalContexts === undefined ? {} : { additionalContexts: result.additionalContexts }) };
  };
}

/** Mount the physical native control module against an isolated logical-name view. */
export async function mountLogicalNativeControl(ctx,
  { fixedRootId, interrupt = false, tasks = false, bridgeDefinitions } = {}, host) {
  if (!ctx || typeof ctx.isolate !== 'function' || typeof ctx.provide !== 'function'
    || typeof ctx.plugin !== 'function' || typeof ctx.get !== 'function' || typeof ctx.effect !== 'function'
    || (bridgeDefinitions !== undefined
      && (typeof ctx.on !== 'function' || typeof ctx.tools?.executable !== 'function'))
    || typeof ctx.tools?.get !== 'function' || typeof host?.controlModule?.apply !== 'function'
    || (tasks && typeof host?.taskModule?.apply !== 'function')
    || typeof host?.scopeApi?.scopeOf !== 'function' || typeof host.scopeApi.createScope !== 'function'
    || typeof host.scopeApi.bindScopeParent !== 'function'
    || typeof host.scopeApi.scopeParentOf !== 'function') fail('TEAM_ADDRESS_HOST_UNAVAILABLE');
  const adapter = host.adapter ?? hostAdapter(ctx);
  bindHostContext(ctx, adapter);
  const key = host.scopeApi.scopeOf(ctx);
  if (key === undefined) fail('TEAM_ADDRESS_SCOPE_UNAVAILABLE');
  const bridgedDefinitions = bridgeDefinitions === undefined ? new Map()
    : bridgeDefinitions instanceof Map ? new Map(bridgeDefinitions)
      : fail('TEAM_ADDRESS_NATIVE_CONTROL_UNAVAILABLE');
  if (bridgedDefinitions.size !== 0 && (bridgedDefinitions.size !== CONTROL_NAMES.length
    || CONTROL_NAMES.some(name => bridgedDefinitions.get(name)?.name !== name))) {
    fail('TEAM_ADDRESS_NATIVE_CONTROL_UNAVAILABLE');
  }
  const nativeSubagents = ctx.get('subagents'), settings = ctx.get('settings');
  const nativeAgentTeams = tasks ? ctx.get('agentTeams') : undefined;
  const logicalSubagents = createLogicalSubagents(nativeSubagents, {
    fixedRootId,
    readRecord(rootId) {
      return readReplacementRow(settings, rootId, { requirePartition: fixedRootId !== undefined }).value;
    },
    assertCurrent: () => ctx.get('subagents'),
  });
  const logicalAgentTeams = tasks ? createLogicalAgentTeams(nativeAgentTeams, nativeSubagents, {
    fixedRootId,
    readRecord(rootId) {
      return readReplacementRow(settings, rootId, { requirePartition: fixedRootId !== undefined }).value;
    },
    assertCurrent: () => ctx.get('agentTeams'),
    assertSubagentsCurrent: () => ctx.get('subagents'),
  }) : undefined;
  // A Loader row calls this while its own fiber is still initializing. Publish
  // the isolated service from a settled backing scope, then make that scope the
  // Preset's public ancestor. Providing into the initializing row itself leaves
  // the native control injection pending and publishes no tool definitions.
  const nativeKey = {}, nativeScope = host.scopeApi.createScope(ctx, nativeKey);
  await nativeScope.ctx.fiber;
  let delegateScope, isolated;
  const names = [...(interrupt ? [...CONTROL_NAMES, 'interrupt_agent'] : CONTROL_NAMES),
    ...(tasks ? TASK_NAMES : [])];
  const bridgedNames = new Set(bridgedDefinitions.keys());
  const before = new Map(names.map(name => [name, adapter.get(ctx, name, key)]));
  const fibers = [], releases = [];
  try {
    let parentKey = nativeKey;
    if (tasks) {
      const delegateKey = {};
      delegateScope = host.scopeApi.createScope(nativeScope.ctx, delegateKey, { parent: nativeKey });
      await delegateScope.ctx.fiber;
      parentKey = delegateKey;
    }
    const restoreParent = bindOwnedScopeParent(host.scopeApi, key, parentKey);
    releases.push(ctx.effect(() => restoreParent, 'dsh-team-address-parent'));
    isolated = nativeScope.ctx.isolate('subagents');
    if (tasks) isolated = isolated.isolate('agentTeams');
    releases.push(isolated.provide('subagents', logicalSubagents));
    if (tasks) releases.push(isolated.provide('agentTeams', logicalAgentTeams));
    if (bridgedDefinitions.size !== 0) releases.push(ctx.on('tools/execute',
      bridgeNativeControl(ctx, nativeSubagents, settings, bridgedDefinitions)));
    fibers.push(isolated.plugin(host.controlModule, { interrupt }));
    await fibers.at(-1);
    if (tasks) {
      const captured = await adapter.mountModule(isolated, host.taskModule, {});
      fibers.push(captured.fiber);
      const taskDefinitions = new Map(captured.definitions().map(definition => [definition.name, definition]));
      // The physical Team plugin owns schemas, rendering, CAS and bodies.  Its
      // private `when` registration is not part of ToolDefinition, so publish
      // a thin delegate whose exact reuse contract carries that predicate into
      // a role Preset and repeats it inside the body too.
      // Agent scopes remain below this ancestor and retain final masks/guards.
      for (const name of TASK_NAMES) {
        const definition = taskDefinitions.get(name);
        const active = agent => {
          if (!sameService(ctx.get('agentTeams'), nativeAgentTeams)) fail('TEAM_ADDRESS_HOST_CHANGED');
          return nativeTeamEnabled(nativeAgentTeams, agent);
        };
        const delegated = delegatedTaskDefinition(definition, active);
        const when = ({ agent }) => active(agent);
        reusableLogicalTeamTaskDelegates.set(delegated, when);
        releases.push(adapter.registerConditional(delegateScope.ctx, delegated, when, { configurable: true }));
      }
    }
    for (const name of names) {
      const definition = adapter.get(ctx, name, key);
      const bridged = bridgedNames.has(name);
      if (!definition || definition.name !== name
        || (bridged
          ? definition !== before.get(name) || definition !== bridgedDefinitions.get(name)
          : definition === before.get(name))) {
        fail('TEAM_ADDRESS_NATIVE_CONTROL_UNAVAILABLE');
      }
    }
  } catch (error) {
    for (const fiber of fibers.reverse()) {
      try { await fiber?.dispose(); } catch { /* Preserve the admission failure. */ }
    }
    for (const release of releases.reverse()) {
      try { await release(); } catch { /* Preserve the admission failure. */ }
    }
    try { await delegateScope?.dispose(); } catch { /* Preserve the admission failure. */ }
    try { await nativeScope.dispose(); } catch { /* Preserve the admission failure. */ }
    throw error;
  }
}

const rootInstalls = new WeakMap();
const ROOT_ADDRESS_INJECT = Object.freeze([
  'tools', 'subagents', 'agents', 'systemPrompt', 'agentTeams', 'settings', 'agentPresets',
]);

/**
 * Registry Hosts expose immutable invocation arguments. Put the official
 * controls in the exact Agent's own scope, with the logical service view,
 * rather than rewriting an invocation admitted for an ancestor's definition.
 * The Host pipeline still owns lookup, approval, cancellation and rendering.
 */
function startAgentRootInstall(ctx, agent, presetKey, host) {
  const adapter = host.adapter;
  bridgeControlForPreset(ctx, agent, presetKey);
  for (const name of [...CONTROL_NAMES, 'interrupt_agent', ...TASK_NAMES]) {
    const own = adapter.unconditional(ctx, name, agent);
    const inherited = adapter.unconditional(ctx, name, presetKey);
    if (own !== inherited) fail('TEAM_ADDRESS_LAYER_OCCUPIED');
  }
  const entry = { owners: new WeakSet(), refs: 0, addon: undefined, disposing: undefined };
  entry.install = (async () => {
    const addon = adapter.rootContext(ctx).plugin({ name: 'dsh-team-agent-addressing',
      inject: ROOT_ADDRESS_INJECT,
      async apply(injected) {
        bindHostContext(injected, adapter);
        const nativeSubagents = injected.get('subagents'), nativeAgentTeams = injected.get('agentTeams');
        const settings = injected.get('settings');
        const readRecord = rootId => readReplacementRow(settings, rootId).value;
        const logicalSubagents = createLogicalSubagents(nativeSubagents, {
          fixedRootId: agent.id, readRecord, assertCurrent: () => injected.get('subagents'),
        });
        const logicalTeams = createLogicalAgentTeams(nativeAgentTeams, nativeSubagents, {
          fixedRootId: agent.id, readRecord, assertCurrent: () => injected.get('agentTeams'),
          assertSubagentsCurrent: () => injected.get('subagents'),
        });
        const backing = host.scopeApi.createScope(injected, {});
        await backing.ctx.fiber;
        const isolated = backing.ctx.isolate('subagents').isolate('agentTeams');
        isolated.provide('subagents', logicalSubagents);
        isolated.provide('agentTeams', logicalTeams);
        // Reusing the Agent key adds scoped contributions, not a new parent
        // binding. Its Host-owned preset ancestry and existing masks stay intact.
        const layer = host.scopeApi.createScope(isolated, agent);
        await layer.ctx.fiber;
        bindHostContext(layer.ctx, adapter);
        const mounted = [];
        try {
          mounted.push(layer.ctx.plugin(host.controlModule, { interrupt: true }));
          await mounted.at(-1);
          const protectedDefinitions = new Map([...CONTROL_NAMES, 'interrupt_agent']
            .map(name => [name, adapter.get(layer.ctx, name, agent)]));
          // Capture the module's public registry contribution while mounting it
          // privately. Its unscoped catalog includes disabled Team tools without
          // pretending the opaque Preset key is an Agent.
          const tasks = await adapter.mountModule(isolated, host.taskModule, {});
          mounted.push(tasks.fiber);
          const definitions = new Map(tasks.definitions().map(definition => [definition.name, definition]));
          for (const name of TASK_NAMES) {
            const active = caller => {
              if (!sameService(injected.get('agentTeams'), nativeAgentTeams)
                || !sameService(injected.get('subagents'), nativeSubagents)) fail('TEAM_ADDRESS_HOST_CHANGED');
              return nativeTeamEnabled(nativeAgentTeams, caller);
            };
            const definition = delegatedTaskDefinition(definitions.get(name), active);
            const when = ({ agent: caller }) => active(caller);
            reusableLogicalTeamTaskDelegates.set(definition, when);
            adapter.registerConditional(layer.ctx, definition, when, { configurable: true });
            protectedDefinitions.set(name, definition);
          }
          for (const name of CONTROL_NAMES) {
            if (adapter.get(layer.ctx, name, agent)?.name !== name) fail('TEAM_ADDRESS_NATIVE_CONTROL_UNAVAILABLE');
          }
          // Own registrations normally bypass that scope's inherited masks.
          // A fresh descendant view makes these same contributions inherited,
          // so every root/ancestor mask is checked again at final dispatch,
          // including masks installed while approval was pending.
          for (const definition of protectedDefinitions.values()) adapter.guardDefinition(definition, agent);
          layer.ctx.tools.guard(exec => {
            if (exec.agent !== agent || !protectedDefinitions.has(exec.name)) return;
            if (adapter.selected(layer.ctx, exec) !== protectedDefinitions.get(exec.name)) {
              return { reason: 'TEAM_ADDRESS_TOOL_AUTHORITY_CHANGED',
                info: { name: 'TeamAddressingError', code: 'TEAM_ADDRESS_TOOL_AUTHORITY_CHANGED' } };
            }
          });
        } catch (error) {
          for (const fiber of mounted.reverse()) { try { await fiber.dispose(); } catch { /* Preserve cause. */ } }
          try { await layer.dispose(); } catch { /* Preserve cause. */ }
          try { await backing.dispose(); } catch { /* Preserve cause. */ }
          throw error;
        }
      } });
    entry.addon = addon;
    try { await addon; }
    catch (error) { await addon.dispose(); throw error; }
  })();
  rootInstalls.set(agent, entry);
  entry.install.catch(() => { if (rootInstalls.get(agent) === entry) rootInstalls.delete(agent); });
  return entry;
}

function bridgeControlForPreset(ctx, agent, presetKey) {
  const adapter = hostAdapter(ctx);
  const get = (name, scope) => adapter.get(ctx, name, scope);
  const occupiedControl = CONTROL_NAMES.filter(name => get(name, presetKey) !== get(name));
  const occupiedOther = ['interrupt_agent', ...TASK_NAMES]
    .filter(name => {
      const scoped = get(name, presetKey);
      // AgentToolRegistry's unscoped view declares disabled Team tools. An
      // absent scoped entry is not a competing Preset registration.
      return (!adapter.registry || scoped !== undefined) && scoped !== get(name);
    });
  if (occupiedControl.length === 0 && occupiedOther.length === 0) return undefined;
  if (occupiedOther.length !== 0 || occupiedControl.length !== CONTROL_NAMES.length) {
    fail('TEAM_ADDRESS_LAYER_OCCUPIED');
  }
  const registry = ctx.get('agentPresets');
  if (!registry || typeof registry.inspectCompositions !== 'function') fail('TEAM_ADDRESS_LAYER_OCCUPIED');
  const compositions = registry.inspectCompositions(agent.ctx);
  const composition = Array.isArray(compositions) && compositions.length === 1 ? compositions[0] : undefined;
  const modules = composition?.modules;
  const nativeControls = Array.isArray(modules)
    ? modules.filter(module => module?.moduleName === OFFICIAL_NATIVE_CONTROL_MODULE) : [];
  if (nativeControls.length !== 1 || !Array.isArray(composition?.leakedServices)
    || composition.leakedServices.length !== 0) fail('TEAM_ADDRESS_LAYER_OCCUPIED');
  const definitions = new Map(CONTROL_NAMES.map(name => [name, get(name, presetKey)]));
  if ([...definitions].some(([name, definition]) => definition?.name !== name)) {
    fail('TEAM_ADDRESS_LAYER_OCCUPIED');
  }
  return definitions;
}

function startRootInstall(ctx, presetKey, host, bridgeDefinitions) {
  const entry = { owners: new WeakSet(), refs: 0, addon: undefined, layer: undefined, disposing: undefined };
  entry.install = (async () => {
    const addon = host.adapter.rootContext(ctx).plugin({ name: 'dsh-team-root-addressing', inject: ROOT_ADDRESS_INJECT,
      async apply(injected) {
        const layer = host.scopeApi.createScope(injected, presetKey);
        entry.layer = layer;
        try {
          await mountLogicalNativeControl(layer.ctx,
            { interrupt: true, tasks: true, bridgeDefinitions }, host);
        } catch (error) {
          await layer.dispose();
          throw error;
        }
      } });
    entry.addon = addon;
    try {
      await addon;
    } catch (error) {
      await addon.dispose();
      throw error;
    }
  })();
  rootInstalls.set(presetKey, entry);
  entry.install.catch(() => {
    if (rootInstalls.get(presetKey) === entry) rootInstalls.delete(presetKey);
  });
  return entry;
}

async function releaseRootInstall(presetKey, entry, ctx) {
  if (!entry.owners.delete(ctx)) return;
  entry.refs--;
  if (entry.refs !== 0) return;
  entry.disposing ??= (async () => {
    try { await entry.install; } catch { return; }
    await entry.addon?.dispose();
  })().finally(() => {
    if (rootInstalls.get(presetKey) === entry) rootInstalls.delete(presetKey);
  });
  await entry.disposing;
}

/**
 * Install one generic logical-name layer on the root Agent's shared Preset.
 * The layer derives the caller's root for every invocation, so one retained
 * Preset generation safely serves multiple independent current-team roots.
 */
export async function installRootAddressing(ctx, agent, host) {
  host ??= await nativeRoleControlFromHost();
  if (!agent?.ctx || typeof host?.adapter?.rootContext !== 'function'
    || typeof ctx.effect !== 'function' || typeof ctx.get !== 'function' || typeof ctx.tools?.get !== 'function'
    || typeof host?.scopeApi?.scopeOf !== 'function'
    || typeof host.scopeApi.scopeParentOf !== 'function' || typeof host.scopeApi.createScope !== 'function') {
    fail('TEAM_ADDRESS_HOST_UNAVAILABLE');
  }
  const agentKey = host.scopeApi.scopeOf(agent.ctx);
  const presetKey = agentKey === undefined ? undefined : host.scopeApi.scopeParentOf(agentKey);
  if (agentKey !== agent || presetKey === undefined) fail('TEAM_ADDRESS_SCOPE_UNAVAILABLE');
  bindHostContext(ctx, host.adapter);
  const installKey = host.adapter.registry ? agent : presetKey;
  let entry = rootInstalls.get(installKey);
  if (entry?.disposing !== undefined) {
    await entry.disposing;
    entry = rootInstalls.get(installKey);
  }
  entry ??= host.adapter.registry ? startAgentRootInstall(ctx, agent, presetKey, host)
    : startRootInstall(ctx, presetKey, host, bridgeControlForPreset(ctx, agent, presetKey));
  if (!entry.owners.has(ctx)) {
    entry.owners.add(ctx);
    entry.refs++;
    try {
      ctx.effect(() => async () => releaseRootInstall(installKey, entry, ctx), 'dsh-team-root-addressing');
    } catch (error) {
      await releaseRootInstall(installKey, entry, ctx);
      throw error;
    }
  }
  await entry.install;
}
