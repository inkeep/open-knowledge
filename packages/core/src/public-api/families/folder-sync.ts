import * as z from 'zod';
import { isAbsoluteLinkTarget } from '../../link-target.ts';
import { ResourceIdSchemas } from '../../resource-ids.ts';
import { isPublicApiAnswerObject } from '../answer.ts';
import { editBrain } from '../brain/actions.ts';
import { StorageRefusalReasonsSchema } from '../capabilities.ts';
import { procedure } from '../define.ts';
import { BRAIN_ACCESS_CAUSES } from '../errors/causes/brain-access.ts';
import { FOLDER_SYNC_MANIFEST_RULES } from '../errors/causes/folder-sync.ts';
import { FOLDER_SYNC_ADMISSION_CAUSES } from '../errors/causes/folder-sync-admission.ts';
import { causes } from '../errors/causes/index.ts';
import {
  FOLDER_SYNC_LIMITS,
  FolderSyncBatchIdSchema,
  FolderSyncBindingIdSchema,
  FolderSyncClientIdSchema,
  FolderSyncServerIncarnationIdSchema,
  ISSUED_ID_DESCRIPTION,
} from '../folder-sync-ids.ts';
import { FOLDER_SYNC_EXECUTE_HEADERS } from '../folder-sync-refusals.ts';
import { storedFolderSyncOperation, storedFolderSyncReceipt } from '../folder-sync-spellings.ts';
import { readingOwnIdFrom } from '../own-id.ts';
import { brainAction, brainRelationAction } from '../permission.ts';
import { reasonMeanings } from '../reasons.ts';
import { REFERENCE_WITHHELD } from '../reference-withheld.ts';
import { idFormsDescription } from '../resource-id-descriptions.ts';
import { closedResponseEnum, readSnakeCaseEnumValue, responseEnum } from '../response-enum.ts';
import { closedResponseUnion } from '../response-union.ts';
import { StorageFullCapacitySchema } from './capacity.ts';
import { brainBase, brainRef } from './shared.ts';

export const FOLDER_SYNC_PROTOCOL = 1;

function reading<T extends z.ZodType>(read: (value: unknown) => unknown, schema: T) {
  return z.preprocess<unknown, T, z.input<T>>(read, schema);
}

export const FOLDER_SYNC_LISTED_OPERATION_KINDS = [
  'document_create',
  'document_update',
  'document_rename',
  'document_delete',
  'asset_create',
  'asset_update',
  'asset_rename',
  'asset_delete',
  'symlink_create',
  'symlink_delete',
  'folder_delete',
] as const;

export const FOLDER_SYNC_OPERATION_KINDS = [
  ...FOLDER_SYNC_LISTED_OPERATION_KINDS,
  'document_mode',
] as const;

export type FolderSyncOperationKind = (typeof FOLDER_SYNC_OPERATION_KINDS)[number];

export function folderSyncOperationKindOf(value: unknown): FolderSyncOperationKind | undefined {
  return readSnakeCaseEnumValue(FOLDER_SYNC_OPERATION_KINDS, value);
}

const STAGED_MANIFEST_MIB = FOLDER_SYNC_LIMITS.stagedManifestBytes / (1024 * 1024);

const folderSyncBase = `${brainBase}/folder-sync`;
const bindingBase = `${folderSyncBase}/bindings/{bindingId}`;
const batchBase = `${bindingBase}/batches/{batchId}`;

const executesNothingLocally =
  'Local `openknowledge start` servers cannot apply folder sync changes';

const localServing = {
  capabilities: `${executesNothingLocally}. The \`operations\` list is empty.`,
  bookkeeping: `${executesNothingLocally}. This endpoint is still available locally.`,
} as const;

type LocalServing = (typeof localServing)[keyof typeof localServing];

const bindingOwner = 'Only the account that registered a binding can use it.';

function withLocalServing(text: string, local: LocalServing | undefined): string {
  return local === undefined ? text : `${text} ${local}`;
}

function folderSyncReadPermission(local?: LocalServing) {
  return {
    requires: brainRelationAction('can_view'),
    text: withLocalServing(`\`can_view\` on the brain. ${bindingOwner}`, local),
  } as const;
}

function folderSyncControlPermission(local?: LocalServing) {
  return brainAction(editBrain, withLocalServing(bindingOwner, local));
}

const folderSyncExecutePermission = brainAction(
  editBrain,
  `Losing access during execution returns \`permission_changed\`. ${bindingOwner}`,
);

function isControlCharacter(code: number): boolean {
  return code < 0x20 || code === 0x7f;
}

function isNormalizedBrainPath(path: string): boolean {
  if (path.normalize('NFC') !== path) return false;
  if (path.includes('\0')) return false;
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

export const FolderSyncPathSchema = z
  .string()
  .min(1)
  .max(FOLDER_SYNC_LIMITS.pathLength)
  .refine(isNormalizedBrainPath, {
    error:
      'A path must be brain-relative and NFC-normalized, separated by single slashes, with no empty, `.` or `..` segment or NUL character.',
  })
  .meta({
    description:
      'Brain-relative path, including the extension, in NFC with single `/` separators. Empty segments, `.`, `..` and NUL are invalid. A new name that breaks the file naming rules is refused with `invalid_name`.',
  });

export const FolderSyncDocumentPathSchema = z
  .string()
  .min(1)
  .max(FOLDER_SYNC_LIMITS.pathLength)
  .refine((path) => isNormalizedBrainPath(path) && !path.includes('\\'), {
    error:
      'A document path must be brain-relative and NFC-normalized, separated by single slashes, with no empty, `.` or `..` segment, backslash or NUL character.',
  })
  .meta({
    description:
      'Brain-relative document path, including the extension, in NFC with single `/` separators. Empty segments, `.`, `..`, backslashes and NUL are invalid. A new name that breaks the file naming rules is refused with `invalid_name`.',
  });

const FolderSyncFolderIdSchema = ResourceIdSchemas.folder.meta({
  description: `${ISSUED_ID_DESCRIPTION} ${idFormsDescription('folder')}`,
});
const FolderSyncItemIdSchema = z
  .union([ResourceIdSchemas.document, ResourceIdSchemas.asset])
  .meta({ description: `${ISSUED_ID_DESCRIPTION} ${idFormsDescription('document', 'asset')}` });
const FolderSyncChangedItemIdSchema = z
  .union([
    ResourceIdSchemas.document,
    ResourceIdSchemas.asset,
    ResourceIdSchemas.symlink,
    ResourceIdSchemas.folder,
  ])
  .meta({
    description: `${ISSUED_ID_DESCRIPTION} ${idFormsDescription('document', 'asset', 'symlink', 'folder')}`,
  });

const FolderSyncVersionSchema = z
  .string()
  .min(1)
  .max(FOLDER_SYNC_LIMITS.versionLength)
  .regex(/^[A-Za-z0-9._~-]+$/)
  .meta({
    description: 'Version from a snapshot or receipt. Send it unchanged.',
  });

const FolderSyncDigestSchema = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/)
  .meta({ description: 'SHA-256 digest written as `sha256:` and 64 lowercase hex digits.' });

const ProtocolSchema = z.literal(FOLDER_SYNC_PROTOCOL).meta({
  description: 'Folder sync protocol version. Any value other than `1` returns `400`.',
});

const OPERATION_KIND_DESCRIPTION =
  'The change to apply, such as creating a document, renaming a file or deleting an empty folder.';

const OperationKindSchema = z
  .enum(FOLDER_SYNC_OPERATION_KINDS)
  .meta({ description: OPERATION_KIND_DESCRIPTION });

const ReportedOperationKindSchema = responseEnum(FOLDER_SYNC_OPERATION_KINDS, {
  description: OPERATION_KIND_DESCRIPTION,
});

function isRelativeSymlinkTarget(target: string): boolean {
  if (isAbsoluteLinkTarget(target) || target.includes('\\')) return false;
  for (let index = 0; index < target.length; index += 1)
    if (isControlCharacter(target.charCodeAt(index))) return false;
  return true;
}

const symlinkTargetDescription =
  'Link target relative to the folder containing the link. Use `/` separators. You can use `..` to move up within the brain.';

const FolderSyncSymlinkTargetSchema = z
  .string()
  .min(1)
  .max(FOLDER_SYNC_LIMITS.pathLength)
  .refine(isRelativeSymlinkTarget, {
    error:
      'A link target must be relative, with `/` separators and no leading slash, backslash or control character.',
  })
  .meta({ description: symlinkTargetDescription });

const FolderSyncExpectationSchema = z
  .discriminatedUnion('kind', [
    z
      .strictObject({
        kind: z.literal('snapshot').meta({ description: 'Compare with a reviewed snapshot.' }),
        version: FolderSyncVersionSchema,
      })
      .meta({
        id: 'FolderSyncSnapshotExpectation',
        description: 'Version of the resource in the reviewed snapshot.',
      }),
    z
      .strictObject({
        kind: z.literal('after_operation').meta({
          description: 'Compare with the result of an earlier operation in this manifest.',
        }),
        operationId: FolderSyncClientIdSchema,
      })
      .meta({
        id: 'FolderSyncAfterOperationExpectation',
        description:
          'Resource state recorded in the receipt for an earlier operation in this manifest.',
      }),
  ])
  .meta({
    id: 'FolderSyncExpectation',
    description:
      'Required state when the change takes effect. Use a version from the reviewed snapshot or the result of an earlier operation in the same manifest.',
  });

const ItemResourceKindSchema = z
  .enum(['document', 'asset'])
  .meta({ description: 'Whether the item is a document or an asset.' });

const CHANGED_ITEM_KINDS = ['document', 'asset', 'symlink', 'folder'] as const;

const ItemRefSchema = z
  .strictObject({
    kind: closedResponseEnum(ItemResourceKindSchema),
    itemId: FolderSyncItemIdSchema,
  })
  .meta({ description: 'A document or asset by its ID.' });

const ItemSchema = ItemRefSchema.meta({
  id: 'FolderSyncItem',
  description: 'A document or asset by its ID.',
});

const ParentResourceSchema = closedResponseUnion(
  z.discriminatedUnion('kind', [
    z
      .strictObject({
        kind: z.literal('root').meta({ description: 'The brain root folder.' }),
      })
      .meta({
        id: 'FolderSyncRootParentResource',
        description: 'The path’s parent is the brain root.',
      }),
    z
      .strictObject({
        kind: z.literal('folder').meta({ description: 'An existing folder.' }),
        folderId: FolderSyncFolderIdSchema,
      })
      .meta({
        id: 'FolderSyncFolderParentResource',
        description: 'ID of the path’s existing parent folder.',
      }),
    z
      .strictObject({
        kind: z.literal('new_folder').meta({
          description:
            'A folder missing from the snapshot that this operation or an earlier one creates.',
        }),
        path: FolderSyncPathSchema,
      })
      .meta({
        id: 'FolderSyncNewFolderParentResource',
        description: 'Path of the new parent folder.',
      }),
  ]),
  {
    id: 'FolderSyncParentResource',
    description: 'Identifies the parent folder.',
  },
);

export const FolderSyncGuardResourceSchema = closedResponseUnion(
  z.discriminatedUnion('kind', [
    ItemSchema,
    z
      .strictObject({
        kind: z.literal('path').meta({
          description: 'Item at a specific path in a parent folder.',
        }),
        path: FolderSyncPathSchema,
        parent: ParentResourceSchema,
      })
      .meta({
        id: 'FolderSyncPathGuardResource',
        description: 'Item at a specific path in a parent folder.',
      }),
    z
      .strictObject({
        kind: z.literal('references').meta({
          description: 'Documents that linked to this item in the reviewed snapshot.',
        }),
        target: ItemRefSchema.meta({
          description: 'Target of the links.',
        }),
      })
      .meta({
        id: 'FolderSyncReferencesGuardResource',
        description: 'Documents that linked to this item in the reviewed snapshot.',
      }),
  ]),
  {
    id: 'FolderSyncGuardResource',
    description:
      'Resource to check before applying the operation. Select an item, a path in a specific folder or the documents that link to an item. You cannot check an entire folder or brain at once.',
  },
);

export type FolderSyncGuardResource = z.output<typeof FolderSyncGuardResourceSchema>;

const FolderSyncGuardSchema = z
  .strictObject({
    resource: FolderSyncGuardResourceSchema,
    expected: FolderSyncExpectationSchema,
  })
  .meta({
    id: 'FolderSyncGuard',
    description: 'Resource to check and its required state.',
  });

const ItemGuardSchema = z
  .strictObject({
    resource: ItemRefSchema.meta({
      description: 'The existing item the operation changes.',
    }),
    expected: FolderSyncExpectationSchema,
  })
  .meta({
    id: 'FolderSyncItemGuard',
    description: 'ID and expected version of the item to change.',
  });

const AbsenceGuardSchema = z
  .strictObject({
    resource: z
      .strictObject({
        kind: z.literal('path').meta({ description: 'A path inside one parent folder.' }),
        path: FolderSyncPathSchema,
        parent: ParentResourceSchema,
      })
      .meta({ description: 'Destination path and parent folder.' }),
    predicate: z.literal('absent').meta({
      description:
        'The path must be empty when the change takes effect, even if an existing file has identical contents.',
    }),
    expected: FolderSyncExpectationSchema,
  })
  .meta({
    id: 'FolderSyncAbsenceGuard',
    description:
      'Checks that the destination is still empty and its parent folder has not been replaced.',
  });

const PathGuardSchema = z
  .strictObject({
    resource: z
      .strictObject({
        kind: z.literal('path').meta({ description: 'A path inside one parent folder.' }),
        path: FolderSyncPathSchema,
        parent: ParentResourceSchema,
      })
      .meta({ description: 'The exact path the operation removes and its parent folder.' }),
    expected: FolderSyncExpectationSchema,
  })
  .meta({
    id: 'FolderSyncPathGuard',
    description: 'Path to remove, its parent folder and the item that must still occupy it.',
  });

const DocumentContentSchema = z
  .strictObject({
    digest: FolderSyncDigestSchema,
    length: z.int().min(0).meta({ description: 'Exact byte length of the intended source.' }),
  })
  .meta({
    id: 'FolderSyncDocumentContent',
    description: 'Digest and length of the source to write.',
  });

const AssetContentSchema = z
  .strictObject({
    digest: FolderSyncDigestSchema,
    length: z.int().min(0).meta({ description: 'Exact byte length of the asset.' }),
    contentType: z
      .string()
      .min(1)
      .max(255)
      .meta({ description: 'Media type of the published asset.' }),
  })
  .meta({
    id: 'FolderSyncAssetContent',
    description: 'Digest, length and media type of the asset to publish.',
  });

const EffectsSchema = z
  .strictObject({
    createsFolders: z.array(FolderSyncPathSchema).max(FOLDER_SYNC_LIMITS.foldersPerOperation).meta({
      description:
        'Paths of the missing parent folders to create. The operation creates only these folders and leaves links unchanged.',
    }),
  })
  .meta({
    id: 'FolderSyncEffects',
    description: 'Missing parent folders to create.',
  });

const operationFields = {
  operationId: FolderSyncClientIdSchema,
  dependsOn: z
    .array(FolderSyncClientIdSchema)
    .max(FOLDER_SYNC_LIMITS.dependenciesPerOperation)
    .meta({
      description:
        'IDs of operations that must finish successfully before this one can run. List only earlier operations in this manifest.',
    }),
  guards: z.array(FolderSyncGuardSchema).max(FOLDER_SYNC_LIMITS.guardsPerOperation).meta({
    id: 'FolderSyncGuards',
    description: 'Additional checks on specific paths, parent folders or sets of links.',
  }),
};

const createFields = {
  path: FolderSyncPathSchema,
  destination: AbsenceGuardSchema,
  effects: EffectsSchema,
};

const renameFields = {
  fromPath: FolderSyncPathSchema,
  toPath: FolderSyncPathSchema,
  item: ItemGuardSchema,
  destination: AbsenceGuardSchema,
  effects: EffectsSchema,
};

const existingFields = { path: FolderSyncPathSchema, item: ItemGuardSchema };

function assetExecutableField(omitted: string) {
  return {
    executable: z
      .boolean()
      .optional()
      .meta({
        description: `Matches the local file’s executable bit. Set to \`true\` to enable it or \`false\` to clear it. Only the OpenKnowledge folder sync client with the current binding can change this setting. Other clients’ values are ignored. ${omitted}`,
      }),
  };
}

export const FolderSyncOperationSchema = z
  .discriminatedUnion('kind', [
    z
      .strictObject({
        kind: z.literal('document_create').meta({
          description:
            'Create a document. If you create `README.md` and include a guard for the existing text document `README`, the receipt identifies the asset that replaces `README`.',
        }),
        ...operationFields,
        ...createFields,
        path: FolderSyncDocumentPathSchema,
        content: DocumentContentSchema,
      })
      .meta({
        id: 'FolderSyncDocumentCreateOperation',
        description: 'Creates a document.',
      }),
    z
      .strictObject({
        kind: z.literal('document_update').meta({ description: "Replace a document's source." }),
        ...operationFields,
        ...existingFields,
        content: DocumentContentSchema,
      })
      .meta({
        id: 'FolderSyncDocumentUpdateOperation',
        description: 'Replaces a document’s source.',
      }),
    z
      .strictObject({
        kind: z.literal('document_rename').meta({
          description: 'Move or rename a document. Update links in separate operations.',
        }),
        ...operationFields,
        ...renameFields,
        toPath: FolderSyncDocumentPathSchema,
      })
      .meta({
        id: 'FolderSyncDocumentRenameOperation',
        description: 'Moves or renames a document.',
      }),
    z
      .strictObject({
        kind: z.literal('document_delete').meta({ description: 'Delete a document.' }),
        ...operationFields,
        ...existingFields,
      })
      .meta({
        id: 'FolderSyncDocumentDeleteOperation',
        description: 'Deletes a document.',
      }),
    z
      .strictObject({
        kind: z.literal('asset_create').meta({ description: 'Publish a new asset.' }),
        ...operationFields,
        ...createFields,
        content: AssetContentSchema,
        ...assetExecutableField('New assets are non-executable by default.'),
        naming: z.enum(['exact', 'keep']).optional().meta({
          description:
            '`exact` (default) refuses the operation when `path` is in use as it runs. `keep` publishes at the first free numbered name instead, such as `photo-1.png`, and the receipt names the path.',
        }),
      })
      .meta({
        id: 'FolderSyncAssetCreateOperation',
        description: 'Publishes a new asset.',
      }),
    z
      .strictObject({
        kind: z.literal('asset_update').meta({ description: "Replace an asset's bytes." }),
        ...operationFields,
        ...existingFields,
        content: AssetContentSchema,
        ...assetExecutableField('If omitted, the asset keeps its current executable bit.'),
      })
      .meta({
        id: 'FolderSyncAssetUpdateOperation',
        description: 'Replaces the contents of an asset.',
      }),
    z
      .strictObject({
        kind: z.literal('asset_rename').meta({
          description: 'Move or rename an asset. Update links in separate operations.',
        }),
        ...operationFields,
        ...renameFields,
      })
      .meta({
        id: 'FolderSyncAssetRenameOperation',
        description: 'Moves or renames an asset.',
      }),
    z
      .strictObject({
        kind: z.literal('asset_delete').meta({ description: 'Delete an asset.' }),
        ...operationFields,
        ...existingFields,
      })
      .meta({
        id: 'FolderSyncAssetDeleteOperation',
        description: 'Deletes an asset.',
      }),
    z
      .strictObject({
        kind: z.literal('symlink_create').meta({
          description:
            'Create a link at `path`. Its `target` can point to an item that does not exist yet.',
        }),
        ...operationFields,
        ...createFields,
        target: FolderSyncSymlinkTargetSchema,
      })
      .meta({
        id: 'FolderSyncSymlinkCreateOperation',
        description: 'Creates a symbolic link.',
      }),
    z
      .strictObject({
        kind: z.literal('symlink_delete').meta({
          description: 'Delete the link at `path` without changing its target.',
        }),
        ...operationFields,
        path: FolderSyncPathSchema,
        target: FolderSyncSymlinkTargetSchema.meta({
          description: `Expected link target. ${symlinkTargetDescription}`,
        }),
        symlink: PathGuardSchema,
      })
      .meta({
        id: 'FolderSyncSymlinkDeleteOperation',
        description: 'Deletes a symbolic link without changing its target.',
      }),
    z
      .strictObject({
        kind: z.literal('folder_delete').meta({
          description:
            'Delete an empty folder. If it still contains items in the cloud, the operation returns `folder_not_empty`.',
        }),
        ...operationFields,
        path: FolderSyncPathSchema,
        folder: PathGuardSchema,
      })
      .meta({
        id: 'FolderSyncFolderDeleteOperation',
        description: 'Deletes an empty folder.',
      }),
    z
      .strictObject({
        kind: z.literal('document_mode').meta({
          description:
            'Changes only the document’s executable bit. The source and version stay the same. Requires the OpenKnowledge folder sync client with the current binding. Other clients receive `409`.',
        }),
        ...operationFields,
        ...existingFields,
        executable: z.boolean().meta({
          description:
            'Set to `true` to make the document executable or `false` to clear the executable bit.',
        }),
      })
      .meta({
        id: 'FolderSyncDocumentModeOperation',
        description: 'Sets or clears a document’s executable bit.',
      }),
  ])
  .meta({
    id: 'FolderSyncOperation',
    description:
      'A reviewed operation with its ID, dependencies, paths, conditions and content. It cannot change after registration.',
  });

export type FolderSyncOperation = z.output<typeof FolderSyncOperationSchema>;

export const FolderSyncStoredOperationSchema = reading(
  storedFolderSyncOperation,
  FolderSyncOperationSchema,
);

export const FolderSyncReceiptSchema = z
  .strictObject({
    item: z
      .strictObject({
        kind: closedResponseEnum(CHANGED_ITEM_KINDS, {
          description: 'Whether the operation changed a document, an asset, a link or a folder.',
        }),
        itemId: FolderSyncChangedItemIdSchema,
      })
      .meta({ description: 'The item the operation changed or created.' }),
    result: z
      .strictObject({
        state: closedResponseEnum(['present', 'tombstone'], {
          description:
            '`present` if the item still exists after the operation. `tombstone` if the operation deleted it.',
        }),
        path: FolderSyncPathSchema,
        version: FolderSyncVersionSchema,
      })
      .meta({ description: 'The resulting path and version, or the tombstone.' }),
    produced: z
      .array(
        z
          .strictObject({
            resource: FolderSyncGuardResourceSchema,
            version: FolderSyncVersionSchema,
          })
          .meta({ description: 'Resource and version after the operation.' }),
      )
      .meta({
        description:
          'Records the resulting state of each affected resource in the same transaction as the change.',
      }),
    commitId: z
      .string()
      .min(1)
      .max(256)
      .meta({ description: 'ID of the transaction that applied the change.' }),
  })
  .meta({
    id: 'FolderSyncReceipt',
    description: 'Immutable record of an applied operation.',
  });

export type FolderSyncReceipt = z.output<typeof FolderSyncReceiptSchema>;

export const FolderSyncStoredReceiptSchema = reading(
  storedFolderSyncReceipt,
  FolderSyncReceiptSchema,
);

const FOLDER_SYNC_OPERATION_REFUSAL_REACTIONS = {
  stale_version: 'The item changed. Refresh the snapshot and review the change again.',
  identity_changed:
    'The item was removed or replaced. Refresh the snapshot and review the change again.',
  invalid_name:
    'The destination name is invalid. Rename the file or folder and review the change again.',
  destination_conflict:
    'The destination is occupied. Refresh the snapshot and review the change again.',
  parent_changed:
    'The parent folder was created, moved, deleted or replaced. Review a new snapshot.',
  dependency_changed:
    'Links to the item changed. Take a new snapshot that includes the rename and review it again.',
  dependency_not_applied: 'A required operation failed. Review the remaining changes.',
  content_mismatch:
    'The content differs from the registered hash, length or type. Rebuild the review from the local files.',
  document_too_large:
    'The document exceeds the size limit. Reduce its size or sync it as an asset, then review it again.',
  permission_changed: 'Your account lost access. Restore access and review the change again.',
  storage_full: 'The brain is full. Free some space and review the remaining changes.',
  storage_limit_reached:
    'Your plan’s storage limit has been reached. Editable files count toward Documents. Images, PDFs and other assets count toward Assets. Delete content or upgrade the plan, then review the changes again.',
  batch_sealed:
    'The batch closed before the change took effect. Review the remaining changes in a new batch.',
  folder_not_empty:
    'The cloud folder still contains items. Review a new snapshot before deleting it.',
  symlink_outside_brain: 'The link points outside the brain and cannot sync.',
  symlink_loop: 'The link loops back to itself. Change its target and review it again.',
  symlink_kind_mismatch:
    'A symlink with a `.md` or `.mdx` name must point to a Markdown document. Other symlinks cannot point to Markdown documents. Rename the link or change its target, then review it again.',
  symlink_reserved_path: 'The link or its target uses a reserved path and cannot sync.',
  symlink_into_own_ancestor:
    'The link points to a folder that contains it. Change its target and review it again.',
} as const;

export const FOLDER_SYNC_OPERATION_REFUSAL_REASONS = Object.keys(
  FOLDER_SYNC_OPERATION_REFUSAL_REACTIONS,
) as [
  keyof typeof FOLDER_SYNC_OPERATION_REFUSAL_REACTIONS,
  ...(keyof typeof FOLDER_SYNC_OPERATION_REFUSAL_REACTIONS)[],
];

export type FolderSyncOperationRefusalReason =
  (typeof FOLDER_SYNC_OPERATION_REFUSAL_REASONS)[number];

const OPERATION_REFUSAL_REASON_DESCRIPTION = `Why the operation failed. The change cannot take effect, but other operations in the batch can still run.\n\n${Object.entries(
  FOLDER_SYNC_OPERATION_REFUSAL_REACTIONS,
)
  .map(([reason, reaction]) => `- \`${reason}\` ${reaction}`)
  .join('\n')}`;

const ReportedOperationRefusalReasonSchema = responseEnum(FOLDER_SYNC_OPERATION_REFUSAL_REASONS, {
  description: OPERATION_REFUSAL_REASON_DESCRIPTION,
});

const CleanupStateSchema = responseEnum(['none', 'pending', 'complete'], {
  description:
    'Cleanup after a change.\n\n- `none` appears when `kind` is `pending` or `refused`.\n- `pending` means the change took effect but cleanup is unfinished. Repeat the execute request before acknowledging the batch to retry cleanup.\n- `complete` means cleanup finished.',
});

const OperationOutcomeSchema = closedResponseUnion(
  z.discriminatedUnion('kind', [
    z
      .strictObject({
        operationId: FolderSyncClientIdSchema,
        operationKind: ReportedOperationKindSchema,
        operationHash: FolderSyncDigestSchema,
        kind: z.literal('pending').meta({
          description: 'The final result is unknown. The change may already have taken effect.',
        }),
        cleanup: CleanupStateSchema,
      })
      .meta({
        id: 'FolderSyncPendingOperationOutcome',
        description: 'An operation with no confirmed result yet.',
      }),
    z
      .strictObject({
        operationId: FolderSyncClientIdSchema,
        operationKind: ReportedOperationKindSchema,
        operationHash: FolderSyncDigestSchema,
        kind: z.literal('applied').meta({ description: 'The change took effect.' }),
        receipt: FolderSyncReceiptSchema,
        cleanup: CleanupStateSchema,
      })
      .meta({
        id: 'FolderSyncAppliedOperationOutcome',
        description: 'Applied operation and its receipt.',
      }),
    z
      .strictObject({
        operationId: FolderSyncClientIdSchema,
        operationKind: ReportedOperationKindSchema,
        operationHash: FolderSyncDigestSchema,
        kind: z.literal('refused').meta({ description: 'The change cannot take effect.' }),
        reason: ReportedOperationRefusalReasonSchema,
        cleanup: CleanupStateSchema,
      })
      .meta({
        id: 'FolderSyncRefusedOperationOutcome',
        description: 'A rejected operation. It cannot run again.',
      }),
  ]),
  {
    id: 'FolderSyncOperationOutcome',
    description: 'Status of one operation in the batch.',
  },
);

const batchIdentityFields = {
  id: FolderSyncBatchIdSchema,
  bindingId: FolderSyncBindingIdSchema,
  incarnationId: FolderSyncServerIncarnationIdSchema,
  sequence: z.int().min(1).meta({
    description: 'Server-assigned batch sequence within this version of the binding.',
  }),
  manifestHash: FolderSyncDigestSchema,
};

const FolderSyncBatchSchema = readingOwnIdFrom(
  'batchId',
  closedResponseUnion(
    z.discriminatedUnion('kind', [
      z
        .object({
          ...batchIdentityFields,
          kind: z.literal('detailed').meta({
            description:
              'Results for each operation. If the batch was sealed during staging, `operations` is empty.',
          }),
          status: responseEnum(['open', 'sealed', 'completed'], {
            description:
              'An `open` batch can still apply changes. A `sealed` batch closed early and rejected the remaining operations. A `completed` batch finished all operations before closing.',
          }),
          reviewId: FolderSyncClientIdSchema,
          executionGeneration: z.int().min(1).meta({
            description: 'Batch version. Increases when you seal the batch.',
          }),
          summaryDigest: FolderSyncDigestSchema.optional().meta({
            'x-openknowledge-omitted-when': 'not_applicable',
            description:
              'Digest of a sealed or completed batch. Send it to `brains_folderSync_batches_acknowledge` when every operation has a result. The hash uses `new-folder` for parent folders with `kind` set to `new_folder` in a receipt.',
          }),
          operations: z.array(OperationOutcomeSchema).meta({
            id: 'FolderSyncBatchOperations',
            description: 'Operations in manifest order.',
          }),
        })
        .meta({
          id: 'FolderSyncDetailedBatch',
          description: 'Batch and its operation results.',
        }),
      z
        .object({
          ...batchIdentityFields,
          kind: z.literal('staging').meta({
            description: 'Batch receiving manifest pages.',
          }),
          status: z.literal('staging').meta({
            description:
              'A batch created by `brains_folderSync_batches_stage`. Add pages, then call `brains_folderSync_batches_finalize` to validate the manifest before running any operations.',
          }),
          reviewId: FolderSyncClientIdSchema,
          operationCount: z.int().min(1).meta({
            description: 'Total operations in the manifest.',
          }),
          pagesReceived: z.int().min(0).meta({ description: 'Pages stored so far, in order.' }),
          operationsReceived: z.int().min(0).meta({
            description: 'Number of operations received so far.',
          }),
        })
        .meta({
          id: 'FolderSyncStagingBatch',
          description: 'Batch receiving manifest pages.',
        }),
      z
        .object({
          ...batchIdentityFields,
          kind: z.literal('compacted').meta({
            description: 'Acknowledged batch with its operation details removed.',
          }),
          status: z.literal('terminal_details_compacted').meta({
            description:
              'The server removed the operation details after acknowledgment. This batch cannot run again.',
          }),
          summaryDigest: FolderSyncDigestSchema,
          closedSequence: z.int().min(1).meta({
            description:
              'Last closed batch sequence for this binding version. Batches at or below this number cannot run.',
          }),
        })
        .meta({
          id: 'FolderSyncCompactedBatch',
          description: 'Acknowledgment record that prevents the batch from running again.',
        }),
    ]),
    {
      id: 'FolderSyncBatch',
      description:
        'Batch status and results, or the acknowledgment record if the server removed the details.',
    },
  ),
);

export type FolderSyncBatch = z.output<typeof FolderSyncBatchSchema>;

const FolderSyncBindingSchema = z
  .object({
    bindingId: FolderSyncBindingIdSchema,
    clientBindingId: FolderSyncClientIdSchema,
    incarnationId: FolderSyncServerIncarnationIdSchema,
    status: responseEnum(['active', 'revoked'], {
      description: 'Replacing a binding changes its status to `revoked`. It cannot run again.',
    }),
  })
  .meta({
    id: 'FolderSyncBinding',
    description: 'Version of a folder sync binding registered by your account.',
  });

export type FolderSyncBinding = z.output<typeof FolderSyncBindingSchema>;

const FOLDER_SYNC_REFUSALS = {
  invalid_manifest: {
    status: 400,
    retryable: false,
    reaction: 'Correct the errors in `problems` and rebuild the manifest.',
  },
  operation_mismatch: {
    status: 409,
    retryable: false,
    reaction: 'The operation hash differs from the registered hash. Resend the original operation.',
  },
  content_mismatch: {
    status: 400,
    retryable: false,
    reaction:
      'The content differs from the registered digest or length, or the operation takes no content. Send only the registered content.',
  },
  dependency_pending: {
    status: 409,
    retryable: true,
    reaction:
      'Check the batch for each operation in `dependsOn`. Retry only after all are `applied`. If any is `refused`, seal the batch and review the remaining changes for a new batch.',
  },
  terminal_details_compacted: {
    status: 409,
    retryable: false,
    reaction: 'The batch was acknowledged. Its operation details are gone and it cannot run again.',
  },
  not_supported: {
    status: 503,
    retryable: false,
    reaction:
      'Check `operations` in the capabilities response. Resume only when the brain supports every operation your changes require.',
  },
  binding_revoked: {
    status: 409,
    retryable: false,
    reaction: 'This binding was replaced. Use the replacement or register the folder again.',
  },
  stale_incarnation: {
    status: 409,
    retryable: false,
    reaction: 'Your binding version is out of date. Use the current `incarnationId`.',
  },
  batch_active: {
    status: 409,
    retryable: false,
    reaction: 'Finish or seal the open batch identified by `activeBatchId` first.',
  },
  idempotency_conflict: {
    status: 409,
    retryable: false,
    reaction: 'Another request used this idempotency key. Choose a new key for a new request.',
  },
  manifest_mismatch: {
    status: 409,
    retryable: false,
    reaction: 'The manifest hash differs from the batch’s hash. Check the batch.',
  },
  summary_mismatch: {
    status: 409,
    retryable: false,
    reaction:
      'The digest differs from the batch summary. Read the batch and send its `summaryDigest`.',
  },
  batch_not_terminal: {
    status: 409,
    retryable: true,
    reaction: 'An operation is still pending. Finish the batch or seal it, then retry.',
  },
  replacement_conflict: {
    status: 409,
    retryable: false,
    reaction: 'A different replacement exists or the new binding is in use. Check the binding.',
  },
  storage_full: {
    status: 507,
    retryable: false,
    reaction: `${reasonMeanings('storageRefusal').storage_full} Free space before starting another batch.`,
  },
  unavailable: {
    status: 503,
    retryable: true,
    reaction:
      'The request may have succeeded. Check `cause`, then read the status or retry the same request after `Retry-After`.',
  },
  batch_staging: {
    status: 409,
    retryable: false,
    reaction:
      'The server is still receiving pages. Finalize the batch before running or acknowledging it.',
  },
  page_out_of_order: {
    status: 409,
    retryable: false,
    reaction:
      'A page is missing or the page exceeds the declared operation count. Check the count and send pages in order.',
  },
  page_conflict: {
    status: 409,
    retryable: false,
    reaction: 'The server already stored a different set of operations at this page index.',
  },
  manifest_incomplete: {
    status: 409,
    retryable: true,
    reaction: 'The manifest is incomplete. Send the missing pages, then finalize again.',
  },
  upload_incomplete: {
    status: 409,
    retryable: true,
    reaction: 'Send the remaining upload parts, then retry.',
  },
  batch_closed: {
    status: 409,
    retryable: false,
    reaction: 'The batch was sealed before finalization. Register the changes in a new batch.',
  },
  manifest_too_large: {
    status: 409,
    retryable: false,
    reaction: `The page would exceed the ${STAGED_MANIFEST_MIB} MiB limit, so the server did not store it. See \`brains_folderSync_batches_pages_add\` for size calculation. Seal the batch and use smaller batches.`,
  },
} as const satisfies Record<
  string,
  { readonly status: number; readonly retryable: boolean; readonly reaction: string }
>;

const FOLDER_SYNC_REFUSAL_REASONS = Object.keys(FOLDER_SYNC_REFUSALS) as [
  keyof typeof FOLDER_SYNC_REFUSALS,
  ...(keyof typeof FOLDER_SYNC_REFUSALS)[],
];

const LOCAL_SERVER_REFUSALS = ['not_supported'] as const satisfies readonly [
  keyof typeof FOLDER_SYNC_REFUSALS,
  ...(keyof typeof FOLDER_SYNC_REFUSALS)[],
];

function refusalReasonsDescription(
  refusals: readonly (readonly [string, { readonly status: number; readonly reaction: string }])[],
): string {
  return `Folder sync errors and how to resolve them.\n\n${refusals
    .map(([reason, { status, reaction }]) => `- \`${reason}\` (\`${status}\`) ${reaction}`)
    .join('\n')}`;
}

export type FolderSyncRefusalReason = (typeof FOLDER_SYNC_REFUSAL_REASONS)[number];

export function folderSyncRefusalRetryable(reason: FolderSyncRefusalReason): boolean {
  return FOLDER_SYNC_REFUSALS[reason].retryable;
}

export type FolderSyncManifestRule = (typeof FOLDER_SYNC_MANIFEST_RULES)[number];

const FolderSyncRefusalSchema = z
  .object({
    reason: z
      .enum(FOLDER_SYNC_REFUSAL_REASONS)
      .meta({ description: refusalReasonsDescription(Object.entries(FOLDER_SYNC_REFUSALS)) })
      .register(REFERENCE_WITHHELD, {
        withhold: 'values',
        values: LOCAL_SERVER_REFUSALS,
        description: refusalReasonsDescription(
          Object.entries(FOLDER_SYNC_REFUSALS).filter(
            ([reason]) => !new Set<string>(LOCAL_SERVER_REFUSALS).has(reason),
          ),
        ),
      }),
    retryable: z.boolean().meta({
      description:
        '`true` means the same request may succeed later. Check `reason` before retrying. A refused dependency blocks the operation even if `retryable` is `true`. If `false`, resolve the error before continuing.',
    }),
    activeBatchId: FolderSyncBatchIdSchema.optional().meta({
      description: 'Open batch ID for `batch_active`.',
    }),
    incarnationId: FolderSyncServerIncarnationIdSchema.optional().meta({
      description: 'Current binding version for `stale_incarnation`.',
    }),
    operations: z
      .array(OperationKindSchema)
      .optional()
      .meta({
        description:
          'Unsupported operations for `not_supported`. Empty if the brain does not support folder sync.',
      })
      .register(REFERENCE_WITHHELD, { withhold: 'field' }),
    cause: z
      .enum(['busy', 'dirty', 'recovery_required', 'resident_changed', 'storage', 'references'])
      .optional()
      .meta({
        description:
          'Cause of `unavailable`. The change may have taken effect. Check its status or retry with the same binding, batch, operation ID and hash.\n\n- `busy` or `dirty` means edits are still being saved.\n- `recovery_required` means the server is recovering an edit.\n- `resident_changed` means the document reloaded while the request waited.\n- `storage` means storage was temporarily unavailable.\n- `references` means the server could not find all links affected by a rename.',
      }),
    problems: z
      .array(
        z
          .object({
            rule: z
              .enum(FOLDER_SYNC_MANIFEST_RULES)
              .meta({ description: 'Manifest rule that failed.' }),
            operationId: FolderSyncClientIdSchema.optional().meta({
              description: 'ID of the affected operation, if known.',
            }),
            detail: z.string().meta({ description: 'Explanation of the validation error.' }),
          })
          .meta({ description: 'One manifest validation error.' }),
      )
      .optional()
      .meta({ description: 'Validation errors for `invalid_manifest`.' }),
    reasons: StorageRefusalReasonsSchema.optional(),
    capacity: StorageFullCapacitySchema,
  })
  .meta({
    id: 'FolderSyncRefusal',
    description:
      'Folder sync error. For `unavailable`, the change may already have taken effect. Check its status or retry the same request.',
  });

const FOLDER_SYNC_MISSING_MEANINGS = {
  brain: 'No brain matches `brainId`.',
  binding: 'Your account has no binding with this ID in this brain.',
  batch: 'No batch matches this ID for the binding.',
  operation: 'No operation matches this ID in the batch.',
} as const;

type FolderSyncMissingResource = keyof typeof FOLDER_SYNC_MISSING_MEANINGS;

function folderSyncMissing<
  const Resources extends readonly [FolderSyncMissingResource, ...FolderSyncMissingResource[]],
>(id: string, resources: Resources) {
  return {
    data: z
      .object({
        resource: z.enum(resources).meta({
          description: resources
            .map((resource) => `- \`${resource}\` ${FOLDER_SYNC_MISSING_MEANINGS[resource]}`)
            .join('\n'),
        }),
      })
      .meta({ id, description: 'Missing folder sync resource.' })
      .optional(),
  };
}

const FOLDER_SYNC_NOT_FOUND = {
  brain: folderSyncMissing('FolderSyncBrainResource', ['brain']),
  binding: folderSyncMissing('FolderSyncBindingResource', ['brain', 'binding']),
  batch: folderSyncMissing('FolderSyncBatchResource', ['brain', 'binding', 'batch']),
  operation: folderSyncMissing('FolderSyncOperationResource', [
    'brain',
    'binding',
    'batch',
    'operation',
  ]),
};

export function readFolderSyncRefusal(data: unknown) {
  return FolderSyncRefusalSchema.safeParse(data).data;
}

function folderSyncErrors<
  NotFound extends keyof typeof FOLDER_SYNC_NOT_FOUND,
  const Causes extends object,
>(notFound: NotFound, own: Causes) {
  return {
    ...BRAIN_ACCESS_CAUSES,
    NOT_FOUND: FOLDER_SYNC_NOT_FOUND[notFound],
    ...own,
  };
}

const bindingRef = { ...brainRef, bindingId: FolderSyncBindingIdSchema };
const batchRef = { ...bindingRef, batchId: FolderSyncBatchIdSchema };

export const getFolderSyncCapabilities = procedure(
  {
    method: 'GET',
    path: `${folderSyncBase}/capabilities`,
    operationId: 'brains_folderSync_capabilities_get',
    summary: 'Get folder sync capabilities',
    description: `Lists the supported folder sync protocol and operations. Start syncing only if \`protocol\` matches your client and \`operations\` includes every change you need. Support for \`document_update\` also covers \`document_mode\`, which is never listed separately.`,
  },
  {
    credentials: 'api-client',
    permission: folderSyncReadPermission(localServing.capabilities),
    stability: 'beta',
    effect: 'read',
  },
)
  .errors(folderSyncErrors('brain', {}))
  .input(z.strictObject(brainRef))
  .output(
    z
      .object({
        protocol: ProtocolSchema.meta({
          description:
            'Supported folder sync protocol version. Your client must use the same version.',
        }),
        operations: z
          .array(
            responseEnum(FOLDER_SYNC_LISTED_OPERATION_KINDS, {
              description: 'Supported folder sync operation.',
            }),
          )
          .meta({
            description:
              'Operations available for this brain. Support for `document_update` includes `document_mode`.',
          }),
      })
      .meta({
        id: 'FolderSyncCapabilities',
        description: 'Supported protocol and folder sync operations.',
      }),
  );

export const registerFolderSyncBinding = procedure(
  {
    method: 'POST',
    path: `${folderSyncBase}/bindings`,
    operationId: 'brains_folderSync_bindings_register',
    summary: 'Register a folder sync binding',
    description:
      'Registers a folder using `clientBindingId`. A new binding returns `201` with a server-issued `bindingId` and `incarnationId`. Reusing the same `clientBindingId` returns `200` with the active binding.\n\nIf the binding was replaced (`409` `FOLDER_SYNC_BINDING_REVOKED`), use the replacement or register with a new `clientBindingId`.',
    successStatus: 201,
    successResponses: {
      200: { description: 'The existing active binding.' },
      201: { description: 'The new binding.' },
    },
  },
  {
    credentials: 'api-client',
    permission: folderSyncControlPermission(localServing.bookkeeping),
    stability: 'beta',
    effect: 'create',
    idempotent: true,
  },
)
  .errors(
    folderSyncErrors('brain', causes('FOLDER_SYNC_UNAVAILABLE', 'FOLDER_SYNC_BINDING_REVOKED')),
  )
  .input(
    z.strictObject({
      ...brainRef,
      clientBindingId: FolderSyncClientIdSchema,
      protocol: ProtocolSchema,
    }),
  )
  .output(FolderSyncBindingSchema);

function replacementFilledIn(answer: unknown): unknown {
  return isPublicApiAnswerObject(answer) ? { sealedBatch: null, ...answer } : answer;
}

export const replaceFolderSyncBinding = procedure(
  {
    method: 'POST',
    path: `${bindingBase}/replace`,
    operationId: 'brains_folderSync_bindings_replace',
    summary: 'Replace a folder sync binding',
    description:
      'Revokes the current binding, seals its open batch and creates a replacement for `clientBindingId` in one transaction. Content stays unchanged.\n\nAn identical retry returns the same binding. A different replacement returns `409` `FOLDER_SYNC_REPLACEMENT_CONFLICT`. An outdated `incarnationId` returns `409` `FOLDER_SYNC_STALE_INCARNATION`.',
  },
  {
    credentials: 'api-client',
    permission: folderSyncControlPermission(localServing.bookkeeping),
    stability: 'beta',
    effect: 'action',
    idempotent: true,
    earlierAnswer: replacementFilledIn,
  },
)
  .errors(
    folderSyncErrors(
      'binding',
      causes(
        'FOLDER_SYNC_UNAVAILABLE',
        'FOLDER_SYNC_STALE_INCARNATION',
        'FOLDER_SYNC_REPLACEMENT_CONFLICT',
      ),
    ),
  )

  .input(
    z.strictObject({
      ...bindingRef,
      incarnationId: FolderSyncServerIncarnationIdSchema.meta({
        description: 'Binding version to revoke.',
      }),
      clientBindingId: FolderSyncClientIdSchema.meta({
        description: 'Client ID for the new binding.',
      }),
    }),
  )
  .output(
    z
      .object({
        replaced: FolderSyncBindingSchema,
        sealedBatch: FolderSyncBatchSchema.nullable().meta({
          description:
            'Final results for the batch sealed during replacement, or `null` if no batch was open.',
        }),
        binding: FolderSyncBindingSchema,
      })
      .meta({
        id: 'FolderSyncReplacement',
        description: 'The old binding, its final results and the replacement binding.',
      }),
  );

export const registerFolderSyncBatch = procedure(
  {
    method: 'POST',
    path: `${bindingBase}/batches`,
    operationId: 'brains_folderSync_batches_register',
    summary: 'Register a folder sync batch',
    description:
      'Registers an approved list of operations without applying any changes. The manifest cannot change after registration. Only one batch can be open per binding version.\n\nRetry with the same `idempotencyKey` and body to get the same batch. Invalid manifests return `400` `FOLDER_SYNC_MANIFEST_INVALID`. For large manifests, use `brains_folderSync_batches_stage`.',
    successStatus: 201,
  },
  {
    credentials: 'api-client',
    permission: folderSyncControlPermission(),
    stability: 'beta',
    effect: 'create',
    idempotent: true,
  },
)
  .errors(
    folderSyncErrors(
      'binding',
      causes(
        'NOT_IMPLEMENTED',
        'FOLDER_SYNC_MANIFEST_INVALID',
        'STORAGE_FULL',
        'FOLDER_SYNC_UNAVAILABLE',
        'FOLDER_SYNC_BINDING_REVOKED',
        'FOLDER_SYNC_STALE_INCARNATION',
        'FOLDER_SYNC_BATCH_ACTIVE',
        'IDEMPOTENCY_KEY_REUSED',
      ),
    ),
  )

  .input(
    z.strictObject({
      ...bindingRef,
      incarnationId: FolderSyncServerIncarnationIdSchema.meta({
        description: 'Current binding version.',
      }),
      reviewId: FolderSyncClientIdSchema.meta({ description: 'ID of the approved review.' }),
      reviewRevision: z.int().min(0).meta({ description: 'Revision of the approved review.' }),
      safetyGeneration: z.int().min(0).meta({
        description:
          'Local safety generation at approval time. Used to match the batch to its review.',
      }),
      policyVersion: z.int().min(1).meta({
        description: 'Version of the classification policy that built the review.',
      }),
      idempotencyKey: FolderSyncClientIdSchema.meta({
        description: 'Stable key reused when retrying this registration.',
      }),
      operations: z
        .array(FolderSyncOperationSchema)
        .min(1)
        .max(FOLDER_SYNC_LIMITS.operationsPerBatch)
        .meta({ description: 'Approved operations in execution order.' }),
    }),
  )
  .output(FolderSyncBatchSchema);

const stagedRegistrationFields = {
  incarnationId: FolderSyncServerIncarnationIdSchema.meta({
    description: 'Current binding version.',
  }),
};

export const stageFolderSyncBatch = procedure(
  {
    method: 'POST',
    path: `${bindingBase}/batches/stage`,
    operationId: 'brains_folderSync_batches_stage',
    summary: 'Stage a folder sync batch',
    description:
      'Starts a large batch with the review ID, manifest hash and operation count. A `staging` batch blocks other batches for this binding version. To retrieve the same batch, resend the request with the same `idempotencyKey`.\n\nSend pages in order with `brains_folderSync_batches_pages_add`. Call `brains_folderSync_batches_finalize` before executing any operations.\n\n**Calculate the manifest hash**\n\n1. Before hashing, convert each `kind` in the operation, its expectations and its parent folders. Replace `"after_operation"` with `"afterOperation"` and leave `"document_mode"` unchanged. In all other values, replace underscores with hyphens, as in `"document-create"` and `"new-folder"`. Send the original values in the request.\n2. Serialize each operation as canonical JSON with sorted keys and no whitespace. Hash it with SHA-256. Prefix each lowercase hexadecimal digest with `sha256:`.\n3. Set `operations` to the ordered array of hashes in `{"operations":[…],"protocol":1}`. Apply the same serialization, hash and prefix to this object to produce `manifestHash`.',
    successStatus: 201,
  },
  {
    credentials: 'api-client',
    permission: folderSyncControlPermission(localServing.bookkeeping),
    stability: 'beta',
    effect: 'create',
    idempotent: true,
  },
)
  .errors(
    folderSyncErrors(
      'binding',
      causes(
        'STORAGE_FULL',
        'FOLDER_SYNC_UNAVAILABLE',
        'FOLDER_SYNC_BINDING_REVOKED',
        'FOLDER_SYNC_STALE_INCARNATION',
        'FOLDER_SYNC_BATCH_ACTIVE',
        'IDEMPOTENCY_KEY_REUSED',
      ),
    ),
  )

  .input(
    z.strictObject({
      ...bindingRef,
      ...stagedRegistrationFields,
      reviewId: FolderSyncClientIdSchema.meta({ description: 'ID of the approved review.' }),
      reviewRevision: z.int().min(0).meta({ description: 'Revision of the approved review.' }),
      safetyGeneration: z.int().min(0).meta({
        description:
          'Local safety generation at approval time. Used to match the batch to its review.',
      }),
      policyVersion: z.int().min(1).meta({
        description: 'Version of the classification policy that built the review.',
      }),
      idempotencyKey: FolderSyncClientIdSchema.meta({
        description: 'Stable key reused when retrying this registration.',
      }),
      manifestHash: FolderSyncDigestSchema.meta({
        description: 'Hash of the complete manifest across all pages.',
      }),
      operationCount: z
        .int()
        .min(1)
        .max(FOLDER_SYNC_LIMITS.stagedOperationsPerBatch)
        .meta({ description: 'Number of operations in the complete manifest.' }),
    }),
  )
  .output(FolderSyncBatchSchema);

export const putFolderSyncBatchPage = procedure(
  {
    method: 'POST',
    path: `${batchBase}/pages`,
    operationId: 'brains_folderSync_batches_pages_add',
    summary: 'Add a folder sync manifest page',
    description: `Adds operations to a \`staging\` batch. Send pages in order, starting at 0. Resending the same page leaves the batch unchanged. Skipping a page returns \`409\` \`FOLDER_SYNC_PAGE_OUT_OF_ORDER\`.\n\nPages can total up to ${STAGED_MANIFEST_MIB} MiB. Count the UTF-8 bytes of each operation array using the canonical JSON and field values in \`brains_folderSync_batches_stage\`. If the server returns \`409\` \`FOLDER_SYNC_MANIFEST_TOO_LARGE\`, seal the batch and create smaller batches.`,
  },
  {
    credentials: 'api-client',
    permission: folderSyncControlPermission(),
    stability: 'beta',
    effect: 'action',
    idempotent: true,
  },
)
  .errors(
    folderSyncErrors(
      'batch',
      causes(
        'NOT_IMPLEMENTED',
        'STORAGE_FULL',
        'FOLDER_SYNC_UNAVAILABLE',
        'FOLDER_SYNC_BINDING_REVOKED',
        'FOLDER_SYNC_STALE_INCARNATION',
        'FOLDER_SYNC_PAGE_OUT_OF_ORDER',
        'FOLDER_SYNC_PAGE_CONFLICT',
        'FOLDER_SYNC_BATCH_CLOSED',
        'FOLDER_SYNC_MANIFEST_TOO_LARGE',
      ),
    ),
  )

  .input(
    z.strictObject({
      ...batchRef,
      ...stagedRegistrationFields,
      page: z.int().min(0).meta({ description: 'Index of this page, counting from 0.' }),
      operations: z
        .array(FolderSyncOperationSchema)
        .min(1)
        .max(FOLDER_SYNC_LIMITS.operationsPerBatch)
        .meta({ description: 'Next operations in execution order.' }),
    }),
  )
  .output(FolderSyncBatchSchema);

export const finalizeFolderSyncBatch = procedure(
  {
    method: 'POST',
    path: `${batchBase}/finalize`,
    operationId: 'brains_folderSync_batches_finalize',
    summary: 'Finalize a staged folder sync batch',
    description:
      'Combines the pages, verifies the manifest and its hash, and opens the batch with all operations pending. Repeating the request returns the open batch.\n\nMissing operations return `409` `FOLDER_SYNC_MANIFEST_INCOMPLETE`. A different hash returns `409` `FOLDER_SYNC_MANIFEST_MISMATCH`. The batch stays in `staging` after an error. Seal it to allow a new batch.',
  },
  {
    credentials: 'api-client',
    permission: folderSyncControlPermission(localServing.bookkeeping),
    stability: 'beta',
    effect: 'action',
    idempotent: true,
  },
)
  .errors(
    folderSyncErrors(
      'batch',
      causes(
        'NOT_IMPLEMENTED',
        'FOLDER_SYNC_MANIFEST_INVALID',
        'FOLDER_SYNC_UNAVAILABLE',
        'FOLDER_SYNC_BINDING_REVOKED',
        'FOLDER_SYNC_STALE_INCARNATION',
        'FOLDER_SYNC_MANIFEST_MISMATCH',
        'FOLDER_SYNC_MANIFEST_INCOMPLETE',
        'FOLDER_SYNC_BATCH_CLOSED',
      ),
    ),
  )

  .input(
    z.strictObject({
      ...batchRef,
      ...stagedRegistrationFields,
      manifestHash: FolderSyncDigestSchema,
    }),
  )
  .output(FolderSyncBatchSchema);

export const getFolderSyncBatch = procedure(
  {
    method: 'GET',
    path: batchBase,
    operationId: 'brains_folderSync_batches_get',
    summary: 'Get a folder sync batch',
    description:
      'Returns each operation’s status (`pending`, `applied` or `refused`) and cleanup progress. A `pending` operation may already have taken effect. After acknowledgment, the response includes the closed batch sequence and `terminal_details_compacted`.',
  },
  {
    credentials: 'api-client',
    permission: folderSyncReadPermission(localServing.bookkeeping),
    stability: 'beta',
    effect: 'read',
  },
)
  .errors(folderSyncErrors('batch', causes('FOLDER_SYNC_UNAVAILABLE')))

  .input(z.strictObject(batchRef))
  .output(FolderSyncBatchSchema);

export const sealFolderSyncBatch = procedure(
  {
    method: 'POST',
    path: `${batchBase}/seal`,
    operationId: 'brains_folderSync_batches_seal',
    summary: 'Seal a folder sync batch',
    description:
      'Closes the batch and returns the final results. The server marks any operations still pending as refused with `batch_sealed`. No further changes can occur through this batch. Sealing a staging batch discards its pages. After acknowledgment, retries return `409` `FOLDER_SYNC_DETAILS_COMPACTED` without operation details.',
  },
  {
    credentials: 'api-client',
    permission: folderSyncControlPermission(localServing.bookkeeping),
    stability: 'beta',
    effect: 'action',
    idempotent: true,
  },
)
  .errors(
    folderSyncErrors(
      'batch',
      causes(
        'FOLDER_SYNC_UNAVAILABLE',
        'FOLDER_SYNC_STALE_INCARNATION',
        'FOLDER_SYNC_MANIFEST_MISMATCH',
      ),
    ),
  )

  .input(
    z.strictObject({
      ...batchRef,
      incarnationId: FolderSyncServerIncarnationIdSchema.meta({
        description: 'Expected binding version.',
      }),
      manifestHash: FolderSyncDigestSchema,
    }),
  )
  .output(FolderSyncBatchSchema);

export const acknowledgeFolderSyncBatch = procedure(
  {
    method: 'POST',
    path: `${batchBase}/acknowledge`,
    operationId: 'brains_folderSync_batches_acknowledge',
    summary: 'Acknowledge a folder sync batch',
    description:
      'Verifies `summaryDigest` and removes the finished batch’s operation details. The server keeps a permanent record to prevent reruns. Retries return that record.\n\nPending operations return `409` `FOLDER_SYNC_BATCH_NOT_TERMINAL`. A different digest returns `409` `FOLDER_SYNC_SUMMARY_MISMATCH`.',
  },
  {
    credentials: 'api-client',
    permission: folderSyncControlPermission(localServing.bookkeeping),
    stability: 'beta',
    effect: 'action',
    idempotent: true,
  },
)
  .errors(
    folderSyncErrors(
      'batch',
      causes(
        'FOLDER_SYNC_UNAVAILABLE',
        'FOLDER_SYNC_STALE_INCARNATION',
        'FOLDER_SYNC_MANIFEST_MISMATCH',
        'FOLDER_SYNC_BATCH_NOT_TERMINAL',
        'FOLDER_SYNC_BATCH_STAGING',
        'FOLDER_SYNC_SUMMARY_MISMATCH',
      ),
    ),
  )

  .input(
    z.strictObject({
      ...batchRef,
      incarnationId: FolderSyncServerIncarnationIdSchema.meta({
        description: 'Expected binding version.',
      }),
      manifestHash: FolderSyncDigestSchema,
      summaryDigest: FolderSyncDigestSchema,
    }),
  )
  .output(FolderSyncBatchSchema);

const SnapshotSubjectSchema = closedResponseUnion(
  z.discriminatedUnion('kind', [
    z
      .strictObject({
        kind: z.literal('path').meta({ description: 'Item at the given path.' }),
        path: FolderSyncPathSchema,
      })
      .meta({
        id: 'FolderSyncPathSnapshotSubject',
        description: 'Looks up the item at a path.',
      }),
    z
      .strictObject({
        kind: z.literal('item').meta({ description: 'One document or asset by its ID.' }),
        item: ItemSchema,
      })
      .meta({
        id: 'FolderSyncItemSnapshotSubject',
        description: 'Looks up a document or asset by ID.',
      }),
  ]),
  {
    id: 'FolderSyncSnapshotSubject',
    description: 'Path or item ID to inspect.',
  },
);

const SnapshotRenameSchema = z
  .strictObject({
    item: ItemRefSchema.meta({
      description: 'The document or asset a reviewed rename would move.',
    }),
    toPath: FolderSyncPathSchema,
  })
  .meta({
    id: 'FolderSyncSnapshotRename',
    description:
      'Proposed rename. The server finds affected documents both inside and outside the synced folder.',
  });

const SourceSchema = z
  .object({
    source: z.string().meta({ description: 'The exact document source.' }),
    digest: FolderSyncDigestSchema,
    length: z.int().min(0).meta({ description: 'Byte length of the UTF-8 encoded source.' }),
  })
  .meta({ id: 'FolderSyncDocumentSource', description: 'Exact document source bytes.' });

const AssetDigestSchema = closedResponseUnion(
  z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('sha256').meta({ description: 'SHA-256 of the whole asset.' }),
        value: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .meta({ description: 'Lowercase hex digest.' }),
      })
      .meta({
        id: 'FolderSyncSha256AssetDigest',
        description: 'The SHA-256 digest of a whole asset.',
      }),
    z
      .object({
        kind: z.literal('sha256_parts').meta({
          description: 'SHA-256 over the SHA-256 digests of fixed-size parts.',
        }),
        value: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .meta({ description: 'Lowercase hex digest.' }),
        partSize: z.int().min(1).meta({ description: 'Part size in bytes.' }),
      })
      .meta({
        id: 'FolderSyncSha256PartsAssetDigest',
        description: "The SHA-256 digest over the SHA-256 digests of an asset's fixed-size parts.",
      }),
  ]),
  {
    id: 'FolderSyncAssetDigest',
    description: 'Digest of the stored asset.',
  },
);

const snapshotEntryFields = {
  index: z.int().min(0).meta({ description: 'Position of the subject in the request.' }),
  subject: SnapshotSubjectSchema,
};

const pathFields = {
  path: FolderSyncPathSchema,
  parent: ParentResourceSchema,
  pathVersion: FolderSyncVersionSchema.meta({
    description:
      'Version of the parent folder and the item at this path. Use it to check that the path has not changed.',
  }),
};

const SnapshotEntrySchema = closedResponseUnion(
  z.discriminatedUnion('kind', [
    z
      .object({
        ...snapshotEntryFields,
        kind: z
          .literal('document')
          .meta({ description: 'A document with all accepted edits saved.' }),
        item: ItemSchema,
        version: FolderSyncVersionSchema,
        ...pathFields,
        content: SourceSchema,
      })
      .meta({
        id: 'FolderSyncDocumentSnapshotEntry',
        description:
          'Document with its saved edits. For a path that names a page by its other extension, `.md` or `.mdx`, `path` is the page’s own path.',
      }),
    z
      .object({
        ...snapshotEntryFields,
        kind: z.literal('asset').meta({ description: 'An asset.' }),
        item: ItemSchema,
        version: FolderSyncVersionSchema,
        ...pathFields,
        content: z
          .object({
            digest: AssetDigestSchema,
            length: z.int().min(0).meta({ description: 'Byte length.' }),
            contentType: z.string().meta({ description: 'Media type.' }),
          })
          .meta({ description: 'Asset digest, length and type.' }),
      })
      .meta({
        id: 'FolderSyncAssetSnapshotEntry',
        description:
          'Asset at the requested path or ID. For a path, it can be an asset whose name differs only in letter case or in a way a Mac disk ignores, and `path` is that asset’s own spelling.',
      }),
    z
      .object({
        ...snapshotEntryFields,
        kind: z.literal('folder').meta({ description: 'A folder occupies the path.' }),
        folderId: FolderSyncFolderIdSchema,
        ...pathFields,
      })
      .meta({
        id: 'FolderSyncFolderSnapshotEntry',
        description: 'Folder at the requested path.',
      }),
    z
      .object({
        ...snapshotEntryFields,
        kind: z.literal('symlink').meta({
          description: 'The path contains a link. Paths below a link to a folder return `absent`.',
        }),
        target: z.string().meta({ description: symlinkTargetDescription }),
        ...pathFields,
      })
      .meta({
        id: 'FolderSyncSymlinkSnapshotEntry',
        description: 'Symbolic link at the requested path.',
      }),
    z
      .object({
        ...snapshotEntryFields,
        kind: z.literal('absent').meta({
          description:
            'The path is empty. Use `pathVersion` to check that the parent folder is unchanged and the path is still empty.',
        }),
        ...pathFields,
      })
      .meta({
        id: 'FolderSyncAbsentSnapshotEntry',
        description: 'Empty path.',
      }),
    z
      .object({
        ...snapshotEntryFields,
        kind: z.literal('missing').meta({
          description: 'The item does not exist or was deleted.',
        }),
      })
      .meta({
        id: 'FolderSyncMissingSnapshotEntry',
        description: 'No item matches this ID.',
      }),
    z
      .object({
        ...snapshotEntryFields,
        kind: z.literal('unavailable').meta({
          description:
            'The server could not read a stable version. Refresh the snapshot before approving changes to this item.',
        }),
        reason: responseEnum(
          ['busy', 'dirty', 'recovery_required', 'unavailable', 'document_too_large'],
          {
            description:
              '- `busy` or `dirty` means edits are still being saved. Retry shortly.\n- `recovery_required` means the server is recovering an edit. Retry later.\n- `unavailable` can mean the document changed during the read. Retry the request. If two document or folder names differ only in Unicode form, rename or delete one before retrying.\n- `document_too_large` means loading the document crashed the server. The cloud server will no longer load it, so it cannot sync.',
          },
        ),
        item: ItemSchema.optional().meta({
          'x-openknowledge-omitted-when': 'not_applicable',
          description:
            'Document identity when the server identified an oversized document or observed a different path.',
        }),
      })
      .meta({
        id: 'FolderSyncUnavailableSnapshotEntry',
        description: 'Item without a readable version.',
      }),
  ]),
  { id: 'FolderSyncSnapshotEntry', description: 'Snapshot result for one path or item.' },
);

const ReferrerSchema = z
  .object({
    item: ItemSchema,
    path: FolderSyncPathSchema,
    version: FolderSyncVersionSchema,
    current: z
      .object({
        digest: FolderSyncDigestSchema,
        length: z.int().min(0).meta({ description: 'Byte length.' }),
      })
      .meta({ description: 'Digest and length of the original source.' }),
    rewritten: SourceSchema.meta({
      description: 'Source after updating links for the rename.',
    }),
  })
  .meta({
    id: 'FolderSyncReferrer',
    description:
      'Document affected by the rename. Apply the proposed link changes in a separately reviewed document update.',
  });

const DependencySchema = closedResponseUnion(
  z.discriminatedUnion('kind', [
    z
      .object({
        index: z.int().min(0).meta({ description: 'Position of the rename in the request.' }),
        rename: SnapshotRenameSchema,
        kind: z.literal('complete').meta({
          description: 'The snapshot includes every affected document.',
        }),
        references: z
          .object({
            resource: z
              .object({
                kind: z.literal('references').meta({ description: 'A reference set.' }),
                target: ItemSchema,
              })
              .meta({ description: 'Set of links to check before renaming.' }),
            version: FolderSyncVersionSchema,
          })
          .meta({
            description:
              'Version of the link set. A rename to `toPath` fails if any document adds or removes links to the item first.',
          }),
        referrers: z.array(ReferrerSchema).meta({ description: 'Every dependent document.' }),
      })
      .meta({
        id: 'FolderSyncCompleteRenameDependencies',
        description: 'All documents that need link updates for this rename.',
      }),
    z
      .object({
        index: z.int().min(0).meta({ description: 'Position of the rename in the request.' }),
        rename: SnapshotRenameSchema,
        kind: z.literal('incomplete').meta({
          description:
            'The server could not identify every affected document. Do not approve this rename.',
        }),
        reason: responseEnum(['too_large', 'busy', 'missing', 'unsupported'], {
          description:
            '- `too_large` means there are too many documents to check or rewrite, or an affected document cannot load. This snapshot cannot support approval.\n- `busy` means edits, indexing or link processing are still in progress. Refresh the snapshot when they finish.\n- `missing` means the item no longer exists. Check it again.\n- `unsupported` means this server cannot identify affected documents. Do not approve the rename.',
        }),
      })
      .meta({
        id: 'FolderSyncIncompleteRenameDependencies',
        description: 'Why the list of affected documents is incomplete.',
      }),
  ]),
  {
    id: 'FolderSyncRenameDependencies',
    description: 'Documents affected by the rename, or the reason the list is incomplete.',
  },
);

export const readFolderSyncSnapshot = procedure(
  {
    method: 'QUERY',
    path: `${bindingBase}/snapshot`,
    operationId: 'brains_folderSync_bindings_snapshot_get',
    summary: 'Get a folder sync snapshot',
    description:
      'Returns the current state of each requested path or item. Documents include ID, path, version and source. Assets include digest and type. Empty paths include a version to check before writing. Renames include the affected documents and proposed link changes.\n\nItems with unsaved edits may return `unavailable`. All pages share one snapshot `id`. Only the last page is `complete`. A snapshot does not lock items. Operations recheck their conditions before applying changes.',
  },
  {
    credentials: 'api-client',
    permission: folderSyncReadPermission(),
    stability: 'beta',
    effect: 'read',
  },
)
  .errors(
    folderSyncErrors(
      'binding',
      causes(
        'NOT_IMPLEMENTED',
        'FOLDER_SYNC_UNAVAILABLE',
        'FOLDER_SYNC_BINDING_REVOKED',
        'FOLDER_SYNC_STALE_INCARNATION',
      ),
    ),
  )

  .input(
    z.strictObject({
      ...bindingRef,
      incarnationId: FolderSyncServerIncarnationIdSchema.meta({
        description: 'Current binding version.',
      }),
      subjects: z.array(SnapshotSubjectSchema).max(FOLDER_SYNC_LIMITS.snapshotSubjects).meta({
        description: 'Paths or items to inspect.',
      }),
      renames: z.array(SnapshotRenameSchema).max(FOLDER_SYNC_LIMITS.snapshotRenames).meta({
        description: 'Proposed renames to check for affected links.',
      }),
      limit: z
        .int()
        .min(1)
        .max(FOLDER_SYNC_LIMITS.snapshotSubjects + FOLDER_SYNC_LIMITS.snapshotRenames)
        .optional()
        .meta({ description: 'Maximum number of items and renames per page.' }),
      cursor: z
        .string()
        .min(1)
        .max(512)
        .optional()
        .meta({ description: 'Cursor returned by the previous page of this request.' }),
    }),
  )
  .output(
    z
      .object({
        id: FolderSyncDigestSchema.meta({
          description: 'Snapshot ID shared by every page.',
        }),
        entries: z.array(SnapshotEntrySchema).meta({ description: 'Subjects on this page.' }),
        dependencies: z.array(DependencySchema).meta({ description: 'Renames on this page.' }),
        page: closedResponseUnion(
          z.discriminatedUnion('kind', [
            z
              .object({
                kind: z.literal('complete').meta({ description: 'This is the last page.' }),
              })
              .meta({
                id: 'FolderSyncCompleteSnapshotPage',
                description: 'The last page of a snapshot.',
              }),
            z
              .object({
                kind: z.literal('more').meta({ description: 'More pages follow.' }),
                cursor: z.string().meta({ description: 'Send it to read the next page.' }),
              })
              .meta({
                id: 'FolderSyncMoreSnapshotPage',
                description: 'Snapshot page with a cursor for the next page.',
              }),
          ]),
          { description: 'Whether this is the final page.' },
        ),
      })
      .meta({ id: 'FolderSyncSnapshot', description: 'One page of a folder sync snapshot.' }),
  );

const OperationContentSchema = z
  .discriminatedUnion('kind', [
    z
      .strictObject({
        kind: z.literal('document').meta({ description: 'Document source.' }),
        source: z.string().meta({
          description:
            'Document source. Its UTF-8 bytes must match the registered digest and length.',
        }),
      })
      .meta({
        id: 'FolderSyncDocumentOperationContent',
        description: 'New document source.',
      }),
    z
      .strictObject({
        kind: z.literal('upload').meta({
          description: 'Asset bytes already sent through the upload service.',
        }),
        uploadId: ResourceIdSchemas.upload.meta({
          description: `ID of a \`folder_sync\` upload for this operation. Send all parts before executing the operation. The upload must match the registered digest, size and type. ${idFormsDescription('upload')}`,
        }),
      })
      .meta({
        id: 'FolderSyncUploadOperationContent',
        description: 'Asset uploaded for this operation.',
      }),
  ])
  .meta({
    id: 'FolderSyncOperationContent',
    description: 'Document source or uploaded asset to write.',
  });

const OperationResultSchema = closedResponseUnion(
  z.discriminatedUnion('kind', [
    z
      .object({
        operationId: FolderSyncClientIdSchema,
        operationKind: ReportedOperationKindSchema,
        operationHash: FolderSyncDigestSchema,
        kind: z.literal('applied').meta({ description: 'The change took effect.' }),
        receipt: FolderSyncReceiptSchema,
        cleanup: CleanupStateSchema,
      })
      .meta({
        id: 'FolderSyncAppliedOperationResult',
        description: 'Successfully applied operation.',
      }),
    z
      .object({
        operationId: FolderSyncClientIdSchema,
        operationKind: ReportedOperationKindSchema,
        operationHash: FolderSyncDigestSchema,
        kind: z.literal('refused').meta({ description: 'The change cannot take effect.' }),
        reason: ReportedOperationRefusalReasonSchema,
        cleanup: CleanupStateSchema,
      })
      .meta({
        id: 'FolderSyncRefusedOperationResult',
        description: 'Rejected operation. It cannot run again.',
      }),
  ]),
  {
    id: 'FolderSyncOperationResult',
    description: 'Final result of one operation.',
  },
);

export const executeFolderSyncOperation = procedure(
  {
    method: 'POST',
    path: `${batchBase}/operations/{operationId}/execute`,
    operationId: 'brains_folderSync_batches_execute',
    summary: 'Execute a folder sync operation',
    description:
      'Checks the batch, operation hash, dependencies and current state. The server saves the change and its receipt together. If a check fails, the content stays unchanged.\n\n- For documents, send `content.source`.\n- For assets, create a `folder_sync` upload for this operation, send the parts and pass `content.uploadId`.\n- Only the OpenKnowledge folder sync client can set `executable` or run `document_mode`. Other clients’ `executable` values are ignored. Their `document_mode` requests return `409` `FOLDER_SYNC_IDENTITY_REQUIRED`.\n\n**Retries**\n\n- Before acknowledgment, repeating an `applied` operation returns its original receipt without applying the change again. If `cleanup` is `pending`, the server retries cleanup and returns its latest status. A `refused` operation keeps its original reason.\n- After acknowledgment, retries return `409` `FOLDER_SYNC_DETAILS_COMPACTED`.\n- For `409` `FOLDER_SYNC_DEPENDENCY_PENDING`, check each operation in `dependsOn` with `brains_folderSync_batches_get`. If any is `refused`, stop retrying this operation. Seal the batch and review the remaining changes for a new batch. Otherwise, finish any pending dependencies and retry once all are `applied`.\n- For `503` `FOLDER_SYNC_UNAVAILABLE`, the change may already have taken effect. Check the batch or retry the same request after `Retry-After`.',
  },
  {
    credentials: 'api-client',
    permission: folderSyncExecutePermission,
    stability: 'beta',
    effect: 'action',
    idempotent: true,
    headers: FOLDER_SYNC_EXECUTE_HEADERS,
  },
)
  .errors(
    folderSyncErrors('operation', {
      ...FOLDER_SYNC_ADMISSION_CAUSES,
      ...causes(
        'NOT_IMPLEMENTED',
        'STORAGE_FULL',
        'FOLDER_SYNC_UNAVAILABLE',
        'FOLDER_SYNC_BINDING_REVOKED',
        'FOLDER_SYNC_STALE_INCARNATION',
        'FOLDER_SYNC_DETAILS_COMPACTED',
        'FOLDER_SYNC_BATCH_STAGING',
        'FOLDER_SYNC_OPERATION_MISMATCH',
        'FOLDER_SYNC_DEPENDENCY_PENDING',
        'ASSET_NOT_READY',
        'CONTENT_MISMATCH',
        'FOLDER_SYNC_IDENTITY_REQUIRED',
      ),
    }),
  )

  .input(
    z.strictObject({
      ...batchRef,
      operationId: FolderSyncClientIdSchema,
      incarnationId: FolderSyncServerIncarnationIdSchema.meta({
        description: 'Expected binding version.',
      }),
      operationHash: FolderSyncDigestSchema,
      content: OperationContentSchema.optional(),
    }),
  )
  .output(OperationResultSchema);
