'use strict';
/*
 * ObsLink — Obsidian plugin (macOS, Windows, Linux)
 *
 * - Drag and drop a file located outside the vault (network share or local disk):
 *   creates an obslink:// link and a lightweight JPEG thumbnail saved next to the note,
 *   without copying the file into the vault.
 * - Click an obslink:// link: finds the file (connects to the share if needed) and opens it.
 *
 * Links are portable: they carry the server and the path inside the share
 * (obslink://open?id=…&srv=smb://server/share&rel=folder/file.pdf). A link created
 * on a Mac therefore opens on Windows or Linux, and vice versa.
 *
 * On a Mac, if the ObsLink app is installed (~/.obslink/core.py), the plugin uses it too
 * (macOS bookmarks, ~/.obslink/links.db database shared with the 🔗 menu and Finder).
 */
const obsidian = require('obsidian');
const { Plugin, Notice, PluginSettingTab, Setting, MarkdownView, normalizePath } = obsidian;
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';
const OS_NAME = IS_MAC ? 'macOS' : IS_WIN ? 'Windows' : IS_LINUX ? 'Linux' : process.platform;

const OBS_DIR = path.join(os.homedir(), '.obslink');
const DB_PATH = path.join(OBS_DIR, 'links.db');
const CORE_PATH = path.join(OBS_DIR, 'core.py');
const PY_PATH_FILE = path.join(OBS_DIR, 'python_path');
const LINK_RE = /obslink:\/\/open\?[^)\s]+/g;

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.tif', '.tiff', '.heic', '.heif', '.gif',
  '.bmp', '.webp', '.psd', '.jp2', '.avif', '.dng', '.cr2', '.cr3', '.nef', '.arw', '.raf', '.orf', '.rw2']);
const OFFICE_EXT = new Set(['.doc', '.docx', '.ppt', '.pptx', '.xls', '.xlsx', '.odt', '.odp', '.ods', '.rtf']);
const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.avi', '.mkv', '.webm', '.mpg', '.mpeg', '.wmv']);

const DEFAULT_SETTINGS = {
  thumbSize: 300,        // longest side, in px
  thumbQuality: 60,      // WebP/JPEG quality (0-100)
  embedWidth: 200,       // display width in the note
  handleLocal: true,     // also local files outside the vault
  hiResSize: 2000,       // "print" previews
  hiResQuality: 90,
  thumbSubfolder: '',    // '' = same folder as the note
  useAttachmentFolder: true, // previews go where Obsidian / Custom Attachment Location puts attachments
  showServerPath: false, // add the server path as text under the link
  askOnDrop: true,       // ask "link + preview" or "import into the vault" on each drop
  useApp: true,          // Mac: use the ObsLink app if installed
  thumbFormat: 'webp',   // 'webp' (lighter at equal quality) or 'jpeg' (Word / Pandoc export)
};

// ───────────────────────── utilities ─────────────────────────

function run(cmd, args, timeout = 60000) {
  return new Promise((resolve) => {
    cp.execFile(cmd, args, { timeout, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', windowsHide: true },
      (err, stdout, stderr) => resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '' }));
  });
}

function exists(p) {
  try { return fs.existsSync(p); } catch (e) { return false; }
}

/** File existence with a time limit (an offline share can block for a long time). */
function existsWithin(p, ms) {
  return Promise.race([
    fs.promises.access(p).then(() => true, () => false),
    new Promise((r) => setTimeout(() => r(false), ms)),
  ]);
}

function lastJson(stdout) {
  const line = stdout.trim().split('\n').pop();
  if (!line) return null;
  try { return JSON.parse(line); } catch (e) { return null; }
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch (e) { return s; }
}

const whichCache = {};
function which(cmd) {
  if (cmd in whichCache) return whichCache[cmd];
  const dirs = (process.env.PATH || '').split(path.delimiter)
    .concat(['/usr/bin', '/usr/local/bin', '/bin', '/opt/homebrew/bin', '/snap/bin']);
  const exts = IS_WIN ? ['.exe', '.cmd', ''] : [''];
  let found = null;
  outer: for (const d of dirs) {
    if (!d) continue;
    for (const e of exts) {
      const p = path.join(d, cmd + e);
      try { if (fs.statSync(p).isFile()) { fs.accessSync(p, fs.constants.X_OK); found = p; break outer; } } catch (err) { /* next */ }
    }
  }
  whichCache[cmd] = found;
  return found;
}

function realPath(p) {
  try { return fs.realpathSync.native(p); } catch (e) { return p; }
}

/** Is p inside root? (case-insensitive on Mac and Windows) */
function inside(root, p) {
  let a = root, b = p;
  if (!IS_LINUX) { a = a.toLowerCase(); b = b.toLowerCase(); }
  const rel = path.relative(a, b);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function electron() {
  try { return require('electron'); } catch (e) { return null; }
}

function filePathOf(file) {
  const el = electron();
  try {
    if (el && el.webUtils && el.webUtils.getPathForFile) {
      const p = el.webUtils.getPathForFile(file);
      if (p) return p;
    }
  } catch (e) { /* older Electron */ }
  return file.path || null;
}

// ───────────────────────── servers and portable links ─────────────────────────

/**
 * Key used to compare shares across machines: ignores scheme, user, case,
 * %-encoding and domain (nas.company.local = NAS). Identical to norm_server() in core.py.
 */
function shareKey(url) {
  let u = safeDecode(url).toLowerCase().replace(/\\/g, '/');
  u = u.replace(/^[a-z0-9+.-]+:\/\//, '').replace(/^[^@/]*@/, '').replace(/^\/+|\/+$/g, '');
  const i = u.indexOf('/');
  let host = i < 0 ? u : u.slice(0, i);
  const rest = i < 0 ? '' : u.slice(i + 1);
  if (!/^[\d.]+$|^\[[0-9a-f:]+\]$/.test(host)) host = host.split('.')[0];
  return host + '/' + rest.replace(/\/+$/, '');
}

/** smb://user@server/share -> smb://server/share (decoded) */
function displayServer(url) {
  return safeDecode(url || '').replace(/^([a-z]+:\/\/)[^@/]*@/i, '$1');
}

function enc(v) {
  return encodeURIComponent(v).replace(/%2F/gi, '/').replace(/%3A/gi, ':')
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

/** Identical to build_url() in core.py. */
function buildUrl({ id, server_url, rel_path, original }) {
  const parts = [`id=${id}`];
  if (server_url && rel_path) {
    parts.push('srv=' + enc(displayServer(server_url)));
    parts.push('rel=' + enc(rel_path.split(path.sep).join('/')));
  } else if (original) {
    parts.push('p=' + enc(original));
  }
  return 'obslink://open?' + parts.join('&');
}

function parseLink(url) {
  const out = { id: null, srv: null, rel: null, p: null, pages: null, ac: null };
  const qi = url.indexOf('?');
  if (qi < 0) return out;
  for (const kv of url.slice(qi + 1).split('&')) {
    const j = kv.indexOf('=');
    if (j < 0) continue;
    const k = kv.slice(0, j);
    if (k in out) out[k] = safeDecode(kv.slice(j + 1));
  }
  return out;
}

function parseServer(srv) {
  const m = /^([a-z]+):\/\/(?:[^@/]*@)?([^/]+)\/(.+?)\/?$/i.exec(safeDecode(srv || ''));
  return m ? { scheme: m[1].toLowerCase(), host: m[2], share: m[3] } : null;
}

// ───────────────────────── macOS: volumes ─────────────────────────

const MAC_NETWORK_FS = new Set(['smbfs', 'cifs', 'afpfs', 'nfs', 'webdav']);
const MOUNT_RE = /^(.+?) on (.+) \(([^()]*)\)$/;

function parseMountOutput(out) {
  const entries = [];
  for (const raw of out.split('\n')) {
    const m = MOUNT_RE.exec(raw.trim());
    if (!m) continue;
    let mnt = m[2];
    if (mnt !== '/') mnt = mnt.replace(/\/+$/, '');
    entries.push({ source: m[1], mount: mnt, fstype: m[3].split(',')[0].trim() });
  }
  return entries;
}

function serverUrlOf(e) {
  const { fstype, source } = e;
  if (['smbfs', 'cifs', 'smb3'].includes(fstype) && source.startsWith('//')) return 'smb:' + source;
  if (fstype === 'afpfs' && source.startsWith('//')) return 'afp:' + source;
  if (/^nfs4?$/.test(fstype) && source.includes(':')) {
    const i = source.indexOf(':');
    return `nfs://${source.slice(0, i)}${source.slice(i + 1)}`;
  }
  if (fstype === 'webdav' && /^https?:\/\//.test(source)) return source;
  return null;
}

let mountCache = { t: 0, entries: [] };
function macMounts(force = false) {
  const now = Date.now();
  if (!force && now - mountCache.t < 3000) return mountCache.entries;
  let out = '';
  try { out = cp.execFileSync('/sbin/mount', { encoding: 'utf8', timeout: 5000 }); } catch (e) { /* ignore */ }
  mountCache = { t: now, entries: parseMountOutput(out) };
  return mountCache.entries;
}

function bestMount(entries, p, networkTypes) {
  let best = null;
  for (const e of entries) {
    const m = e.mount;
    const hit = m === '/' || p === m || p.startsWith(m + '/');
    if (hit && (!best || m.length > best.mount.length)) best = e;
  }
  if (!best || !networkTypes.has(best.fstype)) return null;
  const url = serverUrlOf(best);
  if (!url) return null;
  return { server_url: url, rel_path: path.posix.relative(best.mount, p), mount_point: best.mount };
}

function mountForServer(entries, url) {
  const key = shareKey(url);
  for (const e of entries) {
    const u = serverUrlOf(e);
    if (u && shareKey(u) === key) return e.mount;
  }
  return null;
}

async function macLocateShare(srv) {
  let mp = mountForServer(macMounts(true), srv);
  if (mp) return mp;
  const notice = new Notice(`ObsLink: connecting to ${displayServer(srv)}…`, 0);
  const u = srv.replace(/"/g, '%22').replace(/ /g, '%20');
  await run('/usr/bin/osascript', ['-e', `mount volume "${u}"`], 45000);
  notice.hide();
  return mountForServer(macMounts(true), srv);
}

// ───────────────────────── Windows: shares ─────────────────────────

let winDrives = {};   // { 'Z': '\\\\nas\\projects' } network drives

async function refreshWinDrives() {
  if (!IS_WIN) return;
  const script = "Get-PSDrive -PSProvider FileSystem | Where-Object { $_.DisplayRoot -like '\\\\*' } | "
    + "ForEach-Object { $_.Name + '|' + $_.DisplayRoot }";
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 20000);
  if (!r.ok) return;
  const map = {};
  for (const line of r.stdout.split(/\r?\n/)) {
    const [d, root] = line.trim().split('|');
    if (d && root) map[d.toUpperCase()] = root.trim();
  }
  winDrives = map;
}

const UNC_RE = /^\\\\([^\\?.][^\\]*)\\([^\\]+)(?:\\(.*))?$/;

function winVolumeInfo(p) {
  let host, share, rest;
  const m = UNC_RE.exec(p);
  if (m) { [, host, share, rest] = m; }
  else {
    const d = /^([A-Za-z]):(?:\\(.*))?$/.exec(p);
    const root = d && winDrives[d[1].toUpperCase()];
    const r = root && UNC_RE.exec(root);
    if (!r) return null;
    [, host, share] = r;
    rest = [r[3], d[2]].filter(Boolean).join('\\');
  }
  return {
    server_url: `smb://${host}/${share}`,
    rel_path: (rest || '').replace(/\\/g, '/'),
    mount_point: `\\\\${host}\\${share}`,
  };
}

async function winLocateShare(srv) {
  const s = parseServer(srv);
  if (!s || s.scheme !== 'smb') return null;
  const base = `\\\\${s.host}\\${s.share.replace(/\//g, '\\')}`;
  const notice = new Notice(`ObsLink: connecting to ${base}…`, 0);
  let ok = await existsWithin(base, 20000);
  if (!ok && s.host.includes('.')) {
    // Retry with the short name (\\NAS instead of \\nas.company.local)
    const short = `\\\\${s.host.split('.')[0]}\\${s.share.replace(/\//g, '\\')}`;
    if (await existsWithin(short, 20000)) { notice.hide(); return short; }
  }
  notice.hide();
  return ok ? base : null;
}

// ───────────────────────── Linux: mounts ─────────────────────────

const LINUX_NETWORK_FS = new Set(['cifs', 'smb3', 'smbfs', 'nfs', 'nfs4']);

function unescapeMount(s) {
  return s.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
}

function parseProcMounts(out) {
  const entries = [];
  for (const line of out.split('\n')) {
    const f = line.split(' ');
    if (f.length < 3) continue;
    let mnt = unescapeMount(f[1]);
    if (mnt !== '/') mnt = mnt.replace(/\/+$/, '');
    entries.push({ source: unescapeMount(f[0]), mount: mnt, fstype: f[2] });
  }
  return entries;
}

function linuxMounts() {
  try { return parseProcMounts(fs.readFileSync('/proc/self/mounts', 'utf8')); } catch (e) { return []; }
}

function gvfsRoot() {
  const uid = process.getuid ? process.getuid() : 1000;
  return `/run/user/${uid}/gvfs`;
}

const GVFS_RE = /^(.*\/gvfs\/smb-share:([^/]+))(?:\/(.*))?$/;

function parseGvfsName(name) {
  const kv = {};
  for (const part of name.split(',')) {
    const i = part.indexOf('=');
    if (i > 0) kv[part.slice(0, i)] = safeDecode(part.slice(i + 1));
  }
  return kv;
}

function linuxVolumeInfo(p, entries) {
  const g = GVFS_RE.exec(p);
  if (g) {
    const kv = parseGvfsName(g[2]);
    if (kv.server && kv.share)
      return { server_url: `smb://${kv.server}/${kv.share}`, rel_path: g[3] || '', mount_point: g[1] };
  }
  return bestMount(entries || linuxMounts(), p, LINUX_NETWORK_FS);
}

function linuxFindShare(srv) {
  const mp = mountForServer(linuxMounts(), srv);
  if (mp) return mp;
  const key = shareKey(srv);
  const root = gvfsRoot();
  let names = [];
  try { names = fs.readdirSync(root); } catch (e) { return null; }
  for (const n of names) {
    if (!n.startsWith('smb-share:')) continue;
    const kv = parseGvfsName(n.slice('smb-share:'.length));
    if (kv.server && kv.share && shareKey(`smb://${kv.server}/${kv.share}`) === key) return path.join(root, n);
  }
  return null;
}

async function linuxLocateShare(srv) {
  let mp = linuxFindShare(srv);
  if (mp) return mp;
  const gio = which('gio');
  if (!gio || !/^smb:/i.test(srv)) return null;
  const notice = new Notice(`ObsLink: connecting to ${displayServer(srv)}…`, 0);
  await run(gio, ['mount', displayServer(srv).replace(/ /g, '%20')], 45000);
  notice.hide();
  return linuxFindShare(srv);
}

// ───────────────────────── common layer ─────────────────────────

/** Server info if the path is on a network share, else null. */
function volumeInfo(p) {
  if (IS_MAC) return bestMount(macMounts(), p, MAC_NETWORK_FS);
  if (IS_WIN) return winVolumeInfo(p);
  if (IS_LINUX) return linuxVolumeInfo(p);
  return null;
}

/** Local folder matching the share root, connecting to it if needed. */
async function locateShare(srv) {
  if (IS_MAC) return macLocateShare(srv);
  if (IS_WIN) return winLocateShare(srv);
  if (IS_LINUX) return linuxLocateShare(srv);
  return null;
}

async function openFile(p) {
  const el = electron();
  if (el && el.shell && el.shell.openPath) {
    const err = await el.shell.openPath(p);
    if (!err) return;
  }
  if (IS_MAC) await run('/usr/bin/open', [p]);
  else if (IS_WIN) await run('explorer.exe', [p]);
  else await run(which('xdg-open') || 'xdg-open', [p]);
}

// ───────────────────────── Mac: SQLite database and app ─────────────────────────

function q(v) {
  if (v === null || v === undefined) return 'NULL';
  return "'" + String(v).replace(/'/g, "''") + "'";
}

function hasMacDb() {
  return IS_MAC && exists('/usr/bin/sqlite3');
}

async function sql(query, json = false) {
  fs.mkdirSync(OBS_DIR, { recursive: true });
  const args = ['-cmd', '.timeout 5000'];
  if (json) args.push('-json');
  args.push(DB_PATH, query);
  const r = await run('/usr/bin/sqlite3', args, 15000);
  if (!r.ok) throw new Error('sqlite3 : ' + r.stderr.trim());
  if (!json) return r.stdout;
  const s = r.stdout.trim();
  return s ? JSON.parse(s) : [];
}

let schemaReady = false;
async function ensureSchema() {
  if (schemaReady) return;
  await sql(`CREATE TABLE IF NOT EXISTS links (
    id TEXT PRIMARY KEY, bookmark BLOB NOT NULL, original TEXT NOT NULL, name TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP, server_url TEXT, rel_path TEXT, mount_point TEXT);`);
  const cols = (await sql('PRAGMA table_info(links);', true)).map((c) => c.name);
  for (const c of ['server_url', 'rel_path', 'mount_point']) {
    if (!cols.includes(c)) {
      try { await sql(`ALTER TABLE links ADD COLUMN ${c} TEXT;`); } catch (e) { /* added concurrently */ }
    }
  }
  schemaReady = true;
}

async function macDbRow(id) {
  if (!hasMacDb() || !exists(DB_PATH) || !id) return null;
  try {
    await ensureSchema();
    const rows = await sql(`SELECT original, server_url, rel_path FROM links WHERE id = ${q(id)};`, true);
    return rows[0] || null;
  } catch (e) { return null; }
}

function appCore() {
  if (!IS_MAC) return null;
  try {
    if (!exists(CORE_PATH)) return null;
    const py = fs.readFileSync(PY_PATH_FILE, 'utf8').trim();
    if (py && exists(py)) return { py, core: CORE_PATH };
  } catch (e) { /* app not installed */ }
  return null;
}

// ───────────────────────── links ─────────────────────────

async function createLink(p, useApp) {
  const core = useApp ? appCore() : null;
  if (core) {
    const r = await run(core.py, [core.core, 'link', p], 30000);
    const res = r.ok ? lastJson(r.stdout) : null;
    if (res && res.id && res.url) return res;
    console.warn('ObsLink: app unavailable, standalone mode', r.stderr);
  }
  const id = crypto.randomUUID();
  const vol = volumeInfo(p);
  const name = path.basename(p);
  const url = buildUrl({ id, server_url: vol && vol.server_url, rel_path: vol && vol.rel_path, original: p });
  if (hasMacDb()) {   // for the app's "Recent Links" menu, if it gets installed later
    try {
      await ensureSchema();
      await sql(`INSERT INTO links (id, bookmark, original, name, server_url, rel_path, mount_point)
        VALUES (${q(id)}, X'', ${q(p)}, ${q(name)}, ${q(vol && vol.server_url)}, ${q(vol && vol.rel_path)}, ${q(vol && vol.mount_point)});`);
    } catch (e) { console.warn('ObsLink: database not updated', e); }
  }
  return { id, url, name, path: p, server_url: vol ? vol.server_url : null, rel_path: vol ? vol.rel_path : null };
}

/**
 * dead: optional Set of shareKey() already found unreachable during a batch, so an offline
 * share is not remounted (45 s + Finder dialog) once per link of the note.
 */
async function resolveLink(url, useApp, dead) {
  const srv = parseLink(url).srv;
  if (dead && srv && dead.has(shareKey(srv))) return { path: null, error: 'server_unreachable', server: srv };
  const res = await resolveLinkOnce(url, useApp);
  if (dead && res.error === 'server_unreachable' && res.server) dead.add(shareKey(res.server));
  return res;
}

async function resolveLinkOnce(url, useApp) {
  const core = useApp ? appCore() : null;
  if (core) {
    const r = await run(core.py, [core.core, 'resolve', url], 90000);
    const res = lastJson(r.stdout);   // exit code 1 = not found, but JSON anyway
    // An outdated app (setup.sh not re-run) does not understand portable URLs:
    // only trust it when it found the file or the share is unreachable.
    if (res && (res.path || res.error === 'server_unreachable')) return res;
  }
  let { id, srv, rel, p } = parseLink(url);
  if (!srv && !p) {
    const row = await macDbRow(id);   // old link (id only) created on this Mac
    if (row) { srv = row.server_url; rel = row.rel_path; p = row.original; }
  }
  if (!srv && !p) return { path: null, error: id ? 'legacy_link' : 'unknown_id', server: null };

  let unreachable = false;
  if (srv && rel) {
    const base = await locateShare(srv);
    if (base) {
      const cand = path.join(base, ...rel.split('/'));
      if (await existsWithin(cand, 20000)) return { path: cand, error: null, server: srv };
    } else {
      unreachable = true;
    }
  }
  if (p && await existsWithin(p, 5000)) return { path: p, error: null, server: srv };
  return { path: null, error: unreachable ? 'server_unreachable' : 'not_found', server: srv };
}

function errorMessage(res) {
  if (res.error === 'server_unreachable')
    return `Share unreachable (${displayServer(res.server)}). Connect to the office network or VPN.`
      + (IS_LINUX ? " On Linux, connect to the share once from the file manager and save the password." : '');
  if (res.error === 'legacy_link')
    return "Link created before the portable version. On the Mac, open the note and run the command \"Make links in this note portable\".";
  if (res.error === 'unknown_id') return "Invalid ObsLink link.";
  return 'File not found: it may have been deleted or moved.';
}

function escapeLinkText(s) {
  return s.replace(/([\[\]])/g, '\\$1');
}

// ───────────────────────── thumbnails ─────────────────────────

function toJpegBuffer(img, size, quality) {
  if (!img || img.isEmpty()) return null;
  const { width, height } = img.getSize();
  const scale = Math.min(1, size / Math.max(width, height));
  const r = scale < 1
    ? img.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'best' })
    : img;
  return r.toJPEG(quality);
}

/** JPEG/PNG without external tools (all platforms). */
async function nativeResize(src, size, quality) {
  const el = electron();
  if (!el || !el.nativeImage) return null;
  try {
    const buf = await fs.promises.readFile(src);
    return toJpegBuffer(el.nativeImage.createFromBuffer(buf), size, quality);
  } catch (e) { return null; }
}

/** System thumbnail (Mac, Windows: the one shown by Finder / File Explorer). */
async function systemThumb(src, size, quality) {
  const el = electron();
  if (!el || !el.nativeImage || !el.nativeImage.createThumbnailFromPath) return null;
  try {
    const img = await el.nativeImage.createThumbnailFromPath(src, { width: size, height: size });
    return toJpegBuffer(img, size, quality);
  } catch (e) { return null; }
}

async function macThumb(src, out, tmp, size, quality, isImg) {
  const toJpeg = async (input) => {
    // sips -Z also enlarges: only downscale (a small figure stays sharp and light)
    const g = await run('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', input], 60000);
    const px = Math.max(0, ...[...g.stdout.matchAll(/pixel(?:Width|Height): (\d+)/g)].map((m) => +m[1]));
    const z = px && px <= size ? [] : ['-Z', String(size)];
    const r = await run('/usr/bin/sips', [...z, '-s', 'format', 'jpeg',
      '-s', 'formatOptions', String(quality), input, '--out', out], 300000);
    return r.ok && exists(out);
  };
  // Image: sips directly on the original (exact size, single network read)
  if (isImg && await toJpeg(src)) return fs.readFileSync(out);
  // Other files (PDF, Office, video…): Quick Look then sips
  await run('/usr/bin/qlmanage', ['-t', '-s', String(size), '-o', tmp, src], 300000);
  const png = fs.readdirSync(tmp).find((f) => f.endsWith('.png'));
  if (png && await toJpeg(path.join(tmp, png))) return fs.readFileSync(out);
  return null;
}

function psQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

/** Windows: WIC decoding (same codecs as the Photos app), downscaled while decoding. */
async function winWicThumb(src, out, size, quality) {
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationCore
$src = ${psQuote(src)}; $out = ${psQuote(out)}; $size = ${size}; $q = ${quality}
$I = [System.Windows.Media.Imaging.BitmapCreateOptions]
$C = [System.Windows.Media.Imaging.BitmapCacheOption]
$st = [System.IO.File]::OpenRead($src)
try {
  $dec = [System.Windows.Media.Imaging.BitmapDecoder]::Create($st, $I::DelayCreation, $C::None)
  $f = $dec.Frames[0]; $w = $f.PixelWidth; $h = $f.PixelHeight
  $orient = 1
  foreach ($k in '/app1/ifd/{ushort=274}', '/ifd/{ushort=274}') {
    try { $v = $f.Metadata.GetQuery($k); if ($v) { $orient = [int]$v; break } } catch {}
  }
  $st.Position = 0
  $bi = New-Object System.Windows.Media.Imaging.BitmapImage
  $bi.BeginInit(); $bi.StreamSource = $st; $bi.CacheOption = $C::OnLoad
  $bi.CreateOptions = $I::IgnoreColorProfile
  if ([Math]::Max($w, $h) -gt $size) { if ($w -ge $h) { $bi.DecodePixelWidth = $size } else { $bi.DecodePixelHeight = $size } }
  $bi.EndInit()
} finally { $st.Close() }
$img = $bi
$angle = switch ($orient) { 3 { 180 } 6 { 90 } 8 { 270 } default { 0 } }
if ($angle -ne 0) { $img = New-Object System.Windows.Media.Imaging.TransformedBitmap($img, (New-Object System.Windows.Media.RotateTransform($angle))) }
$enc = New-Object System.Windows.Media.Imaging.JpegBitmapEncoder
$enc.QualityLevel = $q
$enc.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($img))
$fs = [System.IO.File]::Create($out)
try { $enc.Save($fs) } finally { $fs.Close() }
`;
  const b64 = Buffer.from(script, 'utf16le').toString('base64');
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', b64], 300000);
  return r.ok && exists(out);
}

async function linuxPdfPage(pdf, tmp, size, quality) {
  const pp = which('pdftoppm');
  if (!pp) return null;
  const base = path.join(tmp, 'page');
  const r = await run(pp, ['-jpeg', '-jpegopt', `quality=${quality}`, '-f', '1', '-l', '1',
    '-scale-to', String(size), '-singlefile', pdf, base], 180000);
  return r.ok && exists(base + '.jpg') ? fs.readFileSync(base + '.jpg') : null;
}

async function linuxThumb(src, out, tmp, size, quality, ext) {
  if (IMAGE_EXT.has(ext)) {
    const vt = which('vipsthumbnail');   // fast and memory-efficient, even for huge TIFFs
    if (vt) {
      const r = await run(vt, [src, '-s', `${size}x${size}`, '-o', `${out}[Q=${quality},strip]`], 300000);
      if (r.ok && exists(out)) return fs.readFileSync(out);
    }
    const mg = which('magick') || which('convert');
    if (mg) {
      const r = await run(mg, [src + '[0]', '-auto-orient', '-thumbnail', `${size}x${size}>`,
        '-quality', String(quality), out], 300000);
      if (r.ok && exists(out)) return fs.readFileSync(out);
    }
  }
  if (ext === '.pdf') return linuxPdfPage(src, tmp, size, quality);
  if (OFFICE_EXT.has(ext)) {
    const so = which('soffice') || which('libreoffice');
    if (!so) return null;
    const r = await run(so, [`-env:UserInstallation=file://${tmp}/lo`, '--headless', '--convert-to', 'pdf',
      '--outdir', tmp, src], 300000);
    const pdf = path.join(tmp, path.parse(src).name + '.pdf');
    return r.ok && exists(pdf) ? linuxPdfPage(pdf, tmp, size, quality) : null;
  }
  if (VIDEO_EXT.has(ext)) {
    const ft = which('ffmpegthumbnailer');
    if (ft) {
      const r = await run(ft, ['-i', src, '-o', out, '-s', String(size), '-q', String(Math.round(quality / 10)), '-c', 'jpeg'], 180000);
      if (r.ok && exists(out)) return fs.readFileSync(out);
    }
    const ff = which('ffmpeg');
    if (ff) {
      const qv = Math.max(2, Math.round(31 - quality * 0.29));
      const r = await run(ff, ['-y', '-ss', '1', '-i', src, '-frames:v', '1',
        '-vf', `scale=${size}:${size}:force_original_aspect_ratio=decrease`, '-q:v', String(qv), out], 180000);
      if (r.ok && exists(out)) return fs.readFileSync(out);
    }
  }
  return null;
}

/** Returns a JPEG Buffer, or null if no preview is possible. */
async function makeThumb(src, size, quality) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'obslink-'));
  const out = path.join(tmp, 'thumb.jpg');
  const ext = path.extname(src).toLowerCase();
  const isImg = IMAGE_EXT.has(ext);
  try {
    let buf = null;
    if (IS_MAC) buf = await macThumb(src, out, tmp, size, quality, isImg);
    else if (IS_WIN) {
      if (isImg && await winWicThumb(src, out, size, quality)) buf = fs.readFileSync(out);
      if (!buf) buf = await systemThumb(src, size, quality);
    } else if (IS_LINUX) buf = await linuxThumb(src, out, tmp, size, quality, ext);
    if (!buf && IS_MAC) buf = await systemThumb(src, size, quality);
    if (!buf && ['.jpg', '.jpeg', '.png'].includes(ext)) buf = await nativeResize(src, size, quality);
    return buf;
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

function linuxToolsReport() {
  const tools = {
    'vipsthumbnail / ImageMagick (images)': which('vipsthumbnail') || which('magick') || which('convert'),
    'pdftoppm (PDF)': which('pdftoppm'),
    'LibreOffice (Word, PowerPoint, Excel)': which('soffice') || which('libreoffice'),
    'ffmpegthumbnailer / ffmpeg (videos)': which('ffmpegthumbnailer') || which('ffmpeg'),
    'gio (connecting to shares)': which('gio'),
  };
  return Object.entries(tools).map(([k, v]) => `${v ? '✅' : '❌'} ${k}`);
}

// ───────────────────────── multi-image sources (TIFF stacks, PDF, slides) ─────────────────────────
//
// A "source" is a file holding several images. Interface:
//   { n, summary, highBit, grid, label(i), tag(i), thumb(i, size) -> canvas,
//     render(indices, size, { ac }) -> canvas (one image, or a contact sheet), close() }
// openSource() returns null when the file is not one of these (or cannot be decoded):
// the caller then falls back to makeThumb() (sips / Quick Look / system thumbnail).

const TIFF_EXT = new Set(['.tif', '.tiff']);
const SLIDE_EXT = new Set(['.ppt', '.pptx', '.pps', '.ppsx', '.odp', '.key']);
const MAC_SOFFICE = '/Applications/LibreOffice.app/Contents/MacOS/soffice';

async function readAt(fd, pos, len) {
  const b = Buffer.alloc(len);
  const { bytesRead } = await fd.read(b, 0, len, pos);
  return b.subarray(0, bytesRead);
}

function packbits(b) {
  const out = [];
  for (let i = 0; i < b.length;) {
    const n = (b[i++] << 24) >> 24;
    if (n >= 0) { out.push(b.subarray(i, i + n + 1)); i += n + 1; }
    else if (n !== -128) { out.push(Buffer.alloc(1 - n, b[i++])); }
  }
  return Buffer.concat(out);
}

/** TIFF LZW (MSB first, codes of 9 to 12 bits, "early change"). */
function lzw(src) {
  const prefix = new Int32Array(4096), suffix = new Uint8Array(4096), first = new Uint8Array(4096), len = new Int32Array(4096);
  for (let i = 0; i < 256; i++) { prefix[i] = -1; suffix[i] = i; first[i] = i; len[i] = 1; }
  let out = new Uint8Array(Math.max(4096, src.length * 3)), o = 0;
  const emit = (code) => {
    const L = len[code];
    if (o + L > out.length) { const n = new Uint8Array((o + L) * 2); n.set(out); out = n; }
    for (let k = o + L - 1, c = code; k >= o; k--, c = prefix[c]) out[k] = suffix[c];
    o += L;
  };
  let width = 9, next = 258, prev = -1, bit = 0;
  const add = (p, c) => {
    if (next < 4096) { prefix[next] = p; suffix[next] = c; first[next] = first[p]; len[next] = len[p] + 1; next++; }
    if (next >= (1 << width) - 1 && width < 12) width++;
  };
  const nbits = src.length * 8;
  while (bit + width <= nbits) {
    const i = bit >> 3;
    const w3 = (src[i] << 16) | ((src[i + 1] || 0) << 8) | (src[i + 2] || 0);
    const code = (w3 >> (24 - (bit & 7) - width)) & ((1 << width) - 1);
    bit += width;
    if (code === 257) break;
    if (code === 256) { width = 9; next = 258; prev = -1; continue; }
    if (prev < 0) { if (code > 255) break; emit(code); prev = code; continue; }
    if (code < next) { emit(code); add(prev, first[code]); }
    else if (code === next) { add(prev, first[prev]); emit(code); }
    else break;   // corrupt stream
    prev = code;
  }
  return Buffer.from(out.buffer, 0, o);
}

function decompress(b, comp) {
  if (comp === 1) return b;
  if (comp === 8 || comp === 32946) return require('zlib').inflateSync(b);
  if (comp === 32773) return packbits(b);
  if (comp === 5) return lzw(b);
  return null;   // JPEG-in-TIFF, etc.: left to sips
}

const TIFF_TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 6: 1, 7: 1, 8: 2, 9: 4, 11: 4 };
const TIFF_TAGS = new Set([256, 257, 258, 259, 262, 270, 273, 277, 279, 284, 317, 322, 324, 339]);

/**
 * Reads the structure of a (multi-page) TIFF without its pixels.
 * Strips only (tiled and BigTIFF files return null). ImageJ hyperstacks are understood:
 * images=, channels=, slices=, frames= in the description (order: channel fastest, then slice, then frame).
 */
async function tiffOpen(file) {
  const fd = await fs.promises.open(file, 'r');
  let keep = false;   // the descriptor stays open for readPage() until close()
  try {
    const head = await readAt(fd, 0, 8);
    const bo = head.toString('latin1', 0, 2);
    if (bo !== 'II' && bo !== 'MM') return null;
    const le = bo === 'II';
    const u16 = (b, o) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
    const u32 = (b, o) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
    if (u16(head, 2) !== 42) return null;
    const field = (type, count, raw) => ({ type, count, raw: Buffer.from(raw) });
    const values = async ({ type, count, raw }) => {
      const sz = TIFF_TYPE_SIZE[type] || 1, n = sz * count;
      const b = n <= 4 ? raw : await readAt(fd, u32(raw, 0), n);
      if (type === 2) return b.toString('latin1', 0, count).replace(/\0+$/, '');
      const out = new Array(count);
      for (let i = 0; i < count; i++) out[i] = sz === 2 ? u16(b, i * 2) : sz === 4 ? u32(b, i * 4) : b[i];
      return out;
    };
    const pages = [];
    let desc = '';
    const seen = new Set();
    for (let off = u32(head, 4); off && !seen.has(off) && pages.length < 100000;) {
      seen.add(off);
      let ifd = await readAt(fd, off, 512);
      const n = u16(ifd, 0);
      if (n * 12 + 6 > ifd.length) ifd = await readAt(fd, off, n * 12 + 6);
      const t = {};
      for (let k = 0; k < n; k++) {
        const e = 2 + k * 12, tag = u16(ifd, e);
        if (!TIFF_TAGS.has(tag) || (tag === 270 && pages.length)) continue;
        const f = field(u16(ifd, e + 2), u32(ifd, e + 4), ifd.subarray(e + 8, e + 12));
        t[tag] = tag === 273 || tag === 279 ? f : await values(f);   // strip tables read on demand
      }
      if (t[322] || t[324] || !t[273] || !t[256] || !t[257]) return null;   // tiled / malformed
      if (!pages.length && typeof t[270] === 'string') desc = t[270];
      const one = (k, d) => (t[k] ? t[k][0] : d);
      pages.push({ w: one(256), h: one(257), bps: one(258, 1), comp: one(259, 1), photo: one(262, 1),
        spp: one(277, 1), planar: one(284, 1), pred: one(317, 1), fmt: one(339, 1), offs: t[273], lens: t[279] });
      off = u32(ifd, 2 + n * 12);
    }
    if (!pages.length) return null;
    const resolve = async (p) => {
      if (Array.isArray(p.offs)) return;
      p.offs = await values(p.offs);
      p.lens = p.lens ? await values(p.lens) : [Math.ceil(p.w * p.h * p.spp * p.bps / 8)];
    };

    // ImageJ writes a single IFD for very large stacks: the other images follow the first one.
    const ij = /^ImageJ=/.test(desc) ? Object.fromEntries([...desc.matchAll(/^(\w+)=(.*)$/gm)].map((m) => [m[1], m[2]])) : null;
    const nImg = ij ? parseInt(ij.images || '1', 10) : pages.length;
    if (ij && nImg > pages.length && pages[0].comp === 1) {
      const p0 = pages[0];
      await resolve(p0);
      const bytes = p0.w * p0.h * p0.spp * p0.bps / 8;
      pages.length = 0;
      for (let k = 0; k < nImg; k++) pages.push({ ...p0, offs: [p0.offs[0] + k * bytes], lens: [bytes] });
    }
    let dims = null;
    if (ij) {
      const C = parseInt(ij.channels || '1', 10), Z = parseInt(ij.slices || '1', 10), T = parseInt(ij.frames || '1', 10);
      if (C * Z * T === pages.length) dims = { C, Z, T };
    }

    /** Decoded pixels of page i: { w, h, spp, bps, photo, v: typed array }, or null if unsupported. */
    const readPage = async (i) => {
      const p = pages[i];
      if (![8, 16, 32].includes(p.bps) || (p.spp > 1 && p.planar !== 1) || p.w * p.h * p.spp > 150e6) return null;
      await resolve(p);
      const bpp = p.bps / 8, total = p.w * p.h * p.spp * bpp;
      // One network read for contiguous strips (the usual case), one per strip otherwise
      let start = Infinity, end = 0;
      p.offs.forEach((o, k) => { start = Math.min(start, o); end = Math.max(end, o + p.lens[k]); });
      const span = end - start <= total * 1.5 + 65536 ? await readAt(fd, start, end - start) : null;
      const raw = Buffer.alloc(total);
      let pos = 0;
      for (let s = 0; s < p.offs.length && pos < total; s++) {
        const chunk = span ? span.subarray(p.offs[s] - start, p.offs[s] - start + p.lens[s]) : await readAt(fd, p.offs[s], p.lens[s]);
        const d = decompress(chunk, p.comp);
        if (!d) return null;
        pos += d.copy(raw, pos, 0, Math.min(d.length, total - pos));
      }
      const n = p.w * p.h * p.spp;
      let v;
      if (p.bps === 8) v = Uint8Array.from(raw.subarray(0, n));
      else if (p.bps === 16) {
        v = new Uint16Array(n);
        for (let k = 0; k < n; k++) v[k] = le ? raw.readUInt16LE(k * 2) : raw.readUInt16BE(k * 2);
      } else {
        v = p.fmt === 3 ? new Float32Array(n) : new Uint32Array(n);
        const rd = p.fmt === 3 ? (le ? 'readFloatLE' : 'readFloatBE') : (le ? 'readUInt32LE' : 'readUInt32BE');
        for (let k = 0; k < n; k++) v[k] = raw[rd](k * 4);
      }
      if (p.pred === 2 && p.fmt !== 3) {
        const row = p.w * p.spp;
        for (let y = 0; y < p.h; y++) for (let x = y * row + p.spp; x < (y + 1) * row; x++) v[x] += v[x - p.spp];
      } else if (p.pred !== 1) return null;
      return { w: p.w, h: p.h, spp: p.spp, bps: p.bps, photo: p.photo, fmt: p.fmt, v };
    };
    keep = true;
    return { pages, dims, readPage, close: () => fd.close() };
  } finally {
    if (!keep) await fd.close();
  }
}

/** Area-average downscale to a longest side of `size` (never enlarges). Float32 output. */
function downscale(pg, size) {
  const f = Math.max(pg.w, pg.h) / size;
  const W = f > 1 ? Math.max(1, Math.round(pg.w / f)) : pg.w, H = f > 1 ? Math.max(1, Math.round(pg.h / f)) : pg.h;
  const { spp } = pg, out = new Float32Array(W * H * spp);
  const xs = Array.from({ length: W + 1 }, (_, x) => Math.min(pg.w, Math.floor(x * pg.w / W)));
  const ys = Array.from({ length: H + 1 }, (_, y) => Math.min(pg.h, Math.floor(y * pg.h / H)));
  for (let y = 0; y < H; y++) {
    const y0 = ys[y], y1 = Math.max(y0 + 1, ys[y + 1]);
    for (let x = 0; x < W; x++) {
      const x0 = xs[x], x1 = Math.max(x0 + 1, xs[x + 1]), cnt = (y1 - y0) * (x1 - x0);
      for (let s = 0; s < spp; s++) {
        let sum = 0;
        for (let yy = y0; yy < y1; yy++) for (let xx = x0, k = (yy * pg.w + x0) * spp + s; xx < x1; xx++, k += spp) sum += pg.v[k];
        out[(y * W + x) * spp + s] = sum / cnt;
      }
    }
  }
  return { ...pg, w: W, h: H, v: out };
}

/** Intensity range ignoring 0.1 % outliers at each end. */
function autoRange(sc) {
  const step = Math.max(1, Math.floor(sc.v.length / 200000));
  const s = new Float32Array(Math.ceil(sc.v.length / step));
  for (let i = 0, j = 0; i < sc.v.length; i += step) s[j++] = sc.v[i];
  s.sort();
  const lo = s[Math.floor(s.length * 0.001)], hi = s[Math.min(s.length - 1, Math.floor(s.length * 0.999))];
  return [lo, hi > lo ? hi : lo + 1];
}

/** RGBA pixels. 8-bit images are shown as stored; 16/32-bit ones mapped from [lo, hi]. */
function toRGBA(sc, range) {
  const n = sc.w * sc.h, out = new Uint8ClampedArray(n * 4);
  const [lo, hi] = sc.bps === 8 ? [0, 255] : range;
  const k = 255 / (hi - lo), inv = sc.photo === 0;
  const color = sc.spp >= 3 && sc.photo === 2;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) {
      let g = (sc.v[i * sc.spp + (color ? c : 0)] - lo) * k;
      if (inv) g = 255 - g;
      out[i * 4 + c] = g;
    }
    out[i * 4 + 3] = 255;
  }
  return out;
}

function pixelsToCanvas(sc, range) {
  const c = document.createElement('canvas');
  c.width = sc.w; c.height = sc.h;
  c.getContext('2d').putImageData(new ImageData(toRGBA(sc, range), sc.w, sc.h), 0, 0);
  return c;
}

/**
 * Contact sheet: items = [{ canvas, label, row?, col? }]. Without row/col: rows of 4.
 * Each tile is a square of `tile` px, images centred and labelled.
 */
function montage(items, tile) {
  const auto = items.some((it) => it.row === undefined);
  const cols0 = Math.min(items.length, 4);
  items.forEach((it, k) => { if (auto) { it.row = Math.floor(k / cols0); it.col = k % cols0; } });
  const rows = [...new Set(items.map((it) => it.row))].sort((a, b) => a - b);
  const cols = [...new Set(items.map((it) => it.col))].sort((a, b) => a - b);
  const gap = Math.max(2, Math.round(tile / 100));
  const c = document.createElement('canvas');
  c.width = cols.length * tile + (cols.length - 1) * gap;
  c.height = rows.length * tile + (rows.length - 1) * gap;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  const fs_ = Math.max(11, Math.round(tile / 16));
  ctx.font = `${fs_}px sans-serif`; ctx.textBaseline = 'bottom';
  for (const it of items) {
    const x0 = cols.indexOf(it.col) * (tile + gap), y0 = rows.indexOf(it.row) * (tile + gap);
    const s = Math.min(tile / it.canvas.width, tile / it.canvas.height);
    const w = Math.round(it.canvas.width * s), h = Math.round(it.canvas.height * s);
    ctx.fillStyle = '#000'; ctx.fillRect(x0, y0, tile, tile);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(it.canvas, x0 + (tile - w) / 2, y0 + (tile - h) / 2, w, h);
    const tw = ctx.measureText(it.label).width;
    ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.fillRect(x0, y0 + tile - fs_ - 6, tw + 10, fs_ + 6);
    ctx.fillStyle = '#fff'; ctx.fillText(it.label, x0 + 5, y0 + tile - 3);
  }
  return c;
}

async function tiffSource(file) {
  const t = await tiffOpen(file);
  if (!t) return null;
  const first = await t.readPage(0);
  if (!first) { await t.close(); return null; }
  const n = t.pages.length, d = t.dims;
  const pos = (i) => (d ? { c: i % d.C, z: Math.floor(i / d.C) % d.Z, t: Math.floor(i / (d.C * d.Z)) } : null);
  const parts = (i) => {
    const p = pos(i);
    if (!p) return [['p', i + 1]];
    return [['c', p.c + 1, d.C], ['z', p.z + 1, d.Z], ['t', p.t + 1, d.T]].filter((x) => x[2] > 1);
  };
  const highBit = t.pages.some((p) => p.bps > 8);
  const summary = [`${n} image${n > 1 ? 's' : ''}`, d && d.C > 1 && `${d.C} channels`, d && d.Z > 1 && `${d.Z} slices`,
    d && d.T > 1 && `${d.T} frames`, `${t.pages[0].w} × ${t.pages[0].h} px`, `${t.pages[0].bps}-bit`].filter(Boolean).join(' · ');
  const scaled = async (i, size) => {
    const pg = i === 0 && first ? first : await t.readPage(i);
    if (!pg) throw new Error(`page ${i + 1} cannot be decoded`);
    return downscale(pg, size);
  };
  return {
    n, summary, highBit,
    grid: d && n > 1 ? d : null,
    label: (i) => parts(i).map(([k, v]) => `${k}${v}`).join(' '),
    tag: (i) => parts(i).map(([k, v]) => `${k}${v}`).join(''),
    async thumb(i, size) { const sc = await scaled(i, size); return pixelsToCanvas(sc, autoRange(sc)); },
    async render(indices, size, { ac = true } = {}) {
      const tile = indices.length > 1 ? Math.round(size / 2) : size;
      const imgs = [];
      for (const i of indices) imgs.push({ i, sc: await scaled(i, tile) });
      // One intensity range per channel, shared by all selected images of that channel (comparable)
      const ranges = {};
      for (const im of imgs) {
        const key = d ? pos(im.i).c : 0;
        const r = ac ? autoRange(im.sc) : im.sc.fmt === 3 ? autoRange(im.sc) : [0, 2 ** im.sc.bps - 1];
        ranges[key] = ranges[key] ? [Math.min(ranges[key][0], r[0]), Math.max(ranges[key][1], r[1])] : r;
      }
      const items = imgs.map((im) => {
        const p = pos(im.i);
        const it = { canvas: pixelsToCanvas(im.sc, ranges[d ? p.c : 0]), label: this.label(im.i) };
        if (d && d.C > 1) { it.row = p.c; it.col = p.z + p.t * d.Z; }
        return it;
      });
      return items.length === 1 ? items[0].canvas : montage(items, tile);
    },
    close: () => t.close(),
  };
}

async function pdfSource(file, kind = 'page', cleanup = null) {
  if (!obsidian.loadPdfJs) return null;
  const pdfjs = await obsidian.loadPdfJs();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await fs.promises.readFile(file)) }).promise;
  const page = async (i, size) => {
    const pg = await doc.getPage(i + 1);
    const v1 = pg.getViewport({ scale: 1 });
    const vp = pg.getViewport({ scale: size / Math.max(v1.width, v1.height) });
    const c = document.createElement('canvas');
    c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    await pg.render({ canvasContext: ctx, viewport: vp }).promise;
    pg.cleanup();
    return c;
  };
  const n = doc.numPages;
  return {
    n, highBit: false, grid: null,
    summary: `${n} ${kind}${n > 1 ? 's' : ''}`,
    label: (i) => `${kind} ${i + 1}`,
    tag: (i) => `p${i + 1}`,
    thumb: page,
    async render(indices, size) {
      if (indices.length === 1) return page(indices[0], size);
      const tile = Math.round(size / 2), items = [];
      for (const i of indices) items.push({ canvas: await page(i, tile), label: this.label(i) });
      return montage(items, tile);
    },
    close: async () => { await doc.destroy(); if (cleanup) cleanup(); },
  };
}

/** Presentations: converted to PDF by LibreOffice (headless, private profile), then read like a PDF. */
async function slideSource(file) {
  const so = which('soffice') || which('libreoffice') || (IS_MAC && exists(MAC_SOFFICE) ? MAC_SOFFICE : null);
  if (!so) return null;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'obslink-'));
  const cleanup = () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ } };
  const notice = new Notice(`ObsLink: converting ${path.basename(file)} (LibreOffice)…`, 0);
  const profile = 'file://' + path.join(tmp, 'lo').split(path.sep).join('/');
  const r = await run(so, [`-env:UserInstallation=${profile}`, '--headless', '--convert-to', 'pdf', '--outdir', tmp, file], 300000);
  notice.hide();
  const pdf = path.join(tmp, path.parse(file).name + '.pdf');
  if (!r.ok || !exists(pdf)) { cleanup(); return null; }
  try { return await pdfSource(pdf, 'slide', cleanup); } catch (e) { cleanup(); throw e; }
}

async function openSource(file) {
  const ext = path.extname(file).toLowerCase();
  try {
    if (TIFF_EXT.has(ext)) return await tiffSource(file);
    if (ext === '.pdf') return await pdfSource(file);
    if (SLIDE_EXT.has(ext)) return await slideSource(file);
  } catch (e) {
    console.warn('ObsLink: falling back to the system preview for', file, e);
  }
  return null;
}

function canvasToBuffer(canvas, fmt, quality) {
  return new Promise((res, rej) => canvas.toBlob(async (b) => {
    if (!b) return rej(new Error('image encoding failed'));
    res(Buffer.from(await b.arrayBuffer()));
  }, fmt === 'webp' ? 'image/webp' : 'image/jpeg', quality / 100));
}

/** JPEG from makeThumb() -> WebP (the JPEG is made at quality 100 for that). */
async function reencode(buf, fmt, quality) {
  if (fmt !== 'webp') return buf;
  const bmp = await createImageBitmap(new Blob([buf]));
  const c = document.createElement('canvas');
  c.width = bmp.width; c.height = bmp.height;
  c.getContext('2d').drawImage(bmp, 0, 0);
  bmp.close();
  return canvasToBuffer(c, 'webp', quality);
}

/** Contact sheet with checkboxes. ask() -> { pages, montage, ac } or null (cancelled). */
class PickModal extends obsidian.Modal {
  constructor(app, src, name) {
    super(app);
    this.src = src; this.name = name;
    this.sel = new Set([0]); this.result = null; this.montage = false; this.ac = true;
  }

  ask() { return new Promise((r) => { this.resolve = r; this.open(); }); }

  onOpen() {
    const { src, contentEl } = this;
    const g = src.grid;
    this.modalEl.addClass('obslink-pick');
    this.titleEl.setText(this.name);
    contentEl.createEl('p', { cls: 'setting-item-description', text: src.summary });
    const grid = contentEl.createDiv({ cls: 'obslink-grid' });
    const cache = new Map();
    let chain = Promise.resolve(), t = 0;
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        io.unobserve(e.target);
        const cell = e.target, i = +cell.dataset.i;
        chain = chain.then(async () => {   // one page at a time: gentle on the network share
          if (!cell.isConnected) return;
          try {
            if (!cache.has(i)) cache.set(i, await src.thumb(i, 200));
            const c = cache.get(i), dst = cell.querySelector('canvas');
            dst.width = c.width; dst.height = c.height;
            dst.getContext('2d').drawImage(c, 0, 0);
          } catch (err) { console.error(err); cell.addClass('is-error'); }
        });
      }
    }, { root: grid });
    this.io = io;
    const insertBtn = { el: null };
    const refresh = () => {
      const n = this.sel.size;
      if (insertBtn.el) insertBtn.el.setText(n ? `Insert ${n > 1 && this.montage ? `a sheet of ${n}` : n} image${n > 1 ? 's' : ''}` : 'Select an image');
    };
    const cell = (i) => {
      const d = grid.createEl('label', { cls: 'obslink-cell' });
      d.dataset.i = String(i);
      d.createEl('canvas');
      const cb = d.createEl('input', { type: 'checkbox' });
      cb.checked = this.sel.has(i);
      d.toggleClass('is-on', cb.checked);
      cb.addEventListener('change', () => {
        if (cb.checked) this.sel.add(i); else this.sel.delete(i);
        d.toggleClass('is-on', cb.checked);
        refresh();
      });
      d.createSpan({ text: src.label(i) });
      io.observe(d);
    };
    const visible = () => {
      if (!g) return [...Array(src.n).keys()];
      const out = [];
      for (let z = 0; z < g.Z; z++) for (let c = 0; c < g.C; c++) out.push(c + z * g.C + t * g.C * g.Z);
      return out;
    };
    const draw = () => {
      grid.empty();
      if (g && g.C > 1) {   // channels in rows, slices in columns
        grid.style.gridTemplateColumns = `auto repeat(${g.Z}, minmax(96px, 1fr))`;
        grid.createDiv();
        for (let z = 0; z < g.Z; z++) grid.createDiv({ cls: 'obslink-axis', text: g.Z > 1 ? `z${z + 1}` : '' });
        for (let c = 0; c < g.C; c++) {
          grid.createDiv({ cls: 'obslink-axis', text: `c${c + 1}` });
          for (let z = 0; z < g.Z; z++) cell(c + z * g.C + t * g.C * g.Z);
        }
      } else {
        grid.style.gridTemplateColumns = 'repeat(auto-fill, minmax(120px, 1fr))';
        for (const i of visible()) cell(i);
      }
    };
    draw();

    if (g && g.T > 1) {
      new Setting(contentEl).setName('Time point').addSlider((sl) => sl.setLimits(1, g.T, 1).setValue(1)
        .setDynamicTooltip().onChange((v) => { t = v - 1; draw(); }));
    }
    new Setting(contentEl).setName('One contact sheet')
      .setDesc('On: the selected images are assembled into a single preview. Off: one preview and one link per image.')
      .addToggle((tg) => tg.setValue(this.montage).onChange((v) => { this.montage = v; refresh(); }));
    if (src.highBit) {
      new Setting(contentEl).setName('Auto contrast')
        .setDesc('16/32-bit images: stretch each channel (same range for all selected images of a channel).')
        .addToggle((tg) => tg.setValue(this.ac).onChange((v) => { this.ac = v; }));
    }
    new Setting(contentEl)
      .addButton((b) => b.setButtonText('Select all / none').onClick(() => {
        const vis = visible(), all = vis.every((i) => this.sel.has(i));
        for (const i of vis) { if (all) this.sel.delete(i); else this.sel.add(i); }
        draw(); refresh();
      }))
      .addButton((b) => {
        insertBtn.el = b.buttonEl;
        b.setCta().onClick(() => {
          if (!this.sel.size) { new Notice('ObsLink: select at least one image.'); return; }
          this.result = { pages: [...this.sel].sort((a, b2) => a - b2), montage: this.montage && this.sel.size > 1, ac: this.ac };
          this.close();
        });
      });
    refresh();
  }

  onClose() {
    if (this.io) this.io.disconnect();
    this.contentEl.empty();
    if (this.resolve) this.resolve(this.result);
  }
}

// ───────────────────────── plugin ─────────────────────────

class ObsLinkPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.addSettingTab(new ObsLinkSettingTab(this.app, this));
    this.lastOpen = { url: null, t: 0 };

    if (IS_WIN) {
      refreshWinDrives();
      this.registerInterval(window.setInterval(refreshWinDrives, 60000));
    }

    // Drag and drop
    this.registerEvent(this.app.workspace.on('editor-drop', (evt, editor, info) => {
      if (evt.defaultPrevented || !evt.dataTransfer || !evt.dataTransfer.files.length) return;
      if (evt.shiftKey) return;                      // Shift held: normal Obsidian copy into the vault
      const paths = Array.from(evt.dataTransfer.files).map(filePathOf).filter(Boolean).map(realPath);
      const handled = paths.filter((p) => this.shouldHandle(p));
      if (!handled.length) return;                   // vault files: normal behavior
      evt.preventDefault();                          // no copy into the vault
      if (handled.length < paths.length)
        new Notice('ObsLink: files already in the vault were ignored.');
      const note = (info && info.file) || this.app.workspace.getActiveFile();
      if (!note) { new Notice('ObsLink: open a note before dropping a file.'); return; }
      const pos = this.dropPos(editor, evt);
      (async () => {
        const choices = this.settings.askOnDrop
          ? await new DropChoiceModal(this.app, handled).ask()
          : handled.map((p) => ({ p, mode: 'link' }));
        if (choices) await this.processDrop(choices, editor, note, pos);
      })().catch((e) => { console.error(e); new Notice('ObsLink: ' + e.message); });
    }));

    // Clicks on obslink:// links (reading view)
    this.registerDomEvent(document, 'click', (evt) => {
      const a = evt.target && evt.target.closest ? evt.target.closest('a') : null;
      if (!a) return;
      const href = a.getAttribute('href') || '';
      if (!href.startsWith('obslink://')) return;
      evt.preventDefault();
      evt.stopPropagation();
      this.handleUrl(href);
    }, { capture: true });

    // Links opened by Obsidian (live preview, Cmd/Ctrl+click…) go through window.open
    const original = window.open;
    const self = this;
    const patched = function (url, ...rest) {
      if (typeof url === 'string' && url.startsWith('obslink://')) {
        self.handleUrl(url);
        return null;
      }
      return original.call(window, url, ...rest);
    };
    window.open = patched;
    this.register(() => { if (window.open === patched) window.open = original; });

    this.addCommand({
      id: 'obslink-thumbs-hires',
      name: 'High-resolution previews for this note (print)',
      editorCallback: (editor, view) => this.regenerateThumbs(view.file, this.settings.hiResSize, this.settings.hiResQuality),
    });
    this.addCommand({
      id: 'obslink-thumbs-light',
      name: 'Lightweight previews for this note',
      editorCallback: (editor, view) => this.regenerateThumbs(view.file, this.settings.thumbSize, this.settings.thumbQuality),
    });
    this.addCommand({
      id: 'obslink-make-portable',
      name: 'Make links in this note portable (Mac)',
      editorCallback: (editor, view) => this.makePortable(view.file),
    });
    this.addCommand({
      id: 'obslink-status',
      name: "Show status (system, shares, tools)",
      callback: () => new Notice('ObsLink\n' + this.statusLines().join('\n'), 15000),
    });
  }

  async saveSettings() { await this.saveData(this.settings); }

  statusLines() {
    const lines = [`System: ${OS_NAME}`];
    if (IS_MAC) {
      lines.push(appCore() ? 'ObsLink app detected' : 'ObsLink app not installed (standalone mode)');
      const shares = macMounts(true).filter((e) => MAC_NETWORK_FS.has(e.fstype))
        .map((e) => `• ${displayServer(serverUrlOf(e) || e.source)} → ${e.mount}`);
      lines.push(...(shares.length ? shares : ['No network share mounted']));
    } else if (IS_WIN) {
      const d = Object.entries(winDrives).map(([k, v]) => `• ${k}: → ${v}`);
      lines.push(...(d.length ? d : ['No network drive (\\\\server\\share paths still work)']));
    } else if (IS_LINUX) {
      const shares = linuxMounts().filter((e) => LINUX_NETWORK_FS.has(e.fstype)).map((e) => `• ${e.source} → ${e.mount}`);
      try {
        for (const n of fs.readdirSync(gvfsRoot())) if (n.startsWith('smb-share:')) shares.push(`• ${n} (gvfs)`);
      } catch (e) { /* no gvfs */ }
      lines.push(...(shares.length ? shares : ['No network share mounted']));
      lines.push(...linuxToolsReport());
    }
    return lines;
  }

  vaultRoot() {
    const a = this.app.vault.adapter;
    return a && a.getBasePath ? realPath(a.getBasePath()) : null;
  }

  /** File outside the vault: network always, local depending on the setting. */
  shouldHandle(p) {
    const root = this.vaultRoot();
    if (root && inside(root, p)) return false;
    if (this.settings.askOnDrop) return true;
    return volumeInfo(p) ? true : this.settings.handleLocal;
  }

  /** Copies the files into the vault (attachment folder) and embeds them, like Obsidian does. */
  importFiles(paths, editor, note, pos) {
    return this.processDrop(paths.map((p) => ({ p, mode: 'import' })), editor, note, pos);
  }

  handleDrop(paths, editor, note, pos) {
    return this.processDrop(paths.map((p) => ({ p, mode: 'link' })), editor, note, pos);
  }

  /**
   * choices = [{ p, mode: 'link' | 'import' | 'skip' }], in drop order. A placeholder per file is
   * inserted at once, then replaced by its result, so the order is kept whatever finishes first.
   */
  async processDrop(choices, editor, note, pos) {
    const jobs = choices.filter((c) => c.mode !== 'skip')
      .map((c) => ({ ...c, token: `<!--obslink:${crypto.randomUUID().slice(0, 8)}-->` }));
    if (!jobs.length) return;
    editor.replaceRange((pos.ch > 0 ? '\n' : '') + jobs.map((j) => j.token).join('\n') + '\n', pos);
    for (const job of jobs) {
      const text = job.mode === 'import' ? await this.importOne(note, job.p) : await this.linkOne(note, job.p);
      if (text) await this.replaceToken(note, job.token, text);
      else if (!(await this.replaceToken(note, job.token + '\n', ''))) await this.replaceToken(note, job.token, '');
    }
  }

  /** Copies one file into the vault (attachment folder); returns its embed / link, or '' on failure. */
  async importOne(note, p) {
    const name = path.basename(p);
    const notice = new Notice(`ObsLink: copying ${name} into the vault…`, 0);
    try {
      const dest = normalizePath(await this.app.fileManager.getAvailablePathForAttachment(name, note.path));
      const dir = dest.includes('/') ? dest.slice(0, dest.lastIndexOf('/')) : '';
      if (dir && !this.app.vault.getAbstractFileByPath(dir)) {
        try { await this.app.vault.createFolder(dir); } catch (e) { /* already exists */ }
      }
      // ponytail: whole file in memory; fine for notebook attachments, a stream copy if multi-GB imports matter
      const buf = await fs.promises.readFile(p);
      const tf = await this.app.vault.createBinary(dest, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
      return (EMBED_EXT.has(path.extname(name).toLowerCase()) ? '!' : '') + this.app.fileManager.generateMarkdownLink(tf, note.path);
    } catch (e) {
      console.error(e);
      new Notice(`ObsLink: could not import ${name}\n${e.message}`);
      return '';
    } finally { notice.hide(); }
  }

  /** Link + preview(s) for one file; '' on failure or when the contact sheet is cancelled. */
  async linkOne(note, p) {
    try {
      const blocks = await this.previewBlocks(note, p, await createLink(p, this.settings.useApp));
      return blocks ? blocks.join('\n') : '';
    } catch (e) {
      console.error(e);
      new Notice(`ObsLink: could not link ${path.basename(p)}\n${e.message}`);
      return '';
    }
  }

  dropPos(editor, evt) {
    try {
      const cm = editor.cm;   // EditorView CodeMirror 6
      const off = cm && cm.posAtCoords({ x: evt.clientX, y: evt.clientY });
      if (off !== null && off !== undefined) return editor.offsetToPos(off);
    } catch (e) { /* ignore */ }
    return editor.getCursor();
  }

  /** Replaces text in the note, whether or not it is open in an editor. */
  async replaceToken(note, token, replacement, all = false) {
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file && view.file.path === note.path) {
        const ed = view.editor;
        let n = 0;
        for (let idx; (idx = ed.getValue().indexOf(token)) >= 0;) {
          ed.replaceRange(replacement, ed.offsetToPos(idx), ed.offsetToPos(idx + token.length));
          n++;
          if (!all) break;
        }
        return n;
      }
    }
    let n = 0;
    await this.app.vault.process(note, (data) => {
      const parts = data.split(token);
      n = parts.length - 1;
      if (!n) return data;
      return all ? parts.join(replacement) : data.replace(token, replacement);
    });
    return all ? n : Math.min(n, 1);
  }

  /**
   * Markdown for one dropped file: preview(s) + link(s). Files with several images
   * (TIFF stack, PDF, presentation) open the contact sheet; null = cancelled.
   */
  async previewBlocks(note, p, link) {
    const s = this.settings, fmt = s.thumbFormat === 'jpeg' ? 'jpeg' : 'webp';
    const ext = fmt === 'webp' ? 'webp' : 'jpg';
    const base = path.parse(p).name.replace(/[\\/:*?"<>|#^[\]]/g, '_');
    const linkLine = (url, label) => {
      let b = `[${escapeLinkText(label)}](${url})`;
      if (s.showServerPath && link.server_url) b += `  \n\`${displayServer(link.server_url)}/${link.rel_path}\``;
      return b;
    };
    const embed = async (buf, suffix) => {
      const tf = await this.saveThumb(note, `${base}${suffix}.thumb.${ext}`, buf);
      return `![[${this.app.metadataCache.fileToLinktext(tf, note.path, false)}|${s.embedWidth}]]`;
    };
    const busy = (msg) => { const n = new Notice(msg, 0); return () => n.hide(); };

    let done = busy(`ObsLink: reading ${link.name}…`);
    const src = await openSource(p);
    done();
    try {
      if (src) {
        let pick = { pages: [0], montage: false, ac: true };
        if (src.n > 1) {
          pick = await new PickModal(this.app, src, link.name).ask();
          if (!pick) return null;
        }
        const outs = pick.montage ? [pick.pages] : pick.pages.map((i) => [i]);
        const blocks = [];
        for (const pages of outs) {
          done = busy(`ObsLink: preview of ${link.name}…`);
          try {
            const buf = await canvasToBuffer(await src.render(pages, s.thumbSize, { ac: pick.ac }), fmt, s.thumbQuality);
            let url = link.url, label = link.name, suffix = '';
            if (src.n > 1) {
              url += `&pages=${pages.map((i) => i + 1).join(',')}`;
              label += pages.length > 1 ? ` (${pages.length} images)` : ` (${src.label(pages[0])})`;
              suffix = pages.length > 1 ? '.sheet' : `.${src.tag(pages[0])}`;
            }
            if (src.highBit && !pick.ac) url += '&ac=0';
            blocks.push(`${await embed(buf, suffix)}\n${linkLine(url, label)}`);
          } finally { done(); }
        }
        return blocks;
      }
      done = busy(`ObsLink: preview of ${link.name}…`);
      let buf;
      try {
        buf = await makeThumb(p, s.thumbSize, fmt === 'webp' ? 100 : s.thumbQuality);
        if (buf) buf = await reencode(buf, fmt, s.thumbQuality);
      } finally { done(); }
      if (!buf) {
        new Notice(`ObsLink: no preview available for ${link.name} (link created).`
          + (IS_LINUX ? ' Run the "Show status" command to see missing tools.' : ''));
        return [linkLine(link.url, link.name)];
      }
      return [`${await embed(buf, '')}\n${linkLine(link.url, link.name)}`];
    } finally {
      if (src) await src.close();
    }
  }

  /** New preview bytes for an existing preview file (same format as the file), or null. */
  async rebuildThumb(file, url, tf, size, quality) {
    const info = parseLink(url);
    const fmt = tf.extension === 'webp' ? 'webp' : 'jpeg';
    const src = await openSource(file);
    try {
      if (src) {
        const want = info.pages ? info.pages.split(',').map((n) => parseInt(n, 10) - 1) : [0];
        const pages = want.every((i) => i >= 0 && i < src.n) ? want : [0];
        return await canvasToBuffer(await src.render(pages, size, { ac: info.ac !== '0' }), fmt, quality);
      }
      const buf = await makeThumb(file, size, fmt === 'webp' ? 100 : quality);
      return buf && reencode(buf, fmt, quality);
    } finally {
      if (src) await src.close();
    }
  }

  /**
   * Recreates all ObsLink previews in the note at the requested size/quality.
   * A preview = an embed ![[…]] followed, on the next line, by an obslink:// link.
   */
  async regenerateThumbs(note, size, quality) {
    if (!note) return;
    const text = await this.app.vault.read(note);
    const re = /!\[\[([^\]|]+?)(?:\|[^\]]*)?\]\][ \t]*\r?\n[ \t]*\[(?:\\.|[^\]\\])*\]\((obslink:\/\/open\?[^)\s]+)\)/g;
    const pairs = [];
    for (let m; (m = re.exec(text));) {
      const tf = this.app.metadataCache.getFirstLinkpathDest(m[1], note.path);
      if (tf) pairs.push({ tf, url: m[2] });
    }
    if (!pairs.length) { new Notice('ObsLink: no ObsLink preview in this note.'); return; }

    const notice = new Notice(`ObsLink: ${pairs.length} preview(s) at ${size} px…`, 0);
    let ok = 0, failed = 0, unreachable = false;
    const dead = new Set();
    for (const [i, { tf, url }] of pairs.entries()) {
      notice.setMessage(`ObsLink: preview ${i + 1}/${pairs.length} (${size} px)…`);
      try {
        const res = await resolveLink(url, this.settings.useApp, dead);
        if (!res.path) { failed++; if (res.error === 'server_unreachable') unreachable = true; continue; }
        const buf = await this.rebuildThumb(res.path, url, tf, size, quality);
        if (!buf) { failed++; continue; }
        await this.app.vault.modifyBinary(tf, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
        ok++;
      } catch (e) {
        console.error(e);
        failed++;
      }
    }
    notice.hide();
    let msg = `ObsLink: ${ok} preview(s) recreated at ${size} px.`;
    if (failed) msg += ` ${failed} failed` + (unreachable ? ': share unreachable (office network / VPN?).' : '.');
    new Notice(msg, 8000);
  }

  /** Mac: adds server and path to old links (id only) using the app's database. */
  async makePortable(note) {
    if (!note) return;
    if (!IS_MAC) {
      new Notice('ObsLink: run this on the Mac where the links were created (the database of old links is stored there).');
      return;
    }
    const text = await this.app.vault.read(note);
    const urls = [...new Set(text.match(LINK_RE) || [])];
    let done = 0, missing = 0;
    for (const url of urls) {
      const info = parseLink(url);
      if (info.srv || info.p || !info.id) continue;   // already portable
      const row = await macDbRow(info.id);
      if (!row) { missing++; continue; }
      const newUrl = buildUrl({ id: info.id, server_url: row.server_url, rel_path: row.rel_path, original: row.original });
      await this.replaceToken(note, `(${url})`, `(${newUrl})`, true);
      done++;
    }
    let msg = done ? `ObsLink: ${done} link(s) made portable.` : 'ObsLink: all links in this note are already portable.';
    if (missing) msg += ` ${missing} link(s) not found in this Mac's ObsLink database.`;
    new Notice(msg, 8000);
  }

  /** Existing vault file with exactly these bytes (same source dropped again, e.g. after an undo). */
  async sameFile(p, buf) {
    const f = this.app.vault.getAbstractFileByPath(p);
    if (!f || f.children) return null;
    try { return Buffer.from(await this.app.vault.readBinary(f)).equals(buf) ? f : null; } catch (e) { return null; }
  }

  async saveThumb(note, fileName, buf) {
    if (this.settings.useAttachmentFolder) {
      try {
        // Lets Obsidian (and Custom Attachment Location, if installed) choose folder and free name
        const full = normalizePath(await this.app.fileManager.getAvailablePathForAttachment(fileName, note.path));
        const dir = full.includes('/') ? full.slice(0, full.lastIndexOf('/')) : '';
        if (dir && !this.app.vault.getAbstractFileByPath(dir)) {
          try { await this.app.vault.createFolder(dir); } catch (e) { /* already exists */ }
        }
        const same = await this.sameFile(normalizePath(dir ? `${dir}/${fileName}` : fileName), buf);
        if (same) return same;
        const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        return await this.app.vault.createBinary(full, ab);
      } catch (e) {
        console.error('ObsLink: attachment folder failed, falling back to the note folder', e);
      }
    }
    const parent = note.parent && note.parent.path !== '/' ? note.parent.path : '';
    const sub = (this.settings.thumbSubfolder || '').trim().replace(/^\/+|\/+$/g, '');
    const folder = [parent, sub].filter(Boolean).join('/');
    if (folder && !this.app.vault.getAbstractFileByPath(normalizePath(folder))) {
      try { await this.app.vault.createFolder(normalizePath(folder)); } catch (e) { /* already exists */ }
    }
    const make = (n) => normalizePath(folder ? `${folder}/${n}` : n);
    let full = make(fileName);
    const same = await this.sameFile(full, buf);
    if (same) return same;
    const dot = fileName.lastIndexOf('.');
    for (let i = 2; this.app.vault.getAbstractFileByPath(full); i++) full = make(`${fileName.slice(0, dot)}-${i}${fileName.slice(dot)}`);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    return await this.app.vault.createBinary(full, ab);
  }

  async handleUrl(url) {
    if (!url.startsWith('obslink://')) return;
    const now = Date.now();
    if (this.lastOpen.url === url && now - this.lastOpen.t < 1500) return;  // double trigger
    this.lastOpen = { url, t: now };
    try {
      const res = await resolveLink(url, this.settings.useApp);
      if (res.path) await openFile(res.path);
      else new Notice('ObsLink: ' + errorMessage(res), 10000);
    } catch (e) {
      console.error(e);
      new Notice('ObsLink: ' + e.message);
    }
  }
}

// Shown as an embed (![[…]]) after an import; other files get a plain link.
const EMBED_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.svg', '.webp', '.avif', '.pdf',
  '.mp3', '.wav', '.m4a', '.ogg', '.flac', '.mp4', '.webm', '.mov', '.mkv', '.ogv']);

function humanSize(n) {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB`
    : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`;
}

/** Asks what to do with the dropped files. ask() -> 'link' | 'import' | null (cancelled). */
class DropChoiceModal extends obsidian.Modal {
  constructor(app, paths) {
    super(app);
    this.files = paths.map((p) => {
      let size = 0;
      try { size = fs.statSync(p).size; } catch (e) { /* unreadable: shown without size */ }
      const vol = volumeInfo(p);
      return { p, size, mode: 'link', where: vol ? displayServer(vol.server_url) : 'local disk' };
    });
    this.result = null;
  }

  /** -> [{ p, mode: 'link' | 'import' | 'skip' }] or null (cancelled). */
  ask() { return new Promise((r) => { this.resolve = r; this.open(); }); }

  onOpen() {
    const { contentEl, files } = this;
    const done = () => { this.result = files.map(({ p, mode }) => ({ p, mode })); this.close(); };
    const tip = 'Tip: hold Shift while dropping to import without this question. The question can be turned off in the settings.';

    if (files.length === 1) {
      const f = files[0];
      this.titleEl.setText(`Add ${path.basename(f.p)}`);
      contentEl.createEl('p', { cls: 'obslink-drop-meta', text: `${humanSize(f.size)} · ${f.where}` });
      new Setting(contentEl).setName('Link + preview')
        .setDesc('The file stays where it is. A light preview is saved in the vault, the link opens the original.')
        .addButton((b) => { b.setButtonText('Link').setCta().onClick(() => { f.mode = 'link'; done(); }); window.setTimeout(() => b.buttonEl.focus(), 0); });
      new Setting(contentEl).setName('Import into the vault')
        .setDesc(`Copies the file into the note's attachment folder (${humanSize(f.size)}).`)
        .addButton((b) => b.setButtonText('Import').onClick(() => { f.mode = 'import'; done(); }));
      contentEl.createEl('p', { cls: 'setting-item-description', text: tip });
      return;
    }

    // Several files: one choice per file, plus "all" buttons
    this.titleEl.setText(`Add ${files.length} files`);
    const dropdowns = [];
    const summary = { el: null };
    const refresh = () => {
      const n = (m) => files.filter((f) => f.mode === m).length;
      const copy = files.filter((f) => f.mode === 'import').reduce((a, f) => a + f.size, 0);
      summary.el.setText(`${n('link')} linked · ${n('import')} imported${copy ? ` (${humanSize(copy)} copied into the vault)` : ''} · ${n('skip')} skipped`);
    };
    const setAll = (m) => { files.forEach((f) => { f.mode = m; }); dropdowns.forEach((d) => d.setValue(m)); refresh(); };
    new Setting(contentEl).setName('All files')
      .addButton((b) => b.setButtonText('Link all').onClick(() => setAll('link')))
      .addButton((b) => b.setButtonText('Import all').onClick(() => setAll('import')));
    const list = contentEl.createDiv({ cls: 'obslink-drop-list' });
    for (const f of files) {
      new Setting(list).setName(path.basename(f.p)).setDesc(`${humanSize(f.size)} · ${f.where}`)
        .addDropdown((d) => {
          dropdowns.push(d);
          d.addOption('link', 'Link + preview').addOption('import', 'Import into the vault').addOption('skip', 'Skip')
            .setValue(f.mode).onChange((v) => { f.mode = v; refresh(); });
        });
    }
    summary.el = contentEl.createEl('p', { cls: 'setting-item-description' });
    new Setting(contentEl).setDesc(tip)
      .addButton((b) => { b.setButtonText('Add').setCta().onClick(done); window.setTimeout(() => b.buttonEl.focus(), 0); });
    refresh();
  }

  onClose() { this.contentEl.empty(); if (this.resolve) this.resolve(this.result); }
}

class ObsLinkSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }

  display() {
    const { containerEl } = this;
    const s = this.plugin.settings;
    const save = () => this.plugin.saveSettings();
    containerEl.empty();

    let intro = `System: ${OS_NAME}.`;
    if (IS_MAC) intro += appCore()
      ? ' ObsLink app detected: it will be used to create and resolve links.'
      : ' ObsLink app not installed: the plugin runs in standalone mode.';
    containerEl.createEl('p', { text: intro });
    if (IS_LINUX) {
      const box = containerEl.createEl('div', { cls: 'setting-item-description' });
      box.createEl('p', { text: 'Tools used for previews and shares:' });
      const ul = box.createEl('ul');
      for (const l of linuxToolsReport()) ul.createEl('li', { text: l });
      box.createEl('p', { text: 'To install everything (Debian, Ubuntu): sudo apt install libvips-tools poppler-utils ffmpegthumbnailer libreoffice-core gvfs-backends' });
    }

    const num = (name, desc, key, min, max) => new Setting(containerEl).setName(name).setDesc(desc)
      .addText((t) => t.setValue(String(s[key])).onChange(async (v) => {
        const n = parseInt(v, 10);
        if (!isNaN(n) && n >= min && n <= max) { s[key] = n; await save(); }
      }));

    const slider = (name, desc, key, min, max, step, unit) => {
      const setting = new Setting(containerEl).setName(name);
      const label = (v) => setting.setDesc(`${desc} Current: ${v}${unit}.`);
      label(s[key]);
      setting.addSlider((sl) => sl.setLimits(min, max, step).setValue(s[key]).setDynamicTooltip()
        .onChange(async (v) => { s[key] = v; label(v); await save(); }));
    };

    new Setting(containerEl).setName('Ask on each drop')
      .setDesc('On: for every file dropped from outside the vault, choose between "link + preview" and "import into the vault". '
        + 'Off: network files are linked, local files follow the setting below. Shift while dropping always imports.')
      .addToggle((t) => t.setValue(s.askOnDrop).onChange(async (v) => { s.askOnDrop = v; await save(); }));

    new Setting(containerEl).setName('Local files outside the vault')
      .setDesc("Used when the question above is off. On: link + preview, without copying into the vault (same as network files). "
        + "Off: normal Obsidian behavior (copy). Network files are always linked.")
      .addToggle((t) => t.setValue(s.handleLocal).onChange(async (v) => { s.handleLocal = v; await save(); }));

    new Setting(containerEl).setName('Preview format')
      .setDesc('WebP: 2 to 3 times lighter than JPEG at equal quality for figures and micrographs. '
        + 'JPEG: for notes exported to Word with Pandoc. Applies to new previews.')
      .addDropdown((d) => d.addOption('webp', 'WebP').addOption('jpeg', 'JPEG').setValue(s.thumbFormat)
        .onChange(async (v) => { s.thumbFormat = v; await save(); }));

    slider('Downscaling', 'Longest side of the preview. Smaller means a lighter file.',
      'thumbSize', 100, 1600, 50, ' px');
    slider('Compression', 'Image quality (WebP or JPEG). Lower means a lighter file.',
      'thumbQuality', 10, 100, 5, ' %');
    containerEl.createEl('h3', { text: 'High resolution (print, PDF export)' });
    containerEl.createEl('p', {
      text: 'Used by the "High-resolution previews for this note" command. '
        + 'The "Lightweight previews" command goes back to the settings above. '
        + 'The source file must be reachable (office network / VPN).',
      cls: 'setting-item-description',
    });
    slider('Downscaling (print)', 'Longest side of high-resolution previews.',
      'hiResSize', 800, 4000, 100, ' px');
    slider('Compression (print)', 'Image quality of high-resolution previews.',
      'hiResQuality', 50, 100, 5, ' %');

    containerEl.createEl('h3', { text: 'Display' });
    num('Display width', 'Width of the preview in the note, in pixels.', 'embedWidth', 50, 2000);

    new Setting(containerEl).setName('Save previews in the attachment folder')
      .setDesc('On: previews go where Obsidian puts attachments (respects Custom Attachment Location, e.g. ./assets/{{noteFileName}}). '
        + 'Off: use the subfolder below. Tip: hold Shift while dropping to copy the file into the vault instead of linking it.')
      .addToggle((t) => t.setValue(s.useAttachmentFolder).onChange(async (v) => { s.useAttachmentFolder = v; await save(); }));

    new Setting(containerEl).setName('Thumbnail subfolder')
      .setDesc('Used only when the option above is off. Empty = same folder as the note. Otherwise, e.g. "_previews".')
      .addText((t) => t.setValue(s.thumbSubfolder).onChange(async (v) => { s.thumbSubfolder = v; await save(); }));

    new Setting(containerEl).setName('Show server path')
      .setDesc('Adds the smb://… path as text under the link, readable even without ObsLink.')
      .addToggle((t) => t.setValue(s.showServerPath).onChange(async (v) => { s.showServerPath = v; await save(); }));

    if (IS_MAC) {
      new Setting(containerEl).setName('Use the ObsLink app if installed')
        .setDesc("Adds macOS bookmarks, which also follow files moved on local disks.")
        .addToggle((t) => t.setValue(s.useApp).onChange(async (v) => { s.useApp = v; await save(); }));
    }
  }
}

module.exports = ObsLinkPlugin;
module.exports._internals = {
  parseMountOutput, parseProcMounts, bestMount, serverUrlOf, shareKey, displayServer, buildUrl, parseLink,
  parseServer, winVolumeInfo, linuxVolumeInfo, linuxFindShare, inside, enc, q, escapeLinkText,
  createLink, resolveLink, errorMessage, makeThumb, linuxThumb, nativeResize,
  tiffOpen, downscale, autoRange, toRGBA, lzw, packbits,
  _setWinDrives: (m) => { winDrives = m; },
};
