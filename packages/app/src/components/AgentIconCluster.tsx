import { isReservedConfigSegment } from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import { Folder, Sparkles } from 'lucide-react';
import type { SVGProps } from 'react';
import { TargetIcon } from '@/components/handoff/OpenInAgentMenuItem';
import LmStudioIcon from '@/components/icons/lmstudio.svg?react';
import { OkBlob } from '@/components/OkBlob';

type TargetIconId = Parameters<typeof TargetIcon>[0]['id'];

export const AGENT_CLUSTER_MAX = 2;

function targetIconIdForHost(host: string): TargetIconId {
  return (host === 'claude' ? 'claude-code' : host) as TargetIconId;
}

export function AgentBrandIcon({
  host,
  ...props
}: { host: string } & Omit<SVGProps<SVGSVGElement>, 'id'>) {
  if (host === 'agents') return <Sparkles {...props} />;
  if (host === 'lm-studio') return <LmStudioIcon {...props} />;
  if (host.includes('/')) {
    if (host === '.agents' || host.startsWith('.agents/')) return <Sparkles {...props} />;
    if (isReservedConfigSegment(host.slice(0, host.indexOf('/')))) {
      const { className: _className, ...rest } = props;
      return <OkBlob size={14} {...(rest as Record<string, unknown>)} />;
    }
    return <Folder {...props} />;
  }
  return <TargetIcon {...props} id={targetIconIdForHost(host)} />;
}
