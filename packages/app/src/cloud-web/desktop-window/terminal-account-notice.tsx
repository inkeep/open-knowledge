import { useLingui } from '@lingui/react/macro';
import { useEffect, useState } from 'react';
import { HeaderBanner } from '@/components/HeaderBanner';
import { sessionItem } from '@/lib/browser-storage/web-storage';

const terminalAccountNote = sessionItem('ok-sign-in-terminal-account', {
  per: 'app',
  because: "it carries one notice from a window's sign-in to the page that window shows next",
});

export function noteTerminalAccountForNextPage(): void {
  terminalAccountNote.write('replaced');
}

export function TerminalAccountNotice() {
  const { t } = useLingui();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const pending = window.setTimeout(() => {
      if (terminalAccountNote.read() === null) return;
      terminalAccountNote.remove();
      setShown(true);
    }, 0);
    return () => window.clearTimeout(pending);
  }, []);
  if (!shown) return null;
  return (
    <HeaderBanner
      severity="info"
      testId="terminal-account-notice"
      onDismiss={() => setShown(false)}
    >
      {t`Terminal commands on this computer now use this account`}
    </HeaderBanner>
  );
}
