import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const worker = fileURLToPath(new URL("../workers/course_text/extract.py", import.meta.url));
// Hosted runners cannot reproduce the workstation's locally built image ID.
// Only use the exact base digest already pinned in pdf-indexer.Dockerfile.
const runtime = process.env.GITHUB_ACTIONS === "true" && process.platform === "linux"
  ? "python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7"
  : "sha256:d3a2dc26045e770ae4a618817c0d468cf303f25f818548ac33c98807ca7e73d9";
const pdfHash = "f6a532ac164de42ae1252ae353db4544d929a51c90846801d2773380830646b4";
// Pin the entire approved worker response, including its exact four pages,
// parser version, source digest, labels, quality flags and canonical text.
const resultHash = "89a3ae3d44dde3691a6345cee39b3e091153b7d103f7d5350950fb81991cf495";
export const localEngine = process.platform === "win32"
  ? "npipe:////./pipe/dockerDesktopLinuxEngine"
  : "unix:///var/run/docker.sock";

const options = {
  windowsHide: true, killSignal: "SIGKILL", timeout: 5000, maxBuffer: 4096,
  env: Object.fromEntries(["PATH", "SystemRoot", "USERPROFILE", "HOME", "TEMP", "TMP"]
    .map((key) => [key, process.env[key]])),
};

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function mount(path, target) {
  if (!isAbsolute(path) || /[",\r\n]/.test(path) || path.startsWith("\\\\")) {
    throw new Error("invalid_mount");
  }
  return "type=bind,source=" + path + ",target=/check/" + target + ",readonly";
}

async function runWorker(input) {
  const { stdout } = await execute("python", [
    "-I", "-B", "-c", "import pypdf; print(pypdf.__path__[0])",
  ], options);
  const library = stdout.trim();
  if (basename(library) !== "pypdf") throw new Error("missing_library");

  const name = "getstudy-fixture-" + randomUUID();
  // Use the local daemon directly and bypass the user's registry/proxy config.
  const docker = ["--host", localEngine, "--config", join(tmpdir(), name)];
  const args = [
    ...docker, "run", "--pull", "never", "--rm", "--name", name, "-i",
    "--network", "none", "--ipc", "none", "--read-only", "--log-driver", "none",
    "--user", "65532:65532", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--pids-limit", "32", "--memory", "256m", "--memory-swap", "256m", "--cpus", "1",
    "--mount", mount(library, "pypdf"), "--mount", mount(worker, "extract.py"),
    "--no-healthcheck", "-w", "/check", "--entrypoint", "python", runtime, "-E", "-B", "-S", "extract.py",
  ];
  try {
    const pending = execute("docker", args, {
      ...options, timeout: 15_000, maxBuffer: 65_536, encoding: "buffer",
    });
    pending.child.stdin.on("error", () => pending.child.kill("SIGKILL"));
    pending.child.stdin.end(input);
    return (await pending).stdout;
  } catch {
    // Killing the CLI on a timeout or output overflow may leave its container running.
    await execute("docker", [...docker, "kill", name], options).catch(() => {});
    throw new Error("worker_failed");
  }
}

/** Offline acceptance fixture only. No user documents, credentials or model calls. */
export function approvedFixture(bytes) {
  return Buffer.isBuffer(bytes) && bytes.length === 2909 && sha256(bytes) === pdfHash;
}

export async function parseFixture(bytes) {
  if (!approvedFixture(bytes)) throw new Error("fixture_not_authorized");
  const input = Buffer.from(bytes);
  try {
    const result = await runWorker(input);
    if (result.length !== 634 || sha256(result) !== resultHash) throw new Error("invalid_result");
    return JSON.parse(result.toString("utf8"));
  } catch {
    throw new Error("fixture_parser_failed");
  }
}
