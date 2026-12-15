import { procedure } from './define.ts';

const route = {
  method: 'GET',
  path: '/v1/things',
  operationId: 'brains_things_list',
  summary: 'List things',
  description: 'Lists the things.',
} as const;
const account = { requires: { kind: 'authenticated-account' }, text: 'An account.' } as const;
const exempt = { exempt: 'The ID in the link is the secret.' } as const;
const loopback = {
  requires: { kind: 'local-server', admission: 'loopback' },
  text: 'Loopback.',
} as const;
const localRoute = { ...route, path: '/v1/local/things', tags: ['Things'] } as const;

const read = { stability: 'beta', effect: 'read' } as const;
const undeclared = { ...read, permission: account } as const;
const exemptSignedIn = { ...read, permission: exempt, credentials: 'api-client' } as const;
const signedInNone = { ...read, permission: account, credentials: 'none' } as const;
const localDeclared = { ...read, permission: loopback, credentials: 'api-client' } as const;

export function declarations() {
  procedure(route, { ...read, permission: account, credentials: 'api-client' });
  procedure(route, { ...read, permission: exempt, credentials: 'none' });
  procedure(localRoute, { ...read, permission: loopback });
  // @ts-expect-error a public operation declares its credential policy
  procedure(route, undeclared);
  // @ts-expect-error an operation exempt from sign-in takes no credential
  procedure(route, exemptSignedIn);
  // @ts-expect-error a signed-in operation names the credential it takes
  procedure(route, signedInNone);
  // @ts-expect-error a local operation's permission already names its admission
  procedure(localRoute, localDeclared);
}
