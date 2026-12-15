import { logAppenderOptions, PinoFileSink } from '../../src/telemetry-file-sink.ts';

const projectDir = process.argv[2];
if (projectDir === undefined) throw new Error('Missing test directory');
const sink = new PinoFileSink(logAppenderOptions({ projectDir, maxBytes: 1_000_000 }));
sink.cork();
sink.write('{"message":"queued before drain"}\n');
setImmediate(() => sink.uncork());
await sink.drain();
sink.destroy();
