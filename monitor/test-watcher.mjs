/**
 * Offline test of the passive detection + state machine + dispatch path.
 * Uses a synthetic log file and a stub submission script, so nothing is
 * submitted to the real portal and no real quota is involved.
 */
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, utimesSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const MONITOR = join(HERE, 'credit-watch.mjs');
const TMP = join(HERE, 'test-tmp');
const LOG_DIR = join(TMP, 'logs', '20261127-000000.000-test');
const STATE = join(TMP, 'state.json');
const LOCK = join(TMP, 'apply.lock');
const HEARTBEAT = join(TMP, 'watch.heartbeat');
const STUB = join(TMP, 'stub-apply.mjs');

rmSync(TMP, { recursive: true, force: true });
mkdirSync(LOG_DIR, { recursive: true });

// The stub mimics apply-pku.mjs: it marks the state as submitted and releases the lock.
// It also records the REMAINING_CREDITS it was handed, so the test can check
// that a balance of exactly 0 is passed on as 0 (and not replaced by a fallback).
writeFileSync(
  STUB,
  `import { spawnSync } from 'node:child_process';\n` +
    `import { unlinkSync, writeFileSync } from 'node:fs';\n` +
    `import { join, dirname } from 'node:path';\n` +
    `import { fileURLToPath } from 'node:url';\n` +
    `const here = dirname(fileURLToPath(import.meta.url));\n` +
    `writeFileSync(join(here, 'last-remaining.txt'), String(process.env.REMAINING_CREDITS ?? ''));\n` +
    `spawnSync(process.execPath, [join(here, '..', 'credit-watch.mjs'), '--mark', 'submitted', '--note', 'stub applied'], { stdio: 'inherit' });\n` +
    `try { unlinkSync(process.env.QODER_CREDIT_LOCK_FILE); } catch {}\n`,
  'utf8',
);

function writeSnapshot(remaining, expiresAt, cap = 2000, userType = 'teams') {
  const payload = {
    operation: 'account.getQuotaUsage',
    status: 200,
    qoderUsage: {
      userType,
      usageType: 'credits',
      expiresAt,
      isQuotaExceeded: false,
      userQuota: { total: 750, used: 750, remaining: 0, percentage: 1, unit: 'credits' },
      addOnQuota: 'missing',
      orgResourcePackage: {
        used: cap - remaining,
        remaining,
        percentage: 0.5,
        cap,
        available: true,
        unit: 'credits',
      },
      dedicatedResourcePackages: [],
    },
    enterpriseUsage: 'missing',
  };
  const line = `[${new Date().toISOString()}] [INFO] [main] [Auth] [AccountUsage] 用量响应摘要 ${JSON.stringify(payload)}`;
  writeFileSync(join(LOG_DIR, 'main.log'), `${line}\n`, 'utf8');
}

function runWatcher(extraArgs = [], extraEnv = {}) {
  const result = spawnSync(
    process.execPath,
    [MONITOR, '--once', ...extraArgs],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        QODER_CREDIT_LOG_DIR: join(TMP, 'logs'),
        QODER_CREDIT_STATE_FILE: STATE,
        QODER_CREDIT_LOCK_FILE: LOCK,
        QODER_CREDIT_HEARTBEAT_FILE: HEARTBEAT,
        QODER_CREDIT_WATCH_LOG_FILE: join(TMP, 'watch.log'),
        QODER_CREDIT_APPLY_LOG_FILE: join(TMP, 'apply.log'),
        QODER_CREDIT_APPLY_SCRIPT: STUB,
        // Hermetic: never read the real Qoder ledger, never notify the desktop.
        QODER_CREDIT_LEDGER: '0',
        QODER_CREDIT_ALERT_TOAST: '0',
        // The tests must not depend on Qoder Desktop actually running.
        QODER_CREDIT_GUARD: '0',
        ...extraEnv,
      },
    },
  );
  if (result.status !== 0) {
    console.log('--- watcher stdout ---\n' + result.stdout + '\n--- watcher stderr ---\n' + result.stderr);
  }
  return result;
}

/** Run the scheduled entry point (--tick) with a specific guard setting. */
function runTick(env = {}, extraArgs = []) {
  const result = spawnSync(process.execPath, [MONITOR, '--tick', ...extraArgs], {
    encoding: 'utf8',
    env: {
      ...process.env,
      QODER_CREDIT_LOG_DIR: join(TMP, 'logs'),
      QODER_CREDIT_STATE_FILE: STATE,
      QODER_CREDIT_LOCK_FILE: LOCK,
      QODER_CREDIT_HEARTBEAT_FILE: HEARTBEAT,
      QODER_CREDIT_WATCH_LOG_FILE: join(TMP, 'watch.log'),
      QODER_CREDIT_APPLY_LOG_FILE: join(TMP, 'apply.log'),
      QODER_CREDIT_APPLY_SCRIPT: STUB,
      QODER_CREDIT_LEDGER: '0',
      QODER_CREDIT_ALERT_TOAST: '0',
      ...env,
    },
  });
  if (result.status !== 0) {
    console.log('--- tick stdout ---\n' + result.stdout + '\n--- tick stderr ---\n' + result.stderr);
  }
  return result;
}

function resetState() {
  spawnSync(process.execPath, [MONITOR, '--reset'], {
    env: {
      ...process.env,
      QODER_CREDIT_STATE_FILE: STATE,
      QODER_CREDIT_LOCK_FILE: LOCK,
      QODER_CREDIT_HEARTBEAT_FILE: HEARTBEAT,
    },
    encoding: 'utf8',
  });
}

function state() {
  return JSON.parse(readFileSync(STATE, 'utf8'));
}

/** Overwrite a few fields of the state file (to age a timestamp, for example). */
function patchState(patch) {
  const next = { ...state(), ...patch };
  writeFileSync(STATE, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

/** Wait until the stub submission script has advanced the state. */
async function waitForStage(target, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const current = state().stage;
    if (current === target) return current;
    if (Date.now() >= deadline) return current;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

const failures = [];
function check(name, condition, detail) {
  if (condition) {
    console.log(`PASS  ${name}`);
  } else {
    console.log(`FAIL  ${name} ${detail ?? ''}`);
    failures.push(name);
  }
}

// 1) healthy balance -> idle, no dispatch
writeSnapshot(900, 1796054400000);
runWatcher();
check('healthy balance stays idle', state().stage === 'idle', JSON.stringify(state()));
check('healthy balance not dispatched', !existsSync(LOCK));

// 1b) the threshold is inclusive: exactly 250 credits still applies
resetState();
writeSnapshot(250, 1796054400000);
runWatcher();
check('balance equal to threshold dispatches', Boolean(state().dispatchedAt), JSON.stringify(state()));
await waitForStage('submitted');
check('balance equal to threshold reaches submitted', state().stage === 'submitted', JSON.stringify(state()));

// 1c) one credit above the threshold is healthy again
resetState();
writeSnapshot(251, 1796054400000);
runWatcher();
check('balance above threshold stays idle', state().stage === 'idle', JSON.stringify(state()));
check('balance above threshold does not dispatch', !state().dispatchedAt, JSON.stringify(state()));

// 2) balance below threshold -> triggered + dispatched exactly once
writeSnapshot(120, 1796054400000);
runWatcher();
check('low balance triggers', ['triggered', 'dispatched'].includes(state().stage), JSON.stringify(state()));
check('dispatch recorded', Boolean(state().dispatchedAt), JSON.stringify(state()));
check('effective remaining computed', state().effectiveRemaining === 120, JSON.stringify(state()));
const firstDispatch = state().dispatchedAt;

// the stub marks the state as submitted
await waitForStage('submitted');
check('state after stub', state().stage === 'submitted', JSON.stringify(state()));
check('dispatch bookkeeping survives the stub', state().dispatchedAt === firstDispatch, JSON.stringify(state()));

// 3) same cycle -> no second dispatch
writeSnapshot(100, 1796054400000);
runWatcher();
check('same cycle does not resubmit', state().stage === 'submitted', JSON.stringify(state()));
check('same cycle keeps one dispatch', state().dispatchedAt === firstDispatch, JSON.stringify(state()));

// 4) new cycle -> state machine resets and can trigger again
writeSnapshot(100, 1798214400000);
runWatcher();
check('new cycle dispatches again', Boolean(state().dispatchedAt) && state().dispatchedAt !== firstDispatch, JSON.stringify(state()));
check('cycle key updated', state().cycleKey === '1798214400000', JSON.stringify(state()));
await waitForStage('submitted');
check('new cycle reaches submitted', state().stage === 'submitted', JSON.stringify(state()));

// 5) stale snapshot must not trigger
writeSnapshot(100, 1798214400000);
const staleLog = join(LOG_DIR, 'main.log');
const content = readFileSync(staleLog, 'utf8');
// NOTE: in JS `[^]]` is NOT "not ]" - the escaped form `[^\]]` is required.
const staleContent = content.replace(/\[\d{4}-\d{2}-\d{2}T[^\]]+\]/, '[2020-01-01T00:00:00.000Z]');
check('stale timestamp rewritten', staleContent.includes('2020-01-01'), staleContent.slice(0, 80));
writeFileSync(staleLog, staleContent, 'utf8');
resetState();
runWatcher();
check('stale snapshot does not trigger', state().stage === 'idle', JSON.stringify(state()));
check('stale snapshot noted', String(state().note).includes('stale'), JSON.stringify(state()));
check('stale snapshot not dispatched', !state().dispatchedAt && !existsSync(LOCK), JSON.stringify(state()));

// 6) dry run never dispatches
writeSnapshot(100, 1798214400000);
resetState();
runWatcher(['--dry-run']);
check('dry run does not dispatch', state().stage === 'triggered', JSON.stringify(state()));
check('dry run records no dispatch', !state().dispatchedAt, JSON.stringify(state()));
check('dry run leaves no lock', !existsSync(LOCK));

// 7) the scheduled tick only monitors while Qoder Desktop is running
resetState();
writeSnapshot(100, 1798214400000);
const tickClosed = runTick({
  QODER_CREDIT_GUARD: '1',
  QODER_CREDIT_GUARD_PROCESSES: 'this-process-does-not-exist-9d1f.exe',
});
check('tick with qoder closed does not trigger', state().stage === 'idle', JSON.stringify(state()));
check('tick with qoder closed does not dispatch', !state().dispatchedAt, JSON.stringify(state()));
check('tick with qoder closed exits cleanly', tickClosed.status === 0, String(tickClosed.status));
const beatClosed = existsSync(HEARTBEAT) ? JSON.parse(readFileSync(HEARTBEAT, 'utf8')) : null;
check('heartbeat records qoder closed', beatClosed && beatClosed.qoderRunning === false, JSON.stringify(beatClosed));

// 8) with the guard open (qoder running) the very same tick does trigger
resetState();
writeSnapshot(100, 1798214400000);
const tickOpen = runTick({ QODER_CREDIT_GUARD: '1', QODER_CREDIT_GUARD_PROCESSES: 'explorer.exe' });
check('tick with qoder running triggers', ['triggered', 'dispatched'].includes(state().stage), JSON.stringify(state()));
check('tick with qoder running dispatches', Boolean(state().dispatchedAt), JSON.stringify(state()));
const beatOpen = existsSync(HEARTBEAT) ? JSON.parse(readFileSync(HEARTBEAT, 'utf8')) : null;
check('heartbeat records qoder running', beatOpen && beatOpen.qoderRunning === true, JSON.stringify(beatOpen));
await waitForStage('submitted');
check('tick dispatch reaches submitted', state().stage === 'submitted', JSON.stringify(state()));

// 9) an exhausted balance of exactly 0 must reach the submission script as 0,
//    not as a fallback value - the reason text on the portal depends on it.
resetState();
writeSnapshot(0, 1798214400000);
runWatcher();
await waitForStage('submitted');
const handedOver = existsSync(join(TMP, 'last-remaining.txt'))
  ? readFileSync(join(TMP, 'last-remaining.txt'), 'utf8').trim()
  : null;
check('exhausted balance is handed over as 0', handedOver === '0', String(handedOver));
check('exhausted balance triggers', state().stage === 'submitted', JSON.stringify(state()));

// 10) there is no "one application per quota cycle" rule. A submitted state only
//     suppresses a second application while the previous one is fresh and no new
//     credits have been granted: within the cooldown it must not resubmit.
const afterExhausted = state().dispatchedAt;
writeSnapshot(100, 1798214400000, 2000);
runWatcher();
check('within cooldown no second application', state().dispatchedAt === afterExhausted, JSON.stringify(state()));
check('within cooldown stays submitted', state().stage === 'submitted', JSON.stringify(state()));

// 11) once the cooldown has passed (grant assumed lost/rejected) a fresh
//     application is allowed even though the balance never recovered.
patchState({ appliedAt: new Date(Date.now() - 7 * 3600 * 1000).toISOString() });
writeSnapshot(100, 1798214400000, 2000);
runWatcher();
check('after cooldown a fresh application dispatches', Boolean(state().dispatchedAt) && state().dispatchedAt !== afterExhausted, JSON.stringify(state()));
await waitForStage('submitted');
const afterCooldown = state().dispatchedAt;

// 12) as soon as the granted credits bring the balance back above the threshold,
//     the machine re-arms to idle - the next shortage must apply again.
writeSnapshot(900, 1798214400000, 2000);
runWatcher();
check('credits replenished re-arms to idle', state().stage === 'idle', JSON.stringify(state()));
check('re-arm keeps the last application on record', Boolean(state().appliedAt), JSON.stringify(state()));

// 13) the re-armed machine triggers a new application on the next dip.
writeSnapshot(120, 1798214400000, 2000);
runWatcher();
check('next dip after re-arm dispatches', Boolean(state().dispatchedAt) && state().dispatchedAt !== afterCooldown, JSON.stringify(state()));
await waitForStage('submitted');
const afterRearm = state().dispatchedAt;

// 14) a grant can also land while the balance is still below the threshold: the
//     cap grows, which proves new credits arrived, so another application is
//     allowed immediately - again without any monthly limit.
check('dispatch recorded the grant level', state().appliedCap === 2000, JSON.stringify(state()));
writeSnapshot(80, 1798214400000, 4000);
runWatcher();
check('grown cap allows another application', Boolean(state().dispatchedAt) && state().dispatchedAt !== afterRearm, JSON.stringify(state()));
check('appliedCap follows the grant level', state().appliedCap === 4000, JSON.stringify(state()));
await waitForStage('submitted');
check('grant-triggered application reaches submitted', state().stage === 'submitted', JSON.stringify(state()));

// 15) the offline suite must never write into the production logs.
const watchLogPath = join(TMP, 'watch.log');
check('watch log kept inside the test dir', existsSync(watchLogPath), watchLogPath);

// 16) --burst looks at the same healthy balance several times in one wake-up,
//     but only the first look is logged; identical repeats stay quiet.
resetState();
writeSnapshot(900, 1798214400000, 2000);
writeFileSync(watchLogPath, '', 'utf8');
const burstHealthy = runTick(
  {
    QODER_CREDIT_GUARD: '1',
    QODER_CREDIT_GUARD_PROCESSES: 'explorer.exe',
    QODER_CREDIT_BURST_INTERVAL_MS: '300',
    QODER_CREDIT_BURST_DURATION_MS: '4000',
  },
  ['--burst'],
);
const burstLog = readFileSync(watchLogPath, 'utf8');
const burstChecks = Number((burstLog.match(/\((\d+) checks in this burst\)/) ?? [])[1] ?? 0);
check('burst polls several times', burstChecks >= 3, burstLog.slice(-300));
const idleLines = (burstLog.match(/> threshold 250 - idle/g) ?? []).length;
check('burst logs an unchanged balance once', idleLines === 1, String(idleLines));
check('burst with a healthy balance stays idle', state().stage === 'idle', JSON.stringify(state()));
check('burst with a healthy balance does not dispatch', !state().dispatchedAt, JSON.stringify(state()));
check('burst exits cleanly', burstHealthy.status === 0, String(burstHealthy.status));

// 17) a burst sees a low balance and dispatches from inside the loop.
resetState();
writeSnapshot(90, 1798214400000, 2000);
const burstLow = runTick(
  {
    QODER_CREDIT_GUARD: '1',
    QODER_CREDIT_GUARD_PROCESSES: 'explorer.exe',
    QODER_CREDIT_BURST_INTERVAL_MS: '300',
    QODER_CREDIT_BURST_DURATION_MS: '1600',
  },
  ['--burst'],
);
check('burst dispatches on a low balance', Boolean(state().dispatchedAt), JSON.stringify(state()));
await waitForStage('submitted');
check('burst dispatch reaches submitted', state().stage === 'submitted', JSON.stringify(state()));
check('burst low balance exits cleanly', burstLow.status === 0, String(burstLow.status));

// 18) a burst with Qoder closed stops at the first check instead of idling
//     through its whole duration.
resetState();
writeSnapshot(90, 1798214400000, 2000);
const closedStart = Date.now();
const burstClosed = runTick(
  {
    QODER_CREDIT_GUARD: '1',
    QODER_CREDIT_GUARD_PROCESSES: 'this-process-does-not-exist-9d1f.exe',
    QODER_CREDIT_BURST_INTERVAL_MS: '300',
    QODER_CREDIT_BURST_DURATION_MS: '5000',
  },
  ['--burst'],
);
const closedElapsed = Date.now() - closedStart;
check('burst with qoder closed exits immediately', closedElapsed < 3000, `${closedElapsed} ms`);
check('burst with qoder closed does not dispatch', !state().dispatchedAt, JSON.stringify(state()));
check('burst with qoder closed exits cleanly', burstClosed.status === 0, String(burstClosed.status));

// 19) a personal login must never apply, no matter how low the balance is.
resetState();
writeSnapshot(90, 1798214400000, 2000, 'personal_professional');
runWatcher();
check('personal login does not dispatch', !state().dispatchedAt, JSON.stringify(state()));
check('personal login noted', String(state().note).includes('login state'), JSON.stringify(state()));
check('personal login recorded in the state', state().userType === 'personal_professional', JSON.stringify(state()));

// 19b) ... and the very same shortage applies again once the team login is back.
writeSnapshot(90, 1798214400000, 2000, 'teams');
runWatcher();
check('team login applies after a personal login', Boolean(state().dispatchedAt), JSON.stringify(state()));
await waitForStage('submitted');
check('team login application reaches submitted', state().stage === 'submitted', JSON.stringify(state()));

// 20) the monthly ceiling is reached as soon as another full 2000-credit grant
//     would not fit. 19250 is above 18000, so the last full group is already
//     impossible for the rest of this cycle.
resetState();
writeSnapshot(90, 1798214400000, 19250, 'teams');
runWatcher();
check('monthly grant limit stops the application', !state().dispatchedAt, JSON.stringify(state()));
check('monthly grant limit noted', String(state().note).includes('monthly grant limit'), JSON.stringify(state()));
check('monthly grant limit recorded in the state', state().capSignal === 19250, JSON.stringify(state()));

// 20b) at exactly 18000 one last 2000 group still fits (18000 + 2000 = 20000).
resetState();
writeSnapshot(90, 1798214400000, 18000, 'teams');
runWatcher();
check('the last full grant at 18000 still dispatches', Boolean(state().dispatchedAt), JSON.stringify(state()));
await waitForStage('submitted');
check('the 18000 application reaches submitted', state().stage === 'submitted', JSON.stringify(state()));
check('dispatch records the 18000 cap level', state().appliedCap === 18000, JSON.stringify(state()));

// 20c) and the hard ceiling itself still blocks.
resetState();
writeSnapshot(90, 1798214400000, 20000, 'teams');
runWatcher();
check('the hard monthly cap stops the application', !state().dispatchedAt, JSON.stringify(state()));
check('the hard monthly cap is noted', String(state().note).includes('monthly grant limit'), JSON.stringify(state()));

// 20d) once the monthly ceiling is full, even a healthy balance stops the
//      current burst after its first check instead of polling pointlessly.
resetState();
writeSnapshot(900, 1798214400000, 19250, 'teams');
writeFileSync(watchLogPath, '', 'utf8');
const burstFull = runTick(
  {
    QODER_CREDIT_GUARD: '1',
    QODER_CREDIT_GUARD_PROCESSES: 'explorer.exe',
    QODER_CREDIT_BURST_INTERVAL_MS: '300',
    QODER_CREDIT_BURST_DURATION_MS: '5000',
  },
  ['--burst'],
);
const fullBurstLog = readFileSync(watchLogPath, 'utf8');
check('full-month burst exits after one check', !fullBurstLog.includes('checks in this burst'), fullBurstLog.slice(-300));
check('full-month burst does not dispatch', !state().dispatchedAt, JSON.stringify(state()));
check('full-month burst exits cleanly', burstFull.status === 0, String(burstFull.status));

// 21) a trigger that has not been dispatched is demoted when the login turns
//     personal before the submission starts.
resetState();
writeSnapshot(90, 1798214400000, 2000, 'teams');
patchState({ stage: 'triggered', triggeredAt: new Date().toISOString(), note: 'threshold reached' });
writeSnapshot(90, 1798214400000, 2000, 'personal_standard');
runWatcher();
check('a pending trigger is demoted for a personal login', state().stage === 'idle', JSON.stringify(state()));
check('a demoted trigger does not dispatch', !state().dispatchedAt, JSON.stringify(state()));

// ---------------------------------------------------------------------------
// Blind-spot alerting (Qoder 0.6+ writes the usage line on demand, not per turn)
// ---------------------------------------------------------------------------
const { DatabaseSync } = await import('node:sqlite');

/** Build a synthetic stand-in for Qoder's own per-turn credit ledger. */
function makeLedger(rows) {
  const file = join(TMP, 'ledger.sqlite');
  rmSync(file, { force: true });
  const db = new DatabaseSync(file);
  db.exec(`create table chat_session_messages (
    session_id text, turn_id text, role text, created_at integer, turn_credits real
  )`);
  const insert = db.prepare(
    'insert into chat_session_messages (session_id, turn_id, role, created_at, turn_credits) values (?,?,?,?,?)',
  );
  rows.forEach((row, i) => insert.run('s', `t${i}`, 'assistant', row.at, row.credits));
  db.close();
  return file;
}

/** The newest snapshot line, with a chosen log timestamp. */
function writeSnapshotAt(remaining, isoTs, expiresAt = 1798214400000, cap = 2000) {
  writeSnapshot(remaining, expiresAt, cap);
  const log = join(LOG_DIR, 'main.log');
  const rewritten = readFileSync(log, 'utf8').replace(/^\[[^\]]+\]/, `[${isoTs}]`);
  writeFileSync(log, rewritten, 'utf8');
  return rewritten;
}

const ledgerEnv = (file) => ({
  QODER_CREDIT_LEDGER: '1',
  QODER_CREDIT_LEDGER_DB: file,
  QODER_CREDIT_MAX_SNAPSHOT_AGE_HOURS: '1',
});

// 22) an old baseline plus real local consumption is a blind spot: alert, never apply.
resetState();
const spentAt = Date.now() - 5 * 60 * 1000;
const ledger22 = makeLedger([
  { at: spentAt, credits: 120 },
  { at: spentAt, credits: 60 },
  { at: spentAt, credits: 20 },
]);
writeSnapshotAt(900, new Date(Date.now() - 180 * 60 * 1000).toISOString());
const alert22 = join(TMP, 'alert22.log');
runWatcher(['--log-file', alert22], ledgerEnv(ledger22));
check('blind spot does not dispatch', !state().dispatchedAt && !existsSync(LOCK), JSON.stringify(state()));
check('blind spot stays idle', state().stage === 'idle', JSON.stringify(state()));
check('blind spot raises an alert', state().alert && state().alert.kind === 'blind-spot', JSON.stringify(state().alert));
check('blind spot alert counts the ledger', state().alert && state().alert.spent === 200 && state().alert.turns === 3, JSON.stringify(state().alert));
check('blind spot alert estimates the balance', state().alert && state().alert.estimate === 700, JSON.stringify(state().alert));
check('blind spot alert is logged', readFileSync(alert22, 'utf8').includes('ALERT[blind-spot]'), readFileSync(alert22, 'utf8').slice(-240));

// 23) an old baseline with nothing consumed is not a blind spot: no nagging.
resetState();
const ledger23 = makeLedger([]);
writeSnapshotAt(900, new Date(Date.now() - 180 * 60 * 1000).toISOString());
runWatcher([], ledgerEnv(ledger23));
check('idle stale baseline raises no alert', !state().alert, JSON.stringify(state().alert));
check('idle stale baseline still does not dispatch', !state().dispatchedAt, JSON.stringify(state()));

// 24) the ledger must never drive a trigger on its own: a fresh baseline wins.
resetState();
writeSnapshot(900, 1798214400000);
const ledger24 = makeLedger([{ at: Date.now() - 60000, credits: 800 }]);
writeFileSync(watchLogPath, '', 'utf8');
runWatcher([], ledgerEnv(ledger24));
check('fresh baseline ignores ledger spend', state().stage === 'idle', JSON.stringify(state()));
check('fresh baseline does not dispatch', !state().dispatchedAt, JSON.stringify(state()));
check('fresh baseline clears the alert', !state().alert, JSON.stringify(state().alert));

// 25) the alert is throttled per kind, so a burst cannot spam the desktop.
resetState();
patchState({ snapshotAt: null, lastAlertAt: null, lastAlertKind: null, alert: null });
writeSnapshotAt(900, new Date(Date.now() - 180 * 60 * 1000).toISOString());
const alert25a = join(TMP, 'alert25a.log');
const alert25b = join(TMP, 'alert25b.log');
runWatcher(['--log-file', alert25a], ledgerEnv(ledger22));
runWatcher(['--log-file', alert25b], ledgerEnv(ledger22));
const alertLines = (readFileSync(alert25a, 'utf8').match(/ALERT\[blind-spot\]/g) ?? []).length
  + (readFileSync(alert25b, 'utf8').match(/ALERT\[blind-spot\]/g) ?? []).length;
check('repeated blind spot alerts only once', alertLines === 1, `count=${alertLines}`);
resetState();
patchState({ lastAlertAt: new Date().toISOString(), lastAlertKind: 'blind-spot', snapshotAt: null, alert: null });
runWatcher([], ledgerEnv(ledger22));
check('throttled alert keeps the state record', state().alert && state().alert.kind === 'blind-spot', JSON.stringify(state().alert));

// 26) no snapshot in the current session, but a recent one in an older log dir:
//     the baseline is recovered instead of declaring the monitor blind.
resetState();
rmSync(join(TMP, 'logs'), { recursive: true, force: true });
const olderDir = join(TMP, 'logs', 'aaa-older-session');
const newestDir = join(TMP, 'logs', 'zzz-newest-session');
mkdirSync(olderDir, { recursive: true });
mkdirSync(newestDir, { recursive: true });
mkdirSync(LOG_DIR, { recursive: true });
writeSnapshot(100, 1798214400000);
renameSync(join(LOG_DIR, 'main.log'), join(olderDir, 'main.log'));
writeFileSync(join(newestDir, 'main.log'), '[now] [INFO] [main] unrelated line\n', 'utf8');
const stamp = Date.now();
utimesSync(join(olderDir, 'main.log'), new Date(stamp - 60000), new Date(stamp - 60000));
utimesSync(join(newestDir, 'main.log'), new Date(stamp), new Date(stamp));
runWatcher();
check('baseline recovered from an older session log', state().stage !== 'idle', JSON.stringify(state()));
check('recovered baseline dispatches', Boolean(state().dispatchedAt), JSON.stringify(state()));

// 27) no baseline at all while credits are being spent: say so instead of idling.
resetState();
patchState({ snapshotAt: null, lastAlertAt: null, lastAlertKind: null, alert: null });
writeFileSync(join(olderDir, 'main.log'), '[now] [INFO] [main] unrelated line\n', 'utf8');
utimesSync(join(olderDir, 'main.log'), new Date(stamp), new Date(stamp));
const ledger27 = makeLedger([{ at: Date.now() - 30000, credits: 90 }]);
const alert27 = join(TMP, 'alert27.log');
const noBase = runWatcher(['--log-file', alert27], ledgerEnv(ledger27));
check('missing baseline is reported blind', /"blind": true/.test(noBase.stdout), noBase.stdout.slice(-320));
check('missing baseline never dispatches', !state().dispatchedAt, JSON.stringify(state()));
check('missing baseline alerts while spending', state().alert && state().alert.kind === 'no-baseline', JSON.stringify(state().alert));
check('missing baseline alert is logged', readFileSync(alert27, 'utf8').includes('ALERT[no-baseline]'), readFileSync(alert27, 'utf8').slice(-240));

// 28) no baseline and no consumption either: log the gap, do not nag.
resetState();
patchState({ snapshotAt: null, lastAlertAt: null, lastAlertKind: null, alert: null });
runWatcher([], ledgerEnv(makeLedger([])));
check('quiet gap raises no alert', !state().alert, JSON.stringify(state().alert));
check('quiet gap still reports blind', !state().dispatchedAt, JSON.stringify(state()));

if (!process.env.KEEP_TMP) rmSync(TMP, { recursive: true, force: true });
console.log(failures.length === 0 ? '\nALL TESTS PASSED' : `\nFAILED: ${failures.join(', ')}`);
process.exit(failures.length === 0 ? 0 : 1);
