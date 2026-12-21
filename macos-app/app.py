#!/usr/bin/env python3
"""
ObsLink menu-bar app + URL scheme handler.

Runs as a background menu-bar item (no Dock icon).
Handles obslink:// URLs via both NSAppleEventManager (legacy) and
application:openURLs: (modern, macOS 10.13+).

Start:   python3 app.py
"""
from __future__ import annotations
import os
import sys
import traceback
from pathlib import Path

# Ensure core.py is importable when this script lives in ~/.obslink/
sys.path.insert(0, str(Path(__file__).parent))

# Log uncaught exceptions to file so silent crashes are visible
_LOG = Path.home() / ".obslink" / "error.log"

def _log_exc(msg: str = ""):
    _LOG.parent.mkdir(exist_ok=True)
    with open(_LOG, "a") as f:
        f.write(f"\n{'='*60}\n{msg}\n")
        traceback.print_exc(file=f)

import datetime

def _log(msg: str):
    """Write a timestamped line to error.log (kept for key lifecycle events)."""
    _LOG.parent.mkdir(exist_ok=True)
    with open(_LOG, "a") as f:
        f.write(f"[{datetime.datetime.now().strftime('%H:%M:%S')}] {msg}\n")

try:
    from AppKit import (
        NSApplication,
        NSApp,
        NSObject,
        NSStatusBar,
        NSMenu,
        NSMenuItem,
        NSOpenPanel,
        NSVariableStatusItemLength,
        NSModalResponseOK,
        NSApplicationActivationPolicyAccessory,
    )
    import objc
except Exception:
    _log_exc("Import failed")
    raise


# ---------------------------------------------------------------------------
# URL parsing + dispatch
# ---------------------------------------------------------------------------

def _handle_url(url_string: str):
    try:
        from core import open_link, notify, error_message
        if not url_string.startswith("obslink://"):
            return
        res = open_link(url_string.strip())   # full URL: also works for links made on Windows/Linux
        if not res["path"]:
            notify("ObsLink", error_message(res))
    except Exception:
        _log_exc(f"_handle_url({url_string!r})")


def _handle_url_async(url_string: str):
    # Mounting a network share can take several seconds: keep the menu bar responsive.
    import threading
    threading.Thread(target=_handle_url, args=(url_string,), daemon=True).start()


# ---------------------------------------------------------------------------
# App delegate
# ---------------------------------------------------------------------------

class AppDelegate(NSObject):

    def applicationDidFinishLaunching_(self, notif):
        try:
            self._setup()
        except Exception:
            _log_exc("applicationDidFinishLaunching_")

    def _setup(self):
        # Hide from Dock (belt-and-suspenders with LSUIElement in Info.plist)
        NSApp.setActivationPolicy_(NSApplicationActivationPolicyAccessory)

        # ── Status bar item ───────────────────────────────────────────────
        bar = NSStatusBar.systemStatusBar()
        self._status_item = bar.statusItemWithLength_(NSVariableStatusItemLength)
        btn = self._status_item.button()
        btn.setTitle_("🔗")
        btn.setToolTip_("ObsLink — click to copy file links")

        # ── Menu ──────────────────────────────────────────────────────────
        menu = NSMenu.new()
        menu.setDelegate_(self)

        item_copy = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(
            "Select File & Copy Link…", "selectFile:", ""
        )
        item_copy.setTarget_(self)
        menu.addItem_(item_copy)

        menu.addItem_(NSMenuItem.separatorItem())

        item_recent = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(
            "Recent Links", None, ""
        )
        self._recent_menu = NSMenu.new()
        self._recent_menu.setDelegate_(self)
        item_recent.setSubmenu_(self._recent_menu)
        menu.addItem_(item_recent)

        menu.addItem_(NSMenuItem.separatorItem())

        item_quit = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(
            "Quit ObsLink", "terminate:", "q"
        )
        menu.addItem_(item_quit)

        self._status_item.setMenu_(menu)

    # ── Modern URL handler (macOS 10.13+) — most reliable path ───────────
    def application_openURLs_(self, app, urls):
        for url in urls:
            _handle_url_async(url.absoluteString())

    # ── Actions ───────────────────────────────────────────────────────────

    def selectFile_(self, sender):
        panel = NSOpenPanel.openPanel()
        panel.setCanChooseFiles_(True)
        panel.setCanChooseDirectories_(True)
        panel.setAllowsMultipleSelection_(True)
        panel.setPrompt_("Copy Link")
        panel.setTitle_("Select file(s) for ObsLink")
        NSApp.activateIgnoringOtherApps_(True)
        if panel.runModal() == NSModalResponseOK:
            paths = [u.path() for u in panel.URLs()]
            self._copy_links(paths)

    def _copy_links(self, paths):
        from core import generate_link, copy_to_clipboard, notify, md_link
        results = []
        for p in paths:
            try:
                url = generate_link(p)
                results.append(md_link(p, url))
            except Exception as exc:
                _log_exc(f"_copy_links {p}")
                try:
                    notify("ObsLink Error", str(exc))
                except Exception:
                    pass
        if results:
            copy_to_clipboard("\n".join(results))
            count = len(results)
            noun = "link" if count == 1 else f"{count} links"
            notify("ObsLink", f"Copied {noun} to clipboard — paste into Obsidian")

    def copyRecentLink_(self, sender):
        from core import copy_to_clipboard, notify, url_for, md_link
        link_id = sender.representedObject()
        name    = sender.title()
        text    = md_link(name, url_for(link_id))
        copy_to_clipboard(text)
        notify("ObsLink", f'Copied link for "{name}"')

    # ── NSMenuDelegate — populate Recent Links lazily ─────────────────────

    def menuWillOpen_(self, menu):
        if menu is self._recent_menu:
            self._populate_recent()

    def _populate_recent(self):
        from core import list_links
        self._recent_menu.removeAllItems()
        links = list_links(10)
        if not links:
            empty = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(
                "(no links yet)", None, ""
            )
            empty.setEnabled_(False)
            self._recent_menu.addItem_(empty)
            return
        for lnk in links:
            item = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(
                lnk["name"], "copyRecentLink:", ""
            )
            item.setTarget_(self)
            item.setRepresentedObject_(lnk["id"])
            item.setToolTip_(lnk["path"])
            self._recent_menu.addItem_(item)


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def main():
    try:
        app = NSApplication.sharedApplication()
        delegate = AppDelegate.new()
        app.setDelegate_(delegate)
        app.run()
    except Exception:
        _log_exc("main()")
        raise


if __name__ == "__main__":
    main()
