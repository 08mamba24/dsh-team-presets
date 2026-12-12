import { parseConfig } from './src/config.js';
import { nativeHostFromApp } from './src/host.js';
import { bindHostContext } from './src/host-adapter.js';
import { applyLive } from './src/driver.js';

export const name = 'native-subagent-live-one';
export const inject = ['commands', 'tools', 'agents', 'llm', 'subagents', 'agentPresets', 'sessionProjections', 'workingDirectory'];
export async function apply(ctx, config = {}) {
  const parsed = parseConfig(config);
  if (!parsed) return applyLive(ctx, config, null);
  const host = await nativeHostFromApp();
  bindHostContext(ctx, await host.loadAdapter());
  return applyLive(ctx, config, host.nativeSubagent);
}
