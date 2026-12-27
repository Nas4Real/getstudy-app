/**
 * GetStudy AI V8.3 — Typed Supervisor Client Seam for the Isolated Scientific Sandbox
 * (Sprint 6 T6.2 / F28, F53, §09.1).
 *
 * Server-only module (never imported by client components).
 * Security contract:
 *   - Validates every request before spawning any subprocess/container.
 *   - Passes ZERO secrets/DB/API env vars to the sandbox (`env: {}` or explicit OS minimal path).
 *   - Supports isolated Docker execution (`--network none --read-only --cap-drop ALL
 *     --pids-limit 64 --memory 256m --user 65534:65534`) or restricted local Python (`-E -s -B`).
 *   - Fail-closed: on timeout, container/process unavailability, or malformed stdout, ALWAYS
 *     returns `status: 'inconclusive'` or `'timeout'` — NEVER fake `'passed'`.
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export type ScientificSandboxKind =
  | 'symbolic_residual'
  | 'ode_ic_check'
  | 'domain_roots_check'
  | 'unit_dimensional_check'
  | 'numerical_tolerance_check';

export type ScientificCheckStatus = 'passed' | 'failed' | 'inconclusive' | 'timeout' | 'unsupported';

export interface ScientificSandboxRequest {
  readonly kind: ScientificSandboxKind;
  readonly [key: string]: unknown;
}

export interface ScientificSandboxReceipt {
  readonly status: ScientificCheckStatus;
  readonly checkKind: string;
  readonly residualSummary: string;
  readonly toolVersions: Readonly<Record<string, string | null>>;
  readonly domainAssumptions: Readonly<Record<string, unknown>>;
  readonly durationMs: number;
  readonly receiptDigest: string | null;
}

export interface RunScientificSandboxOptions {
  readonly mode?: 'docker' | 'local_python';
  readonly dockerImage?: string;
  readonly pythonBin?: string;
  readonly scriptPath?: string;
  readonly timeoutMs?: number;
}

const VALID_KINDS = new Set<string>([
  'symbolic_residual',
  'ode_ic_check',
  'domain_roots_check',
  'unit_dimensional_check',
  'numerical_tolerance_check',
]);

const VALID_STATUSES = new Set<string>(['passed', 'failed', 'inconclusive', 'timeout', 'unsupported']);
const MAX_REQUEST_BYTES = 65_536;
const MAX_RESPONSE_BYTES = 32_768;

function pickAllowedEnv(allowUpper: ReadonlySet<string>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && allowUpper.has(k.toUpperCase())) {
      out[k] = v;
    }
  }
  return out;
}

const DOCKER_ALLOW_ENV = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'HOME', 'USERPROFILE']);
const LOCAL_PYTHON_ALLOW_ENV = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'TMP', 'TEMP']);

export function validateScientificSandboxRequest(req: unknown): { readonly ok: boolean; readonly reason: string | null } {
  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    return { ok: false, reason: 'invalid_request_object' };
  }
  const kind = (req as Record<string, unknown>).kind;
  if (typeof kind !== 'string' || !VALID_KINDS.has(kind)) {
    return { ok: false, reason: 'unsupported_kind' };
  }
  const encoded = Buffer.byteLength(JSON.stringify(req), 'utf8');
  if (encoded > MAX_REQUEST_BYTES) {
    return { ok: false, reason: 'request_too_large' };
  }
  return { ok: true, reason: null };
}

function makeUnavailableReceipt(
  status: 'inconclusive' | 'timeout' | 'unsupported',
  checkKind: string,
  reason: string,
  startedMs: number,
): ScientificSandboxReceipt {
  return {
    status,
    checkKind,
    residualSummary: reason.slice(0, 240),
    toolVersions: {},
    domainAssumptions: {},
    durationMs: Math.max(0, Math.round(performance.now() - startedMs)),
    receiptDigest: null,
  };
}

const DOCKER_SANDBOX_LABEL = 'getstudy.sandbox=scientific';

/**
 * Pure helper selecting container IDs from `docker inspect --format '{{.Id}} {{.State.Running}} {{.State.StartedAt}}'`
 * that are either stopped/exited OR have been running for at least `maxAgeMs` milliseconds.
 */
export function selectStaleOrphanContainerIds(
  inspectStdout: string,
  nowMs: number,
  maxAgeMs: number,
): string[] {
  const stale: string[] = [];
  for (const line of inspectStdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const [cid, runningStr, startedAt] = parts;
    if (!/^[0-9a-f]{12,64}$/i.test(cid)) continue;
    const running = runningStr === 'true';
    const startedMs = Date.parse(startedAt);
    if (!running || !Number.isFinite(startedMs) || nowMs - startedMs >= maxAgeMs) {
      stale.push(cid);
    }
  }
  return stale;
}

/**
 * Best-effort orphan container reaper for crashed Node parent processes (F-05f2f204a1).
 * Never throws; kills and removes any `getstudy.sandbox=scientific` container that has
 * exited/stopped OR has been running longer than `maxAgeSeconds` (default 30s > MAX_TIMEOUT_MS).
 */
export function reapOrphanScientificSandboxContainers(
  env: Record<string, string | undefined> = pickAllowedEnv(DOCKER_ALLOW_ENV),
  options: { readonly maxAgeSeconds?: number } = {},
): void {
  const maxAgeMs = Math.max(0, options.maxAgeSeconds ?? 30) * 1000;
  try {
    const lister = spawn(
      'docker',
      ['ps', '-aq', '--filter', `label=${DOCKER_SANDBOX_LABEL}`],
      { env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    );
    const out: Buffer[] = [];
    lister.stdout?.on('data', (c: Buffer) => out.push(c));
    lister.on('error', () => {});
    lister.on('close', (code) => {
      if (code !== 0) return;
      const ids = Buffer.concat(out)
        .toString('utf8')
        .split(/\s+/)
        .map((s) => s.trim())
        .filter((s) => /^[0-9a-f]{12,64}$/i.test(s));
      if (ids.length === 0) return;

      const removeIds = (targetIds: string[]) => {
        if (targetIds.length === 0) return;
        const rm = spawn('docker', ['rm', '-f', ...targetIds], {
          env: env as NodeJS.ProcessEnv,
          stdio: 'ignore',
          windowsHide: true,
        });
        rm.on('error', () => {});
        rm.unref();
      };

      if (maxAgeMs === 0) {
        removeIds(ids);
        return;
      }

      const inspector = spawn(
        'docker',
        ['inspect', '--format', '{{.Id}} {{.State.Running}} {{.State.StartedAt}}', ...ids],
        { env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
      );
      const inspOut: Buffer[] = [];
      inspector.stdout?.on('data', (c: Buffer) => inspOut.push(c));
      inspector.on('error', () => {});
      inspector.on('close', (inspCode) => {
        // Note (SEC-V2-OPT1-01): `docker inspect ...ids` returns exit code 1 if one sibling
        // auto-removed (`--rm`) mid-call while still emitting valid lines for the remaining IDs.
        const raw = Buffer.concat(inspOut).toString('utf8');
        if (inspCode !== 0 && !raw.trim()) return;
        const stale = selectStaleOrphanContainerIds(
          raw,
          Date.now(),
          maxAgeMs,
        );
        removeIds(stale);
      });
      inspector.unref();
    });
    lister.unref();
  } catch {
    // Best-effort cleanup only
  }
}

/**
 * Invokes the isolated scientific sandbox with strict timeout and stripped environment.
 * Defaults to isolated Docker execution (#11) and rejects `local_python` in production/Vercel.
 * Never throws on sandbox outage/timeout — always fails closed to `inconclusive` or `timeout`.
 */
export async function runScientificSandbox(
  request: ScientificSandboxRequest,
  options: RunScientificSandboxOptions = {},
): Promise<ScientificSandboxReceipt> {
  const startedMs = performance.now();
  const check = validateScientificSandboxRequest(request);
  if (!check.ok) {
    return makeUnavailableReceipt('unsupported', String(request?.kind ?? 'unknown'), check.reason ?? 'invalid', startedMs);
  }

  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs >= 100 && options.timeoutMs <= 30_000
      ? options.timeoutMs
      : 10_000;
  // Security v2 (#11): default to isolated Docker container; forbid unisolated local_python in prod/Vercel.
  const mode = options.mode ?? 'docker';
  if (mode === 'local_python' && (process.env.VERCEL === '1' || process.env.NODE_ENV === 'production')) {
    return makeUnavailableReceipt(
      'inconclusive',
      request.kind,
      'local_python_forbidden_in_production',
      startedMs,
    );
  }

  let cmd: string;
  let args: string[];
  let env: Record<string, string | undefined>;
  let dockerContainerName: string | null = null;
  let isolatedDockerConfigDir: string | null = null;

  if (mode === 'docker') {
    const image = options.dockerImage ?? 'getstudy-sci-sandbox';
    dockerContainerName = `getstudy-sci-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    try {
      isolatedDockerConfigDir = mkdtempSync(join(tmpdir(), 'getstudy-sci-dcfg-'));
    } catch {
      return makeUnavailableReceipt('inconclusive', request.kind, 'docker_config_dir_failed', startedMs);
    }
    cmd = 'docker';
    args = [
      'run',
      '--pull=never',
      '--rm',
      '-i',
      '--name', dockerContainerName,
      '--label', DOCKER_SANDBOX_LABEL,
      '--log-driver=none',
      '--network', 'none',
      '--read-only',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--pids-limit', '32',
      '--memory', '256m',
      '--memory-swap', '256m',
      '--cpus', '1',
      '--user', '65534:65534',
      image,
    ];
    // Preserve only minimal Docker CLI transport env + empty DOCKER_CONFIG (blocks operator proxy injection; F-05f2f204a1).
    env = { ...pickAllowedEnv(DOCKER_ALLOW_ENV), DOCKER_CONFIG: isolatedDockerConfigDir };
  } else {
    cmd = options.pythonBin ?? (process.platform === 'win32' ? 'python' : 'python3');
    args = ['-E', '-s', '-B', options.scriptPath ?? resolve(process.cwd(), 'scripts', 'scientific_sandbox.py')];
    env = pickAllowedEnv(LOCAL_PYTHON_ALLOW_ENV);
  }

  const cleanupTempDockerConfig = () => {
    if (!isolatedDockerConfigDir) return;
    const dir = isolatedDockerConfigDir;
    isolatedDockerConfigDir = null;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  };

  const forceRemoveContainer = () => {
    if (!dockerContainerName) {
      cleanupTempDockerConfig();
      return;
    }
    const name = dockerContainerName;
    dockerContainerName = null;
    try {
      const cleanup = spawn('docker', ['rm', '-f', name], {
        env: env as NodeJS.ProcessEnv,
        stdio: 'ignore',
        windowsHide: true,
      });
      let cleaned = false;
      const done = () => {
        if (cleaned) return;
        cleaned = true;
        cleanupTempDockerConfig();
      };
      cleanup.on('error', done);
      cleanup.on('close', done);
      setTimeout(done, 5_000).unref();
      cleanup.unref();
    } catch {
      cleanupTempDockerConfig();
    }
  };

  const inputBytes = Buffer.from(JSON.stringify(request), 'utf8');

  return new Promise<ScientificSandboxReceipt>((resolveReceipt) => {
    let settled = false;
    const finish = (receipt: ScientificSandboxReceipt, deferConfigCleanup = false) => {
      if (settled) return;
      settled = true;
      if (!deferConfigCleanup) {
        cleanupTempDockerConfig();
      }
      resolveReceipt(receipt);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, {
        env: env as NodeJS.ProcessEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      finish(makeUnavailableReceipt('inconclusive', request.kind, 'sandbox_spawn_failed', startedMs));
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore kill error if already exited
      }
      forceRemoveContainer();
      finish(makeUnavailableReceipt('timeout', request.kind, `sandbox_timeout_${timeoutMs}ms`, startedMs), true);
    }, timeoutMs);

    child.stderr?.resume();
    child.stdout?.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes <= MAX_RESPONSE_BYTES) {
        chunks.push(chunk);
      } else {
        // Immediately halt runaway stdout producers and their backing container (F-466bc976e1).
        clearTimeout(timer);
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        forceRemoveContainer();
        finish(makeUnavailableReceipt('inconclusive', request.kind, 'sandbox_output_exceeded', startedMs), true);
      }
    });

    child.on('error', () => {
      clearTimeout(timer);
      finish(makeUnavailableReceipt('inconclusive', request.kind, 'sandbox_unavailable', startedMs));
    });

    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      if (settled) return;
      if (code !== 0 || totalBytes > MAX_RESPONSE_BYTES) {
        finish(makeUnavailableReceipt('inconclusive', request.kind, `sandbox_exit_${String(code)}`, startedMs));
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        if (
          !parsed ||
          typeof parsed !== 'object' ||
          typeof parsed.status !== 'string' ||
          !VALID_STATUSES.has(parsed.status) ||
          typeof parsed.checkKind !== 'string' ||
          typeof parsed.residualSummary !== 'string' ||
          typeof parsed.receiptDigest !== 'string' ||
          !/^[0-9a-f]{64}$/.test(parsed.receiptDigest)
        ) {
          finish(makeUnavailableReceipt('inconclusive', request.kind, 'sandbox_invalid_receipt_shape', startedMs));
          return;
        }
        finish({
          status: parsed.status as ScientificCheckStatus,
          checkKind: parsed.checkKind,
          residualSummary: parsed.residualSummary,
          toolVersions: (parsed.toolVersions ?? {}) as Readonly<Record<string, string | null>>,
          domainAssumptions: (parsed.domainAssumptions ?? {}) as Readonly<Record<string, unknown>>,
          durationMs: typeof parsed.durationMs === 'number' ? parsed.durationMs : Math.max(0, Math.round(performance.now() - startedMs)),
          receiptDigest: parsed.receiptDigest,
        });
      } catch {
        finish(makeUnavailableReceipt('inconclusive', request.kind, 'sandbox_malformed_json', startedMs));
      }
    });

    child.stdin?.on('error', () => {});
    child.stdin?.end(inputBytes);
  });
}
