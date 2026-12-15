import { useLayoutEffect } from 'react';
import { setLinkValidationVisible } from '@/editor/link-validation-policy';
import { settingDefault } from '@/settings/root/setting-names';
import { useSetting } from '@/settings/root/use-setting';

const LINKS = 'validation.links';

export function LinkValidationVisibility() {
  const { answeredEntry, placeAnswered, state } = useSetting(LINKS);
  const level = answeredEntry?.value ?? settingDefault(LINKS);
  const linksVisible = (placeAnswered || state === 'refused') && level !== 'off';
  useLayoutEffect(() => setLinkValidationVisible(linksVisible), [linksVisible]);
  return null;
}
