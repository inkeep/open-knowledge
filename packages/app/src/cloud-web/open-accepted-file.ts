import { type NavigationOrder, openSharedFile } from './brain-switch';
import { sharedFileTarget } from './shared-file-target';
import { rereadSharedFiles } from './shell-data';

export async function openAcceptedFile(
  router: Parameters<typeof openSharedFile>[0],
  accountId: string,
  address: string,
  name: string,
  order: NavigationOrder,
): Promise<void> {
  if (order.superseded()) return;
  const target = sharedFileTarget(address);
  if (target === null) {
    window.location.assign(address);
    return;
  }
  await rereadSharedFiles(accountId).catch(() => undefined);
  if (order.superseded()) return;
  await openSharedFile(router, { ...target, name, focus: 'heading' }, order.attempt());
}
