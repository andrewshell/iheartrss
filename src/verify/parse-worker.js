/** The thread `parse.js` starts: run one parser on one document, answer, exit. */

import { parentPort, workerData } from 'node:worker_threads';

import { parseFeed } from './feed.js';
import { findLinkBack, parsePage } from './page.js';

const PARSERS = { findLinkBack, parseFeed, parsePage };

parentPort.postMessage(PARSERS[workerData.parser](...workerData.args));
