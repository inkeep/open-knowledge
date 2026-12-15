import {
  type AdmitPageOrigin,
  admitRequestOrigin,
  brainMcpOriginRefusal,
  isBrainMcpOriginAdmitted,
  isOriginAdmitted,
} from '@inkeep/openknowledge-server';

export interface LocalOriginRules {
  isOriginAllowed(origin: string, host: string | undefined): boolean;
  readonly admitApiOrigin: AdmitPageOrigin;
  isMcpOriginAllowed(origin: string, host: string | undefined): boolean;
  mcpOriginRefusal(origin: string): string;
}

export function localOriginRules(): LocalOriginRules {
  return {
    isOriginAllowed: isOriginAdmitted,
    admitApiOrigin: admitRequestOrigin,
    isMcpOriginAllowed: isBrainMcpOriginAdmitted,
    mcpOriginRefusal: (origin) => brainMcpOriginRefusal(origin),
  };
}
