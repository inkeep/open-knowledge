import { defineResource } from '../resource';
import { v1 } from '../sources';

export const hubs = defineResource({
  name: 'hubs',
  version: 1,
  scope: 'project',
  channels: ['files', 'graph'],
  source: v1(
    (api) => api.brains.links.hubs.list,
    ({ brainId }, limit: number) => ({ brainId, limit }),
  ),
});
