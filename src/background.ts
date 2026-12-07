import { createWorker } from "./worker.ts";

createWorker(chrome, {
  now: Date.now,
  sleep: (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    }),
  online: () => navigator.onLine,
  report: reportError,
});
