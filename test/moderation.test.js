/**
 * Plan §11: written in phase 5, not 8b, because phase 5 ships `POST /admin/ban`
 * and every failure here is silent — the site looks fine and the lever just
 * doesn't work.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createApp } from '../src/app.js';
import { createDb } from '../src/db/index.js';
import { createVerifier } from '../src/verify/index.js';
import { createPersister } from '../src/verify/persist.js';
import {
  CONFIG as FIXTURE_CONFIG,
  FEED_TYPE,
  html,
  rss,
  withSites,
} from './helpers/sites.js';

const CONFIG = Object.freeze({
  ...FIXTURE_CONFIG,
  maxListingsPerDomain: 5,
  maxNewListingsPerDay: 50,
});

function verified(overrides = {}) {
  return {
    ok: true,
    url: 'https://spammer.example/',
    submittedUrl: 'https://spammer.example/',
    feedUrl: 'https://spammer.example/rss.xml',
    title: 'Spam',
    description: undefined,
    features: { has_source_ns: false, has_rsscloud: false, rsscloud_style: null },
    ...overrides,
  };
}

function setup() {
  const { db, queries } = createDb(':memory:');
  const persist = createPersister({
    queries,
    config: CONFIG,
    safeFetch: async () => ({ ok: false, reason: 'unexpected_fetch' }),
  });
  return { db, queries, persist };
}

test('resubmitting a hidden site does not reactivate it', async () => {
  const { db, queries, persist } = setup();
  const { siteId } = await persist(verified());
  queries.hideSite(siteId, 'spam');

  const outcome = await persist(verified({ title: 'Not spam, honest' }));

  // §5 Step 7: `hidden` is TERMINAL. As originally written — "existing row → set
  // status = 'active'", unconditionally — the admin's only lightweight moderation
  // lever was undone by the moderated party pressing submit again: one request, no
  // auth, no rate-limit obstacle.
  const row = db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId);
  assert.equal(row.status, 'hidden');

  // It still refreshes metadata, so we keep observing it...
  assert.equal(row.title, 'Not spam, honest');

  // ...and the submitter gets a NEUTRAL answer, not an oracle telling them they
  // have been moderated.
  assert.equal(outcome.outcome, 'already_submitted');
  assert.equal(outcome.siteId, undefined);
});

test('only an admin unhide clears the hidden status', async () => {
  const { db, queries, persist } = setup();
  const { siteId } = await persist(verified());
  queries.hideSite(siteId, 'spam');

  queries.unhideSite(siteId, 'appealed successfully');

  assert.equal(
    db.prepare('SELECT status FROM sites WHERE id = ?').get(siteId).status,
    'active',
  );
  // Every admin action leaves a record of what was done and why (§4).
  const log = db
    .prepare('SELECT action, reason FROM moderation_log ORDER BY id')
    .all()
    .map((row) => `${row.action}:${row.reason}`);
  assert.deepEqual(log, ['hide:spam', 'unhide:appealed successfully']);
});

test('a hidden row that is later revived by a normal resubmit stays hidden', async () => {
  // The same hole via the `failing` → `active` revival path: a row can be both
  // failing and hidden, and reviving it must not be a way out of hidden.
  const { db, queries, persist } = setup();
  const { siteId } = await persist(verified());
  queries.hideSite(siteId, 'spam');
  db.prepare('UPDATE sites SET failure_count = 3 WHERE id = ?').run(siteId);

  await persist(verified());

  assert.equal(
    db.prepare('SELECT status FROM sites WHERE id = ?').get(siteId).status,
    'hidden',
  );
});

test('a path-scoped ban scopes to one account, not the whole shared host', () => {
  const { queries } = setup();

  queries.insertBan({ host: 'mastodon.social', path_prefix: '/@spammer' });

  // §4, the SQL-precedence bug spelled out: AND binds tighter than OR, so without
  // the outer parentheses this reads `A OR (B AND C)`, the exact-host arm ignores
  // path_prefix entirely, and a ban on one account takes out the whole instance.
  assert.ok(queries.findBan({ host: 'mastodon.social', path: '/@spammer' }));
  assert.ok(queries.findBan({ host: 'mastodon.social', path: '/@spammer/109' }));
  assert.equal(queries.findBan({ host: 'mastodon.social', path: '/@alice' }), undefined);
  assert.equal(queries.findBan({ host: 'mastodon.social', path: '/' }), undefined);
});

test('a path-scoped ban does not match a similarly-spelled account', () => {
  const { queries } = setup();

  queries.insertBan({ host: 'mastodon.social', path_prefix: '/@some_user' });

  // §4: substr(), NOT LIKE — '_' and '%' are LIKE wildcards, so a LIKE-based ban on
  // '/@some_user' would also catch '/@someXuser'.
  assert.ok(queries.findBan({ host: 'mastodon.social', path: '/@some_user' }));
  assert.equal(
    queries.findBan({ host: 'mastodon.social', path: '/@someXuser' }),
    undefined,
  );
});

test('a host_suffix ban catches wildcard subdomains in one row', () => {
  const { queries } = setup();

  // §5 Step 7: with wildcard DNS, a1…a500.attacker.example each have a distinct
  // url AND feed_url, so both UNIQUE constraints are satisfied and all 500 reach
  // every subscriber. Without a suffix form, cleanup is 500 inserts and counting.
  queries.insertBan({ host_suffix: '.attacker.example' });

  assert.ok(queries.findBan({ host: 'a1.attacker.example', path: '/' }));
  assert.ok(queries.findBan({ host: 'deep.nested.attacker.example', path: '/' }));
  assert.equal(queries.findBan({ host: 'notattacker.example', path: '/' }), undefined);
  assert.equal(queries.findBan({ host: 'attacker.example.org', path: '/' }), undefined);
});

test('a ban hides the sites it covers, and only those', async () => {
  const { db, queries, persist } = setup();

  const spammer = await persist(
    verified({
      url: 'https://mastodon.social/@spammer',
      submittedUrl: 'https://mastodon.social/@spammer',
      feedUrl: 'https://mastodon.social/@spammer.rss',
    }),
  );
  const innocent = await persist(
    verified({
      url: 'https://mastodon.social/@alice',
      submittedUrl: 'https://mastodon.social/@alice',
      feedUrl: 'https://mastodon.social/@alice.rss',
    }),
  );

  queries.insertBan({ host: 'mastodon.social', path_prefix: '/@spammer' });

  const status = (id) =>
    db.prepare('SELECT status FROM sites WHERE id = ?').get(id).status;
  assert.equal(status(spammer.siteId), 'hidden');
  assert.equal(status(innocent.siteId), 'active');
});

test('a banned canonical host is refused at persistence, not just at Step 0', async () => {
  const { db, queries, persist } = setup();
  queries.insertBan({ host: 'spammer.example', reason: 'spam' });

  const outcome = await persist(verified());

  // §5 Step 0.6 screens the SUBMITTED url; the canonical URL comes from the feed's
  // `<channel><link>` and can be a different host entirely, so the ban has to be
  // checked again against the final canonical host or it is trivially sidestepped
  // by submitting a page that canonicalises onto the banned one.
  assert.equal(outcome.outcome, 'rejected');
  assert.equal(outcome.reason, 'banned');
  assert.equal(db.prepare('SELECT count(*) AS n FROM sites').get().n, 0);
});

test('a path-scoped ban does not refuse a different account on the same host', async () => {
  const { persist, queries } = setup();
  queries.insertBan({ host: 'mastodon.social', path_prefix: '/@spammer' });

  const outcome = await persist(
    verified({
      url: 'https://mastodon.social/@alice',
      submittedUrl: 'https://mastodon.social/@alice',
      feedUrl: 'https://mastodon.social/@alice.rss',
    }),
  );

  assert.equal(outcome.outcome, 'added');
});

test('a banned submitted URL is refused before any outbound fetch', async () => {
  const { queries } = setup();
  queries.insertBan({ host: 'spammer.example', path_prefix: '/@bad' });

  await withSites(
    () => ({
      'spammer.example': {
        '/@bad': { body: html({ feedHref: '/feed.xml' }) },
        '/@good': { body: html({ feedHref: '/feed.xml' }) },
        '/feed.xml': { type: FEED_TYPE, body: rss({ title: 'Whatever' }) },
      },
    }),
    async ({ url, safeFetch, hits }) => {
      const verifySite = createVerifier({
        safeFetch,
        config: CONFIG,
        isBanned: ({ host, path }) => queries.findBan({ host, path }) !== undefined,
      });

      const banned = await verifySite(url('spammer.example', '/@bad'));

      // §5 Step 0.6: refused on the normalized URL, using §4's FULL predicate. Before
      // any fetch, because the point of a ban is that we stop spending requests on them.
      assert.equal(banned.ok, false);
      assert.equal(banned.reason, 'banned');
      assert.deepEqual(hits, []);

      // ...and the path scoping still holds: a different account on the same host
      // gets a real verification attempt.
      await verifySite(url('spammer.example', '/@good'));
      assert.ok(hits.length > 0);
    },
  );
});

// ── The bare-minimum admin routes (§12, phase 5) ─────────────────────────────
// "§1's whole publishing model is 'auto-publish + admin removal'; the removal half
// cannot land four phases after the publishing half."

const TOKEN = 'a'.repeat(64);

function adminApp({
  adminToken = TOKEN,
  now = () => new Date('2026-07-29T12:00:00.000Z'),
  trustProxy = false,
  verifySite = async () => ({ ok: false, reason: 'no_linkback' }),
} = {}) {
  const { db, queries } = createDb(':memory:');
  // §6.4's pinger, counted rather than called — no test may reach rpc.rsscloud.io.
  const pings = [];
  const app = createApp({
    config: {
      siteUrl: 'https://iheartrss.com/',
      linkbackHosts: ['iheartrss.com'],
      maxListingsPerDomain: 5,
      maxNewListingsPerDay: 50,
      submitBudgetMs: 5000,
      revalidateIntervalDays: 6,
      trustProxy,
      trustedProxyHops: 0,
      adminToken,
    },
    db,
    queries,
    now,
    verifySite,
    ipHmacKey: Buffer.alloc(32, 3),
    rsscloud: { notifyOpmlChanged: () => pings.push('opml') },
    log: () => {},
  });

  const id = queries.insertSite({
    url: 'https://spammer.example/',
    submitted_url: 'https://spammer.example/',
    host: 'spammer.example',
    path: '/',
    feed_url: 'https://spammer.example/rss.xml',
    title: 'Spam',
    description: undefined,
    has_source_ns: false,
    has_rsscloud: false,
    rsscloud_style: undefined,
    cloud_json: undefined,
  });

  return { app, db, queries, id, pings };
}

function adminPost(app, path, body = {}, token = TOKEN) {
  const headers = { 'content-type': 'application/x-www-form-urlencoded' };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  return app.request(path, {
    method: 'POST',
    headers,
    body: new URLSearchParams(body).toString(),
  });
}

test('POST /admin/sites/:id/hide takes a site down', async () => {
  const { app, db, id } = adminApp();

  const res = await adminPost(app, `/admin/sites/${id}/hide`, { reason: 'spam' });

  assert.equal(res.status, 200);
  assert.equal(
    db.prepare('SELECT status FROM sites WHERE id = ?').get(id).status,
    'hidden',
  );
  assert.equal(db.prepare('SELECT action FROM moderation_log').get().action, 'hide');
});

test('a wrong-LENGTH admin token is a 401, not a 500', async () => {
  const { app, db, id } = adminApp();

  // §6: raw crypto.timingSafeEqual throws ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH on
  // unequal lengths (verified), so a wrong-length guess 500s instead of 401-ing — a
  // crash per attempt AND a length oracle. Hashing both sides makes them 32 bytes.
  for (const token of [
    'x',
    'short',
    'a'.repeat(63),
    'a'.repeat(65),
    'b'.repeat(64),
    '',
  ]) {
    const res = await adminPost(app, `/admin/sites/${id}/hide`, {}, token);
    assert.equal(res.status, 401, `token ${JSON.stringify(token)} must be a 401`);
  }

  const missing = await adminPost(app, `/admin/sites/${id}/hide`, {}, null);
  assert.equal(missing.status, 401);

  assert.equal(
    db.prepare('SELECT status FROM sites WHERE id = ?').get(id).status,
    'active',
  );
});

test('no admin routes exist at all when ADMIN_TOKEN is unset', async () => {
  const { app, id } = adminApp({ adminToken: null });

  // §6: "No admin UI is served at all if ADMIN_TOKEN is unset." A 404 rather than a
  // 401 also means it isn't a probe for whether admin exists.
  assert.equal((await adminPost(app, `/admin/sites/${id}/hide`)).status, 404);
  assert.equal((await adminPost(app, '/admin/ban', { host: 'x.example' })).status, 404);

  // Every route added in 8b, GETs included — the login page is the one that would
  // most obviously give the game away.
  for (const path of ['/admin', '/admin/login']) {
    assert.equal((await app.request(path)).status, 404, `GET ${path}`);
  }
  for (const path of [
    '/admin/login',
    '/admin/logout',
    `/admin/sites/${id}/unhide`,
    '/admin/reports/1/handle',
    '/admin/reports/1/delete',
    '/admin/domain-limits',
  ]) {
    assert.equal((await adminPost(app, path)).status, 404, `POST ${path}`);
  }
});

test('POST /admin/ban bans a host and hides its sites in one request', async () => {
  const { app, db, queries, id } = adminApp();

  const res = await adminPost(app, '/admin/ban', {
    host: 'Spammer.Example',
    reason: 'bulk spam',
  });

  assert.equal(res.status, 200);
  assert.ok(queries.findBan({ host: 'spammer.example', path: '/' }));
  assert.equal(
    db.prepare('SELECT status FROM sites WHERE id = ?').get(id).status,
    'hidden',
  );
});

test('POST /admin/ban accepts a host_suffix and a path_prefix', async () => {
  const { app, queries } = adminApp();

  await adminPost(app, '/admin/ban', { host_suffix: '.attacker.example' });
  await adminPost(app, '/admin/ban', {
    host: 'mastodon.social',
    path_prefix: '/@spammer',
  });

  assert.ok(queries.findBan({ host: 'a1.attacker.example', path: '/' }));
  assert.ok(queries.findBan({ host: 'mastodon.social', path: '/@spammer' }));
  assert.equal(queries.findBan({ host: 'mastodon.social', path: '/@alice' }), undefined);
});

test('POST /admin/ban with neither host nor suffix is refused', async () => {
  const { app, db } = adminApp();

  const res = await adminPost(app, '/admin/ban', { reason: 'oops' });

  // A ban row with an empty host AND an empty host_suffix matches nothing, so
  // accepting it would silently do nothing at all.
  assert.equal(res.status, 400);
  assert.equal(db.prepare('SELECT count(*) AS n FROM banned_hosts').get().n, 0);
});

test('hiding a site the admin mistyped is a 404, not a silent success', async () => {
  const { app } = adminApp();

  assert.equal((await adminPost(app, '/admin/sites/9999/hide')).status, 404);
});

// ── Sessions, CSRF and the dashboard (§6 "Admin auth", §12 phase 8b) ─────────

test('GET /admin without a session is a 401, never the dashboard', async () => {
  const { app } = adminApp();

  const res = await app.request('/admin');

  assert.equal(res.status, 401);
});

/** POST /admin/login and hand back the `name=value` pair for the Cookie header. */
async function login(app, token = TOKEN, { ip } = {}) {
  const headers = { 'content-type': 'application/x-www-form-urlencoded' };
  if (ip !== undefined) headers['x-forwarded-for'] = ip;

  const res = await app.request('/admin/login', {
    method: 'POST',
    headers,
    body: new URLSearchParams({ token }).toString(),
  });
  const setCookie = res.headers.get('set-cookie') ?? '';
  return { res, setCookie, cookie: setCookie.split(';')[0] };
}

test('a correct token at POST /admin/login opens a session GET /admin accepts', async () => {
  const { app } = adminApp();

  const { res, setCookie, cookie } = await login(app);

  assert.equal(res.status, 303);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Strict/);

  // §6: the cookie holds a random 32-byte session id, NOT the token. Storing the
  // long-lived, un-rotatable env secret in a browser with no expiry and no
  // revocation short of a redeploy is a bad trade for a few saved lines.
  assert.ok(!setCookie.includes(TOKEN), 'the admin token must never reach the cookie');

  const dashboard = await app.request('/admin', { headers: { cookie } });
  assert.equal(dashboard.status, 200);
});

test('POST /admin/login backs off exponentially after a failure', async () => {
  const clock = { t: Date.parse('2026-07-29T12:00:00.000Z') };
  const { app } = adminApp({ now: () => new Date(clock.t) });

  // §6: a wrong-LENGTH guess must 401, never 500 — raw timingSafeEqual throws
  // ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH, which is both a crash per attempt and a
  // token-length oracle.
  assert.equal((await login(app, 'short')).res.status, 401);

  // "Rate-limit and exponentially back off the login route" — the second guess in
  // the same instant is refused outright.
  const second = await login(app, 'b'.repeat(64));
  assert.equal(second.res.status, 429);
  assert.ok(Number(second.res.headers.get('retry-after')) >= 1);

  // The lockout applies to the RIGHT token too. Letting the correct one through
  // during a backoff window makes the 429 a "wrong guess" oracle.
  assert.equal((await login(app)).res.status, 429);

  // Once the first window elapses, one more attempt is allowed...
  clock.t += 1_000;
  assert.equal((await login(app, 'c'.repeat(64))).res.status, 401);

  // ...and that second failure buys a LONGER window than the first: 1.5s after it,
  // the first curve would already have expired and the second has not.
  clock.t += 1_500;
  assert.equal((await login(app)).res.status, 429);

  clock.t += 60_000;
  assert.equal((await login(app)).res.status, 303);
});

test('login backoff is global too, so rotating IPs does not buy fresh attempts', async () => {
  const clock = { t: Date.parse('2026-07-29T12:00:00.000Z') };
  const { app } = adminApp({ now: () => new Date(clock.t), trustProxy: true });

  // Every guess from a brand-new address, an hour apart, so the per-IP arm never
  // fires and nothing but the global counter can refuse anything.
  for (let i = 0; i < 21; i += 1) {
    if (i > 0) clock.t += 60 * 60 * 1000;
    const { res } = await login(app, 'd'.repeat(64), { ip: `203.0.113.${i + 1}` });
    assert.equal(res.status, 401, `attempt ${i + 1} from a fresh IP`);
  }

  const { res } = await login(app, 'e'.repeat(64), { ip: '198.51.100.7' });
  assert.equal(res.status, 429);
});

/** Log in and read the CSRF token back out of the dashboard's own forms. */
async function adminSession(app) {
  const { cookie } = await login(app);
  const page = await (await app.request('/admin', { headers: { cookie } })).text();
  const csrf = /name="csrf"\s+value="([^"]+)"/.exec(page)?.[1];
  return { cookie, csrf, page };
}

function sessionPost(app, path, body, cookie) {
  return app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams(body).toString(),
  });
}

const statusOf = (db, id) =>
  db.prepare('SELECT status FROM sites WHERE id = ?').get(id).status;

test('a cookie-authenticated admin POST without the CSRF token is rejected', async () => {
  const { app, db, id } = adminApp();
  const { cookie, csrf } = await adminSession(app);

  // §6: "CSRF token derived from the session id (so it rotates), required on every
  // admin POST." The dashboard's own forms have to carry it, or the UI can't work.
  assert.ok(csrf, 'the dashboard must carry a CSRF token for its forms');

  const missing = await sessionPost(
    app,
    `/admin/sites/${id}/hide`,
    { reason: 'spam' },
    cookie,
  );
  assert.equal(missing.status, 403);

  const wrong = await sessionPost(
    app,
    `/admin/sites/${id}/hide`,
    { reason: 'spam', csrf: 'not-the-token' },
    cookie,
  );
  assert.equal(wrong.status, 403);
  assert.equal(statusOf(db, id), 'active', 'a CSRF-less POST must write nothing');

  const ok = await sessionPost(
    app,
    `/admin/sites/${id}/hide`,
    { reason: 'spam', csrf },
    cookie,
  );
  assert.equal(ok.status, 303);
  assert.equal(statusOf(db, id), 'hidden');
});

test('POST /admin/logout ends the session for real, not just in the browser', async () => {
  const { app } = adminApp();
  const { cookie, csrf } = await adminSession(app);

  const res = await sessionPost(app, '/admin/logout', { csrf }, cookie);

  assert.equal(res.status, 303);
  assert.match(res.headers.get('set-cookie') ?? '', /Max-Age=0/);
  // The server-side entry has to be gone too: a logout that only clears the cookie
  // leaves a live credential in every proxy log it ever appeared in.
  assert.equal((await app.request('/admin', { headers: { cookie } })).status, 401);
});

test('an admin session expires on its TTL', async () => {
  const clock = { t: Date.parse('2026-07-29T12:00:00.000Z') };
  const { app } = adminApp({ now: () => new Date(clock.t) });
  const { cookie } = await login(app);

  clock.t += 11 * 60 * 60 * 1000;
  assert.equal((await app.request('/admin', { headers: { cookie } })).status, 200);

  // §6: "a random 32-byte session id with a TTL". Without expiry, the in-memory Map
  // is a set of credentials that live as long as the process.
  clock.t += 2 * 60 * 60 * 1000;
  assert.equal((await app.request('/admin', { headers: { cookie } })).status, 401);
});

test('every mutating admin action leaves a moderation_log row', async () => {
  const { app, db, queries, id } = adminApp();
  queries.insertReport({
    site_id: id,
    url: 'https://spammer.example/',
    reason: 'spam',
    ip_hash: 'h',
  });
  const reportId = db.prepare('SELECT id FROM reports').get().id;

  await adminPost(app, `/admin/sites/${id}/hide`, { reason: 'r1' });
  await adminPost(app, `/admin/sites/${id}/unhide`, { reason: 'r2' });
  await adminPost(app, '/admin/ban', { host: 'other.example', reason: 'r3' });
  await adminPost(app, `/admin/reports/${reportId}/handle`, { reason: 'r4' });
  await adminPost(app, `/admin/reports/${reportId}/delete`);
  await adminPost(app, '/admin/domain-limits', {
    domain: 'tenants.com',
    max_listings: '-1',
  });

  // §4: "Every admin action, so there's a record of what was done and why." The log
  // is the only account of a moderation decision that survives the operator.
  const actions = db
    .prepare('SELECT action FROM moderation_log ORDER BY id')
    .all()
    .map((row) => row.action);
  assert.deepEqual(actions, [
    'hide',
    'unhide',
    'ban',
    'report_handled',
    'report_deleted',
    'domain_limit',
  ]);
});

test('a path-scoped ban through the admin route leaves the rest of the host listed', async () => {
  const { app, db, queries } = adminApp();
  const listing = (path, slug) =>
    queries.insertSite({
      url: `https://mastodon.social${path}`,
      submitted_url: `https://mastodon.social${path}`,
      host: 'mastodon.social',
      path,
      feed_url: `https://mastodon.social/${slug}.rss`,
      title: slug,
      description: undefined,
      has_source_ns: false,
      has_rsscloud: false,
      rsscloud_style: undefined,
      cloud_json: undefined,
    });
  const spammer = listing('/@spammer', 'spammer');
  const alice = listing('/@alice', 'alice');

  await adminPost(app, '/admin/ban', {
    host: 'mastodon.social',
    path_prefix: '/@spammer',
    reason: 'spam',
  });

  // §4's outer parentheses, end to end: without them the exact-host arm ignores
  // path_prefix and a ban on one account silently takes out the whole instance.
  assert.equal(statusOf(db, spammer), 'hidden');
  assert.equal(statusOf(db, alice), 'active');
  const opml = await (await app.request('/subscriptions.opml')).text();
  assert.ok(!opml.includes('@spammer'));
  assert.match(opml, /@alice/);

  // ...while a host_suffix ban is the wildcard-DNS form, and catches every depth.
  await adminPost(app, '/admin/ban', { host_suffix: '.attacker.example' });
  assert.ok(queries.findBan({ host: 'deep.nested.attacker.example', path: '/' }));
  assert.equal(queries.findBan({ host: 'notattacker.example', path: '/' }), undefined);
});

test('no public page links to /admin', async () => {
  const { app } = adminApp();

  // §6/§12: the dashboard is disallowed in robots.txt AND never linked. A link in the
  // shared footer would put it in every crawler's queue and in every referrer log.
  for (const path of [
    '/',
    '/about',
    '/sites',
    '/submit',
    '/badge',
    '/guide',
    '/status',
    '/report',
  ]) {
    const body = await (await app.request(path)).text();
    assert.ok(!body.includes('/admin'), `${path} must not link to /admin`);
  }

  const robots = await (await app.request('/robots.txt')).text();
  assert.match(robots, /^Disallow: \/admin$/m);
});

test('the dashboard carries the rejection histogram, both queues and the backlog', async () => {
  const { app, db, queries, id } = adminApp();

  const attempt = (reason, result = 'rejected') =>
    queries.insertSubmission({
      submitted_url: 'https://someone.example/',
      normalized_url: 'https://someone.example/',
      ip_hash: 'h',
      result,
      reason,
    });
  attempt('no_linkback');
  attempt('no_linkback');
  attempt('feed_not_rss2');
  attempt(undefined, 'added');

  db.prepare(
    "UPDATE sites SET status = 'failing', last_error = 'timeout' WHERE id = ?",
  ).run(id);
  queries.insertReport({
    site_id: id,
    url: 'https://spammer.example/',
    reason: 'serving malware',
    ip_hash: 'h',
  });
  queries.insertBan({ host_suffix: '.attacker.example', reason: 'wildcard flood' });

  const { page } = await adminSession(app);

  // §10: the histogram is the fastest way to learn which design decision is costing
  // members — a count per reason, not a pile of rows to eyeball.
  assert.match(page, /data-reason="no_linkback" data-count="2"/);
  assert.match(page, /data-reason="feed_not_rss2" data-count="1"/);
  // An `added` submission is not a rejection and must not appear as one.
  assert.ok(!/data-reason="added"/.test(page));

  // The failing site, the open report and the ban list.
  assert.match(page, /timeout/);
  assert.match(page, /serving malware/);
  assert.match(page, /\.attacker\.example/);

  // §8's backlog, the same two numbers /healthz reports — this is where an operator
  // notices the capacity ceiling before /about's promise quietly goes false.
  assert.match(page, /data-overdue-count="\d+"/);
});

// ── How the dashboard reads (§6.3) ──────────────────────────────────────────────
//
// The dashboard is a working surface, not a data dump. These pin the three things
// that made it hard to scan: raw timestamps, facts run together, and a row whose
// only handle was empty.

test('timestamps render as <time>, never as a raw ISO string in prose', async () => {
  const { app } = adminApp();
  const { page } = await adminSession(app);

  // Minute precision for the eye, full value for a machine and for the tooltip.
  // Seconds and milliseconds are noise in a triage list.
  assert.match(
    page,
    /<time datetime="[^"]+Z" title="[^"]+ \(UTC\)"\s*>\d{4}-\d{2}-\d{2} \d{2}:\d{2}<\/time/,
  );

  // Nothing renders `2026-07-31T19:00:10.031Z` as text. Attribute values are
  // exempt — that is where the exact value is supposed to live.
  const text = page.replace(/<[^>]*>/g, '');
  assert.doesNotMatch(text, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
});

test('a member with no title is listed by host, not as an empty link', async () => {
  const { app, queries } = adminApp();
  queries.insertSite({
    url: 'https://untitled.example/',
    submitted_url: 'https://untitled.example/',
    host: 'untitled.example',
    path: '/',
    feed_url: 'https://untitled.example/rss.xml',
    // A feed with no `<channel><title>` is legal RSS and does reach us.
    title: '',
    description: undefined,
    has_source_ns: false,
    has_rsscloud: false,
    rsscloud_style: undefined,
    cloud_json: undefined,
  });

  const { page } = await adminSession(app);

  // Without the fallback this row rendered `<a href="…"></a>` — a zero-width link,
  // so the one row an operator most needs to look at was the one they could not
  // click. /sites has always had this fallback; /admin did not.
  assert.match(
    page,
    /<a class="admin-row__title" href="https:\/\/untitled\.example\/">untitled\.example<\/a>/,
  );
  assert.doesNotMatch(page, /class="admin-row__title"[^>]*><\/a>/);
});

test('the meta facts are separated, not run together', async () => {
  const { app, db, id } = adminApp();
  db.prepare(
    "UPDATE sites SET status = 'failing', last_error = 'timeout' WHERE id = ?",
  ).run(id);

  const { page } = await adminSession(app);

  // `#2 blocked (blocked_by_site)` gave the eye nothing to lock onto. An id, a
  // status and an error code are three facts, and they are punctuated as three.
  assert.match(
    page,
    /<span class="admin-status" data-status="failing">failing<\/span> <span aria-hidden="true">&middot;<\/span> <code>timeout<\/code>/,
  );

  // `aria-hidden` on the separators: they are punctuation for the eye, and a screen
  // reader announcing "middot" between every field is worse than the run-on line.
  assert.doesNotMatch(page, /<span aria-hidden="false"/);
});

test('POST /admin/domain-limits changes the effective per-domain cap', async () => {
  const { app, db, queries } = adminApp();
  const persist = createPersister({
    queries,
    config: CONFIG,
    safeFetch: async () => ({ ok: false, reason: 'unexpected_fetch' }),
  });
  const member = (n) => ({
    ok: true,
    url: `https://user${n}.tenants.com/`,
    submittedUrl: `https://user${n}.tenants.com/`,
    feedUrl: `https://user${n}.tenants.com/rss.xml`,
    title: `Member ${n}`,
    features: { has_source_ns: false, has_rsscloud: false, rsscloud_style: null },
  });

  for (let n = 1; n <= 5; n += 1) {
    assert.equal((await persist(member(n))).outcome, 'added', `listing ${n}`);
  }
  assert.equal((await persist(member(6))).reason, 'domain_cap');

  const res = await adminPost(app, '/admin/domain-limits', {
    domain: 'Tenants.com',
    max_listings: '-1',
    note: 'multi-tenant',
  });
  assert.equal(res.status, 200);

  // §4/§5: "Editable from /admin; the 'admin-overridable' the cap promises lives
  // here, not in env." An override that doesn't change the answer to the cap query
  // is a row nobody reads.
  assert.equal((await persist(member(6))).outcome, 'added');
  assert.equal(queries.maxListingsForDomain('tenants.com', 5), -1);

  assert.equal(
    db.prepare('SELECT action FROM moderation_log ORDER BY id DESC').get().action,
    'domain_limit',
  );
});

test('POST /admin/domain-limits refuses a limit that is not a number', async () => {
  const { app, db } = adminApp();

  const res = await adminPost(app, '/admin/domain-limits', {
    domain: 'tenants.com',
    max_listings: 'lots',
  });

  assert.equal(res.status, 400);
  assert.equal(
    db
      .prepare('SELECT count(*) AS n FROM domain_limits WHERE domain = ?')
      .get('tenants.com').n,
    0,
  );
});

test('POST /admin/reports/:id/handle clears a report and records who did it', async () => {
  const { app, db, queries, id } = adminApp();
  queries.insertReport({
    site_id: id,
    url: 'https://spammer.example/',
    reason: 'serving malware',
    ip_hash: 'h',
  });
  const reportId = db.prepare('SELECT id FROM reports').get().id;

  const res = await adminPost(app, `/admin/reports/${reportId}/handle`, {
    reason: 'hid the site',
  });

  assert.equal(res.status, 200);
  assert.ok(
    db.prepare('SELECT handled_at FROM reports WHERE id = ?').get(reportId).handled_at,
    'a handled report must carry the timestamp that takes it out of the queue',
  );

  // §4: "Every admin action, so there's a record of what was done and why."
  const entry = db
    .prepare('SELECT site_id, action, reason FROM moderation_log ORDER BY id DESC')
    .get();
  assert.equal(entry.action, 'report_handled');
  assert.equal(entry.site_id, id);
  assert.equal(entry.reason, 'hid the site');

  assert.equal((await adminPost(app, '/admin/reports/9999/handle')).status, 404);
});

/** The dashboard as it reads now, for a session that is already logged in. */
async function dashboard(app, cookie, path = '/admin') {
  return (await app.request(path, { headers: { cookie } })).text();
}

test('a handled report shows the note from the first time it was handled', async () => {
  const { app, db, queries, id } = adminApp();
  for (const url of ['https://spammer.example/', 'https://old.example/']) {
    queries.insertReport({ site_id: id, url, reason: 'malware', ip_hash: 'h' });
  }
  // Handled before notes were kept: a timestamp and nothing else.
  db.prepare("UPDATE reports SET handled_at = '2026-01-01T00:00:00Z' WHERE id = 2").run();

  await adminPost(app, '/admin/reports/1/handle', { reason: 'hid <b>it</b>' });
  await adminPost(app, '/admin/reports/1/handle', { reason: 'second click' });

  const { page } = await adminSession(app);
  assert.match(page, /what was done: hid &lt;b&gt;it&lt;\/b&gt;/);
  assert.doesNotMatch(page, /second click/);

  // The older one is listed, with no note line of its own.
  assert.match(page, /old\.example/);
  assert.equal(page.match(/data-handled-note/g).length, 1);

  // Both presses are still on the record.
  const log = db
    .prepare(
      "SELECT reason FROM moderation_log WHERE action = 'report_handled' ORDER BY id",
    )
    .all()
    .map((row) => row.reason);
  assert.deepEqual(log, ['hid <b>it</b>', 'second click']);
});

test('a report can be deleted as spam, open or handled, leaving only a log row', async () => {
  const { app, db, queries, id } = adminApp();
  for (const reason of ['buy pills now', 'more pills', 'a real report']) {
    queries.insertReport({
      site_id: id,
      url: 'https://spammer.example/',
      reason,
      contact: 'seller@pills.example',
      ip_hash: 'h',
    });
  }
  await adminPost(app, '/admin/reports/2/handle', { reason: 'junk' });

  const { cookie, csrf, page } = await adminSession(app);
  for (const n of [1, 2, 3]) {
    assert.match(page, new RegExp(`action="/admin/reports/${n}/delete"`));
  }

  const open = await sessionPost(app, '/admin/reports/1/delete', { csrf }, cookie);
  assert.equal(open.status, 303);
  const handled = await adminPost(app, '/admin/reports/2/delete');
  assert.deepEqual(await handled.json(), { ok: true, id: 2, deleted: true });

  const left = db.prepare('SELECT reason FROM reports').all();
  assert.deepEqual(
    left.map((row) => row.reason),
    ['a real report'],
  );
  const after = await dashboard(app, cookie);
  assert.match(after, /a real report/);
  assert.doesNotMatch(after, /buy pills now|more pills/);

  const log = db
    .prepare(
      "SELECT site_id, reason FROM moderation_log WHERE action = 'report_deleted' ORDER BY id",
    )
    .all()
    .map((row) => ({ ...row }));
  assert.deepEqual(log, [
    { site_id: id, reason: 'report #1: https://spammer.example/' },
    { site_id: id, reason: 'report #2: https://spammer.example/' },
  ]);
});

test('deleting a report is behind the same gate and checks as handling one', async () => {
  const { app, db, queries } = adminApp();
  queries.insertReport({ url: 'https://x.example/', reason: 'spam', ip_hash: 'h' });
  const { cookie } = await adminSession(app);
  const path = '/admin/reports/1/delete';

  assert.equal((await adminPost(app, path, {}, null)).status, 401);
  assert.equal((await sessionPost(app, path, {}, cookie)).status, 403);
  const bad = await adminPost(app, '/admin/reports/nope/delete');
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).reason, 'bad_id');
  const missing = await adminPost(app, '/admin/reports/9999/delete');
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).reason, 'not_found');

  assert.equal(db.prepare('SELECT count(*) AS n FROM reports').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM moderation_log').get().n, 0);
});

test('a report is not deleted when its log row cannot be written', async () => {
  const { app, db, queries } = adminApp();
  queries.insertReport({ url: 'https://x.example/', reason: 'spam', ip_hash: 'h' });
  db.exec(`CREATE TRIGGER refuse BEFORE INSERT ON moderation_log
           BEGIN SELECT RAISE(ABORT, 'no'); END`);

  assert.equal((await adminPost(app, '/admin/reports/1/delete')).status, 500);
  assert.equal(db.prepare('SELECT count(*) AS n FROM reports').get().n, 1);

  // Rolled back for real: the next try is not stuck inside the failed transaction.
  db.exec('DROP TRIGGER refuse');
  assert.equal((await adminPost(app, '/admin/reports/1/delete')).status, 200);
});

test('a hidden listing shows why it was hidden, wherever it is listed', async () => {
  const { app, id } = adminApp();
  const { cookie } = await login(app);
  const hide = (reason) => adminPost(app, `/admin/sites/${id}/hide`, { reason });
  const shown = async () =>
    [...(await dashboard(app, cookie)).matchAll(/data-hide-reason>([^<]*)</g)].map(
      (match) => match[1],
    );

  await hide('first time');
  assert.deepEqual(await shown(), ['hidden because: first time']);

  // A listed row says nothing about a hide that was undone.
  await adminPost(app, `/admin/sites/${id}/unhide`, { reason: 'appealed' });
  assert.deepEqual(await shown(), []);

  // A ban hides rows without a `hide` of their own, and must not borrow the old one.
  await adminPost(app, '/admin/ban', { host: 'spammer.example', reason: 'flood' });
  assert.deepEqual(await shown(), []);

  await hide('second <i>time</i>');
  await adminPost(app, `/admin/sites/${id}/waive-linkback`);
  // Recent listings and the exemptions list, both escaped.
  assert.deepEqual(
    await shown(),
    Array(2).fill('hidden because: second &lt;i&gt;time&lt;/i&gt;'),
  );
});

test('hiding a site takes it out of the OPML and moves the ETag', async () => {
  const { app, id } = adminApp();

  const before = await app.request('/subscriptions.opml');
  const beforeBody = await before.text();
  assert.match(beforeBody, /spammer\.example/);

  await adminPost(app, `/admin/sites/${id}/hide`, { reason: 'spam' });

  const after = await app.request('/subscriptions.opml');
  assert.ok(!(await after.text()).includes('spammer.example'));
  // §7: without the version bump the removal sits in every cache that holds the old
  // document — the moderation lever works and nobody downstream ever finds out.
  assert.notEqual(after.headers.get('etag'), before.headers.get('etag'));
  assert.ok(after.headers.get('etag'));
});

test('an unhide re-verifies the site and applies the pass', async () => {
  const asked = [];
  const { app, db, queries, id } = adminApp({
    verifySite: async (url, options) => {
      asked.push({ url, options });
      return {
        ok: true,
        url,
        feedUrl: 'https://spammer.example/rss.xml',
        title: 'Reformed',
        description: 'Now behaving',
        features: { has_source_ns: true, has_rsscloud: false, rsscloud_style: null },
      };
    },
  });
  queries.hideSite(id, 'spam');
  db.prepare('UPDATE sites SET failure_count = 2 WHERE id = ?').run(id);

  const res = await adminPost(app, `/admin/sites/${id}/unhide`, { reason: 'appealed' });
  assert.equal(res.status, 200);

  // Phase 8a's note: an unhide re-verifies, and with `fixedCanonical` — the canonical
  // URL is never re-derived, so an unhide cannot move the row onto another row's URL.
  assert.equal(asked.length, 1);
  assert.equal(asked[0].url, 'https://spammer.example/');
  assert.equal(asked[0].options.fixedCanonical, true);

  const row = db.prepare('SELECT * FROM sites WHERE id = ?').get(id);
  assert.equal(row.status, 'active');
  assert.equal(row.title, 'Reformed', 'the fresh verification must be applied');
  assert.equal(row.has_source_ns, 1);
  assert.equal(row.failure_count, 0);
});

test('an unhide pings the OPML, a hide does not', async () => {
  const { app, queries, id, pings } = adminApp();

  // A hide is a change to the document too, but the ping asks the cloud server to
  // *fetch* — and a takedown reaches caches through the ETag on their next poll
  // either way. An unhide is indistinguishable from a join on the subscriber's side.
  await adminPost(app, `/admin/sites/${id}/hide`, { reason: 'spam' });
  assert.deepEqual(pings, []);

  queries.hideSite(id, 'still spam');
  await adminPost(app, `/admin/sites/${id}/unhide`, { reason: 'appealed' });
  assert.deepEqual(pings, ['opml']);
});

test('an unhide whose re-verification fails still unhides, and writes no failure', async () => {
  const { app, db, queries, id } = adminApp({
    verifySite: async () => ({ ok: false, reason: 'timeout' }),
  });
  queries.hideSite(id, 'spam');

  const res = await adminPost(app, `/admin/sites/${id}/unhide`, { reason: 'appealed' });

  // The admin's decision is authoritative — an unreachable site does not veto it.
  assert.equal(res.status, 200);
  const row = db.prepare('SELECT * FROM sites WHERE id = ?').get(id);
  assert.equal(row.status, 'active');
  // ...and a failed re-verification writes nothing: starting the 3-strike clock on
  // an unhide would delist the site again in a fortnight for the admin's own action.
  assert.equal(row.failure_count, 0);
  assert.equal(row.last_error, null);
});

// ── The revalidate button ────────────────────────────────────────────────────
// Its motivating case: §5 Step 2 stores the URL a permanent redirect points at, so a
// row listed before that rule carries a feed URL every subscriber is redirected from.
// The scheduler repairs it on its own tick; this is how an admin makes that happen on
// a row in front of them.

test('POST /admin/sites/:id/revalidate applies a pass and repairs a stale feed_url', async () => {
  const asked = [];
  const { app, db, id } = adminApp({
    verifySite: async (url, options) => {
      asked.push({ url, options });
      return {
        ok: true,
        url,
        // The scheduler's shape for the almaren.ch case: discovery found the declared
        // `/rss.xml`, and the fetch of it landed on the redirect target.
        feedUrl: 'https://spammer.example/rss.xml/',
        title: 'Spam',
        description: undefined,
        features: { has_source_ns: false, has_rsscloud: false, rsscloud_style: null },
      };
    },
  });

  const before = await app.request('/subscriptions.opml');
  const res = await adminPost(app, `/admin/sites/${id}/revalidate`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ok: true,
    id,
    revalidated: true,
    feed_url: 'https://spammer.example/rss.xml/',
  });

  // §8's two properties, kept: the canonical URL is never re-derived...
  assert.equal(asked.length, 1);
  assert.equal(asked[0].url, 'https://spammer.example/');
  assert.equal(asked[0].options.fixedCanonical, true);
  // ...and the stored validators go with it, so a repair is usually one 304.
  assert.equal(asked[0].options.conditional.feedUrl, 'https://spammer.example/rss.xml');

  const row = db.prepare('SELECT * FROM sites WHERE id = ?').get(id);
  assert.equal(row.feed_url, 'https://spammer.example/rss.xml/');
  assert.equal(row.status, 'active');

  // The OPML is what the repair was for: the new xmlUrl has to reach subscribers,
  // which it cannot do from behind an unchanged ETag.
  const after = await app.request('/subscriptions.opml');
  assert.match(await after.text(), /rss\.xml\//);
  assert.notEqual(after.headers.get('etag'), before.headers.get('etag'));
});

test('a revalidate that fails writes NOTHING', async () => {
  const { app, db, id } = adminApp({
    verifySite: async () => ({ ok: false, reason: 'timeout' }),
  });

  const res = await adminPost(app, `/admin/sites/${id}/revalidate`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ok: true,
    id,
    revalidated: false,
    reason: 'timeout',
  });

  // The same rule the unhide re-verification and /recheck follow: an admin pressing a
  // button while the member's host is momentarily 403-ing must not start that
  // member's 3-strike removal clock.
  const row = db.prepare('SELECT * FROM sites WHERE id = ?').get(id);
  assert.equal(row.failure_count, 0);
  assert.equal(row.last_error, null);
  assert.equal(row.last_checked_at, row.created_at);
});

test('revalidate can never remove a row or complete an opt-out', async () => {
  // §6/§8: only the scheduler may finish an opt-out. A no-linkback answer here is a
  // report, not a removal — otherwise the button is a one-click delist.
  const { app, db, id } = adminApp({
    verifySite: async () => ({
      ok: false,
      reason: 'no_linkback',
      url: 'https://spammer.example/',
    }),
  });

  await adminPost(app, `/admin/sites/${id}/revalidate`);

  const row = db.prepare('SELECT * FROM sites WHERE id = ?').get(id);
  assert.equal(row.status, 'active');
  assert.equal(row.optout_seen_at, null);
});

test('revalidate refuses a hidden row rather than silently no-opping', async () => {
  // `markRevalidationPass` is guarded on `status <> 'hidden'`, so a pass would be
  // written and dropped. Unhide is the action for a hidden row, and it re-verifies.
  const { app, queries, id } = adminApp({
    verifySite: async () => {
      throw new Error('must not be asked');
    },
  });
  queries.hideSite(id, 'spam');

  const res = await adminPost(app, `/admin/sites/${id}/revalidate`);
  assert.deepEqual(await res.json(), {
    ok: true,
    id,
    revalidated: false,
    reason: 'hidden',
  });
});

test('revalidate is behind the same auth and CSRF gate as every other admin POST', async () => {
  const { app, id } = adminApp();

  assert.equal(
    (await adminPost(app, `/admin/sites/${id}/revalidate`, {}, null)).status,
    401,
  );
  assert.equal((await adminPost(app, '/admin/sites/9999/revalidate')).status, 404);

  const unconfigured = adminApp({ adminToken: null });
  assert.equal(
    (await adminPost(unconfigured.app, `/admin/sites/${unconfigured.id}/revalidate`))
      .status,
    404,
  );
});

test('the dashboard shows each listing its feed URL and a Revalidate button', async () => {
  const { app, queries, id } = adminApp();
  const { page, cookie, csrf } = await adminSession(app);

  // The feed URL is the field Revalidate exists to repair, and a row carrying a
  // pre-redirect one is invisible from its title and status.
  assert.match(page, /https:\/\/spammer\.example\/rss\.xml/);
  assert.match(page, new RegExp(`action="/admin/sites/${id}/revalidate"`));

  // The button works from the browser path too, CSRF and all.
  const res = await sessionPost(app, `/admin/sites/${id}/revalidate`, { csrf }, cookie);
  assert.equal(res.status, 303);

  // A hidden row gets Unhide instead: Revalidate would be a silent no-op there.
  queries.hideSite(id, 'spam');
  const hidden = await (await app.request('/admin', { headers: { cookie } })).text();
  assert.ok(!new RegExp(`action="/admin/sites/${id}/revalidate"`).test(hidden));
  assert.match(hidden, new RegExp(`action="/admin/sites/${id}/unhide"`));
});

test('from a browser session a revalidate reports back at the top of the dashboard', async () => {
  let answer;
  const { app, queries, id } = adminApp({ verifySite: async () => answer() });
  const { cookie, csrf } = await adminSession(app);
  const press = async () => {
    const res = await sessionPost(app, `/admin/sites/${id}/revalidate`, { csrf }, cookie);
    assert.equal(res.status, 303);
    return dashboard(app, cookie, res.headers.get('location'));
  };
  const failure = (page) => /data-revalidate-error="([^"]*)">([^]*?)<\/p>/.exec(page);

  answer = () => ({
    ok: true,
    url: 'https://spammer.example/',
    feedUrl: 'https://spammer.example/rss.xml',
    title: 'Spam',
    features: { has_source_ns: false, has_rsscloud: false, rsscloud_style: null },
  });
  const passed = await press();
  assert.match(
    passed,
    /data-revalidated>[^]*?https:\/\/spammer\.example\/[^]*?it passed/,
  );
  assert.ok(passed.indexOf('data-revalidated') < passed.indexOf('<h2>'));
  assert.equal(failure(passed), null);

  answer = () => ({ ok: false, reason: 'no_linkback' });
  const failed = await press();
  assert.equal(failure(failed)[1], 'no_linkback');
  assert.match(
    failure(failed)[2],
    /https:\/\/spammer\.example\/[^]*<code>no_linkback<\/code>[^]*Nothing was changed/,
  );
  assert.doesNotMatch(failed, /data-revalidated>/);

  // We could not even ask: the fetcher threw.
  answer = () => {
    throw new Error('boom');
  };
  assert.equal(failure(await press())[1], 'error');

  queries.hideSite(id, 'spam');
  const hidden = failure(await press());
  assert.equal(hidden[1], 'hidden');
  assert.match(hidden[2], /Nothing was changed/);

  // A plain visit says nothing.
  const plain = await dashboard(app, cookie);
  assert.equal(failure(plain), null);
  assert.doesNotMatch(plain, /data-revalidated>/);
});

test('a crafted notice link can put words on the dashboard and nothing else', async () => {
  const { app } = adminApp();
  const { cookie } = await login(app);
  const attack = '"><script>alert(1)</script>';

  for (const params of [
    { revalidate_error: attack, revalidate_url: attack },
    { revalidated: attack },
    { allow_error: attack, allow_url: attack },
    { allowed: attack, outcome: attack },
  ]) {
    const page = await dashboard(app, cookie, `/admin?${new URLSearchParams(params)}`);
    assert.match(page, /&quot;&gt;&lt;script&gt;alert\(1\)/);
    assert.ok(!page.includes('<script>alert'), JSON.stringify(params));
  }
});

// ── Link-back exemptions (§5 Step 5) ─────────────────────────────────────────
// The link-back is the consent signal, and some sites we want listed will never
// carry one. The allow form is the operator vouching for a site by hand; the rest
// of the pipeline still runs, so it is not a way to list a page under a URL its
// own feed does not claim.

/** A verifier that answers like a badge-less site whose feed is otherwise fine. */
function scriptingVerifier(asked = []) {
  return async (url, options) => {
    asked.push({ url, options });
    if (options.requireLinkback !== false) return { ok: false, reason: 'no_linkback' };
    return {
      ok: true,
      url: 'https://scripting.example/',
      submittedUrl: url,
      feedUrl: 'https://scripting.example/rss.xml',
      title: 'Scripting News',
      description: undefined,
      features: { has_source_ns: true, has_rsscloud: true, rsscloud_style: 'element' },
    };
  };
}

test('POST /admin/allow lists a badge-less site with the exemption set', async () => {
  const asked = [];
  const { app, db, pings } = adminApp({ verifySite: scriptingVerifier(asked) });

  const res = await adminPost(app, '/admin/allow', {
    url: 'scripting.example',
    note: 'agreed by email',
  });

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.outcome, 'added');
  assert.equal(body.url, 'https://scripting.example/');
  assert.equal(body.feed_url, 'https://scripting.example/rss.xml');

  // The pipeline ran with only Step 5 waived — a full run, not revalidation mode, so
  // the canonical URL is derived from the feed the normal way.
  assert.equal(asked.length, 1);
  assert.equal(asked[0].options.requireLinkback, false);
  assert.notEqual(asked[0].options.fixedCanonical, true);

  const row = db.prepare('SELECT * FROM sites WHERE id = ?').get(body.id);
  assert.equal(row.linkback_exempt, 1);
  assert.equal(row.status, 'active');
  assert.equal(row.title, 'Scripting News');

  // §4: every admin action leaves a record; §6.4: a join pings the cloud.
  const log = db
    .prepare('SELECT action, reason, site_id FROM moderation_log ORDER BY id DESC')
    .get();
  assert.deepEqual(
    { ...log },
    { action: 'linkback_waived', reason: 'agreed by email', site_id: body.id },
  );
  assert.deepEqual(pings, ['opml']);

  // And it is in the OPML.
  const opml = await (await app.request('/subscriptions.opml')).text();
  assert.match(opml, /scripting\.example\/rss\.xml/);
});

test('a rejected POST /admin/allow writes nothing and says why', async () => {
  const { app, db, pings } = adminApp({
    verifySite: async () => ({ ok: false, reason: 'feed_not_rss2' }),
  });
  const before = db.prepare('SELECT COUNT(*) AS n FROM sites').get().n;

  const res = await adminPost(app, '/admin/allow', { url: 'atom.example' });

  assert.equal(res.status, 422);
  assert.deepEqual(await res.json(), {
    ok: false,
    url: 'atom.example',
    reason: 'feed_not_rss2',
  });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sites').get().n, before);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM moderation_log').get().n, 0);
  assert.deepEqual(pings, []);

  assert.equal((await adminPost(app, '/admin/allow', {})).status, 400);
  assert.equal(
    (await adminPost(app, '/admin/allow', { url: 'x.example' }, null)).status,
    401,
  );
});

test('from a browser session the allow form reports back on the dashboard', async () => {
  const { app } = adminApp({ verifySite: scriptingVerifier() });
  const { cookie } = await login(app);
  const page = await (await app.request('/admin', { headers: { cookie } })).text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(page)[1];

  const ok = await sessionPost(
    app,
    '/admin/allow',
    { csrf, url: 'scripting.example' },
    cookie,
  );
  assert.equal(ok.status, 303);
  const okLocation = ok.headers.get('location');
  assert.match(okLocation, /^\/admin\?allowed=/);

  const after = await (await app.request(okLocation, { headers: { cookie } })).text();
  assert.match(after, /data-allowed="added"/);
  // The section lists it, with the withdraw control and the flag on the listing row.
  assert.match(after, /data-exempt-site="\d+"/);
  assert.match(after, /action="\/admin\/sites\/\d+\/require-linkback"/);
  assert.match(after, /link-back waived/);

  // A refusal comes back the same way, as the reason code, never as a bare redirect.
  const { app: refusing } = adminApp({
    verifySite: async () => ({ ok: false, reason: 'no_feed_link' }),
  });
  const session = await login(refusing);
  const refusingPage = await (
    await refusing.request('/admin', { headers: { cookie: session.cookie } })
  ).text();
  const refusingCsrf = /name="csrf" value="([^"]+)"/.exec(refusingPage)[1];

  const bad = await sessionPost(
    refusing,
    '/admin/allow',
    { csrf: refusingCsrf, url: 'nofeed.example' },
    session.cookie,
  );
  assert.equal(bad.status, 303);
  const badLocation = bad.headers.get('location');
  assert.match(badLocation, /allow_error=no_feed_link/);
  const shown = await (
    await refusing.request(badLocation, { headers: { cookie: session.cookie } })
  ).text();
  assert.match(shown, /data-allow-error="no_feed_link"/);
});

test('the exemption can be waived and required again on an existing row', async () => {
  const { app, db, id } = adminApp();
  const flag = () => db.prepare('SELECT linkback_exempt FROM sites WHERE id = ?').get(id);

  assert.equal(flag().linkback_exempt, 0);

  const waived = await adminPost(app, `/admin/sites/${id}/waive-linkback`, {
    reason: 'talked to them',
  });
  assert.equal(waived.status, 200);
  assert.deepEqual(await waived.json(), { ok: true, id, linkback_exempt: true });
  assert.equal(flag().linkback_exempt, 1);

  const required = await adminPost(app, `/admin/sites/${id}/require-linkback`, {
    reason: 'badge is up now',
  });
  assert.equal(required.status, 200);
  assert.equal(flag().linkback_exempt, 0);

  // Neither touches status: withdrawing is a question for the scheduler's next tick.
  assert.equal(statusOf(db, id), 'active');

  const log = db
    .prepare('SELECT action, reason FROM moderation_log ORDER BY id')
    .all()
    .map((row) => `${row.action}:${row.reason}`);
  assert.deepEqual(log, [
    'linkback_waived:talked to them',
    'linkback_required:badge is up now',
  ]);

  assert.equal((await adminPost(app, '/admin/sites/9999/waive-linkback')).status, 404);
  assert.equal(
    (await adminPost(app, `/admin/sites/${id}/waive-linkback`, {}, null)).status,
    401,
  );
});

test('an allow of a hidden site sets the flag but leaves it hidden', async () => {
  // `hidden` is terminal for the upsert (§5 Step 7), and the allow form goes through
  // the same upsert. The exemption is recorded so the unhide — the one action that
  // clears `hidden` — re-verifies it without the badge.
  const { app, db, id } = adminApp({
    verifySite: async (url, options) => ({
      ok: true,
      url: 'https://spammer.example/',
      submittedUrl: url,
      feedUrl: 'https://spammer.example/rss.xml',
      title: 'Spam',
      description: undefined,
      features: { has_source_ns: false, has_rsscloud: false, rsscloud_style: null },
      requireLinkback: options.requireLinkback,
    }),
  });
  await adminPost(app, `/admin/sites/${id}/hide`, { reason: 'spam' });

  const res = await adminPost(app, '/admin/allow', { url: 'spammer.example' });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).outcome, 'already_submitted');

  const row = db
    .prepare('SELECT status, linkback_exempt FROM sites WHERE id = ?')
    .get(id);
  assert.equal(row.status, 'hidden');
  assert.equal(row.linkback_exempt, 1);
});
