import { excludeWorkingDirectoryFromProgramLookup } from '@inkeep/openknowledge-core/util/windows-program-lookup';
import { serveDetachedLaunch } from './detached-launch.ts';

excludeWorkingDirectoryFromProgramLookup();
serveDetachedLaunch(process.parentPort);
