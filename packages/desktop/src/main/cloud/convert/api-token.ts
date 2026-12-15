import { parseCloudBrainUrl } from '@inkeep/openknowledge-core';
import { accountTokenOrThrow } from '@inkeep/openknowledge-core/cloud-auth';
import type { FrontDoorAuth } from '../front-door-auth.ts';
import type { ConvertBearer } from './coordinator.ts';

export async function getConvertApiToken(input: {
  readonly projectUrl: string;
  readonly frontDoor: Pick<FrontDoorAuth, 'apiToken'>;
}): Promise<ConvertBearer> {
  const brain = parseCloudBrainUrl(input.projectUrl);
  if (!brain) throw new Error('The cloud brain URL is invalid.');
  const token = accountTokenOrThrow(
    await input.frontDoor.apiToken(brain.origin, {
      interactive: false,
    }),
  );
  if (token === null)
    throw Object.assign(new Error('Sign in to OpenKnowledge Cloud again.'), {
      code: 'sign-in-required',
    });
  return { accessToken: token.accessToken, expiresAt: token.expiresAt };
}
