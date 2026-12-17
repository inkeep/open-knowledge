import { DOCS_BASE_URL } from '../constants/origins.ts';

export const WARNING_PAGES_URL = `${DOCS_BASE_URL}/warnings` as const;

export const WARNING_CODES = [
  'skill_name_vendor_word',
  'skill_body_too_long',
  'skill_baseline_not_recorded',
  'skill_no_description',
  'skill_scripts_present',
  'skill_copy_kept',
  'skill_no_targets',
  'skill_name_conflict',
  'skill_fork_name_unpatched',
  'skill_place_path_invalid',
  'skill_place_fork_refused',
  'skill_links_not_permitted',
  'skill_linked_folder',
  'skill_link_not_renamed',
  'skill_links_not_rewritten',
  'skill_import_record_not_moved',
  'skill_import_record_not_removed',
  'skill_copy_not_replaced',
  'skill_frontmatter_not_updated',
  'skill_frontmatter_keys_dropped',
  'skill_source_not_recorded',
  'skill_update_not_recorded',
  'skill_version_not_refreshed',
  'skill_move_cleanup_failed',
  'skill_files_not_restored',
  'skill_write_not_yet_visible',
  'content_divergence',
  'mermaid_parse_error',
  'disk_edit_reconciled',
  'capacity_near_full',
  'capacity_full',
  'storage_near_limit',
  'exec_enrichment_omitted',
  'exec_advisories_omitted',
  'exec_report_failed',
  'move_link_rewrite_failed',
  'move_links_not_rewritten',
  'move_links_skipped',
  'move_relink_refused_credential',
  'move_relink_refused_permission',
  'move_relink_refused_superseded',
  'move_relink_refused_stale',
  'file_binary_not_read',
  'file_not_ready',
  'file_read_failed',
  'file_not_copied',
  'file_not_delivered',
  'files_read_omitted',
  'site_asset_unavailable',
  'site_asset_download_refused',
  'site_external_image',
  'site_component_unsupported',
  'site_link_unavailable',
  'site_lifecycle_notice',
  'site_path_collision',
  'site_over_ceiling',
  'site_og_image_fallback',
  'site_diagram_unavailable',
  'site_comment_hidden',
  'site_comment_marker_kept',
  'site_html_hidden',
  'site_callout_color_dropped',
  'folder_not_moved',
  'component_prop_invalid',
] as const;

export type WarningCode = (typeof WARNING_CODES)[number];

export const WARNING_CODE_MEANINGS = {
  folder_not_moved:
    'The Cloud brain was deleted, but the move to the system Trash could not be confirmed',
  skill_name_vendor_word: 'The skill name contains a vendor term',
  skill_body_too_long: 'The body of `SKILL.md` exceeds the recommended length',
  skill_baseline_not_recorded:
    'OpenKnowledge did not record the installed version, so you cannot restore it',
  skill_no_description: '`SKILL.md` has no description',
  skill_scripts_present:
    'The skill includes scripts. OpenKnowledge never runs them, but the AI tool you install the skill in may run them',
  skill_copy_kept: 'A manually installed copy in another AI tool folder was left unchanged',
  skill_no_targets: 'No AI tool received a copy of the skill',
  skill_name_conflict: 'An AI tool already has a different skill with the same name',
  skill_fork_name_unpatched: 'The `name` field in one copy’s frontmatter could not be updated',
  skill_place_path_invalid: 'An invalid AI tool folder path prevented installation',
  skill_place_fork_refused:
    'An AI tool folder contains a different copy. That copy was left unchanged',
  skill_links_not_permitted: 'OpenKnowledge could not create a link in an AI tool folder',
  skill_linked_folder:
    'OpenKnowledge skipped an AI tool folder because its path contains a symbolic link',
  skill_link_not_renamed:
    'The link kept its old name or could not be updated to point to the renamed skill. Check `detail`',
  skill_links_not_rewritten: 'Some documents still link to the old skill or file path',
  skill_import_record_not_moved:
    'The skill was renamed, but its import record still uses the old name',
  skill_import_record_not_removed: 'The import record moved, but the old record still exists',
  skill_copy_not_replaced: 'OpenKnowledge could not replace a folder with a link to the skill',
  skill_frontmatter_not_updated:
    'OpenKnowledge could not update the frontmatter in `SKILL.md`. Its name may differ from the skill name',
  skill_frontmatter_keys_dropped:
    'Only the name and description were saved in the frontmatter of `SKILL.md`',
  skill_source_not_recorded:
    'The import succeeded, but OpenKnowledge could not save the source for future updates',
  skill_update_not_recorded:
    'The update succeeded, but the saved version is out of date. You may see the same update again',
  skill_version_not_refreshed:
    'The skill may appear modified because OpenKnowledge could not refresh its version after the move',
  skill_move_cleanup_failed: 'The skill moved, but cleanup failed after the original was removed',
  skill_files_not_restored:
    'Only `SKILL.md` was restored. This version has no record of the other files, so they stayed unchanged',
  skill_write_not_yet_visible: 'The change was saved. You may briefly see the previous version',
  content_divergence:
    'The saved text differs from the text you sent. Read the document again before editing it',
  mermaid_parse_error: 'A Mermaid diagram in the document cannot render',
  component_prop_invalid:
    'A component in the document has a prop that it does not take, or a value that it does not allow',
  disk_edit_reconciled:
    'OpenKnowledge merged a change from disk into your edit. Read the document again',
  capacity_near_full:
    'The brain is almost full. This warning appears on each write until space is available',
  capacity_full:
    'The brain is full and blocks most writes. This warning appears on each write until space is available',
  storage_near_limit:
    'Uploads are near the storage limit. This warning appears on each upload until space is available',
  exec_enrichment_omitted: 'Some details were left out of the command result',
  exec_advisories_omitted: 'Some advisories were left out of the command result',
  exec_report_failed: 'The command ran but its report could not be built',
  move_link_rewrite_failed: 'Links to the moved documents could not be rewritten',
  move_links_not_rewritten: 'Links to the moved documents were not rewritten',
  move_links_skipped: 'Some documents linking to the moved documents were skipped',
  move_relink_refused_credential:
    'Links to the moved documents did not change because the command requires current brain credentials',
  move_relink_refused_permission:
    'Links to the moved documents did not change because you lack permission to edit the linking documents',
  move_relink_refused_superseded:
    'Links to the moved documents did not change because your brain access changed during the command',
  move_relink_refused_stale:
    'Links to the moved documents did not change because OpenKnowledge could not confirm your access',
  file_binary_not_read: 'A binary file was not read as text',
  file_not_ready: 'A file is still being uploaded',
  file_read_failed: 'A file could not be read',
  file_not_copied: 'A file could not be copied',
  file_not_delivered: 'A file could not be delivered',
  files_read_omitted: 'Files past the read limit were left out',
  site_asset_unavailable: 'A file the page links to could not be published',
  site_asset_download_refused: 'A file offered for download was withheld from the site',
  site_external_image: 'An image from another site was left out',
  site_component_unsupported: 'A component the site cannot render was left out',
  site_link_unavailable: 'A link to a page that is not published was removed',
  site_lifecycle_notice: "A notice about the page's publishing state",
  site_path_collision: 'Two pages asked for the same site path',
  site_over_ceiling: 'A diagram was too large to publish',
  site_og_image_fallback: 'The default preview image was used',
  site_diagram_unavailable: 'A diagram could not be rendered',
  site_comment_hidden: 'A comment was hidden from the published page',
  site_comment_marker_kept: 'A comment marker was kept as text on the published page',
  site_html_hidden: 'Raw HTML was hidden from the published page',
  site_callout_color_dropped: "A callout's color was dropped",
} as const satisfies Record<WarningCode, string>;
