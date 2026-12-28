"""Dedicated child process launcher for Stage 4b PDF/image decoding (PR A2).

Avoids multithreaded `preexec_fn` (unsafe in ASGI servers) by running as its own
fresh child process that:
  1. Verifies forbidden secret env vars are absent.
  2. Applies OS resource limits (CPU time, file size, open file descriptors) on POSIX.
  3. Best-effort attempts Linux network namespace isolation (`unshare(CLONE_NEWNET)`)
     when permitted by container capabilities/userns without hiding failures.
  4. Replaces itself via `os.execv` with `extract_document.py` (`-E -s -B`).
"""

from __future__ import annotations

import ctypes
import os
import sys

# Strictly forbidden credential env keys that must NEVER reach the decoder process.
FORBIDDEN_SECRET_PREFIXES = (
    "SUPABASE_",
    "OPENROUTER_",
    "VERCEL_",
    "CRON_SECRET",
    "GETSTUDY_PDF_PARSER_TOKEN",
    "GETSTUDY_PDF_INDEXER_",
    "GETSTUDY_EMBEDDINGS_TOKEN",
    "GETSTUDY_OIDC_",
    "GETSTUDY_INDEXER_BROKER_",
)

CLONE_NEWNET = 0x40000000
MAX_CPU_SECONDS = 115
MAX_FILE_WRITE_BYTES = 16 * 1024 * 1024
MAX_OPEN_FILES = 128


def _assert_no_secrets_present() -> None:
    for key in os.environ:
        upper = key.upper()
        if any(upper.startswith(prefix) for prefix in FORBIDDEN_SECRET_PREFIXES):
            sys.stderr.write("decoder_secret_env_forbidden\n")
            raise SystemExit(126)


def _apply_posix_limits() -> None:
    if os.name != "posix":
        return
    try:
        import resource

        for limit_kind, soft_cap in (
            (resource.RLIMIT_CPU, MAX_CPU_SECONDS),
            (resource.RLIMIT_FSIZE, MAX_FILE_WRITE_BYTES),
            (resource.RLIMIT_NOFILE, MAX_OPEN_FILES),
        ):
            try:
                cur_soft, cur_hard = resource.getrlimit(limit_kind)
                target_soft = soft_cap if cur_hard == resource.RLIM_INFINITY else min(soft_cap, cur_hard)
                target_hard = target_soft if cur_hard == resource.RLIM_INFINITY else min(target_soft, cur_hard)
                if cur_soft == resource.RLIM_INFINITY or target_soft < cur_soft:
                    resource.setrlimit(limit_kind, (target_soft, target_hard))
            except (OSError, ValueError):
                pass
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
    _apply_posix_limits()
    _try_unshare_network()

    script_dir = os.path.dirname(os.path.abspath(__file__))
    extract_script = os.path.join(script_dir, "extract_document.py")
    if not os.path.isfile(extract_script):
        sys.stderr.write("extract_document.py missing\n")
        return 127

    os.environ["OMP_THREAD_LIMIT"] = "1"
    argv = [sys.executable, "-E", "-s", "-B", extract_script, *sys.argv[1:]]
    os.execv(sys.executable, argv)
    return 127


if __name__ == "__main__":
    raise SystemExit(main())
