export interface HistoryLineagePolicy {
  readonly renameEntries: 'listed' | 'hidden-until-cloud-timeline-lists-renames';
}

export const LOCAL_HISTORY_LINEAGE: HistoryLineagePolicy = { renameEntries: 'listed' };

export const CLOUD_HISTORY_LINEAGE: HistoryLineagePolicy = {
  renameEntries: 'hidden-until-cloud-timeline-lists-renames',
};
