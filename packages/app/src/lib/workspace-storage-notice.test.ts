import { describe, expect, test } from 'vitest';
import { workspaceStorageReading } from './workspace-storage-notice';

const WORKSPACE_ID = '7d3c2a10-5b1e-4f2a-9c8d-0e1f2a3b4c5d';
const PAGES_LIMIT = 2_000_000_000;
const FILES_LIMIT = 10_000_000_000;

function amount(status: string, usedBytes: number, limitBytes: number | null) {
  return { status, usedBytes, limitBytes };
}

describe('the workspace storage reading', () => {
  test('names only the limits the API reports over', () => {
    const reading = workspaceStorageReading('account-ada', {
      workspaceId: WORKSPACE_ID,
      documentStorage: amount('near', PAGES_LIMIT, PAGES_LIMIT),
      assetStorage: amount('over', 11_400_000_000, FILES_LIMIT),
    });

    expect(reading).toEqual({
      accountId: 'account-ada',
      workspaceId: WORKSPACE_ID,
      status: 'over',
      over: [{ limit: 'assetStorage', usedBytes: 11_400_000_000, limitBytes: FILES_LIMIT }],
      limits: { documentStorage: PAGES_LIMIT, assetStorage: FILES_LIMIT },
    });
  });

  test('reads a workspace the API reports within its limits as within', () => {
    const reading = workspaceStorageReading('account-ada', {
      workspaceId: WORKSPACE_ID,
      documentStorage: amount('within', 1_200_000_000, PAGES_LIMIT),
      assetStorage: amount('within', 9_500_000_000, FILES_LIMIT),
    });

    expect(reading).toEqual({
      accountId: 'account-ada',
      workspaceId: WORKSPACE_ID,
      status: 'within',
    });
  });

  test('reads a status this client does not know as within', () => {
    const reading = workspaceStorageReading('account-ada', {
      workspaceId: WORKSPACE_ID,
      documentStorage: amount('within', 1_200_000_000, PAGES_LIMIT),
      assetStorage: amount('nearly-over', 9_900_000_000, FILES_LIMIT),
    });

    expect(reading.status).toBe('within');
  });
});

describe('the workspace storage reading close to a limit', () => {
  test.each([
    {
      case: 'files',
      documents: amount('within', 1_200_000_000, PAGES_LIMIT),
      assets: amount('near', 9_200_000_000, FILES_LIMIT),
      near: [{ limit: 'assetStorage', usedBytes: 9_200_000_000, limitBytes: FILES_LIMIT }],
    },
    {
      case: 'pages',
      documents: amount('near', PAGES_LIMIT, PAGES_LIMIT),
      assets: amount('within', 4_000_000_000, FILES_LIMIT),
      near: [{ limit: 'documentStorage', usedBytes: PAGES_LIMIT, limitBytes: PAGES_LIMIT }],
    },
    {
      case: 'both limits',
      documents: amount('near', 1_900_000_000, PAGES_LIMIT),
      assets: amount('near', 9_500_000_000, FILES_LIMIT),
      near: [
        { limit: 'documentStorage', usedBytes: 1_900_000_000, limitBytes: PAGES_LIMIT },
        { limit: 'assetStorage', usedBytes: 9_500_000_000, limitBytes: FILES_LIMIT },
      ],
    },
  ])('names $case when the API reports them near', ({ documents, assets, near }) => {
    const reading = workspaceStorageReading('account-ada', {
      workspaceId: WORKSPACE_ID,
      documentStorage: documents,
      assetStorage: assets,
    });

    expect(reading).toEqual({
      accountId: 'account-ada',
      workspaceId: WORKSPACE_ID,
      status: 'near',
      near,
      limits: { documentStorage: PAGES_LIMIT, assetStorage: FILES_LIMIT },
    });
  });

  test('reads a limit with no cap as never close', () => {
    const reading = workspaceStorageReading('account-ada', {
      workspaceId: WORKSPACE_ID,
      documentStorage: amount('within', 1_200_000_000, PAGES_LIMIT),
      assetStorage: amount('near', 99_000_000_000, null),
    });

    expect(reading.status).toBe('within');
  });
});
