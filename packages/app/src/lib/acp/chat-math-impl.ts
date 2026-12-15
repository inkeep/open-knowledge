import rehypeKatex from 'rehype-katex';
import remarkMath from 'remark-math';
import type { MathPlugin } from 'streamdown';

export const katexMath: MathPlugin = {
  name: 'katex',
  type: 'math',
  remarkPlugin: [remarkMath, { singleDollarTextMath: false }],
  rehypePlugin: [
    rehypeKatex,
    {
      errorColor: 'var(--color-muted-foreground)',
      strict: 'ignore',
      trust: false,
      maxSize: 10,
      maxExpand: 1000,
    },
  ],
};
