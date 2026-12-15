import { CLOUD_REPORT_RECORDING_PERFORMANCE_BYTES } from '@inkeep/openknowledge-core/bug-report-consent';
import {
  RECORDING_PERFORMANCE_CAPTURE,
  type RecordingPerformanceHandle,
  startRecordingPerformance,
} from '@inkeep/openknowledge-core/recording-performance';

export function startCloudRecordingPerformance(startedAt: number): RecordingPerformanceHandle {
  return startRecordingPerformance({
    ...RECORDING_PERFORMANCE_CAPTURE,
    startedAt,
    origin: window.location.origin,
    maxBytes: CLOUD_REPORT_RECORDING_PERFORMANCE_BYTES,
  });
}
