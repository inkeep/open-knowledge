import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import type { BrainDestination } from '@inkeep/openknowledge-core/shell-bridge';
import { notFound, redirect } from '@tanstack/react-router';
import { requestArrivalFocus } from '../brain-switch';
import { cloudBrainPath } from '../this-computer-paths';
import { arrivalHash, type CloudBrainSearch, finishArrival, prepareArrival } from './brain-arrival';
import { type CloudBrainArrival, type CloudBrainIdentity, classifyCloudBrain } from './brain-route';

export type UnshownCloudBrain = Exclude<CloudBrainArrival, { readonly kind: 'shown' }>;

export interface CloudBrainEntry {
  readonly brain: CloudBrainIdentity;
  readonly destination: BrainDestination | undefined;
  readonly arrival: UnshownCloudBrain;
}

export async function enterCloudBrain(
  brainId: string,
  search: CloudBrainSearch,
): Promise<CloudBrainEntry> {
  const parsedId = parseCloudBrainId(brainId);
  const server = search.server === undefined ? undefined : parseCloudServer(search.server);
  if (parsedId === undefined || server === undefined) throw notFound();
  const brain: CloudBrainIdentity = { host: 'cloud', server, brainId: parsedId };
  const { destination } = search;
  const arrival = await classifyCloudBrain(brain);
  if (arrival.kind === 'shown') {
    prepareArrival(brain, destination);
    finishArrival(brain, destination);
    throw redirect({
      to: '/$workspace/$brain/',
      params: { workspace: arrival.brain.workspace, brain: arrival.brain.brain },
      hash: arrivalHash(brain, destination)?.replace(/^#/, ''),
      replace: true,
    });
  }
  requestArrivalFocus(cloudBrainPath(parsedId));
  return { brain, destination, arrival };
}
