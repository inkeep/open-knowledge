import { CLOUD_REPORT_RECORDING_INPUT_BYTES } from '@inkeep/openknowledge-core/bug-report-consent';
import {
  elementFacts,
  keystrokeKind,
  type RecordingInputLogHandle,
  startRecordingInputLog,
} from '@inkeep/openknowledge-core/recording-input-log';
import { isMacOS } from '@tiptap/core';
import { matchingShortcutId } from './keyboard-shortcuts';

export function startCloudRecordingInputLog(startedAt: number): RecordingInputLogHandle {
  const mac = isMacOS();
  return startRecordingInputLog({
    startedAt,
    now: () => Date.now(),
    maxBytes: CLOUD_REPORT_RECORDING_INPUT_BYTES,
    keystrokeKind,
    elementFacts,
    shortcutId: (event) => matchingShortcutId(event, mac ? 'mac' : 'windowsLinux'),
  });
}
