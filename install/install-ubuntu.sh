#!/usr/bin/env bash
# Sets up this laptop as a Smart Display on Ubuntu 24.04 Desktop:
#   - installs the server as a background service that starts at boot
#   - signs in automatically and opens the display full screen (kiosk)
#   - stops the screen from blanking or locking, and locks rotation to landscape
# Run it once, from the smart-display folder, as the user the display runs under:
#   bash install/install-ubuntu.sh
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KIOSK_USER="${SUDO_USER:-$USER}"
if [ "$KIOSK_USER" = "root" ]; then
  echo "Run this as your normal user (not with sudo); it asks for your password when needed."; exit 1
fi
HOME_DIR="$(getent passwd "$KIOSK_USER" | cut -d: -f6)"
PORT=8765

echo "==> Installing system packages"
sudo apt-get update -y
sudo apt-get install -y python3 python3-venv python3-pip curl
if ! command -v chromium >/dev/null 2>&1 && ! command -v chromium-browser >/dev/null 2>&1; then
  sudo snap install chromium
fi

echo "==> Setting up Python environment"
python3 -m venv "$APP_DIR/.venv"
"$APP_DIR/.venv/bin/pip" install --upgrade pip
"$APP_DIR/.venv/bin/pip" install -r "$APP_DIR/requirements.txt"

echo "==> Downloading offline speech models (about 100 MB, used for voice commands)"
(cd "$APP_DIR" && "$APP_DIR/.venv/bin/python" -m server.voice) || echo "   (Skipped: you can download them later in Setup → Voice.)"

echo "==> Installing the background service"
sudo tee /etc/systemd/system/smartdisplay.service >/dev/null <<UNIT
[Unit]
Description=Smart Display server
Wants=network-online.target
After=network-online.target

[Service]
User=$KIOSK_USER
WorkingDirectory=$APP_DIR
Environment=SMARTDISPLAY_PORT=$PORT
ExecStartPre=-$APP_DIR/.venv/bin/pip install --quiet --upgrade blinkpy python-kasa aioafero python-aidot
ExecStart=$APP_DIR/.venv/bin/python -m server.app
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable --now smartdisplay.service

echo "==> Kiosk launcher"
mkdir -p "$HOME_DIR/.config/autostart"
cat > "$APP_DIR/install/kiosk.sh" <<KIOSK
#!/usr/bin/env bash
# Waits for the server, then keeps the display open full screen (reopens it if it ever closes).
URL="http://localhost:$PORT/"
until curl -fs "\$URL" >/dev/null; do sleep 2; done
BROWSER="\$(command -v chromium || command -v chromium-browser)"
while true; do
  "\$BROWSER" --kiosk --noerrdialogs --disable-infobars --disable-session-crashed-bubble \\
    --disable-features=TranslateUI --overscroll-history-navigation=0 --disable-pinch \\
    --check-for-update-interval=31536000 --password-store=basic --autoplay-policy=no-user-gesture-required \\
    --use-fake-ui-for-media-stream \\
    "\$URL"
  sleep 3
done
KIOSK
chmod +x "$APP_DIR/install/kiosk.sh"
cat > "$HOME_DIR/.config/autostart/smartdisplay-kiosk.desktop" <<DESK
[Desktop Entry]
Type=Application
Name=Smart Display
Exec=$APP_DIR/install/kiosk.sh
X-GNOME-Autostart-enabled=true
DESK

echo "==> Screen: never blank or lock, landscape only"
gsettings set org.gnome.desktop.session idle-delay 0 || true
gsettings set org.gnome.desktop.screensaver lock-enabled false || true
gsettings set org.gnome.desktop.screensaver idle-activation-enabled false || true
gsettings set org.gnome.settings-daemon.plugins.power sleep-inactive-ac-type 'nothing' || true
gsettings set org.gnome.settings-daemon.plugins.power sleep-inactive-battery-type 'nothing' || true
gsettings set org.gnome.settings-daemon.plugins.power idle-dim false || true
gsettings set org.gnome.desktop.notifications show-banners false || true
gsettings set org.gnome.settings-daemon.peripherals.touchscreen orientation-lock true || true
gsettings set org.gnome.desktop.a11y.applications screen-keyboard-enabled false || true
# Keep running with the lid closed (e.g. folded into tent mode)
sudo sed -i 's/^#\?HandleLidSwitch=.*/HandleLidSwitch=ignore/; s/^#\?HandleLidSwitchExternalPower=.*/HandleLidSwitchExternalPower=ignore/' /etc/systemd/logind.conf

echo "==> Automatic sign-in"
GDM=/etc/gdm3/custom.conf
if [ -f "$GDM" ]; then
  sudo sed -i '/^AutomaticLogin/d' "$GDM"
  sudo sed -i "s/^\[daemon\]/[daemon]\nAutomaticLoginEnable=true\nAutomaticLogin=$KIOSK_USER/" "$GDM"
fi

echo
echo "Done. Restart the laptop and it will open straight into the Smart Display."
echo "Open Setup on the screen to add people, calendar links, Hue, Kasa and Blink."
echo "To get to the desktop: press Alt+F4 (the display reopens within a few seconds) or"
echo "  disable it with: rm ~/.config/autostart/smartdisplay-kiosk.desktop"
