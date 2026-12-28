"""Dedicated child process launcher for isolated scientific computation (PR B1).

Avoids multithreaded `preexec_fn` (unsafe in ASGI servers) by running as its own
fresh child process that:
  1. Verifies forbidden secret env vars are completely absent (fail-closed exit 126).
  2. Pins single-thread OpenMP/BLAS env vars so NumPy/SciPy cannot spawn thread pools
     or exhaust RLIMIT_NPROC/RLIMIT_AS.
  3. Applies POSIX resource limits (`RLIMIT_CPU=3s`, `RLIMIT_FSIZE=0`, `RLIMIT_NOFILE=64`,
     `RLIMIT_NPROC=64` best-effort, and benchmarked `RLIMIT_AS` defaulting to `1024 MiB`).
  4. Best-effort attempts Linux network namespace isolation (`unshare(CLONE_NEWNET)`).
  5. Replaces itself via `os.execv` with `scientific_sandbox.py` (`-E -s -B`).
"""

from __future__ import annotations

import ctypes
import os
import subprocess
import sys

FORBIDDEN_SECRET_PREFIXES = (
    "SUPABASE_",
    "OPENROUTER_",
    "VERCEL_",
    "CRON_SECRET",
    "GETSTUDY_SCI_SANDBOX_TOKEN",
    "GETSTUDY_OIDC_",
    "GETSTUDY_PDF_",
    "GETSTUDY_EMBEDDINGS_",
    "GETSTUDY_INDEXER_",
)

CLONE_NEWNET = 0x40000000
MAX_CPU_SECONDS = 3
MAX_FILE_WRITE_BYTES = 0
MAX_OPEN_FILES = 64
MAX_NPROC = 64
DEFAULT_RLIMIT_AS_MB = 1024
MIN_RLIMIT_AS_MB = 256
MAX_RLIMIT_AS_MB = 2048


def _assert_no_secrets_present() -> None:
    for key in os.environ:
        upper = key.upper()
        if any(upper.startswith(prefix) for prefix in FORBIDDEN_SECRET_PREFIXES):
            sys.stderr.write("sci_sandbox_secret_env_forbidden\n")
            raise SystemExit(126)


def _resolve_rlimit_as_bytes() -> int:
    raw = os.environ.get("GETSTUDY_SCI_RLIMIT_AS_MB", "").strip()
    try:
        mb = int(raw) if raw else DEFAULT_RLIMIT_AS_MB
    except ValueError:
        mb = DEFAULT_RLIMIT_AS_MB
    bounded_mb = max(MIN_RLIMIT_AS_MB, min(MAX_RLIMIT_AS_MB, mb))
    return bounded_mb * 1024 * 1024


def _set_bounded_rlimit(resource_mod, limit_kind: int, soft_cap: int, hard_cap: int | None = None) -> None:
    effective_hard_cap = soft_cap if hard_cap is None else max(soft_cap, hard_cap)
    try:
        cur_soft, cur_hard = resource_mod.getrlimit(limit_kind)
        target_hard = (
            effective_hard_cap
            if cur_hard == resource_mod.RLIM_INFINITY
            else min(effective_hard_cap, cur_hard)
        )
        target_soft = (
            min(soft_cap, target_hard)
            if cur_soft == resource_mod.RLIM_INFINITY
            else min(soft_cap, target_hard, cur_soft)
        )
        resource_mod.setrlimit(limit_kind, (target_soft, target_hard))
    except (OSError, ValueError):
        pass


def _apply_posix_limits() -> None:
    if os.name != "posix":
        return
    try:
        import resource

        _set_bounded_rlimit(resource, resource.RLIMIT_CPU, MAX_CPU_SECONDS, MAX_CPU_SECONDS + 1)
        _set_bounded_rlimit(resource, resource.RLIMIT_FSIZE, MAX_FILE_WRITE_BYTES, MAX_FILE_WRITE_BYTES)
        _set_bounded_rlimit(resource, resource.RLIMIT_NOFILE, MAX_OPEN_FILES, MAX_OPEN_FILES)
        if hasattr(resource, "RLIMIT_NPROC"):
            _set_bounded_rlimit(resource, resource.RLIMIT_NPROC, MAX_NPROC, MAX_NPROC)
        if hasattr(resource, "RLIMIT_AS"):
            as_bytes = _resolve_rlimit_as_bytes()
            _set_bounded_rlimit(resource, resource.RLIMIT_AS, as_bytes, as_bytes)
    except ImportError:
        pass


def _try_unshare_network() -> bool:
    if sys.platform != "linux":
        return False
    try:
        libc = ctypes.CDLL("libc.so.6", use_errno=True)
        return libc.unshare(CLONE_NEWNET) == 0
    except OSError:
        return False


def main() -> int:
    _assert_no_secrets_present()

    # Single-thread BLAS/OpenMP pinning before loading NumPy/SciPy in exec'd child.
    for thread_var in (
        "OMP_NUM_THREADS",
        "OMP_THREAD_LIMIT",
        "OPENBLAS_NUM_THREADS",
        "MKL_NUM_THREADS",
        "NUMEXPR_NUM_THREADS",
        "VECLIB_MAXIMUM_THREADS",
    ):
        os.environ[thread_var] = "1"

    _apply_posix_limits()
    _try_unshare_network()

    script_dir = os.path.dirname(os.path.abspath(__file__))
    sandbox_script = os.path.join(script_dir, "scientific_sandbox.py")
    if not os.path.isfile(sandbox_script):
        sys.stderr.write("scientific_sandbox.py missing\n")
        return 127

    argv = [sys.executable, "-E", "-s", "-B", sandbox_script]
    if os.name == "posix":
        os.execv(sys.executable, argv)
        return 127
    # On Windows, os.execv spawns a detached child and immediately exits the parent;
    # run synchronously so parent timeout/stdout collection stays synchronized in local dev/tests.
    return subprocess.run(argv, check=False).returncode


if __name__ == "__main__":
    raise SystemExit(main())
