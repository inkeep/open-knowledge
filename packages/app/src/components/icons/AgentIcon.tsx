import {
  AGENT_ICON_COLORS,
  AGENT_ICON_COLORS_DARK,
  iconFromClientName,
} from '@inkeep/openknowledge-core/utils/identity';
import { type LucideProps, Sparkles } from 'lucide-react';
import { useTheme } from 'next-themes';
import type { ComponentType, CSSProperties, SVGProps } from 'react';
import { cn } from '@/lib/utils';
import ClaudeIcon from './claude.svg?react';
import ClineIcon from './cline.svg?react';
import CodexIcon from './codex.svg?react';
import CodexBrandIcon from './codex-brand.svg?react';
import CopilotIcon from './copilot.svg?react';
import CursorIcon from './cursor.svg?react';
import GeminiIcon from './gemini.svg?react';
import HermesIcon from './hermes.svg?react';
import LmStudioIcon from './lmstudio.svg?react';
import OpenClawIcon from './openclaw.svg?react';
import OpenCodeIcon from './opencode.svg?react';
import PiIcon from './pi.svg?react';
import WindsurfIcon from './windsurf.svg?react';

const ARTWORK = {
  claude: ClaudeIcon,
  cursor: CursorIcon,
  windsurf: WindsurfIcon,
  openai: CodexIcon,
  cline: ClineIcon,
  github: CopilotIcon,
  gemini: GeminiIcon,
  hermes: HermesIcon,
  'lm-studio': LmStudioIcon,
  openclaw: OpenClawIcon,
  opencode: OpenCodeIcon,
  pi: PiIcon,
} satisfies Record<
  Exclude<ReturnType<typeof iconFromClientName>, 'bot'>,
  ComponentType<SVGProps<SVGSVGElement>>
>;

const hasArtwork = (icon: string | undefined): icon is keyof typeof ARTWORK =>
  icon !== undefined && Object.hasOwn(ARTWORK, icon);

export function AgentIcon({ icon, ...props }: { icon?: string } & SVGProps<SVGSVGElement>) {
  if (!hasArtwork(icon)) return <Sparkles strokeWidth={1.5} {...(props as LucideProps)} />;
  const Artwork = ARTWORK[icon];
  return <Artwork {...props} />;
}

export function NamedAgentIcon({
  agentName,
  style,
  className,
  ...props
}: { agentName: string | undefined } & SVGProps<SVGSVGElement>) {
  const { resolvedTheme } = useTheme();
  const icon = iconFromClientName(agentName);
  if (icon === 'openai') return <CodexBrandIcon style={style} className={className} {...props} />;
  const color =
    icon === 'bot'
      ? undefined
      : ((resolvedTheme === 'dark' ? AGENT_ICON_COLORS_DARK[icon] : undefined) ??
        AGENT_ICON_COLORS[icon]);
  return (
    <AgentIcon
      icon={icon}
      style={color ? ({ ...style, '--ok-brand-color': color } as CSSProperties) : style}
      className={cn(color && '[&_*]:![color:var(--ok-brand-color)]', className)}
      {...props}
    />
  );
}
