import { Markdown } from 'fumadocs-core/content';
import { TypeTable } from 'fumadocs-ui/components/type-table';
import { componentPropRows } from '@/lib/component-type-table';

export function ComponentTypeTable({ name }: { name: string }) {
  return (
    <TypeTable
      type={Object.fromEntries(
        componentPropRows(name).map(({ name: prop, description, ...row }) => [
          prop,
          {
            ...row,
            ...(description === undefined
              ? {}
              : { description: <Markdown>{description}</Markdown> }),
          },
        ]),
      )}
    />
  );
}
