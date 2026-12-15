import { Trans } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import OkIcon from '@/components/icons/ok.svg?react';
import { HOME_HEADING_CLASS } from './home-heading';

export const EMPTY_HOME_HEADING_CLASS = `${HOME_HEADING_CLASS} flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:text-center`;

export function EmptyHome({ heading, children }: { heading: ReactNode; children: ReactNode }) {
  return (
    <div className="isolate m-auto flex w-full max-w-170 flex-col items-start gap-6.5 px-6 pt-8 pb-23 sm:items-center">
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(330px_225px_at_calc(50%_-_124px)_calc(50%_-_60px),rgb(211_226_248/0.95),transparent_70%),radial-gradient(288px_195px_at_calc(50%_+_124px)_calc(50%_-_105px),rgb(226_214_249/0.85),transparent_70%),radial-gradient(309px_195px_at_calc(50%_+_41px)_calc(50%_+_120px),rgb(247_217_207/0.6),transparent_72%)] blur-[24px] dark:bg-[radial-gradient(330px_225px_at_calc(50%_-_124px)_calc(50%_-_60px),rgb(59_100_190/0.32),transparent_70%),radial-gradient(288px_195px_at_calc(50%_+_124px)_calc(50%_-_105px),rgb(110_80_190/0.28),transparent_70%),radial-gradient(309px_195px_at_calc(50%_+_41px)_calc(50%_+_120px),rgb(190_110_80/0.16),transparent_72%)]"
      />
      {heading}
      <div className="flex w-full flex-col items-start gap-4.5 sm:items-center">{children}</div>
    </div>
  );
}

export function EmptyHomeWelcome() {
  return (
    <>
      <OkIcon aria-hidden="true" className="-ms-1 h-[45px] w-11 shrink-0 sm:-mt-1 sm:-mb-1.5" />
      <Trans>Welcome to OpenKnowledge</Trans>
    </>
  );
}
