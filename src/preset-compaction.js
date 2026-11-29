/** Give each role its own engine. Startup admission rejects auxiliary summary requests. */
export function createPresetCompactionEntry() {
  return {
    id: 'compaction',
    name: 'cordis:group',
    group: true,
    isolate: { compaction: true },
    config: [{
      id: 'compaction-basic',
      name: '@deepseek-ai/dsh-compaction-basic',
      config: { auto: false },
    }],
  };
}
