import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const VALIDATED_TARGET = Symbol('getstudy.validatedLocalTestTarget');

export const localEngine =
  process.platform === 'win32'
    ? 'npipe:////./pipe/dockerDesktopLinuxEngine'
    : 'unix:///var/run/docker.sock';

const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const CONTAINER_NAME_RE = /^supabase_db_[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MINIMAL_ENV_KEYS = ['PATH', 'SystemRoot', 'USERPROFILE', 'HOME', 'TEMP', 'TMP'];

export class LocalTestTargetError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LocalTestTargetError';
  }
}

export function assertLoopbackHttpUrl(raw, label = 'URL') {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new LocalTestTargetError(`${label} must be a non-empty loopback http URL`);
  }
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new LocalTestTargetError(`${label} is not a valid URL`);
  }
  if (parsed.protocol !== 'http:') {
    throw new LocalTestTargetError(`${label} must use http: on loopback (refusing ${parsed.protocol})`);
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new LocalTestTargetError(`${label} must target loopback 127.0.0.1 or localhost (refusing ${parsed.hostname})`);
  }
  if (parsed.username || parsed.password) {
    throw new LocalTestTargetError(`${label} must not embed credentials`);
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new LocalTestTargetError(`${label} must be an origin without path, query, or fragment`);
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new LocalTestTargetError(`${label} must specify an explicit unprivileged port (1024-65535)`);
  }
  return parsed.origin;
}

export function resolveLocalTestTarget(overrides = {}, env = process.env) {
  const rawProjectId =
    overrides.projectId !== undefined
      ? overrides.projectId
      : Object.hasOwn(env, 'GETSTUDY_TEST_PROJECT_ID')
        ? env.GETSTUDY_TEST_PROJECT_ID
        : 'GetStudy';
  const projectId = String(rawProjectId ?? '').trim();
  if (!PROJECT_ID_RE.test(projectId)) {
    throw new LocalTestTargetError(`Invalid GETSTUDY_TEST_PROJECT_ID: "${projectId}"`);
  }

  const rawContainer =
    overrides.dbContainer !== undefined
      ? overrides.dbContainer
      : Object.hasOwn(env, 'GETSTUDY_TEST_DB_CONTAINER')
        ? env.GETSTUDY_TEST_DB_CONTAINER
        : `supabase_db_${projectId}`;
  const dbContainer = String(rawContainer ?? '').trim();
  if (!CONTAINER_NAME_RE.test(dbContainer)) {
    throw new LocalTestTargetError(`Invalid GETSTUDY_TEST_DB_CONTAINER: "${dbContainer}"`);
  }
  if (dbContainer !== `supabase_db_${projectId}`) {
    throw new LocalTestTargetError(
      `Container "${dbContainer}" does not match project "${projectId}" (expected "supabase_db_${projectId}")`,
    );
  }

  const apiUrl = assertLoopbackHttpUrl(
    overrides.apiUrl ?? env.GETSTUDY_TEST_API_URL ?? 'http://127.0.0.1:55421',
    'GETSTUDY_TEST_API_URL',
  );
  const mailpitUrl = assertLoopbackHttpUrl(
    overrides.mailpitUrl ?? env.GETSTUDY_TEST_MAILPIT_URL ?? 'http://127.0.0.1:55424',
    'GETSTUDY_TEST_MAILPIT_URL',
  );

  const rawPort = overrides.appPort ?? env.GETSTUDY_TEST_PORT ?? 3100;
  const rawAppUrl =
    overrides.appUrl ??
    env.GETSTUDY_TEST_APP_URL ??
    `http://127.0.0.1:${Number(rawPort)}`;
  const appUrl = assertLoopbackHttpUrl(rawAppUrl, 'GETSTUDY_TEST_APP_URL');

  const workdir =
    overrides.workdir ??
    (typeof env.GETSTUDY_TEST_WORKDIR === 'string' && env.GETSTUDY_TEST_WORKDIR.trim()
      ? env.GETSTUDY_TEST_WORKDIR.trim()
      : undefined);

  return Object.freeze({
    [VALIDATED_TARGET]: true,
    projectId,
    dbContainer,
    apiUrl,
    mailpitUrl,
    appUrl,
    workdir,
    localEngine,
  });
}

export function readSupabaseConfigProjectId(workdir = process.cwd()) {
  const configPath = path.join(workdir, 'supabase', 'config.toml');
  if (!existsSync(configPath)) {
    throw new LocalTestTargetError(`Missing Supabase config.toml at "${configPath}"`);
  }
  const content = readFileSync(configPath, 'utf8');
  const match = content.match(/^\s*project_id\s*=\s*"([^"]+)"/m);
  if (!match) {
    throw new LocalTestTargetError(`Could not parse project_id from "${configPath}"`);
  }
  return match[1].trim();
}

export function buildLocalDockerEnv(baseEnv = process.env, { minimal = false } = {}) {
  const source = minimal
    ? Object.fromEntries(
        MINIMAL_ENV_KEYS.filter((k) => baseEnv[k]).map((k) => [k, baseEnv[k]]),
      )
    : { ...baseEnv };
  return {
    ...source,
    DOCKER_CONTEXT: '',
    DOCKER_HOST: localEngine,
  };
}

export function buildInheritedTargetEnv(target, baseEnv = process.env) {
  const inherited = {
    ...baseEnv,
    GETSTUDY_TEST_PROJECT_ID: target.projectId,
    GETSTUDY_TEST_DB_CONTAINER: target.dbContainer,
    GETSTUDY_TEST_API_URL: target.apiUrl,
    GETSTUDY_TEST_MAILPIT_URL: target.mailpitUrl,
    GETSTUDY_TEST_APP_URL: target.appUrl,
  };
  if (target.workdir) {
    inherited.GETSTUDY_TEST_WORKDIR = target.workdir;
  }
  return inherited;
}

export function assertSupabaseStatusMatchesTarget(status, target, { requireMailpit = false } = {}) {
  if (!status || typeof status !== 'object') {
    throw new LocalTestTargetError('Supabase status payload is missing or invalid');
  }
  if (status.API_URL !== target.apiUrl) {
    throw new LocalTestTargetError(
      `Refusing to run against unexpected Supabase API_URL "${status.API_URL}" (expected "${target.apiUrl}" for project "${target.projectId}")`,
    );
  }
  if (requireMailpit && status.MAILPIT_URL !== target.mailpitUrl) {
    throw new LocalTestTargetError(
      `Refusing to run against unexpected Mailpit URL "${status.MAILPIT_URL}" (expected "${target.mailpitUrl}")`,
    );
  }
  if (typeof status.PROJECT_ID === 'string' && status.PROJECT_ID && status.PROJECT_ID !== target.projectId) {
    throw new LocalTestTargetError(
      `Refusing to run against Supabase project "${status.PROJECT_ID}" (expected "${target.projectId}")`,
    );
  }
  if (typeof status.DB_URL === 'string' && status.DB_URL) {
    let parsedDb;
    try {
      parsedDb = new URL(status.DB_URL);
    } catch {
      throw new LocalTestTargetError('Supabase status DB_URL is malformed');
    }
    if (parsedDb.hostname !== '127.0.0.1' && parsedDb.hostname !== 'localhost') {
      throw new LocalTestTargetError(
        `Refusing non-loopback DB_URL host "${parsedDb.hostname}"`,
      );
    }
  }
  return status;
}

export function readVerifiedSupabaseStatus(overrides = {}, env = process.env) {
  const target = resolveLocalTestTarget(overrides, env);
  const configProjectId = readSupabaseConfigProjectId(target.workdir ?? process.cwd());
  if (configProjectId !== target.projectId) {
    throw new LocalTestTargetError(
      `Refusing to run against Supabase workdir project "${configProjectId}" (expected "${target.projectId}")`,
    );
  }
  const dockerEnv = buildLocalDockerEnv(env);
  let raw;
  try {
    raw = execFileSync(env.SUPABASE_CLI || 'supabase', ['status', '-o', 'json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      cwd: target.workdir,
      env: dockerEnv,
    });
  } catch (err) {
    if (env.SUPABASE_CLI || err?.code !== 'ENOENT') throw err;
    const isWin = process.platform === 'win32';
    raw = execFileSync(
      isWin ? 'cmd.exe' : 'npm',
      isWin
        ? ['/d', '/s', '/c', 'npm.cmd', 'exec', '--yes', '--package=supabase@2.119.0', '--', 'supabase', 'status', '-o', 'json']
        : ['exec', '--yes', '--package=supabase@2.119.0', '--', 'supabase', 'status', '-o', 'json'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        cwd: target.workdir,
        env: dockerEnv,
        windowsHide: true,
      },
    );
  }
  const status = JSON.parse(raw);
  assertSupabaseStatusMatchesTarget(status, target, {
    requireMailpit: Boolean(overrides.requireMailpit),
  });
  return { target, status };
}

function requireValidatedTarget(target) {
  if (target && target[VALIDATED_TARGET] === true) return target;
  return resolveLocalTestTarget(target);
}

export function execTargetPsqlSync(
  target,
  { input, command, flags = ['-XAtq'], timeout = 15000, maxBuffer = 4 * 1024 * 1024, minimalEnv = false } = {},
) {
  const resolved = requireValidatedTarget(target);
  const args = [
    '--host',
    localEngine,
    'exec',
    ...(input !== undefined ? ['-i'] : []),
    resolved.dbContainer,
    'psql',
    ...flags,
    '-U',
    'postgres',
    '-d',
    'postgres',
    '-v',
    'ON_ERROR_STOP=1',
    ...(command !== undefined ? ['-c', command] : []),
  ];
  return execFileSync('docker', args, {
    input,
    encoding: 'utf8',
    windowsHide: true,
    timeout,
    maxBuffer,
    stdio: input !== undefined ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
    env: buildLocalDockerEnv(process.env, { minimal: minimalEnv }),
  });
}

export async function execTargetPsqlAsync(
  target,
  sql,
  { flags = ['-qAt'], timeout = 15000 } = {},
) {
  const resolved = requireValidatedTarget(target);
  const { stdout } = await execFileAsync(
    'docker',
    [
      '--host',
      localEngine,
      'exec',
      resolved.dbContainer,
      'psql',
      ...flags,
      '-U',
      'postgres',
      '-d',
      'postgres',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      sql,
    ],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout,
      env: buildLocalDockerEnv(process.env),
    },
  );
  return stdout.trim();
}
