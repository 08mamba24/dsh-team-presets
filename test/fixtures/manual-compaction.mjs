export const MANUAL_COMPACTION_GROUP = {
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
