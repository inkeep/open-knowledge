import { defineResource } from '../resource';
import { v1EveryPage } from '../sources';

export const forwardLinks = defineResource({
  name: 'forward-links',
  version: 1,
  scope: 'project',
  channels: ['files', 'backlinks', 'local-targets'],
  source: v1EveryPage(
    (api) => api.brains.links.forward.list,
    ({ brainId }, path: string) => ({ brainId, path }),
  ),
});
