import type {
  CloudAssetLinkLease,
  CloudAssetLinkLeaseResult,
} from '@inkeep/openknowledge-core/desktop-bridge';

interface LinkLeaseBridge {
  leaseAssetLink?: (input: CloudAssetLinkLease) => Promise<CloudAssetLinkLeaseResult>;
}

function linkLeaseBridge(): LinkLeaseBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.okDesktop?.cloud;
}

function sendLease(lease: CloudAssetLinkLease): void {
  const leaseAssetLink = linkLeaseBridge()?.leaseAssetLink;
  if (leaseAssetLink === undefined) return;
  void leaseAssetLink(lease).then(
    (result) => {
      if (!result.ok) {
        console.warn('[daemon-link-lease] the Desktop app refused a link lease', {
          action: lease.action,
          reason: result.reason,
        });
      }
    },
    (error: unknown) => {
      console.warn('[daemon-link-lease] a link lease did not reach the Desktop app', {
        action: lease.action,
        error,
      });
    },
  );
}

export function holdDaemonLinkLease(
  brainUrl: string,
  relPath: string,
  parentDocName: string,
): () => void {
  sendLease({ projectUrl: brainUrl, action: 'take', relPath, parentDocName });
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    sendLease({ projectUrl: brainUrl, action: 'release', relPath, parentDocName });
  };
}
