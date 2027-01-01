// Preloaded into a real run of the command: its waits take no time.
const real = globalThis.setTimeout;
globalThis.setTimeout = (run, ms, ...args) => real(run, Math.min(ms, 1), ...args);
