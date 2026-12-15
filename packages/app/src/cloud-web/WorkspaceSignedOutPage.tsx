import { useRouteContext } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { SignedOutPage } from './desktop-window/SignedOutPage';
import { ShellSignedOutPage } from './ShellPageState';

export function WorkspaceSignedOutPage({
  arrivalPath,
  children,
}: {
  arrivalPath: string;
  children: ReactNode;
}) {
  const desktopWindow = useRouteContext({
    from: '__root__',
    select: (context) => context.windowKind !== undefined,
  });
  return desktopWindow ? (
    <SignedOutPage arrivalPath={arrivalPath} />
  ) : (
    <ShellSignedOutPage>{children}</ShellSignedOutPage>
  );
}
