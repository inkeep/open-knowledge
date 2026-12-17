// STOP: this barrel carries the pure range planner, the conditional-request checks, the web writer and the type classifier to the content Worker, and nothing that reaches a session, an identity resolver, a database or Hocuspocus, so the serving Worker bundle stays small and holds no authority beyond the bucket.

export { ifMatchSatisfied, ifNoneMatchMatches, unmatchedIfRange } from './asset-conditional.ts';
export {
  type AssetServeHeaders,
  type AssetServePlan,
  decideRangeRequest,
  planAssetServe,
  type RangeDecision,
} from './asset-serve-plan.ts';
export { type AssetStreamSource, serveAssetResponse } from './asset-serve-web.ts';
export {
  type AssetDisposition,
  assetContentTypeForPath,
  assetDispositionHeader,
  classifyAssetDisposition,
} from './services/asset-classification.ts';
