import type { PublicApiHeader } from './define.ts';

export const FOLDER_SYNC_IDENTITY_HEADER = {
  protocol: 'openknowledge-folder-sync-protocol',
  binding: 'openknowledge-folder-sync-binding',
} as const;

export const FOLDER_SYNC_UPGRADE_REQUIRED = 'upgrade-required';

export const FOLDER_SYNC_UPGRADE_REQUIRED_CLOSE_CODE = 4426;

export const FOLDER_SYNC_BINDING_NOT_CURRENT = 'binding-not-current';

export const FOLDER_SYNC_BINDING_NOT_CURRENT_CLOSE_CODE = 4409;

const FOLDER_SYNC_ADMISSION_REFUSAL_CLASSES = {
  'protocol-missing': FOLDER_SYNC_UPGRADE_REQUIRED,
  'protocol-unsupported': FOLDER_SYNC_UPGRADE_REQUIRED,
  'binding-missing': FOLDER_SYNC_UPGRADE_REQUIRED,
  'binding-malformed': FOLDER_SYNC_UPGRADE_REQUIRED,
  'evidence-missing': FOLDER_SYNC_UPGRADE_REQUIRED,
  'binding-not-found': FOLDER_SYNC_BINDING_NOT_CURRENT,
  'binding-revoked': FOLDER_SYNC_BINDING_NOT_CURRENT,
  'stale-incarnation': FOLDER_SYNC_BINDING_NOT_CURRENT,
  'operation-required': 'operation-required',
} as const;

export type FolderSyncAdmissionRefusal = keyof typeof FOLDER_SYNC_ADMISSION_REFUSAL_CLASSES;

export type FolderSyncAdmissionRefusalClass =
  (typeof FOLDER_SYNC_ADMISSION_REFUSAL_CLASSES)[FolderSyncAdmissionRefusal];

type SnakeCase<Value extends string> = Value extends `${infer Head}-${infer Tail}`
  ? `${Head}_${SnakeCase<Tail>}`
  : Value;

export type FolderSyncWireRefusal = SnakeCase<FolderSyncAdmissionRefusal>;

export type FolderSyncWireRefusalClass = SnakeCase<FolderSyncAdmissionRefusalClass>;

export function folderSyncWireName<Value extends string>(value: Value): SnakeCase<Value> {
  return value.replaceAll('-', '_') as SnakeCase<Value>;
}

export const FOLDER_SYNC_WIRE_REFUSALS = Object.keys(FOLDER_SYNC_ADMISSION_REFUSAL_CLASSES).map(
  (refusal) => folderSyncWireName(refusal as FolderSyncAdmissionRefusal),
) as [FolderSyncWireRefusal, ...FolderSyncWireRefusal[]];

export function folderSyncRefusalClass(
  refusal: FolderSyncAdmissionRefusal,
): FolderSyncAdmissionRefusalClass {
  return FOLDER_SYNC_ADMISSION_REFUSAL_CLASSES[refusal];
}

export function folderSyncSocketRefusal(refusal: FolderSyncAdmissionRefusal): {
  readonly close: typeof FOLDER_SYNC_UPGRADE_REQUIRED | typeof FOLDER_SYNC_BINDING_NOT_CURRENT;
  readonly code: number;
  readonly reason: string;
} {
  const refusalClass = folderSyncRefusalClass(refusal);
  const rebind = refusalClass === FOLDER_SYNC_BINDING_NOT_CURRENT;
  return {
    close: rebind ? FOLDER_SYNC_BINDING_NOT_CURRENT : FOLDER_SYNC_UPGRADE_REQUIRED,
    code: rebind
      ? FOLDER_SYNC_BINDING_NOT_CURRENT_CLOSE_CODE
      : FOLDER_SYNC_UPGRADE_REQUIRED_CLOSE_CODE,
    reason: `${refusalClass}:${refusal}`,
  };
}

export const FOLDER_SYNC_REFUSAL_REACTIONS = {
  upgrade_required:
    'This folder sync client must be updated before it can make this change: it sent no folder sync protocol or binding identity this server accepts. Nothing was applied, and retrying with the same client does not help. Update the client.',
  binding_not_current:
    'The folder sync binding this client named is not the calling account’s current binding for this brain: it was replaced, revoked or never registered. Nothing was applied, and updating the client does not help. Register the folder again, or continue with its replacement.',
  operation_required:
    'A current folder sync client makes this change only through a folder sync operation. Nothing was applied. Register it as an operation of a batch instead.',
} as const satisfies Record<FolderSyncWireRefusalClass, string>;

export const FOLDER_SYNC_IDENTITY_REQUIRED_MEANING =
  'Only the OpenKnowledge folder sync client with the current binding can make this change. Nothing was applied.';

export const PERMISSION_CHECKED_FIRST =
  'Cloud requests return `403` first if you lack permission or the workspace is read-only.';

function folderSyncHeaders(currentClient: string, order: string): readonly PublicApiHeader[] {
  return [
    {
      name: FOLDER_SYNC_IDENTITY_HEADER.protocol,
      description: `Folder sync protocol version from \`brains_folderSync_capabilities_get\`. Only the OpenKnowledge folder sync client uses this header. When enforcement is enabled, a missing or unsupported version returns \`409\` \`UPGRADE_REQUIRED\`.${order}`,
    },
    {
      name: FOLDER_SYNC_IDENTITY_HEADER.binding,
      description: `Only the OpenKnowledge folder sync client uses this header. It identifies the synced folder in the format \`<bindingId>.<incarnationId>\`. With enforcement enabled, a missing or malformed header returns \`409\` \`UPGRADE_REQUIRED\`. An outdated or unknown binding returns \`409\` \`FOLDER_SYNC_BINDING_NOT_CURRENT\`. See \`folderSyncRefusal\` for details. ${currentClient}${order}`,
    },
  ];
}

export function folderSyncRequestHeaders(currentClient: string): readonly PublicApiHeader[] {
  return folderSyncHeaders(currentClient, '');
}

export function guardedFolderSyncHeaders(currentClient: string): readonly PublicApiHeader[] {
  return folderSyncHeaders(currentClient, ` ${PERMISSION_CHECKED_FIRST}`);
}

const OPERATION_REQUIRED =
  'Clients with a current binding must use a folder sync operation for this change. Direct requests return `409` `FOLDER_SYNC_OPERATION_REQUIRED`.';

export const FOLDER_SYNC_OPERATION_ROUTE_HEADERS = guardedFolderSyncHeaders(OPERATION_REQUIRED);

export const FOLDER_SYNC_ADMITTED_ROUTE_HEADERS = guardedFolderSyncHeaders(
  'Clients with a current binding can call this endpoint.',
);

export const FOLDER_SYNC_EXECUTE_HEADERS: readonly PublicApiHeader[] = [
  {
    name: FOLDER_SYNC_IDENTITY_HEADER.protocol,
    description: `Folder sync protocol version from \`brains_folderSync_capabilities_get\`. Only the OpenKnowledge folder sync client uses this header. ${PERMISSION_CHECKED_FIRST}`,
  },
  {
    name: FOLDER_SYNC_IDENTITY_HEADER.binding,
    description: `Only the OpenKnowledge folder sync client uses this header. It identifies the current folder sync binding. See \`folderSyncRefusal\` for details. ${PERMISSION_CHECKED_FIRST}`,
  },
];
