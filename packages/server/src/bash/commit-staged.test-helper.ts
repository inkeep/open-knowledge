import type { ExecCatalogPlan, ExecCatalogRequest } from '../storage/providers.ts';

const INERT_PLAN: ExecCatalogPlan = {
  ok: true,
  docIds: new Map(),
  createdPaths: new Map(),
  executableChanges: [],
  sql: () => {},
  settle: () => ({
    removedDocs: [],
    deletedDocs: [],
    deletedAssets: [],
    discardedUploads: [],
    movedDocs: [],
  }),
};

export function inertExecCommit(): <T>(
  commit: (plan: ExecCatalogPlan) => Promise<T>,
  request: ExecCatalogRequest,
) => Promise<T> {
  return (commit) => commit(INERT_PLAN);
}

export function refusingExecCommit(
  reason: Exclude<Extract<ExecCatalogPlan, { ok: false }>['reason'], 'storage-quota-exceeded'>,
  subject: string,
  clashesWith = subject,
): <T>(commit: (plan: ExecCatalogPlan) => Promise<T>, request: ExecCatalogRequest) => Promise<T> {
  return (commit) =>
    commit(
      reason === 'case-clash'
        ? { ok: false, reason, subject, clashesWith }
        : { ok: false, reason, subject },
    );
}

export async function noPageReplay(): Promise<never> {
  throw new Error('this commit stages no page write');
}
