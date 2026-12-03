/**
 * The moderation routes and the admin dashboard (plan §6 "Admin auth", §12 phase 8b).
 *
 * Phase 5 shipped the two levers this file grew out of — a token compare, hide, and
 * ban — because §1's publishing model is "auto-publish + admin removal" and the
 * removal half could not land four phases after the publishing half. 8b adds the
 * sessions, the CSRF derivation, the login backoff and the dashboard.
 *
 * Three rules hold across every route here:
 *
 *  * **Nothing is registered at all when `ADMIN_TOKEN` is unset** (§6), so an
 *    unconfigured deploy 404s rather than 401s — a 401 is a probe answer.
 *  * **Two credentials, one of which needs CSRF.** A session cookie is ambient, so a
 *    cookie-authenticated POST must carry the CSRF token derived from its session id.
 *    An `Authorization: Bearer` request cannot be forged by another origin at all, so
 *    it needs no token and `curl` on the box stays a working moderation path.
 *  * **Every mutating action writes a `moderation_log` row** (§4), inside the query
 *    helpers rather than here — a route that forgets is otherwise invisible.
 */

import { createHash, timingSafeEqual } from 'node:crypto';

import { createLoginBackoff, createSessionStore } from '../lib/adminsession.js';
import { contextIp } from '../lib/clientip.js';
import { classify, passColumns } from '../jobs/revalidate.js';
import { createBudget } from '../verify/index.js';
import { adminDashboard, adminLoginPage } from '../views/admin.js';

const COOKIE_NAME = 'iheartrss_admin';

export function registerAdmin(
  app,
  {
    config,
    queries,
    log,
    now = () => new Date(),
    verifySite = null,
    persist = null,
    rsscloud = { notifyOpmlChanged: () => false },
  },
) {
  // §6: "No admin UI is served at all if ADMIN_TOKEN is unset." Not registering the
  // routes means an unconfigured deploy 404s rather than 401s, which also stops it
  // being a probe for whether admin exists.
  if (!config.adminToken) return;

  const sessions = createSessionStore({ now: () => now().getTime() });
  const backoff = createLoginBackoff({ now: () => now().getTime() });

  app.get('/admin/login', (c) => {
    noindex(c);
    if (authorized(c)) return c.body(null, 303, { Location: '/admin' });
    return c.html(adminLoginPage({ config }));
  });

  app.get('/admin', (c) => {
    noindex(c);
    // A browser gets the login form (still a 401, so it is not a redirect loop and
    // not a 200 that looks like success); anything else gets the JSON refusal.
    if (!authorized(c)) {
      log('admin.unauthorized', { path: c.req.path });
      return c.html(adminLoginPage({ config }), 401);
    }

    return c.html(
      adminDashboard({
        config,
        csrf: sessions.csrfFor(sessionId(c)),
        notice: dashboardNotice(c),
        ...dashboardData(),
      }),
    );
  });

  /**
   * Vouch for a site by hand (§5 Step 5): list it without the link-back.
   *
   * The link-back is the consent signal, and most of the pipeline exists to make
   * sure nobody is listed under a page whose owner did not ask. Some sites we want
   * listed will never carry a badge — scripting.com, where RSS 2.0 comes from, is
   * the motivating case — and there the operator's own judgement stands in for the
   * badge. Everything else still runs: the feed has to be RSS 2.0, it has to come
   * from the page we list, and the canonical URL is derived the normal way, so an
   * exemption cannot list a page under a URL the feed does not claim. Bans and the
   * self-listing rule still apply; the anti-flood caps do not, because one operator
   * adding one row is not a flood.
   *
   * The flag lives on the row, not on the host: it is one member's exemption, and
   * not a door anyone submitting a page on that host walks through. A public
   * resubmit refreshes the row and leaves the flag alone; the scheduler and
   * `/recheck` read it and never record an opt-out sighting for a vouched-for row.
   *
   * A rejection writes nothing — the same rule as `/submit` — and is shown to the
   * admin as the reason code, since "it failed" is the one answer this form must not
   * give. A browser is sent back to the dashboard with the outcome in the query
   * string rather than a JSON body it cannot use.
   */
  app.post('/admin/allow', async (c) => {
    const form = await parseForm(c);
    const denial = deny(c, form);
    if (denial !== null) return denial;
    if (queries === null || persist === null || verifySite === null) {
      return c.json({ ok: false, reason: 'no_database' }, 503);
    }

    const url = field(form, 'url');
    if (url === undefined) return c.json({ ok: false, reason: 'url_required' }, 400);
    const note = field(form, 'note');

    // One budget for the verification and the persister's incumbent re-check, the
    // same way `/submit` does it (§5, "Fetch budget").
    const budget = createBudget(config);

    let result;
    try {
      const verification = await verifySite(url, { budget, requireLinkback: false });
      result = verification.ok
        ? {
            ...verification,
            ...(await persist(verification, {
              budget,
              linkbackExempt: true,
              skipCaps: true,
            })),
          }
        : { ...verification, outcome: 'rejected' };
    } catch (err) {
      log('admin.allow_error', { url, error: err.message });
      result = { outcome: 'rejected', reason: 'error' };
    }

    if (result.outcome === 'rejected') {
      log('admin.allow_rejected', { url, reason: result.reason });
      return failed(c, { url, reason: result.reason }, 422);
    }

    // `already_submitted` is the persister's neutral word for "that row is hidden":
    // the flag is set and the metadata refreshed, but `hidden` is terminal for the
    // upsert (§5 Step 7) and only an unhide clears it. The row shows up in the
    // exemptions list as hidden, which is where the admin can do that.
    const row = queries.getSiteByUrl(result.url);
    queries.logModeration({
      site_id: row?.id,
      action: 'linkback_waived',
      reason: note,
    });
    log('admin.allow', {
      site_id: row?.id ?? null,
      url: result.url,
      feed_url: result.feedUrl,
      outcome: result.outcome,
      note: note ?? null,
    });

    // §6.4: a row that is now in `/subscriptions.opml` and was not a moment ago is
    // the same event as a join. `updated` counts too — a `removed` row revives here.
    if (result.outcome === 'added' || result.outcome === 'updated') {
      rsscloud.notifyOpmlChanged();
    }

    return done(
      c,
      { id: row?.id, url: result.url, feed_url: result.feedUrl, outcome: result.outcome },
      `/admin?${new URLSearchParams({ allowed: result.url, outcome: result.outcome })}`,
    );
  });

  /**
   * Flip the exemption on a row that already exists, without a fetch. Waiving is
   * for a member the scheduler is about to read as an opt-out; requiring again is
   * how an exemption is withdrawn. Neither touches `status`: withdrawing one is a
   * question for the scheduler's next tick, not an answer the admin already has.
   */
  for (const [action, exempt] of [
    ['waive-linkback', true],
    ['require-linkback', false],
  ]) {
    app.post(`/admin/sites/:id/${action}`, async (c) => {
      const form = await parseForm(c);
      const denial = deny(c, form);
      if (denial !== null) return denial;
      if (queries === null) return c.json({ ok: false, reason: 'no_database' }, 503);

      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id < 1) {
        return c.json({ ok: false, reason: 'bad_id' }, 400);
      }

      const site = queries.getSiteById(id);
      if (site === undefined) return c.json({ ok: false, reason: 'not_found' }, 404);

      const reason = field(form, 'reason');
      queries.setLinkbackExempt(id, exempt, reason);
      log(exempt ? 'admin.linkback_waived' : 'admin.linkback_required', {
        site_id: id,
        url: site.url,
        reason: reason ?? null,
      });

      return done(c, { id, linkback_exempt: exempt });
    });
  }

  app.post('/admin/logout', async (c) => {
    const form = await parseForm(c);
    const denial = deny(c, form);
    if (denial !== null) return denial;

    const id = sessionId(c);
    sessions.destroy(id);
    log('admin.logout', {});

    // Max-Age=0 rather than only dropping the server-side entry: a cookie left in
    // the browser is a token that looks live to its owner and isn't.
    return c.body(null, 303, {
      'Set-Cookie': `${COOKIE_NAME}=; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=0`,
      Location: '/admin/login',
    });
  });

  app.post('/admin/login', async (c) => {
    const ip = clientAddress(c);

    // Before the compare, and refusing the right token as readily as a wrong one:
    // a backoff that lets a correct token through is a "that guess was wrong" oracle.
    const gate = backoff.check(ip);
    if (!gate.ok) {
      log('admin.login_throttled', { scope: gate.scope });
      noindex(c);
      return c.html(
        adminLoginPage({
          config,
          error: 'throttled',
          retryAfterSeconds: gate.retryAfterSeconds,
        }),
        429,
        { 'Retry-After': String(gate.retryAfterSeconds) },
      );
    }

    const supplied = field(await parseForm(c), 'token') ?? '';

    if (!tokenMatches(supplied)) {
      const counts = backoff.fail(ip);
      // §6: "Log failures." This is the line an operator greps after a break-in
      // attempt, so it carries the counters rather than just the fact.
      log('admin.login_failed', { ...counts });
      noindex(c);
      return c.html(adminLoginPage({ config, error: 'unauthorized' }), 401);
    }

    backoff.succeed(ip);
    const session = sessions.create();
    log('admin.login', {});

    // §6: HttpOnly; Secure; SameSite=Strict. `Path=/admin` keeps the cookie off
    // every public request, so nothing but an admin route ever sees it.
    return c.body(null, 303, {
      'Set-Cookie':
        `${COOKIE_NAME}=${session.id}; Path=/admin; HttpOnly; Secure; ` +
        `SameSite=Strict; Max-Age=${Math.floor(sessions.ttlMs / 1000)}`,
      Location: '/admin',
    });
  });

  app.post('/admin/sites/:id/hide', async (c) => {
    const form = await parseForm(c);
    const denial = deny(c, form);
    if (denial !== null) return denial;
    if (queries === null) return c.json({ ok: false, reason: 'no_database' }, 503);

    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id < 1) {
      return c.json({ ok: false, reason: 'bad_id' }, 400);
    }

    const site = queries.getSiteById(id);
    if (site === undefined) return c.json({ ok: false, reason: 'not_found' }, 404);

    const reason = field(form, 'reason');
    queries.hideSite(id, reason);
    log('admin.hide', { site_id: id, url: site.url, reason: reason ?? null });

    return done(c, { id, status: 'hidden' });
  });

  app.post('/admin/sites/:id/unhide', async (c) => {
    const form = await parseForm(c);
    const denial = deny(c, form);
    if (denial !== null) return denial;
    if (queries === null) return c.json({ ok: false, reason: 'no_database' }, 503);

    const id = Number(c.req.param('id'));
    const site = queries.getSiteById(id);
    if (site === undefined) return c.json({ ok: false, reason: 'not_found' }, 404);

    // §5 Step 7: this is the ONLY thing that clears `hidden`. It happens FIRST,
    // because `markRevalidationPass` carries a `status <> 'hidden'` guard — applying
    // the pass to a still-hidden row would be a silent no-op.
    const reason = field(form, 'reason');
    queries.unhideSite(id, reason);
    log('admin.unhide', { site_id: id, url: site.url, reason: reason ?? null });

    // Phase 8a's note: an unhide re-verifies. A row can have been hidden for months,
    // so putting it back in the OPML on the strength of whatever we last saw is how a
    // dead or repurposed domain returns to every subscriber's reader.
    //
    // `fixedCanonical` for the §8 reason: revalidation never re-derives the canonical
    // URL, so an unhide cannot move this row onto another row's URL.
    const verified = await reverify(site);

    if (verified !== null && classify(verified) === 'pass') {
      queries.recordRevalidationPass(id, passColumns(site, verified), {
        now: now().toISOString(),
      });
      log('admin.unhide_verified', { site_id: id });
    } else {
      // A failed re-verification writes NOTHING — not `failure_count`, not
      // `last_error`, not `last_checked_at`. Otherwise the admin's own unhide starts
      // the 3-strike clock and delists the site again a fortnight later; the
      // scheduler will reach it on its own cadence.
      log('admin.unhide_unverified', {
        site_id: id,
        reason: verified?.reason ?? 'error',
      });
    }

    // §6.4: from a subscriber's side an unhide is indistinguishable from a join — the
    // feed reappears in `/subscriptions.opml` — so it gets the same ping. Only this
    // direction: a hide is a change too, but the ping asks the cloud server to *fetch*,
    // and a takedown reaches caches through the ETag either way.
    //
    // **After the re-verification, not before it.** The unhide is authoritative
    // whichever way that went, but a pass rewrites the title — and the title is the
    // OPML's ORDER BY key. Pinging first races a 5-second timer against a fetch of
    // somebody else's server, and hands subscribers the pre-verification document.
    rsscloud.notifyOpmlChanged();

    return done(c, { id, status: 'active', verified: verified?.ok === true });
  });

  /**
   * Run one row's §8 check now, instead of waiting for the scheduler to reach it.
   *
   * The motivating case is a stale `feed_url`: §5 Step 2 stores the URL a permanent
   * redirect points at, so a row listed before that rule — `/feed` where the site
   * really serves `/feed/` — carries a spelling every subscriber is redirected from.
   * The weekly tick repairs it on its own, and so does a resubmit, but neither is
   * something an admin looking at the row can *make happen*.
   *
   * It is the scheduler's check, with the scheduler's two safety properties kept:
   *
   *  * **`fixedCanonical`**, so this cannot re-derive `sites.url` and move the row
   *    onto another row's URL (§8).
   *  * **A failure writes NOTHING** — not `failure_count`, not `last_error`, not
   *    `last_checked_at`. Same reason `/recheck` and the unhide re-verification write
   *    nothing: an admin pressing a button while the member's host is momentarily
   *    403-ing would otherwise start that member's 3-strike removal clock. The
   *    scheduler will reach the row on its own cadence and judge it properly.
   *
   * And it is pass-only in the other direction too: it can never remove a row or
   * confirm an opt-out. Only the scheduler may do that (§6, §8).
   */
  app.post('/admin/sites/:id/revalidate', async (c) => {
    const form = await parseForm(c);
    const denial = deny(c, form);
    if (denial !== null) return denial;
    if (queries === null) return c.json({ ok: false, reason: 'no_database' }, 503);

    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id < 1) {
      return c.json({ ok: false, reason: 'bad_id' }, 400);
    }

    const site = queries.getSiteById(id);
    if (site === undefined) return c.json({ ok: false, reason: 'not_found' }, 404);

    // `markRevalidationPass` carries a `status <> 'hidden'` guard, so this would be a
    // silent no-op on a hidden row. Say so instead: `hidden` is cleared by unhide,
    // which re-verifies on its own.
    if (site.status === 'hidden') {
      return revalidateFailed(c, site, 'hidden');
    }

    const verified = await reverify(site);

    if (verified === null || classify(verified) !== 'pass') {
      const reason = verified?.reason ?? 'error';
      log('admin.revalidate_unverified', { site_id: id, url: site.url, reason });
      return revalidateFailed(c, site, reason);
    }

    const columns = passColumns(site, verified);
    queries.recordRevalidationPass(id, columns, { now: now().toISOString() });

    log('admin.revalidate', {
      site_id: id,
      url: site.url,
      feed_url: columns.feed_url,
      // The whole point of the button, and invisible without it: did the check
      // actually move the feed URL, or was it already canonical?
      feed_url_changed: columns.feed_url !== site.feed_url,
    });

    return done(
      c,
      { id, revalidated: true, feed_url: columns.feed_url },
      `/admin?${new URLSearchParams({ revalidated: site.url })}`,
    );
  });

  /**
   * §4/§5: the per-domain listing cap is "admin-overridable", and this is where that
   * override lives — a `domain_limits` row, not an env var, because
   * `MAX_LISTINGS_PER_DOMAIN=5` otherwise refuses the 6th Substack or Micro.blog
   * member ever, globally and permanently, and fixing it needs a redeploy.
   *
   * `max_listings` of `-1` is unlimited (§4); an empty value deletes the override and
   * returns the domain to the configured default.
   */
  app.post('/admin/domain-limits', async (c) => {
    const form = await parseForm(c);
    const denial = deny(c, form);
    if (denial !== null) return denial;
    if (queries === null) return c.json({ ok: false, reason: 'no_database' }, 503);

    const domain = (field(form, 'domain') ?? '').toLowerCase();
    if (domain === '') return c.json({ ok: false, reason: 'domain_required' }, 400);

    const raw = field(form, 'max_listings');
    let maxListings = null;
    if (raw !== undefined) {
      maxListings = Number(raw);
      // -1 is "unlimited" and 0 is "no new listings here"; anything else non-integer
      // would be stored and then compared against a count, silently capping at NaN.
      if (!Number.isInteger(maxListings) || maxListings < -1) {
        return c.json({ ok: false, reason: 'bad_max_listings' }, 400);
      }
    }

    queries.setDomainLimit(domain, maxListings, field(form, 'note'));
    log('admin.domain_limit', { domain, max_listings: maxListings });

    return done(c, { domain, max_listings: maxListings });
  });

  /**
   * §6: `/report` writes to `reports` and the queue is "surfaced on /admin". Without
   * a way to clear one, the queue is append-only and every visit re-reads the same
   * dozen reports until the useful ones are invisible.
   */
  app.post('/admin/reports/:id/handle', async (c) => {
    const form = await parseForm(c);
    const denial = deny(c, form);
    if (denial !== null) return denial;
    if (queries === null) return c.json({ ok: false, reason: 'no_database' }, 503);

    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id < 1) {
      return c.json({ ok: false, reason: 'bad_id' }, 400);
    }
    if (queries.getReportById(id) === undefined) {
      return c.json({ ok: false, reason: 'not_found' }, 404);
    }

    const reason = field(form, 'reason');
    const changed = queries.handleReport(id, reason);
    log('admin.report_handled', { report_id: id, reason: reason ?? null, changed });

    return done(c, { id, handled: true });
  });

  /**
   * Throw a report away, handled or not. Unlike handling, this removes what the
   * reporter typed, which is the point: a handled report still shows its text.
   */
  app.post('/admin/reports/:id/delete', async (c) => {
    const form = await parseForm(c);
    const denial = deny(c, form);
    if (denial !== null) return denial;
    if (queries === null) return c.json({ ok: false, reason: 'no_database' }, 503);

    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id < 1) {
      return c.json({ ok: false, reason: 'bad_id' }, 400);
    }

    const report = queries.getReportById(id);
    if (report === undefined) return c.json({ ok: false, reason: 'not_found' }, 404);

    queries.deleteReport(report);
    log('admin.report_deleted', { report_id: id });

    return done(c, { id, deleted: true });
  });

  app.post('/admin/ban', async (c) => {
    const form = await parseForm(c);
    const denial = deny(c, form);
    if (denial !== null) return denial;
    if (queries === null) return c.json({ ok: false, reason: 'no_database' }, 503);

    const host = field(form, 'host') ?? '';
    const hostSuffix = field(form, 'host_suffix') ?? '';
    const pathPrefix = field(form, 'path_prefix') ?? '';
    const reason = field(form, 'reason');

    if (host === '' && hostSuffix === '') {
      return c.json({ ok: false, reason: 'host_or_suffix_required' }, 400);
    }

    try {
      queries.insertBan({
        host: host.toLowerCase(),
        host_suffix: hostSuffix.toLowerCase(),
        path_prefix: pathPrefix,
        reason,
      });
    } catch (err) {
      // The PRIMARY KEY makes a repeat ban a constraint error, and re-banning is a
      // reasonable thing for an operator to do twice.
      if (!/UNIQUE|PRIMARY KEY/i.test(err.message)) throw err;
      return c.json({ ok: true, alreadyBanned: true });
    }

    log('admin.ban', {
      host,
      host_suffix: hostSuffix,
      path_prefix: pathPrefix,
      reason: reason ?? null,
    });

    return done(c, { host, host_suffix: hostSuffix, path_prefix: pathPrefix });
  });

  /**
   * The gate on every admin POST: authenticate, then — **if the credential was the
   * cookie** — require the CSRF token derived from that session id.
   *
   * A request authenticated by the `Authorization` header needs no CSRF token, and
   * that is not a loophole: a cross-origin page cannot set that header at all without
   * a CORS preflight the browser will refuse, so there is nothing to ride. The cookie
   * is the *ambient* credential, which is precisely why it needs a second factor the
   * attacker's page cannot read. Keeping the header path CSRF-free is also what lets
   * an operator moderate from `curl` without first scraping a token out of the HTML.
   *
   * Returns a Response to send, or `null` when the request may proceed.
   */
  function deny(c, form) {
    const id = sessionId(c);
    const bySession = sessions.valid(id);

    if (!bySession && !tokenMatches(bearer(c) ?? '')) return unauthorized(c);

    if (bySession && !sessions.csrfMatches(id, field(form, 'csrf') ?? '')) {
      log('admin.csrf_rejected', { path: c.req.path });
      return c.json({ ok: false, reason: 'bad_csrf' }, 403);
    }
    return null;
  }

  /**
   * A browser gets a redirect back to the dashboard (so the next GET shows the
   * result and a reload doesn't re-post); an API caller gets the JSON phase 5
   * defined, because `curl` on the production box is still a supported way to
   * moderate.
   */
  function done(c, json, location = '/admin') {
    if (sessions.valid(sessionId(c))) {
      return c.body(null, 303, { Location: location });
    }
    return c.json({ ok: true, ...json });
  }

  /**
   * The refusal counterpart of `done`, for the one form whose failure the admin has
   * to read: a browser goes back to the dashboard carrying the reason code, an API
   * caller gets the JSON refusal.
   */
  function failed(c, json, status) {
    if (sessions.valid(sessionId(c))) {
      const query = new URLSearchParams({
        allow_error: json.reason,
        allow_url: json.url,
      });
      return c.body(null, 303, { Location: `/admin?${query}` });
    }
    return c.json({ ok: false, ...json }, status);
  }

  /** A revalidation that changed nothing, whichever reason it was. */
  function revalidateFailed(c, site, reason) {
    const query = new URLSearchParams({
      revalidate_error: reason,
      revalidate_url: site.url,
    });
    return done(c, { id: site.id, revalidated: false, reason }, `/admin?${query}`);
  }

  /**
   * What an action's redirect carried back. Only ever shown, never acted on —
   * hono/html escapes it like any other interpolation — so a crafted link can put
   * words on the admin's dashboard and nothing else.
   */
  function dashboardNotice(c) {
    const param = (name) => c.req.query(name) ?? '';

    for (const action of ['allow', 'revalidate']) {
      const reason = param(`${action}_error`);
      if (reason !== '') {
        return { kind: `${action}_error`, reason, url: param(`${action}_url`) };
      }
    }
    if (param('allowed') !== '') {
      return { kind: 'allowed', url: param('allowed'), outcome: param('outcome') };
    }
    if (param('revalidated') !== '') {
      return { kind: 'revalidated', url: param('revalidated') };
    }
    return null;
  }

  /**
   * §6: compare as `timingSafeEqual(sha256(supplied), sha256(expected))`.
   *
   * **Raw `crypto.timingSafeEqual` throws `ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH` on
   * unequal lengths** (verified), so a wrong-length guess 500s instead of 401-ing —
   * a crash per attempt and a length oracle in the bargain. Hashing first makes both
   * sides 32 bytes always.
   */
  function authorized(c) {
    return sessions.valid(sessionId(c)) || tokenMatches(bearer(c) ?? '');
  }

  function tokenMatches(supplied) {
    if (supplied === '') return false;
    return timingSafeEqual(sha256(supplied), sha256(config.adminToken));
  }

  /**
   * Everything the dashboard reads, in one place.
   *
   * The `/healthz` backlog fields are computed from the same cutoff `/healthz` uses
   * (§8's capacity ceiling): the interval is what makes /about's "within a week"
   * promise true or false, so the two views must not be able to disagree.
   */
  function dashboardData() {
    if (queries === null) return {};

    const intervalDays = config.revalidateIntervalDays ?? 6;
    const cutoff = new Date(
      now().getTime() - intervalDays * 24 * 60 * 60 * 1000,
    ).toISOString();
    // §4 purges `submissions` at 90 days, so the histogram's window is the whole
    // retained history — a shorter one would just hide data we still hold.
    const since = new Date(now().getTime() - 90 * 24 * 60 * 60 * 1000).toISOString();

    return {
      recent: queries.listRecentSites(50),
      attention: queries.listSitesNeedingAttention(),
      submissions: queries.recentSubmissions(25),
      histogram: queries.rejectionHistogram(since),
      reports: queries.listReports(50),
      bans: queries.listBans(),
      domainLimits: queries.listDomainLimits(),
      exempt: queries.listLinkbackExempt(),
      backlog: queries.revalidationBacklog(cutoff),
      memberCount: queries.countSites(),
    };
  }

  /**
   * Re-run §8's check for a row, in the two places an admin can trigger one: an
   * unhide and the revalidate button. Returns the result, or `null` when we could not
   * even ask — a thrown fetcher must not take the surrounding action down with it.
   */
  async function reverify(site) {
    if (verifySite === null) return null;

    try {
      return await verifySite(site.url, {
        budget: createBudget(config),
        fixedCanonical: true,
        conditional: {
          feedUrl: site.feed_url,
          etag: site.feed_etag,
          lastModified: site.feed_last_modified,
        },
      });
    } catch (err) {
      log('admin.reverify_error', { site_id: site.id, error: err.message });
      return null;
    }
  }

  function clientAddress(c) {
    return contextIp(c, config, ({ peer }) => log('clientip.untrusted_peer', { peer }));
  }

  function unauthorized(c) {
    log('admin.unauthorized', { path: c.req.path });
    return c.json({ ok: false, reason: 'unauthorized' }, 401, {
      'WWW-Authenticate': 'Bearer realm="iheartrss admin"',
    });
  }
}

function sha256(value) {
  return createHash('sha256').update(String(value)).digest();
}

function sessionId(c) {
  const header = c.req.header('cookie');
  if (header === undefined) return '';

  for (const pair of header.split(';')) {
    const eq = pair.indexOf('=');
    if (eq < 0) continue;
    if (pair.slice(0, eq).trim() === COOKIE_NAME) return pair.slice(eq + 1).trim();
  }
  return '';
}

function bearer(c) {
  const header = c.req.header('authorization');
  if (header !== undefined) {
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (match) return match[1].trim();
  }
  return c.req.header('x-admin-token')?.trim();
}

/**
 * The body, parsed once per request. Every handler needs at least the CSRF field, so
 * parsing at the top and passing the object around keeps "did we check CSRF?" a
 * property of one visible line rather than of parse-order.
 */
async function parseForm(c) {
  try {
    return await c.req.parseBody();
  } catch {
    return {};
  }
}

function field(form, name) {
  const value = String(form?.[name] ?? '').trim();
  return value === '' ? undefined : value;
}

// `robots.txt` already disallows /admin, but a Disallow is a request and a pasted
// link is a crawl. The header is the part a crawler cannot decline to read.
function noindex(c) {
  c.header('X-Robots-Tag', 'noindex, nofollow');
}
