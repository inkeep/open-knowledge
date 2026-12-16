import { OPENKNOWLEDGE_PLUGINS_REPO } from '@inkeep/openknowledge-core/constants/skills';
import { defineResource, seconds } from '../resource';
import { v1 } from '../sources';

export const discoveredSkills = defineResource({
  name: 'discovered-skills',
  version: 4,
  scope: 'account',
  fresh: seconds(300),
  source: v1(
    (api) => api.skillRegistry.discover,
    (_connection) => ({ source: OPENKNOWLEDGE_PLUGINS_REPO }),
  ),
});
