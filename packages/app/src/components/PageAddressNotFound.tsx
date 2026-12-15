import { Trans } from '@lingui/react/macro';
import { FileQuestionMarkIcon } from 'lucide-react';
import { useEffect, useId, useRef } from 'react';

export function PageAddressNotFound() {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  return (
    <div
      role="status"
      aria-labelledby={titleId}
      data-testid="page-address-not-found"
      className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center"
    >
      <FileQuestionMarkIcon className="size-8 text-muted-foreground" aria-hidden="true" />
      <h2 ref={headingRef} id={titleId} tabIndex={-1} className="font-medium text-lg outline-none">
        <Trans>Page not found</Trans>
      </h2>
      <p className="w-full max-w-md text-balance text-muted-foreground">
        <Trans>This address doesn't match any page in this brain.</Trans>
      </p>
    </div>
  );
}
