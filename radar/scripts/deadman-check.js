#!/usr/bin/env node

/**
 * Dead-man's switch: a radar that silently stops refreshing looks identical to
 * one with no new jobs. This runs on its own schedule, reads the committed
 * refresh report, and pushes an ntfy alert if the pipeline looks dead:
 *   - the last refresh is older than DEADMAN_MAX_AGE_HOURS (default 8), or
 *   - the last refresh reported fetch errors, or
 *   - the last refresh flagged a zero-job recall anomaly, or
 *   - a provider circuit opened across unrelated tenants, or
 *   - the last refresh aborted its Supabase sync (lifecycle guard tripped), or
 *   - the last refresh FAILED its Supabase sync partway through.
 *
 * Env:
 *   NTFY_TOPIC              — ntfy.sh topic (prints instead of pushing when unset)
 *   DEADMAN_MAX_AGE_HOURS   — staleness threshold in hours, default 8
 *   DEADMAN_MAX_ERRORED     — errored-employer count that trips the alarm, default 10
 *                             (transient single-feed blips are normal and shouldn't page)
 *   DEADMAN_STATE_PATH      : file that remembers which problems were already sent;
 *                             unset means every check alerts
 *   DEADMAN_REMIND_HOURS    : re-send a problem that is still open after this many hours,
 *                             default 168 (one week)
 *
 * Exit codes — health and notification delivery are separate signals:
 *   0  clean check
 *   1  unhealthy and the ntfy alert was not delivered, or the report is unreadable
 *
 * That second case is the whole point. With no ntfy topic configured the
 * alert used to be printed into the log of a run that then reported success,
 * so a stalled pipeline showed a green tick — observed live on 2026-08-04,
 * when this correctly detected a 12.7h-stale pipeline and said so only in a
 * log nobody opens. When there is no push channel, a failed run IS the
 * notification: it puts a red mark in the Actions list.
 */

const fsp = require('fs/promises');
const FeedHealth = require('../public/feed-health.js');
const path = require('path');

const REPORT_PATH = path.resolve(__dirname, '../data/refresh-report.json');

// Returns true only when the alert actually reached ntfy. The caller uses that
// to decide whether the run itself has to carry the signal instead.
async function pushNtfy(title, body) {
  const topic = process.env.NTFY_TOPIC;
  if (!topic) {
    console.log(`[no NTFY_TOPIC] ${title}\n${body}`);
    return false;
  }
  const response = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
    method: 'POST',
    headers: { Title: title, Tags: 'rotating_light' },
    body
  });
  if (!response.ok) throw new Error(`ntfy publish failed: ${response.status} ${response.statusText}`);
  return true;
}

/* What the check already told the owner, so a problem that lasts pages once
 * (and again every DEADMAN_REMIND_HOURS) instead of every two hours. The
 * workflow keeps this file between runs in the Actions cache; without
 * DEADMAN_STATE_PATH every run alerts, as before. Owner's call, 2026-12-26:
 * "make sure I don't keep on getting those errors every single day". */
async function loadState(statePath) {
  if (!statePath) return { alerted: {} };
  try {
    const state = JSON.parse(await fsp.readFile(statePath, 'utf8'));
    return { alerted: state && typeof state.alerted === 'object' && state.alerted ? state.alerted : {} };
  } catch {
    return { alerted: {} };
  }
}

async function saveState(statePath, alerted) {
  if (!statePath) return;
  try {
    await fsp.mkdir(path.dirname(statePath), { recursive: true });
    await fsp.writeFile(statePath, `${JSON.stringify({ alerted }, null, 2)}\n`, 'utf8');
  } catch (error) {
    console.warn(`could not save alert state: ${error.message}`);
  }
}

async function main() {
  const maxAgeHours = Number(process.env.DEADMAN_MAX_AGE_HOURS) || 8;
  const maxErrored = Number(process.env.DEADMAN_MAX_ERRORED) || 10;
  const remindHours = Number(process.env.DEADMAN_REMIND_HOURS) || 168;
  const statePath = process.env.DEADMAN_STATE_PATH || '';

  let report;
  try {
    report = JSON.parse(await fsp.readFile(REPORT_PATH, 'utf8'));
  } catch (error) {
    console.error(`Cannot read refresh report at ${REPORT_PATH}: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  // Each problem has a stable key (no counts or times in it), so the same
  // problem on the next check is recognised as already reported.
  const problems = [];
  const add = (key, text) => problems.push({ key, text });
  // A warning outage (FeedHealth.outageSplit: a vendor down for everyone) is
  // logged below, not alerted: its tenants count neither as errored nor as
  // persistently broken feeds.
  const split = FeedHealth.outageSplit(report);
  /* A feed the last refresh did not read (skipped: Workday tenants rested
   * while their cluster refuses the runner) keeps the failure count it had
   * before. Those are one problem per vendor, not one line per school: on
   * 2026-12-26 every alert listed 155 rested Workday tenants one by one. */
  const rested = new Map();
  for (const feed of FeedHealth.persistentFailures(report)) {
    if (split.outageProviders.has(feed.ats_provider)) continue;
    if (feed.skipped) {
      const group = rested.get(feed.ats_provider) || { count: 0, oldest: null };
      group.count += 1;
      const last = feed.last_success_at || null;
      if (last && (!group.oldest || last < group.oldest)) group.oldest = last;
      rested.set(feed.ats_provider, group);
      continue;
    }
    add(`feed:${feed.employer_id}:${feed.ats_provider || ''}:${feed.ats_token || ''}`,
      `${feed.name} (${feed.ats_provider}): ${feed.consecutive_failures} consecutive failed refreshes; last success ${feed.last_success_at || 'unknown'}`);
  }
  for (const [provider, group] of rested) {
    add(`rested:${provider || ''}`,
      `${group.count} ${provider} feed(s) not read since they last failed (not tried on the last refresh); oldest success ${group.oldest || 'unknown'}`);
  }
  const refreshedAt = Date.parse(report.refreshed_at || '');
  if (!Number.isFinite(refreshedAt)) {
    add('no-timestamp', 'refresh report has no valid refreshed_at timestamp');
  } else {
    const ageHours = (Date.now() - refreshedAt) / (60 * 60 * 1000);
    if (ageHours > maxAgeHours) {
      add('stale', `last refresh was ${ageHours.toFixed(1)}h ago (> ${maxAgeHours}h) — the pipeline may be stuck`);
    }
  }
  if (split.errored >= maxErrored) {
    add('errored', `${split.errored} employer(s) errored on the last refresh (>= ${maxErrored})`);
  }
  if (Array.isArray(report.recall_anomalies) && report.recall_anomalies.length) {
    const names = report.recall_anomalies.map((a) => a.name).join(', ');
    const ids = report.recall_anomalies.map((a) => a.employer_id || a.name).sort().join(',');
    add(`recall:${ids}`, `${report.recall_anomalies.length} zero-job recall anomaly(ies): ${names}`);
  }
  if (split.critical.length) {
    const providers = split.critical
      .map((entry) => entry?.provider || 'unknown provider')
      .join(', ');
    const ids = split.critical.map((entry) => `${entry?.provider || ''} ${entry?.signature || ''}`).sort().join(',');
    add(`circuit:${ids}`, `${split.critical.length} provider circuit(s) opened: ${providers}`);
  }
  for (const circuit of split.warnings) {
    console.log(`Warning: ${circuit.provider} outage (${circuit.signature}); its tenants are carried forward.`);
  }
  if (report.supabase_sync_aborted) {
    add('sync-aborted', `Supabase sync aborted: ${report.supabase_sync_aborted}`);
  }
  /* An ABORTED sync wrote nothing and left the table consistent. A FAILED one
   * threw partway through, so the dataset of record is missing this run's
   * writes while the report itself looks perfectly healthy — fresh timestamp,
   * no errors, no anomalies. That combination is exactly what let a broken sync
   * sit behind a green tick, so it gets its own alarm. Absent field = an older
   * report from before this was recorded, which is not a problem. */
  if (report.supabase_sync_status === 'failed') {
    add('sync-failed', `Supabase sync FAILED on the last refresh: ${report.supabase_sync_error || 'no reason recorded'}`);
  }

  if (!problems.length) {
    console.log(`Radar healthy: last refresh ${report.refreshed_at}, ${report.active_job_count} active jobs.`);
    // Forget what was reported, so a problem that comes back pages again.
    await saveState(statePath, {});
    return;
  }

  const title = 'Radar dead-man alert';
  // Log the detail first so it survives even if the push fails, then push
  // best-effort: a flaky ntfy must not cost us the detail.
  console.warn(`${title}\n${problems.map((p) => `• ${p.text}`).join('\n')}`);

  // Put the reason on the run's summary page too, so the red mark in the
  // Actions list is self-explaining without opening the log.
  await writeStepSummary(title, problems.map((p) => p.text));

  const { alerted: before } = await loadState(statePath);
  const now = Date.now();
  const remindMs = remindHours * 60 * 60 * 1000;
  const due = (p) => {
    const at = Date.parse(before[p.key] || '');
    return !Number.isFinite(at) || now - at >= remindMs;
  };
  const fresh = problems.filter(due);
  // Only problems that are still open are remembered.
  const kept = Object.fromEntries(problems
    .filter((p) => !due(p))
    .map((p) => [p.key, before[p.key]]));

  if (!fresh.length) {
    console.log(`Every problem above was already sent to ntfy within the last ${remindHours}h; not paging again.`);
    await saveState(statePath, kept);
    await writeStepOutput('notification_delivered', 'true');
    return;
  }

  const older = problems.length - fresh.length;
  const body = fresh.map((p) => `• ${p.text}`)
    .concat(older ? [`• and ${older} problem(s) already reported, still open`] : [])
    .join('\n');
  let delivered = false;
  try {
    delivered = await pushNtfy(title, body);
  } catch (error) {
    console.warn(`ntfy push failed (detail logged above): ${error.message}`);
  }

  await writeStepOutput('notification_delivered', delivered ? 'true' : 'false');
  if (delivered) {
    const stamp = new Date(now).toISOString();
    for (const p of fresh) kept[p.key] = stamp;
  }
  await saveState(statePath, kept);
  // Fail the run only when ntfy did not get the alert. A delivered alert that
  // also failed the run paged twice - ntfy plus a GitHub email - every two
  // hours for as long as one feed stayed broken (late October 2026).
  if (!delivered) {
    console.error('No delivery channel for this alert; the failed run remains the fallback notification.');
    process.exitCode = 1;
  } else {
    console.warn('Alert delivered to ntfy; leaving the run green so GitHub does not page a second time.');
  }
}

/**
 * GitHub renders this file on the run's summary page. Absent outside Actions,
 * and a failure to write it must never mask the alert itself.
 */
async function writeStepSummary(title, problems) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  const lines = [`## ${title}`, '', ...problems.map((p) => `- ${p}`), ''];
  try {
    await fsp.appendFile(summaryPath, `${lines.join('\n')}\n`, 'utf8');
  } catch (error) {
    console.warn(`could not write step summary: ${error.message}`);
  }
}

async function writeStepOutput(name, value) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  try {
    await fsp.appendFile(outputPath, `${name}=${value}\n`, 'utf8');
  } catch (error) {
    console.warn(`could not write step output: ${error.message}`);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { main, loadState, saveState };
