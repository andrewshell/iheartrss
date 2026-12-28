/**
 * The parsers in `page.js` and `feed.js`, each call in its own worker thread with a
 * time and memory limit.
 *
 * Parsing is synchronous, so on the main thread every other request waits for it. In a
 * worker, a document that is too much work costs only its own submission.
 */

import { Worker } from 'node:worker_threads';

// An 18 MB feed and an 8 MB page made from the test fixtures each parse in about a
// second and fit in this heap.
const LIMITS = Object.freeze({ timeoutMs: 5000, heapMb: 256 });

/** The document hit a limit. `verifySite` reports it as `too_complex`. */
export class ParseLimitError extends Error {}

export function createParsers({ timeoutMs, heapMb } = LIMITS) {
  // One at a time: the container has 512 MB, which is not room for several of these.
  let last = Promise.resolve();

  const inWorker =
    (parser) =>
    (...args) => {
      const result = last.then(() => run(parser, args));
      last = result.catch(() => {});
      return result;
    };

  function run(parser, args) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./parse-worker.js', import.meta.url), {
        workerData: { parser, args },
        resourceLimits: { maxOldGenerationSizeMb: heapMb },
      });

      let settle = () => reject(new Error(`${parser} worker gave no answer`));

      const timer = setTimeout(() => {
        settle = () =>
          reject(new ParseLimitError(`${parser} took longer than ${timeoutMs}ms`));
        worker.terminate();
      }, timeoutMs);

      worker.once('message', (value) => {
        settle = () => resolve(value);
      });
      worker.once('error', (err) => {
        const outOfMemory = err.code === 'ERR_WORKER_OUT_OF_MEMORY';
        settle = () =>
          reject(outOfMemory ? new ParseLimitError(`${parser} ran out of memory`) : err);
      });
      // Not before the thread is gone: until then its memory is still in use.
      worker.once('exit', () => {
        clearTimeout(timer);
        settle();
      });
    });
  }

  return {
    findLinkBack: inWorker('findLinkBack'),
    parseFeed: inWorker('parseFeed'),
    parsePage: inWorker('parsePage'),
  };
}

// Shared by the app and the scheduler, so that "one at a time" covers both.
export const parsers = createParsers();
