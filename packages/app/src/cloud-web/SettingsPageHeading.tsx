import type { ReactNode } from 'react';
import { ArrivalHeading } from './ArrivalHeading';

export function SettingsPageHeading({
  arrivalPath,
  shownName,
  children,
}: {
  arrivalPath: string;
  shownName?: string;
  children: ReactNode;
}) {
  return (
    <ArrivalHeading
      brainPath={arrivalPath}
      arrival={shownName === undefined ? undefined : { kind: 'project', name: shownName }}
      className="font-medium text-2xl tracking-tighter outline-none"
    >
      {children}
    </ArrivalHeading>
  );
}
