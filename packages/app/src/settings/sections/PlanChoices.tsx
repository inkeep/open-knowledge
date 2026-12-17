import type { WorkspaceMeasureId } from '@inkeep/openknowledge-core/public-api';
import type { PlanPriceInterval } from '@inkeep/openknowledge-core/public-api-values';
import { t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { FileTextIcon, ImageIcon, RocketIcon, SparklesIcon } from 'lucide-react';
import type { ComponentType, ReactNode } from 'react';
import { BrainIcon } from '@/components/icons/BrainIcon';
import { DialogFailureMessage } from '@/components/notice-message';
import { Button } from '@/components/ui/base-button';
import { messageContent, type ProseMessage } from '@/lib/named-message';
import { cn } from '@/lib/utils';
import { type BillingPlan, planLimitEntry, storageSize } from './billing-view';

export type PlanPrice =
  | { readonly kind: 'free' }
  | { readonly kind: 'unavailable' }
  | {
      readonly kind: 'recurring';
      readonly amount: string;
      readonly perSeat: boolean;
      readonly interval: PlanPriceInterval;
    }
  | {
      readonly kind: 'trial';
      readonly zero: string;
      readonly amount: string;
      readonly perSeat: boolean;
    };

export interface PlanChoice {
  readonly plan: BillingPlan;
  readonly price: PlanPrice;
  readonly action: ReactNode;
  readonly failure: ProseMessage | null;
  readonly tag?: ReactNode;
  readonly intervalChoice?: ReactNode;
}

interface PlanLimitRow {
  readonly key: string;
  readonly Icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  readonly label: string;
  readonly value: string;
}

function perSeatValue(size: string, perSeat: boolean | undefined): string {
  return perSeat ? t`${size} per seat` : size;
}

function limitRows(plan: BillingPlan, locale: string): readonly PlanLimitRow[] {
  const storageRow = (
    id: WorkspaceMeasureId,
    Icon: PlanLimitRow['Icon'],
    label: string,
  ): PlanLimitRow | null => {
    const limit = planLimitEntry(plan, id);
    if (limit === undefined || limit.limit === null) return null;
    return {
      key: id,
      Icon,
      label,
      value: perSeatValue(storageSize(limit.limit, locale), limit.perSeat),
    };
  };
  const brains = planLimitEntry(plan, 'brainCount');
  const rows = {
    brainCount:
      brains === undefined
        ? null
        : {
            key: 'brainCount',
            Icon: BrainIcon,
            label: t`Brains`,
            value:
              brains.limit === null
                ? t`Unlimited`
                : new Intl.NumberFormat(locale).format(brains.limit),
          },
    documentStorage: storageRow('documentStorage', FileTextIcon, t`Documents`),
    assetStorage: storageRow('assetStorage', ImageIcon, t`Assets`),
  } satisfies { readonly [Id in WorkspaceMeasureId]: PlanLimitRow | null };
  return Object.values(rows).filter((row) => row !== null);
}

const PRICE_LINE_CLASS =
  'flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-1sm text-muted-foreground';

function Amount({ children }: { readonly children: ReactNode }) {
  return <span className="text-3xl font-medium tracking-tight text-foreground">{children}</span>;
}

function Was({ children }: { readonly children: ReactNode }) {
  return <span className="text-lg line-through">{children}</span>;
}

function PlanPriceLine({ price }: { readonly price: PlanPrice }) {
  if (price.kind === 'free')
    return (
      <p className={PRICE_LINE_CLASS}>
        <Trans>
          <Amount>Free</Amount> forever
        </Trans>
      </p>
    );
  if (price.kind === 'unavailable')
    return (
      <p className={PRICE_LINE_CLASS}>
        <Trans>Price unavailable</Trans>
      </p>
    );
  if (price.kind === 'trial')
    return (
      <p className={PRICE_LINE_CLASS}>
        {price.perSeat ? (
          <Trans>
            <Amount>{price.zero}</Amount> <Was>{price.amount}</Was> per seat a month
          </Trans>
        ) : (
          <Trans>
            <Amount>{price.zero}</Amount> <Was>{price.amount}</Was> a month
          </Trans>
        )}
      </p>
    );
  if (price.interval === 'year')
    return (
      <p className={PRICE_LINE_CLASS}>
        {price.perSeat ? (
          <Trans>
            <Amount>{price.amount}</Amount> per seat a year
          </Trans>
        ) : (
          <Trans>
            <Amount>{price.amount}</Amount> a year
          </Trans>
        )}
      </p>
    );
  return (
    <p className={PRICE_LINE_CLASS}>
      {price.perSeat ? (
        <Trans>
          <Amount>{price.amount}</Amount> per seat a month
        </Trans>
      ) : (
        <Trans>
          <Amount>{price.amount}</Amount> a month
        </Trans>
      )}
    </p>
  );
}

const TAG_BACKDROP_CLASS = {
  background: 'bg-background',
  popover: 'bg-popover',
} as const satisfies Record<string, string>;

type PlanChoicesSurface = keyof typeof TAG_BACKDROP_CLASS;

function PlanCard({
  choice,
  current,
  Icon,
  locale,
  surface,
}: {
  readonly choice: PlanChoice;
  readonly current: boolean;
  readonly Icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  readonly locale: string;
  readonly surface: PlanChoicesSurface;
}) {
  const rows = limitRows(choice.plan, locale);
  return (
    <li className="relative flex h-full flex-col gap-4 rounded-xl border border-border p-5">
      {choice.tag === undefined ? null : (
        <span
          className={cn(
            'absolute -top-3 left-1/2 -translate-x-1/2 px-1.5',
            TAG_BACKDROP_CLASS[surface],
          )}
        >
          {choice.tag}
        </span>
      )}
      <div className="flex flex-col gap-3">
        <p className="flex items-center gap-2 text-base font-medium text-foreground">
          <Icon aria-hidden className="size-4 text-muted-foreground" />
          {choice.plan.name}
        </p>
        <PlanPriceLine price={choice.price} />
        {choice.intervalChoice}
      </div>
      <div className="flex flex-col items-stretch gap-2">
        {current ? (
          <Button type="button" variant="outline-mono" size="sm" disabled className="w-full">
            <Trans>Current plan</Trans>
          </Button>
        ) : (
          choice.action
        )}
        {choice.failure === null ? null : (
          <DialogFailureMessage copyable={surface === 'popover'}>
            <p role="alert" className="text-1sm text-destructive">
              {messageContent(choice.failure)}
            </p>
          </DialogFailureMessage>
        )}
      </div>
      {rows.length === 0 ? null : (
        <ul className="mt-auto flex flex-col text-1sm">
          {rows.map((row) => (
            <li key={row.key} className="flex items-center justify-between gap-4 py-2.5">
              <span className="flex items-center gap-2 text-foreground">
                <row.Icon aria-hidden className="size-4 text-muted-foreground" />
                {row.label}
              </span>
              <span className="font-medium text-foreground">{row.value}</span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

export function PlanChoices({
  choices,
  currentPlanId,
  locale,
  surface,
}: {
  readonly choices: readonly PlanChoice[];
  readonly currentPlanId: string;
  readonly locale: string;
  readonly surface: PlanChoicesSurface;
}) {
  return (
    <ul className="grid gap-4 sm:grid-cols-2">
      {choices.map((choice, index) => (
        <PlanCard
          key={choice.plan.id}
          choice={choice}
          current={choice.plan.id === currentPlanId}
          Icon={index === 0 ? SparklesIcon : RocketIcon}
          locale={locale}
          surface={surface}
        />
      ))}
    </ul>
  );
}
