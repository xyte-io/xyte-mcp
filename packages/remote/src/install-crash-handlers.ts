import { installCrashHandlers } from './crash-handler.js';

// A module of its own, imported first by the entry point: static imports run before the
// importing module's body, so a crash while the others load is covered too.
installCrashHandlers();
