import { type ReactNode, type Ref, useId } from 'react';
import {
  SettingsSearchText,
  useSearchedSection,
  useSettingsEntryText,
  useSettingsRevealTarget,
  useSettingsSearchScoped,
} from '@/settings/search/settings-search';
import type { SettingsSearchEntryId } from '@/settings/search/settings-search-entries';

export function SettingsSectionStack({ children }: { readonly children: ReactNode }) {
  return <div className="flex flex-col gap-8 sm:gap-12">{children}</div>;
}

export type SettingsSectionSearchUnit = 'rows' | 'whole';

export interface SettingsSectionLayoutProps {
  readonly entry: SettingsSearchEntryId;
  readonly searchUnit?: SettingsSectionSearchUnit;
  readonly description?: ReactNode;
  readonly headingLevel?: 'h2' | 'h3';
  readonly hideTitle?: boolean;
  readonly titleRef?: Ref<HTMLHeadingElement>;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}

export function SettingsSectionLayout(props: SettingsSectionLayoutProps) {
  const scoped = useSettingsSearchScoped();
  if (!scoped) return <UnsearchedSection {...props} />;
  return <SearchedSection {...props} />;
}

function UnsearchedSection(props: SettingsSectionLayoutProps) {
  return (
    <SectionFrame
      {...props}
      sectionRef={useSettingsRevealTarget(props.entry, 'start')}
      title={<EntryTitle entry={props.entry} />}
    />
  );
}

function EntryTitle({ entry }: { readonly entry: SettingsSearchEntryId }) {
  return <SettingsSearchText text={useSettingsEntryText(entry).label} />;
}

function SearchedSection(props: SettingsSectionLayoutProps) {
  const { shown, hidden, hideTitle, whole, wrap } = useSearchedSection(
    props.entry,
    props.searchUnit ?? 'rows',
  );
  if (!shown) return null;
  return (
    <SectionFrame
      {...props}
      hidden={hidden}
      title={hidden ? null : <EntryTitle entry={props.entry} />}
      hideTitle={props.hideTitle === true || hideTitle}
      description={whole && !hidden ? props.description : undefined}
      action={whole && !hidden ? props.action : undefined}
    >
      {wrap(props.children)}
    </SectionFrame>
  );
}

function SectionFrame({
  title,
  hidden,
  description,
  headingLevel: Heading = 'h2',
  hideTitle = false,
  titleRef,
  action,
  sectionRef,
  children,
}: Omit<SettingsSectionLayoutProps, 'entry' | 'searchUnit'> & {
  readonly title: ReactNode;
  readonly hidden?: boolean;
  readonly sectionRef?: Ref<HTMLElement>;
}) {
  const titleId = useId();
  const headerClassName =
    action !== undefined
      ? 'flex items-start justify-between gap-4'
      : hideTitle && description === undefined
        ? 'sr-only'
        : 'flex';
  return (
    <section
      ref={sectionRef}
      aria-labelledby={titleId}
      hidden={hidden === true || undefined}
      className="flex flex-col gap-4"
    >
      <header className={headerClassName}>
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <Heading
            id={titleId}
            ref={titleRef}
            tabIndex={titleRef === undefined ? undefined : -1}
            className={hideTitle ? 'sr-only' : 'text-sm font-medium text-foreground outline-none'}
          >
            {title}
          </Heading>
          {description === undefined ? null : (
            <div className="text-1sm leading-normal text-muted-foreground">{description}</div>
          )}
        </div>
        {action === undefined ? null : <div className="shrink-0">{action}</div>}
      </header>
      <div className="flex flex-col gap-6">{children}</div>
    </section>
  );
}
