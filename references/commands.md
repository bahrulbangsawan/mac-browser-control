# scripts/safari command reference

`scripts/safari <command> [positional] [--flag value | --flag]`. Each call prints one JSON object.
On failure it prints `{"ok":false,"error","hint"}` and exits 1. Add `--compact` for single-line JSON
and `--out file.json` to save large results (extract, endpoints, net-dump, js).

## Targeting (all tab commands)

| Flag | Meaning |
|---|---|
| `--window <id>` | Safari window id (from `open`, `tabs`). Stable while the window is open. |
| `--tab <n>` | 1-based tab index in that window (default: its current tab). |
| `--match <text>` | First tab whose URL or title contains the text (prefers a current tab). |
| `--expect-host <host>` | Refuse unless `location.host` equals this exact host. Use it before actions. |

With no targeting flag: the current tab of the front window.

## Setup

| Command | Does |
|---|---|
| `setup` | Guided check: Automation, JS from Apple Events, Screen Recording, Accessibility. Prints each step's status and how to fix it, plus `ready`, `screenshotsReady` and `caller`. |
| `setup --open safari\|automation\|screen\|accessibility` | Brings Safari forward, or opens that System Settings privacy pane. |
| `check` | Quick status, no guidance. |

## Tabs and navigation

| Command | Does |
|---|---|
| `tabs` | All windows: `windowId`, `bounds`, and tabs with `tab`, `current`, `url`, `title`. |
| `open <url> [--new-window \| --new-tab] [--size WxH] [--selector css] [--text s] [--timeout 30] [--no-wait]` | Navigates and waits for load (plus selector/text). Returns `windowId`, `tab` and `ownWindow`. `--new-window` always returns a window created by this call, never an existing one. |
| `wait [--selector css] [--text s] [--timeout 30] [--grace 8] [--settle 0.3]` | Waits for `readyState` and the selector/text. Reports `partial` if the page stayed `interactive`. |
| `reload`, `back` | Then waits like `open`. |
| `activate` | Makes the tab current and its window frontmost, and brings Safari forward. |
| `close --window <id> [--tab n]` | Closes a window, or one tab of it. Windows are closed only if this tool opened them (`open --new-window`); the user's windows and tabs are refused unless addressed explicitly with `--tab` or `--force`. |

## Reading

**`extract`**: flags `--mode`, `--selector` (scope), `--items`, `--fields`, `--max 200`, `--max-chars 20000`, `--csv`, `--table`, `--columns`, `--rename`, `--numbers`, `--keep-refs`.
- `--mode` (comma list): `summary` (default), `text`, `headings`, `links`, `images`, `meta`, `jsonld`, `tables`, `forms`, `all`.
- `--items css --fields JSON` returns one object per matching element. Without `--fields`, each item is its text.
- `--fields JSON` alone gets the fields once from the scope.
- Recipes: `"css"` gives text, `"css@attr"` an attribute (href/src made absolute), `"all:css"` / `"all:css@attr"` a list, `"@attr"` an attribute of the item itself.
- Forms list field names, types, labels and select options, but never field values.
- Tables expand rowspan and colspan, merge multi-row headers into "Group / Column", and remove footnote markers unless `--keep-refs`. Each table has `index`, `headers`, `rows`, `rowCount` and `columns`.
- `--csv out.csv` writes a CSV of one table, or of `--items` results.
  - Table choice: `--table n`, or by default the table with the most rows.
  - `--columns 'City,Country,UN 2025'` picks and orders columns by header (case-insensitive, exact match first, then substring). An unknown name gets an error that lists all headers.
  - `--rename 'city,country,population'` sets the CSV header names.
  - `--numbers` turns "41,913,860" into 41913860.
  - The result reports the `source` table, `rows`, `columns` and a `sample`.

**`js`**: flags `--code '...'`, `--file f.js`, `--code -` (stdin), `--args JSON`, `--timeout 60`.
- The code is the body of `async function(args)`, so `await` works and you must `return` a JSON-able value.
- It runs start, then poll, so Promises work and the ~2-minute Apple Event timeout doesn't apply. Results of any size are read back in chunks.
- Page errors come back as `error` plus `stack`.

**`fetch <url>`**: flags `--method GET`, `--headers JSON`, `--json JSON` / `--body text`, `--save file`, `--max-chars 20000`, `--read`, `--allow-write`, `--timeout`.
- `fetch()` runs inside the tab with `credentials: include`, so it uses the user's session and CORS applies.
- It returns `status`, `finalUrl`, `redirected`, `contentType` and non-secret `headers`, plus `json` (parsed when it fits) or `text`/`truncated`. `--save` writes the full body.
- Methods other than GET and HEAD need `--read` (a POST that only queries: search, GraphQL query, Algolia) or `--allow-write` (a real write the user asked for).
- It warns on 401, 403, 429 and login redirects.

## Endpoint discovery

**`endpoints`**: flags `--all`, `--host s`, `--max 150`.
- Uses Resource Timing, grouped by origin and path: `queryKeys`, `exampleUrl`, `calls`, `sameOrigin`, `graphql`, `initiator`, `avgMs`.
- The result also includes `nextSteps`.

**`net-hook`**: flags `--reload`, `--max-entries 400`, `--max-body 50000`.
- Wraps `fetch` and `XMLHttpRequest` in the page and records method, URL, request headers and body, status, response headers and textual body.
- A full navigation removes it.

**`net-dump`**: flags `--summary`, `--host s`, `--contains s`, `--method M`, `--json-only`, `--full`, `--body-chars 1500`, `--clear`, `--har out.har`, `--last`, `--no-html`.
- Shows recorded requests. Secret headers are always redacted, and the default view trims response headers and bodies (`--full` shows everything).
- `--summary` gives one entry per endpoint, with `calls`, the values each parameter took, `statuses`, `contentType` and request and response samples.
- `--har` writes HAR 1.2 for `api-anything add --har`. Its first entry is the page document (with HTML unless `--no-html`). `--last` keeps only the last matching request, for one clean example. The result includes `suggestedCommand`, a ready `api-anything add` line with `--match` and the typed value as `--example`.

## Acting

| Command | Does |
|---|---|
| `fill --selector css --value text` | Native value setter plus input/change events (React/Vue safe). Also handles textarea, select, checkbox/radio (`true`/`false`) and contenteditable. Password values are never echoed. |
| `click --selector css [--wait-nav [--wait-selector css] [--wait-text s]] [--allow-dialogs]` | Scrolls the element into view and clicks it (synthetic, `isTrusted=false`). `--allow-dialogs` auto-accepts `confirm` and silences `alert` on that page. |

## Screenshots

`screenshot [--mode viewport|fullpage|element|window|screen] [--out file.png|.jpg] [--format png|jpg] [--scale 1|2]`

| Mode | Output |
|---|---|
| `viewport` (default) | The visible web content, without toolbar. |
| `fullpage` | The whole scrolling page, stitched. It auto-detects app-style inner scrollers (`scroller` in the result). Flags: `--max-height` (default 20000 CSS px, 40000 with `--scale 1`), `--no-lazy`, `--lazy-ms 180`, `--tile-delay 0.35`, `--keep-fixed`, `--scroller css`, `--no-auto-scroller`, `--keep-tiles`. |
| `element` (or just `--selector css`) | That element, with `--padding px`. Stitched from a full page if it's taller than the viewport. |
| `window` | The Safari window including its toolbar. |
| `screen` | The whole display (`--display n` for another monitor). Safari is brought forward first unless `--activate false`. |

- The default path is `./safari-<mode>-<timestamp>.png`. The result gives the absolute `path` plus `width` and `height`.
- `--scale` is output pixels per CSS px. The default keeps Retina size (usually 2).
- `--bring` moves a tab from a window on another Space into a new window on this one, without reloading it. Windows this tool opened are moved automatically, and the result reports `movedWindow` with the new `windowId`.
- If the screen is locked, the command stops with an error instead of saving black images.
- Screenshots need the Screen Recording permission for the calling app.
