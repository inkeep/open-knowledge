import { defineResource } from '../resource';
import { v1EveryPage } from '../sources';

export const backlinks = defineResource({
  name: 'backlinks',
  version: 1,
  scope: 'project',
  channels: ['files', 'backlinks', 'local-targets'],
  source: v1EveryPage(
    (api) => api.brains.links.backlinks.list,
    ({ brainId }, path: string) => ({ brainId, path }),
    { order: (a, b) => a.path.localeCompare(b.path) },
  ),
});
