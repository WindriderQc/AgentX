"""Pocket TTS worker: the cloned-voice worker protocol, served on the processor.

It uses the shared HTTP protocol and reference loader in ``cloned_voice_worker``,
so the speech service reaches it through
the same ``VOXCPM_BASE_URL`` and nothing else changes for a caller. Run with the
optional requirements-pocket.txt environment. One model is loaded per requested
language; audio and request text are never written to disk. No graphics memory
is used.
"""
from __future__ import annotations

import argparse
from http.server import ThreadingHTTPServer
import threading

import numpy as np

from app.tts.cloned_voice_worker import Worker, handler_for, load_voices

MODEL = "kyutai/pocket-tts"
# The model's default end-of-speech threshold (-4) ends about one sentence in
# three early with a cloned voice; 0 keeps the endings. Lower values cut more.
EOS_THRESHOLD = 0.0

# Each Pocket language is its own model checkpoint; the worker declares the
# languages it loaded, and every request is routed to the one for its language.
LANGUAGE_CODES = {"french": "fr", "english": "en"}
CODE_TO_LANGUAGE = {code: name for name, code in LANGUAGE_CODES.items()}
# Warm-up speaks one short sentence per declared language, so a first request
# is never a cold one.
WARMUP_TEXT = {"fr": "Bonjour. On peut continuer tranquillement.",
               "en": "Hello. We can continue comfortably."}


def stream_voice(model, state, text: str):
    """Yield the model's audio as float32 arrays; stop the model when the reader stops."""
    stop = threading.Event()
    try:
        for chunk in model.generate_audio_stream(state, text, stop=stop):
            audio = chunk.detach().float().cpu().numpy() if hasattr(chunk, "detach") else np.asarray(chunk)
            yield np.asarray(audio, dtype="<f4").reshape(-1)
    finally:
        # A closed or abandoned generator must not leave the model generating.
        stop.set()


def make_language_router(models, states, default_language):
    """Return ``generate(text, voice, language)`` routing each request to its language's model.

    ``models`` and ``states`` map a Pocket language name to the loaded model and
    its per-voice reference states. An empty or unmapped language falls back to
    ``default_language``; a request is never spoken by another language's model
    silently beyond that fallback.
    """
    def generate(text, voice, language=""):
        name = CODE_TO_LANGUAGE.get(language, default_language)
        if name not in models:
            name = default_language
        yield from stream_voice(models[name], states[name][voice], text)
    return generate


def voice_presets(entries, languages, references, catalog):
    """Only a known, built-in voice may replace a reference for one language."""
    presets = {}
    for entry in entries:
        code, _, mapping = entry.partition(":")
        voice, _, preset = mapping.partition("=")
        language = CODE_TO_LANGUAGE.get(code)
        if language not in languages or voice not in references or preset not in catalog:
            raise ValueError("Expected an enabled language, configured voice id and built-in preset")
        key = (language, voice)
        if key in presets:
            raise ValueError("Repeated preset for the same language and voice")
        presets[key] = preset
    return presets


def prepare_states(model, language, references, presets):
    return {
        voice: model.get_state_for_audio_prompt(
            presets.get((language, voice), reference["options"]["reference_wav_path"])
        )
        for voice, reference in references.items()
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--voices-dir", required=True,
                        help="directory of <id>.wav references (+ optional <id>.name label)")
    parser.add_argument("--voice", default="nestor-a", help="default voice id among the references")
    parser.add_argument("--language", default="french", choices=("french", "english", "both"),
                        help="Pocket TTS language model (default: french; 'both' serves fr and en)")
    parser.add_argument("--preset", action="append", default=[], metavar="CODE:ID=NAME",
                        help="use a built-in Pocket voice for one language and voice id (repeatable)")
    parser.add_argument("--eos-threshold", type=float, default=EOS_THRESHOLD,
                        help=f"end-of-speech threshold (default: {EOS_THRESHOLD})")
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8092)
    parser.add_argument("--no-end-fade", action="store_true",
                        help="diagnostic: send the last generated chunk without softening")
    args = parser.parse_args()
    # A transcript beside a reference is ignored: this engine clones from the audio alone.
    references = load_voices(args.voices_dir)
    if not references:
        parser.error("--voices-dir holds no <id>.wav reference")
    default = args.voice if args.voice in references else next(iter(references))

    from pocket_tts import TTSModel
    requested = ("french", "english") if args.language == "both" else (args.language,)
    presets = {}
    if args.preset:
        # Use the same catalog as the pinned Pocket library. Other strings
        # could be interpreted by get_state_for_audio_prompt as paths or URLs.
        from pocket_tts.utils.utils import _ORIGINS_OF_PREDEFINED_VOICES
        try:
            presets = voice_presets(args.preset, requested, references, _ORIGINS_OF_PREDEFINED_VOICES)
        except ValueError as error:
            parser.error(str(error))
    models = {}
    states = {}
    # Reading a reference takes seconds; do it once per voice and language, before accepting speech.
    for name in requested:
        model = TTSModel.load_model(language=name, eos_threshold=args.eos_threshold)
        models[name] = model
        states[name] = prepare_states(model, name, references, presets)
        for (language, voice), preset in presets.items():
            if language == name:
                print(f"[pocket] language={LANGUAGE_CODES[name]} voice={voice} preset={preset}", flush=True)
    rates = {int(model.sample_rate) for model in models.values()}
    if len(rates) > 1:
        raise SystemExit("pocket: the requested languages load models at different sample rates")

    generate = make_language_router(models, states, requested[0])
    worker = Worker(generate, default, {key: value["name"] for key, value in references.items()},
                    soften_final=not args.no_end_fade, sample_rate=rates.pop(), model=MODEL, tag="pocket",
                    languages=tuple(LANGUAGE_CODES[name] for name in requested))
    server = ThreadingHTTPServer((args.bind, args.port), handler_for(worker))
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        for voice in references:  # each voice once per language, so a first request is not a cold one
            for code in worker.languages:
                for _ in generate(WARMUP_TEXT[code], voice, code):
                    pass
        worker.ready = True
        print(f"[pocket] ready voices={','.join(references)} default={default} languages={','.join(worker.languages)} rate={worker.sample_rate}", flush=True)
        while True:
            worker.execute(worker.pending.get())
    finally:
        worker.ready = False
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
