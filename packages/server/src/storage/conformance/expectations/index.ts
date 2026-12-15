import type { Expectation } from '../types.ts';
import {
  anAssetPutReadsBackTheBytesItStored,
  aPutAtATakenPathIsRefusedWithoutOverwriting,
  aRangedGetAnswersExactlyTheRequestedSlice,
  deletingAnAssetTwiceSucceedsAndLeavesNothingToHead,
  headingAnAbsentAssetReadsAsNull,
} from './asset-byte-surface.ts';
import { sameBytesInADirectoryAreFoundAsADuplicate } from './asset-dedup.ts';
import { aNamedAssetAnswersTheHashOfItsOwnBytes } from './asset-hash-read.ts';
import { aDirectoryListingNamesTheSiblingsTheCollisionWalkMustAvoid } from './asset-name-listing.ts';
import { aStoredAssetServesRangesOverHttp } from './asset-serve-surface.ts';
import { aContentWriteAdvancesTheContentGeneration } from './content-generation.ts';
import {
  aContentWriteMovesTheCorpusChangeKey,
  readingTheCorpusMaterializesNoDocument,
  theCorpusReadAnswersWellFormedRowsForLiveDocuments,
  theCorpusRowCarriesTheSameBytesAsTheStoredHeadRead,
} from './corpus-read-surface.ts';
import { freshDocHistoryIsWellFormed } from './fresh-doc-history.ts';
import { newestVersionAfterAnEditIsReadable } from './newest-version-after-edit-readable.ts';
import {
  absentNameIsNotFoundOnBothReadSurfaces,
  anEmptyBodyReadsAsPresentNotAbsent,
  anUnloadedRegistryResidentDocumentReadsWithoutLoading,
  aReservedNameIsRejectedOnBothReadSurfaces,
  documentAndMetaAgreeForAReadableDoc,
  readingMetadataDoesNotMaterializeADocument,
} from './read-surface.ts';
import { restoreOfUnopenedFollowsSeedStrategy } from './restore-seed-strategy.ts';
import { unknownVersionIsNotFound } from './unknown-version-not-found.ts';

export {
  anAssetPutReadsBackTheBytesItStored,
  aPutAtATakenPathIsRefusedWithoutOverwriting,
  aRangedGetAnswersExactlyTheRequestedSlice,
  deletingAnAssetTwiceSucceedsAndLeavesNothingToHead,
  headingAnAbsentAssetReadsAsNull,
} from './asset-byte-surface.ts';
export { sameBytesInADirectoryAreFoundAsADuplicate } from './asset-dedup.ts';
export { aNamedAssetAnswersTheHashOfItsOwnBytes } from './asset-hash-read.ts';
export { aDirectoryListingNamesTheSiblingsTheCollisionWalkMustAvoid } from './asset-name-listing.ts';
export { aStoredAssetServesRangesOverHttp } from './asset-serve-surface.ts';
export { aContentWriteAdvancesTheContentGeneration } from './content-generation.ts';
export {
  aContentWriteMovesTheCorpusChangeKey,
  readingTheCorpusMaterializesNoDocument,
  theCorpusReadAnswersWellFormedRowsForLiveDocuments,
  theCorpusRowCarriesTheSameBytesAsTheStoredHeadRead,
} from './corpus-read-surface.ts';
export { freshDocHistoryIsWellFormed } from './fresh-doc-history.ts';
export { newestVersionAfterAnEditIsReadable } from './newest-version-after-edit-readable.ts';
export {
  absentNameIsNotFoundOnBothReadSurfaces,
  anEmptyBodyReadsAsPresentNotAbsent,
  anUnloadedRegistryResidentDocumentReadsWithoutLoading,
  aReservedNameIsRejectedOnBothReadSurfaces,
  documentAndMetaAgreeForAReadableDoc,
  readingMetadataDoesNotMaterializeADocument,
} from './read-surface.ts';
export { restoreOfUnopenedFollowsSeedStrategy } from './restore-seed-strategy.ts';
export { unknownVersionIsNotFound } from './unknown-version-not-found.ts';

export const EXPECTATIONS: readonly Expectation[] = [
  freshDocHistoryIsWellFormed,
  unknownVersionIsNotFound,
  newestVersionAfterAnEditIsReadable,
  restoreOfUnopenedFollowsSeedStrategy,
  documentAndMetaAgreeForAReadableDoc,
  absentNameIsNotFoundOnBothReadSurfaces,
  anEmptyBodyReadsAsPresentNotAbsent,
  readingMetadataDoesNotMaterializeADocument,
  aReservedNameIsRejectedOnBothReadSurfaces,
  anUnloadedRegistryResidentDocumentReadsWithoutLoading,
  theCorpusReadAnswersWellFormedRowsForLiveDocuments,
  readingTheCorpusMaterializesNoDocument,
  aContentWriteMovesTheCorpusChangeKey,
  theCorpusRowCarriesTheSameBytesAsTheStoredHeadRead,
  aContentWriteAdvancesTheContentGeneration,
  anAssetPutReadsBackTheBytesItStored,
  aPutAtATakenPathIsRefusedWithoutOverwriting,
  deletingAnAssetTwiceSucceedsAndLeavesNothingToHead,
  headingAnAbsentAssetReadsAsNull,
  aRangedGetAnswersExactlyTheRequestedSlice,
  aStoredAssetServesRangesOverHttp,
  sameBytesInADirectoryAreFoundAsADuplicate,
  aDirectoryListingNamesTheSiblingsTheCollisionWalkMustAvoid,
  aNamedAssetAnswersTheHashOfItsOwnBytes,
];
