import type { OrphanMode } from '@inkeep/openknowledge-core/constants/graph';
import { defineResource } from '../resource';
import { v1EveryPage } from '../sources';

export const orphans = defineResource({
  name: 'orphans',
  version: 1,
  scope: 'project',
  channels: ['files', 'graph'],
  source: v1EveryPage(
    (api) => api.brains.links.orphans.list,
    ({ brainId }, mode: OrphanMode) => ({ brainId, mode }),
    { order: (a, b) => a.path.localeCompare(b.path) },
  ),
});
