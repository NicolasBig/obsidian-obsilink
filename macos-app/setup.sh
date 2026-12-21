#!/usr/bin/env bash
# ObsLink installer
# Creates the .app bundle, Automator service, LaunchAgent, and registers the URL scheme.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
OBSLINK_DIR="$HOME/.obslink"
APP_PATH="$HOME/Applications/ObsLink.app"
SERVICE_PATH="$HOME/Library/Services/Copy ObsLink.workflow"
AGENT_PLIST="$HOME/Library/LaunchAgents/com.obslink.menubar.plist"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister"

# ── Helper colours ────────────────────────────────────────────────────────────
green()  { printf "\033[32m%s\033[0m\n" "$*"; }
yellow() { printf "\033[33m%s\033[0m\n" "$*"; }
red()    { printf "\033[31m%s\033[0m\n" "$*"; }
step()   { printf "\n\033[1m==> %s\033[0m\n" "$*"; }

# ── 1. Detect a usable Python (3.10+) ────────────────────────────────────────
step "Finding Python 3.10+"

# is_py310_plus <path>  — returns 0 if the executable is Python >= 3.10
is_py310_plus() {
    local py="$1"
    [[ -x "$py" ]] || return 1
    "$py" -c "import sys; exit(0 if sys.version_info >= (3,10) else 1)" 2>/dev/null
}

PYTHON=""

# 1a. Prefer the Python that is currently active in the shell (e.g. conda base).
#     'command -v python3' resolves through PATH, so conda/pyenv/homebrew shims win.
for candidate in \
    "$(command -v python3  2>/dev/null || true)" \
    "$(command -v python   2>/dev/null || true)"
do
    if [[ -n "$candidate" ]] && is_py310_plus "$candidate"; then
        PYTHON="$(realpath "$candidate" 2>/dev/null || echo "$candidate")"
        break
    fi
done

# 1b. Fall back to well-known install locations
if [[ -z "$PYTHON" ]]; then
    for candidate in \
        "$HOME/opt/anaconda3/bin/python3" \
        "$HOME/miniconda3/bin/python3" \
        "$HOME/opt/miniconda3/bin/python3" \
        "$HOME/anaconda3/bin/python3" \
        "/opt/homebrew/bin/python3" \
        "/opt/homebrew/bin/python3.13" \
        "/opt/homebrew/bin/python3.12" \
        "/opt/homebrew/bin/python3.11" \
        "/opt/homebrew/bin/python3.10" \
        "/usr/local/bin/python3"
    do
        if is_py310_plus "$candidate"; then
            PYTHON="$candidate"
            break
        fi
    done
fi

if [[ -z "$PYTHON" ]]; then
    red "No Python 3.10+ found."
    red "Install one via Homebrew:  brew install python"
    red "Or activate a conda env that has Python 3.10+."
    exit 1
fi

PY_VER="$("$PYTHON" --version 2>&1)"
green "Using $PYTHON  ($PY_VER)"

# ── 2. Ensure PyObjC is available ────────────────────────────────────────────
step "Checking PyObjC"

if ! "$PYTHON" -c "import AppKit" 2>/dev/null; then
    yellow "PyObjC not found — installing via pip (binary wheel, no compilation needed)..."
    "$PYTHON" -m pip install --quiet pyobjc-core pyobjc-framework-Cocoa || {
        red "pip install failed. Try manually:"
        red "  $PYTHON -m pip install pyobjc-core pyobjc-framework-Cocoa"
        exit 1
    }
    # Verify
    "$PYTHON" -c "import AppKit" 2>/dev/null || {
        red "AppKit still not importable after install. Check pip output above."
        exit 1
    }
fi
green "PyObjC OK"

# We need the Python *binary* (not a wrapper/shim) inside the .app bundle so
# that macOS registers the running process with our bundle ID (com.obslink.menubar)
# rather than python.app's ID (com.continuum.python).  Bundle ID determines
# which running app receives Apple Events for the obslink:// URL scheme.
#
# Strategy: copy the real Python Mach-O binary into Contents/MacOS/ObsLink_launcher.
# The shell launcher script execs into it; since the running executable lives
# inside ObsLink.app, macOS correctly identifies it as com.obslink.menubar.
PYTHON_BINARY="$(python3 -c "import sys; print(sys.executable)" 2>/dev/null || echo "$PYTHON")"
# Resolve through any symlinks to the actual Mach-O
PYTHON_BINARY="$(realpath "$PYTHON_BINARY" 2>/dev/null || echo "$PYTHON_BINARY")"
green "Python binary : $PYTHON_BINARY"

# ── 3. Install scripts ────────────────────────────────────────────────────────
step "Installing scripts to $OBSLINK_DIR"
mkdir -p "$OBSLINK_DIR"
cp "$SCRIPT_DIR/core.py" "$OBSLINK_DIR/core.py"
cp "$SCRIPT_DIR/app.py"  "$OBSLINK_DIR/app.py"
chmod +x "$OBSLINK_DIR/core.py" "$OBSLINK_DIR/app.py"
# Store the Python path so scripts can be re-invoked consistently
echo "$PYTHON" > "$OBSLINK_DIR/python_path"
green "Scripts installed"

# ── 4. Create .app bundle ─────────────────────────────────────────────────────
step "Creating $APP_PATH"
rm -rf "$APP_PATH"
mkdir -p "$APP_PATH/Contents/MacOS"
mkdir -p "$APP_PATH/Contents/Resources"

# Copy the Python Mach-O binary into the bundle as ObsLink_launcher.
# This ensures the running process is identified as com.obslink.menubar by macOS
# (required for Apple Events / obslink:// URL scheme routing to work).
step "Embedding Python binary into app bundle"
cp "$PYTHON_BINARY" "$APP_PATH/Contents/MacOS/ObsLink_launcher"
chmod +x "$APP_PATH/Contents/MacOS/ObsLink_launcher"
green "Embedded: $PYTHON_BINARY → ObsLink_launcher"

# Shell launcher: sets PYTHONEXECUTABLE and execs into the bundled binary.
cat > "$APP_PATH/Contents/MacOS/ObsLink" << LAUNCHER
#!/usr/bin/env bash
# Exec into the Python binary copy inside this bundle so that macOS registers
# the running process as com.obslink.menubar (not com.continuum.python).
export PYTHONEXECUTABLE="${PYTHON}"
exec "\$(dirname "\$0")/ObsLink_launcher" "\$HOME/.obslink/app.py" "\$@" 2>>"\$HOME/.obslink/error.log"
LAUNCHER
chmod +x "$APP_PATH/Contents/MacOS/ObsLink"

# Info.plist — registers obslink:// URL scheme and hides Dock icon
cat > "$APP_PATH/Contents/Info.plist" << 'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key>
    <string>ObsLink</string>
    <key>CFBundleIdentifier</key>
    <string>com.obslink.menubar</string>
    <key>CFBundleName</key>
    <string>ObsLink</string>
    <key>CFBundleVersion</key>
    <string>1.0.0</string>
    <key>CFBundleShortVersionString</key>
    <string>1.0</string>
    <key>CFBundleURLTypes</key>
    <array>
        <dict>
            <key>CFBundleURLSchemes</key>
            <array>
                <string>obslink</string>
            </array>
            <key>CFBundleURLName</key>
            <string>ObsLink File URL</string>
        </dict>
    </array>
    <key>LSUIElement</key>
    <true/>
    <key>LSMinimumSystemVersion</key>
    <string>12.0</string>
    <key>NSHighResolutionCapable</key>
    <true/>
</dict>
</plist>
PLIST

green ".app bundle created"

# ── 5. Create Automator Quick Action (Finder right-click service) ─────────────
step "Creating Finder service at $SERVICE_PATH"
rm -rf "$SERVICE_PATH"
mkdir -p "$SERVICE_PATH/Contents"

# Use the detected Python path and full core.py path (no ~ expansion needed at runtime)
CORE_PATH="${OBSLINK_DIR}/core.py"

# NOTE: heredoc without quotes so $PYTHON and $CORE_PATH expand;
#       $@ is escaped as \$@ so it remains literal in the XML.
cat > "$SERVICE_PATH/Contents/document.wflow" << WFLOW
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>AMApplicationBuild</key>
    <string>521</string>
    <key>AMApplicationVersion</key>
    <string>2.10</string>
    <key>AMDocumentVersion</key>
    <string>2</string>
    <key>actions</key>
    <array>
        <dict>
            <key>action</key>
            <dict>
                <key>AMAccepts</key>
                <dict>
                    <key>Container</key>
                    <string>List</string>
                    <key>Optional</key>
                    <true/>
                    <key>Types</key>
                    <array>
                        <string>com.apple.cocoa.path</string>
                    </array>
                </dict>
                <key>AMActionVersion</key>
                <string>2.0.3</string>
                <key>AMApplication</key>
                <array>
                    <string>Automator</string>
                </array>
                <key>AMParameterProperties</key>
                <dict>
                    <key>COMMAND_STRING</key><dict/>
                    <key>CheckedForUserDefaultShell</key><dict/>
                    <key>inputMethod</key><dict/>
                    <key>shell</key><dict/>
                    <key>source</key><dict/>
                </dict>
                <key>AMProvides</key>
                <dict>
                    <key>Container</key>
                    <string>List</string>
                    <key>Types</key>
                    <array>
                        <string>com.apple.cocoa.path</string>
                    </array>
                </dict>
                <key>ActionBundlePath</key>
                <string>/System/Library/Automator/Run Shell Script.action</string>
                <key>ActionName</key>
                <string>Run Shell Script</string>
                <key>ActionParameters</key>
                <dict>
                    <key>COMMAND_STRING</key>
                    <string>${PYTHON} ${CORE_PATH} generate "\$@"</string>
                    <key>CheckedForUserDefaultShell</key>
                    <true/>
                    <key>inputMethod</key>
                    <integer>1</integer>
                    <key>shell</key>
                    <string>/bin/bash</string>
                    <key>source</key>
                    <string></string>
                </dict>
                <key>BundleIdentifier</key>
                <string>com.apple.RunShellScript</string>
                <key>CFBundleVersion</key>
                <string>2.0.3</string>
                <key>CanShowSelectedItemsWhenRun</key>
                <false/>
                <key>CanShowWhenRun</key>
                <true/>
                <key>Category</key>
                <array>
                    <string>AMCategoryUtilities</string>
                </array>
                <key>Class Name</key>
                <string>RunShellScriptAction</string>
                <key>InputUUID</key>
                <string>A1B2C3D4-0000-0000-0000-000000000001</string>
                <key>Keywords</key>
                <array>
                    <string>Shell</string>
                    <string>Script</string>
                </array>
                <key>OutputUUID</key>
                <string>A1B2C3D4-0000-0000-0000-000000000002</string>
                <key>UUID</key>
                <string>A1B2C3D4-0000-0000-0000-000000000003</string>
                <key>UnlockRunAsRoot</key>
                <false/>
                <key>UserDefinedKeyedValues</key>
                <dict/>
                <key>isViewVisible</key>
                <true/>
                <key>location</key>
                <string>309.500000:253.000000</string>
                <key>nibPath</key>
                <string>/System/Library/Automator/Run Shell Script.action/Contents/Resources/English.lproj/main.nib</string>
            </dict>
            <key>isViewVisible</key>
            <true/>
        </dict>
    </array>
    <key>connectors</key>
    <dict/>
    <key>workflowMetaData</key>
    <dict>
        <key>serviceInputTypeIdentifier</key>
        <string>com.apple.Automator.fileSystemObject</string>
        <key>serviceOutputTypeIdentifier</key>
        <string>com.apple.Automator.nothing</string>
        <key>serviceProcessesInput</key>
        <integer>0</integer>
        <key>workflowTypeIdentifier</key>
        <string>com.apple.Automator.servicesMenu</string>
    </dict>
</dict>
</plist>
WFLOW

cat > "$SERVICE_PATH/Contents/Info.plist" << 'SPLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>NSServices</key>
    <array>
        <dict>
            <key>NSMenuItem</key>
            <dict>
                <key>default</key>
                <string>Copy ObsLink</string>
            </dict>
            <key>NSMessage</key>
            <string>runWorkflowAsService</string>
            <key>NSSendFileTypes</key>
            <array>
                <string>public.item</string>
            </array>
        </dict>
    </array>
</dict>
</plist>
SPLIST

green "Finder service created"

# ── 6. Register URL scheme with Launch Services ───────────────────────────────
step "Registering obslink:// URL scheme"
"$LSREGISTER" -f "$APP_PATH" 2>/dev/null && green "URL scheme registered" || \
    yellow "lsregister returned a warning (usually harmless)"

# ── 7. LaunchAgent — auto-start menu-bar app at login ────────────────────────
step "Installing LaunchAgent"
mkdir -p "$HOME/Library/LaunchAgents"

cat > "$AGENT_PLIST" << AGENT
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.obslink.menubar</string>
    <!-- Launch via 'open' so macOS routes it through the GUI session properly.
         Direct Python invocation via launchd does not get window server access. -->
    <key>ProgramArguments</key>
    <array>
        <string>/usr/bin/open</string>
        <string>${APP_PATH}</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
</dict>
</plist>
AGENT

# Load and start the agent (stop existing instance first if running)
launchctl unload "$AGENT_PLIST" 2>/dev/null || true
launchctl load   "$AGENT_PLIST"
green "LaunchAgent loaded — ObsLink will start at every login"

# ── Done ──────────────────────────────────────────────────────────────────────
printf "\n"
green "ObsLink installed successfully!"
printf "\n"
printf "  Python used : %s\n" "$PYTHON"
printf "  Menu bar    : Click '🔗' in the menu bar → 'Select File & Copy Link...'\n"
printf "  Finder      : Right-click any file → Services → 'Copy ObsLink'\n"
printf "                (enable in System Settings → Privacy & Security → Extensions → Finder)\n"
printf "  In Obsidian : Paste the copied markdown link, e.g.:\n"
printf "                [MyFile.pdf](obslink://open?id=...)\n"
printf "  Clicking    : Any obslink:// link opens the file, wherever it has moved.\n"
printf "\n"
yellow "Note: On first launch macOS may ask for Notifications permission — allow it."
printf "\n"
