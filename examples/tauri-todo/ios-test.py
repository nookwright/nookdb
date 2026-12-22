"""Drive the test-only NookDB app on a dedicated, already booted iPhone simulator."""

import os
from pathlib import Path
import subprocess
import sys
import time

APP = "dev.nookdb.example.todo"


def sim(*args, phase=None):
    env = os.environ.copy()
    if phase:
        env["SIMCTL_CHILD_NOOKDB_PHASE"] = phase
    return subprocess.check_output(
        ["xcrun", "simctl", args[0], device, *args[1:]],
        env=env, text=True, timeout=90,
    ).strip()


def wait(expected):
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        state = status.read_text() if status.exists() else ""
        if state.startswith("fail"):
            raise RuntimeError(state)
        if state == expected:
            return
        time.sleep(0.25)
    raise TimeoutError(f"{phase}: expected {expected}, last status {state!r}")


def run():
    global phase
    for phase in ("seed", "resume", "kill", "retry", "delete", "verify"):
        status.unlink(missing_ok=True)
        print(f"Starting {phase}", flush=True)
        launch = sim("launch", APP, phase=phase)
        if phase in ("resume", "kill"):
            wait("pending")
            if phase == "kill":
                # Do not release the transaction before terminating the process.
                sim("terminate", APP)
                print("PASS stopped while pending", flush=True)
                continue
            sim("launch", "com.apple.Preferences")
            wait("suspended")
            if sim("launch", APP, phase=phase) != launch:
                raise RuntimeError("App restarted instead of resuming")
            wait("resumed")
            status.write_text("continue")
        wait("pass")
        sim("terminate", APP)
        print(f"PASS {phase}", flush=True)


if __name__ == "__main__":
    device = sys.argv[1]
    status = Path(sim("get_app_container", APP, "data")) / "Documents" / "nookdb-test"
    run()
