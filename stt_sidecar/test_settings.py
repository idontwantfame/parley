"""Settings as the sidecar reads them at startup, each case in a fresh process:
empty values (Docker Compose passes `${NAME:-}`), typing errors, and logging."""
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).parent
SETTINGS = ("STT_DEVICE", "STT_COMPUTE", "STT_BATCH_SIZE", "STT_MAX_CONCURRENCY", "STT_MAX_QUEUE",
            "STT_MAX_UPLOAD_BYTES", "STT_MAX_DIARIZE_SECONDS", "STT_MAX_AUDIO_SECONDS",
            "STT_QUEUE_WAIT_SECONDS", "STT_UPLOAD_IDLE_SECONDS", "STT_API_KEY")
SERVER_SETTINGS = ("STT_HOST", "STT_PORT")

# Runs server.py as `python server.py` does, up to the point where uvicorn would start serving.
RUN_AS_SERVER = """
import json, logging, runpy, uvicorn
def run(app, **options):
    print(json.dumps(options))
    logging.getLogger("stt_sidecar").info("an INFO message of the server")
    logging.getLogger("stt_sidecar.guard").info("an INFO message of a module")
    logging.getLogger("httpx").info("an INFO message of a library")
uvicorn.run = run
runpy.run_path("server.py", run_name="__main__")
"""
SHOW_SETTINGS = f"import json, server; print(json.dumps({{name: getattr(server, name) for name in {SETTINGS!r}}}))"


def python(code, **env):
    clean = {name: value for name, value in os.environ.items() if name not in SETTINGS + SERVER_SETTINGS}
    done = subprocess.run([sys.executable, "-c", code], cwd=HERE, env={**clean, **env},
                          capture_output=True, text=True, timeout=60)
    assert done.returncode == 0, done.stderr
    return json.loads(done.stdout.splitlines()[0]), done.stderr


def test_an_empty_setting_means_the_same_as_an_unset_one():
    unset, _ = python(SHOW_SETTINGS)
    empty, complaints = python(SHOW_SETTINGS, **dict.fromkeys(SETTINGS, ""))
    assert empty == unset
    assert unset["STT_DEVICE"] == unset["STT_COMPUTE"] == "auto" and unset["STT_BATCH_SIZE"] is None
    assert complaints == ""


def test_an_empty_host_or_port_means_the_default_address():
    # An empty host would make uvicorn listen on every interface.
    options, _ = python(RUN_AS_SERVER, STT_HOST="", STT_PORT="")
    assert options == {"host": "127.0.0.1", "port": 8000}
    options, _ = python(RUN_AS_SERVER, STT_HOST="0.0.0.0", STT_PORT="9000")
    assert options == {"host": "0.0.0.0", "port": 9000}


@pytest.mark.parametrize("value,batch_size,complaint", [
    ("abc", None, True), ("4.5", None, True), ("-1", 0, True), ("0", 0, False), (" 6 ", 6, False)])
def test_an_unreadable_batch_size_means_the_default_not_a_crash(value, batch_size, complaint):
    settings, stderr = python(SHOW_SETTINGS, STT_BATCH_SIZE=value)
    assert settings["STT_BATCH_SIZE"] == batch_size
    assert ("STT_BATCH_SIZE" in stderr) is complaint
    assert "Traceback" not in stderr


def test_the_servers_own_info_messages_are_printed():
    _, stderr = python(RUN_AS_SERVER)
    assert "an INFO message of the server" in stderr and "an INFO message of a module" in stderr
    assert "an INFO message of a library" not in stderr
