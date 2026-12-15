import { expect, test } from 'vitest';
import { frontendTelemetryResource } from './telemetry-resource';

test('labels traces with the build version and build mode', () => {
  const resource = frontendTelemetryResource({
    connectionType: 'browser',
    version: '1.2.3',
    mode: 'production',
  });
  expect(resource.attributes).toMatchObject({
    'service.name': 'openknowledge-app',
    'service.version': '1.2.3',
    'deployment.environment.name': 'production',
  });
});

test('labels traces dev when the build gives no version or mode', () => {
  const resource = frontendTelemetryResource({ connectionType: 'desktop' });
  expect(resource.attributes).toMatchObject({
    'service.name': 'openknowledge-app',
    'service.version': 'dev',
    'deployment.environment.name': 'dev',
  });
});
