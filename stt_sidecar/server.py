import ctypes, gc, glob, io, logging, os, re, sysconfig, threading, time
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Annotated, BinaryIO, Iterator, Optional

import anyio.from_thread
import numpy as np
from fastapi import FastAPI, UploadFile, File, Form, HTTPException, Request

import diarize as diarization
from request_guard import BUSY, BUSY_RETRY_AFTER_SECONDS, GuardLimits, RequestGuard, too_large_detail
from speaker_transcript import build_response, split_sentences

log = logging.getLogger("stt_sidecar")


def _env_text(name: str, default: str) -> str:
    """A text setting; unset or empty (as Docker Compose passes an unset one) means `default`."""
    return os.environ.get(name, "").strip() or default


def _env_int(name: str, default: Optional[int], minimum: int) -> Optional[int]:
    """A whole-number setting; unset or unreadable means `default`, too small is raised to `minimum`."""
    raw = _env_text(name, "")
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        log.warning("%s=%r is not a whole number; using %s", name, raw,
                    "the default" if default is None else default)
        return default
    if value < minimum:
        log.warning("%s=%d is below %d; using %d", name, value, minimum, minimum)
    return max(minimum, value)


# Device selection (audit B2): STT_DEVICE=auto tries cuda/float16 first and falls
# back to cpu/int8 on any init failure. Explicit values are used as-is.
STT_DEVICE = _env_text("STT_DEVICE", "auto")
STT_COMPUTE = _env_text("STT_COMPUTE", "auto")
# Batched inference (faster-whisper 1.1+) transcribes a clip's VAD segments in
# parallel instead of one 30s window at a time — 1.7-2.6x faster on both GPU and
# CPU with near-identical accuracy (see docs/stt-research-2026-07-06.md). Batch
# size defaults per device; STT_BATCH_SIZE overrides, STT_BATCH_SIZE=0 disables.
STT_BATCH_SIZE = _env_int("STT_BATCH_SIZE", None, minimum=0)
GPU_BATCH_SIZE, CPU_BATCH_SIZE = 8, 4
# Transcriptions running at once. FastAPI's threadpool would otherwise run ~40
# in parallel on one CPU/GPU: no faster overall, but each holds its audio and
# decoder state (and possibly a different model), which can exhaust memory.
STT_MAX_CONCURRENCY = _env_int("STT_MAX_CONCURRENCY", 2, minimum=1)
# Requests allowed to wait (uploading or queued) beyond the running ones; more
# get an immediate 503 "busy" instead of tying up a worker thread each.
STT_MAX_QUEUE = _env_int("STT_MAX_QUEUE", 8, minimum=0)
# Longest wait for one of those running places before the same "busy" reply.
# Parley asks again after "busy", but gives up on a request that times out, and
# its limit (10 minutes for a speaking turn) runs while the request waits here.
STT_QUEUE_WAIT_SECONDS = _env_int("STT_QUEUE_WAIT_SECONDS", 60, minimum=1)
# Longest pause within an upload: a stalled one holds a place in the queue.
STT_UPLOAD_IDLE_SECONDS = _env_int("STT_UPLOAD_IDLE_SECONDS", 60, minimum=1)
# Largest accepted upload: 2 GiB, the bot's own IMPORT_MAX_BYTES default.
STT_MAX_UPLOAD_BYTES = _env_int("STT_MAX_UPLOAD_BYTES", 2 * 1024 ** 3, minimum=1)
# Longest recording accepted at all. The upload limit counts compressed bytes,
# but the memory a transcription needs grows with length: ~0.75 GB per hour for
# the decoded audio and faster-whisper's copies of it while it looks for speech.
# The default is longer than any meeting and only stops mistakes and abuse;
# lower it on a small host (4 h needs ~3.5 GB, 12 h ~9 GB).
STT_MAX_AUDIO_SECONDS = _env_int("STT_MAX_AUDIO_SECONDS", 12 * 3600, minimum=1)
# Longest recording speaker detection takes: its decoded audio (~0.23 GB per
# hour as float32) and the labelling models' working memory grow with length.
STT_MAX_DIARIZE_SECONDS = _env_int("STT_MAX_DIARIZE_SECONDS", 6 * 3600, minimum=1)
# Optional shared secret: when set, every endpoint but /health needs
# "Authorization: Bearer <STT_API_KEY>" (see request_guard.py).
STT_API_KEY = os.environ.get("STT_API_KEY", "").strip()
# How often a running transcription asks whether its client is still there.
DISCONNECT_POLL_SECONDS = 2.0
CLIENT_CLOSED_REQUEST = 499  # nginx's convention; the client never reads it
# STT_DEVICE=auto on the CPU because the GPU failed (e.g. another program held
# its memory): how long until the GPU is tried again.
GPU_RETRY_SECONDS = 600
# A model that fails during transcription is loaded again, but not more often
# than this: a failure that reloading doesn't cure must not reload every time.
MODEL_RELOAD_SECONDS = 300
# /health says "degraded" after this many failed transcriptions in a row.
DEGRADED_AFTER_FAILURES = 3
_OUT_OF_MEMORY = re.compile(r"out of memory|failed to allocate", re.IGNORECASE)
_now = time.monotonic  # patched in tests


def _preload_cuda_libs():
    """Load pip-installed NVIDIA runtime libs (cublas/cudnn/cuda_nvrtc/...) into
    the process before ctranslate2 dlopen()s them at inference time.

    The `nvidia-*-cu12` wheels ship their .so files under
    site-packages/nvidia/<pkg>/lib/ instead of on the system loader path, so a
    fresh model *loads* fine on cuda but the first inference call fails with
    'Library libcublas.so.12 is not found or cannot be loaded'. Preloading them
    with RTLD_GLOBAL makes them visible to ctranslate2's later dlopen calls
    without needing LD_LIBRARY_PATH set externally.
    """
    purelib = sysconfig.get_paths()["purelib"]
    pattern = os.path.join(purelib, "nvidia", "*", "lib", "*.so*")
    for path in glob.glob(pattern):
        # libnvblas (in nvidia-cublas-cu12) would interpose every library's
        # BLAS calls once global; without an nvblas.conf that segfaults torch's
        # CPU matmuls (speaker detection). ctranslate2 never uses it.
        if os.path.basename(path).startswith("libnvblas"):
            continue
        try:
            ctypes.CDLL(path, mode=ctypes.RTLD_GLOBAL)
        except OSError as err:
            log.debug("Could not preload %s (%s); ignoring", path, err)


if STT_DEVICE in ("auto", "cuda"):
    _preload_cuda_libs()

import av  # noqa: E402 (these must follow the lib preload above)
import ctranslate2  # noqa: E402
from faster_whisper import WhisperModel, BatchedInferencePipeline, available_models  # noqa: E402


def _guard_limits() -> GuardLimits:
    """Read per request, so the module settings above stay the single source."""
    return GuardLimits(api_key=STT_API_KEY, max_upload_bytes=STT_MAX_UPLOAD_BYTES,
                       max_in_flight=STT_MAX_CONCURRENCY + STT_MAX_QUEUE,
                       upload_idle_seconds=STT_UPLOAD_IDLE_SECONDS)


app = FastAPI()
app.add_middleware(RequestGuard, limits=_guard_limits)
_state = {"model": None, "model_name": None, "device": None, "compute": None, "batched": None, "batched_for": None,
          "failures": 0, "last_error": None,  # transcriptions that failed in a row, and the latest reason
          "reload_at": 0.0, "gpu_retry_at": 0.0}  # not before these times (_now())
# One model load/swap at a time: concurrent cold requests used to each build a
# WhisperModel (2x RAM or more) and race on _state.
_model_lock = threading.Lock()
_inference_slots = threading.BoundedSemaphore(STT_MAX_CONCURRENCY)
# One speaker-detection request at a time, from decoding to labelling, so two
# long recordings are never decoded (or labelled) side by side. Always taken
# before an inference slot.
_labelling_slot = threading.Lock()
# Only faster-whisper's own model names: anything else would be fetched from
# the Hugging Face Hub (or opened as a local path) on the client's say-so.
KNOWN_MODELS = frozenset(available_models())
_LANGUAGE_CODE = re.compile(r"^[a-z]{2,3}$")
# Whisper's (and the diarizer's) input rate: uploads are decoded once to
# 16 kHz mono and the same samples go to every stage.
SAMPLE_RATE = 16000
# Decoded and resampled this many input samples at a time.
DECODE_BLOCK_SAMPLES = 500_000
MIN_SPEAKERS, MAX_SPEAKERS = 1, 20
DIARIZATION_UNAVAILABLE = "Speaker detection is not enabled on this sidecar: "
NOT_AUDIO = "The uploaded file isn't audio this sidecar can read."


@dataclass(frozen=True)
class WhisperOptions:
    model: str
    language: str
    vocabulary: str
    sentences: bool  # cut batched chunks into sentences (WhisperX does that itself)


@dataclass(frozen=True)
class LengthLimit:
    seconds: int
    setting: str  # the variable that sets it, for the error message
    purpose: str  # what it is limited for: " for speaker detection", or "" for everything


class ClientDisconnected(Exception):
    """The client hung up; the rest of its transcription is skipped."""


def _resolve_batch_size() -> Optional[int]:
    """Batch size for the current device: explicit env wins (0 = disabled);
    else the per-device default (GPU holds a bigger batch than CPU). None while
    the device is undecided (STT_DEVICE=auto before the first model load)."""
    if STT_BATCH_SIZE is not None:
        return max(0, STT_BATCH_SIZE)
    device = _state["device"] or (None if STT_DEVICE == "auto" else STT_DEVICE)
    if device is None:
        return None
    return GPU_BATCH_SIZE if device == "cuda" else CPU_BATCH_SIZE


def _batching_failed() -> bool:
    """The warm model could not be wrapped in a batched pipeline (remembered until it changes)."""
    wrapped = _state["batched_for"]
    return wrapped is not None and wrapped is _state["model"] and _state["batched"] is None


def _effective_batch_size() -> Optional[int]:
    """What /health reports: the batch size the next transcription uses; 0 = sequential."""
    return 0 if _batching_failed() else _resolve_batch_size()


def _gpu_retry_due() -> bool:
    """STT_DEVICE=auto fell back to the CPU a while ago on a host that has a GPU."""
    return (STT_DEVICE == "auto" and _state["device"] == "cpu" and _now() >= _state["gpu_retry_at"]
            and ctranslate2.get_cuda_device_count() > 0)


def _auto_devices():
    """The (device, compute_type) pairs of STT_DEVICE=auto: the GPU, then the CPU."""
    return [
        ("cuda", STT_COMPUTE if STT_COMPUTE != "auto" else "float16"),
        ("cpu", STT_COMPUTE if STT_COMPUTE != "auto" else "int8"),
    ]


def _candidates():
    """Ordered (device, compute_type) pairs to try when building a model."""
    if STT_DEVICE != "auto":
        compute = STT_COMPUTE if STT_COMPUTE != "auto" else "default"
        return [(STT_DEVICE, compute)]
    gpu, cpu = _auto_devices()
    if _state["device"] == "cpu" and not _gpu_retry_due():
        return [cpu]  # don't retry cuda on every model rebuild
    return [gpu, cpu]


def get_model(name: str):
    with _model_lock:
        if _state["model"] is None or _state["model_name"] != name:
            return _load_model(name)
        if _gpu_retry_due():
            _return_to_gpu(name)
        return _state["model"]  # warm: rebuilt only for another name, the GPU, or after it failed


def _build_model(name: str, device: str, compute: str):
    model = WhisperModel(name, device=device, compute_type=compute)
    # Model *construction* can succeed on cuda even when the runtime is
    # broken (e.g. pip nvidia libs not on the loader path): ctranslate2
    # only dlopen()s cublas/cudnn lazily on the first inference call.
    # Do a throwaway inference here so a broken cuda runtime falls back
    # to cpu instead of 500ing every real /transcribe request.
    if device != "cpu":
        warmup_segments, _ = model.transcribe(np.zeros(1600, dtype=np.float32))
        list(warmup_segments)  # transcribe() is lazy; force real inference now
    return model


def _keep_warm(model, name: str, device: str, compute: str) -> None:
    _state.update(model=model, model_name=name, device=device, compute=compute, batched=None, batched_for=None)
    if device != "cpu":
        log.info("STT model %s running on %s/%s", name, device, compute)


def _load_model(name: str):
    """Build the model on the first device that works (caller holds _model_lock).

    Exactly one model stays warm, so memory is predictable. The cache lets go
    of the old model before building the new one; a request still transcribing
    with the old model keeps it alive until it finishes, so a swap can briefly
    hold two, and requests alternating between two sizes reload on each switch.
    An LRU of two would avoid the reloads only by keeping two models resident
    all the time; operators who mix sizes can pin one per-guild model instead.
    """
    _state.update(model=None, model_name=None, batched=None, batched_for=None)
    candidates = _candidates()
    last_err = None
    for device, compute in candidates:
        try:
            model = _build_model(name, device, compute)
        except Exception as err:  # e.g. no CUDA runtime / missing cuDNN — fall back
            last_err = err
            log.warning("STT device %s/%s unavailable (%s); falling back", device, compute, err)
            continue
        if last_err is not None:  # the GPU failed but the CPU didn't, so it wasn't the model itself
            _state.update(gpu_retry_at=_now() + GPU_RETRY_SECONDS)
        _keep_warm(model, name, device, compute)
        return model
    raise last_err


def _return_to_gpu(name: str) -> None:
    """Move the warm model from the CPU to the GPU, or leave it where it is
    when the GPU still fails (caller holds _model_lock)."""
    device, compute = _auto_devices()[0]
    try:
        model = _build_model(name, device, compute)
    except Exception as err:
        log.warning("STT device %s/%s still unavailable (%s); staying on the CPU", device, compute, err)
        _state.update(gpu_retry_at=_now() + GPU_RETRY_SECONDS)
        return
    _keep_warm(model, name, device, compute)


def _record_failure(model, err: Exception) -> None:
    """Count a failed transcription for /health, and let go of `model` when it
    looks broken, so the next request loads it again.

    ctranslate2 raises a RuntimeError for a GPU fault, and a model that had one
    can fail for good. Running out of memory doesn't break it: that only counts
    once it happens every time. See MODEL_RELOAD_SECONDS for the limit.
    """
    with _model_lock:
        failures = _state["failures"] + 1
        _state.update(failures=failures, last_error=" ".join(str(err).split()) or type(err).__name__)
        if not isinstance(err, RuntimeError) or model is None or _state["model"] is not model:
            return
        if _OUT_OF_MEMORY.search(str(err)) and failures < DEGRADED_AFTER_FAILURES:
            return
        if _now() < _state["reload_at"]:
            return
        log.warning("STT model %s failed (%s); loading it again for the next request", _state["model_name"], err)
        _state.update(model=None, model_name=None, batched=None, batched_for=None,
                      reload_at=_now() + MODEL_RELOAD_SECONDS)


def _health_problem() -> Optional[str]:
    """Why /health says "degraded", or None."""
    failures = _state["failures"]
    if failures < DEGRADED_AFTER_FAILURES:
        return None
    return f"The last {failures} transcriptions failed: {_state['last_error']}"


def get_batched(model):
    """Wrap `model` (the one this request got) in a BatchedInferencePipeline,
    cached until the model changes. Returns None if batching is disabled or the
    model can't be wrapped (e.g. a fake test model), so the caller falls back
    to sequential."""
    if not _resolve_batch_size():
        return None
    # A real faster-whisper model exposes feature_extractor; the batched pipeline
    # needs it. Guard so fakes/unsupported models fall back cleanly instead of
    # raising deep inside transcribe().
    if not hasattr(model, "feature_extractor"):
        return None
    with _model_lock:
        if _state["batched_for"] is model:
            return _state["batched"]  # None: this model can't be batched (remembered)
        try:
            batched = BatchedInferencePipeline(model=model)
        except Exception as err:  # unsupported — fall back
            log.warning("Batched pipeline unavailable (%s); using sequential", err)
            batched = None
        # Cache only for the model that is still warm: a pipeline for a
        # swapped-out model would keep it (and its memory) alive next to the new one.
        if _state["model"] is model:
            _state.update(batched=batched, batched_for=model)
        return batched


# async: answered on the event loop, so /health never waits for a worker thread
# behind queued transcriptions. Nothing in here blocks or loads a model.
@app.get("/health")
async def health() -> dict:
    problem = _health_problem()
    return {
        "status": "degraded" if problem else "ok",  # still a 200: it answers, and may recover
        "reason": problem,
        "model": _state["model_name"],
        "device": _state["device"],
        "compute": _state["compute"],
        "batch_size": _effective_batch_size(),
        "auth": "key" if STT_API_KEY else "none",
        "diarization": diarization.status(),
    }

def _validate(model: str, language: str):
    """Reject bad input with a 400 before anything is loaded or downloaded, so
    the client fails fast instead of retrying a request that cannot succeed."""
    if model not in KNOWN_MODELS:
        raise HTTPException(400, f"Unsupported model {model!r}. Use one of: {', '.join(sorted(KNOWN_MODELS))}.")
    if language != "auto" and not _LANGUAGE_CODE.match(language):
        raise HTTPException(400, f"Unsupported language {language!r}: use 'auto' or an ISO 639-1 code such as 'en'.")


def _validate_speakers(min_speakers: Optional[int], max_speakers: Optional[int]) -> None:
    for name, value in (("min_speakers", min_speakers), ("max_speakers", max_speakers)):
        if value is not None and not MIN_SPEAKERS <= value <= MAX_SPEAKERS:
            raise HTTPException(400, f"{name} must be between {MIN_SPEAKERS} and {MAX_SPEAKERS}.")
    if min_speakers is not None and max_speakers is not None and min_speakers > max_speakers:
        raise HTTPException(400, "min_speakers cannot be greater than max_speakers.")


def _validate_upload_size(upload: UploadFile) -> None:
    """The exact file size (the request guard already capped the whole body)."""
    if (upload.size or 0) > STT_MAX_UPLOAD_BYTES:
        raise HTTPException(413, too_large_detail(STT_MAX_UPLOAD_BYTES))


def _client_gone(request: Request) -> bool:
    """Ask the event loop whether the client has disconnected (we run in FastAPI's worker thread)."""
    try:
        return anyio.from_thread.run(request.is_disconnected)
    except RuntimeError:  # not in an AnyIO worker thread: there is no loop to ask
        return False


class DisconnectWatch:
    """Stops work for a client that has hung up (e.g. the bot timed out).

    /transcribe is a sync handler: FastAPI runs it in a worker thread, where
    nothing can interrupt it. So it asks between stages and between Whisper
    segments; a stage already running (decoding, one batch of segments,
    speaker labelling) still runs to its end.
    """

    def __init__(self, request: Request) -> None:
        self._request = request
        self._next_poll = 0.0

    def check(self) -> None:
        if _client_gone(self._request):
            raise ClientDisconnected()

    def poll(self) -> None:
        """check(), at most once per DISCONNECT_POLL_SECONDS (for per-segment loops)."""
        now = time.monotonic()
        if now >= self._next_poll:
            self._next_poll = now + DISCONNECT_POLL_SECONDS
            self.check()


def _length_limit(with_speakers: bool) -> LengthLimit:
    """The stricter of the limits that apply to a request."""
    everything = LengthLimit(STT_MAX_AUDIO_SECONDS, "STT_MAX_AUDIO_SECONDS", "")
    speakers = LengthLimit(STT_MAX_DIARIZE_SECONDS, "STT_MAX_DIARIZE_SECONDS", " for speaker detection")
    return min(everything, speakers, key=lambda limit: limit.seconds) if with_speakers else everything


def _too_long(limit: LengthLimit, seconds: Optional[float] = None) -> HTTPException:
    length = f"{seconds / 3600:.1f} h; " if seconds is not None else ""
    return HTTPException(400, (
        f"Recording is longer than this sidecar accepts{limit.purpose} "
        f"({length}the limit is {limit.seconds / 3600:.1f} h, set by {limit.setting})."))


def _readable_frames(container) -> Iterator[av.AudioFrame]:
    """The first audio stream's frames, without those FFmpeg can't decode."""
    frames = container.decode(audio=0)
    while True:
        try:
            yield next(frames)
        except StopIteration:
            return
        except av.error.InvalidDataError:
            continue


def _resampled_blocks(container) -> Iterator[av.AudioFrame]:
    """The first audio stream as 16 kHz mono s16, a block at a time."""
    resampler, block = av.AudioResampler(format="s16", layout="mono", rate=SAMPLE_RATE), av.AudioFifo()
    for frame in _readable_frames(container):
        frame.pts = None  # gaps and jumps in the timestamps don't matter
        block.write(frame)
        if block.samples >= DECODE_BLOCK_SAMPLES:
            yield from resampler.resample(block.read())
    if block.samples:
        yield from resampler.resample(block.read())
    yield from resampler.resample(None)  # flush


def decode_audio(upload: BinaryIO, limit: LengthLimit) -> np.ndarray:
    """16 kHz mono float32 samples, exactly as faster-whisper's decode_audio
    gives them. That one can't stop early and briefly holds 2.5 times the
    result; here a recording over `limit` is refused from its header, or as
    soon as decoding passes the limit when the header doesn't say."""
    max_bytes = limit.seconds * SAMPLE_RATE * np.dtype(np.float32).itemsize
    samples = io.BytesIO()
    with av.open(upload, mode="r", metadata_errors="ignore") as container:
        seconds = (container.duration or 0) / av.time_base
        if seconds > limit.seconds:
            raise _too_long(limit, seconds)
        for block in _resampled_blocks(container):
            samples.write(block.to_ndarray().astype(np.float32) / 32768.0)
            if samples.tell() > max_bytes:
                raise _too_long(limit)
    gc.collect()  # the resampler isn't freed without it (SYSTRAN/faster-whisper#390)
    return np.frombuffer(samples.getbuffer(), dtype=np.float32)


def _decode_upload(upload: BinaryIO, limit: LengthLimit) -> np.ndarray:
    """The upload's samples, read straight from the multipart parser's spooled
    file (no second copy on disk). The spooled file is closed right after, so a
    long transcription doesn't keep the upload on disk."""
    try:
        upload.seek(0)
        return decode_audio(upload, limit)
    except (MemoryError, HTTPException):
        raise
    except Exception as err:  # FFmpeg can't read it, no audio stream (IndexError), empty file...
        log.info("Refused an upload that could not be decoded (%s: %s)", type(err).__name__, err)
        raise HTTPException(400, NOT_AUDIO) from err
    finally:
        upload.close()


def _segment_dict(seg) -> dict:
    return {"start": seg.start, "end": seg.end, "text": seg.text,
            "words": [{"word": w.word, "start": w.start, "end": w.end}
                      for w in (getattr(seg, "words", None) or [])]}


def _whisper_segments(audio: np.ndarray, opts: WhisperOptions, watch: DisconnectWatch) -> tuple[list[dict], str]:
    """Transcribe 16 kHz mono `audio` into nested segments
    [{start, end, text, words: [{word, start, end}]}] plus the (detected)
    language, keeping track of whether the model works."""
    model = None
    try:
        model = get_model(opts.model)
        result = _run_whisper(model, audio, opts, watch)
    except (HTTPException, ClientDisconnected):
        raise  # says nothing about the model
    except Exception as err:
        _record_failure(model, err)
        raise
    _state.update(failures=0, last_error=None)
    return result


def _run_whisper(m, audio: np.ndarray, opts: WhisperOptions, watch: DisconnectWatch) -> tuple[list[dict], str]:
    lang = None if opts.language == "auto" else opts.language
    supported = getattr(m, "supported_languages", None)
    if lang and supported and lang not in supported:
        raise HTTPException(400, f"Model {opts.model!r} does not support language {lang!r}.")
    hints = {"hotwords": opts.vocabulary.strip()} if opts.vocabulary.strip() else {}
    # Prefer the batched pipeline (parallel VAD segments, 1.7-2.6x faster);
    # fall back to the plain model when batching is off/unavailable.
    batched = get_batched(m)
    if batched is not None:
        # Returns each chunk of up to 30 s as one segment. Not cured with
        # without_timestamps=False: Whisper then stops at the last sentence it
        # considers finished, and unlike the plain model the batched pipeline
        # doesn't go back for the rest of the chunk, so that speech is lost.
        segments, info = batched.transcribe(
            audio, language=lang, word_timestamps=True, batch_size=_resolve_batch_size(), **hints)
    else:
        segments, info = m.transcribe(audio, language=lang, word_timestamps=True, **hints)
    nested = []
    for seg in segments:  # lazy: the actual inference runs while iterating
        watch.poll()
        nested.append(_segment_dict(seg))
    if batched is not None and opts.sentences:
        nested = [sentence for seg in nested for sentence in split_sentences(seg)]
    return nested, getattr(info, "language", opts.language)


@contextmanager
def _inference_slot() -> Iterator[None]:
    """One of the STT_MAX_CONCURRENCY slots, or the full queue's "busy" reply
    when none comes free within STT_QUEUE_WAIT_SECONDS."""
    slots = _inference_slots
    if not slots.acquire(timeout=STT_QUEUE_WAIT_SECONDS):
        log.warning("Refused a transcription: no free slot within %g s", STT_QUEUE_WAIT_SECONDS)
        raise HTTPException(503, BUSY, headers={"Retry-After": str(BUSY_RETRY_AFTER_SECONDS)})
    try:
        yield
    finally:
        slots.release()


@contextmanager
def _labelling_turn(watch: DisconnectWatch) -> Iterator[None]:
    """The labelling slot, however long that takes: another recording can hold
    it for hours, and Parley allows these requests hours, but few "busy"
    replies. A client that leaves meanwhile gives up its place."""
    while not _labelling_slot.acquire(timeout=DISCONNECT_POLL_SECONDS):
        watch.check()
    try:
        yield
    finally:
        _labelling_slot.release()


def _transcribe_plain(upload: BinaryIO, opts: WhisperOptions, watch: DisconnectWatch) -> dict:
    with _inference_slot():
        watch.check()
        audio = _decode_upload(upload, _length_limit(with_speakers=False))
        return build_response(*_whisper_segments(audio, opts, watch))


def _transcribe_with_speakers(upload: BinaryIO, opts: WhisperOptions, watch: DisconnectWatch,
                              speaker_bounds: tuple[Optional[int], Optional[int]]) -> dict:
    """WhisperX-style: faster-whisper transcript, then alignment + speakers."""
    # The speaker model (GB-scale, may download) loads before taking any slot,
    # so a slow first load never holds one; it also refuses with a 400 early.
    diarization.get_labeller()
    # Decode only once this request may label: a waiting request holds no audio.
    with _labelling_turn(watch), _inference_slot():
        watch.check()
        audio = _decode_upload(upload, _length_limit(with_speakers=True))
        watch.check()
        segments, detected = _whisper_segments(audio, opts, watch)
        watch.check()
        labelled = diarization.label_speakers(segments, audio, detected, *speaker_bounds)
    return build_response(labelled, detected, with_speakers=True)


# Plain `def` (audit B1): FastAPI runs sync endpoints in its threadpool, so the
# event loop stays free. The request guard (request_guard.py) has already
# checked the key, the body size and the queue before the upload was parsed.
@app.post("/transcribe")
def transcribe(request: Request, file: UploadFile = File(...), model: str = Form("small"),
               language: str = Form("auto"),
               vocabulary: Annotated[str, Form(max_length=131072)] = "",
               diarize: Annotated[bool, Form()] = False,
               min_speakers: Annotated[Optional[int], Form()] = None,
               max_speakers: Annotated[Optional[int], Form()] = None):
    _validate(model, language)
    _validate_speakers(min_speakers, max_speakers)
    _validate_upload_size(file)
    opts, watch = WhisperOptions(model, language, vocabulary, sentences=not diarize), DisconnectWatch(request)
    try:
        if not diarize:
            return _transcribe_plain(file.file, opts, watch)
        diarization.check_available()  # cheap: before any audio work
        return _transcribe_with_speakers(file.file, opts, watch, (min_speakers, max_speakers))
    except diarization.DiarizationUnavailable as err:
        raise HTTPException(400, DIARIZATION_UNAVAILABLE + str(err)) from err
    except ClientDisconnected as err:
        log.info("Client disconnected; stopped its transcription early")
        raise HTTPException(CLIENT_CLOSED_REQUEST, "Client closed the request.") from err


def _configure_logging() -> None:
    """Print the sidecar's own INFO messages; libraries stay at WARNING.
    uvicorn only sets up its own loggers."""
    logging.basicConfig(format="%(levelname)s: %(name)s: %(message)s")
    log.setLevel(logging.INFO)


if __name__ == "__main__":
    import uvicorn
    _configure_logging()
    uvicorn.run(
        app,
        host=_env_text("STT_HOST", "127.0.0.1"),
        port=_env_int("STT_PORT", 8000, minimum=0),
    )
