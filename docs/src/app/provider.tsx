'use client';
import { RootProvider } from 'fumadocs-ui/provider/next';
import dynamic from 'next/dynamic';
import type { ReactNode } from 'react';
import { ISOLATED } from '@/lib/site';

const SearchDialog = dynamic(() => import('@/components/inkeep-search-and-chat'), { ssr: false });

export function Provider({ children }: { children: ReactNode }) {
  return (
    <RootProvider
      search={
        ISOLATED
          ? {}
          : {
              SearchDialog,
            }
      }
    >
      {children}
    </RootProvider>
  );
}
