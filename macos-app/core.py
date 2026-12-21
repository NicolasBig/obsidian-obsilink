#!/usr/bin/env python3
"""
ObsLink core: persistent file links for Obsidian on macOS.

Each link has an id stored in ~/.obslink/links.db (SQLite). To find the file
again, three methods are tried in this order:
  1. a macOS NSURL bookmark (follows renames and moves on local disks);
  2. for files on a network share (SMB, AFP, NFS, WebDAV): the server URL plus
     the path inside the share. The share is mounted automatically if needed;
  3. the original absolute path.

The same database is read and written by the ObsLink Obsidian plugin, which
also works without this script (it then has no bookmark, only methods 2 and 3).

CLI:
    core.py generate <path> [...]   create links and copy the markdown to the clipboard
    core.py link <path>             create one link and print it as JSON (clipboard untouched)
    core.py resolve <id|url>        print JSON {"path", "error", "server"}
    core.py open <id|url>           open the linked file
    core.py list                    list recent links
"""
from __future__ import annotations
import json
import os
import re
import sys
import sqlite3
import uuid
import subprocess
from pathlib import Path
from urllib.parse import unquote, quote, urlsplit, parse_qs

DB_DIR  = Path.home() / ".obslink"
DB_PATH = DB_DIR / "links.db"
LINK_PREFIX = "obslink://open?id="

# NSURL bookmark option constants (from Apple SDK)
_BOOKMARK_CREATE_DEFAULT    = 0          # standard, persistent bookmark
_BOOKMARK_RESOLVE_NO_UI     = 1 << 8    # NSURLBookmarkResolutionWithoutUI (256)

# Network file systems -> treated as "not local"
NETWORK_FS = {"smbfs", "cifs", "afpfs", "nfs", "webdav"}

# Columns added after v1.0 (kept identical in the Obsidian plugin)
_EXTRA_COLUMNS = ("server_url", "rel_path", "mount_point")


# ---------------------------------------------------------------------------
# Database
# ---------------------------------------------------------------------------

def _db():
    DB_DIR.mkdir(exist_ok=True)
    conn = sqlite3.connect(str(DB_PATH), timeout=5)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS links (
            id           TEXT PRIMARY KEY,
            bookmark     BLOB NOT NULL,
            original     TEXT NOT NULL,
            name         TEXT NOT NULL,
            created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
            server_url   TEXT,
            rel_path     TEXT,
            mount_point  TEXT
        )
    """)
    cols = {r[1] for r in conn.execute("PRAGMA table_info(links)")}
    for col in _EXTRA_COLUMNS:
        if col not in cols:
            try:
                conn.execute(f"ALTER TABLE links ADD COLUMN {col} TEXT")
            except sqlite3.OperationalError:
                pass  # added concurrently by the plugin
    conn.commit()
    return conn


# ---------------------------------------------------------------------------
# Network volumes
# ---------------------------------------------------------------------------

_MOUNT_RE = re.compile(r"^(?P<src>.+?) on (?P<mnt>.+) \((?P<opts>[^()]*)\)$")


def mount_table() -> list[dict]:
    """Parse the output of /sbin/mount."""
    try:
        out = subprocess.run(["/sbin/mount"], capture_output=True, text=True, timeout=5).stdout
    except Exception:
        return []
    return parse_mount_output(out)


def parse_mount_output(out: str) -> list[dict]:
    entries = []
    for line in out.splitlines():
        m = _MOUNT_RE.match(line.strip())
        if not m:
            continue
        mnt = m["mnt"]
        if mnt != "/":
            mnt = mnt.rstrip("/")
        entries.append({
            "source": m["src"],
            "mount": mnt,
            "fstype": m["opts"].split(",")[0].strip(),
        })
    return entries


def server_url_of(entry: dict) -> str | None:
    """Build a URL that can remount this volume (smb://user@server/share...)."""
    fs, src = entry["fstype"], entry["source"]
    if fs in ("smbfs", "cifs") and src.startswith("//"):
        return "smb:" + src
    if fs == "afpfs" and src.startswith("//"):
        return "afp:" + src
    if fs == "nfs" and ":" in src:
        host, p = src.split(":", 1)
        return f"nfs://{host}{p}"
    if fs == "webdav" and src.startswith(("http://", "https://")):
        return src
    return None


def norm_server(url: str) -> str:
    """Key used to compare shares across machines.

    Ignores scheme, user name, case, %-encoding and the domain part of the host,
    so smb://jdupont@nas.boite.local/Projets (Mac) matches \\\\NAS\\Projets (Windows).
    Must stay identical to shareKey() in the Obsidian plugin.
    """
    u = unquote(url).lower().replace("\\", "/")
    u = re.sub(r"^[a-z0-9+.-]+://", "", u)
    u = re.sub(r"^[^@/]*@", "", u)
    u = u.strip("/")
    host, _, rest = u.partition("/")
    if not re.fullmatch(r"[\d.]+|\[[0-9a-f:]+\]", host):
        host = host.split(".")[0]
    return host + "/" + rest.rstrip("/")


def display_server(url: str) -> str:
    """smb://user@server/share -> smb://server/share"""
    return re.sub(r"^([a-z]+://)[^@/]*@", r"\1", unquote(url), flags=re.I)


def _contains(mount: str, path: str) -> bool:
    return mount == "/" or path == mount or path.startswith(mount + "/")


def volume_info(path: str, entries: list[dict] | None = None) -> dict | None:
    """Return server info if *path* is on a network volume, else None."""
    entries = mount_table() if entries is None else entries
    best = None
    for e in entries:
        if _contains(e["mount"], path) and (best is None or len(e["mount"]) > len(best["mount"])):
            best = e
    if not best or best["fstype"] not in NETWORK_FS:
        return None
    url = server_url_of(best)
    if not url:
        return None
    return {
        "server_url": url,
        "rel_path": os.path.relpath(path, best["mount"]),
        "mount_point": best["mount"],
    }


def mount_for_server(url: str) -> str | None:
    key = norm_server(url)
    for e in mount_table():
        u = server_url_of(e)
        if u and norm_server(u) == key:
            return e["mount"]
    return None


def ensure_mounted(url: str, timeout: int = 45) -> str | None:
    """Return the mount point of *url*, mounting it via Finder if needed."""
    mp = mount_for_server(url)
    if mp:
        return mp
    u = url.replace('"', "%22").replace(" ", "%20")
    try:
        subprocess.run(["/usr/bin/osascript", "-e", f'mount volume "{u}"'],
                       capture_output=True, timeout=timeout)
    except Exception:
        pass
    return mount_for_server(url)


# ---------------------------------------------------------------------------
# Bookmark helpers  (require PyObjC / macOS)
# ---------------------------------------------------------------------------

def _make_bookmark(path: str) -> bytes:
    from AppKit import NSURL
    url = NSURL.fileURLWithPath_(path)
    data, error = url.bookmarkDataWithOptions_includingResourceValuesForKeys_relativeToURL_error_(
        _BOOKMARK_CREATE_DEFAULT, None, None, None
    )
    if error or data is None:
        raise RuntimeError(f"Bookmark creation failed: {error}")
    return bytes(data)


def _resolve_bookmark(raw: bytes) -> tuple[str | None, bool]:
    """Return (path, is_stale). Empty bookmarks (created by the plugin) give (None, False)."""
    if not raw:
        return None, False
    try:
        from AppKit import NSURL
        from Foundation import NSData
        ns_data = NSData.dataWithBytes_length_(raw, len(raw))
        url, stale, error = NSURL.URLByResolvingBookmarkData_options_relativeToURL_bookmarkDataIsStale_error_(
            ns_data, _BOOKMARK_RESOLVE_NO_UI, None, None, None
        )
    except Exception:
        return None, False
    if error or url is None:
        return None, False
    return url.path(), bool(stale)


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def _q(v: str) -> str:
    return quote(v, safe="/:")


def build_url(link_id: str, server_url: str | None = None, rel_path: str | None = None,
              original: str | None = None) -> str:
    """Portable link: carries enough to find the file without the database.

    obslink://open?id=<uuid>&srv=smb://server/share&rel=dir/file.pdf   (network file)
    obslink://open?id=<uuid>&p=/Users/me/file.pdf                      (local file)
    Must stay identical to buildUrl() in the Obsidian plugin.
    """
    parts = [f"id={link_id}"]
    if server_url and rel_path:
        parts.append("srv=" + _q(display_server(server_url)))
        parts.append("rel=" + _q(rel_path.replace(os.sep, "/")))
    elif original:
        parts.append("p=" + _q(original))
    return "obslink://open?" + "&".join(parts)


def parse_link(link: str) -> dict:
    """Accept a bare id or a full obslink:// URL."""
    if not link.startswith("obslink:"):
        return {"id": link, "srv": None, "rel": None, "p": None}
    q = parse_qs(urlsplit(link).query)
    g = lambda k: q.get(k, [None])[0]
    return {"id": g("id"), "srv": g("srv"), "rel": g("rel"), "p": g("p")}


def create_link(path: str) -> dict:
    """Create a link for *path* and return its details."""
    path = str(Path(path).resolve())
    name = os.path.basename(path)
    try:
        bookmark = _make_bookmark(path)
    except Exception:
        bookmark = b""          # still findable through server info / path
    vol = volume_info(path) or {}
    link_id = str(uuid.uuid4())

    conn = _db()
    conn.execute(
        "INSERT INTO links (id, bookmark, original, name, server_url, rel_path, mount_point) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        (link_id, bookmark, path, name,
         vol.get("server_url"), vol.get("rel_path"), vol.get("mount_point")),
    )
    conn.commit()
    conn.close()

    return {
        "id": link_id,
        "url": build_url(link_id, vol.get("server_url"), vol.get("rel_path"), path),
        "name": name,
        "path": path,
        "server_url": vol.get("server_url"),
        "rel_path": vol.get("rel_path"),
    }


def generate_link(path: str) -> str:
    """Create a persistent obslink:// URL for *path*. Returns the raw URL."""
    return create_link(path)["url"]


def url_for(link_id: str) -> str:
    """Portable URL of an existing link (used by the Recent Links menu)."""
    conn = _db()
    row = conn.execute("SELECT original, server_url, rel_path FROM links WHERE id = ?",
                       (link_id,)).fetchone()
    conn.close()
    if not row:
        return LINK_PREFIX + link_id
    return build_url(link_id, row[1], row[2], row[0])


def resolve_link(link: str) -> dict:
    """Find the current location of a link (bare id or obslink:// URL).

    Uses the database when the id is known (bookmark first), otherwise the
    information carried by the URL itself (links created on Windows / Linux).
    Returns {"path": str|None, "error": None|"unknown_id"|"server_unreachable"|"not_found",
             "server": str|None}
    """
    info = parse_link(link)
    link_id = info["id"]
    row = None
    conn = _db()
    if link_id:
        row = conn.execute(
            "SELECT bookmark, original, server_url, rel_path FROM links WHERE id = ?", (link_id,)
        ).fetchone()
    if row:
        bookmark, original, server, rel = row
    else:
        bookmark, original, server, rel = b"", None, None, None
    server = server or info["srv"]
    rel = rel or info["rel"]
    original = original or info["p"]
    if not row and not (server or original):
        conn.close()
        return {"path": None, "error": "unknown_id", "server": None}

    # 1. Bookmark
    p, stale = _resolve_bookmark(bytes(bookmark) if bookmark else b"")
    if p and os.path.exists(p):
        if stale:
            try:
                conn.execute("UPDATE links SET bookmark = ? WHERE id = ?", (_make_bookmark(p), link_id))
                conn.commit()
            except Exception:
                pass
        conn.close()
        return {"path": p, "error": None, "server": server}
    conn.close()

    # 2. Server + path inside the share
    unreachable = False
    if server and rel:
        mp = ensure_mounted(server)
        if mp:
            cand = os.path.join(mp, *rel.split("/"))
            if os.path.exists(cand):
                return {"path": cand, "error": None, "server": server}
        else:
            unreachable = True

    # 3. Original path
    if original and os.path.exists(original):
        return {"path": original, "error": None, "server": server}

    return {"path": None, "error": "server_unreachable" if unreachable else "not_found", "server": server}


def error_message(res: dict) -> str:
    err = res.get("error")
    if err == "server_unreachable":
        return (f"Partage inaccessible ({display_server(res['server'])}). "
                "Connecte-toi au réseau pro ou au VPN.")
    if err == "unknown_id":
        return "Ce lien n'existe pas dans la base ObsLink."
    return "Fichier introuvable : il a peut-être été supprimé ou déplacé."


def open_link(link: str) -> dict:
    """Open the file for a link (id or URL). Returns the resolve_link() result."""
    res = resolve_link(link)
    if res["path"]:
        subprocess.run(["open", res["path"]], check=False)
    return res


def list_links(limit: int = 20) -> list[dict]:
    """Return the *limit* most-recent links as a list of dicts."""
    conn = _db()
    rows = conn.execute(
        "SELECT id, name, original, created_at FROM links "
        "ORDER BY created_at DESC LIMIT ?",
        (limit,),
    ).fetchall()
    conn.close()
    return [{"id": r[0], "name": r[1], "path": r[2], "created": r[3]} for r in rows]


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def copy_to_clipboard(text: str):
    subprocess.run(["pbcopy"], input=text.encode(), check=False)


def notify(title: str, message: str):
    script = (
        f'display notification "{message.replace(chr(34), chr(39))}" '
        f'with title "{title.replace(chr(34), chr(39))}"'
    )
    subprocess.run(["osascript", "-e", script], capture_output=True)


def md_link(path: str, url: str) -> str:
    """Return an Obsidian-ready markdown link."""
    name = os.path.basename(path).replace("[", "\\[").replace("]", "\\]")
    return f"[{name}]({url})"


# ---------------------------------------------------------------------------
# CLI entry point
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""

    if cmd == "generate":
        paths = sys.argv[2:]
        if not paths:
            sys.exit("Usage: core.py generate <path> [path2 ...]")
        results = []
        for p in paths:
            try:
                url = generate_link(p)
                results.append(md_link(p, url))
            except Exception as exc:
                print(f"Error for {p}: {exc}", file=sys.stderr)
        if results:
            text = "\n".join(results)
            copy_to_clipboard(text)
            notify("ObsLink", f"{len(results)} lien(s) copié(s)")
            print(text)

    elif cmd == "link":
        if len(sys.argv) < 3:
            sys.exit("Usage: core.py link <path>")
        print(json.dumps(create_link(sys.argv[2]), ensure_ascii=False))

    elif cmd == "resolve":
        if len(sys.argv) < 3:
            sys.exit("Usage: core.py resolve <id|obslink-url>")
        res = resolve_link(sys.argv[2])
        print(json.dumps(res, ensure_ascii=False))
        sys.exit(0 if res["path"] else 1)

    elif cmd == "open":
        if len(sys.argv) < 3:
            sys.exit("Usage: core.py open <id|obslink-url>")
        res = open_link(sys.argv[2])
        if not res["path"]:
            notify("ObsLink", error_message(res))
            sys.exit(1)

    elif cmd == "list":
        for lnk in list_links():
            print(f"[{lnk['id'][:8]}]  {lnk['name']}\n         {lnk['path']}")

    else:
        sys.exit("Usage: core.py [generate|link|resolve|open|list] ...")
