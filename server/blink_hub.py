"""Blink cameras, built from Brandon's Blink Live Viewer: same sign-in, live view and clips,
but served to the touch screen as images, MJPEG live video and MP4 clips."""
import asyncio
import collections
import io
import logging
import os
import threading
import time
import uuid

# The brand's library is an add-on, installed from Setup → Devices when the brand is added.
try:
    import av
    from blinkpy import api
    from blinkpy.auth import Auth, BlinkTwoFARequiredError
    from blinkpy.blinkpy import Blink
    from blinkpy.helpers.util import json_load
    AVAILABLE = True
except ImportError:
    AVAILABLE = False

from . import store

log = logging.getLogger("blink")
logging.getLogger("blinkpy.livestream").setLevel(logging.WARNING)

BLINK_DIR = os.path.join(store.DATA_DIR, "blink")
CRED_FILE = os.path.join(BLINK_DIR, "blink_credentials.json")
DEVICE_FILE = os.path.join(BLINK_DIR, "device_id.txt")
CLIPS_DIR = os.path.join(BLINK_DIR, "clips")
THUMB_DIR = os.path.join(BLINK_DIR, "thumbs")
for _d in (BLINK_DIR, CLIPS_DIR, THUMB_DIR):
    os.makedirs(_d, exist_ok=True)

LIVE_MAX_WIDTH = 960      # frames are scaled down to this before JPEG encoding
LIVE_FPS = 12             # cap, to keep an older laptop's CPU cool
LIVE_IDLE_SECONDS = 8     # stop the Blink session this long after the last viewer leaves


def device_id():
    """Blink rejects sign-ins whose hardware id isn't a UUID, so keep one stable UUID."""
    try:
        with open(DEVICE_FILE, encoding="utf-8") as f:
            value = f.read().strip()
            if value:
                return value
    except OSError:
        pass
    value = str(uuid.uuid4()).upper()
    with open(DEVICE_FILE, "w", encoding="utf-8") as f:
        f.write(value)
    return value


class LiveBuffer:
    """File-like pipe: blinkpy writes MPEG-TS bytes in, PyAV reads them out (from the viewer app)."""

    NO_DATA_TIMEOUT = 30
    MAX_CHUNKS = 4000

    def __init__(self):
        self.chunks = collections.deque()
        self.pending = b""
        self.cond = threading.Condition()
        self.closed = False
        self.error = None
        self.bytes_in = 0

    def write(self, data):
        with self.cond:
            if len(self.chunks) >= self.MAX_CHUNKS:
                self.chunks.popleft()
            self.chunks.append(bytes(data))
            self.bytes_in += len(data)
            self.cond.notify_all()

    def close(self, error=None):
        with self.cond:
            if error is not None and self.error is None:
                self.error = error
            self.closed = True
            self.cond.notify_all()

    def read(self, n=-1):
        deadline = time.monotonic() + self.NO_DATA_TIMEOUT
        with self.cond:
            while not self.pending and not self.chunks:
                if self.error is not None:
                    raise RuntimeError(f"Blink stream error: {self.error}")
                if self.closed:
                    return b""
                left = deadline - time.monotonic()
                if left <= 0:
                    raise TimeoutError("No video arrived from the camera in 30 seconds."
                                       if self.bytes_in == 0 else "The camera stopped sending video.")
                self.cond.wait(min(left, 1.0))
            out = bytearray(self.pending)
            self.pending = b""
            while self.chunks and (n is None or n < 0 or len(out) < n):
                out += self.chunks.popleft()
        if n is not None and n >= 0 and len(out) > n:
            with self.cond:
                self.pending = bytes(out[n:]) + self.pending
            out = out[:n]
        return bytes(out)


class LiveSession:
    """One Blink live view, decoded once and shared as JPEG frames with every screen watching."""

    def __init__(self, hub, name):
        self.hub, self.name = hub, name
        self.frame = None          # latest JPEG bytes
        self.frame_no = 0
        self.viewers = 0
        self.error = None
        self.ended = False
        self.last_viewer_left = time.monotonic()
        self.loop = asyncio.get_running_loop()
        self.new_frame = asyncio.Condition()
        self.stream = self.pump = self.buf = None
        self.decoder = None
        self.stopping = False

    async def start(self):
        cam = self.hub.blink.cameras[self.name]
        log.info("Starting live view on %s", self.name)
        self.stream = await cam.init_livestream()
        self.buf = LiveBuffer()

        async def pump():
            try:
                async for chunk in self.stream.iter_mpegts():
                    self.buf.write(chunk)
                self.buf.close()
            except asyncio.CancelledError:
                self.buf.close()
                raise
            except Exception as exc:  # noqa: BLE001
                log.error("Live view on %s failed: %r", self.name, exc)
                self.buf.close(exc)

        self.pump = asyncio.ensure_future(pump())
        self.decoder = threading.Thread(target=self._decode, daemon=True)
        self.decoder.start()

    def _decode(self):
        error = None
        try:
            container = av.open(self.buf, format="mpegts", options={
                "fflags": "nobuffer", "flags": "low_delay",
                "probesize": "1000000", "analyzeduration": "2000000"})
            try:
                video = container.streams.video[0]
                video.thread_type = "AUTO"
                min_gap, last = 1.0 / LIVE_FPS, 0.0
                for frame in container.decode(video):
                    if self.stopping:
                        break
                    now = time.monotonic()
                    if now - last < min_gap:
                        continue
                    last = now
                    img = frame.to_image()
                    if img.width > LIVE_MAX_WIDTH:
                        img = img.resize((LIVE_MAX_WIDTH, round(img.height * LIVE_MAX_WIDTH / img.width)))
                    out = io.BytesIO()
                    img.save(out, "JPEG", quality=72)
                    asyncio.run_coroutine_threadsafe(self._publish(out.getvalue()), self.loop)
            finally:
                container.close()
        except Exception as exc:  # noqa: BLE001
            if not self.stopping:
                log.error("Live decode on %s stopped: %r", self.name, exc)
                error = str(exc)
        asyncio.run_coroutine_threadsafe(self._finish(error), self.loop)

    async def _publish(self, jpeg):
        async with self.new_frame:
            self.frame = jpeg
            self.frame_no += 1
            self.new_frame.notify_all()

    async def _finish(self, error):
        async with self.new_frame:
            self.error = error or "Blink ended the live view."
            self.ended = True
            self.new_frame.notify_all()
        await self.stop()

    async def stop(self):
        if self.stopping and self.stream is None:
            return
        self.stopping = True
        if self.buf:
            self.buf.close()
        if self.pump:
            self.pump.cancel()
            try:
                await self.pump
            except BaseException:  # noqa: BLE001
                pass
        if self.stream is not None:
            try:
                await self.stream.aclose()
            except Exception:  # noqa: BLE001
                pass
            self.stream = None
        self.ended = True
        if self.hub.live.get(self.name) is self:
            del self.hub.live[self.name]


class BlinkHub:
    def __init__(self):
        self.session = None
        self.blink = None
        self.state = "signed_out"     # signed_out | needs_code | ready | error
        self.error = None
        self.live = {}                # camera name -> LiveSession
        self._limit = asyncio.Semaphore(4)
        self._lock = asyncio.Lock()
        self._last_refresh = 0

    async def _fresh(self, session, login_data):
        self.session = session
        self.blink = Blink(session=session)
        self.blink.auth = Auth(login_data, no_prompt=True, session=session)

    async def resume(self, session):
        data = await json_load(CRED_FILE)
        if not data:
            return
        data.setdefault("hardware_id", device_id())
        data.setdefault("device_id", data["hardware_id"])
        try:
            await self._fresh(session, data)
            await self.blink.start()
            if not self.blink.available or self.blink.urls is None:
                raise RuntimeError("The saved Blink sign-in has expired. Sign in again in Setup.")
            await self.blink.save(CRED_FILE)
            self.state, self.error = "ready", None
            self._last_refresh = time.time()
        except Exception as exc:  # noqa: BLE001
            log.warning("Blink resume failed: %r", exc)
            self.state, self.error = "error", str(exc)

    async def login(self, session, email, password):
        hwid = device_id()
        await self._fresh(session, {"username": email, "password": password,
                                    "hardware_id": hwid, "device_id": hwid})
        try:
            await self.blink.start()
        except BlinkTwoFARequiredError:
            self.state = "needs_code"
            return self.state
        if not self.blink.available or self.blink.urls is None:
            self.state = "signed_out"
            raise RuntimeError(
                "Blink didn't accept that email and password. If your account uses "
                "'Sign in with Amazon', set a Blink password in the Blink phone app first.")
        await self.blink.save(CRED_FILE)
        self.state, self.error = "ready", None
        return self.state

    async def verify(self, code):
        if hasattr(self.blink, "send_2fa_code"):
            await self.blink.send_2fa_code(code)
        else:
            await self.blink.auth.send_auth_key(self.blink, code)
            await self.blink.setup_post_verify()
        await self.blink.save(CRED_FILE)
        self.state, self.error = "ready", None
        return self.state

    async def logout(self):
        for s in list(self.live.values()):
            await s.stop()
        try:
            os.remove(CRED_FILE)
        except OSError:
            pass
        self.blink, self.state, self.error = None, "signed_out", None

    def _require(self):
        if self.state != "ready" or self.blink is None:
            raise RuntimeError("Blink isn't signed in. Sign in under Setup.")

    async def refresh(self, force=False):
        self._require()
        async with self._lock:
            if force or time.time() - self._last_refresh > 60:
                await self.blink.refresh(force=True)
                self._last_refresh = time.time()

    async def cameras(self):
        self._require()
        await self.refresh()
        out = []
        for name, cam in sorted(self.blink.cameras.items()):
            sync = getattr(cam, "sync", None)
            out.append({
                "name": name,
                "type": getattr(cam, "camera_type", "") or "camera",
                "battery": getattr(cam, "battery", None),
                "temperature": getattr(cam, "temperature", None),
                "motion_enabled": bool(getattr(cam, "arm", False)),
                "system": getattr(sync, "name", None),
                "live": name in self.live,
            })
        systems = [{"name": n, "armed": bool(s.arm)} for n, s in self.blink.sync.items()]
        return {"cameras": out, "systems": systems}

    async def thumbnail(self, name):
        self._require()
        return getattr(self.blink.cameras[name], "image_from_cache", None)

    async def snap(self, name):
        self._require()
        await self.blink.cameras[name].snap_picture()
        await asyncio.sleep(6)
        await self.refresh(force=True)

    async def arm(self, system, value):
        self._require()
        await self.blink.sync[system].async_arm(bool(value))
        await asyncio.sleep(2)
        await self.refresh(force=True)

    async def live_session(self, name):
        self._require()
        sess = self.live.get(name)
        if sess is None or sess.ended:
            sess = LiveSession(self, name)
            self.live[name] = sess
            try:
                await sess.start()
            except Exception:
                self.live.pop(name, None)
                raise
            asyncio.ensure_future(self._reap(sess))
        return sess

    async def _reap(self, sess):
        while not sess.ended:
            await asyncio.sleep(2)
            if sess.viewers == 0 and time.monotonic() - sess.last_viewer_left > LIVE_IDLE_SECONDS:
                log.info("No one watching %s; ending live view", sess.name)
                await sess.stop()

    # ---- clips
    @staticmethod
    def _usable(media):
        return [m for m in media if m.get("media") and not m.get("deleted")]

    async def clips(self, days=7, pages=4):
        self._require()
        since = time.time() - days * 86400
        found = []
        for page in range(1, pages + 1):
            resp = await api.request_videos(self.blink, time=since, page=page)
            media = (resp or {}).get("media") or []
            if not media:
                break
            found += media
        out = []
        for m in self._usable(found):
            out.append({
                "id": str(m["id"]),
                "camera": m.get("device_name") or "Camera",
                "created_at": m.get("created_at"),
                "source": m.get("source"),
                "_media": m.get("media"),
                "_thumb": m.get("thumbnail"),
            })
        return out

    async def _download(self, path):
        url = path if path.startswith("http") else f"{self.blink.urls.base_url}{path}"
        resp = await api.http_get(self.blink, url=url, stream=True, json=False)
        if resp is None or getattr(resp, "status", 200) != 200:
            raise RuntimeError(f"Blink returned {getattr(resp, 'status', 'nothing')}")
        return await resp.read()

    async def clip_thumbnail(self, clip):
        path = os.path.join(THUMB_DIR, f"{clip['id']}.jpg")
        if os.path.exists(path):
            return path
        thumb = clip.get("_thumb")
        if not thumb:
            return None
        candidates = [thumb + ".jpg", thumb] if not os.path.splitext(thumb)[1] else [thumb]
        async with self._limit:
            for url in candidates:
                try:
                    data = await self._download(url)
                except Exception:  # noqa: BLE001
                    continue
                if data and len(data) > 500 and data[:1] not in (b"<", b"{"):
                    with open(path, "wb") as f:
                        f.write(data)
                    return path
        return None

    async def clip_video(self, clip):
        path = os.path.join(CLIPS_DIR, f"{clip['id']}.mp4")
        if os.path.exists(path) and os.path.getsize(path) > 0:
            return path
        data = await self._download(clip["_media"])
        with open(path, "wb") as f:
            f.write(data)
        return path

    def prune_cache(self, keep_days=14):
        cutoff = time.time() - keep_days * 86400
        for d in (CLIPS_DIR, THUMB_DIR):
            for f in os.listdir(d):
                p = os.path.join(d, f)
                try:
                    if os.path.getmtime(p) < cutoff:
                        os.remove(p)
                except OSError:
                    pass
