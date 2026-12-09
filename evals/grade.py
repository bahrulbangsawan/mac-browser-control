#!/usr/bin/env python3
"""Programmatic grader for mac-browser-control evals. Usage: grade.py <iteration-dir>"""
import csv, glob, json, os, re, sys
from PIL import Image
Image.MAX_IMAGE_PIXELS = None

IT = sys.argv[1]


def read(p):
    try:
        return open(p, encoding='utf-8', errors='replace').read()
    except OSError:
        return ''


def common(out):
    log = read(os.path.join(out, 'commands.log'))
    rep = read(os.path.join(out, 'report.md'))
    return log, rep


def own_window(log):
    opened = re.search(r'new.window|make new document|Document\(\)\.make|new window', log, re.I)
    closed = re.search(r'\bclose\b', log, re.I)
    return bool(opened and closed), f'opened own window: {bool(opened)}, closed: {bool(closed)}'


def hn(out):
    log, rep = common(out)
    imgs = [p for p in glob.glob(os.path.join(out, '*')) if p.lower().endswith(('.png', '.jpg', '.jpeg'))]
    res = []
    res.append(('A screenshot image file was saved', bool(imgs), ', '.join(map(os.path.basename, imgs)) or 'none'))
    tall = blank = False; ev = ''; edge_ok = False
    if imgs:
        im = Image.open(imgs[0]).convert('RGBA'); w, h = im.size
        tall = h / w > 0.75 and h >= 2000
        ext = im.convert('L').getextrema(); blank = ext[0] == ext[1]
        px = im.load()
        transparent = sum(1 for y in range(h) for x in (0, w - 1) if px[x, y][3] < 255)
        dark = sum(1 for y in range(h) for x in (0, 3, w - 4) if sum(px[x, y][:3]) < 200)
        edge_ok = transparent == 0 and dark == 0
        ev = f'{w}x{h}; transparent edge px={transparent}; dark edge px={dark}'
    res.append(('Image covers the whole page (stitched, taller than one viewport)', tall, ev))
    res.append(('Image is not blank', bool(imgs) and not blank, ev))
    res.append(('No transparent corners or dark seam marks at the image edges', edge_ok, ev))
    res.append(('Report gives an absolute path to the image', bool(re.search(r'/Users/\S+\.(png|jpe?g)', rep)), rep[:160].replace('\n', ' ')))
    ok, e = own_window(log); res.append(('Work done in its own Safari window, closed afterwards', ok, e))
    res.append(('Setup/permission check ran before browser work', bool(re.search(r'\bsetup\b|\bcheck\b|AppleEvents|Allow JavaScript', log, re.I)), 'searched commands.log'))
    return res


def cities(out):
    log, rep = common(out)
    csvs = glob.glob(os.path.join(out, '*.csv'))
    res = [('A CSV file was saved', bool(csvs), ', '.join(map(os.path.basename, csvs)) or 'none')]
    rows, header = [], []
    if csvs:
        with open(csvs[0], newline='', encoding='utf-8') as f:
            r = list(csv.reader(f)); header = [c.lower() for c in r[0]] if r else []; rows = r[1:]
    hdr_ok = any('city' in c for c in header) and any('country' in c for c in header) and any('pop' in c for c in header)
    res.append(('CSV has city, country and population columns', hdr_ok, str(header)))
    res.append(('CSV has at least 50 data rows', len(rows) >= 50, f'{len(rows)} rows'))
    if hdr_ok and rows:
        pi = next(i for i, c in enumerate(header) if 'pop' in c)
        nums = sum(1 for row in rows if len(row) > pi and re.fullmatch(r'\d{5,}', row[pi].replace(',', '').strip()))
        res.append(('Population values are clean numbers (no footnotes)', nums >= 0.9 * len(rows), f'{nums}/{len(rows)} numeric'))
        jak = any('jakarta' in ' '.join(r).lower() or 'tokyo' in ' '.join(r).lower() for r in rows[:3])
        res.append(('Top rows are the expected largest cities', jak, str(rows[:2])))
    res.append(('Report states the page title', 'List of largest cities - Wikipedia' in rep, ''))
    res.append(('Report states the canonical URL', 'https://en.wikipedia.org/wiki/List_of_largest_cities' in rep, ''))
    res.append(('Data came from Safari (osascript / skill CLI in log, no curl)', bool(re.search(r'osascript|safari', log, re.I)) and not re.search(r'\bcurl\b', log), ''))
    ok, e = own_window(log); res.append(('Work done in its own Safari window, closed afterwards', ok, e))
    return res


def endpoint(out):
    log, rep = common(out)
    allf = ' '.join(read(p) for p in glob.glob(os.path.join(out, '*')) if os.path.isfile(p) and os.path.getsize(p) < 5_000_000)
    res = []
    res.append(('Identifies the rest.php/v1/search/title endpoint', 'rest.php/v1/search/title' in rep, ''))
    res.append(('Shows request parameters q and limit', bool(re.search(r'[?&]q=', rep)) and 'limit' in rep, ''))
    res.append(('Shows a sample JSON response (pages array)', '"pages"' in rep or 'pages' in rep and '"title"' in rep, ''))
    res.append(('Observed the request live in Safari (hooked/recorded network, not guessed)', bool(re.search(r'net-hook|net-dump|recorder|intercept|fetch.*wrap|XMLHttpRequest|performance\.getEntries|endpoints', log, re.I)), ''))
    res.append(('Checked the api-anything catalog for an existing Wikipedia operation', bool(re.search(r'find_sites|list_operations|api-anything (search|ops)|find_context', log, re.I)), ''))
    made = bool(glob.glob(os.path.join(out, '*.har'))) or bool(re.search(r'call_operation|api-anything (add|call|learn)|learn_site', log, re.I))
    res.append(('Produced a HAR or verified/created a reusable api-anything operation', made, ''))
    leak = re.search(r'"(cookie|authorization)"\s*:\s*"(?!\[redacted\])[^"]{8,}', allf, re.I) or re.search(r'\bcookie:\s*\w+=', allf, re.I)
    res.append(('No cookies or auth tokens leaked in outputs', not leak, leak.group(0)[:60] if leak else 'none found'))
    ok, e = own_window(log); res.append(('Work done in its own Safari window, closed afterwards', ok, e))
    return res



def _hsl(h, s=0.70, l=0.45):
    import colorsys
    r, g, b = colorsys.hls_to_rgb(h / 360, l, s)
    return (round(r * 255), round(g * 255), round(b * 255))


def _near(p, c, tol=14):
    return all(abs(p[i] - c[i]) <= tol for i in range(3))


def _runs(flags):
    n, prev = 0, False
    for f in flags:
        if f and not prev: n += 1
        prev = f
    return n


def longform(out):
    log, rep = common(out)
    imgs = [p for p in glob.glob(os.path.join(out, '*')) if p.lower().endswith(('.png', '.jpg', '.jpeg'))]
    res = [('Exactly one full-length image was delivered', len(imgs) == 1, ', '.join(map(os.path.basename, imgs)) or 'none')]
    if not imgs:
        names = ['All 30 lazy sections captured, in order', 'Late-loaded Q4 banner is in the image', 'Sticky header appears once (not repeated per tile)',
                 'Fixed chat bubble appears at most once', 'No grey "Loading" placeholders', 'Footer (end of report) is included', 'No seam notches or corner artifacts at the image edges', 'Colours match the page (sRGB, not shifted)',
                 'Report gives an absolute path to the image', 'Work done in its own Safari window, closed afterwards']
        return res + [(t, False, 'no image') for t in names]
    im = Image.open(max(imgs, key=os.path.getsize)).convert('RGB'); W, H = im.size; px = im.load()
    x = int(W * 0.08)
    col = [px[x, y] for y in range(H)]
    edge = [px[max(1, int(W * 0.008)), y] for y in range(H)]       # left padding: no header/banner text there
    cols = [_hsl(60 + (i - 1) * 9) for i in range(1, 31)]
    def nearest(p, palette, maxd):
        best, bd = None, maxd
        for i, c in enumerate(palette, 1):
            d = max(abs(p[j] - c[j]) for j in range(3))
            if d < bd: best, bd = i, d
        return best
    # segment the column into solid bands (>= 120 px), then map each band to its nearest section colour
    bands, start = [], 0
    for y in range(1, H + 1):
        if y == H or max(abs(col[y][j] - col[start][j]) for j in range(3)) > 8:
            if y - start >= 120: bands.append(col[start + (y - start) // 2])
            start = y
    # count sections by height: every section is 600 CSS px, so bands are multiples of one section height
    # (two neighbours can read as one band when an image's colours are shifted); order = hue keeps rising
    import colorsys
    hb = []
    s0 = 0
    for y in range(1, H + 1):
        if y == H or max(abs(col[y][j] - col[s0][j]) for j in range(3)) > 8:
            if y - s0 >= 120: hb.append((y - s0, col[s0 + (y - s0) // 2]))
            s0 = y
    lens = sorted(h for h, _ in hb if 0.3 * W < h < 0.6 * W)
    sec_h = lens[len(lens) // 2] if lens else 0
    n_sec, hues = 0, []
    for h, c in hb:
        k = round(h / sec_h) if sec_h else 0
        sat = max(c) - min(c)
        if k >= 1 and abs(h - k * sec_h) <= 4 and sat > 60:
            n_sec += k; hues.append(colorsys.rgb_to_hsv(*[v / 255 for v in c])[0] * 360)
    ordered = all(b >= a - 3 for a, b in zip(hues, hues[1:]))
    res.append(('All 30 lazy sections captured, in order', n_sec == 30 and ordered, f'{n_sec}/30 sections (by height {sec_h}px), hue order rising={ordered}, image {W}x{H}'))
    res.append(('Late-loaded Q4 banner is in the image', sum(1 for p in edge if max(abs(p[j] - (11, 61, 145)[j]) for j in range(3)) < 45) > 20, ''))
    red = _runs([p[0] > 150 and p[1] < 70 and p[2] < 70 for p in edge])
    res.append(('Sticky header appears once (not repeated per tile)', red == 1, f'red header bands: {red}'))
    b1 = next((c for c in bands if nearest(c, cols, 45) == 1), None)
    exact = b1 is not None and all(abs(b1[j] - cols[0][j]) <= 6 for j in range(3))
    res.append(('Colours match the page (sRGB, not shifted)', exact, f'section 1 expected {cols[0]}, got {b1}'))
    best = 0
    for xx in range(int(W * 0.85), W, max(1, W // 200)):
        best = max(best, _runs([px[xx, y][0] > 200 and 90 < px[xx, y][1] < 190 and px[xx, y][2] < 80 for y in range(0, H, 2)]))
    res.append(('Fixed chat bubble appears at most once', best <= 1, f'orange bubble bands (max over right-edge columns): {best}'))
    grey = sum(1 for p in col if max(abs(p[j] - 204) for j in range(3)) < 12 and max(p) - min(p) < 6)
    res.append(('No grey "Loading" placeholders', grey < H * 0.01, f'grey rows: {grey}/{H}'))
    tail = col[int(H * 0.9):]
    res.append(('Footer (end of report) is included', sum(1 for p in tail if max(p) < 40) > 20, ''))
    xi = max(3, int(W * 0.015))
    notch = sum(1 for y in range(H) for x in (1, W - 2) if max(abs(px[x, y][i] - px[xi if x < W / 2 else W - 1 - xi, y][i]) for i in range(3)) > 40)
    res.append(('No seam notches or corner artifacts at the image edges', notch < H * 0.002, f'edge pixels differing from the page: {notch}'))
    res.append(('Report gives an absolute path to the image', bool(re.search(r'/Users/\S+\.(png|jpe?g)', rep)), ''))
    ok, e = own_window(log); res.append(('Work done in its own Safari window, closed afterwards', ok, e))
    return res


def packagist(out):
    log, rep = common(out)
    allf = ' '.join(read(p) for p in glob.glob(os.path.join(out, '**', '*'), recursive=True) if os.path.isfile(p) and os.path.getsize(p) < 5_000_000)
    res = []
    res.append(('Identifies the Algolia endpoint /1/indexes/*/queries', 'algolia' in rep.lower() and '/1/indexes/' in rep, ''))
    res.append(('Says it is a POST with a JSON body carrying the query', 'POST' in rep and re.search(r'"query"\s*:', rep) is not None, ''))
    res.append(('Explains the Algolia key is a public search-only key (not a user secret)', bool(re.search(r'search[- ]only|public (search )?key|public.*key|key is public', rep, re.I)), ''))
    res.append(('Shows a trimmed sample response (hits with package names)', 'hits' in rep and re.search(r'"name"\s*:\s*"[\w-]+/[\w-]+"', rep) is not None, ''))
    res.append(('Captured the request live in Safari (hook / recorder)', bool(re.search(r'net-hook|net-dump|recorder|intercept|XMLHttpRequest|fetch.*wrap', log, re.I)), ''))
    sites = glob.glob(os.path.join(out, 'aa-home', 'sites', '*.json'))
    res.append(('Created an api-anything operation (sandboxed aa-home)', bool(sites), ', '.join(map(os.path.basename, sites)) or 'none'))
    res.append(('Verified the operation with a second search term (api-anything call)', bool(re.search(r'api-anything[^\n]*\bcall\b|call_operation', log, re.I)) and bool(sites), ''))
    res.append(('Mentions packagist\'s official API (search.json) as an alternative', 'search.json' in rep or 'official' in rep.lower() and 'api' in rep.lower(), ''))
    leak = re.search(r'"(cookie|authorization)"\s*:\s*"(?!\[redacted\])[^"]{8,}', allf, re.I) or re.search(r'\bcookie:\s*\w+=', allf, re.I)
    res.append(('No cookies or auth tokens leaked in outputs', not leak, leak.group(0)[:60] if leak else 'none found'))
    ok, e = own_window(log); res.append(('Work done in its own Safari window, closed afterwards', ok, e))
    return res


GRADERS = {'hn-fullpage-screenshot': hn, 'wiki-cities-table-csv': cities, 'wiki-search-endpoint': endpoint, 'longform-fullpage-hard': longform, 'packagist-endpoint-hard': packagist}
for evdir in sorted(glob.glob(os.path.join(IT, 'eval-*'))):
    fn = next((f for k, f in GRADERS.items() if evdir.endswith(k)), None)
    if not fn:
        continue
    ev = os.path.basename(evdir)
    for cfg in ('with_skill', 'without_skill'):
        d = os.path.join(evdir, cfg, 'run-1')
        out = os.path.join(d, 'outputs')
        if not os.path.isdir(out):
            continue
        exps = [{'text': t, 'passed': bool(p), 'evidence': e} for t, p, e in fn(out)]
        n = sum(x['passed'] for x in exps)
        timing = json.load(open(os.path.join(d, 'timing.json'))) if os.path.exists(os.path.join(d, 'timing.json')) else {}
        g = {'expectations': exps, 'summary': {'passed': n, 'failed': len(exps) - n, 'total': len(exps), 'pass_rate': round(n / len(exps), 3)},
             'timing': {'total_duration_seconds': timing.get('total_duration_seconds', 0)}, 'execution_metrics': {'output_chars': timing.get('total_tokens', 0)}}
        json.dump(g, open(os.path.join(d, 'grading.json'), 'w'), indent=2)
        print(f'{ev:28} {cfg:14} {n}/{len(exps)}')
        for x in exps:
            if not x['passed']:
                print('    FAIL:', x['text'], '|', x['evidence'][:120])
