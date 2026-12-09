# Endpoint discovery: Safari → endpoint → api-anything operation

Use this when the user wants to know which API a page uses, needs the data behind a page in a
repeatable form, or wants to "turn this site into an API". Safari supplies the real logged-in
traffic, and api-anything turns one request into a named, reusable operation.

## 0. Is it already done?

- Use api-anything `find_sites` with the domain (MCP), or `npx -y api-anything search <domain>`.
  Then `list_operations` / `npx -y api-anything ops <site>`.
- If an operation already exists, call it and compare its output with what the page shows. If the
  user only wanted the data, that may be all they need. If they asked which endpoint the page calls,
  or asked for an operation, still capture the real request (steps 1–3) and say whether the existing
  operation covers it: the same endpoint, the parameters they need, and the fields (thumbnails,
  paging, filters). Build a local operation only for the gaps.
- For public pages, api-anything `learn_site` (one call, with a URL template and three example
  values) is often enough without Safari. Use Safari when the page needs the user's login, blocks
  automated browsers, or `learn_site` keeps picking the wrong request.

## 1. See what the page already called

```bash
"$SAFARI" endpoints --window $W            # fetch/XHR/JSON-looking requests, grouped by path
"$SAFARI" endpoints --window $W --all      # every resource, including scripts and images
"$SAFARI" endpoints --window $W --host api.example.com
```

Each entry has `endpoint`, `queryKeys`, `exampleUrl`, `calls`, `sameOrigin` and `graphql`. These
come from Resource Timing, so they have URLs but no methods or bodies. The browser keeps about 250
entries, so on busy pages the oldest drop out (`note` will say so).

## 2. Record bodies while reproducing the action

```bash
"$SAFARI" net-hook --window $W             # wraps fetch + XHR from now on
"$SAFARI" fill  --window $W --selector 'input[type=search]' --value 'kittens'
"$SAFARI" click --window $W --selector 'button[type=submit]'
"$SAFARI" net-dump --window $W --summary                   # one line per endpoint: params seen, statuses, samples
"$SAFARI" net-dump --window $W --json-only                 # every request: method, url, headers, body, status, response sample
"$SAFARI" net-dump --window $W --contains /api/search --full --out search.json
```

- To catch requests made while the page loads, use `net-hook --reload`. It installs as early as it
  can after the reload, so it may still miss the very first calls; `endpoints` covers those.
- A full page navigation removes the hook (single-page-app route changes keep it). Re-run
  `net-hook` after `open`, a submit or `back`.
- If interacting is awkward (drag, canvas, a complex widget), ask the user to do it by hand in that
  window, then run `net-dump`.
- For GraphQL, look at the `operationName` and `variables` in `requestBody`.

## 3. Replay with the user's session

```bash
"$SAFARI" fetch 'https://example.com/api/search?q=puppies&page=2' --window $W
"$SAFARI" fetch '/api/items?page=1' --window $W --save items.json      # full body to a file
```

- `fetch` runs inside the tab, so it sends the user's cookies and must respect CORS. Call endpoints
  from a tab on the same origin, and open one with `open <origin> --new-window` if needed.
- Change one parameter at a time to learn what each one does: paging, filters, sort.
- Non-GET requests are refused without `--allow-write`. Use that only for a write the user asked
  for, after showing them the exact request.
- Watch `status`. 401 or a login redirect means the user needs to sign in again; 429/403 means stop
  and back off.
- **POST that only reads** (Algolia `/1/indexes/*/queries`, Elasticsearch `_search`, GraphQL
  `query`): replay it with `--method POST --json '<body from net-dump>' --read`. `--allow-write` is
  only for real writes.
- **Public client keys** that appear in the request (Algolia `x-algolia-api-key` search-only key,
  Maps browser keys) are part of the site's public frontend. Mention them as such. They are not the
  user's credentials, so it's fine to put them in an operation.

## 4. Make it an api-anything operation

```bash
"$SAFARI" net-dump --window $W --contains /api/search --har ~/Desktop/search.har --last
# review the HAR (it holds the page HTML and response bodies); secrets headers are already redacted
# net-dump --har ... --last prints this as suggestedCommand: fix the names and the {param} trigger
npx -y api-anything add example search --har ~/Desktop/search.har \
  --trigger 'https://example.com/search?q={q}' --example q=kittens --match path=/api/search
npx -y api-anything call example search q=puppies
```

- `--match path=...` (or `method=`, `host=`, `operationName=`) picks the right request when the HAR
  holds several.
- `--trigger` is the page URL with `{param}` placeholders. Without it, api-anything uses the
  document entry that `net-dump --har` puts first, which is the current page URL.
- A HAR gives one example. To prove a parameter is real, add `--example2` from a second capture,
  following the api-anything warning in its output.
- Outside the browser some APIs want a client identifier: Wikimedia returns 429 without an
  `Api-User-Agent` header. If `api-anything call` gets 429/403 while the in-tab `fetch` worked, it's
  a header problem, not a reason to retry. Read api-anything's `next`.
- After `add`, follow api-anything's own authoring steps (checks, `verify`, `publish` only with the
  user's yes). Its skill and `references/authoring.md` cover them.
- Sites that need the user's login: api-anything keeps sessions locally (`api-anything login <site>`).
  Never put the user's cookies into the HAR, an operation or chat.

## 5. Report

Give a table of `endpoint | method | params | returns | auth needed?` and how each was verified
(replayed with `fetch`, or `api-anything call`). Also list what you didn't cover.
