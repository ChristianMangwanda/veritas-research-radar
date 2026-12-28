const assert = require('node:assert/strict');
const { test } = require('node:test');
const health = require('../radar/public/feed-health.js');
const { criticalRefreshProblems, applyJobLifecycle, isRetryableFetchError } = require('../radar/scripts/refresh.js');
const employer = { employer_id: 'e1', name: 'Example', ats_provider: 'workday', ats_token: 'example', error: null, skipped: false };
function report(previous, entry, hour) {
  const now = `2026-09-16T${String(hour).padStart(2, '0')}:00:00Z`;
  return { refreshed_at: now, employers: health.updateFeedHealth([{ ...entry }], previous, now) };
}

test('a single persistent failing feed raises an alarm and recovery clears it', () => {
  const good = report(null, employer, 0);
  const one = report(good, { ...employer, error: 'HTTP 422' }, 6);
  const two = report(one, { ...employer, error: 'HTTP 422' }, 12);
  const three = report(two, { ...employer, error: 'HTTP 422' }, 18);
  assert.equal(health.persistentFailures(two).length, 0);
  assert.equal(health.persistentFailures(three).length, 1);
  assert.deepEqual(criticalRefreshProblems(three), [],
    'individual source alarms must not block judging jobs from healthy feeds');
  assert.equal(three.employers[0].feed_health[0].last_success_at, good.refreshed_at);
  assert.equal(health.forJob({ employer_id: 'e1', source: 'workday', id: 'workday:example:123' }, three).consecutive_failures, 3);
  assert.equal(health.persistentFailures(report(three, employer, 23)).length, 0);
  assert.equal(health.persistentFailures(report(three, { ...employer, ats_provider: 'pageup', error: 'blocked' }, 23)).length, 0);
});

test('partial employer failures are tracked independently', () => {
  const entry = { ...employer, feeds: [
    { ats_provider: 'workday', ats_token: 'one', ok: true, error: null },
    { ats_provider: 'taleo', ats_token: 'two', ok: false, error: 'HTTP 404' }
  ] };
  let current = null;
  for (const hour of [0, 6, 12]) current = report(current, entry, hour);
  assert.equal(health.persistentFailures(current)[0].ats_provider, 'taleo');
  assert.equal(health.persistentFailures(current).length, 1);
});

test('replaying a report does not count another failure and skips are not successes', () => {
  const one = report(null, { ...employer, error: 'timeout' }, 6);
  const repeated = report(one, { ...employer, error: 'timeout' }, 6);
  assert.equal(repeated.employers[0].feed_health[0].consecutive_failures, 1);
  const skipped = report(repeated, { ...employer, skipped: true }, 12);
  assert.equal(skipped.employers[0].feed_health[0].consecutive_failures, 1);
  assert.equal(skipped.employers[0].feed_health[0].last_success_at, null);
});

test('outages preserve jobs and their last observation', () => {
  const old = { id: 'workday:example:1', employer_id: 'e1', status: 'active', last_seen_at: '2026-09-01' };
  assert.deepEqual(applyJobLifecycle({ previousJobs: [old], fetchedJobs: [], employerOutcomes: new Map([['e1', { attempted: true, ok: false }]]), now: '2026-09-16' }), [old]);
});

test('backoff accepts both Retry-After formats and permanent errors are not retried', () => {
  assert.equal(health.retryDelay({ retryAfter: '2' }, 0, 1000), 2000);
  assert.equal(health.retryDelay({ retryAfter: 'Wed, 16 Sep 2026 12:00:10 GMT' }, 0, 1000, Date.parse('2026-09-16T12:00:00Z')), 10000);
  assert.equal(health.retryDelay({}, 2, 1000), 4000);
  assert.equal(health.retryDelay({ retryAfter: '9999' }, 0, 1000), 60000);
  assert.equal(isRetryableFetchError({ status: 408 }), true);
  for (const status of [400, 401, 403, 404, 422]) assert.equal(isRetryableFetchError({ status }), false);
});

test('an iCIMS-wide 5xx outage warns but does not degrade the run', () => {
  const { refreshWarnings } = require('../radar/scripts/refresh.js');
  const icims = (id, error) => ({ employer_id: id, name: id, ats_provider: 'icims', error });
  const employers = [
    ...Array.from({ length: 7 }, (_, i) => icims(`i${i}`, 'iCIMS listing unreachable: search paging failed (HTTP 504 Gateway Time-out)')),
    ...Array.from({ length: 15 }, (_, i) => icims(`c${i}`, 'icims circuit open (http:504 from multiple tenants) — not queried')),
    { employer_id: 'w1', name: 'w1', ats_provider: 'workday', error: 'HTTP 404 Not Found' }
  ];
  const outage = {
    errored_employers: 23, recall_anomalies: [], supabase_sync_status: 'ok', employers,
    provider_circuits: [{ provider: 'icims', signature: 'http:504' }]
  };
  const split = health.outageSplit(outage);
  assert.equal(split.outageErrored, 22);
  assert.equal(split.errored, 1);
  assert.deepEqual(split.critical, []);
  assert.deepEqual(criticalRefreshProblems(outage), [], 'the iCIMS outage alone must not degrade the run');
  assert.equal(refreshWarnings(outage).length, 1);
  assert.match(refreshWarnings(outage)[0], /icims outage \(http:504.*22 tenant/);

  // Still degrading: a 429 or challenge page (the vendor refusing the radar),
  // and enough errors elsewhere.
  for (const circuit of [{ provider: 'icims', signature: 'http:429' }, { provider: 'icims', signature: 'non-json' }, { provider: 'oracle', signature: 'http:429' }]) {
    assert(criticalRefreshProblems({ ...outage, provider_circuits: [circuit] }).some((problem) => /circuit/.test(problem)),
      `${circuit.provider} ${circuit.signature} must still degrade the run`);
  }
  // Since 2026-12-28 any vendor's own 5xx or error page is an outage warning.
  for (const signature of ['http:504', 'http:503', 'error-page']) {
    assert.equal(health.isWarningOutage({ provider: 'oracle', signature }), true, `oracle ${signature}`);
  }
  const others = Array.from({ length: 10 }, (_, i) => ({ employer_id: `o${i}`, ats_provider: 'oracle', error: 'HTTP 500' }));
  const healthy = Array.from({ length: 40 }, (_, i) => ({ employer_id: `h${i}`, ats_provider: 'greenhouse', error: null }));
  assert(criticalRefreshProblems({ ...outage, errored_employers: 33, employers: [...employers, ...others, ...healthy] })
    .some((problem) => /11 employers errored/.test(problem)));
});

test('a vendor-wide DNS outage warns, unless the runner lost DNS for everyone', () => {
  const { refreshWarnings } = require('../radar/scripts/refresh.js');
  const down = Array.from({ length: 21 }, (_, i) => ({ employer_id: `i${i}`, ats_provider: 'icims',
    error: 'iCIMS listing unreachable: search paging failed (fetch failed: ENOTFOUND)' }));
  const ok = Array.from({ length: 40 }, (_, i) => ({ employer_id: `g${i}`, ats_provider: 'greenhouse', error: null }));
  const circuit = { provider: 'icims', signature: 'dns:ENOTFOUND' };
  const outage = { errored_employers: 21, recall_anomalies: [], supabase_sync_status: 'ok',
    employers: [...down, ...ok], provider_circuits: [circuit] };
  assert.equal(health.isWarningOutage(circuit), true);
  assert.equal(health.isWarningOutage({ provider: 'oracle', signature: 'dns:ENOTFOUND' }), true, 'any vendor whose DNS is gone');
  const split = health.outageSplit(outage);
  assert.equal(split.errored, 0);
  assert.deepEqual(split.critical, []);
  assert.deepEqual(criticalRefreshProblems(outage), [], 'the 2026-12-20 iCIMS case must not fail the run');
  assert.match(refreshWarnings(outage)[0], /icims outage \(dns:ENOTFOUND.*21 tenant/);

  // Most other vendors failing too means the runner, not iCIMS.
  const broken = ok.map((entry, i) => (i < 25 ? { ...entry, error: 'fetch failed: ENOTFOUND' } : entry));
  const runner = { ...outage, errored_employers: 46, employers: [...down, ...broken],
    provider_circuits: [circuit, { provider: 'greenhouse', signature: 'dns:ENOTFOUND' }] };
  const problems = criticalRefreshProblems(runner);
  assert(problems.some((problem) => /circuit/.test(problem)), 'a runner without DNS must still degrade the run');
  assert(problems.some((problem) => /46 employers errored/.test(problem)));
});

test('a PeopleAdmin-wide 503 and a Cornerstone error page warn, unless most other vendors failed too', () => {
  const { refreshWarnings, breakerSignature, csodErrorPage } = require('../radar/scripts/refresh.js');
  // 2026-12-28 06:14 UTC: PeopleAdmin answered 503 for 112 schools.
  const pa = [
    ...Array.from({ length: 5 }, (_, i) => ({ employer_id: `p${i}`, ats_provider: 'peopleadmin', error: 'HTTP 503 Service Temporarily Unavailable' })),
    ...Array.from({ length: 107 }, (_, i) => ({ employer_id: `q${i}`, ats_provider: 'peopleadmin', error: 'peopleadmin circuit open (http:503 from multiple tenants) — not queried; previous jobs carried forward' }))
  ];
  // 2026-12-27 08:20 UTC: 12 of 29 Cornerstone sites on Cornerstone's error page.
  const message = csodErrorPage('https://arizona.csod.com/error.aspx', '<p>An error occurred while processing your request</p>');
  assert.match(message, /Cornerstone error page/);
  assert.equal(breakerSignature(message), 'error-page');
  const cs = Array.from({ length: 12 }, (_, i) => ({ employer_id: `c${i}`, ats_provider: 'csod', error: message }));
  const ok = Array.from({ length: 300 }, (_, i) => ({ employer_id: `g${i}`, ats_provider: 'greenhouse', error: null }));
  const circuits = [{ provider: 'peopleadmin', signature: 'http:503' }, { provider: 'csod', signature: 'error-page' }];
  const outage = { errored_employers: 124, recall_anomalies: [], supabase_sync_status: 'ok', employers: [...pa, ...cs, ...ok], provider_circuits: circuits };
  const split = health.outageSplit(outage);
  assert.equal(split.outageErrored, 124);
  assert.equal(split.errored, 0);
  assert.deepEqual(criticalRefreshProblems(outage), [], 'vendor outages alone must not fail the run');
  assert.equal(refreshWarnings(outage).length, 2);

  // The Supabase safety stop is not an outage: it still fails the run.
  assert(criticalRefreshProblems({ ...outage, supabase_sync_status: 'failed', supabase_sync_error: 'previous-state read failed' })
    .some((problem) => /Supabase/i.test(problem)));

  // Most other vendors failing too means the runner lost its network.
  const broken = ok.map((entry, i) => (i < 200 ? { ...entry, error: 'fetch failed: ETIMEDOUT' } : entry));
  const runner = { ...outage, errored_employers: 324, employers: [...pa, ...cs, ...broken] };
  assert(criticalRefreshProblems(runner).some((problem) => /circuit/.test(problem)));
});

test('csodErrorPage tells the Cornerstone error page apart from a real career site', () => {
  const { csodErrorPage } = require('../radar/scripts/refresh.js');
  assert.equal(csodErrorPage('https://waynetalent.csod.com/ux/ats/careersite/2/home?c=waynetalent', '<script>csod.context={"token":"x"};</script>'), null);
  assert.match(csodErrorPage('https://sanjac.csod.com/ui/error', ''), /Cornerstone error page/);
  assert.match(csodErrorPage('https://parkland.csod.com/ux/ats/careersite/7/home?c=parkland', 'An error occurred while processing your request'), /Cornerstone error page/);
  assert.equal(csodErrorPage('not a url', ''), null);
});
