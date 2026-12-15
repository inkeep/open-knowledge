import { useLingui } from '@lingui/react/macro';
import { matchMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useEffectEvent } from 'react';
import { filesSettingNotice } from '@/components/files-section-reveal-store';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { revealEditorBeforeActing } from '@/lib/reveal-editor';
import { publishHiddenFilesMenuState } from '@/lib/view-menu-state-store';
import { settingWriteRun } from './setting-place';
import { useSettingsPlaces } from './settings-root';
import { useSetting } from './use-setting';

export function HiddenFilesMenuState({ hasTree }: { readonly hasTree: boolean }) {
  const { t } = useLingui();
  const setting = useSetting('files.showHidden', filesSettingNotice(t`Hidden files`));
  const offered = hasTree && setting.state !== 'not-served';
  const checked = offered && setting.value;
  const enabled = offered && setting.canChange;
  const places = useSettingsPlaces();
  const queries = useQueryClient();
  const reportSettled = useEffectEvent(() =>
    publishHiddenFilesMenuState(offered, checked, enabled),
  );
  useEffect(() => {
    if (!offered) return;
    const { mutationKey } = settingWriteRun(places, 'files.showHidden').track;
    return queries.getMutationCache().subscribe((event) => {
      if (
        event.type === 'updated' &&
        (event.action.type === 'success' || event.action.type === 'error') &&
        matchMutation({ mutationKey, exact: true }, event.mutation)
      )
        reportSettled();
    });
  }, [places, queries, offered]);
  useEffect(() => {
    publishHiddenFilesMenuState(offered, checked, enabled);
  }, [offered, checked, enabled]);
  useEffect(() => () => publishHiddenFilesMenuState(false, false, false), []);
  const toggle = useEffectEvent(() => {
    if (!enabled) return;
    revealEditorBeforeActing();
    setting.set(!setting.value);
  });
  useEffect(() => subscribeLocalMenuAction(['toggle-show-hidden-files'], toggle), []);
  return null;
}
