// mac-browser-control: drive the user's real Safari through Apple Events (JXA).
// Run through the wrapper:  scripts/safari <command> [args] [--flags]
// Every command prints one JSON object. {"ok":false,...} means it failed; read "hint".
//
// Design rules (from the Safari Apple Events guide):
//  - page code is injected as Function.toString() + JSON.stringify(args): no string building (B3)
//  - every page call is start -> poll, so Promises work and the ~2 min Apple Event timeout never hits (B1, B7)
//  - results travel as JSON and are read back in chunks (B2, B4)
//  - commands address a tab by window id + tab index and can assert the host before acting (C1)

ObjC.import('Foundation');
ObjC.import('AppKit');

const Safari = Application('Safari');
const App = Application.currentApplication();
App.includeStandardAdditions = true;

const CHUNK = 400000;            // chars per Apple Event when reading a large result back
const SECRET_HEADERS = /^(cookie|set-cookie|authorization|proxy-authorization|x-csrf-token|x-xsrf-token|x-auth-token|x-api-key|api-key|x-amz-security-token|x-client-ip|x-forwarded-for|x-real-ip|cf-connecting-ip|true-client-ip|x-ip-address)$/i;

// ---------------------------------------------------------------- helpers

class CliError extends Error {
  constructor(message, hint, extra) { super(message); this.hint = hint; this.extra = extra; }
}

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) { opts[a.slice(2, eq)] = a.slice(eq + 1); continue; }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) opts[a.slice(2)] = true;
      else { opts[a.slice(2)] = next; i++; }
    } else opts._.push(a);
  }
  return opts;
}

const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const sh = (cmd) => App.doShellScript(cmd);
const cwd = () => $.NSFileManager.defaultManager.currentDirectoryPath.js;
const absPath = (p) => {
  if (!p) return p;
  if (p.startsWith('~/')) p = $.NSHomeDirectory().js + p.slice(1);
  return p.startsWith('/') ? p : cwd() + '/' + p;
};
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');

const hostOf = (u) => { const m = /^[a-z]+:\/\/([^/?#]+)/i.exec(u || ''); return m ? m[1] : ''; };
const queryOf = (u) => {
  const i = (u || '').indexOf('?'); if (i < 0) return [];
  return u.slice(i + 1).split('#')[0].split('&').filter(Boolean).map((p) => {
    const j = p.indexOf('='); const dec = (x) => { try { return decodeURIComponent(x.replace(/\+/g, ' ')); } catch (e) { return x; } };
    return j < 0 ? { name: dec(p), value: '' } : { name: dec(p.slice(0, j)), value: dec(p.slice(j + 1)) };
  });
};

function readFile(p) {
  const s = $.NSString.stringWithContentsOfFileEncodingError(absPath(p), $.NSUTF8StringEncoding, null);
  if (s.isNil()) throw new CliError('cannot read file ' + p);
  return s.js;
}
function writeFile(p, text) {
  const path = absPath(p);
  sh('mkdir -p ' + q(path.replace(/\/[^/]*$/, '') || '/'));
  const ok = $(text).writeToFileAtomicallyEncodingError(path, true, $.NSUTF8StringEncoding, null);
  if (!ok) throw new CliError('cannot write file ' + path);
  return path;
}
function readStdin() {
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  return $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js;
}
function jsonArg(v, name) {
  if (v === undefined || v === true) return undefined;
  try { return JSON.parse(v); } catch (e) { throw new CliError(`--${name} is not valid JSON: ${e.message}`); }
}
const num = (v, d) => (v === undefined || v === true ? d : Number(v));

// ---------------------------------------------------------------- Safari + tab targeting

function ensureSafari() {
  if (!Safari.running()) { Safari.launch(); delay(1.5); }
  if (liveWindows().length === 0) { Safari.Document().make(); delay(0.8); }
}

// Safari keeps closed windows around for a while as invisible, tab-less entries: skip those.
function liveWindows() {
  return Safari.windows().filter((w) => { try { return w.visible() && w.tabs.length > 0; } catch (e) { return false; } });
}

function describeTab(w, t, r) {
  return { windowId: w.id(), tab: t.index(), url: (r && r.url) || t.url() || '', title: (r && r.title) || t.name() || '' };
}

// Resolve --window <id> / --tab <n> / --match <text>; default = current tab of the front window.
function resolveTarget(opts) {
  ensureSafari();
  let w, t;
  if (opts.match && opts.match !== true) {
    const needle = String(opts.match).toLowerCase();
    const wins = opts.window ? [Safari.windows.byId(Number(opts.window))] : liveWindows();
    for (const win of wins) {
      let tabs; try { tabs = win.tabs(); } catch (e) { continue; }
      const cur = (() => { try { return win.currentTab().index(); } catch (e) { return -1; } })();
      const hits = tabs.filter((x) => ((x.url() || '') + ' ' + (x.name() || '')).toLowerCase().includes(needle));
      if (hits.length) { w = win; t = hits.find((x) => x.index() === cur) || hits[0]; break; }
    }
    if (!t) throw new CliError(`no Safari tab matches "${opts.match}"`, 'Run `tabs` to list them, or `open <url> --new-window` to make one.');
  } else {
    try {
      w = opts.window ? Safari.windows.byId(Number(opts.window)) : liveWindows()[0];
      w.id(); if (!w.visible() || w.tabs.length === 0) throw new Error('closed');
    }
    catch (e) { throw new CliError(opts.window ? `Safari window ${opts.window} not found (closed?)` : 'no open Safari window', 'Window ids change when windows close. Run `tabs` to see current ids.'); }
    try { t = opts.tab ? w.tabs[Number(opts.tab) - 1] : w.currentTab(); t.index(); }
    catch (e) { throw new CliError(`tab ${opts.tab} not found in window ${w.id()}`, 'Run `tabs` to see current tabs.'); }
  }
  const target = { w, t, windowId: w.id(), tab: t.index() };
  if (opts['expect-host'] && opts['expect-host'] !== true) {
    const host = doJS(t, 'location.host');
    if (host !== opts['expect-host']) {
      throw new CliError(`wrong tab: host is "${host}", expected "${opts['expect-host']}"`,
        'The user may have switched tabs or the page redirected (login?). Re-resolve the tab before acting.', { url: t.url() });
    }
  }
  return target;
}

// Raw Apple Event. Only used for tiny synchronous reads; everything else goes through pageCall.
function doJS(tab, code) { return Safari.doJavaScript(code, { in: tab }); }

// start -> poll: run fn(args) in the page (fn may be async), wait for its JSON result, read it back in chunks.
function pageCall(tab, fn, args, timeoutSec) {
  const key = '__mbc_' + Date.now().toString(36) + Math.floor(Math.random() * 1e9).toString(36);
  const src = typeof fn === 'function' ? fn.toString() : fn;
  const starter = `(function(){var K=${JSON.stringify(key)};window[K]=null;` +
    `Promise.resolve().then(function(){return (${src})(${JSON.stringify(args === undefined ? null : args)});})` +
    `.then(function(v){try{window[K]=JSON.stringify({ok:true,value:v===undefined?null:v});}` +
    `catch(e){window[K]=JSON.stringify({ok:false,error:'result is not JSON-serializable: '+e});}},` +
    `function(e){window[K]=JSON.stringify({ok:false,error:String(e&&e.message||e),stack:String(e&&e.stack||'').slice(0,1500)});});` +
    `return 'started';})()`;
  const started = doJS(tab, starter);
  if (started !== 'started') {
    throw new CliError('the page did not run the code (syntax error, or the tab is not a web page)',
      'Check the JS for syntax errors. about:blank, PDFs and Safari pages (Settings, Start Page) do not run JS.');
  }
  const deadline = Date.now() + (timeoutSec || 60) * 1000;
  let wait = 0.05;
  for (;;) {
    const len = doJS(tab, `(function(){var v=window[${JSON.stringify(key)}];return v===undefined?-2:v===null?-1:v.length;})()`);
    if (len === -2 || len === undefined || len === null) {
      throw new CliError('the page navigated away while the job was running; its result was lost',
        'Do not navigate during a job. Wait for the page to settle (`wait`), then run it again.');
    }
    if (len >= 0) {
      let out = '';
      for (let i = 0; i < len; i += CHUNK) out += doJS(tab, `window[${JSON.stringify(key)}].substring(${i},${i + CHUNK})`);
      doJS(tab, `delete window[${JSON.stringify(key)}];'x'`);
      const res = JSON.parse(out);
      if (!res.ok) throw new CliError('page error: ' + res.error, undefined, res.stack ? { stack: res.stack } : undefined);
      return res.value;
    }
    if (Date.now() > deadline) {
      doJS(tab, `delete window[${JSON.stringify(key)}];'x'`);
      throw new CliError(`timed out after ${timeoutSec || 60}s waiting for the page`, 'Raise --timeout, or check the tab is not stuck on a dialog, challenge or login page.');
    }
    delay(wait); wait = Math.min(wait * 1.6, 0.4);
  }
}

// Wait until a load started after `marker` was planted is complete, plus optional selector/text.
function waitReady(tab, opts) {
  const timeout = num(opts.timeout, 30) * 1000;
  const deadline = Date.now() + timeout;
  const sel = opts.selector && opts.selector !== true ? opts.selector : null;
  const text = opts.text && opts.text !== true ? opts.text : null;
  const tok = opts.__navToken ? JSON.stringify(opts.__navToken) : 'null';
  const check = `(function(){try{if(${tok}!==null&&window.__mbcNav===${tok})return 'old';if(document.readyState==='loading')return 'loading';var st=document.readyState==='complete'?'ready':'interactive';` +
    (sel ? `if(!document.querySelector(${JSON.stringify(sel)}))return 'nosel';` : '') +
    (text ? `if(!(document.body&&document.body.innerText.includes(${JSON.stringify(text)})))return 'notext';` : '') +
    `return st;}catch(e){return 'err:'+e;}})()`;
  let last = ''; let interactiveSince = 0;
  const grace = num(opts.grace, 8) * 1000;     // heavy pages (ads, trackers) may never reach "complete"
  while (Date.now() < deadline) {
    try { last = doJS(tab, check); } catch (e) { last = 'unavailable'; }
    if (last === 'interactive') { interactiveSince = interactiveSince || Date.now(); }
    else interactiveSince = 0;
    if (last === 'ready' || (last === 'interactive' && Date.now() - interactiveSince >= grace)) {
      delay(num(opts.settle, 0.3));              // SPAs often fill data right after "complete" (C2)
      let title; try { title = doJS(tab, 'document.title'); } catch (e) { title = tab.name(); }
      const r = { ready: true, url: tab.url(), title };
      if (last === 'interactive') r.partial = 'DOM ready but sub-resources still loading after ' + grace / 1000 + 's';
      return r;
    }
    delay(0.25);
  }
  throw new CliError(`page not ready after ${timeout / 1000}s (last state: ${last})`,
    last === 'nosel' ? 'The selector never appeared: check it, or the page may need login / show a challenge. Take a screenshot to see.' :
      'The page is still loading or stuck. Take a screenshot to see what it shows.', { url: tab.url() });
}

// Plant a unique token in the current page; the new page is "ours" once the token is gone.
function markNav(t, opts) {
  const tok = 'n' + Date.now().toString(36) + Math.floor(Math.random() * 1e6);
  try { doJS(t, `window.__mbcNav=${JSON.stringify(tok)};1`); } catch (e) { /* blank or non-web tab */ }
  opts.__navToken = tok;
  return tok;
}

function navigate(t, url, opts) {
  markNav(t, opts);
  t.url = url;
  delay(0.2);
  if (opts['no-wait']) return { ready: false };
  return waitReady(t, opts);
}


// ---------------------------------------------------------------- windows this tool opened

const STATE = $.NSHomeDirectory().js + '/Library/Caches/mac-browser-control/owned-windows.json';
function ownedWindows() { try { return JSON.parse(readFile(STATE)); } catch (e) { return []; } }
function rememberWindow(id) { const l = ownedWindows().filter((x) => x !== id); l.push(id); writeFile(STATE, JSON.stringify(l.slice(-50))); }
function forgetWindow(id) { try { writeFile(STATE, JSON.stringify(ownedWindows().filter((x) => x !== id))); } catch (e) { } }

// Open a brand-new window and return it. Never returns a window or tab that existed before:
// Safari may put the new document in a tab of an existing window ("Open pages in tabs instead of
// windows: Always"), or the new window may take a moment to become windows[0].
function makeOwnWindow() {
  ensureSafari();
  const before = {};
  Safari.windows().forEach((x) => { try { before[x.id()] = x.tabs.length; } catch (e) { } });
  Safari.Document().make();
  for (let i = 0; i < 40; i++) {
    delay(0.1);
    const wins = Safari.windows();
    for (const x of wins) {
      let id; try { id = x.id(); } catch (e) { continue; }
      if (before[id] === undefined) {
        try { if (!x.visible() || x.tabs.length === 0) continue; } catch (e) { continue; }
        const nw = Safari.windows.byId(id);
        rememberWindow(id);
        return { w: nw, t: nw.tabs[0], windowId: id };
      }
    }
  }
  // no new window: did Safari add a tab to an existing window instead?
  for (const x of Safari.windows()) {
    let id, n; try { id = x.id(); n = x.tabs.length; } catch (e) { continue; }
    if (before[id] !== undefined && n > before[id]) {
      throw new CliError('Safari opened a tab in an existing window instead of a new window',
        'Safari > Settings > Tabs > "Open pages in tabs instead of windows" is set to Always. Set it to "Automatically", or close the extra tab (window ' + id + ', tab ' + n + ') yourself.');
    }
  }
  throw new CliError('Safari did not open a new window', 'Check Safari is responsive (no modal dialog), then retry once.');
}

// ---------------------------------------------------------------- page-side functions (serialized with toString)

function pageExtract(a) {
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const abs = (u) => { try { return new URL(u, location.href).href; } catch (e) { return u; } };
  const root = a.selector ? document.querySelector(a.selector) : null;
  if (a.selector && !root) throw new Error('selector matched nothing: ' + a.selector);
  const scope = root || document;
  const max = a.max || 200;
  const out = { url: location.href, title: document.title };

  // Field recipes: {"name":"css", "price":"css@attr", "tags":"all:css", "self":"@href"}
  const getField = (el, recipe) => {
    let all = false; let r = recipe;
    if (r.startsWith('all:')) { all = true; r = r.slice(4); }
    const at = r.lastIndexOf('@');
    const css = at >= 0 ? r.slice(0, at).trim() : r.trim();
    const attr = at >= 0 ? r.slice(at + 1).trim() : null;
    const val = (node) => {
      if (!node) return null;
      if (!attr) return clean(node.innerText || node.textContent);
      const v = node.getAttribute(attr);
      return v == null ? null : (attr === 'href' || attr === 'src' ? abs(v) : v);
    };
    if (all) return Array.from(css ? el.querySelectorAll(css) : [el]).map(val);
    return val(css ? el.querySelector(css) : el);
  };
  if (a.items) {
    const fields = a.fields || {};
    out.items = Array.from(scope.querySelectorAll(a.items)).slice(0, max).map((el) => {
      if (!Object.keys(fields).length) return clean(el.innerText);
      const o = {}; for (const k of Object.keys(fields)) o[k] = getField(el, fields[k]); return o;
    });
    out.count = scope.querySelectorAll(a.items).length;
    return out;
  }
  if (a.fields) { out.fields = {}; for (const k of Object.keys(a.fields)) out.fields[k] = getField(scope === document ? document.documentElement : scope, a.fields[k]); return out; }

  const want = new Set(String(a.mode || 'summary').split(','));
  const all = want.has('all');
  const meta = {};
  document.querySelectorAll('meta[name],meta[property]').forEach((m) => { meta[m.getAttribute('name') || m.getAttribute('property')] = m.getAttribute('content'); });
  const jsonld = [];
  document.querySelectorAll('script[type="application/ld+json"]').forEach((s) => { try { jsonld.push(JSON.parse(s.textContent)); } catch (e) { jsonld.push({ unparsed: s.textContent.slice(0, 500) }); } });
  const headings = Array.from(scope.querySelectorAll('h1,h2,h3')).slice(0, max).map((h) => ({ level: +h.tagName[1], text: clean(h.innerText) })).filter((h) => h.text);
  const mainText = () => clean((root || document.querySelector('main,article,[role=main]') || document.body).innerText);

  if (want.has('summary') || all) {
    const txt = mainText();
    out.summary = {
      lang: document.documentElement.lang || null, description: meta.description || meta['og:description'] || null,
      canonical: (document.querySelector('link[rel=canonical]') || {}).href || null,
      og: Object.fromEntries(Object.entries(meta).filter(([k]) => k.startsWith('og:') || k.startsWith('twitter:'))),
      headings: headings.slice(0, 40), jsonldTypes: jsonld.map((j) => j['@type'] || (j['@graph'] ? 'graph' : null)).filter(Boolean),
      counts: { links: scope.querySelectorAll('a[href]').length, images: scope.querySelectorAll('img').length, forms: scope.querySelectorAll('form').length, tables: scope.querySelectorAll('table').length, iframes: document.querySelectorAll('iframe').length },
      textLength: txt.length, textPreview: txt.slice(0, 1200),
    };
  }
  if (want.has('text') || all) { const t = mainText(); out.text = t.slice(0, a.maxChars || 20000); out.textTruncated = t.length > (a.maxChars || 20000); out.textLength = t.length; }
  if (want.has('headings') || all) out.headings = headings;
  if (want.has('meta') || all) {
    out.meta = meta;
    out.linkTags = Array.from(document.querySelectorAll('link[rel]')).map((l) => ({ rel: l.rel, href: l.href, type: l.type || undefined })).slice(0, 60);
  }
  if (want.has('jsonld') || all) out.jsonld = jsonld;
  if (want.has('links') || all) {
    const seen = new Set();
    out.links = Array.from(scope.querySelectorAll('a[href]')).map((l) => ({ text: clean(l.innerText || l.getAttribute('aria-label') || l.title).slice(0, 160), href: l.href }))
      .filter((l) => l.href && !l.href.startsWith('javascript:') && !seen.has(l.href) && seen.add(l.href)).slice(0, max);
  }
  if (want.has('images') || all) {
    out.images = Array.from(scope.querySelectorAll('img')).slice(0, max).map((i) => ({ src: i.currentSrc || i.src, alt: i.alt || '', width: i.naturalWidth, height: i.naturalHeight }));
  }
  if (want.has('tables') || all) {
    // Expand rowspan/colspan into a grid, take leading all-<th> rows as (multi-level) headers,
    // drop footnote markers like [14] / [a] / [note 1] unless keepRefs.
    const cellText = (c) => {
      const n = c.cloneNode(true);
      if (!a.keepRefs) n.querySelectorAll('sup.reference, sup.noprint, .sortkey, .mw-ref, style, script').forEach((x) => x.remove());
      let t = clean(n.innerText || n.textContent);
      if (!a.keepRefs) t = t.replace(/\[(?:\d+|[a-z]|note \d+|citation needed|nb \d+)\]/gi, '').trim();
      return t;
    };
    const grid = (tb) => {
      const g = []; const isTh = [];
      Array.from(tb.rows).forEach((r, ri) => {
        g[ri] = g[ri] || []; isTh[ri] = Array.from(r.cells).every((c) => c.tagName === 'TH');
        let ci = 0;
        for (const c of r.cells) {
          while (g[ri][ci] !== undefined) ci++;
          const txt = cellText(c); const rs = Math.min(+c.rowSpan || 1, 500), cs = Math.min(+c.colSpan || 1, 50);
          for (let y = 0; y < rs; y++) for (let x = 0; x < cs; x++) { (g[ri + y] = g[ri + y] || [])[ci + x] = txt; }
          ci += cs;
        }
      });
      return { g: g.map((row) => Array.from(row, (v) => (v === undefined ? '' : v))), isTh };
    };
    out.tables = Array.from(scope.querySelectorAll('table')).slice(0, 30).map((tb, i) => {
      const { g, isTh } = grid(tb);
      let h = 0; while (h < g.length && isTh[h] && h < 4) h++;
      if (h === 0 && tb.tHead) h = tb.tHead.rows.length;
      const width = g.reduce((m, r) => Math.max(m, r.length), 0);
      const headers = h ? Array.from({ length: width }, (_, c) => {
        const parts = []; for (let y = 0; y < h; y++) { const v = (g[y] || [])[c] || ''; if (v && parts[parts.length - 1] !== v) parts.push(v); }
        return parts.join(' / ') || 'col' + (c + 1);
      }) : null;
      const rows = g.slice(h).filter((r, k) => !isTh[h + k] || r.some((v, c) => !headers || v !== headers[c]));
      return { index: i + 1, caption: tb.caption ? clean(tb.caption.innerText) : null, className: tb.className || null, headers, rows: rows.slice(0, a.max || 200), rowCount: rows.length, columns: width };
    });
  }
  if (want.has('forms') || all) {
    out.forms = Array.from(scope.querySelectorAll('form')).slice(0, 30).map((f) => ({
      action: f.action, method: (f.method || 'get').toUpperCase(), id: f.id || null,
      fields: Array.from(f.elements).filter((e) => e.name || e.id).slice(0, 80).map((e) => {
        const lab = (e.id && document.querySelector('label[for="' + CSS.escape(e.id) + '"]')) || e.closest('label');
        return { tag: e.tagName.toLowerCase(), type: e.type || null, name: e.name || null, id: e.id || null, label: lab ? clean(lab.innerText).slice(0, 120) : (e.getAttribute('aria-label') || e.placeholder || null), required: !!e.required,
          options: e.tagName === 'SELECT' ? Array.from(e.options).slice(0, 50).map((o) => ({ value: o.value, text: clean(o.text) })) : undefined };
      }),
    }));
  }
  return out;
}

function pageEndpoints(a) {
  const origin = location.origin;
  const nav = performance.getEntriesByType('navigation')[0];
  const entries = performance.getEntriesByType('resource');
  const staticExt = /\.(png|jpe?g|gif|webp|avif|svg|ico|css|woff2?|ttf|otf|mp4|webm|mp3|m4a|wasm|map)(\?|$)/i;
  const scriptExt = /\.m?js(\?|$)/i;
  const groups = {};
  for (const e of entries) {
    const dataLike = e.initiatorType === 'fetch' || e.initiatorType === 'xmlhttprequest' || e.initiatorType === 'beacon' ||
      /\/(api|graphql|gql|v\d+|rest|ajax|rpc|_next\/data|wp-json|search|query)\b/i.test(e.name) || /\.json(\?|$)/i.test(e.name);
    if (!a.all && (!dataLike || staticExt.test(e.name) || (scriptExt.test(e.name) && e.initiatorType === 'script'))) continue;
    let u; try { u = new URL(e.name); } catch (err) { continue; }
    if (a.host && !u.host.includes(a.host)) continue;
    const k = u.origin + u.pathname;
    const g = groups[k] || (groups[k] = { endpoint: k, host: u.host, path: u.pathname, sameOrigin: u.origin === origin, initiator: e.initiatorType, calls: 0, queryKeys: [], exampleUrl: e.name, graphql: /graphql|gql/i.test(u.pathname), avgMs: 0, lastTransferBytes: 0 });
    g.calls++; g.avgMs += e.duration; g.lastTransferBytes = e.transferSize || 0;
    for (const qk of u.searchParams.keys()) if (!g.queryKeys.includes(qk)) g.queryKeys.push(qk);
  }
  const list = Object.values(groups).map((g) => Object.assign(g, { avgMs: Math.round(g.avgMs / g.calls) }))
    .sort((x, y) => (y.sameOrigin - x.sameOrigin) || (y.calls - x.calls));
  const hooked = Array.isArray(window.__mbcNet) ? window.__mbcNet.length : null;
  return { page: location.href, documentType: nav ? nav.type : null, resourceEntries: entries.length, endpoints: list.slice(0, a.max || 150), hookedRequests: hooked,
    note: entries.length >= 250 ? 'Resource buffer may be full (250 entries); older requests can be missing. Install net-hook to record new ones.' : undefined };
}

// Records fetch + XHR made after it is installed (full-page navigation removes it; SPA navigation keeps it).
function pageNetHook(a) {
  if (window.__mbcNetInstalled) return { installed: true, already: true, recorded: window.__mbcNet.length };
  const LOG = window.__mbcNet = window.__mbcNet || [];
  const MAX = a.maxEntries || 400; const BODY = a.maxBody || 50000;
  const push = (e) => { LOG.push(e); if (LOG.length > MAX) LOG.shift(); };
  const absu = (u) => { try { return new URL(u, location.href).href; } catch (e) { return String(u); } };
  const bodyText = (b) => {
    if (b == null) return null;
    if (typeof b === 'string') return b.slice(0, BODY);
    if (b instanceof URLSearchParams) return b.toString().slice(0, BODY);
    if (typeof FormData !== 'undefined' && b instanceof FormData) { const o = {}; b.forEach((v, k) => { o[k] = typeof v === 'string' ? v : '[file ' + (v.name || '') + ']'; }); return JSON.stringify(o).slice(0, BODY); }
    return '[' + (b.constructor ? b.constructor.name : typeof b) + ']';
  };
  const hdrs = (h) => { const o = {}; if (!h) return o; try { new Headers(h).forEach((v, k) => { o[k] = v; }); } catch (e) { } return o; };
  const textual = (ct) => /json|text|xml|graphql|javascript|x-www-form-urlencoded/i.test(ct || '');
  const of = window.fetch;
  window.fetch = function (input, init) {
    const t0 = performance.now(); const started = new Date().toISOString();
    const req = input instanceof Request ? input : null;
    const e = { via: 'fetch', started, method: ((init && init.method) || (req && req.method) || 'GET').toUpperCase(), url: absu(req ? req.url : input),
      requestHeaders: Object.assign(hdrs(req && req.headers), hdrs(init && init.headers)), requestBody: bodyText(init && init.body) };
    const p = of.apply(this, arguments);
    p.then((r) => {
      e.status = r.status; e.statusText = r.statusText; e.responseHeaders = hdrs(r.headers); e.ms = Math.round(performance.now() - t0);
      const ct = r.headers.get('content-type') || '';
      e.mimeType = ct;
      if (textual(ct)) r.clone().text().then((t) => { e.responseBody = t.slice(0, BODY); e.responseTruncated = t.length > BODY; e.responseSize = t.length; }, () => { });
      push(e);
    }, (err) => { e.error = String(err); e.ms = Math.round(performance.now() - t0); push(e); });
    return p;
  };
  const XO = XMLHttpRequest.prototype.open, XS = XMLHttpRequest.prototype.send, XH = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.open = function (m, u) { this.__mbc = { via: 'xhr', method: String(m).toUpperCase(), url: absu(u), requestHeaders: {} }; return XO.apply(this, arguments); };
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) { if (this.__mbc) this.__mbc.requestHeaders[k.toLowerCase()] = v; return XH.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function (b) {
    const e = this.__mbc; const xhr = this;
    if (e) {
      e.started = new Date().toISOString(); e.requestBody = bodyText(b); const t0 = performance.now();
      xhr.addEventListener('loadend', () => {
        e.status = xhr.status; e.statusText = xhr.statusText; e.ms = Math.round(performance.now() - t0);
        const rh = {}; (xhr.getAllResponseHeaders() || '').trim().split(/[\r\n]+/).forEach((l) => { const i = l.indexOf(':'); if (i > 0) rh[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); });
        e.responseHeaders = rh; e.mimeType = rh['content-type'] || '';
        try { if ((xhr.responseType === '' || xhr.responseType === 'text') && textual(e.mimeType)) { const t = xhr.responseText; e.responseBody = t.slice(0, BODY); e.responseTruncated = t.length > BODY; e.responseSize = t.length; } } catch (err) { }
        push(e);
      });
    }
    return XS.apply(this, arguments);
  };
  window.__mbcNetInstalled = true;
  return { installed: true, already: false, page: location.href };
}

function pageNetDump(a) {
  const log = window.__mbcNet || [];
  const re = a.secretHeaders ? new RegExp(a.secretHeaders, 'i') : null;
  const red = (h) => { const o = {}; for (const k in (h || {})) o[k] = re && re.test(k) ? '[redacted]' : h[k]; return o; };
  let list = log.filter((e) => (!a.host || e.url.includes(a.host)) && (!a.contains || e.url.includes(a.contains)) && (!a.method || e.method === a.method.toUpperCase()) &&
    (!a.jsonOnly || /json|graphql/i.test(e.mimeType || '')));
  list = list.map((e) => Object.assign({}, e, { requestHeaders: red(e.requestHeaders), responseHeaders: red(e.responseHeaders) }));
  if (a.clear) window.__mbcNet = [];
  const res = { page: location.href, title: document.title, installed: !!window.__mbcNetInstalled, total: log.length, matched: list.length, entries: list };
  if (a.withHtml) res.html = document.documentElement.outerHTML.slice(0, 3000000);
  return res;
}

function pageFetch(a) {
  // Cookies go to the page's own site by default. Public cross-origin APIs (Algolia, CDNs) reply with
  // Access-Control-Allow-Origin: * and reject credentialed requests, so only "include" on request.
  const init = { method: (a.method || 'GET').toUpperCase(), credentials: a.credentials || 'same-origin', headers: Object.assign({}, a.headers || {}) };
  if (a.json !== undefined && a.json !== null) { init.body = JSON.stringify(a.json); if (!Object.keys(init.headers).some((k) => k.toLowerCase() === 'content-type')) init.headers['content-type'] = 'application/json'; }
  else if (a.body != null) init.body = a.body;
  const t0 = performance.now();
  return fetch(a.url, init).then((r) => r.text().then((t) => {
    const headers = {}; r.headers.forEach((v, k) => { headers[k] = v; });
    const ct = headers['content-type'] || '';
    let parsed; if (/json/i.test(ct)) { try { parsed = JSON.parse(t); } catch (e) { } }
    return { url: r.url, redirected: r.redirected, status: r.status, ok: r.ok, ms: Math.round(performance.now() - t0), headers, contentType: ct, size: t.length, text: t };
  }));
}

function pageAct(a) {
  let el = document.querySelector(a.selector);
  if (!el) throw new Error('selector matched nothing: ' + a.selector);
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const desc = { tag: el.tagName.toLowerCase(), text: (el.innerText || el.value || '').trim().slice(0, 120) };
  if (a.action === 'click') {
    if (a.allowDialogs) { window.confirm = () => true; window.alert = () => { }; }
    el.click();
    return Object.assign(desc, { clicked: true, note: 'synthetic click (isTrusted=false); some sites ignore it' });
  }
  if (a.action === 'fill') {
    // Typeahead widgets (Wikipedia, Algolia, many SPAs) swap in a new input on focus/click:
    // focus first, wait a beat, then fill whatever now matches and is visible.
    return (async () => {
    el.focus(); try { el.click(); } catch (e) { }
    await new Promise((r) => setTimeout(r, 250));
    const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(n).visibility !== 'hidden'; };
    const cands = Array.from(document.querySelectorAll(a.selector)).filter(vis);
    const ae = document.activeElement;
    const typable = (n) => n && (n.isContentEditable || (/^(INPUT|TEXTAREA)$/.test(n.tagName) && !/^(checkbox|radio|submit|button|file|hidden)$/i.test(n.type || '')));
    let swapped = false;
    if (ae && ae !== el && typable(ae) && typable(el)) { el = ae; swapped = true; }   // focus moved into a replacement field
    else if (ae && ae.matches && ae.matches(a.selector)) el = ae;
    else if (cands.length) el = cands[cands.length - 1];
    desc.swappedInput = swapped || undefined;
    el.focus();
    if (el.isContentEditable) { el.textContent = a.value; el.dispatchEvent(new InputEvent('input', { bubbles: true })); }
    else {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;   // native setter so React/Vue state updates (D2)
      if (el.type === 'checkbox' || el.type === 'radio') { el.checked = !!a.value && a.value !== 'false'; }
      else setter.call(el, a.value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (!a.keepFocus) el.blur();
    return Object.assign(desc, { filled: true, value: el.type === 'password' ? '[hidden]' : (el.value !== undefined ? el.value : el.textContent) });
    })();
  }
  if (a.action === 'rect') {
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height, docX: r.left + scrollX, docY: r.top + scrollY };
  }
  throw new Error('unknown action ' + a.action);
}

// ---------------------------------------------------------------- screenshots

function loadRep(path) {
  const data = $.NSData.dataWithContentsOfFile(path);
  if (data.isNil()) throw new CliError('cannot read image ' + path);
  const rep = $.NSBitmapImageRep.imageRepWithData(data);
  rep.size = $.NSMakeSize(rep.pixelsWide, rep.pixelsHigh);  // work in pixels, ignore 144-dpi metadata
  return rep;
}

// pieces: [{rep, sx, sy, w, h, dx, dy}] in top-left pixel coordinates.
function compose(W, H, pieces, outPath, format, bg) {
  let canvas = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
    $(), W, H, 8, 4, true, false, 'NSCalibratedRGBColorSpace', 0, 0);
  if (canvas.isNil()) throw new CliError(`could not allocate a ${W}x${H} image`, 'Lower --max-height or use --scale 1.');
  // Tag the canvas as sRGB so drawing converts the Display-P3 captures to the page's own (CSS) colours.
  canvas = canvas.bitmapImageRepByRetaggingWithColorSpace($.NSColorSpace.sRGBColorSpace);
  canvas.size = $.NSMakeSize(W, H);
  const ctx = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(canvas);
  $.NSGraphicsContext.saveGraphicsState;
  $.NSGraphicsContext.setCurrentContext(ctx);
  ctx.setImageInterpolation(3); // high, used when scaling
  // paint the page background first: the window's rounded bottom corners are transparent in captures
  const c = bg || [255, 255, 255];
  $.NSColor.colorWithCalibratedRedGreenBlueAlpha(c[0] / 255, c[1] / 255, c[2] / 255, 1).setFill;
  $.NSRectFill($.NSMakeRect(0, 0, W, H));
  for (const p of pieces) {
    const SH = p.rep.pixelsHigh;
    const dw = p.dw || p.w, dh = p.dh || p.h;
    p.rep.drawInRectFromRectOperationFractionRespectFlippedHints(
      $.NSMakeRect(p.dx, H - p.dy - dh, dw, dh), $.NSMakeRect(p.sx, SH - p.sy - p.h, p.w, p.h), 2, 1.0, false, $());
  }
  ctx.flushGraphics;
  $.NSGraphicsContext.restoreGraphicsState;
  // Rounded window corners leave transparent/odd pixels at the very bottom-left/right of the last tile.
  // Fill each affected row from the first clean pixel inward (the page's own colour at that row).
  for (const p of pieces) {
    if (!p.corners) continue;
    const k = (p.dh || p.h) / p.h;
    const rows = Math.min(Math.round(p.corners.rows * k), p.dh || p.h), r = Math.min(Math.round(p.corners.r * k) + 2, Math.floor(W / 4));
    const y1 = p.dy + (p.dh || p.h);
    for (let y = y1 - rows; y < y1; y++) {
      const left = canvas.colorAtXY(r, y), right = canvas.colorAtXY(W - 1 - r, y);
      for (let x = 0; x < r; x++) { canvas.setColorAtXY(left, x, y); canvas.setColorAtXY(right, W - 1 - x, y); }
    }
  }
  const jpeg = format === 'jpg' || format === 'jpeg';
  const props = jpeg ? $.NSDictionary.dictionaryWithObjectForKey($.NSNumber.numberWithDouble(0.85), $.NSImageCompressionFactor) : $.NSDictionary.dictionary;
  const data = canvas.representationUsingTypeProperties(jpeg ? 3 : 4, props);
  if (!data.writeToFileAtomically(outPath, true)) throw new CliError('cannot write ' + outPath);
}

function screenLocked() {
  try { return /CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(sh('/usr/sbin/ioreg -n Root -d1 -a')); } catch (e) { return false; }
}

function captureWindow(windowId, file) {
  if (screenLocked()) throw new CliError('the Mac screen is locked: captures would be black', 'Ask the user to unlock the Mac (and keep it awake: caffeinate -d), then take the screenshot again.');
  try { sh(`/usr/sbin/screencapture -x -o -l ${windowId} ${q(file)}`); }
  catch (e) {
    throw new CliError('could not capture the Safari window: ' + e.message,
      'The window must be on the current Space and not minimized, and the app running this command needs Screen Recording permission ' +
      '(System Settings > Privacy & Security > Screen & System Audio Recording). If the window is on another Space, rerun with --bring ' +
      '(moves the tab, unreloaded, into a new window on this Space).');
  }
}

// A window on another Space (or minimized) cannot be captured. Move the tab, with its live state, into a
// new window: new windows open on the current Space. Returns the new target.
function bringToCurrentSpace(w, t) {
  if (w.miniaturized()) { w.miniaturized = false; delay(0.6); }
  const srcId = w.id(), idx = t.index(), url = t.url();
  const { windowId: nid } = makeOwnWindow();          // a window we just created, by id (never "front window")
  sh(`osascript -e ${q(`tell application "Safari"
    set w2 to first window whose id is ${nid}
    set blank to tab 1 of w2
    move tab ${idx} of (first window whose id is ${srcId}) to end of tabs of w2
    delay 0.3
    close blank
    set current tab of w2 to tab 1 of w2
  end tell`)}`);
  const nw = Safari.windows.byId(nid);
  if (nw.tabs[0].url() !== url) throw new CliError('moving the tab to this Space did not work as expected', 'Open the page with `open <url> --new-window` instead.');
  if (ownedWindows().includes(srcId)) forgetWindow(srcId);
  return { w: nw, t: nw.tabs[0], windowId: nid, tab: 1 };
}

function capturable(windowId) {
  const f = $.NSTemporaryDirectory().js + 'mbc-probe-' + windowId + '.png';
  try { sh(`/usr/sbin/screencapture -x -o -l ${windowId} ${q(f)}; rm -f ${q(f)}`); return true; } catch (e) { return false; }
}

function screenshot(opts) {
  const mode = opts.mode && opts.mode !== true ? opts.mode : (opts.selector ? 'element' : 'viewport');
  const format = (opts.format && opts.format !== true ? opts.format : (opts.out && /\.jpe?g$/i.test(opts.out) ? 'jpg' : 'png')).toLowerCase();
  const out = absPath(opts.out && opts.out !== true ? opts.out : `safari-${mode}-${stamp()}.${format === 'jpg' ? 'jpg' : 'png'}`);
  sh('mkdir -p ' + q(out.replace(/\/[^/]*$/, '')));

  if (mode === 'screen') {
    if (opts.activate !== 'false') { Safari.activate(); delay(0.6); }
    sh(`/usr/sbin/screencapture -x ${opts.display ? '-D ' + Number(opts.display) + ' ' : ''}-t ${format === 'jpg' ? 'jpg' : 'png'} ${q(out)}`);
    const r = loadRep(out);
    return { ok: true, mode, path: out, width: r.pixelsWide, height: r.pixelsHigh, note: 'Whole display, everything visible on it.' };
  }

  let { w, t, windowId, tab } = resolveTarget(opts);
  let moved;
  if (!capturable(windowId)) {
    // Moving a tab out of the user's own multi-tab window is intrusive: only do it when asked (--bring)
    // or when this tool opened the window itself.
    if (opts.bring || ownedWindows().includes(windowId)) {
      const from = windowId;
      ({ w, t, windowId, tab } = bringToCurrentSpace(w, t));
      moved = { from, to: windowId, note: 'The tab now lives in this new window (same page, not reloaded). Use --window ' + windowId + ' from now on.' };
      delay(0.5);
    } else {
      captureWindow(windowId, '/dev/null');    // throws with the hint
    }
  }
  if (w.currentTab().index() !== tab) { w.currentTab = t; delay(0.4); }   // only the visible tab is drawn
  const R = (o) => (moved ? Object.assign(o, { movedWindow: moved }) : o);
  const tmp = $.NSTemporaryDirectory().js + 'mbc-' + stamp() + '-' + Math.floor(Math.random() * 1e6);
  sh('mkdir -p ' + q(tmp));
  let restoreApp = null;
  try {
    if (mode === 'window') {
      captureWindow(windowId, out);
      const r = loadRep(out);
      return R({ ok: true, mode, path: out, width: r.pixelsWide, height: r.pixelsHigh, windowId, tab, url: t.url() });
    }
    const geo = pageCall(t, () => ({ iw: innerWidth, ih: innerHeight, oh: outerHeight, ow: outerWidth, dpr: devicePixelRatio, sx: scrollX, sy: scrollY,
      sh: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0),
      bg: (() => { for (const el of [document.body, document.documentElement]) { if (!el) continue; const m = getComputedStyle(el).backgroundColor.match(/[\d.]+/g); if (m && (m.length < 4 || +m[3] > 0)) return m.slice(0, 3).map(Number); } return [255, 255, 255]; })() }), null, 15);
    const bounds = w.bounds();
    const firstFile = tmp + '/t0.png';
    captureWindow(windowId, firstFile);
    let rep = loadRep(firstFile);
    const scale = rep.pixelsWide / bounds.width;               // image pixels per CSS px
    const top = Math.round((geo.oh - geo.ih) * scale);         // toolbar height; the web view sits at the bottom
    const vw = Math.min(Math.round(geo.iw * scale), rep.pixelsWide), vh = Math.min(Math.round(geo.ih * scale), rep.pixelsHigh - top);
    const outScale = opts.scale && opts.scale !== true ? Number(opts.scale) / scale : 1;   // --scale 1 = CSS px, 2 = retina

    if (mode === 'viewport') {
      const W = Math.round(vw * outScale), H = Math.round(vh * outScale);
      compose(W, H, [{ rep, sx: 0, sy: top, w: vw, h: vh, dx: 0, dy: 0, dw: W, dh: H }], out, format, geo.bg);
      return R({ ok: true, mode, path: out, width: W, height: H, windowId, tab, url: t.url(), scroll: { x: geo.sx, y: geo.sy } });
    }

    if (mode === 'element') {
      if (!opts.selector || opts.selector === true) throw new CliError('element mode needs --selector');
      const r = pageCall(t, pageAct, { action: 'rect', selector: opts.selector }, 15);
      delay(0.35);
      if (r.height <= geo.ih && r.width <= geo.iw) {
        captureWindow(windowId, firstFile); rep = loadRep(firstFile);
        const pad = num(opts.padding, 0);
        const x = Math.max(0, Math.round((r.x - pad) * scale)), y = Math.max(0, Math.round((r.y - pad) * scale));
        const cw = Math.min(vw - x, Math.round((r.width + 2 * pad) * scale)), ch = Math.min(vh - y, Math.round((r.height + 2 * pad) * scale));
        const W = Math.round(cw * outScale), H = Math.round(ch * outScale);
        compose(W, H, [{ rep, sx: x, sy: top + y, w: cw, h: ch, dx: 0, dy: 0, dw: W, dh: H }], out, format, geo.bg);
        return R({ ok: true, mode, path: out, width: W, height: H, selector: opts.selector, windowId, tab, url: t.url() });
      }
      // taller than the viewport: stitch the full page, then cut the element out of it
      const full = screenshot(Object.assign({}, opts, { mode: 'fullpage', selector: undefined, out: tmp + '/full.png', format: 'png', scale: undefined, window: windowId, tab, match: undefined }));
      const frep = loadRep(full.path);
      const k = frep.pixelsWide / geo.iw;
      const x = Math.max(0, Math.round(r.docX * k)), y = Math.max(0, Math.round(r.docY * k));
      const cw = Math.min(frep.pixelsWide - x, Math.round(r.width * k)), ch = Math.min(frep.pixelsHigh - y, Math.round(r.height * k));
      const os = opts.scale && opts.scale !== true ? Number(opts.scale) / k : 1;
      const W = Math.round(cw * os), H = Math.round(ch * os);
      compose(W, H, [{ rep: frep, sx: x, sy: y, w: cw, h: ch, dx: 0, dy: 0, dw: W, dh: H }], out, format, geo.bg);
      return R({ ok: true, mode, path: out, width: W, height: H, selector: opts.selector, stitched: true, windowId, tab, url: t.url() });
    }

    if (mode !== 'fullpage') throw new CliError('unknown --mode ' + mode, 'Use viewport, fullpage, element, window or screen.');

    // Safari stops rendering updates (lazy loading, IntersectionObserver, rAF) for windows hidden behind
    // other apps. Bring this window forward for the capture and hand focus back afterwards.
    if (!opts['no-activate']) {
      const prev = $.NSWorkspace.sharedWorkspace.frontmostApplication;
      const prevId = prev.isNil() ? '' : prev.bundleIdentifier.js;
      if (prevId !== 'com.apple.Safari') restoreApp = prev;
      try { w.index = 1; } catch (e) { }
      Safari.activate(); delay(0.5);
    }

    // ---- full page: optional lazy-load pass, then scroll -> capture -> stitch
    const maxH = num(opts['max-height'], opts.scale && Number(opts.scale) <= 1 ? 40000 : 20000);   // memory ~ height x width x 4
    let scroller = opts.scroller && opts.scroller !== true ? opts.scroller : null;
    if (!scroller && !opts['no-auto-scroller']) {
      // App-style pages keep the window fixed and scroll an inner element: find the biggest one.
      const found = pageCall(t, () => {
        const docH = Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
        if (docH > innerHeight * 1.2) return null;                       // the window itself scrolls
        let best = null, bestArea = 0;
        for (const el of document.querySelectorAll('body *')) {
          if (el.scrollHeight <= el.clientHeight * 1.3 || el.clientHeight < innerHeight * 0.4) continue;
          const oy = getComputedStyle(el).overflowY;
          if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') continue;
          const r = el.getBoundingClientRect(); const area = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
          if (area > bestArea) { best = el; bestArea = area; }
        }
        if (!best || bestArea < innerWidth * innerHeight * 0.35) return null;
        best.setAttribute('data-mbc-scroller', '1');
        return '[data-mbc-scroller]';
      }, null, 15);
      if (found) scroller = found;
    }
    const prep = pageCall(t, (a) => {
      const el = a.scroller ? document.querySelector(a.scroller) : null;
      if (a.scroller && !el) throw new Error('--scroller matched nothing: ' + a.scroller);
      window.__mbcShot = { el: a.scroller, sx: el ? el.scrollLeft : scrollX, sy: el ? el.scrollTop : scrollY, hidden: [] };
      const st = document.createElement('style'); st.id = '__mbc_shot_style';
      st.textContent = (a.scroller ? '' : 'html{overflow:hidden!important}') + 'html,body{scroll-behavior:auto!important} *{scrollbar-width:none!important} *::-webkit-scrollbar{display:none!important} *,*::before,*::after{transition-duration:0s!important;animation-play-state:paused!important;caret-color:transparent!important}';
      document.head.appendChild(st);
      const H = () => el ? el.scrollHeight : Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
      const view = el ? el.clientHeight : innerHeight;
      const go = (y) => el ? (el.scrollTop = y) : window.scrollTo(0, y);
      go(0);
      return { total: H(), view };
    }, { scroller }, 30);
    // Lazy-load pass, paced from here (not with in-page timers, which Safari throttles in background windows).
    if (opts.lazy !== 'false' && !opts['no-lazy']) {
      const lazyStep = (a) => {
        const el = a.scroller ? document.querySelector(a.scroller) : null;
        if (el) el.scrollTop = a.y; else window.scrollTo(0, a.y);
        return el ? el.scrollHeight : Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
      };
      let h = prep.total;
      for (let y = 0, n = 0; y < Math.min(h, maxH) && n < 300; y += Math.round(prep.view * 0.8), n++) {
        h = pageCall(t, lazyStep, { scroller, y }, 15);
        delay(num(opts['lazy-ms'], 180) / 1000);
      }
      prep.total = pageCall(t, lazyStep, { scroller, y: 0 }, 15);
      delay(0.5);
    }

    // when scrolling an inner element, capture only that element's box
    let box = { x: 0, y: 0, w: geo.iw, h: geo.ih };
    if (scroller) { const r = pageCall(t, pageAct, { action: 'rect', selector: scroller }, 15); box = { x: r.x, y: r.y, w: r.width, h: Math.min(r.height, geo.ih - r.y) }; }
    const total = Math.min(prep.total, maxH);
    const view = Math.min(prep.view, box.h);
    const pieces = []; const reps = [];
    let covered = 0; let i = 0;
    const W = Math.round(box.w * scale);
    while (covered < total && i < 400) {
      const M = 3, MB = 30;                             // css px trimmed at tile top (toolbar hairline) / bottom (rounded window corners, ~26px on macOS 26+)
      const want = i === 0 ? 0 : Math.max(0, covered - M);
      const at = pageCall(t, (a) => {
        const el = a.scroller ? document.querySelector(a.scroller) : null;
        if (el) el.scrollTop = a.y; else window.scrollTo(0, a.y);
        if (a.hideFixed && a.i === 1) {      // keep sticky headers in the first tile only
          document.querySelectorAll('body *').forEach((n) => {
            const p = getComputedStyle(n).position;
            if ((p === 'fixed' || p === 'sticky') && n.offsetParent !== undefined) { window.__mbcShot.hidden.push([n, n.style.visibility]); n.style.visibility = 'hidden'; }
          });
        }
        // two frames when the window is painting; occluded/background windows pause rAF, so a timer backs it up
        return new Promise((r) => { let done = false; const fin = () => { if (!done) { done = true; r(el ? el.scrollTop : scrollY); } };
          requestAnimationFrame(() => requestAnimationFrame(fin)); setTimeout(fin, 120); });
      }, { y: want, i, scroller, hideFixed: !opts['keep-fixed'] }, 30);
      delay(num(opts['tile-delay'], 0.35));
      const f = `${tmp}/tile${i}.png`;
      captureWindow(windowId, f);
      const r = loadRep(f); reps.push(r);
      const skip = Math.max(0, covered - at);           // where `covered` sits inside this tile
      const atEnd = at < want - 1 || at + view >= prep.total - 1; // could not scroll further (scroll positions can be fractional on Retina)
      const take = Math.min(view - skip - (atEnd ? 0 : MB), total - covered);
      if (take <= 0) break;
      const piece = { rep: r, sx: Math.round(box.x * scale), sy: top + Math.round((box.y + skip) * scale), w: W, h: Math.round(take * scale), dx: 0, dy: Math.round(covered * scale) };
      // the last tile reaches the window's rounded bottom corners: remember which output rows to patch
      if (atEnd && box.y + box.h >= geo.ih - 1) { const tileBottom = skip + take; if (tileBottom > view - MB) piece.corners = { rows: Math.round((tileBottom - (view - MB)) * scale), r: Math.round(MB * scale) }; }
      pieces.push(piece);
      covered += take; i++;
    }
    pageCall(t, () => {
      const s = window.__mbcShot || { hidden: [] };
      s.hidden.forEach(([n, v]) => { n.style.visibility = v; });
      const st = document.getElementById('__mbc_shot_style'); if (st) st.remove();
      const el = s.el ? document.querySelector(s.el) : null;
      if (el) { el.scrollLeft = s.sx; el.scrollTop = s.sy; } else window.scrollTo(s.sx || 0, s.sy || 0);
      const m = document.querySelector('[data-mbc-scroller]'); if (m) m.removeAttribute('data-mbc-scroller');
      delete window.__mbcShot; return true;
    }, null, 15);
    const Hpx = pieces.reduce((m, p) => Math.max(m, p.dy + p.h), 0);
    let fw = W, fh = Hpx;
    if (outScale !== 1) { fw = Math.round(W * outScale); fh = Math.round(Hpx * outScale); pieces.forEach((p) => { p.dw = Math.round(p.w * outScale); p.dh = Math.round(p.h * outScale); p.dx = Math.round(p.dx * outScale); p.dy = Math.round(p.dy * outScale); }); }
    compose(fw, fh, pieces, out, format, geo.bg);
    return R({ ok: true, mode, path: out, width: fw, height: fh, tiles: pieces.length, scroller: scroller ? (scroller === '[data-mbc-scroller]' ? 'auto-detected inner scroller' : scroller) : 'window', pageHeight: prep.total, truncated: prep.total > maxH ? `page is ${prep.total}px tall; captured the first ${maxH}px (raise --max-height, or use --scale 1 which allows 40000)` : undefined, windowId, tab, url: t.url() });
  } finally {
    if (restoreApp) { try { restoreApp.activateWithOptions(0); } catch (e) { } }
    if (!opts['keep-tiles']) sh('rm -rf ' + q(tmp));
  }
}


// Group recorded requests by method + origin + path: how often, which params vary, statuses, a response sample.
function summarize(entries) {
  const g = {};
  for (const e of entries || []) {
    const u = e.url || ''; const base = u.split('#')[0].split('?')[0];
    const k = e.method + ' ' + base;
    const x = g[k] || (g[k] = { method: e.method, endpoint: base, path: base.replace(/^[a-z]+:\/\/[^/]+/i, '') || '/', calls: 0, params: {}, statuses: [], contentType: '', requestBodySample: null, responseSample: null, lastQuery: {} });
    x.calls++;
    const qy = {}; queryOf(u).forEach(({ name, value }) => { qy[name] = value; const vals = x.params[name] || (x.params[name] = []); if (!vals.includes(value) && vals.length < 6) vals.push(value); });
    x.lastQuery = qy;
    if (e.status !== undefined && !x.statuses.includes(e.status)) x.statuses.push(e.status);
    if (e.mimeType) x.contentType = e.mimeType;
    if (e.requestBody) x.requestBodySample = String(e.requestBody).slice(0, 600);
    if (e.responseBody) x.responseSample = String(e.responseBody).slice(0, 800);
  }
  return Object.values(g).sort((a, b) => b.calls - a.calls);
}


// Which request input carries what the user typed? Prefer a value that also sits in the page URL
// (search?query=monolog), in the query string or the JSON body; skip x-* client/agent params.
function guessExample(g, pageUrl, entry) {
  const pageVals = queryOf(pageUrl).map((x) => x.value).filter((x) => x && x.length > 1);
  const qs = Object.entries(g.lastQuery).filter(([k]) => !/^x-/i.test(k));
  let hit = qs.find(([, val]) => pageVals.includes(val));
  if (hit) return hit;
  let body = null; try { body = JSON.parse(entry && entry.requestBody || 'null'); } catch (e) { }
  const walk = (o) => {
    if (!o || typeof o !== 'object') return null;
    for (const [k, val] of Object.entries(o)) {
      if (typeof val === 'string' && pageVals.includes(val)) return [k, val];
      const r = walk(val); if (r) return r;
    }
    return null;
  };
  hit = walk(body);
  if (hit) return hit;
  return qs.find(([, val]) => val && !/^\d+$/.test(val)) || null;
}

// ---------------------------------------------------------------- HAR export (for `api-anything add --har`)

function toHar(dump, includeHtml) {
  const hv = (o) => Object.keys(o || {}).map((k) => ({ name: k, value: String(o[k]) }));
  const qs = queryOf;
  const now = new Date().toISOString();
  const entries = [{
    pageref: 'page_1', startedDateTime: now, time: 0,
    request: { method: 'GET', url: dump.page, httpVersion: 'HTTP/1.1', headers: [], queryString: qs(dump.page), cookies: [], headersSize: -1, bodySize: 0 },
    response: { status: 200, statusText: 'OK', httpVersion: 'HTTP/1.1', headers: [{ name: 'content-type', value: 'text/html; charset=utf-8' }], cookies: [],
      content: { size: includeHtml && dump.html ? dump.html.length : 0, mimeType: 'text/html; charset=utf-8', text: includeHtml && dump.html ? dump.html : '' }, redirectURL: '', headersSize: -1, bodySize: -1 },
    cache: {}, timings: { send: 0, wait: 0, receive: 0 },
  }];
  for (const e of dump.entries) {
    if (e.status === undefined) continue;
    const reqCt = Object.keys(e.requestHeaders || {}).find((k) => k.toLowerCase() === 'content-type');
    entries.push({
      pageref: 'page_1', startedDateTime: e.started || now, time: e.ms || 0,
      request: { method: e.method, url: e.url, httpVersion: 'HTTP/1.1', headers: hv(e.requestHeaders), queryString: qs(e.url), cookies: [], headersSize: -1, bodySize: e.requestBody ? e.requestBody.length : 0,
        postData: e.requestBody != null ? { mimeType: reqCt ? e.requestHeaders[reqCt] : 'text/plain', text: e.requestBody } : undefined },
      response: { status: e.status, statusText: e.statusText || '', httpVersion: 'HTTP/1.1', headers: hv(e.responseHeaders), cookies: [],
        content: { size: e.responseSize || 0, mimeType: e.mimeType || '', text: e.responseBody || '' }, redirectURL: '', headersSize: -1, bodySize: -1 },
      cache: {}, timings: { send: 0, wait: e.ms || 0, receive: 0 },
    });
  }
  return { log: { version: '1.2', creator: { name: 'mac-browser-control', version: '1.0' }, pages: [{ id: 'page_1', title: dump.title || dump.page, startedDateTime: now, pageTimings: {} }], entries } };
}


// --csv: tables (pick with --table n, default = the table with the most rows) or --items/--fields lists.
// --columns 'City,Country,UN 2025' keeps/orders columns by header (case-insensitive substring match);
// --numbers turns "41,913,860" / "1.2 million"-free numeric text into plain numbers.
function writeCsv(v, opts) {
  let headers, rows, source;
  if (v.items) {
    const keys = v.items.length && typeof v.items[0] === 'object' ? Object.keys(v.items[0]) : ['text'];
    headers = keys; rows = v.items.map((it) => (typeof it === 'object' ? keys.map((k) => (Array.isArray(it[k]) ? it[k].join('; ') : it[k])) : [it]));
    source = `items (${v.items.length} of ${v.count})`;
  } else if (v.tables && v.tables.length) {
    const tb = opts.table && opts.table !== true ? v.tables.find((x) => x.index === Number(opts.table)) : v.tables.slice().sort((x, y) => y.rowCount - x.rowCount)[0];
    if (!tb) throw new CliError('no table ' + opts.table, 'Run extract --mode tables to see each table index, headers and rowCount.');
    headers = tb.headers || Array.from({ length: tb.columns }, (_, i) => 'col' + (i + 1)); rows = tb.rows;
    source = `table ${tb.index} of ${v.tables.length} (${tb.rowCount} rows)`;
  } else throw new CliError('nothing to write as CSV', 'Use --mode tables or --items/--fields with --csv.');
  let idx = headers.map((_, i) => i);
  if (opts.columns && opts.columns !== true) {
    idx = String(opts.columns).split(',').map((name) => {
      const n = name.trim().toLowerCase();
      const i = headers.findIndex((h) => String(h).toLowerCase() === n);
      const j = i >= 0 ? i : headers.findIndex((h) => String(h).toLowerCase().includes(n));
      if (j < 0) throw new CliError(`no column matches "${name.trim()}"`, 'Headers are: ' + headers.join(' | '));
      return j;
    });
  }
  const names = opts.rename && opts.rename !== true ? String(opts.rename).split(',').map((x) => x.trim()) : idx.map((i) => headers[i]);
  const numify = (x) => {
    if (!opts.numbers || x == null) return x;
    const t = String(x).replace(/[\s,\u00a0\u202f]/g, '');
    return /^[-+]?\d+(\.\d+)?%?$/.test(t) ? t : x;
  };
  const esc = (x) => { const t = x == null ? '' : String(x); return /[",\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  const lines = [names.map(esc).join(',')].concat(rows.map((r) => idx.map((i) => esc(numify(r[i]))).join(',')));
  const path = writeFile(opts.csv, lines.join('\n') + '\n');
  return { csv: path, source, rows: rows.length, columns: names, sample: rows.slice(0, 3).map((r) => idx.map((i) => numify(r[i]))), url: v.url, title: v.title };
}

// ---------------------------------------------------------------- commands

function emit(obj, opts) {
  if (opts.out && opts.out !== true && obj && obj.ok !== false) {
    const path = writeFile(opts.out, JSON.stringify(obj, null, 2));
    return { ok: true, savedTo: path, bytes: JSON.stringify(obj).length, keys: Object.keys(obj) };
  }
  return obj;
}

const COMMANDS = {
  check(opts) {
    const r = { ok: true, safariRunning: Safari.running(), checks: {} };
    if (!r.safariRunning) { r.checks.safari = 'not running; commands will launch it'; return r; }
    r.windows = liveWindows().length;
    try { Safari.windows.length; r.checks.automation = 'ok'; } catch (e) { r.ok = false; r.checks.automation = String(e); }
    if (r.windows > 0) {
      try {
        const t = liveWindows()[0].currentTab();
        const v = doJS(t, '1+1');
        r.checks.javascriptFromAppleEvents = v === 2 ? 'ok' : `unexpected result (${v}); front tab may not be a web page`;
      } catch (e) {
        r.ok = false; const m = String(e.message || e);
        r.checks.javascriptFromAppleEvents = /Allow JavaScript from Apple Events/i.test(m) ? 'OFF' : m;
      }
    } else r.checks.javascriptFromAppleEvents = 'untested (no window open)';
    try { ObjC.import('ApplicationServices'); r.checks.accessibility = $.AXIsProcessTrusted() ? 'granted' : 'not granted (only needed for OS-level clicks/keys)'; } catch (e) { }
    r.checks.screenRecording = 'tested on first screenshot (needed only for screenshots)';
    if (!r.ok) r.hint = 'Safari > Settings > Advanced > "Show features for web developers", then Develop > "Allow JavaScript from Apple Events". ' +
      'Error -1743 = Automation denied: System Settings > Privacy & Security > Automation > allow this terminal to control Safari (tccutil reset AppleEvents to re-prompt).';
    return r;
  },

  // Guided setup: report each step as done / todo with the exact clicks, optionally open the right pane.
  setup(opts) {
    const PANES = {
      automation: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation',
      screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
      accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
    };
    if (opts.open && opts.open !== true) {
      if (opts.open === 'safari') { ensureSafari(); Safari.activate(); return { ok: true, opened: 'Safari', next: 'Press Command-comma to open Safari Settings, then the Advanced tab.' }; }
      if (!PANES[opts.open]) throw new CliError('unknown pane ' + opts.open, 'Use --open safari|automation|screen|accessibility');
      sh('open ' + q(PANES[opts.open]));
      return { ok: true, opened: opts.open };
    }
    const steps = [];
    let caller = 'the app running this command (Terminal, iTerm, VS Code, Claude...)';
    try {   // TCC grants permissions to the GUI app that started the shell: walk up to the first *.app
      const app = sh('p=$$; while [ "$p" -gt 1 ]; do c=$(ps -o comm= -p $p); case "$c" in *.app/*) echo "$c" | sed -E "s#^(.*/)?([^/]+)\\.app/.*#\\2#"; exit 0;; esac; p=$(ps -o ppid= -p $p | tr -d " "); done; true').trim();
      if (app) caller = app;
    } catch (e) { }
    // 1. Safari running + Automation permission
    let automation = 'todo', jsAE = 'todo', detail = '';
    try { ensureSafari(); Safari.windows.length; automation = 'done'; }
    catch (e) { detail = String(e.message || e); }
    steps.push({ step: 1, name: 'Automation permission (let this app control Safari)', status: automation,
      how: automation === 'done' ? undefined : [
        'A prompt "... wants access to control Safari" appears: click OK / Allow.',
        'If no prompt appears: System Settings > Privacy & Security > Automation > find ' + caller + ' > turn on "Safari". (`setup --open automation`)',
        'Still stuck: run `tccutil reset AppleEvents` and try again to get the prompt back.'], error: detail || undefined });
    // 2. Develop menu + Allow JavaScript from Apple Events
    if (automation === 'done') {
      try {
        jsAE = doJS(liveWindows()[0].currentTab(), '1+1') === 2 ? 'done' : 'unknown';
        if (jsAE === 'unknown') detail = 'the front tab is not a web page; open any https page and run setup again';
      } catch (e) { detail = String(e.message || e); jsAE = /Allow JavaScript from Apple Events/i.test(detail) ? 'todo' : 'unknown'; }
    }
    steps.push({ step: 2, name: 'Develop menu + "Allow JavaScript from Apple Events"', status: jsAE,
      how: jsAE === 'done' ? undefined : [
        'Open Safari, press Command-comma (Safari > Settings...). (`setup --open safari`)',
        'Advanced tab: tick "Show features for web developers" (older Safari: "Show Develop menu in menu bar").',
        'Close Settings. In the menu bar open Develop > tick "Allow JavaScript from Apple Events". Confirm with your password / Touch ID if asked.',
        'Safari 17+: if Develop > Developer Settings... exists, the same switch can be in that window instead.'],
      error: jsAE === 'unknown' ? detail : undefined });
    // 3. Screen Recording (screenshots only)
    let screen = 'unknown';
    try {
      const wins = liveWindows().map((w) => w.id());
      if (wins.some((id) => capturable(id))) screen = 'done';
      else screen = wins.length ? 'todo (or no Safari window on this Space)' : 'unknown';
    } catch (e) { }
    steps.push({ step: 3, name: 'Screen Recording (needed for screenshots only)', status: screen,
      how: screen === 'done' ? undefined : [
        'System Settings > Privacy & Security > Screen & System Audio Recording > turn on ' + caller + '. (`setup --open screen`)',
        'macOS asks to quit & reopen that app: do it, then start the agent session again.',
        'If Safari windows exist only on another Space, this check cannot tell: open a Safari window on this desktop and re-run setup.'] });
    // 4. Accessibility (optional)
    let ax = 'optional'; try { ObjC.import('ApplicationServices'); ax = $.AXIsProcessTrusted() ? 'done' : 'optional (not granted)'; } catch (e) { }
    steps.push({ step: 4, name: 'Accessibility (optional: only for OS-level clicks/keystrokes)', status: ax,
      how: ax === 'done' ? undefined : ['Skip unless a site ignores synthetic clicks. System Settings > Privacy & Security > Accessibility > turn on ' + caller + '. (`setup --open accessibility`)'] });
    const ready = automation === 'done' && jsAE === 'done';
    return { ok: true, ready, screenshotsReady: screen === 'done', caller, steps,
      security: 'While "Allow JavaScript from Apple Events" is on, any app you granted Automation for Safari can run JS in all your logged-in tabs. Turn it off (Develop menu) when you are done.' };
  },

  tabs(opts) {
    ensureSafari();
    const wins = [];
    liveWindows().forEach((w, wi) => {
      let tabs = []; let cur = -1;
      try { cur = w.currentTab().index(); tabs = w.tabs().map((t) => ({ tab: t.index(), current: t.index() === cur, url: t.url() || '', title: t.name() || '' })); } catch (e) { }
      const b = (() => { try { return w.bounds(); } catch (e) { return null; } })();
      wins.push({ windowId: w.id(), front: wi === 0, name: w.name(), bounds: b, tabs });
    });
    return { ok: true, windows: wins };
  },

  open(opts) {
    const url = opts._[0];
    if (!url) throw new CliError('usage: open <url> [--new-window] [--new-tab] [--window id] [--size 1440x900]');
    ensureSafari();
    let w, t;
    if (opts['new-window']) {
      ({ w, t } = makeOwnWindow());
    } else if (opts['new-tab']) {
      w = opts.window ? Safari.windows.byId(Number(opts.window)) : liveWindows()[0];
      t = Safari.Tab(); w.tabs.push(t); delay(0.3); t = w.tabs[w.tabs.length - 1]; w.currentTab = t;
    } else ({ w, t } = resolveTarget(opts));
    if (opts.size && opts.size !== true) {
      const [sw, shh] = String(opts.size).split('x').map(Number);
      const b = w.bounds(); w.bounds = { x: b.x, y: b.y, width: sw, height: shh }; delay(0.3);
    }
    const r = navigate(t, url, opts);
    const out = Object.assign({ ok: true }, describeTab(w, t, r), { ready: r.ready });
    if (r.partial) out.partial = r.partial;
    if (ownedWindows().includes(w.id())) out.ownWindow = true;
    return out;
  },

  wait(opts) { const { w, t } = resolveTarget(opts); const r = waitReady(t, opts); return Object.assign({ ok: true }, describeTab(w, t), r); },

  reload(opts) { const { w, t } = resolveTarget(opts); markNav(t, opts); doJS(t, 'setTimeout(function(){location.reload()},0);1'); delay(0.2); waitReady(t, opts); return Object.assign({ ok: true }, describeTab(w, t)); },
  back(opts) { const { w, t } = resolveTarget(opts); markNav(t, opts); doJS(t, 'setTimeout(function(){history.back()},0);1'); delay(0.3); waitReady(t, opts); return Object.assign({ ok: true }, describeTab(w, t)); },

  activate(opts) { const { w, t } = resolveTarget(opts); w.currentTab = t; w.index = 1; Safari.activate(); return Object.assign({ ok: true }, describeTab(w, t)); },

  // Safety: a whole window is closed only when it was opened by this tool (or with --force),
  // otherwise only the targeted tab, and never a tab the user owns unless it was addressed explicitly.
  close(opts) {
    const { w, t, windowId, tab } = resolveTarget(opts);
    const owned = ownedWindows().includes(windowId);
    const wholeWindow = !opts.tab && !opts.match && opts.window;
    if (wholeWindow) {
      if (!owned && !opts.force) {
        throw new CliError(`window ${windowId} was not opened by this tool; refusing to close it`,
          'It is probably the user\'s window. Close only your tab with --tab <n>, or ask the user. (--force overrides.)', { tabs: w.tabs.length });
      }
      w.close(); forgetWindow(windowId);
      return { ok: true, closed: 'window', windowId };
    }
    if (!owned && !opts.force && !opts.tab) {
      throw new CliError(`refusing to close tab ${tab} of window ${windowId}: it was not opened by this tool`, 'Pass --window <id> --tab <n> explicitly if you opened that tab yourself.', { url: t.url() });
    }
    const url = t.url();
    t.close();
    return { ok: true, closed: 'tab', windowId, tab, url };
  },

  js(opts) {
    let code = opts.code;
    if (opts.file && opts.file !== true) code = readFile(opts.file);
    if (code === '-' || (code === undefined && opts.stdin)) code = readStdin();
    if (!code || code === true) throw new CliError('usage: js --code \'return document.title\' | --file f.js | --code - (stdin)  [--args JSON]',
      'The code is the body of an async function: use `return`, `await` is allowed, `args` holds --args.');
    const { w, t } = resolveTarget(opts);
    const value = pageCall(t, `async function(args){\n${code}\n}`, jsonArg(opts.args, 'args'), num(opts.timeout, 60));
    return emit({ ok: true, url: t.url(), value }, opts);
  },

  extract(opts) {
    const { t } = resolveTarget(opts);
    const v = pageCall(t, pageExtract, {
      mode: opts.mode && opts.mode !== true ? opts.mode : 'summary', selector: opts.selector !== true ? opts.selector : undefined,
      items: opts.items !== true ? opts.items : undefined, fields: jsonArg(opts.fields, 'fields'), max: num(opts.max, opts.csv ? 5000 : 200), maxChars: num(opts['max-chars'], 20000),
      keepRefs: !!opts['keep-refs'],
    }, num(opts.timeout, 60));
    if (opts.csv && opts.csv !== true) return Object.assign({ ok: true }, writeCsv(v, opts));
    return emit(Object.assign({ ok: true }, v), opts);
  },

  endpoints(opts) {
    const { t } = resolveTarget(opts);
    const v = pageCall(t, pageEndpoints, { all: !!opts.all, host: opts.host !== true ? opts.host : undefined, max: num(opts.max, 150) }, 30);
    const host = hostOf(v.page);
    v.nextSteps = [
      `api-anything: find_sites "${host}" (or \`npx -y api-anything search ${host}\`) - an operation may already exist`,
      'net-hook, then reproduce the action in the page (search, filter, paginate), then net-dump to see request/response bodies',
      'fetch <endpoint> to replay a same-origin GET with the user\'s session',
      'net-dump --har file.har, then `npx -y api-anything add <site> <op> --har file.har --trigger <page-url-with-{param}> --example k=v`',
    ];
    return emit(Object.assign({ ok: true }, v), opts);
  },

  'net-hook'(opts) {
    const { t } = resolveTarget(opts);
    if (opts.reload) {    // hook from the very first request: reload, then install as early as possible
      const tok = markNav(t, opts);
      doJS(t, 'setTimeout(function(){location.reload()},0);1');
      const until = Date.now() + 15000;
      while (Date.now() < until) { delay(0.05); try { if (doJS(t, `window.__mbcNav!==${JSON.stringify(tok)}`)) break; } catch (e) { } }
    }
    const v = pageCall(t, pageNetHook, { maxEntries: num(opts['max-entries'], 400), maxBody: num(opts['max-body'], 50000) }, 15);
    return Object.assign({ ok: true }, v, { next: 'Reproduce the action in the page (or with click/fill), then run net-dump. A full page navigation removes the hook.' });
  },

  'net-dump'(opts) {
    const { t } = resolveTarget(opts);
    const v = pageCall(t, pageNetDump, {
      host: opts.host !== true ? opts.host : undefined, contains: opts.contains !== true ? opts.contains : undefined, method: opts.method !== true ? opts.method : undefined,
      jsonOnly: !!opts['json-only'], clear: !!opts.clear, withHtml: !!opts.har && !opts['no-html'], secretHeaders: SECRET_HEADERS.source,
    }, 60);
    const groups = summarize(v.entries);
    if (opts.har && opts.har !== true) {
      if (opts.last) v.entries = v.entries.slice(-1);     // one clean example for `api-anything add`
      const har = toHar(v, !opts['no-html']);
      const path = writeFile(opts.har, JSON.stringify(har, null, 1));
      const g = summarize(v.entries)[0];
      const site = (hostOf(v.page).replace(/^www\./, '').split('.').slice(0, -1).join('-') || 'site') + '-local';
      const ex = g ? guessExample(g, v.page, v.entries[v.entries.length - 1]) : null;
      const cmd = g ? `npx -y api-anything add ${site} <opName> --har ${q(path)} --match path=${g.path}` +
        (g.method !== 'GET' ? ` --match method=${g.method}` : '') + (ex ? ` --example ${ex[0]}=${q(ex[1])}` : ' --example <param>=<value>') +
        ` --trigger ${q(v.page)}` : null;
      return { ok: true, har: path, entries: har.log.entries.length - 1, endpoints: groups.map((x) => `${x.method} ${x.endpoint} x${x.calls}`), page: v.page,
        redacted: 'cookie, authorization, csrf, api-key and client-IP headers',
        suggestedCommand: cmd, next: 'Review the HAR (it contains the page HTML and response bodies) before sharing. Adjust the site/op names, --trigger ({param} placeholders) and --example, then run the suggested command.' };
    }
    delete v.html;
    if (opts.summary) { delete v.entries; v.endpoints = groups; return emit(Object.assign({ ok: true }, v), opts); }
    const KEEP = /^(content-type|cache-control|location|retry-after|x-ratelimit.*|ratelimit.*|link|x-total-count|x-next-page|etag)$/i;
    const keep = (h) => Object.fromEntries(Object.entries(h || {}).filter(([k]) => KEEP.test(k)));
    if (!opts.full) v.entries = v.entries.map((e) => Object.assign({}, e, { responseHeaders: keep(e.responseHeaders), responseBody: e.responseBody ? e.responseBody.slice(0, num(opts['body-chars'], 1500)) : e.responseBody }));
    return emit(Object.assign({ ok: true }, v), opts);
  },

  fetch(opts) {
    const url = opts._[0] || opts.url;
    if (!url || url === true) throw new CliError('usage: fetch <url> [--method GET] [--headers JSON] [--json JSON | --body text] [--save body.json] [--max-chars 20000]');
    const { t } = resolveTarget(opts);
    const method = (opts.method && opts.method !== true ? opts.method : 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && !opts['allow-write'] && !opts.read) {
      throw new CliError(`${method} may change data on the server; refused without --read or --allow-write`,
        'If this request only reads (a search/GraphQL query, an Algolia or Elastic query you saw the page send), pass --read. ' +
        'If it writes (post, buy, delete, update), only send it when the user asked for that exact action: show them the request first, then add --allow-write.');
    }
    let r;
    try {
      r = pageCall(t, pageFetch, { url, method, headers: jsonArg(opts.headers, 'headers'), json: jsonArg(opts.json, 'json'), body: opts.body !== true ? opts.body : undefined,
        credentials: opts.credentials && opts.credentials !== true ? opts.credentials : undefined }, num(opts.timeout, 60));
    } catch (e) {
      if (/Load failed|Failed to fetch|NetworkError|access control/i.test(e.message)) {
        e.hint = 'The browser blocked the request (CORS or CSP). Cross-origin: the API must allow this page\'s origin; try --credentials omit, or open a tab on the API\'s own origin. ' +
          'Cookies are sent only to the same site unless --credentials include.';
      }
      throw e;
    }
    const res = { ok: true, request: { method, url }, status: r.status, responseOk: r.ok, finalUrl: r.url, redirected: r.redirected, ms: r.ms, contentType: r.contentType, size: r.size,
      headers: Object.fromEntries(Object.entries(r.headers).filter(([k]) => !SECRET_HEADERS.test(k))) };
    if (r.status === 429 || r.status === 403) res.warning = `HTTP ${r.status}: stop, respect Retry-After (${r.headers['retry-after'] || 'n/a'}), do not retry immediately.`;
    if (r.status === 401 || /\/(login|signin|auth)/i.test(r.url)) res.warning = 'Looks like the session is missing or expired: ask the user to sign in in Safari, then continue.';
    if (opts.save && opts.save !== true) { res.savedTo = writeFile(opts.save, r.text); return res; }
    const max = num(opts['max-chars'], 20000);
    if (/json/i.test(r.contentType) && r.text.length <= max) { try { res.json = JSON.parse(r.text); return res; } catch (e) { } }
    res.text = r.text.slice(0, max); res.truncated = r.text.length > max;
    return res;
  },

  click(opts) {
    if (!opts.selector || opts.selector === true) throw new CliError('usage: click --selector css [--allow-dialogs]');
    const { t } = resolveTarget(opts);
    if (opts['wait-nav']) markNav(t, opts);
    const v = pageCall(t, pageAct, { action: 'click', selector: opts.selector, allowDialogs: !!opts['allow-dialogs'] }, 15);
    if (opts['wait-nav']) waitReady(t, Object.assign({}, opts, { selector: opts['wait-selector'], text: opts['wait-text'] })); else delay(0.3);
    return Object.assign({ ok: true }, v, { url: t.url() });
  },

  fill(opts) {
    if (!opts.selector || opts.selector === true || opts.value === undefined) throw new CliError('usage: fill --selector css --value text');
    const { t } = resolveTarget(opts);
    return Object.assign({ ok: true }, pageCall(t, pageAct, { action: 'fill', selector: opts.selector, value: String(opts.value === true ? '' : opts.value), keepFocus: !opts.blur }, 15));
  },

  screenshot(opts) { return screenshot(opts); },
};

const USAGE = `mac-browser-control (Safari via Apple Events). Commands:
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
             [--scale 1|2] [--max-height px] [--no-lazy] [--keep-fixed] [--scroller css]
Targeting (any command): --window <id> --tab <n> | --match <url/title text>   --expect-host <host>
Large JSON results: --out file.json`;

function run(argv) {
  const opts = parseArgs(argv);
  const cmd = opts._.shift();
  if (!cmd || cmd === 'help' || opts.help) return USAGE;
  const fn = COMMANDS[cmd];
  if (!fn) return JSON.stringify({ ok: false, error: `unknown command "${cmd}"`, hint: 'Run with no arguments for usage.' });
  try {
    const r = fn(opts);
    return typeof r === 'string' ? r : JSON.stringify(r, null, opts.compact ? 0 : 2);
  } catch (e) {
    const msg = String(e && e.message || e);
    let hint = e.hint;
    if (!hint) {
      if (/Allow JavaScript from Apple Events/i.test(msg)) hint = 'Enable Safari > Develop > "Allow JavaScript from Apple Events" (Develop menu: Settings > Advanced > "Show features for web developers").';
      else if (/-1743|not authorized|Not authorised/i.test(msg)) hint = 'Automation permission denied: System Settings > Privacy & Security > Automation > allow your terminal/app to control Safari. To re-prompt: tccutil reset AppleEvents';
      else if (/-1712|timed out/i.test(msg)) hint = 'Apple Event timed out. Safari may be showing a modal dialog, or the page is hung.';
      else if (/-1728|Can't get|Invalid index/i.test(msg)) hint = 'The window or tab no longer exists. Run `tabs` and target it again.';
      else if (/-600|isn.t running/i.test(msg)) hint = 'Safari is not running or is starting up; retry once.';
    }
    const out = { ok: false, command: cmd, error: msg };
    if (hint) out.hint = hint;
    if (e.extra) Object.assign(out, e.extra);
    return JSON.stringify(out, null, 2);
  }
}
