# Obsilink

An Obsidian plugin for lab notebooks whose large files live outside the vault, typically on a network share (SMB) you connect to from time to time. Drop a result file into a note: the file stays where it is, a light preview is saved in the vault, and a link opens the original. The preview stays visible when the share is offline.

Desktop only: macOS, Windows and Linux.

## Dropping a file

When you drop files from outside the vault, a window asks what to do with each one:

- **Link + preview**: the file stays where it is. A preview (WebP or JPEG) is saved in the note's attachment folder, with an `obslink://` link under it.
- **Import into the vault**: the file is copied into the note's attachment folder, like Obsidian's own drop.
- **Skip**.

With several files, each one has its own choice, and **Link all** / **Import all** set them all at once. The window shows each file's size and where it is (server or local disk). Hold Shift while dropping to import without the question. The question can be turned off in the settings.

## Contact sheet for files holding several images

TIFF stacks, PDF files and presentations (PowerPoint, Keynote, OpenOffice) open a contact sheet with a checkbox on each image:

- **ImageJ hyperstacks**: channels in rows, slices in columns, a slider for time points. The structure is read from the ImageJ header; only the pages you look at are read, which matters for big files on a network share.
- **PDF and presentations**: one tile per page or slide. Presentations are converted to PDF by LibreOffice first.
- **One preview per image**, or **one contact sheet** assembling the selection into a single labelled image.
- **Auto contrast** for 16 and 32-bit images: each channel is stretched, with the same range for all selected images of a channel so they stay comparable.

The selection is written in the link (`&pages=2,5`), so the high-resolution command recreates exactly the same view.

## Links

A link carries the server and the path inside the share, for example:

```
obslink://open?id=…&srv=smb://server/share&rel=folder/figure.tif
```

A click finds the share among the mounted volumes, connects to it if needed (with the user's own credentials), then opens the file with its default application. The same link works on another computer, on macOS, Windows or Linux, as long as Obsilink is installed and the user can read the share. Local files outside the vault get their absolute path instead.

The option **Show server path** writes the `smb://…` path as text under each link, readable without the plugin.

## Commands

| Command | Effect |
| --- | --- |
| High-resolution previews for this note (print) | Recreates every preview of the note from the original files at the print size |
| Lightweight previews for this note | Goes back to the normal size |
| Make links in this note portable (Mac) | Adds server and path to old links that only carry an id |
| Show status | System, mounted shares and preview tools |

The two preview commands need the original files to be reachable. If the share is offline, they stop at the first failure instead of trying once per link.

## Settings

| Setting | Effect |
| --- | --- |
| Ask on each drop | Show the link / import window |
| Local files outside the vault | When the question is off: link local files too, or let Obsidian copy them |
| Preview format | WebP (2 to 3 times lighter than JPEG at equal quality on figures and micrographs) or JPEG (for notes exported to Word with Pandoc) |
| Downscaling, Compression | Size and quality of previews |
| Downscaling (print), Compression (print) | Size and quality used by the high-resolution command |
| Display width | Width of the preview in the note |
| Save previews in the attachment folder | Follow Obsidian's attachment folder (and Custom Attachment Location), or use a subfolder |
| Show server path | Write the `smb://…` path under each link |
| Use the ObsLink app if installed | macOS: also use the helper app described below |

## Optional macOS helper app

`macos-app/` holds a small menu-bar app (Python and PyObjC). It adds macOS bookmarks, which follow files moved or renamed on local disks, a **Copy ObsLink** service in Finder and a list of recent links. The plugin works without it.

```bash
cd macos-app
./setup.sh
```

## Previews by platform

- **macOS**: `sips` and Quick Look; nothing to install. Presentations need LibreOffice.
- **Windows**: Windows Imaging Component and the system thumbnails.
- **Linux**: `vipsthumbnail` or ImageMagick, `pdftoppm`, LibreOffice and `ffmpegthumbnailer`. Show status lists what is missing.

TIFF stacks (strips; uncompressed, LZW, Deflate or PackBits; 8, 16 or 32-bit) and PDF files are decoded by the plugin itself on every platform. Zeiss `.czi`, tiled TIFF and BigTIFF files fall back to the system preview, which shows the first image only.

## Install

With [BRAT](https://github.com/TfTHacker/obsidian42-brat): add the beta plugin `NicolasBig/obsidian-obsilink`.

By hand: download `main.js`, `manifest.json` and `styles.css` from the latest release into `.obsidian/plugins/obslink/` of the vault, then enable Obsilink in Settings, Community plugins.

## Check

Without Obsidian, from the repository root:

```bash
NODE_PATH=tests/node_modules node tests/test.js
NODE_PATH=tests/node_modules node tests/test_tiff.js
NODE_PATH=tests/node_modules node tests/test_import.js
```

They check preview reuse, offline shares, the TIFF decoder against reference values and the import of dropped files.

## License

[MITNC-1.0](LICENSE) (MIT + NO CLAUDE License), © 2026 Nicolas Bigot: free for everyone except Anthropic, PBC. Source-available, not an OSI open source license.
