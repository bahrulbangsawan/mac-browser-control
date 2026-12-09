# Troubleshooting and limits

Setup errors are in [setup.md](setup.md). This file covers failures that happen after setup.

## Running JavaScript

| Symptom | Cause | What to do |
|---|---|---|
| "the page did not run the code" | Syntax error, or the tab is about:blank, a PDF, the Start Page or Settings | Check the code. The `--code` value is an async function body, so use `return`. |
| `[object Promise]` / empty values in your own osascript | `do JavaScript` doesn't await | Always use `js`: it starts, polls and reads back in chunks |
| "the page navigated away while the job was running" | `window.*` state was lost on navigation | `wait`, then run it again. Don't navigate during a job. |
| "result is not JSON-serializable" | Returned a DOM node, a function or a cycle | Return plain data: strings, numbers, arrays, objects |
| `fetch` blocked (CORS / CSP connect-src) | Cross-origin call from the tab | Run it from a tab on the endpoint's origin |
| Element inside an iframe | Cross-origin frames can't be reached from the parent | Open the iframe's `src` in its own tab |
| `querySelector` finds nothing but it's on screen | Shadow DOM | `js` and walk `el.shadowRoot.querySelector(...)` |
| Timeout | Tab stuck on a dialog, challenge or hung page | Screenshot it to look. `alert`/`confirm` block: `click --allow-dialogs` overrides them for that page. |

## Targeting and timing

- **Wrong tab.** The user switched tabs or the page redirected. Pass `--window/--tab` from `open` and
  `--expect-host` on actions.
- **Window ids** stay fixed while a window is open. Tab numbers shift when tabs before them close.
  Run `tabs` again if unsure.
- **Data not there yet.** Single-page apps render after `load`. Use `wait --selector '<thing you
  need>'` or `--text`. `wait` treats a page stuck in `interactive` for over 8s (ads, trackers) as
  ready and flags it as `partial`.
- **Background tabs are throttled.** Polling happens from outside the page, so it keeps working, but
  page timers run slowly. Keep the working tab current (`activate`) during long jobs.
- **Long jobs.** Run `caffeinate -i` alongside so the Mac doesn't sleep. Save progress to a file per
  item so a stopped job can resume, and check state before writing again so a retry doesn't make
  duplicates.
- **Safari profiles (17+) / Private windows** have separate cookies. Check the target tab is in the
  signed-in profile: the window name starts with the profile name, e.g. "Default — ...".

## Screenshots

- **"could not create image from window"**: the window is on another Space or minimized, or there's
  no Screen Recording permission. Your own one-tab windows move automatically. Otherwise use
  `--bring` (with the user's OK) or `open <url> --new-window`.
- **Repeated header in a full-page image**: an element that sticks some other way (a transform, or a
  JS-pinned header). Hide it first with `js --code "document.querySelector('header').style.visibility='hidden'"`,
  then capture.
- **Blank areas in a full page**: lazy content needs more time. Use `--lazy-ms 400 --tile-delay 0.6`.
- **Only part of the page**: the page scrolls an inner container. Find it (`js` → look for
  `overflow:auto` elements with large `scrollHeight`) and pass `--scroller`.
- **Very tall pages**: the cap is `--max-height` (15000 CSS px). Raise it carefully, because memory
  grows with height × width × 4. `--scale 1` halves both sides on Retina.
- **Web Inspector docked inside the window** shifts the viewport crop. Undock or close it before
  capturing.

## Synthetic clicks ignored (isTrusted)

First look for the request the click would send (`net-hook`, then `fetch`). If a real click is the
only way, and the user agrees, use an OS-level click. It needs the Accessibility permission (setup
step 4). It takes over the mouse, and the Safari window must be in front and visible:

```bash
# 1. element centre in viewport CSS px
"$SAFARI" js --window $W --code "const r=document.querySelector(args.s).getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,top:outerHeight-innerHeight}" --args '{"s":"#buy"}'
# 2. screen point = window bounds (from `tabs`) + (x, top + y); then click it:
"$SAFARI" activate --window $W
swift -e 'import CoreGraphics; let p = CGPoint(x: X, y: Y); for t in [CGEventType.leftMouseDown, .leftMouseUp] { CGEvent(mouseEventSource: nil, mouseType: t, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap) }'
```

This breaks easily (zoom, window moves, layout shifts). Screenshot afterwards to confirm it worked,
and use it for single steps only, never loops.

## Anti-bot and rate limits

- Space out requests with random 2–6 s pauses, run them one after another, and cap how many you
  send per session.
- On 429 or 403, stop. Wait at least `Retry-After`, back off further each time, or hand back to the
  user.
- On a CAPTCHA, Turnstile, "verify you are human" page or 2FA: stop and let the user solve it in the
  window, then continue. Don't automate it.
- On VPN or datacenter IPs, sites show more challenges. Use the user's normal connection.

## When something else fits better

- An official API exists: use it.
- Testing an app you are building, CI, or headless runs: agent-browser or Playwright.
- Public data at volume: api-anything operations, not page scraping through Safari.
