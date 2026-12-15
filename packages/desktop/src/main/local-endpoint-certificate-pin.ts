import {
  type LocalEndpointCertificateVerdict,
  localEndpointCertificateVerdict,
} from '@inkeep/openknowledge-core/server';

export interface CertificateVerifyingSession {
  setCertificateVerifyProc(
    proc: (
      request: { readonly hostname: string; readonly certificate: { readonly data: string } },
      callback: (verificationResult: number) => void,
    ) => void,
  ): void;
}

export type DeliveredLocalEndpointCertificate = Parameters<
  typeof localEndpointCertificateVerdict
>[1];

const VERIFICATION_RESULTS = {
  accept: 0,
  refuse: -2,
  engine: -3,
} as const satisfies Record<LocalEndpointCertificateVerdict, number>;

export function installLocalEndpointCertificatePin(
  session: CertificateVerifyingSession,
  deliveredCertificate: () => DeliveredLocalEndpointCertificate,
): void {
  session.setCertificateVerifyProc((request, callback) => {
    const verdict = localEndpointCertificateVerdict(
      { hostname: request.hostname, pem: request.certificate.data },
      deliveredCertificate(),
    );
    callback(VERIFICATION_RESULTS[verdict]);
  });
}
