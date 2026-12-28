(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RadarFeedHealth = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const FAILURE_THRESHOLD = 3;
  const key = (feed) => `${feed.ats_provider || ''}:${feed.ats_token || ''}`;

  function updateFeedHealth(employers, previousReport, now) {
    const previous = new Map((previousReport?.employers || []).map((entry) => [entry.employer_id, entry]));
    const advances = Date.parse(now) > Date.parse(previousReport?.refreshed_at || '1970-01-01');
    for (const employer of employers) {
      const before = previous.get(employer.employer_id);
      const old = new Map((before?.feed_health || []).map((feed) => [key(feed), feed]));
      const feeds = employer.feeds || (employer.ats_provider ? [{
        ats_provider: employer.ats_provider, ats_token: employer.ats_token,
        ok: !employer.error, skipped: employer.skipped, error: employer.error
      }] : []);
      employer.feed_health = feeds.map((feed) => {
        const prior = old.get(key(feed));
        const failed = !feed.ok && !feed.skipped;
        const healthy = feed.ok && !feed.skipped;
        const failures = failed ? (prior?.consecutive_failures || 0) + (advances ? 1 : 0)
          : healthy ? 0 : prior?.consecutive_failures || 0;
        return { ats_provider: feed.ats_provider, ats_token: feed.ats_token,
          error: feed.error || null, skipped: Boolean(feed.skipped),
          consecutive_failures: failures,
          last_success_at: healthy ? now : prior?.last_success_at || null,
          first_failure_at: failed ? prior?.first_failure_at || now : healthy ? null : prior?.first_failure_at || null,
          persistent_failure: failures >= FAILURE_THRESHOLD };
      });
    }
    return employers;
  }

  function failures(report) {
    return (report?.employers || []).flatMap((employer) => {
      const feeds = employer.feed_health || employer.feeds || [{
        ats_provider: employer.ats_provider, error: employer.error
      }];
      return feeds.filter((feed) => feed.error || feed.persistent_failure)
        .map((feed) => ({ employer_id: employer.employer_id, name: employer.name, ...feed }));
    });
  }

  function persistentFailures(report) {
    return failures(report).filter((feed) => feed.persistent_failure);
  }

  function forJob(job, report) {
    return failures(report).find((feed) => feed.employer_id === job.employer_id
      && feed.ats_provider === job.source
      && (!feed.ats_token || String(job.id).startsWith(`${feed.ats_provider}:${feed.ats_token}:`))) || null;
  }

  // Retry-After supports seconds and HTTP dates. Cap waits so a single source
  // cannot occupy a worker indefinitely. Never retry permanent 4xx responses.
  function retryDelay(error, attempt, baseMs, now = Date.now()) {
    const raw = error.retryAfter;
    const seconds = raw == null || raw === '' ? NaN : Number(raw);
    const requested = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw || '') - now;
    return Math.min(60000, Math.max(0, Number.isFinite(requested) ? requested : baseMs * 2 ** attempt));
  }

  /* Vendor outages WARN instead of degrading a run. First iCIMS only (owner's
   * call, 2026-12-19: "make iCIMS outages a warning"): from about 2026-12-17
   * every *.icims.com career site answered 504 to everyone. The refresh already
   * carries an outage's tenants' jobs forward; degrading the run only stopped
   * the healthy sources from being judged. Since 2026-12-28 any vendor counts
   * (isWarningOutage below). */

  /* A vendor's DNS saying its tenants' names have no address is the vendor
   * down, whichever vendor it is (owner's call, 2026-12-26: "I don't want it
   * to fail anymore"). From about 2026-12-20 every *.icims.com career site
   * pointed to dist-sdl-prd.cloud.icims.tools, which had no address on any
   * resolver, so the 504s turned into "fetch failed: ENOTFOUND" and the run
   * failed on every refresh again. */
  function isDnsOutage(circuit) {
    return String((circuit && circuit.signature) || '') === 'dns:ENOTFOUND';
  }

  /* Any vendor's own server failing the same way for several unrelated tenants
   * is that vendor down, not the radar (owner's call, 2026-12-28: "make a
   * site-wide outage at any job site a warning"). On 2026-12-27 Cornerstone sent
   * 12 to 15 of its 29 school sites to its error page for about 14 hours
   * (signature error-page, see csodErrorPage in refresh.js), and on 2026-12-28
   * PeopleAdmin answered 503 for 112 schools. Both failed whole runs, and a
   * failed run skips judging the healthy sources. A 429 or a challenge page
   * (non-json) is a vendor refusing the radar, not a vendor down, so those still
   * degrade the run, as do outages while most other vendors failed too. */
  function isWarningOutage(circuit) {
    if (isDnsOutage(circuit)) return true;
    const signature = String((circuit && circuit.signature) || '');
    return /^http:5\d\d$/.test(signature) || signature === 'error-page';
  }

  // A report's open circuits and errored-employer count, split into what
  // degrades a run and what is only a warning outage.
  function outageSplit(report) {
    const circuits = Array.isArray(report && report.provider_circuits) ? report.provider_circuits : [];
    const employers = (report && report.employers) || [];
    let warnings = circuits.filter(isWarningOutage);
    /* A vendor outage is only believable while the other vendors answered. If
     * most of them failed too, the runner lost its network (or its DNS), and
     * that degrades the run like any other broken refresh. */
    const outageCandidates = new Set(warnings.map((circuit) => circuit.provider));
    if (outageCandidates.size) {
      const others = employers.filter((entry) => !outageCandidates.has(entry.ats_provider) && !entry.skipped);
      const healthy = others.filter((entry) => !entry.error).length;
      const mostFailed = healthy * 2 < others.length;
      // A server error or error page is the vendor's own answer, so it takes a
      // real sample of failures elsewhere (10+) to blame the runner; a DNS
      // answer needs other vendors seen answering at all.
      warnings = warnings.filter((circuit) => (isDnsOutage(circuit)
        ? others.length > 0 && !mostFailed
        : !(others.length >= 10 && mostFailed)));
    }
    const outageProviders = new Set(warnings.map((circuit) => circuit.provider));
    const outageErrored = employers
      .filter((entry) => entry.error && outageProviders.has(entry.ats_provider)).length;
    return {
      critical: circuits.filter((circuit) => !warnings.includes(circuit)),
      warnings,
      outageProviders,
      outageErrored,
      errored: Math.max(0, Number((report && report.errored_employers) || 0) - outageErrored)
    };
  }

  return { FAILURE_THRESHOLD, updateFeedHealth, failures, persistentFailures, forJob, retryDelay, isDnsOutage, isWarningOutage, outageSplit };
}));
