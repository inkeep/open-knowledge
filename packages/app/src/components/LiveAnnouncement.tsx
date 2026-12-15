import { type ComponentProps, useEffect, useEffectEvent, useState } from 'react';
import { useDeferredAnnouncement } from '@/hooks/use-deferred-announcement';

export interface Announcement {
  readonly id: number;
  readonly text: string;
}

export type Announce = (text: string) => void;

export function useAnnouncement(): readonly [Announcement | null, Announce, () => void] {
  const [announcement, setAnnouncement] = useState<Announcement | null>(null);
  function announce(text: string) {
    setAnnouncement((current) => ({ id: (current?.id ?? 0) + 1, text }));
  }
  function clear() {
    setAnnouncement(null);
  }
  return [announcement, announce, clear];
}

export function AnnounceText({ text, announce }: { text: string; announce: Announce }) {
  const announceText = useEffectEvent(announce);
  useEffect(() => {
    announceText(text);
  }, [text]);
  return null;
}

export function LiveAnnouncement({
  announcement,
  slot,
}: {
  announcement: Announcement | null;
  slot: string;
}) {
  return (
    <div role="status" aria-atomic="true" data-slot={slot} className="sr-only">
      {announcement === null ? null : <span key={announcement.id}>{announcement.text}</span>}
    </div>
  );
}

type LiveSemantics =
  | { readonly role: 'status' | 'alert'; readonly 'aria-live'?: never }
  | { readonly role?: never; readonly 'aria-live': 'polite' | 'assertive' };

type LiveRegionProps = Omit<ComponentProps<'div'>, 'role' | 'aria-live'> & LiveSemantics;

export function LiveRegion({ children, ...props }: LiveRegionProps) {
  const heldEmptyForAFrame = useDeferredAnnouncement(0);
  return <div {...props}>{heldEmptyForAFrame ? children : null}</div>;
}
