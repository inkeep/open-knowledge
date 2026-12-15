const Module = require('node:module');
const { join } = require('node:path');

const entry = join(__dirname, 'read-file.cjs');
process.argv = [process.execPath, entry, ...process.argv.slice(2)];
process.execArgv = [];
process.mainModule = undefined;
process.nextTick(Module.runMain, entry);
