import {
  AccountLinksSchema,
  ApiConfigSuccessSchema,
  LocalIdentitySchema,
} from '@inkeep/openknowledge-core/config-api';
import { z } from 'zod';
import type { RouteConfig } from './api-contract.ts';
import { apiValidationResponses } from './http/fetch-request.ts';
import { apiProblemRef } from './http/fetch-response.ts';

export const CONFIG_CREDENTIALS =
  'A local server accepts requests from this machine under its ingress rules without a credential. On Cloud, use a `/v1` access token or the web app’s account session cookie. Both require current access to the selected brain. See `ProjectBearer` and `ProjectSession` in the brain API document.';

const methodPolicy = `This path supports GET, HEAD and OPTIONS. Other methods return 405 with Allow: GET, HEAD. ${CONFIG_CREDENTIALS}`;

const configRequest = { query: z.object({}) };
const readErrors = {
  ...apiValidationResponses(configRequest),
  403: apiProblemRef('Forbidden'),
  405: apiProblemRef('MethodNotAllowed'),
};
const headErrors = {
  ...apiValidationResponses(configRequest, true),
  403: apiProblemRef('Forbidden', true),
  405: apiProblemRef('MethodNotAllowed', true),
};

export type { AccountLinks } from '@inkeep/openknowledge-core/config-api';

export const ConfigApiResponseSchema = ApiConfigSuccessSchema.extend({
  singleFile: z.boolean(),
  runtimeProfile: z.literal('store-backed'),
  commentsProvider: z.literal('sqlite-comments-v1').optional(),
  suspendHiddenCollaboration: z.boolean().optional(),
  collabLiveness: z.enum(['ping']).optional(),
  agentThreads: z.boolean().optional().meta({
    description: 'Omission means support for agent threads is still unknown.',
  }),
  serverSkillMoves: z.boolean().optional(),
  projectName: z.string().min(1).optional(),
  account: AccountLinksSchema.optional(),
  localIdentity: LocalIdentitySchema.optional(),
}).meta({ id: 'ConfigBootstrap' });

export const configGetOperation = {
  method: 'get',
  description: methodPolicy,
  request: configRequest,
  path: '/api/config',
  responses: {
    200: {
      content: { 'application/json': { schema: ConfigApiResponseSchema } },
      description: 'Runtime connection configuration.',
    },
    ...readErrors,
  },
} as const satisfies RouteConfig;

export const configHeadOperation = {
  method: 'head',
  description: methodPolicy,
  request: configRequest,
  path: configGetOperation.path,
  responses: {
    200: { description: 'Runtime connection configuration headers.' },
    ...headErrors,
  },
} as const satisfies RouteConfig;

export const configApiPaths = [configGetOperation.path] as const;
