import type {
  CloudFolderReviewCounts,
  CloudFolderReviewEntry,
  CloudFolderReviewItemContentResult,
  CloudFolderReviewPage,
  CloudFolderReviewPageResult,
  CloudFolderReviewResult,
  CloudFolderReviewStatusResult,
  CloudFolderReviewSummary,
  CloudFolderSafety,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { screen, waitFor } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { expect, vi } from 'vitest';
import { _resetCloudFolderState } from '@/lib/cloud-folder-state';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { CloudFolderReviewDialog } from './CloudFolderReviewDialog';

export const BRAIN_URL = 'https://ok.example.com/projects/22222222-2222-4222-8222-222222222222';
export const REVISION = 'a'.repeat(64);
export const NEXT_REVISION = 'b'.repeat(64);

export const COUNTS: CloudFolderReviewCounts = {
  affected: 15,
  deleted: 9,
  byClass: { additions: 3, edits: 2, renames: 1, deletions: 9 },
  byLane: {
    document: { additions: 2, edits: 2, renames: 1, deletions: 7 },
    asset: { additions: 1, edits: 0, renames: 0, deletions: 2 },
  },
  relatedEdits: 2,
  outsideBinding: 1,
  operations: 15,
  stagedChoices: 1,
  localEffects: { restores: 1, replacements: 0, renames: 0, deletions: 0 },
};

export function safety(overrides: Partial<CloudFolderSafety> = {}): CloudFolderSafety {
  return {
    bindingId: 'binding-1',
    generation: 7,
    phase: 'paused',
    holds: [{ kind: 'bulk-review-required', since: 1, detail: {} }],
    rescanRequired: false,
    ...overrides,
  };
}

export function summary(
  overrides: Partial<CloudFolderReviewSummary> = {},
): CloudFolderReviewSummary {
  return {
    reviewId: 'review-1',
    revision: REVISION,
    sequence: 1,
    createdAtMs: 1_000,
    detectorVersion: 1,
    counts: COUNTS,
    zeroChange: false,
    dependenciesPending: false,
    keptPausedAtMs: null,
    stale: false,
    ...overrides,
  };
}

export function statusResult(
  overrides: Partial<Extract<CloudFolderReviewStatusResult, { ok: true }>> = {},
): CloudFolderReviewStatusResult {
  return {
    ok: true,
    status: safety(),
    review: summary(),
    freshness: { checked: true, stale: false, reasons: [] },
    settling: null,
    history: [],
    ...overrides,
  };
}

export function op(
  operationId: string,
  kind: 'create' | 'update' | 'rename' | 'delete',
  path: string,
  extra: Partial<Extract<CloudFolderReviewEntry, { kind: 'operation' }>['value']> = {},
): CloudFolderReviewEntry {
  return {
    kind: 'operation',
    value: {
      operationId,
      kind,
      lane: 'document',
      itemId: kind === 'create' ? null : `item-${operationId}`,
      sourcePath: kind === 'create' || kind === 'update' ? null : path,
      destinationPath: kind === 'delete' ? null : kind === 'rename' ? `${path}.moved` : path,
      localPresence: kind === 'delete' ? { kind: 'absent' } : { kind: 'present', digest: 'd' },
      intendedDigest: kind === 'create' || kind === 'update' ? 'd' : null,
      expectedCloud: [],
      dependsOn: [],
      derived: false,
      outsideBinding: false,
      conflictId: null,
      ...extra,
    },
  };
}

export function page(
  entries: readonly CloudFolderReviewEntry[],
  start: number,
  total: number,
  revision = REVISION,
): CloudFolderReviewPageResult {
  const complete = start + entries.length === total;
  const body: CloudFolderReviewPage = {
    reviewId: 'review-1',
    revision,
    sequence: 1,
    counts: COUNTS,
    totals: { operations: total, stagedChoices: 0, localEffects: 0 },
    start,
    entries,
    next: complete ? null : `${revision}:${start + entries.length}`,
    complete,
  };
  return { ok: true, status: safety(), review: summary({ revision }), page: body };
}

export interface Bridge {
  folderReviewStatus: ReturnType<typeof vi.fn>;
  folderReviewPage: ReturnType<typeof vi.fn>;
  folderReviewRefresh: ReturnType<typeof vi.fn>;
  folderReviewKeepPaused: ReturnType<typeof vi.fn>;
  folderReviewResume: ReturnType<typeof vi.fn>;
  folderReviewApprove: ReturnType<typeof vi.fn>;
  folderReviewReject: ReturnType<typeof vi.fn>;
  folderReviewItemContent: ReturnType<typeof vi.fn>;
}

export function installBridge(options: {
  readonly status?: () => CloudFolderReviewStatusResult | Promise<CloudFolderReviewStatusResult>;
  readonly pages?: (cursor: string | null | undefined) => CloudFolderReviewPageResult;
  readonly approve?: () => Promise<CloudFolderReviewResult>;
  readonly reject?: () => Promise<CloudFolderReviewResult>;
  readonly refresh?: () => Promise<CloudFolderReviewResult>;
  readonly item?: (
    itemKey: string,
  ) => CloudFolderReviewItemContentResult | Promise<CloudFolderReviewItemContentResult>;
}): Bridge {
  const ok: CloudFolderReviewResult = { ok: true, status: safety(), review: null };
  const bridge: Bridge = {
    folderReviewStatus: vi.fn(async () => (options.status ?? (() => statusResult()))()),
    folderReviewPage: vi.fn(async (input: { cursor?: string | null }) =>
      (options.pages ?? (() => page([op('op-1', 'create', 'notes/a.md')], 0, 1)))(input.cursor),
    ),
    folderReviewRefresh: vi.fn(options.refresh ?? (async () => ok)),
    folderReviewKeepPaused: vi.fn(async () => ({ ...ok, review: summary(), keptPausedAtMs: 5 })),
    folderReviewResume: vi.fn(async () => ok),
    folderReviewApprove: vi.fn(options.approve ?? (async () => ok)),
    folderReviewReject: vi.fn(options.reject ?? (async () => ok)),
    folderReviewItemContent: vi.fn(
      async (input: { itemKey: string }): Promise<CloudFolderReviewItemContentResult> =>
        options.item?.(input.itemKey) ?? {
          ok: true,
          local: { kind: 'document', text: 'after' },
          cloud: { kind: 'document', text: 'before' },
        },
    ),
  };
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { cloud: bridge },
  });
  return bridge;
}

export function uninstallBridge(): void {
  _resetCloudFolderState();
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
}

export function renderDialog(current: CloudFolderSafety = safety(), onOpenChange = vi.fn()) {
  const dialog = (next: CloudFolderSafety) => (
    <CloudFolderReviewDialog
      projectUrl={BRAIN_URL}
      safety={next}
      open={true}
      onOpenChange={onOpenChange}
    />
  );
  const view = renderWithI18n(dialog(current));
  return { ...view, onOpenChange, show: (next: CloudFolderSafety) => view.rerender(dialog(next)) };
}

export async function openDetails(user: UserEvent): Promise<HTMLElement> {
  const toggle = await screen.findByTestId('cloud-folder-review-details-toggle');
  await user.click(toggle);
  await waitFor(() => expect(toggle.getAttribute('aria-expanded')).toBe('true'));
  return toggle;
}
