# Speech service

This directory holds AgentX's local speech service (VoiX) and its
optional spoken-controls adapter. The service turns audio into text
(faster-whisper) and text into audio (Kokoro, Windows SAPI, or an optional
Pocket TTS cloned voice) for AgentX Core, on the instance's voice host.

It owns no conversation, memory, microphone or speaker. Spoken conversation runs
in the Household page: the browser captures and plays audio, Core owns the turn
and its memory, and this service only transcribes and synthesizes.

## What it serves

Core reaches the service through `VOIX_BASE_URL` (and `VOIX_FALLBACK_URL`).

| Route | Purpose |
| --- | --- |
| `GET /health`, `GET /api/health`, `GET /version` | Liveness, version and startup warm-up state |
| `GET /api/voices` | Installed voices and engines; never loads a model |
| `GET /assets/voice-audio.js` | Browser player for the streamed audio protocol |
| `POST /v1/audio/transcriptions` | One uploaded utterance to text (`language` accepts `auto`, `fr`, `fr-CA`, `en`, `fr-en`) |
| `GET /v1/audio/long-transcriptions/capabilities` | Optional URL transcription support, limits and active work |
| `POST /v1/audio/long-transcriptions` | Start a queued YouTube transcription with a stable UUID |
| `GET /v1/audio/long-transcriptions/{job_id}`, `POST /v1/audio/long-transcriptions/{job_id}/cancel` | Read the durable attempt or request its cancellation |
| `POST /api/stt/warm`, `POST /api/preload-stt` | Wake or load recognition ahead of an utterance |
| `POST /api/tts`, `POST /v1/audio/speech` | Text to one audio file (`wav`, `mp3`, `flac`, `ogg`, `opus`) |
| `POST /api/tts/stream` | Text to `voix-pcm-v1` NDJSON audio frames |
| `GET /v1/models` | The active recognition model |
| `GET /config`, `POST /config` | Speech choices only: engine, default language, per-language voices |
| `POST /diagnostics/tts-smoke` | One synthesis, timed, without returning audio |

For [long transcriptions](../../docs/LOCAL_TRANSCRIPTIONS.md), install
`requirements-long.txt` and set `VOIX_LONG_TRANSCRIPTIONS_DIR` to an absolute
private directory outside the checkout. This path holds durable receipts
and results. Unlike an uploaded utterance, a URL job uses temporary audio
files during download and decoding. It shares the recognition lane.
Use Core's queue for execution and reconcile a lost response by the same ID.

`/health` answers `status`, `version`, `warmup`, current `recognition` state and a constant `running: false`
kept for callers written for the earlier service. Uploaded audio is decoded in
memory and never stored; logs carry sizes and timings, never text.
Recognition serializes model loads and decoding, including optional warm-up, so
uploads cannot overlap GPU inference on the same Whisper model. Warm-up skips a
busy recognizer and never runs the expensive CPU fallback. A CUDA failure keeps
the current utterance on CPU, then makes the configured GPU eligible for retry
after 30 seconds. Consecutive CUDA failures back off to at most five minutes.
The next upload or eligible warm-up tries recovery; discovery never invokes a
model. A successful decode restores GPU preference and releases cached CPU
weights. Explicit CPU deployments stay on CPU. `/health` remains HTTP 200 for
liveness but reports `status: degraded` during GPU fallback; `/v1/models` also
reports the active backend, failure category and retry delay. Logs record safe
CUDA failure categories and recovery, without exception payloads or transcripts.
Uploaded transcription requires confident speech before decoding words; audio
with no detected speech returns empty text. `WHISPER_VAD_THRESHOLD` tunes that
probability threshold. Weaker phonemes remain accepted after speech starts, and
400 ms of padding preserves word boundaries. Recognized words are not rejected
for naming a website. Qualify noise and short/quiet speech together before
changing the threshold on an instance.

On short uploads, both `fr-CA` and `fr_CA` select Whisper's `fr` decoder with
the configured French initial prompt. The optional controls endpoint uses the
same mapping for ordinary speech. The JSON response echoes the requested locale
in `language` and reports the canonical code `fr` in `recognition.requestedLanguage`.

Recognition responses optionally include `recognition` evidence: requested versus
decoded language, whether language was requested/detected/constrained, audio and
post-VAD duration, queue/decode milliseconds, actual device/compute type, segment
count and available decoder statistics. These statistics are diagnostics, not
calibrated word confidence; missing values stay absent. Scores alone never
rewrite words. For short French player speech, the optional acoustic review
can check uncertain words against an unprompted reading. On CUDA the
resident decoder processes the original and any gain-adjusted recording in
one batch. Each view needs its own speech detection, complete timing and
matching words. A busy decoder or disagreement preserves the transcript.
`videoReviewMs` measures this check even if nothing changes.
`videoAcousticReview` reports an applied correction. CPU recognition keeps
its independent acoustic check.

The browser's existing ephemeral audio review keeps
requested and decoded language separate and distinguishes an early recognition
clip from the complete capture. It clears this evidence with the clip.
Household can also retain a bounded scalar copy on the same canonical turn;
that journal does not retain the audio or another copy of the transcript.
The response's `recognitionId` correlates this attempt with content-free service
lifecycle logs. Server completion does not prove that a client received the
response, a model turn ran, or speech played on a device.

Recognition has two independent, process-local admission lanes. Each admits at
most **four** requests, starting before multipart parsing, and uses at most
**two** executor threads. Normal transcription, preload and warm share one lane;
the optional controls adapter uses the other for its CPU detector, then transfers
non-commands to normal recognition. A full normal lane cannot occupy Stop's
lane or the default synthesis executor. A full lane returns `503 STT_BUSY` with
`Retry-After: 1` before reading another upload or submitting another job.

A disconnected request cancels queued work and is checked before lazy segment
decoding. For uploaded recognition, `WHISPER_QUEUE_TIMEOUT_SECONDS` bounds
executor and inference-lock waiting through one shared deadline (default 120 seconds, matching the existing
browser proxy budget); expiration returns `503 STT_BUSY`. A native kernel already
running finishes normally. Its permit stays occupied until both the real worker
and its HTTP waiter have ended; cancelling an asyncio task does not free a
running thread. Lifecycle logs distinguish executor queue/start/finish by request
ID, without audio, words or filenames. `recognition.queueMs` still measures only
the Whisper lock wait, not the entire executor/transport wait.
Preload also has bounded admission and executor waiting; its model initialization
is not forcibly interrupted.

These limits cover VoiX recognition uploads and jobs, not all upstream Core HTTP
buffers, synthesis requests, compressed-audio expansion or a per-device quota.
No acoustic threshold, language, lexicon or model is changed by admission.

Transcription JSON identifies the recognizer that actually ran in `model` and
`effectiveModel`. `requestedModel` retains an optional client hint; that hint
does not load or select a different Whisper model. A standalone structured Stop
names `vosk-command` and never starts Whisper.

A synthesis request names its own `tts_provider`, `language` and `voice`; the
applied choice comes back in `X-Voix-Provider`, `X-Voix-Voice` and
`X-Voix-Language`. An unavailable cloned-voice worker answers `503` before any audio:
the caller chooses another voice, the service never substitutes one
([docs/pocket-streaming.md](docs/pocket-streaming.md)).

## Install and start

Use the [heavy-work queue](../../docs/HEAVY_WORK_QUEUE.md) before live
qualification or a start that loads or warms models.

### One Pocket TTS engine

A Pocket-only instance uses `requirements-speech.txt` for this relay and
`requirements-pocket.txt` for its CPU worker. The relay keeps Whisper recognition
and its CUDA libraries; it does not need Kokoro or ONNX GPU synthesis. ONNX CPU
remains necessary for Whisper's speech detection.

Set `TTS_PROVIDER=voxcpm`, `TTS_POCKET_ONLY=true` and `VOXCPM_BASE_URL` to the
ready Pocket worker. The `voxcpm` id is the existing transport compatibility id;
the catalogue names the worker Pocket TTS. Only its voices appear, startup warms
that engine, and `/config` cannot reactivate a retired engine.

Old browser selections can be migrated with `TTS_VOICE_ALIASES`, a JSON object
such as `{"kokoro|ff_siwis":"helper"}`. A request naming a retired engine uses
the mapped Pocket reference, or the default reference when no mapping exists.
Applied response headers identify the actual engine and voice. This is a
migration to one engine, not a fallback; a failed Pocket worker returns an error.
Existing Pocket requests still require a configured reference. Instance voice
assignments should also be updated so agent settings name their current voices.

The worker loads one model per language and prepares a voice state per
`<id>.wav` reference for each loaded language. An optional `<id>.name`
provides the label. Restart the worker to discover new references. Qualify
short and long utterances in each language before changing voice assignments.
Worker health declares `languages` from `--language french|english|both`.
The catalogue and synthesis admission use this evidence. A French-only worker
is not advertised or dispatched as English. A worker without language evidence
cannot satisfy language-specific synthesis. Update the relay and worker together;
voice quality is still qualified separately on the actual devices.

### Optional CPU backup peer

[CPU backup packaging](docs/backup-peer.md) uses this same speech-only service,
Whisper CPU/int8 and Kokoro ONNX without CUDA or audio-device dependencies.
Qualify the peer before enabling failover in Core. The instance owns its lifecycle.

### Other existing deployments

Use Python 3.11 or newer on the voice host, from this directory:

```sh
python -m venv .venv
.venv/bin/pip install -r requirements.txt        # Windows: .venv\Scripts\pip
.venv/bin/python -m uvicorn app.service:app --host 0.0.0.0 --port 8091
```

`requirements.txt` includes the NVIDIA runtime wheels for GPU recognition and
synthesis; recognition falls back to CPU when CUDA is unavailable. The optional
spoken-controls adapter checks its bounded CPU grammar first; a recognized Stop
never starts or queues Whisper, including while another transcription is busy.
Mixed commands and questions retain the complete general transcription. Model files
are downloaded on first use into `cache/` and are never committed. Bind and
firewall the port for the local network only.

An instance with a qualified `VOIX_FALLBACK_URL` can set
`WHISPER_CPU_FALLBACK=false` on its GPU speech service. CUDA failure then returns
HTTP 503 immediately, including during the GPU recovery interval, so Core uses
its existing stateless backup instead of waiting for a local CPU decode. GPU
recovery remains request-driven and bounded. CPU-only services keep working;
the default remains CPU fallback for installations without a backup.

On Windows, `start.ps1` (or `start-voix.cmd`) starts the service in the
foreground and keeps `logs/voix.log`; `voix.ps1 status|start|stop|restart`
drives an instance-installed scheduled task named `VoiX-Autostart`.

Settings come from the environment, or from a `.env` file in this directory:
[voix.env.example](voix.env.example) lists them. Names of people and machines
are instance data. Give Whisper the instance's own names through
`WHISPER_HOTWORDS` and `WHISPER_INITIAL_PROMPT`, and its transcript corrections
through `VOIX_STT_CORRECTIONS_PATH`, a JSON file kept outside this repository:

```json
[{"pattern": "\\bcam+il+e?\\b", "replacement": "Camille"}]
```

Patterns are regular expressions matched without case. The built-in rules only
cover product names (Nestor, AgentX, OpenClaw, VoiX).

## Tests

```sh
cd integrations/voix
python -m pip install -r requirements-test.txt
python -m pytest -q
```

The pytest suite ignores the service `.env`, inherited speech settings and saved
speech preferences. `VOIX_SKIP_DOTENV=1` also disables dotenv loading for an
explicit standalone check; ordinary service startup still reads its own `.env`
and gives shell variables precedence.

These tests need no speech model and no GPU: engines are replaced by fakes, so
they cover the HTTP contract, request validation, the voice catalog, the stream
protocol and the cloned-voice worker logic. `node --test tests/voice-audio.test.cjs`
covers the browser player. Neither proves that a host transcribes or speaks:
qualify recognition, each engine and audible playback on the real voice host.

`python -m unittest discover -s integrations/voix -p 'test_*.py'`, run from the
repository root, runs the pure spoken-controls tests without any dependency.

## Local spoken controls (optional adapter)

This optional adapter adds a bounded command recognizer to the speech service
process. Vosk checks the complete mono PCM WAV for a standalone Stop/silence
command before general transcription starts. A recognized Stop never launches
Whisper; ordinary speech pays the bounded CPU classification pass then Whisper. Unknown
words and mixed requests retain Whisper, its language choice and its decoder.
Core remains the conversation and memory owner. No audio or transcript is
stored by this adapter.

Install `requirements-controls.txt` into the speech service's Python
environment. Download the Apache-2.0 French `vosk-model-small-fr-0.22` from the
[official model catalog](https://alphacephei.com/vosk/models) into an external
instance directory. Neither models nor machine settings belong in Git.

On Windows, the instance launcher invokes `start-controls.ps1` with `-VoiXRoot`
(the directory holding the service's `.venv`, normally this one) and
`-ModelDirectory`. On other hosts, put this directory on `PYTHONPATH`, set
`VOIX_CONTROL_MODEL_DIR`, then run `python -m uvicorn agentx_voix_controls:app`
in the same environment. The same process serves the routes above plus
`/v1/audio/transcriptions/controls`; `/api/voice-controls/status` reports
readiness.

Set `VOIX_SPOKEN_CONTROLS_ENABLED=true` in Core's external instance settings
only after the adapter is ready. Blank/false preserves the ordinary upload
endpoint. A structured `control: stop` resumes browser listening without a user
turn or spoken acknowledgement. Pending native cancellation still settles
before another turn. This is an endpoint command check, not an always-on wake
word.

Qualify positive commands, ordinary speech, short corrections, mixed requests
and silence against the installed model, then perform real microphone and
audible interruption acceptance.
