import { describe, expect, test } from 'vitest';
import { workspaceStorageReading } from './workspace-storage-notice';

const WORKSPACE_ID = '7d3c2a10-5b1e-4f2a-9c8d-0e1f2a3b4c5d';
const PAGES_LIMIT = 2_000_000_000;
const FILES_LIMIT = 10_000_000_000;

describe('the workspace storage reading', () => {
  test('does not name a limit the workspace has reached but not passed', () => {
    const reading = workspaceStorageReading('account-ada', {
      workspaceId: WORKSPACE_ID,
      status: 'over',
      documentStorage: { usedBytes: PAGES_LIMIT, limitBytes: PAGES_LIMIT },
      assetStorage: { usedBytes: 11_400_000_000, limitBytes: FILES_LIMIT },
    });

    expect(reading).toEqual({
      accountId: 'account-ada',
      workspaceId: WORKSPACE_ID,
      status: 'over',
      over: [{ limit: 'assetStorage', usedBytes: 11_400_000_000, limitBytes: FILES_LIMIT }],
      limits: { documentStorage: PAGES_LIMIT, assetStorage: FILES_LIMIT },
    });
  });

  test('reads a workspace within its limits as within', () => {
    const reading = workspaceStorageReading('account-ada', {
      workspaceId: WORKSPACE_ID,
      status: 'within',
      documentStorage: { usedBytes: 1_200_000_000, limitBytes: PAGES_LIMIT },
      assetStorage: { usedBytes: 4_000_000_000, limitBytes: FILES_LIMIT },
    });

    expect(reading).toEqual({
      accountId: 'account-ada',
      workspaceId: WORKSPACE_ID,
      status: 'within',
    });
  });
});

describe('the workspace storage reading close to a limit', () => {
  test.each([
    {
      case: 'files at 92% of their limit',
      documents: 1_200_000_000,
      assets: 9_200_000_000,
      near: [{ limit: 'assetStorage', usedBytes: 9_200_000_000, limitBytes: FILES_LIMIT }],
    },
    {
      case: 'files at exactly 90% of their limit',
      documents: 1_200_000_000,
      assets: 9_000_000_000,
      near: [{ limit: 'assetStorage', usedBytes: 9_000_000_000, limitBytes: FILES_LIMIT }],
    },
    {
      case: 'pages at their limit but not past it',
      documents: PAGES_LIMIT,
      assets: 4_000_000_000,
      near: [{ limit: 'documentStorage', usedBytes: PAGES_LIMIT, limitBytes: PAGES_LIMIT }],
    },
    {
      case: 'both limits past 90%',
      documents: 1_900_000_000,
      assets: 9_500_000_000,
      near: [
        { limit: 'documentStorage', usedBytes: 1_900_000_000, limitBytes: PAGES_LIMIT },
        { limit: 'assetStorage', usedBytes: 9_500_000_000, limitBytes: FILES_LIMIT },
      ],
    },
  ])('names the limits that are close with $case', ({ documents, assets, near }) => {
    const reading = workspaceStorageReading('account-ada', {
      workspaceId: WORKSPACE_ID,
      status: 'within',
      documentStorage: { usedBytes: documents, limitBytes: PAGES_LIMIT },
      assetStorage: { usedBytes: assets, limitBytes: FILES_LIMIT },
    });

    expect(reading).toEqual({
      accountId: 'account-ada',
      workspaceId: WORKSPACE_ID,
      status: 'near',
      near,
      limits: { documentStorage: PAGES_LIMIT, assetStorage: FILES_LIMIT },
    });
  });

  test('reads files just under 90% of their limit as within', () => {
    const reading = workspaceStorageReading('account-ada', {
      workspaceId: WORKSPACE_ID,
      status: 'within',
      documentStorage: { usedBytes: 1_799_999_999, limitBytes: PAGES_LIMIT },
      assetStorage: { usedBytes: 8_999_999_999, limitBytes: FILES_LIMIT },
    });

    expect(reading.status).toBe('within');
  });

  test('reads a limit with no cap as never close', () => {
    const reading = workspaceStorageReading('account-ada', {
      workspaceId: WORKSPACE_ID,
      status: 'within',
      documentStorage: { usedBytes: 1_200_000_000, limitBytes: PAGES_LIMIT },
      assetStorage: { usedBytes: 99_000_000_000, limitBytes: null },
    });

    expect(reading.status).toBe('within');
  });
});
