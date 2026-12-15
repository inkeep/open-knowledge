import { ArrowDownToLine, HardDrive, Sparkles, User } from 'lucide-react';

export type ContributorKind = 'person' | 'agent' | 'file-system' | 'upstream' | 'generated';

const ICON_CLASS = 'size-3.5 shrink-0 text-muted-foreground';

export function ContributorKindIcon({ kind }: { kind: ContributorKind }) {
  switch (kind) {
    case 'agent':
    case 'generated':
      return <Sparkles className={ICON_CLASS} aria-hidden="true" />;
    case 'file-system':
      return <HardDrive className={ICON_CLASS} aria-hidden="true" />;
    case 'upstream':
      return <ArrowDownToLine className={ICON_CLASS} aria-hidden="true" />;
    case 'person':
      return <User className={ICON_CLASS} aria-hidden="true" />;
  }
}
