"""The Whisper model cache after a failure: a GPU that failed gets another
chance, a model that broke is replaced, neither turns into a reload per
request, and /health says when transcription keeps failing."""
import pytest
from fastapi.testclient import TestClient

import server
from conftest import FakeClock, FakeModel, make_silent_wav, reset_state
from server import app, _state

GPU_FAULT = "CUDA failed with error unknown error"
GPU_FULL = "CUDA failed with error out of memory"
WARM_UP_SAMPLES = 1600


class HostModel(FakeModel):
    """Survives the warm-up, then fails every recording while `fault` is set."""
    def __init__(self, fault):
        self.fault = fault

    def transcribe(self, audio, **kwargs):
        if self.fault and audio.size > WARM_UP_SAMPLES:
            raise RuntimeError(self.fault)
        return super().transcribe(audio, **kwargs)


class Host:
    """Builds the models. `load_errors`: device -> why it can't take one now."""
    def __init__(self):
        self.gpus, self.load_errors, self.new_model_fault = 1, {}, None
        self.builds, self.models = [], []

    def build(self, name, device, compute_type):
        self.builds.append((name, device))
        if device in self.load_errors:
            raise RuntimeError(self.load_errors[device])
        self.models.append(HostModel(self.new_model_fault))
        return self.models[-1]


@pytest.fixture
def clock(monkeypatch):
    clock = FakeClock()
    monkeypatch.setattr(server, "_now", clock)
    return clock


@pytest.fixture
def host(monkeypatch, clock):
    host = Host()
    reset_state()
    monkeypatch.setattr(server, "STT_DEVICE", "auto")
    monkeypatch.setattr(server, "STT_COMPUTE", "auto")
    monkeypatch.setattr(server, "WhisperModel", host.build)
    monkeypatch.setattr(server.ctranslate2, "get_cuda_device_count", lambda: host.gpus)
    yield host
    reset_state()


def transcribe(model="small", audio=None, **data):
    files = {"file": ("a.wav", make_silent_wav() if audio is None else audio, "audio/wav")}
    return TestClient(app, raise_server_exceptions=False).post("/transcribe", files=files, data={"model": model, **data})


def health():
    r = TestClient(app).get("/health")
    assert r.status_code == 200  # Docker's healthcheck and the bot need an answer, not a verdict
    return r.json()


# ── a GPU that failed while loading ──────────────────────────────────────────

def test_a_gpu_that_failed_is_used_again_after_a_pause(host, clock):
    host.load_errors = {"cuda": GPU_FULL}  # e.g. Ollama holds the video memory
    assert transcribe().status_code == 200
    assert host.builds == [("small", "cuda"), ("small", "cpu")] and health()["device"] == "cpu"
    host.load_errors = {}
    clock.advance(server.GPU_RETRY_SECONDS - 1)
    assert transcribe().status_code == 200
    assert len(host.builds) == 2  # not yet
    clock.advance(1)
    assert transcribe().status_code == 200
    assert host.builds[2:] == [("small", "cuda")]
    assert health()["device"] == "cuda" and health()["compute"] == "float16"


def test_another_model_also_goes_to_the_gpu_once_the_pause_is_over(host, clock):
    host.load_errors = {"cuda": GPU_FULL}
    transcribe("small")
    host.load_errors = {}
    transcribe("base")
    clock.advance(server.GPU_RETRY_SECONDS)
    transcribe("medium")
    assert host.builds == [("small", "cuda"), ("small", "cpu"), ("base", "cpu"), ("medium", "cuda")]


def test_a_gpu_that_still_fails_leaves_the_warm_cpu_model_in_place(host, clock):
    host.load_errors = {"cuda": GPU_FULL}
    transcribe()
    clock.advance(server.GPU_RETRY_SECONDS)
    assert [transcribe().status_code for _ in range(3)] == [200, 200, 200]
    assert host.builds[2:] == [("small", "cuda")]  # asked once, and the CPU model was not rebuilt
    assert _state["model"] is host.models[0] and health()["device"] == "cpu"


def test_a_host_without_a_gpu_is_not_asked_again(host, clock):
    host.gpus, host.load_errors = 0, {"cuda": "CUDA driver not found"}
    transcribe("small")
    clock.advance(server.GPU_RETRY_SECONDS * 10)
    transcribe("small")
    transcribe("base")
    assert host.builds == [("small", "cuda"), ("small", "cpu"), ("base", "cpu")]


def test_a_load_that_fails_everywhere_does_not_count_against_the_gpu(host):
    host.load_errors = {"cuda": "Hub unreachable", "cpu": "Hub unreachable"}
    assert transcribe().status_code == 500
    host.load_errors = {}
    assert transcribe().status_code == 200
    assert host.builds[2:] == [("small", "cuda")]


# ── a model that breaks after loading ────────────────────────────────────────

def test_a_model_that_breaks_is_replaced_for_the_next_request(host):
    assert transcribe().status_code == 200
    host.models[0].fault = GPU_FAULT
    assert transcribe().status_code == 500
    assert transcribe().status_code == 200
    assert host.builds == [("small", "cuda"), ("small", "cuda")]


def test_a_dead_gpu_hands_over_to_the_cpu_when_its_model_is_replaced(host):
    transcribe()
    host.models[0].fault, host.load_errors = GPU_FAULT, {"cuda": GPU_FAULT}
    assert [transcribe().status_code for _ in range(2)] == [500, 200]
    assert health()["device"] == "cpu"


def test_an_explicit_device_is_never_swapped_for_another(host, monkeypatch):
    monkeypatch.setattr(server, "STT_DEVICE", "cuda")
    transcribe()
    host.models[0].fault, host.load_errors = GPU_FAULT, {"cuda": GPU_FAULT}
    assert [transcribe().status_code for _ in range(2)] == [500, 500]
    host.load_errors = {}
    assert transcribe().status_code == 200
    assert {device for _, device in host.builds} == {"cuda"}


def test_a_failure_that_reloading_does_not_cure_reloads_once_per_pause(host, clock):
    host.new_model_fault = GPU_FAULT
    assert [transcribe().status_code for _ in range(6)] == [500] * 6
    assert len(host.builds) == 2
    clock.advance(server.MODEL_RELOAD_SECONDS)
    transcribe()
    transcribe()
    assert len(host.builds) == 3


def test_running_out_of_memory_once_keeps_the_model(host):
    transcribe()
    host.models[0].fault = GPU_FULL
    assert [transcribe().status_code for _ in range(2)] == [500, 500]  # the client's one retry included
    host.models[0].fault = None
    assert transcribe().status_code == 200
    assert host.builds == [("small", "cuda")]


def test_running_out_of_memory_every_time_reloads_once_per_pause(host):
    host.new_model_fault = GPU_FULL
    assert [transcribe().status_code for _ in range(10)] == [500] * 10
    assert len(host.builds) == 2


def test_a_late_failure_of_a_replaced_model_leaves_the_new_one_alone(host, clock):
    transcribe()
    old = host.models[0]
    server._record_failure(old, RuntimeError(GPU_FAULT))  # two requests were using it...
    transcribe()
    new = host.models[1]
    clock.advance(server.MODEL_RELOAD_SECONDS)
    server._record_failure(old, RuntimeError(GPU_FAULT))  # ...and the second fails later
    assert _state["model"] is new


# ── /health ──────────────────────────────────────────────────────────────────

def test_health_is_degraded_while_transcription_keeps_failing(host):
    host.new_model_fault = GPU_FULL
    transcribe()
    transcribe()
    assert health()["status"] == "ok" and health()["reason"] is None
    transcribe()
    assert health()["status"] == "degraded" and GPU_FULL in health()["reason"]
    host.new_model_fault = None
    transcribe()  # rebuilds the model
    assert health()["status"] == "ok" and health()["reason"] is None


def test_health_is_degraded_when_no_model_can_be_loaded(host):
    host.load_errors = {"cuda": "Hub unreachable", "cpu": "Hub unreachable"}
    for _ in range(3):
        transcribe()
    assert health()["status"] == "degraded" and "Hub unreachable" in health()["reason"]


def test_refused_or_abandoned_recordings_say_nothing_about_the_model(host, monkeypatch):
    for _ in range(3):
        assert transcribe(audio=b"not audio").status_code == 400
        assert transcribe(language="klingon").status_code == 400
    monkeypatch.setattr(server, "_client_gone", lambda request: bool(host.models))
    for _ in range(3):
        assert transcribe().status_code == 499
    assert health()["status"] == "ok"
