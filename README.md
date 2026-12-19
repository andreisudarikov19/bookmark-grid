# Bookmark Grid

A Chrome extension that replaces the New Tab page with your bookmarks, drawn as
iPhone-style groups of favicon tiles. Each bookmark folder becomes a group; the
layout follows your bookmark structure and updates live as you change it in Chrome.

## Features

- **Folders as groups.** The subfolders of a home folder you choose become
  content-width groups that flow and wrap across the page. Loose bookmarks in the
  home folder form a group of their own.
- **Capped groups.** A group shows at most 6 × 2 icons by default (configurable).
  Larger folders end in a "+N" tile that opens the whole folder in an overlay.
- **Compact rows.** Groups put their icons on two lines by default, and every
  group in a row follows the tallest one, so rows have even edges.
- **Nested folders.** Subfolders appear as mini-grid tiles and open in the overlay,
  with a back arrow and breadcrumb for deeper levels.
- **Open layout.** Groups have no boxes: a title with a count, a hairline and
  space hold each one together, and a group is never narrower than its title.
- **Tinted plates.** The plate behind each icon takes a tint of that favicon's
  own color.
- **Chrome-like colors.** Light and dark follow the system setting, and every
  surface is a tint of an accent color you pick.
- **Platform tile shape.** Squircle on macOS, circle elsewhere, or force either.
- **Read-only.** The extension never modifies your bookmarks.

## Install

1. Clone or download this repository.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the `bookmark-grid` folder.
4. Open a new tab. Chrome asks once whether to keep the new New Tab page.

Requires Chrome 123 or later.

## Settings

Open `chrome://extensions`, click **Details** on Bookmark Grid, then
**Extension options**.

| Setting | Default | Stored |
| --- | --- | --- |
| Home folder | Bookmarks bar | This computer |
| Accent color | Neutral grey | Synced |
| Open bookmarks in | Current tab | Synced |
| Icon shape | Automatic (by OS) | Synced |
| Row alignment | Flush left | Synced |
| Icon lines per group | Always two lines | Synced |
| Largest group size | 6 × 2 | Synced |

Cmd/Ctrl-click and middle-click always open a bookmark in a background tab.

## Limitations

- Chrome has no extension API for reading the browser theme, so the accent color
  has to be matched by hand.
- Chrome does not let extensions replace the New Tab page in Incognito windows.
- Favicons come from Chrome's own store, so a site you have never visited shows
  its initial on an accent tile instead.

## Permissions

- `bookmarks`: read the bookmark tree.
- `favicon`: show the favicons Chrome has stored.
- `storage`: remember your settings.

The extension makes no network requests.

## License

Apache License 2.0. See [LICENSE](LICENSE).
