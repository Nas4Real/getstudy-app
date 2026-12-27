import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  evaluateOutageDegradation,
  simulateOpenArrivalBurst,
} from '../src/lib/ai/load-fairness.ts';
import {
  runScientificSandbox,
  validateScientificSandboxRequest,
} from '../src/lib/ai/scientific-tools.ts';

function hostHasPythonSympy() {
  try {
    const py = process.platform === 'win32' ? 'python' : 'python3';
    execFileSync(py, ['-E', '-s', '-B', '-c', 'import sympy'], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

test('T6.4 (F59): 20x open-arrival exam burst enforces noisy-neighbor caps, anti-starvation fairness & zero hidden dropped demand', () => {
  const arrivals = [];
  // 1 noisy neighbor floods 60 interactive requests in 30ms
  for (let i = 0; i < 60; i += 1) {
    arrivals.push({
      id: `noisy-${String(i).padStart(3, '0')}`,
      ownerId: 'noisy-student',
      workloadClass: 'interactive',
      arrivalMs: i * 0.5,
      serviceMs: 40,
    });
  }
  // 20 ordinary students arrive concurrently during the same burst (interactive + bulk)
  for (let i = 0; i < 20; i += 1) {
    arrivals.push({
      id: `good-int-${String(i).padStart(2, '0')}`,
      ownerId: `student-${i}`,
      workloadClass: 'interactive',
      arrivalMs: 5 + i,
      serviceMs: 25,
    });
  }
  for (let i = 0; i < 10; i += 1) {
    arrivals.push({
      id: `good-bulk-${String(i).padStart(2, '0')}`,
      ownerId: `bulk-student-${i}`,
      workloadClass: 'bulk',
      arrivalMs: 10 + i,
      serviceMs: 30,
    });
  }

  const metrics = simulateOpenArrivalBurst(arrivals, {
    maxConcurrentTotal: 8,
    maxConcurrentPerOwner: 2,
    maxQueueDepth: 64,
    interactiveBurstQuota: 4,
  });

  // Zero hidden dropped demand: offered === admitted + failed, and completed === admitted
  assert.equal(metrics.offered, 90);
  assert.equal(metrics.admitted + metrics.failed, metrics.offered);
  assert.equal(metrics.completed, metrics.admitted);

  // Noisy neighbor is capped at maxConcurrentPerOwner=2 and excess requests rejected
  assert.ok(metrics.maxObservedPerOwnerConcurrency <= 2);
  assert.ok(metrics.noisyNeighborRejectedCount >= 50, 'noisy neighbor burst must be shed without taking down peers');

  // Anti-starvation: ALL 10 bulk jobs complete alongside interactive peers!
  assert.equal(metrics.bulkCompleted, 10, 'bulk workload must never starve under interactive burst');
  assert.ok(metrics.interactiveCompleted >= 20, 'ordinary interactive students must complete cleanly');
  assert.ok(metrics.p95Ms >= metrics.p50Ms && metrics.p99Ms >= metrics.p95Ms);
});

test('T6.4 (F59): outage degradation playbook enforces zero overspend, exact/FTS fallback, inconclusive sandbox & live manual workspace', () => {
  const r429 = evaluateOutageDegradation('provider_429');
  assert.equal(r429.backupAllowed, false);
  assert.equal(r429.manualWorkspaceAvailable, true);

  const r503 = evaluateOutageDegradation('provider_503');
  assert.equal(r503.backupAllowed, true);
  assert.equal(r503.fakePassedPossible, false);

  const rUncertain = evaluateOutageDegradation('provider_uncertain');
  assert.equal(rUncertain.backupAllowed, false);
  assert.equal(rUncertain.uncertainHoldRetained, true);

  const rEmbed = evaluateOutageDegradation('embedding_outage');
  assert.equal(rEmbed.retrievalMode, 'exact_and_fts_only');
  assert.equal(rEmbed.manualWorkspaceAvailable, true);

  const rSandbox = evaluateOutageDegradation('sandbox_down');
  assert.equal(rSandbox.verificationOutcome, 'inconclusive');
  assert.equal(rSandbox.fakePassedPossible, false);

  const rLedger = evaluateOutageDegradation('ledger_unavailable');
  assert.equal(rLedger.paidInferenceAdmitted, false);
  assert.equal(rLedger.verificationOutcome, 'blocked');
  assert.equal(rLedger.manualWorkspaceAvailable, true);
});

test('T6.2 & T6.4 (S6-R1-F1): runScientificSandbox strips secrets, enforces timeouts, fails closed on outage & runs live SymPy/Docker when available', async (t) => {
  assert.equal(validateScientificSandboxRequest({ kind: 'symbolic_residual' }).ok, true);
  assert.equal(validateScientificSandboxRequest({ kind: 'shell_exec' }).ok, false);

  // 1. Stdlib-only Python stub (zero third-party deps -> runs cleanly on bare ubuntu-24.04 CI!)
  //    Proves secret stripping (OPENROUTER_API_KEY never leaked), receipt validation & timeout handling.
  const tmpDir = mkdtempSync(join(tmpdir(), 'getstudy-sci-stub-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const stubPath = join(tmpDir, 'stub_sandbox.py');
  writeFileSync(
    stubPath,
    [
      'import hashlib, json, os, sys, time',
      'req = json.loads(sys.stdin.read())',
      'if req.get("lhs") == "__sleep__":',
      '    time.sleep(2.0)',
      'leaked = "OPENROUTER_API_KEY" in os.environ or "SUPABASE_SERVICE_ROLE_KEY" in os.environ',
      'body = {"status": "failed" if leaked else "passed", "checkKind": req["kind"], "residualSummary": "leaked" if leaked else "clean_env", "toolVersions": {"stub": "1"}, "domainAssumptions": {}}',
      'digest = hashlib.sha256(json.dumps(body, sort_keys=True, separators=(",", ":")).encode()).hexdigest()',
      'print(json.dumps({**body, "durationMs": 1, "receiptDigest": digest}))',
    ].join('\n'),
    'utf8',
  );

  const prevSecret = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = 'sk-or-test-must-never-leak-to-sandbox';
  t.after(() => {
    if (prevSecret === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevSecret;
  });

  const stubOk = await runScientificSandbox(
    { kind: 'symbolic_residual', lhs: '1', rhs: '1' },
    { mode: 'local_python', scriptPath: stubPath, timeoutMs: 5000 },
  );
  assert.equal(stubOk.status, 'passed');
  assert.equal(stubOk.residualSummary, 'clean_env');
  assert.match(stubOk.receiptDigest ?? '', /^[0-9a-f]{64}$/);

  const stubTimeout = await runScientificSandbox(
    { kind: 'symbolic_residual', lhs: '__sleep__', rhs: '0' },
    { mode: 'local_python', scriptPath: stubPath, timeoutMs: 250 },
  );
  assert.equal(stubTimeout.status, 'timeout');
  assert.equal(stubTimeout.receiptDigest, null);

  // 2. Simulated sandbox outage (missing binary / missing Docker image) MUST return `inconclusive`, NEVER fake `passed`!
  // Explicit mode: 'local_python' required since Stage 4 (#11) switched default mode to 'docker'.
  const down = await runScientificSandbox(
    { kind: 'unit_dimensional_check', lhsUnit: 'kg*m/s**2', rhsUnit: 'N' },
    { mode: 'local_python', pythonBin: 'definitely-nonexistent-sandbox-binary-xyz' },
  );
  assert.equal(down.status, 'inconclusive');
  assert.equal(down.receiptDigest, null);

  const downDocker = await runScientificSandbox(
    { kind: 'unit_dimensional_check', lhsUnit: 'kg*m/s**2', rhsUnit: 'N' },
    { mode: 'docker', dockerImage: 'definitely-nonexistent-sandbox-image-xyz:never' },
  );
  assert.equal(downDocker.status, 'inconclusive');
  assert.equal(downDocker.receiptDigest, null);

  // 3. Real SymPy verification: runs in Docker mode when GETSTUDY_SANDBOX_DOCKER=1 (CI Docker step)
  //    or via local Python when SymPy is installed on the host.
  const useDocker = process.env.GETSTUDY_SANDBOX_DOCKER === '1';
  if (useDocker || hostHasPythonSympy()) {
    const modeOpts = useDocker ? { mode: 'docker', timeoutMs: 15_000 } : { mode: 'local_python', timeoutMs: 10_000 };
    const odeOk = await runScientificSandbox(
      {
        kind: 'ode_ic_check',
        independentVar: 't',
        solution: '2*cos(t) + 3*sin(t)',
        odeResidual: 'd2y + y',
        initialConditions: [
          { at: '0', value: '2', order: 0 },
          { at: '0', value: '3', order: 1 },
        ],
      },
      modeOpts,
    );
    assert.equal(odeOk.status, 'passed');
    assert.match(odeOk.receiptDigest ?? '', /^[0-9a-f]{64}$/);

    const rootFail = await runScientificSandbox(
      {
        kind: 'domain_roots_check',
        variable: 'x',
        lhs: 'sqrt(x + 2)',
        rhs: '-x',
        candidateRoots: ['2'],
        domainConstraints: [{ expr: 'x + 2', op: '>=', bound: '0' }],
      },
      modeOpts,
    );
    assert.equal(rootFail.status, 'failed');
  }
});
