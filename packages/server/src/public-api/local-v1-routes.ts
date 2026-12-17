import { listPublicApiProcedures, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import type { PublicApiServedProcedures } from './handler.ts';
import type { PublicApiRouteLabels } from './host.ts';

type ContractRouter = Parameters<typeof listPublicApiProcedures>[0];

export type LocalV1Condition =
  | 'asset-uploads'
  | 'comments-repository'
  | 'namespace-repository'
  | 'standard-profile';

export interface LocalV1Slice {
  readonly contract: ContractRouter;
  readonly servedWhen: 'always' | LocalV1Condition;
}

const {
  access: _cloudDocumentAccess,
  move: documentMove,
  duplicate: documentDuplicate,
  delete: documentDelete,
  ...localDocuments
} = publicApiContract.brains.documents;
const {
  create: folderCreate,
  move: folderMove,
  duplicate: folderDuplicate,
  delete: folderDelete,
  ...folderReads
} = publicApiContract.brains.folders;

type PublicContract = typeof publicApiContract;
type BrainsContract = PublicContract['brains'];

interface SliceOf<C extends ContractRouter> extends LocalV1Slice {
  readonly contract: C;
}

export interface LocalV1Routes {
  readonly skillRegistry: SliceOf<{ skillRegistry: PublicContract['skillRegistry'] }>;
  readonly brain: SliceOf<{
    brains: { get: BrainsContract['get']; update: BrainsContract['update'] };
  }>;
  readonly openedBrains: SliceOf<{ me: { brains: PublicContract['me']['brains'] } }>;
  readonly brainSettings: SliceOf<{ brains: { settings: BrainsContract['settings'] } }>;
  readonly usage: SliceOf<{ brains: { usage: BrainsContract['usage'] } }>;
  readonly bootstrap: SliceOf<{ brains: { bootstrap: BrainsContract['bootstrap'] } }>;
  readonly server: SliceOf<{ brains: { server: BrainsContract['server'] } }>;
  readonly search: SliceOf<{ brains: { search: BrainsContract['search'] } }>;
  readonly documents: SliceOf<{
    brains: {
      documents: typeof localDocuments;
      files: { import: BrainsContract['files']['import'] };
    };
  }>;
  readonly links: SliceOf<{
    brains: { links: BrainsContract['links']; tags: BrainsContract['tags'] };
  }>;
  readonly fileActions: SliceOf<{
    brains: {
      documents: {
        move: typeof documentMove;
        duplicate: typeof documentDuplicate;
        delete: typeof documentDelete;
      };
      folders: {
        create: typeof folderCreate;
        move: typeof folderMove;
        duplicate: typeof folderDuplicate;
        delete: typeof folderDelete;
      };
      assets: {
        move: BrainsContract['assets']['move'];
        duplicate: BrainsContract['assets']['duplicate'];
        delete: BrainsContract['assets']['delete'];
      };
      symlinks: { delete: BrainsContract['symlinks']['delete'] };
    };
  }>;
  readonly files: SliceOf<{
    brains: {
      files: { list: BrainsContract['files']['list'] };
      folders: typeof folderReads;
      symlinks: { get: BrainsContract['symlinks']['get'] };
    };
  }>;
  readonly comments: SliceOf<{ brains: { comments: BrainsContract['comments'] } }>;
  readonly trash: SliceOf<{ brains: { trash: BrainsContract['trash'] } }>;
  readonly uploads: SliceOf<{
    brains: {
      uploads: {
        create: BrainsContract['uploads']['create'];
        get: BrainsContract['uploads']['get'];
        complete: BrainsContract['uploads']['complete'];
        end: BrainsContract['uploads']['end'];
        delete: BrainsContract['uploads']['delete'];
      };
      assets: {
        get: BrainsContract['assets']['get'];
        lookup: BrainsContract['assets']['lookup'];
      };
    };
  }>;
  readonly folderSync: SliceOf<{
    brains: {
      folderSync: { capabilities: BrainsContract['folderSync']['capabilities'] };
    };
  }>;
}

export const localV1Routes: LocalV1Routes = {
  skillRegistry: {
    contract: {
      skillRegistry: publicApiContract.skillRegistry,
    },
    servedWhen: 'always',
  },
  brain: {
    contract: {
      brains: { get: publicApiContract.brains.get, update: publicApiContract.brains.update },
    },
    servedWhen: 'always',
  },
  openedBrains: {
    contract: { me: { brains: publicApiContract.me.brains } },
    servedWhen: 'standard-profile',
  },
  brainSettings: {
    contract: { brains: { settings: publicApiContract.brains.settings } },
    servedWhen: 'always',
  },
  usage: {
    contract: { brains: { usage: publicApiContract.brains.usage } },
    servedWhen: 'always',
  },
  bootstrap: {
    contract: { brains: { bootstrap: publicApiContract.brains.bootstrap } },
    servedWhen: 'always',
  },
  server: {
    contract: { brains: { server: publicApiContract.brains.server } },
    servedWhen: 'always',
  },
  search: {
    contract: { brains: { search: publicApiContract.brains.search } },
    servedWhen: 'always',
  },
  documents: {
    contract: {
      brains: {
        documents: localDocuments,
        files: { import: publicApiContract.brains.files.import },
      },
    },
    servedWhen: 'always',
  },
  links: {
    contract: {
      brains: { links: publicApiContract.brains.links, tags: publicApiContract.brains.tags },
    },
    servedWhen: 'always',
  },
  fileActions: {
    contract: {
      brains: {
        documents: { move: documentMove, duplicate: documentDuplicate, delete: documentDelete },
        folders: {
          create: folderCreate,
          move: folderMove,
          duplicate: folderDuplicate,
          delete: folderDelete,
        },
        assets: {
          move: publicApiContract.brains.assets.move,
          duplicate: publicApiContract.brains.assets.duplicate,
          delete: publicApiContract.brains.assets.delete,
        },
        symlinks: { delete: publicApiContract.brains.symlinks.delete },
      },
    },
    servedWhen: 'always',
  },
  files: {
    contract: {
      brains: {
        files: { list: publicApiContract.brains.files.list },
        folders: folderReads,
        symlinks: { get: publicApiContract.brains.symlinks.get },
      },
    },
    servedWhen: 'namespace-repository',
  },
  comments: {
    contract: { brains: { comments: publicApiContract.brains.comments } },
    servedWhen: 'comments-repository',
  },
  trash: {
    contract: { brains: { trash: publicApiContract.brains.trash } },
    servedWhen: 'always',
  },
  uploads: {
    contract: {
      brains: {
        uploads: {
          create: publicApiContract.brains.uploads.create,
          get: publicApiContract.brains.uploads.get,
          complete: publicApiContract.brains.uploads.complete,
          end: publicApiContract.brains.uploads.end,
          delete: publicApiContract.brains.uploads.delete,
        },
        assets: {
          get: publicApiContract.brains.assets.get,
          lookup: publicApiContract.brains.assets.lookup,
        },
      },
    },
    servedWhen: 'asset-uploads',
  },
  folderSync: {
    contract: {
      brains: { folderSync: { capabilities: publicApiContract.brains.folderSync.capabilities } },
    },
    servedWhen: 'always',
  },
};

const BRAIN_HOSTS = 'Cloud brains serve';

export function localV1OperationIds(slice: LocalV1Slice): ReadonlySet<string> {
  return new Set(listPublicApiProcedures(slice.contract).map(({ route }) => route.operationId));
}

export const LOCAL_V1_NOT_SERVED = {
  'me.settings': 'Personal settings and saved themes are served by the background process or Cloud',
  'brains.documents.access':
    'File sharing requires Cloud identity and authorization; Cloud brains serve these procedures',
  'brains.assetLinks': `The folder server keeps no asset-link index; ${BRAIN_HOSTS} these procedures`,
  'brains.skills': `The folder server does not serve skills over /v1; ${BRAIN_HOSTS} these procedures`,
  'brains.assets.versions':
    'The folder server keeps no file versions; Cloud brains serve these procedures',
  'brains.uploads.list':
    'The folder server keeps uploads only while they run and lists none; Cloud brains serve this procedure',
  'brains.uploads.refresh':
    'The folder server issues no upload descriptors; Cloud brains serve this procedure',
  'brains.folderSync.bindings': `The folder server runs no folder sync operations; ${BRAIN_HOSTS} these procedures`,
  'brains.folderSync.batches': `The folder server runs no folder sync operations; ${BRAIN_HOSTS} these procedures`,
} as const satisfies Readonly<Record<string, string>>;

const CHANGES_FILES_DIRECTLY = `The folder server routes this write but changes content only through its files and answers 503 not_supported; ${BRAIN_HOSTS} it`;

export const LOCAL_V1_REFUSED = {
  'brains.documents.create': CHANGES_FILES_DIRECTLY,
  'brains.files.import': CHANGES_FILES_DIRECTLY,
  'brains.documents.undo': CHANGES_FILES_DIRECTLY,
  'brains.documents.content.write': CHANGES_FILES_DIRECTLY,
  'brains.documents.content.findReplace': CHANGES_FILES_DIRECTLY,
  'brains.documents.content.frontmatter.patch': CHANGES_FILES_DIRECTLY,
  'brains.documents.versions.restore': CHANGES_FILES_DIRECTLY,
  'brains.documents.move': CHANGES_FILES_DIRECTLY,
  'brains.documents.duplicate': CHANGES_FILES_DIRECTLY,
  'brains.documents.delete': CHANGES_FILES_DIRECTLY,
  'brains.folders.create': CHANGES_FILES_DIRECTLY,
  'brains.folders.move': CHANGES_FILES_DIRECTLY,
  'brains.folders.duplicate': CHANGES_FILES_DIRECTLY,
  'brains.folders.delete': CHANGES_FILES_DIRECTLY,
  'brains.assets.move': CHANGES_FILES_DIRECTLY,
  'brains.assets.duplicate': CHANGES_FILES_DIRECTLY,
  'brains.assets.delete': CHANGES_FILES_DIRECTLY,
  'brains.symlinks.delete': CHANGES_FILES_DIRECTLY,
} as const satisfies Readonly<Partial<Record<PublicApiProcedurePath, string>>>;

type ProcedurePaths<R, Prefix extends string = ''> = {
  [K in keyof R & string]: '~orpc' extends keyof R[K]
    ? `${Prefix}${K}`
    : ProcedurePaths<R[K], `${Prefix}${K}.`>;
}[keyof R & string];

export type PublicApiProcedurePath = ProcedurePaths<typeof publicApiContract>;

const CONTRACT_PROCEDURES: ReadonlySet<string> = new Set(
  listPublicApiProcedures(publicApiContract).map(({ path }) => path.join('.')),
);

function isPublicApiProcedurePath(path: string): path is PublicApiProcedurePath {
  return CONTRACT_PROCEDURES.has(path);
}

function mergedContract(contracts: readonly ContractRouter[]): ContractRouter {
  const merged: Record<string, unknown> = {};
  for (const contract of contracts) {
    for (const [key, child] of Object.entries(contract)) {
      const present = merged[key];
      merged[key] =
        present === undefined || '~orpc' in (child as object)
          ? child
          : mergedContract([present as ContractRouter, child as ContractRouter]);
    }
  }
  return merged as ContractRouter;
}

export function localV1ServedContract(conditions: ReadonlySet<LocalV1Condition>): ContractRouter {
  return mergedContract(
    Object.values(localV1Routes)
      .filter(({ servedWhen }) => servedWhen === 'always' || conditions.has(servedWhen))
      .map(({ contract }) => contract),
  );
}

export function localV1ServedProcedures(
  conditions: ReadonlySet<LocalV1Condition>,
): ReadonlySet<PublicApiProcedurePath> {
  return new Set(
    listPublicApiProcedures(localV1ServedContract(conditions))
      .map(({ path }) => path.join('.'))
      .filter(isPublicApiProcedurePath),
  );
}

export function localV1RefusedProcedures(): ReadonlySet<PublicApiProcedurePath> {
  return new Set(Object.keys(LOCAL_V1_REFUSED) as (keyof typeof LOCAL_V1_REFUSED)[]);
}

export interface LocalV1Service {
  readonly procedures: ReadonlySet<PublicApiProcedurePath>;
  readonly dispatchers: readonly PublicApiRouteLabels[];
}

export function localV1Service(
  ...dispatchers: readonly (PublicApiRouteLabels & PublicApiServedProcedures)[]
): LocalV1Service {
  const procedures = new Set<PublicApiProcedurePath>();
  for (const dispatcher of dispatchers) {
    for (const procedure of dispatcher.procedures.keys()) {
      if (!isPublicApiProcedurePath(procedure))
        throw new Error(`Local /v1 procedure "${procedure}" is not in the public API contract`);
      if (procedures.has(procedure))
        throw new Error(`Local /v1 procedure "${procedure}" is served by more than one dispatcher`);
      procedures.add(procedure);
    }
  }
  return { procedures, dispatchers };
}
