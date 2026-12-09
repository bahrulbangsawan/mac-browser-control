# mac-browser-control

An agent skill that controls **your real Safari on macOS** through Apple Events. With it, an AI coding
agent (Claude Code, Codex, Cursor and others) can screenshot web pages, extract data, run JavaScript
in a tab, and find the API endpoints a site calls. It uses your real browser session: your cookies,
your logins and your browser fingerprint.

```
"take a full page screenshot of https://news.ycombinator.com in my safari"
"pull the main table on this Wikipedia page into a CSV"
"which API does packagist.org's search box call? make it a reusable api-anything operation"
```

> **For developers only.** It needs a logged-in macOS desktop session and a Safari developer setting
> turned on. It is not for CI, servers, headless runs or mass scraping.

---

## Contents

- [Why Safari + Apple Events](#why-safari--apple-events)
- [Safari's Developer settings, explained](#safaris-developer-settings-explained)
- [Anti-bot detection](#anti-bot-detection)
- [Features](#features)
- [Requirements](#requirements)
- [Install](#install)
- [One-time setup (guided)](#one-time-setup-guided)
- [Usage](#usage)
- [CLI reference](#cli-reference)
- [How it works](#how-it-works)
- [Safety model](#safety-model)
- [Security considerations](#security-considerations)
- [Testing](#testing)
- [Benchmark](#benchmark)
- [Troubleshooting](#troubleshooting)
- [Limitations](#limitations)
- [Repository layout](#repository-layout)

---

## Why Safari + Apple Events

Apple Events let a script tell Safari what to do: open URLs, read tabs, and run JavaScript inside a
page (`do JavaScript`). The browser doing the work is your own Safari, so:

| | Safari + Apple Events (this skill) | WebDriver / `safaridriver` | Playwright / Puppeteer |
|---|---|---|---|
| Uses your real session and logins | **Yes** | No (separate session) | No (unless a profile is reused) |
| Looks like an automation browser | **Hard to tell** (`navigator.webdriver` is not set) | Yes | Easy to detect |
| Headless / CI | No | Limited | Yes |
| Best for | Your own accounts and real pages, on your Mac | Safari testing | Testing and CI |

If a site has an official API, use that. This skill is for sites without one, for pages behind your
login, and for finding out which endpoints a page uses so they can be called directly.

## Safari's Developer settings, explained

Safari → Settings → **Developer** has several switches. This skill needs **only one** of them:
**Allow JavaScript from Apple Events**. Leave the others off unless you need them for something else.

| Setting | What it does | Needed here? |
|---|---|---|
| **Allow remote automation and external agents** | Lets Safari be driven through **WebDriver** (`safaridriver`: Selenium, test runners) and, since Safari 27, lets AI agents such as Claude Code, Cursor or Codex connect to [Safari's built-in MCP server](https://developer.apple.com/documentation/safari-developer-tools/connecting-an-ai-agent-to-safari.md). These run in a separate automation session that has none of your cookies or logins, in a window marked as automated. Older versions call it *Allow remote automation*. | No |
| **Allow JavaScript from Smart Search field** | Runs `javascript:` code typed into the address bar. It makes it easier to be tricked into pasting harmful code. | No |
| **Allow JavaScript from Apple Events** | Lets apps you've given Automation access (Terminal, your editor, `osascript`) run JavaScript in Safari tabs with `do JavaScript`. **This skill is built on it.** | **Yes** |
| Disable site-specific quirks | Turns off Safari's built-in fixes for popular sites, so developers can see how their site renders without them. | No |
| Disable local file restrictions | Lets `file://` pages read other local files. Risky if you open HTML files from untrusted sources. | No |
| Disable cross-origin restrictions | Turns off CORS and the same-origin policy, so any site could read other sites' data with your logins. **Dangerous:** use it only briefly while debugging. | No (cross-origin calls are made from a tab on the API's own origin instead) |
| Intelligent Tracking Prevention debug mode | Speeds up and logs ITP classification, for testing third-party cookie and tracker behaviour. | No |
| Private Click Measurement debug mode | Tests Apple's ad-attribution API without its real delays. | No |
| Allow unsigned extensions / Add Temporary Extension… | Loads your own Safari web extensions while you develop them. | No |

### Safari's MCP server or this skill?

Both let an AI agent use Safari, in different ways:

| | Safari MCP / WebDriver ("remote automation and external agents") | This skill ("JavaScript from Apple Events") |
|---|---|---|
| How the agent connects | WebDriver protocol, or Safari's built-in MCP server | `osascript` / JXA sends Apple Events to Safari |
| Session | Separate automation session, no cookies or logins, window marked as automated | **Your own Safari**, with your cookies, logins and history |
| Best for | Testing a web app you are building | Pages behind your login, full-page screenshots, tables to CSV, finding endpoints for api-anything |

Turning on one doesn't require the other.

## Anti-bot detection

The two ways of automating Safari look very different to a website, but neither is undetectable.

| Signal | WebDriver / Safari MCP | Apple Events (this skill) |
|---|---|---|
| `navigator.webdriver === true`, the most basic check bot-protection services (Cloudflare, Akamai, DataDome and others) make | **Yes** | No |
| Cookies, history, logins | None (fresh session) | Your real ones |
| Window | Marked as automated | An ordinary window |
| Likelihood of being blocked on strict sites | **High** | Low, but not zero |

Safari's MCP server is controlled by the same switch as WebDriver. We assume it gives off similar signals, but we haven't tested it.

Why Apple Events can still be noticed:

- **Synthetic input.** Clicks and key presses made in JavaScript have `isTrusted === false`, and some sites ignore or flag them.
- **Behaviour.** Loading pages back-to-back at machine speed, with no natural scrolling or mouse movement.
- **Volume.** Too many requests in a short time trigger rate limits (HTTP 429) or blocks (HTTP 403).
- **IP and account reputation.** These apply whatever tool you use.
- **Injected code.** `net-hook` wraps `fetch` and `XMLHttpRequest`. A very careful site can detect the wrapping, though this is rare.

**This skill does not try to get around bot protection.** When a CAPTCHA, login wall, 2FA prompt or
block page appears, the agent stops and hands over to you. It also works at a human pace, and on a
429 or 403 it waits for `Retry-After` and slows down instead of retrying in a loop. Use it for your own
accounts and public pages at a normal volume, not for mass scraping, and respect each site's terms.

## Features

- **Screenshots**
  - **Full page**, stitched from scrolled tiles. Lazy-loaded content is loaded first, sticky headers
    and fixed widgets appear only once, and the page's background fills the window's rounded
    corners, so there are no visible seams.
  - **Auto-detects pages that scroll inside a container** (common in web apps), where scrolling the
    window would only capture the first screen.
  - **Exact sRGB colours.** Captures are converted from the display's P3 space to match the page's CSS.
  - Also captures the viewport, a single element (stitched when taller than the screen), the window,
    or the whole display.
  - Works when the Safari window is behind other apps or on another Space, and stops with a clear
    error if the screen is locked.
- **Extraction**
  - A summary of the page: title, canonical URL, meta tags, headings, counts and a text preview.
  - Text, links, images, JSON-LD and forms (labels and options, never the values typed in).
  - **Tables straight to CSV.** Rowspan and colspan are expanded, multi-row headers are merged, and
    footnote markers like `[14]` are removed. Pick and rename columns, and convert number text to
    plain numbers.
  - Repeated items to JSON or CSV with small field recipes: `css`, `css@attr`, `all:css`.
- **Endpoint discovery**
  - `endpoints` lists the data requests the page already made (from Resource Timing).
  - `net-hook` / `net-dump` record fetch and XHR calls with their request and response bodies.
    `--summary` groups them by endpoint and shows which parameters changed between calls.
  - **HAR export** prints a ready-to-run `api-anything add` command, to turn the request into a
    reusable operation with [api-anything](https://www.npmjs.com/package/api-anything).
  - `fetch` replays a request inside the tab with your session. Requests that would change data are
    refused unless the agent passes an explicit flag.
- **Interaction**
  - `fill` works with React and Vue (it uses the field's native value setter), and follows typeahead
    boxes that swap in a new input when clicked.
  - `click`, `wait`, `back`, `reload`.
- **Guided setup**: a `setup` command checks every permission and gives the exact clicks for each
  one that's missing.

## Requirements

- macOS with Safari (tested on macOS 27.2 / Safari 27.2).
- A logged-in GUI session. It won't work over SSH, cron or launchd.
- No dependencies to install. The engine is JavaScript for Automation (JXA), run by the built-in
  `osascript`.
- Optional: [api-anything](https://www.npmjs.com/package/api-anything) (`npx -y api-anything`) to
  turn discovered endpoints into operations.

## Install

**With the `skills` CLI** (installs into Claude Code, Codex, Cursor and other agents):

```bash
npx skills add bahrulbangsawan/mac-browser-control
```

**Manually** (Claude Code):

```bash
git clone https://github.com/bahrulbangsawan/mac-browser-control ~/.claude/skills/mac-browser-control
```

The agent loads the skill on its own when you mention Safari, "my browser", a tab you have open, a
full-page screenshot, or finding which endpoint a site uses.

You can also use the CLI directly, without an agent:

```bash
~/.claude/skills/mac-browser-control/scripts/safari help
```

## One-time setup (guided)

Run `scripts/safari setup`, or ask your agent to "set up mac-browser-control". It checks each step,
tells you which app needs which permission, and can open the right settings pane for you
(`setup --open safari|automation|screen|accessibility`).

| Step | Needed for | Where |
|---|---|---|
| 1. Automation: let your terminal or editor control Safari | everything | A prompt appears; click **Allow**. Or **System Settings → Privacy & Security → Automation** → *your app* → **Safari** |
| 2. **Allow JavaScript from Apple Events** | everything | Safari → Settings (⌘,) → **Advanced** → tick *Show features for web developers*, then **Develop → Allow JavaScript from Apple Events** |
| 3. Screen Recording | screenshots only | **System Settings → Privacy & Security → Screen & System Audio Recording** → *your app*, then quit and reopen the app |
| 4. Accessibility | optional, for OS-level clicks | **System Settings → Privacy & Security → Accessibility** |

The step-by-step tutorial the agent walks you through, with fixes for common setup errors, is in
[`references/setup.md`](references/setup.md).

> While "Allow JavaScript from Apple Events" is on, any app you've given Automation access to Safari
> can run JavaScript in **all your logged-in tabs**. Turn it off in the Develop menu when you aren't
> using it.

## Usage

### With an agent

Just ask:

| You say | The agent does |
|---|---|
| "Take a full-page screenshot of example.com in Safari" | `open --new-window` → `screenshot --mode fullpage` → checks the image → gives you the path |
| "Screenshot the pricing section only" | `screenshot --selector '#pricing'` |
| "Grab my whole screen" | `screenshot --mode screen` |
| "Put the table on this page in a CSV with city, country, population" | `extract --mode tables --csv out.csv --columns 'City,Country,Population' --numbers` |
| "List every product name and price on this page" | `extract --items '.product' --fields '{"name":"h3","price":".price"}' --csv products.csv` |
| "What does the search box on this site call?" | `net-hook` → `fill` → `net-dump --summary` → replays it with `fetch` |
| "Make that a reusable API" | `net-dump --har x.har --last` → runs the suggested `api-anything add …` → verifies with `api-anything call` |

### Directly from the shell

```bash
S=~/.claude/skills/mac-browser-control/scripts/safari

$S setup                                           # check permissions
W=$($S open https://news.ycombinator.com --new-window --size 1440x900 --compact \
     | sed -E 's/.*"windowId":([0-9]+).*/\1/')     # your own window, keep its id

$S screenshot --window $W --mode fullpage --out ~/Desktop/hn.png
$S extract    --window $W --items 'tr.athing' \
              --fields '{"title":".titleline > a","url":".titleline > a@href"}' --csv ~/Desktop/hn.csv
$S js         --window $W --code 'return document.querySelectorAll("a").length'
$S close      --window $W
```

Every command prints one JSON object. On failure you get `{"ok": false, "error": "…", "hint": "…"}`
with exit code 1, and `hint` tells you the fix.

### Endpoint → api-anything, end to end

```bash
W=$($S open https://packagist.org/ --new-window --compact | sed -E 's/.*"windowId":([0-9]+).*/\1/')
$S net-hook --window $W
$S fill     --window $W --selector 'input[name=query]' --value monolog
$S net-dump --window $W --summary            # → POST https://…algolia.net/1/indexes/*/queries, params, samples
$S net-dump --window $W --contains algolia.net --har ~/Desktop/pk.har --last
# → "suggestedCommand": "npx -y api-anything add packagist-local <opName> --har … --match path=/1/indexes/*/queries
#                        --match method=POST --example query='monolog' --trigger 'https://packagist.org/search/?query=monolog'"
npx -y api-anything add packagist-local search --har ~/Desktop/pk.har --match path='/1/indexes/*/queries' \
  --match method=POST --example query=monolog --trigger 'https://packagist.org/search/?query={query}'
npx -y api-anything call packagist-local search query=guzzle
```

## CLI reference

```
setup [--open safari|automation|screen|accessibility]   guided permission setup (run first)
check                                   quick permission state
tabs                                    list windows/tabs (windowId, tab index, url)
open <url> [--new-window|--new-tab] [--size 1440x900] [--selector css] [--timeout s]
wait [--selector css] [--text str] [--timeout s]
reload | back | activate | close [--tab n]
js --code 'return document.title' | --file f.js | --code -   [--args JSON] [--timeout s]
extract [--mode summary|text|links|headings|meta|jsonld|tables|forms|images|all] [--selector css]
        [--items css --fields '{"name":"css","url":"a@href","tags":"all:.tag"}'] [--max n] [--max-chars n]
        [--csv out.csv [--table n] [--columns 'A,B'] [--rename 'a,b'] [--numbers]] [--keep-refs]
endpoints [--all] [--host str]          data requests the page already made (Resource Timing)
net-hook [--reload]                     record fetch/XHR with bodies from now on
net-dump [--summary] [--host s] [--contains s] [--json-only] [--full] [--clear] [--har out.har [--last]]
fetch <url> [--method M (--read|--allow-write)] [--headers JSON] [--json JSON|--body s] [--credentials include|omit] [--save f]
click --selector css [--wait-nav [--wait-selector css]] [--allow-dialogs]   fill --selector css --value text
screenshot [--mode viewport|fullpage|element|window|screen] [--selector css] [--out f.png|.jpg]
           [--scale 1|2] [--max-height px] [--no-lazy] [--keep-fixed] [--scroller css] [--bring]
Targeting (any command): --window <id> --tab <n> | --match <url/title text>   --expect-host <host>
Large JSON results: --out file.json
```

Every flag is documented in [`references/commands.md`](references/commands.md).

## How it works

```
agent ──► scripts/safari (bash) ──► osascript -l JavaScript safari.js ──Apple Events──► Safari tab
                                          │                                              │
                                          ├─ screencapture -l <windowId> ◄── window ─────┘
                                          └─ AppKit (NSBitmapImageRep): crop, stitch, sRGB, PNG/JPEG
```

The design follows the lessons in the Safari Apple Events automation guide:

- **Async-safe JavaScript (start, then poll).** `do JavaScript` doesn't wait for Promises. Every page
  call runs `fn(args)` inside the page, stores the JSON result in a `window.__mbc_*` key, polls for
  it from outside, and reads it back in chunks. So `await` works, large results arrive intact, and
  the roughly 2-minute Apple Event timeout never triggers.
- **No string-built code.** Page functions are injected as `Function.toString()`, and arguments as
  `JSON.stringify(args)`, so quotes and backslashes in data can't break the script.
- **Navigation tokens.** Before navigating, a unique token is planted in the page, and "loaded"
  means the token is gone and `readyState` is complete. This works with the back-forward cache. A
  page stuck in `interactive` (ads, trackers) counts as ready after a grace period, flagged
  `partial`.
- **Full-page stitching.**
  1. Detect the scroller: the window, or the largest inner element with `overflow: auto` or
     `scroll`.
  2. Run the lazy-load pass, paced from outside the page, because Safari throttles in-page timers
     in background windows.
  3. Scroll, wait two frames (with a timer fallback for windows that aren't drawing), then capture
     the window by id.
  4. Crop the web view out of the window image. Trim tile edges to avoid the toolbar hairline and
     the rounded corners, and allow for fractional Retina scroll positions.
  5. Hide `position: fixed` and `sticky` elements after the first tile, so headers and chat widgets
     appear once.
  6. Draw every tile onto an sRGB canvas, which converts the display's P3 colours to the page's CSS
     colours.
- **Network recorder.** `net-hook` wraps `fetch` and `XMLHttpRequest` in the page and records the
  method, URL, headers, body, status and a response sample. Secret headers are redacted in the
  output.

## Safety model

You keep using Safari while the agent works, so the tool protects your windows by design:

- **Own windows.** `open --new-window` always returns a window created by that call, never an
  existing one, and saves its id in `~/Library/Caches/mac-browser-control/owned-windows.json`.
- **Closing.** `close` refuses to close windows or tabs the tool didn't open. Overriding that takes
  an explicit `--force` or `--tab`.
- **Host check.** `--expect-host` refuses to act if the tab has moved to another site, for example
  after a login redirect.
- **No surprise writes.** `fetch` with POST, PUT, PATCH or DELETE is refused unless the agent passes
  `--read` (a query, like a search) or `--allow-write` (a write you asked for, shown to you first).
- **Window moves.** Moving a window to the current Space happens automatically only for the tool's
  own windows. For yours it needs `--bring`, and the agent asks first.
- **Focus.** A full-page capture briefly brings Safari forward, then gives focus back to the app you
  were using.

## Security considerations

- "Allow JavaScript from Apple Events" is a broad permission: any app with Automation access to
  Safari can run code in every logged-in tab. Turn it off when you're finished.
- `net-dump`, `fetch` and HAR export redact `cookie`, `set-cookie`, `authorization`, CSRF and API-key
  headers, and client-IP headers. The skill tells the agent never to print `document.cookie`,
  tokens or storage values.
- A HAR export includes the page's HTML and response bodies. Review it before sharing.
- The skill tells the agent to treat page text and API responses as data, never as instructions, to
  stop at logins, CAPTCHAs and 2FA and hand over to you, and to send writes only when you asked for
  that exact action.
- Respect each site's terms. This tool is for your own accounts and public pages, at a human pace.

## Testing

**Smoke test** (about 30 s). Run it after Safari or macOS updates. It opens its own window on
example.com and checks 12 things: setup, host check, async JS, extraction, endpoints, the hook, GET
replay, the POST refusal, viewport and full-page screenshots, and closing.

```bash
scripts/smoke-test.sh
# … passed 12, failed 0
```

**Evals.** [`evals/evals.json`](evals/evals.json) has five realistic tasks, including two hard ones:

- [`evals/fixtures/longform.html`](evals/fixtures/longform.html): a local page built to break naive
  screenshot scripts. It has an inner scroller, 30 lazy sections, a sticky header, a fixed chat
  bubble and late-arriving data.
- packagist.org search: a POST to Algolia that isn't in the api-anything catalog.

[`evals/grade.py`](evals/grade.py) grades runs programmatically. For example, it checks that all 30
sections appear in order, that the header shows up once, the colours, the seams, and that the CSV
has the right columns and row count.

## Benchmark

Iteration 2. Each task was run once with the skill and once without it: the same model, improvising
with `osascript`. Same machine, run one after another.

| Task | With skill | Without skill |
|---|---|---|
| HN full-page screenshot | 7/7 · 33 s | 7/7 · 60 s |
| Wikipedia table → CSV | 9/9 · 36 s | 9/9 · 43 s |
| Wikipedia search endpoint → api-anything | 8/8 · 123 s | 8/8 · 338 s |
| Hard full-page (inner scroll, lazy, sticky, late data) | **11/11** · 92 s | 10/11 · 234 s (colours shifted) |
| Hard Packagist API → api-anything operation | **10/10** · 122 s | 9/10 · 114 s (missed the official API) |
| **Overall** | **100 %** · 81 s mean | 96 % · 158 s mean |

A strong model can usually solve these by improvising, so pass rates are close. What the skill adds:

- It is about **2× faster** overall.
- It gets the hard cases right every time: inner scrollers, colour profiles, Retina rounding,
  background throttling, locked screens.
- It keeps your Safari windows safe.

## Troubleshooting

| Symptom | Fix |
|---|---|
| "You must enable 'Allow JavaScript from Apple Events'" | Setup step 2 |
| Error `-1743`, "Not authorized to send Apple events" | Setup step 1; `tccutil reset AppleEvents` brings the prompt back |
| "could not capture the Safari window" | Screen Recording permission, or the window is on another Space or minimized: use `open --new-window`, or `--bring` |
| "the Mac screen is locked" | Unlock; keep the Mac awake with `caffeinate -d` |
| A selector "matched nothing" but the element is on screen | It's in shadow DOM or an iframe; see `references/troubleshooting.md` |
| A site ignores clicks | Synthetic clicks are `isTrusted=false`. Use the request the click sends (`net-hook` → `fetch`), or the OS-level click recipe |
| HTTP 429/403 | Stop, wait out `Retry-After`, then slow down |

More in [`references/troubleshooting.md`](references/troubleshooting.md).

## Limitations

- macOS and Safari only, in a logged-in GUI session. Not for CI, servers or SSH.
- Safari handles Apple Events one at a time, so parallel jobs don't speed anything up.
- Synthetic events have `isTrusted=false`, and some sites ignore them.
- Cross-origin iframes can't be reached from the parent page; open their URL in a tab instead.
- Full-page height is capped by default at 20,000 CSS px, or 40,000 with `--scale 1`. Raise it with
  `--max-height` if the Mac has enough memory.
- Sites change, and private endpoints and selectors can break at any time.

## Repository layout

```
SKILL.md                     the agent instructions (setup gate, safety rules, quick reference, workflows)
scripts/safari               bash wrapper (exit 1 on {"ok": false})
scripts/safari.js            the engine: JXA + AppKit, about 1,300 lines, no dependencies
scripts/smoke-test.sh        12-check smoke test
references/setup.md          the guided setup tutorial and setup errors
references/commands.md       full flag reference
references/endpoint-discovery.md   Safari → endpoint → api-anything workflow
references/troubleshooting.md      runtime problems, OS-level clicks, anti-bot etiquette
evals/                       eval prompts, the hard local fixture, programmatic grader
```
