import type { BrainTransaction } from '../../db/open.ts';
import {
  type AssetVersionHistoryRequest,
  type AssetVersionRow,
  listAssetVersionHistory,
} from './asset-versions.ts';

export function listAssetVersions(
  conn: BrainTransaction,
  request: AssetVersionHistoryRequest,
): { readonly items: readonly AssetVersionRow[]; readonly nextBeforeSeq: number | null } {
  const page = listAssetVersionHistory(conn, request);
  return {
    items: page.items.map(
      ({
        restoredFromVersionId: _restoredFrom,
        creditedName: _creditedName,
        creditedEmail: _creditedEmail,
        principalId: _principalId,
        actorClientId: _actorClientId,
        actorConnectionType: _actorConnectionType,
        actorSessionName: _actorSessionName,
        ...row
      }) => row,
    ),
    nextBeforeSeq: page.nextBeforeSeq,
  };
}
