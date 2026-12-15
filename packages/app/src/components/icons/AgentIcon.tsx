import { type LucideProps, Sparkles } from 'lucide-react';
import type { SVGProps } from 'react';
import ClaudeIcon from './claude.svg?react';
import ClineIcon from './cline.svg?react';
import CodexIcon from './codex.svg?react';
import CopilotIcon from './copilot.svg?react';
import CursorIcon from './cursor.svg?react';
import WindsurfIcon from './windsurf.svg?react';

export function AgentIcon({ icon, ...props }: { icon?: string } & SVGProps<SVGSVGElement>) {
  if (icon === 'claude') return <ClaudeIcon {...props} />;
  if (icon === 'cursor') return <CursorIcon {...props} />;
  if (icon === 'windsurf') return <WindsurfIcon {...props} />;
  if (icon === 'openai') return <CodexIcon {...props} />;
  if (icon === 'cline') return <ClineIcon {...props} />;
  if (icon === 'github') return <CopilotIcon {...props} />;
  return <Sparkles strokeWidth={1.5} {...(props as LucideProps)} />;
}
