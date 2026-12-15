import type { ReactNode } from 'react';
import { FieldDescription } from '@/components/ui/base-field';

export function SettingsRowNote({
  id,
  children,
}: {
  readonly id?: string;
  readonly children: ReactNode;
}) {
  return (
    <span id={id} className="text-1sm leading-snug wrap-anywhere text-warning">
      {children}
    </span>
  );
}

export function SettingsFieldNote({
  id,
  children,
}: {
  readonly id?: string;
  readonly children: ReactNode;
}) {
  if (children === undefined) return null;
  return (
    <FieldDescription id={id} render={<span />}>
      <SettingsRowNote>{children}</SettingsRowNote>
    </FieldDescription>
  );
}
