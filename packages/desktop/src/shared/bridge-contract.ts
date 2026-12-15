import type {
  OkCheckTargetExistsResult,
  OkDesktopBridge,
  OkHeadBranchInfo,
} from '@inkeep/openknowledge-core/desktop-bridge';

export type * from '@inkeep/openknowledge-core/desktop-bridge';

export type CheckTargetExistsResult = OkCheckTargetExistsResult;
export type HeadBranchInfo = OkHeadBranchInfo;

declare global {
  interface Window {
    okDesktop?: OkDesktopBridge;
  }
}
