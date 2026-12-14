"""Offline voice: the screen streams microphone audio here and everything is understood on this
computer. No audio leaves the house and nothing is recorded.

How listening works:
  1. A small Vosk recognizer that only knows the wake words listens all the time. Limiting it
     to those words makes the wake word much more reliable and stops false wake-ups.
  2. After the wake word, the command is captured until you stop talking (end-of-speech
     detection that adapts to the room's background noise).
  3. The command is turned into text by Whisper when "Better recognition" is installed (far more
     accurate, and given the names of your lights, lists and people as hints), otherwise by Vosk.
Replies are spoken by Piper. With the wake word "Jarvis", replies use a British butler voice and
manner.
"""
import asyncio
import io
import json
import logging
import os
import random
import re
import subprocess
import sys
import time
import urllib.request
import wave
import zipfile
from array import array
from pathlib import Path

from aiohttp import WSMsgType, web

from . import commands, store

log = logging.getLogger("voice")

MODELS_DIR = os.path.join(store.DATA_DIR, "models")
VOSK_NAME = "vosk-model-small-en-us-0.15"
VOSK_URL = f"https://alphacephei.com/vosk/models/{VOSK_NAME}.zip"
PIPER_VOICE = "en_US-lessac-medium"
JARVIS_VOICE = "en_GB-alan-medium"        # a British male voice (a generic Piper voice, not an actor's)
WHISPER_SIZES = {"better": "base.en", "best": "small.en"}
RATE = 16000
COMMAND_MAX = 8.0       # longest command, seconds
WAIT_FOR_SPEECH = 4.0   # give up if nothing is said this long after the wake word
END_SILENCE = 0.8       # this much quiet after speaking ends the command

WAKE_WORDS = {  # what the user picks -> spellings the recognizer may produce
    "computer": ["computer"],
    "hey display": ["hey display", "a display", "hey this play", "display"],
    "assistant": ["assistant"],
    "alexa": ["alexa", "alexis", "alex a"],
    "jarvis": ["jarvis", "jarvis's", "jervis", "travis", "jar vis"],
}


def vosk_path():
    return os.path.join(MODELS_DIR, VOSK_NAME)


def piper_path(voice=PIPER_VOICE):
    return os.path.join(MODELS_DIR, f"{voice}.onnx")


def whisper_dir():
    return os.path.join(MODELS_DIR, "whisper")


def whisper_installed():
    import importlib.util
    return importlib.util.find_spec("faster_whisper") is not None


def whisper_ready(size):
    """True when the Whisper model of this size has been downloaded."""
    root = Path(whisper_dir())
    return whisper_installed() and any(root.glob(f"models--*faster-whisper-{size}/snapshots/*/model.bin"))


def models_ready():
    return {"speech_to_text": os.path.isdir(vosk_path()), "voice": os.path.exists(piper_path()),
            "jarvis_voice": os.path.exists(piper_path(JARVIS_VOICE)),
            "whisper": {k: whisper_ready(v) for k, v in WHISPER_SIZES.items()}}


def download_models(progress=print, what=("base",)):
    """Downloads what voice needs, once. Safe to run again.
    base: Vosk (40 MB) + the standard voice (60 MB); jarvis: the British voice (60 MB);
    better / best: Whisper (installs faster-whisper, then a 150 MB / 500 MB model)."""
    os.makedirs(MODELS_DIR, exist_ok=True)
    if "base" in what and not os.path.isdir(vosk_path()):
        progress("Downloading speech recognition (40 MB)…")
        tmp = os.path.join(MODELS_DIR, "vosk.zip")
        urllib.request.urlretrieve(VOSK_URL, tmp)
        with zipfile.ZipFile(tmp) as z:
            z.extractall(MODELS_DIR)
        os.remove(tmp)
    for voice, key, label in ((PIPER_VOICE, "base", "the voice"), (JARVIS_VOICE, "jarvis", "the Jarvis voice")):
        if key in what and not os.path.exists(piper_path(voice)):
            progress(f"Downloading {label} (60 MB)…")
            from piper.download_voices import download_voice
            download_voice(voice, Path(MODELS_DIR))
    for key, size in WHISPER_SIZES.items():
        if key in what and not whisper_ready(size):
            if not whisper_installed():
                progress("Installing better recognition (Whisper)…")
                r = subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "faster-whisper>=1.0"],
                                   capture_output=True, text=True, timeout=1800)
                if r.returncode != 0:
                    raise RuntimeError("Couldn't install Whisper: " + ((r.stderr or r.stdout).strip().splitlines() or ["pip failed"])[-1])
                import importlib
                importlib.invalidate_caches()
            progress(f"Downloading the Whisper model ({'150' if size == 'base.en' else '500'} MB)…")
            from faster_whisper import WhisperModel
            WhisperModel(size, device="cpu", compute_type="int8", download_root=whisper_dir())
    progress("Voice models ready.")


# --------------------------------------------------------------------------- Jarvis manner
DONE_OPENERS = ["Right away, {t}.", "Very good, {t}.", "As you wish, {t}.", "Done, {t}.", "Of course, {t}."]
ACTIONS = ("Turned ", "Added ", "Removed ", "Timer set", "Note posted", "Here", "Timer cancelled")


def jarvis(say, title="sir"):
    """Rephrase a reply in a polite British-butler manner."""
    if not say:
        return say
    t = title or ""
    sir = f", {t}" if t else ""
    if say.startswith("Sorry, I didn't understand"):
        rest = say.split(".", 1)[1].strip() if "." in say else ""
        return f"My apologies{sir}, I didn't quite catch that. {rest}".strip()
    if say.startswith("Sorry, "):
        rest = say[len("Sorry, "):]
        return f"I'm afraid {rest}".rstrip(".") + f"{sir}."
    if say.startswith(ACTIONS) or " timer set for " in say or " set to " in say or " for dinner " in say:
        opener = random.choice(DONE_OPENERS).format(t=t) if t else random.choice(["Right away.", "Very good.", "Done."])
        return f"{opener} {say}"
    first, dot, rest = say.partition(". ")
    if first.endswith("."):
        first = first[:-1]
    if first.endswith("?"):
        return say
    return f"{first}{sir}.{(' ' + rest) if rest else ''}"


def persona(cfg):
    vc = cfg.get("voice", {})
    return "jarvis" if vc.get("wake") == "jarvis" else None


def style(cfg, result):
    if persona(cfg) == "jarvis" and result.get("say"):
        result = dict(result, say=jarvis(result["say"], cfg.get("voice", {}).get("title", "sir")))
    return result


# --------------------------------------------------------------------------- engine
class VoiceEngine:
    def __init__(self):
        self.model = None
        self.tts = {}
        self.whisper = None
        self.whisper_size = None
        self.status = "idle"     # idle | downloading | ready | error | missing
        self.message = ""
        self._load_lock = asyncio.Lock()
        self._whisper_lock = asyncio.Lock()

    async def ensure_loaded(self):
        async with self._load_lock:
            if self.model is not None:
                return True
            if not models_ready()["speech_to_text"]:
                self.status, self.message = "missing", "Voice models aren't downloaded yet (Setup → Voice)."
                return False
            loop = asyncio.get_running_loop()

            def load():
                from vosk import Model, SetLogLevel
                SetLogLevel(-1)
                return Model(vosk_path())
            self.model = await loop.run_in_executor(None, load)
            self.status, self.message = "ready", ""
            return True

    async def download(self, what=("base",)):
        if self.status == "downloading":
            return
        self.status = "downloading"
        loop = asyncio.get_running_loop()

        def progress(msg):
            self.message = msg
        try:
            await loop.run_in_executor(None, lambda: download_models(progress, what))
            self.status = "idle"
            await self.ensure_loaded()
        except Exception as exc:  # noqa: BLE001
            log.exception("Model download failed")
            self.status, self.message = "error", f"Download failed: {exc}"

    async def load_whisper(self, accuracy):
        """The Whisper model for this accuracy setting, or None (then Vosk is used)."""
        size = WHISPER_SIZES.get(accuracy)
        if not size or not whisper_ready(size):
            return None
        async with self._whisper_lock:
            if self.whisper_size != size:
                def load():
                    from faster_whisper import WhisperModel
                    return WhisperModel(size, device="cpu", compute_type="int8", download_root=whisper_dir(),
                                        cpu_threads=max(1, (os.cpu_count() or 2)))
                self.whisper = await asyncio.get_running_loop().run_in_executor(None, load)
                self.whisper_size = size
        return self.whisper

    async def transcribe(self, accuracy, pcm, hints):
        """Whisper text for 16 kHz mono int16 audio, or None if Whisper isn't set up."""
        model = await self.load_whisper(accuracy)
        if model is None:
            return None

        def run():
            import numpy as np
            audio = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
            segments, _ = model.transcribe(audio, language="en", beam_size=1, vad_filter=False,
                                           without_timestamps=True, initial_prompt=hints or None,
                                           condition_on_previous_text=False)
            return " ".join(s.text for s in segments)
        return await asyncio.get_running_loop().run_in_executor(None, run)

    async def speak(self, text, voice=PIPER_VOICE):
        """WAV bytes for the reply, or None if the Piper voice isn't available."""
        if not os.path.exists(piper_path(voice)):
            voice = PIPER_VOICE
            if not os.path.exists(piper_path(voice)):
                return None
        loop = asyncio.get_running_loop()

        def synth():
            if voice not in self.tts:
                from piper import PiperVoice
                self.tts[voice] = PiperVoice.load(piper_path(voice))
            buf = io.BytesIO()
            with wave.open(buf, "wb") as w:
                self.tts[voice].synthesize_wav(text, w)
            return buf.getvalue()
        return await loop.run_in_executor(None, synth)


def find_wake(text, wake):
    """Returns the text after the wake word, or None if the wake word isn't in it."""
    for spelling in WAKE_WORDS.get(wake, [wake]):
        idx = f" {text} ".find(f" {spelling} ")
        if idx >= 0:
            return text[idx + len(spelling):].strip(" ,.")
    return None


def clean(text, wake):
    """Whisper writes 'Turn off the kitchen lights.' -> 'turn off the kitchen lights'."""
    text = text.lower().replace("’", "'")
    text = re.sub(r"[^\w%' ]+", " ", text)
    text = " ".join(text.split())
    text = re.sub(r"\bturn of\b", "turn off", text)   # a common mishearing
    after = find_wake(text, wake)
    if after is not None and text.startswith(tuple(WAKE_WORDS.get(wake, [wake]))):
        text = after
    return text


def hints_for(app):
    """Names Whisper should expect: devices, lists, people, cameras."""
    from . import devices
    cfg = app["cfg"]
    names = list(devices.LAST_NAMES)[:40]
    lists = [l["name"] for l in store.load_lists()["lists"]]
    people = [p["name"] for p in cfg.get("people", [])]
    return ("Commands for a home display, like: turn off the kitchen lights, add milk to the grocery list, "
            "set a timer for ten minutes, what's on the calendar tomorrow. "
            f"Lights and plugs: {', '.join(names)}. Lists: {', '.join(lists)}. People: {', '.join(people)}.")


def rms(frame):
    a = array("h", frame)
    if not a:
        return 0.0
    return (sum(x * x for x in a[::4]) / len(a[::4])) ** 0.5


async def websocket(request):
    """One connection per open screen. The client sends 16 kHz mono 16-bit audio as binary frames
    (100 ms each), and JSON {"type": "listen"} when the mic button is tapped."""
    app = request.app
    engine: VoiceEngine = app["voice"]
    ws = web.WebSocketResponse(heartbeat=30, max_msg_size=1 << 20)
    await ws.prepare(request)
    if not await engine.ensure_loaded():
        await ws.send_json({"type": "unavailable", "message": engine.message})
        await ws.close()
        return ws

    from vosk import KaldiRecognizer
    loop = asyncio.get_running_loop()

    def in_vocab(phrase):
        try:
            return all(engine.model.vosk_model_find_word(w) >= 0 for w in phrase.split())
        except Exception:  # noqa: BLE001
            return True

    def wake_recognizer(wake):
        # Only the wake word (and its sound-alikes the model knows) can be heard: far fewer misses
        # and false wake-ups than listening for every word. Falls back to open listening.
        spellings = [s for s in WAKE_WORDS.get(wake, [wake]) if in_vocab(s)]
        if not spellings:
            return KaldiRecognizer(engine.model, RATE)
        return KaldiRecognizer(engine.model, RATE, json.dumps(spellings + ["[unk]"]))

    wake = app["cfg"].get("voice", {}).get("wake", "computer")
    wake_rec = wake_recognizer(wake)
    cmd_rec = KaldiRecognizer(engine.model, RATE)
    log.info("Screen connected for voice (wake word: %s)", wake)

    st = {"capturing": False, "started": 0.0, "speech_at": 0.0, "heard_speech": False,
          "buf": bytearray(), "busy": False, "floor": 300.0}

    def start_capture():
        st.update(capturing=True, started=time.monotonic(), speech_at=0.0, heard_speech=False, buf=bytearray())
        cmd_rec.Reset()

    async def finish_capture():
        st["capturing"] = False
        st["busy"] = True
        try:
            cfg = app["cfg"]
            final = json.loads(cmd_rec.FinalResult()).get("text", "")
            text = None
            accuracy = cfg.get("voice", {}).get("accuracy", "better")
            if st["heard_speech"] and accuracy in WHISPER_SIZES:
                try:
                    text = await engine.transcribe(accuracy, bytes(st["buf"]), hints_for(app))
                except Exception:  # noqa: BLE001
                    log.exception("Whisper failed; using Vosk's text")
            text = clean(text if text is not None else final, cfg.get("voice", {}).get("wake", "computer"))
            if not text:
                await ws.send_json({"type": "sleep"})
                return
            log.info("Voice command: %s", text)
            await ws.send_json({"type": "heard", "text": text})
            try:
                result = await commands.handle(app, text)
            except Exception as exc:  # noqa: BLE001
                log.exception("Voice command failed: %s", text)
                result = {"say": f"Sorry, something went wrong. {exc}"}
            await ws.send_json(dict(style(cfg, result), type="reply"))
        finally:
            st["busy"] = False
            wake_rec.Reset()

    try:
        async for msg in ws:
            cfg = app["cfg"]
            now_wake = cfg.get("voice", {}).get("wake", "computer")
            if now_wake != wake:                       # wake word changed in Setup
                wake, wake_rec = now_wake, wake_recognizer(now_wake)
            if msg.type == WSMsgType.TEXT:
                data = json.loads(msg.data)
                if data.get("type") == "listen" and not st["busy"]:
                    start_capture()
                    await ws.send_json({"type": "wake"})
                continue
            if msg.type != WSMsgType.BINARY or st["busy"]:
                continue
            frame = msg.data
            level = rms(frame)
            now = time.monotonic()

            if not st["capturing"]:
                # learn the room's background noise while nobody is giving a command
                st["floor"] = st["floor"] * 0.95 + min(level, st["floor"] * 3) * 0.05
                done = await loop.run_in_executor(None, wake_rec.AcceptWaveform, frame)
                said = json.loads(wake_rec.Result() if done else wake_rec.PartialResult())
                said = said.get("text" if done else "partial", "")
                if find_wake(said, wake) is not None:
                    wake_rec.Reset()
                    start_capture()
                    await ws.send_json({"type": "wake"})
                continue

            # capturing a command
            st["buf"].extend(frame)
            speaking = level > max(st["floor"] * 2.5, 350)
            if speaking:
                st["heard_speech"] = True
                st["speech_at"] = now
            await loop.run_in_executor(None, cmd_rec.AcceptWaveform, frame)
            partial = json.loads(cmd_rec.PartialResult()).get("partial", "")
            if partial and partial != st.get("last_partial"):
                st["last_partial"] = partial
                await ws.send_json({"type": "partial", "text": clean(partial, wake)})
            elapsed = now - st["started"]
            if not st["heard_speech"] and elapsed > WAIT_FOR_SPEECH:
                st["capturing"] = False
                await ws.send_json({"type": "sleep"})
            elif (st["heard_speech"] and now - st["speech_at"] > END_SILENCE) or elapsed > COMMAND_MAX:
                asyncio.ensure_future(finish_capture())
    finally:
        del wake_rec, cmd_rec
    return ws


def setup_routes(app):
    async def status(request):
        eng = request.app["voice"]
        return web.json_response({"ok": True, "data": {"models": models_ready(), "status": eng.status,
                                                       "message": eng.message, "wakes": list(WAKE_WORDS),
                                                       "whisper_installed": whisper_installed()}})

    async def download(request):
        try:
            body = await request.json()
        except Exception:  # noqa: BLE001
            body = {}
        what = tuple(w for w in (body.get("what") or ["base"]) if w in ("base", "jarvis", "better", "best"))
        asyncio.ensure_future(request.app["voice"].download(what or ("base",)))
        return web.json_response({"ok": True})

    async def say(request):
        text = request.query.get("text", "")[:500]
        voice = JARVIS_VOICE if persona(request.app["cfg"]) == "jarvis" else PIPER_VOICE
        wav = await request.app["voice"].speak(text, voice) if text else None
        if wav is None:
            raise web.HTTPNotFound()
        return web.Response(body=wav, content_type="audio/wav", headers={"Cache-Control": "no-store"})

    async def ask(request):
        """Type a command instead of speaking it (handy for testing)."""
        body = await request.json()
        result = await commands.handle(request.app, body.get("text", ""))
        return web.json_response({"ok": True, "data": style(request.app["cfg"], result)})

    app["voice"] = VoiceEngine()

    async def fetch_upgrades(app):
        """Displays that already use voice get the better recognizer (and the Jarvis voice when
        Jarvis is the wake word) in the background, without anyone touching Setup."""
        vc = app["cfg"].get("voice", {})
        ready = models_ready()
        if not vc.get("enabled") or not ready["speech_to_text"]:
            return
        want = []
        acc = vc.get("accuracy", "better")
        if acc in WHISPER_SIZES and not ready["whisper"][acc]:
            want.append(acc)
        if vc.get("wake") == "jarvis" and not ready["jarvis_voice"]:
            want.append("jarvis")
        if want:
            log.info("Fetching voice upgrades: %s", want)
            await asyncio.sleep(30)
            await app["voice"].download(tuple(want))
    async def start_upgrades(app):
        asyncio.ensure_future(fetch_upgrades(app))
    app.on_startup.append(start_upgrades)
    app.router.add_get("/api/voice/ws", websocket)
    app.router.add_get("/api/voice/status", status)
    app.router.add_post("/api/voice/download", download)
    app.router.add_get("/api/voice/say", say)
    app.router.add_post("/api/voice/ask", ask)


if __name__ == "__main__":  # python -m server.voice  -> download the models
    download_models()
