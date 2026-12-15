import { useLingui } from '@lingui/react/macro';
import { useEffect, useEffectEvent, useState } from 'react';
import type { MarketingSubscription } from '@/lib/proactive-cards-store';
import { usePersonalConnection } from '@/settings/root/personal-connection';
import { useSetting } from '@/settings/root/use-setting';

function useSettingsBelongToAnAccount(): boolean {
  const { person } = usePersonalConnection();
  return person !== undefined && person !== 'device';
}

export function useKnownMarketingSubscription(): MarketingSubscription {
  const signedIn = useSettingsBelongToAnAccount();
  const { state, value } = useSetting('emails.subscribedToMarketing');
  if (!signedIn) return 'loading';
  if (value) return 'subscribed';
  switch (state) {
    case 'current':
      return 'not-subscribed';
    case 'loading':
      return 'loading';
    case 'last-known':
    case 'refused':
    case 'not-served':
      return 'unavailable';
  }
}

export function useMarketingSubscription() {
  const { t } = useLingui();
  const signedIn = useSettingsBelongToAnAccount();
  const setting = useSetting('emails.subscribedToMarketing', {
    setting: t`Product updates`,
    completionNotice: 'feature',
  });
  const [unrecorded, setUnrecorded] = useState(false);
  const record = () => {
    setting.set(true, {
      onFailed: (error) =>
        console.warn('[subscribe] the subscription was not recorded on the account', error),
    });
  };
  const recordLater = useEffectEvent(() => {
    setUnrecorded(false);
    record();
  });
  const recordable = signedIn && setting.canChange;
  useEffect(() => {
    if (unrecorded && recordable) recordLater();
  }, [unrecorded, recordable]);
  return {
    subscribed: signedIn && setting.value,
    recordSubscribed: () => {
      if (recordable) record();
      else if (signedIn) setUnrecorded(true);
    },
  };
}
