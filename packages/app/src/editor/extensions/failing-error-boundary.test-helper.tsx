import type { ComponentProps } from 'react';
import { vi } from 'vitest';

export interface FailingComponent {
  name: string | null;
}

export async function errorBoundaryThatFailsFor(failing: FailingComponent) {
  const actual =
    await vi.importActual<typeof import('react-error-boundary')>('react-error-boundary');
  const { useEffect, useRef } = await vi.importActual<typeof import('react')>('react');

  function ErrorBoundary(props: ComponentProps<typeof actual.ErrorBoundary>) {
    const resetKey = String(props.resetKeys?.[0] ?? '');
    const fails = failing.name !== null && resetKey.startsWith(`${failing.name}::`);
    const reported = useRef(false);
    const { onError } = props;
    useEffect(() => {
      if (!fails || reported.current) return;
      reported.current = true;
      onError?.(new Error(`${failing.name} cannot render`), { componentStack: '' });
    });
    return fails ? null : <actual.ErrorBoundary {...props} />;
  }

  return { ...actual, ErrorBoundary };
}
