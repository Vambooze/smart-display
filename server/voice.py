"""Offline voice: the screen streams microphone audio here; Vosk turns it into text on this
computer, the wake word starts a command, and Piper speaks the answer. No audio leaves the house
and nothing is recorded."""
import asyncio
import io
import json
import logging
import os
import time
import urllib.request
import wave
import zipfile
from pathlib import Path

from aiohttp import WSMsgType, web

from . import commands, store

log = logging.getLogger("voice")

MODELS_DIR = os.path.join(store.DATA_DIR, "models")
VOSK_NAME = "vosk-model-small-en-us-0.15"
VOSK_URL = f"https://alphacephei.com/vosk/models/{VOSK_NAME}.zip"
PIPER_VOICE = "en_US-lessac-medium"
RATE = 16000
COMMAND_WINDOW = 8     # seconds to say the command after the wake word

WAKE_WORDS = {  # what the user picks -> spellings the recognizer may produce
    "computer": ["computer"],
    "hey display": ["hey display", "a display", "hey this play", "display"],
    "assistant": ["assistant"],
    "alexa": ["alexa", "alexis", "alex a"],
    "jarvis": ["jarvis", "jarvis's", "travis"],
}


def vosk_path():
    return os.path.join(MODELS_DIR, VOSK_NAME)


def piper_path():
    return os.path.join(MODELS_DIR, f"{PIPER_VOICE}.onnx")


def models_ready():
    return {"speech_to_text": os.path.isdir(vosk_path()), "voice": os.path.exists(piper_path())}


def download_models(progress=print):
    """Downloads the speech models (about 100 MB) once. Safe to run again."""
    os.makedirs(MODELS_DIR, exist_ok=True)
    if not os.path.isdir(vosk_path()):
        progress("Downloading speech recognition (40 MB)…")
        tmp = os.path.join(MODELS_DIR, "vosk.zip")
        urllib.request.urlretrieve(VOSK_URL, tmp)
        with zipfile.ZipFile(tmp) as z:
            z.extractall(MODELS_DIR)
        os.remove(tmp)
    if not os.path.exists(piper_path()):
        progress("Downloading the voice (60 MB)…")
        from piper_tts.download_voices import download_voice
        download_voice(PIPER_VOICE, Path(MODELS_DIR))
    progress("Voice models ready.")


class VoiceEngine:
    def __init__(self):
        self.model = None
        self.tts = None
        self.status = "idle"     # idle | downloading | ready | error
        self.message = ""
        self._load_lock = asyncio.Lock()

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

    async def download(self):
        if self.status == "downloading":
            return
        self.status = "downloading"
        loop = asyncio.get_running_loop()

        def progress(msg):
            self.message = msg
        try:
            await loop.run_in_executor(None, download_models, progress)
            self.status = "idle"
            await self.ensure_loaded()
        except Exception as exc:  # noqa: BLE001
            log.exception("Model download failed")
            self.status, self.message = "error", f"Download failed: {exc}"

    async def speak(self, text):
        """WAV bytes for the reply, or None if the Piper voice isn't available."""
        if not os.path.exists(piper_path()):
            return None
        loop = asyncio.get_running_loop()

        def synth():
            if self.tts is None:
                from piper_tts import PiperVoice
                self.tts = PiperVoice.load(piper_path())
            buf = io.BytesIO()
            with wave.open(buf, "wb") as w:
                self.tts.synthesize_wav(text, w)
            return buf.getvalue()
        return await loop.run_in_executor(None, synth)


def find_wake(text, wake):
    """Returns the text after the wake word, or None if the wake word isn't in it."""
    for spelling in WAKE_WORDS.get(wake, [wake]):
        idx = f" {text} ".find(f" {spelling} ")
        if idx >= 0:
            return text[idx + len(spelling):].strip(" ,.")
    return None


async def websocket(request):
    """One connection per open screen. Client sends 16 kHz mono 16-bit audio as binary frames,
    and JSON {"type": "listen"} when the mic button is tapped."""
    app = request.app
    engine: VoiceEngine = app["voice"]
    ws = web.WebSocketResponse(heartbeat=30, max_msg_size=1 << 20)
    await ws.prepare(request)
    if not await engine.ensure_loaded():
        await ws.send_json({"type": "unavailable", "message": engine.message})
        await ws.close()
        return ws

    from vosk import KaldiRecognizer
    rec = KaldiRecognizer(engine.model, RATE)
    loop = asyncio.get_running_loop()
    awake_until = 0.0
    busy = False

    log.info("Screen connected for voice (wake word: %s)", app["cfg"].get("voice", {}).get("wake", "computer"))

    async def run_command(text):
        nonlocal busy
        busy = True
        log.info("Voice command: %s", text)
        await ws.send_json({"type": "heard", "text": text})
        try:
            result = await commands.handle(app, text)
        except Exception as exc:  # noqa: BLE001
            log.exception("Voice command failed: %s", text)
            result = {"say": f"Sorry, something went wrong. {exc}"}
        await ws.send_json(dict(result, type="reply"))
        busy = False

    try:
        async for msg in ws:
            cfg = app["cfg"]
            wake = cfg.get("voice", {}).get("wake", "computer")
            if msg.type == WSMsgType.TEXT:
                data = json.loads(msg.data)
                if data.get("type") == "listen":
                    awake_until = time.monotonic() + COMMAND_WINDOW
                    rec.Reset()
                    await ws.send_json({"type": "wake"})
                continue
            if msg.type != WSMsgType.BINARY or busy:
                continue
            final = await loop.run_in_executor(None, rec.AcceptWaveform, msg.data)
            awake = time.monotonic() < awake_until
            if final:
                text = json.loads(rec.Result()).get("text", "")
                if not text:
                    continue
                after = find_wake(text, wake)
                if after is not None:          # "computer, turn off the lamp" in one breath
                    if after:
                        awake_until = 0
                        asyncio.ensure_future(run_command(after))
                    else:
                        awake_until = time.monotonic() + COMMAND_WINDOW
                        await ws.send_json({"type": "wake"})
                elif awake:
                    awake_until = 0
                    asyncio.ensure_future(run_command(text))
            else:
                partial = json.loads(rec.PartialResult()).get("partial", "")
                if not partial:
                    if awake_until and not awake:
                        awake_until = 0
                        await ws.send_json({"type": "sleep"})
                    continue
                after = find_wake(partial, wake)
                if after is not None and not awake:
                    awake_until = time.monotonic() + COMMAND_WINDOW
                    await ws.send_json({"type": "wake"})
                if awake or after is not None:
                    await ws.send_json({"type": "partial", "text": after if after is not None else partial})
    finally:
        del rec
    return ws


def setup_routes(app):
    async def status(request):
        eng = request.app["voice"]
        return web.json_response({"ok": True, "data": {"models": models_ready(), "status": eng.status,
                                                       "message": eng.message, "wakes": list(WAKE_WORDS)}})

    async def download(request):
        asyncio.ensure_future(request.app["voice"].download())
        return web.json_response({"ok": True})

    async def say(request):
        text = request.query.get("text", "")[:500]
        wav = await request.app["voice"].speak(text) if text else None
        if wav is None:
            raise web.HTTPNotFound()
        return web.Response(body=wav, content_type="audio/wav", headers={"Cache-Control": "no-store"})

    async def ask(request):
        """Type a command instead of speaking it (handy for testing)."""
        body = await request.json()
        return web.json_response({"ok": True, "data": await commands.handle(request.app, body.get("text", ""))})

    app["voice"] = VoiceEngine()
    app.router.add_get("/api/voice/ws", websocket)
    app.router.add_get("/api/voice/status", status)
    app.router.add_post("/api/voice/download", download)
    app.router.add_get("/api/voice/say", say)
    app.router.add_post("/api/voice/ask", ask)


if __name__ == "__main__":  # python -m server.voice  -> download the models
    download_models()
