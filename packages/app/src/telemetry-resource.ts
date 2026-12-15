import { CONNECTION_TYPE_ATTRIBUTE } from '@inkeep/openknowledge-core/client-version';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import { ATTR_DEPLOYMENT_ENVIRONMENT_NAME } from '@opentelemetry/semantic-conventions/incubating';

export function frontendTelemetryResource(options: {
  version?: string;
  mode?: string;
  connectionType: string;
}) {
  return resourceFromAttributes({
    [ATTR_SERVICE_NAME]: 'openknowledge-app',
    [ATTR_SERVICE_VERSION]: options.version ?? 'dev',
    [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]: options.mode ?? 'dev',
    [CONNECTION_TYPE_ATTRIBUTE]: options.connectionType,
  });
}
