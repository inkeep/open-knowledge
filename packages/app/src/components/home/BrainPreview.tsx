import type { ReactElement } from 'react';
import type { PreviewBlock } from './preview-blocks';

function keyedBlocks(blocks: readonly PreviewBlock[]): { key: string; block: PreviewBlock }[] {
  const seen = new Map<string, number>();
  return blocks.map((block) => {
    const base = `${block.kind}:${block.text}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return { key: `${base}:${count}`, block };
  });
}

export function BrainPreview({ blocks }: { blocks: readonly PreviewBlock[] }) {
  return (
    <>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-2.5 top-2.5 h-30 animate-in overflow-hidden rounded-t-lg bg-card duration-200 ease-out-strong fade-in"
      >
        <span className="absolute start-0 top-0 block w-[250%] origin-top-left scale-40 px-7 pt-6 text-[17px] text-foreground/80 leading-[1.45] rtl:origin-top-right">
          {keyedBlocks(blocks).map(({ key, block }) => (
            <PreviewLine key={key} block={block} />
          ))}
        </span>
      </span>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-[45px] h-[85px] bg-linear-to-b from-transparent via-card/85 via-60% to-card to-88%"
      />
    </>
  );
}

function assertNeverPreviewBlock(block: never): never {
  throw new Error(`unhandled preview block: ${JSON.stringify(block)}`);
}

function PreviewLine({ block }: { block: PreviewBlock }): ReactElement {
  switch (block.kind) {
    case 'h1':
      return (
        <span className="mb-3 block font-medium text-[30px] text-foreground/90 tracking-[-0.02em]">
          {block.text}
        </span>
      );
    case 'h2':
      return <span className="mt-3.5 mb-1.5 block font-medium text-[19px]">{block.text}</span>;
    case 'p':
      return <span className="mb-2 block">{block.text}</span>;
    case 'li':
      return (
        <span className="relative mb-1 block ps-4.5 before:absolute before:start-1 before:top-2.75 before:size-1.5 before:rounded-full before:bg-muted-foreground/60 before:content-['']">
          {block.text}
        </span>
      );
    case 'task':
      return (
        <span className="mb-1.25 flex items-center gap-2.25">
          <span
            className={
              block.done
                ? 'size-3.75 shrink-0 rounded border-[1.5px] border-primary bg-primary'
                : 'size-3.75 shrink-0 rounded border-[1.5px] border-muted-foreground/60'
            }
          />
          {block.text}
        </span>
      );
    default:
      return assertNeverPreviewBlock(block);
  }
}
