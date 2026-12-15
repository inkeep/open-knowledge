import { type CloudAccountRef, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { installClients } from '../data/clients/installed-clients';
import { createWebClients } from '../data/clients/web-clients';
import { bindPageAccount, resetPageAccountForTests } from '../page-account';

const server = parseCloudServer('https://app.openknowledge.com');
if (server === undefined) throw new Error('the fixture server was refused');

export const SIGNED_IN_ACCOUNT: CloudAccountRef = { server, accountId: 'usr_recorder' };

export function showSignedInCloudPage(): void {
  installClients(
    createWebClients({
      cloudServer: SIGNED_IN_ACCOUNT.server,
      onSignedIn: () => {},
    }),
  );
  resetPageAccountForTests();
  bindPageAccount(SIGNED_IN_ACCOUNT.accountId);
}

export function leaveSignedInCloudPage(): void {
  resetPageAccountForTests();
}
