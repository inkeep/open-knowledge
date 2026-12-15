import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { defineResource, type Resource, type ResourceParam } from './resource';
import { popularSkills } from './resources/popular-skills';
import { v1 } from './sources';

type Equal<A, B> =
  (<V>() => V extends A ? 1 : 2) extends <V>() => V extends B ? 1 : 2 ? true : false;

declare function resourceValue<T, P extends readonly ResourceParam[]>(resource: Resource<T, P>): T;
declare function resourceParams<T, P extends readonly ResourceParam[]>(resource: Resource<T, P>): P;

const headings = defineResource({
  name: 'type-test-headings',
  version: 1,
  scope: 'project',
  source: v1(
    (api) => api.brains.documents.headings.list,
    ({ brainId }, documentId: string) => ({ brainId, documentId }),
  ),
});

const headingsValue = resourceValue(headings);
const headingsParams = resourceParams(headings);

export const headingsValueIsTheProcedureOutput: Equal<
  typeof headingsValue,
  PublicApiOutputs['brains']['documents']['headings']['list']
> = true;

export const headingsParamsAreTheInputRest: Equal<typeof headingsParams, [documentId: string]> =
  true;

const accountSettings = defineResource({
  name: 'type-test-account-settings',
  version: 1,
  scope: 'account',
  source: v1(
    (api) => api.me.settings.get,
    (_connection) => undefined,
  ),
});

const accountSettingsValue = resourceValue(accountSettings);

export const accountValueIsTheProcedureOutput: Equal<
  typeof accountSettingsValue,
  PublicApiOutputs['me']['settings']['get']
> = true;

const skillsValue = resourceValue(popularSkills);
const skillsParams = resourceParams(popularSkills);

export const accountRegistryValueIsTheProcedureOutput: Equal<
  typeof skillsValue,
  PublicApiOutputs['skillRegistry']['list']
> = true;

export const accountRegistryParamsAreTheInputRest: Equal<typeof skillsParams, [limit: number]> =
  true;

// @ts-expect-error -- a resource declares one loader, so a fetch beside a source is refused.
export const fetchBesideSource = defineResource({
  name: 'type-test-both',
  version: 1,
  scope: 'account',
  fetch: async () => skillsValue,
  source: v1(
    (api) => api.skillRegistry.list,
    (_connection) => ({ limit: 24 }),
  ),
});

// @ts-expect-error -- a resource with neither fetch nor source has nothing to load.
export const noLoader = defineResource({ name: 'type-test-none', version: 1, scope: 'app' });

export const accountConnectionHasNoBrain = v1(
  (api) => api.me.settings.get,
  // @ts-expect-error -- an account procedure's connection carries no brain id.
  ({ brainId }) => brainId,
);
