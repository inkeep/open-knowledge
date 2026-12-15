import { defineResource, seconds } from '../resource';
import { v1 } from '../sources';

export const popularSkills = defineResource({
  name: 'popular-skills',
  version: 2,
  scope: 'account',
  fresh: seconds(300),
  source: v1(
    (api) => api.skillRegistry.list,
    (_connection, limit: number) => ({ limit }),
  ),
});
