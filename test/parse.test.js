import test from 'node:test';
import assert from 'node:assert/strict';

import { classify } from '../src/jobs/revalidate.js';
import { createVerifier } from '../src/verify/index.js';
import { createParsers, ParseLimitError } from '../src/verify/parse.js';
import { CONFIG, FEED_TYPE, html, rss, withSites } from './helpers/sites.js';

const PAGE = html({ feedHref: '/feed.xml' });
const PAGE_URL = 'https://example.com/';
const longPage = () =>
  html({ feedHref: '/feed.xml', body: '<p>A <b>post</b>.</p>'.repeat(100_000) });

test('the parsers answer from a worker as they do when called directly', async () => {
  const parsers = createParsers();

  const page = await parsers.parsePage(PAGE, PAGE_URL);
  assert.equal(page.feedUrl, 'https://example.com/feed.xml');

  assert.equal(
    await parsers.findLinkBack(PAGE, PAGE_URL, CONFIG.linkbackHosts),
    'https://iheartrss.com/',
  );

  const feed = await parsers.parseFeed(rss({ title: 'A blog', channelLink: PAGE_URL }));
  assert.equal(feed.title, 'A blog');
});

test('the main thread keeps running while a document is parsed', async () => {
  let ticks = 0;
  const interval = setInterval(() => (ticks += 1), 5);

  await createParsers().parsePage(longPage(), PAGE_URL);
  clearInterval(interval);

  assert.ok(ticks >= 3, `the event loop turned ${ticks} times`);
});

test('a parse that runs out of time or memory is a ParseLimitError', async () => {
  const slow = createParsers({ timeoutMs: 1, heapMb: 256 });
  await assert.rejects(slow.parsePage(PAGE, PAGE_URL), ParseLimitError);

  const small = createParsers({ timeoutMs: 30_000, heapMb: 16 });
  await assert.rejects(small.parsePage(longPage(), PAGE_URL), ParseLimitError);

  // The one that failed does not hold up the next.
  assert.equal(
    (await small.parsePage(PAGE, PAGE_URL)).feedUrl,
    'https://example.com/feed.xml',
  );
});

test('a page we could not finish parsing is never read as an opt-out', async () => {
  await withSites(
    (url) => ({
      'example.com': {
        '/': { body: PAGE },
        '/feed.xml': {
          type: FEED_TYPE,
          body: rss({ channelLink: url('example.com', '/') }),
        },
      },
    }),
    async ({ url, safeFetch }) => {
      const parse = {
        ...createParsers(),
        findLinkBack: createParsers({ timeoutMs: 1, heapMb: 256 }).findLinkBack,
      };
      const verifySite = createVerifier({ safeFetch, config: CONFIG, parse });
      const result = await verifySite(url('example.com', '/'));

      assert.equal(result.reason, 'too_complex');
      assert.equal(result.url, url('example.com', '/'));
      assert.equal(classify(result), 'transient');
    },
  );
});
