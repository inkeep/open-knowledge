import { useRender } from '@base-ui/react/use-render';
import { ChevronRightIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { SettingsRowValue } from './settings-action-row';
import {
  SETTINGS_GROUP_CLASS,
  SETTINGS_ROW_CLASS,
  SETTINGS_ROW_TEXT_CLASS,
} from './settings-row-classes';

const ROW_END_CLASS =
  'ms-auto flex min-w-0 items-center gap-2 sm:shrink-0 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground';

export function SettingsList({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <ul aria-label={label} className={`${SETTINGS_GROUP_CLASS} overflow-hidden`}>
      {children}
    </ul>
  );
}

export function SettingsListRow({
  children,
  value,
}: {
  readonly children: ReactNode;
  readonly value: ReactNode;
}) {
  return (
    <li className={SETTINGS_ROW_CLASS}>
      <div className={SETTINGS_ROW_TEXT_CLASS}>{children}</div>
      <span className={ROW_END_CLASS}>
        <SettingsRowValue>{value}</SettingsRowValue>
        <span aria-hidden="true" className="size-4 shrink-0" />
      </span>
    </li>
  );
}

export function SettingsLinkRow({
  render,
  children,
  value,
}: {
  readonly render: NonNullable<useRender.ComponentProps<'a'>['render']>;
  readonly children: ReactNode;
  readonly value: ReactNode;
}) {
  const link = useRender({
    defaultTagName: 'a',
    render,
    props: {
      className: `${SETTINGS_ROW_CLASS} outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset focus-visible:outline-hidden`,
      children: (
        <>
          <span className={SETTINGS_ROW_TEXT_CLASS}>{children}</span>
          <span className={ROW_END_CLASS}>
            <SettingsRowValue>{value}</SettingsRowValue>
            <ChevronRightIcon aria-hidden="true" className="rtl:rotate-180" />
          </span>
        </>
      ),
    },
  });
  return <li>{link}</li>;
}
