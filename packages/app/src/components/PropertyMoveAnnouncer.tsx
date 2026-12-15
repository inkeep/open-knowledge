import type { ReactNode } from 'react';
import { LiveAnnouncement, useAnnouncement } from '@/components/LiveAnnouncement';

export function usePropertyMoveAnnouncer(): {
  announce: (message: string) => void;
  clear: () => void;
  announcer: ReactNode;
} {
  const [announcement, announce, clear] = useAnnouncement();
  const announcer = <LiveAnnouncement announcement={announcement} slot="property-move-announcer" />;
  return { announce, clear, announcer };
}
