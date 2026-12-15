import type {
  CloudFolderBranchAnswer,
  CloudFolderBranchProposal,
  CloudFolderBranchRequest,
  CloudFolderBranchSelection,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseBranchSelections } from '@inkeep/openknowledge-daemon/bindings';

export interface BranchRequestWindow {
  readonly id: number;
  send(request: CloudFolderBranchRequest): void;
  onGone(listener: () => void): () => void;
}

interface FolderBranchQuestion {
  readonly projectUrl: string;
  readonly projectName: string;
  readonly folder: string;
  readonly proposal: CloudFolderBranchProposal;
}

export interface FolderBranchRequests {
  ask(question: FolderBranchQuestion): Promise<readonly CloudFolderBranchSelection[] | null>;
  answer(senderId: number, answer: CloudFolderBranchAnswer): boolean;
}

interface PendingRequest {
  readonly windowId: number;
  readonly settle: (selections: readonly CloudFolderBranchSelection[] | null) => void;
}

export function createFolderBranchRequests(deps: {
  readonly windowFor: (brainUrl: string) => BranchRequestWindow | null;
  readonly randomUUID: () => string;
}): FolderBranchRequests {
  const pending = new Map<string, PendingRequest>();
  return {
    ask(question) {
      const target = deps.windowFor(question.projectUrl);
      if (target === null) return Promise.resolve(null);
      const requestId = deps.randomUUID();
      return new Promise((resolve) => {
        let stopWatching: () => void = () => undefined;
        const settle = (selections: readonly CloudFolderBranchSelection[] | null): void => {
          if (!pending.delete(requestId)) return;
          stopWatching();
          resolve(selections);
        };
        pending.set(requestId, { windowId: target.id, settle });
        stopWatching = target.onGone(() => settle(null));
        try {
          target.send({ requestId, ...question });
        } catch {
          settle(null);
        }
      });
    },
    answer(senderId, answer) {
      const request = pending.get(answer.requestId);
      if (request === undefined || request.windowId !== senderId) return false;
      if (answer.selections === null) {
        request.settle(null);
        return true;
      }
      const selections = parseBranchSelections(answer.selections);
      request.settle(selections);
      return selections !== null;
    },
  };
}
