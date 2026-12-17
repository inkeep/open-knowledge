'use client';

import type * as PageTree from 'fumadocs-core/page-tree';
import { SidebarItem } from 'fumadocs-ui/components/layout/sidebar';
import { ArrowUpRight } from 'lucide-react';
import { docsSidebarLabel } from '@/lib/sidebar-title';

export function DocsSidebarItem({ item }: { item: PageTree.Item }) {
  return (
    <SidebarItem href={item.url} external={item.external} icon={item.icon}>
      {docsSidebarLabel(item)}
      {item.external && (
        <>
          {item.icon != null && <ArrowUpRight className="-ms-1" aria-hidden="true" />}
          <span className="sr-only"> (opens in a new tab)</span>
        </>
      )}
    </SidebarItem>
  );
}
