#!/bin/bash
# Installs the gateway as a background service: starts at login, restarts after
# a crash, needs no Terminal window. Run again after editing gateway.py.
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/.config/televo-gateway"
PY="/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python"
[ -x "$PY" ] || PY="$(/usr/bin/python3 -c 'import sys; print(sys.executable)')"
LABEL="space.gettelevo.gateway"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
mkdir -p "$DEST" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
cp "$HERE/gateway.py" "$DEST/gateway.py"   # outside Documents, which launchd may not read
# A small app to hold Full Disk Access (the bare Python binary was not honoured).
APP="$HOME/Applications/TelevoGateway.app"
mkdir -p "$APP/Contents/MacOS"
clang -O2 -o "$APP/Contents/MacOS/TelevoGateway" "$HERE/launcher.c"
cat > "$APP/Contents/Info.plist" <<IP
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>space.gettelevo.gateway</string>
  <key>CFBundleName</key><string>TelevoGateway</string>
  <key>CFBundleExecutable</key><string>TelevoGateway</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSUIElement</key><true/>
</dict></plist>
IP
codesign --force --sign - "$APP"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$APP/Contents/MacOS/TelevoGateway</string><string>$PY</string><string>$DEST/gateway.py</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/televo-gateway.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/televo-gateway.log</string>
</dict></plist>
PL
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Installed. Log: ~/Library/Logs/televo-gateway.log"
echo "Give Full Disk Access to: $APP"
