# Smart Display

Turns an old touchscreen laptop into an always-on family display: a shared calendar,
weather, and controls for AiDot (Linkind) lights, Philips Hue lights, Hubspace lights/plugs/fans, Kasa plugs and Blink cameras. Anyone can use it
from the screen, no sign-in needed.

## What's on the screen

- **Today**: a big clock and greeting, what's coming up for everyone this week (what's
  happening right now is highlighted), dinner tonight, how many groceries are left, the
  forecast, family sticky notes, and quick controls. The background color follows the time of day.
- **Timers**: tap the timer button (top right) or say "set a pizza timer for 12 minutes". Running
  timers show at the top of every screen; when one finishes the screen flashes and beeps until tapped.
- **Meals**: plan dinner for each day of the week. Tap a day to type a meal or pick a recent one.
- **Family notes**: tap **+ Note** on Today (or say "leave a note that the dog was fed").
- **Photo frame**: after a few idle minutes the screen becomes a slideshow with a big clock,
  the weather and the next event. Add photos in Setup → Photo frame (or copy them into the
  `photos` folder in the data folder). Tap anywhere to go back.
- **Calendar**: month and week views, one color per person. Tap a name at the top to hide
  or show that person. Swipe left or right to change month. **+ Add event** works by touch,
  with a built-in on-screen keyboard.
- **Devices are add-ons**: in Setup → Devices, search for your brand (AiDot/Linkind, Kasa/Tapo,
  Philips Hue, Hubspace, Blink, WiZ, Govee, LIFX, Meross, Belkin Wemo, Shelly) and tap **Add**. The display downloads what that brand needs in the
  background, then shows its sign-in card. Only added brands appear on the Home screen.
  WiZ and Wemo are found on your Wi-Fi automatically; Govee needs its free API key, LIFX an access
  token, Meross your app sign-in, and Shelly the devices' IP addresses.
- **Home**: every AiDot light, every Hue room and light, every Hubspace light, plug, switch and fan, and every
  Kasa plug or strip outlet. Tap to switch on or off; slide to dim (or set fan speed).
- **Cameras**: Blink camera snapshots and battery, tap one for live video, arm or disarm,
  and a **Clips** tab with the last 7 days of motion clips. (Built from Blink Live Viewer.)
- **Lists**: a shared grocery list and to-do list. Tap to check off, ✕ to remove,
  **Clear checked** after shopping.
- **Voice** (turn on in Setup): say the wake word ("computer" by default), then e.g.
  "add milk and eggs to the grocery list", "what's on the grocery list",
  "turn off the kitchen lights", "set the living room to fifty percent", "turn off all the lights",
  "what's on Sam's calendar tomorrow", "what's next", "what's the weather", "show me the front door camera",
  "set a timer for ten minutes", "how much time is left", "cancel the timer", "what's for dinner",
  "add tacos for dinner tomorrow", "leave a note that soccer is cancelled".
  Or tap the 🎤 button instead of saying the wake word. For much better understanding, pick
  **Speech recognition: Better (Whisper)** in Setup → Voice: it downloads once (about 150 MB), runs on
  the laptop, and is told the names of your lights, lists and people. With the wake word **Jarvis**,
  answers come in a British butler voice and manner ("Very good, sir."). Speech is recognized on the laptop
  (Vosk) and answers are spoken by Piper; nothing is sent online or recorded. Arming cameras
  is screen-only on purpose.
- **Setup**: people and calendar links, town for weather, night dimming, photo frame, Hue pairing,
  AiDot, Hubspace, Kasa and Blink sign-in, voice, and updates.

The screen dims at night (default 10 pm to 6:30 am; a tap wakes it for 2 minutes) and goes
back to Today after 3 minutes without a touch.

## Calendars

Each person can have several calendars. The display reads them through their private
iCal link, so no app approval or Google/Microsoft developer setup is needed.

- **Google**: calendar.google.com → ⚙ Settings → click the calendar → *Integrate calendar* →
  copy **Secret address in iCal format**.
- **Outlook / Outlook.com**: Settings → Calendar → Shared calendars → *Publish a calendar* →
  "Can view all details" → Publish → copy the **ICS** link.

Calendars refresh every 5 minutes. Events added on the display are kept on the display
(they don't appear in Google or Outlook yet).

## Install on the laptop (Ubuntu 24.04)

1. Make an Ubuntu 24.04 LTS Desktop USB stick (ubuntu.com/download/desktop, then balenaEtcher
   or Rufus) and install it on the laptop, choosing "Erase disk".
2. Copy this folder to the laptop (USB stick or download), e.g. to `~/smart-display`.
3. Open a Terminal in that folder and run:

       bash install/install-ubuntu.sh

4. Restart. The laptop signs in by itself and opens the display full screen.

The server runs as the `smartdisplay` service (`systemctl status smartdisplay`,
logs with `journalctl -u smartdisplay -f`). Settings, events and the Blink sign-in are in
`~/.smartdisplay` — copy that folder to move everything to another machine.

## Install on Windows

Double-click **Install on Windows.bat**. It installs Python if needed, sets everything up in
`%LOCALAPPDATA%\SmartDisplay`, and adds a **Smart Display** icon to the Start menu and desktop
(and, if you say yes, starts it with Windows). The icon opens the display in its own window.

## Updates

The display updates itself from GitHub (`update_source.json` names the repository): it checks
at start-up and every hour, installs any new version, and restarts. Settings and
sign-ins are in the data folder and are never touched. Setup → Updates shows the installed
version, has **Check for updates**, and takes a read-only token if the repository is private.
**Force an update to every display:** change the number in the `FORCE_UPDATE` file in the
repository and push. Displays look at that file every 5 minutes and install the newest version
right away when it changes, even if automatic updates are turned off.

**Roll back:** the branch `backup/v2` holds the version from before device add-ons. To go back,
put that version on `main` (for example `git checkout backup/v2 -- . && git commit`), push, and
bump `FORCE_UPDATE`.

If the app folder is a git clone, updates use `git pull --ff-only` instead, so local edits are never overwritten.

## Use it from phones too (optional)

By default only the laptop itself can open the display. To let phones on your Wi-Fi open
`http://<laptop-ip>:8765`, add `Environment=SMARTDISPLAY_HOST=0.0.0.0` to
`/etc/systemd/system/smartdisplay.service`. There is no PIN, so anyone on your Wi-Fi can then change settings.

## How it's built

- `server/` — one Python (aiohttp) process.
  `calendars.py` reads iCal links (with repeating events), `kasa_hub.py` uses python-kasa,
  `hue_hub.py` talks to the Hue Bridge on your network, `hubspace_hub.py` uses aioafero
  (Hubspace's cloud, with the emailed sign-in code), `blink_hub.py` uses blinkpy (sign-in,
  2-step code, live view turned into MJPEG, clips, arm/disarm).
- `web/` — the touch screen: plain HTML/CSS/JavaScript, no build step.
- Blink has no official API; if Blink changes its sign-in, the service updates blinkpy each
  time it starts.
