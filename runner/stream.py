"""Lagor stream engine (from StreamDL) - finds and downloads streamed videos on web pages.

Runs inside GitHub Actions, called by lagor.py:
  run_analyze(url)  -> opens the page in a hidden Chrome, finds the video streams, sends them to the panel
  run_stream(job)   -> downloads the stream the user picked (yt-dlp, or the browser itself when blocked)
"""
import base64
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
from pathlib import Path

CTX = {}   # filled by lagor.py: hook, log, mask, cfg, ua, work, rep, popen, run_ytdlp, prog, stop, ...


def log(*a):
    CTX["log"](*a)


def UA():
    return CTX.get("ua") or "Mozilla/5.0"


def YTDLP():
    return [sys.executable, "-m", "yt_dlp"]


# ---------------------------------------------------------------- helpers
def safe_name(s, limit=150):
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f]', " ", s or "")
    s = re.sub(r"\s+", " ", s).strip().strip(".").strip()
    s = re.sub(r"\.(mp4|mkv|webm|ts|m3u8|mov|avi)$", "", s, flags=re.I)
    return s[:limit].strip() or "video"


def cookies_to_netscape(cookies):
    lines = ["# Netscape HTTP Cookie File"]
    for c in cookies or []:
        dom = c.get("domain", "")
        if not dom:
            continue
        exp = c.get("expires", -1)
        exp = int(exp) if exp and exp > 0 else 0
        lines.append("\t".join([
            dom, "TRUE" if dom.startswith(".") else "FALSE", c.get("path", "/") or "/",
            "TRUE" if c.get("secure") else "FALSE", str(exp), c.get("name", ""), c.get("value", "")]))
    return "\n".join(lines) + "\n"


def fmt_for_height(h):
    if not h:
        return "bv*+ba/b"
    h = int(h)
    return f"bv*[height<={h}]+ba/b[height<={h}]/bv*+ba/b"


_IMPERSONATE = {}


def can_impersonate():
    if "v" not in _IMPERSONATE:
        try:
            r = subprocess.run(YTDLP() + ["--ignore-config", "--list-impersonate-targets"],
                               capture_output=True, text=True, timeout=60)
            _IMPERSONATE["v"] = any(
                l.lower().startswith("chrome") and "curl_cffi" in l and "unavailable" not in l.lower()
                for l in r.stdout.splitlines())
        except Exception:
            _IMPERSONATE["v"] = False
    return _IMPERSONATE["v"]


# ---------------------------------------------------------------- analyzer (hidden browser)
MEDIA_RE = re.compile(r"\.(m3u8|mpd|mp4|webm|mkv|m4v|mov|flv)(?:$|[?#&;/])", re.I)
SEG_RE = re.compile(r"\.(ts|m4s|aac|vtt|srt|key|jpg|png|gif|webp|js|css)(?:$|[?#])", re.I)
CT_MEDIA = ("mpegurl", "dash+xml", "video/")
PLAY_SELECTORS = [".vjs-big-play-button", ".jw-icon-display", ".jw-display-icon-container",
                  ".plyr__control--overlaid", ".fp-play", ".mejs__overlay-button",
                  ".ytp-large-play-button", "button[aria-label*='play' i]",
                  "[class*='play-button']", "[class*='playButton']", "[class*='btn-play']",
                  "[id*='play']", ".play", "video"]
JS_PLAY = """() => { let n=0; document.querySelectorAll('video,audio').forEach(v=>{
  try{ v.muted=true; const p=v.play(); if(p&&p.catch)p.catch(()=>{}); n++; }catch(e){} });
  return n; }"""
JS_SRC = """() => Array.from(document.querySelectorAll('video[src],video source[src],source[src]'))
  .map(e=>e.src).filter(s=>s && !s.startsWith('blob:'))"""
JS_PROBE = """async (u) => { try { const r = await fetch(u, {headers: {Range: 'bytes=0-0'}, cache: 'no-store'});
  const cr = r.headers.get('content-range'); try { r.body && r.body.cancel(); } catch(e) {}
  return {s: r.status, cr: cr}; } catch (e) { return {s: 0, cr: null}; } }"""
JS_TEXT = """async (urls) => Promise.all(urls.map(async (u) => {
  try { const r = await fetch(u, {cache: 'no-store'}); return r.ok ? await r.text() : ''; } catch (e) { return ''; } }))"""
JS_PAUSE = "() => document.querySelectorAll('video,audio').forEach(v => { try { v.pause(); } catch(e) {} })"


def kind_of(url, ct=""):
    u = url.lower().split("?")[0]
    ct = (ct or "").lower()
    if ".m3u8" in u or "mpegurl" in ct:
        return "hls"
    if ".mpd" in u or "dash+xml" in ct:
        return "dash"
    return "file"


def launch(p):
    args = ["--no-sandbox", "--disable-dev-shm-usage", "--mute-audio", "--autoplay-policy=no-user-gesture-required"]
    try:
        return p.chromium.launch(headless=True, channel="chrome", args=args)   # Chrome is preinstalled on GitHub runners
    except Exception as e:
        log("[browser] system Chrome not usable, using Playwright Chromium:", str(e).splitlines()[0][:120])
        return p.chromium.launch(headless=True, args=args)


def sniff(url, stage, on_ready=None):
    from playwright.sync_api import sync_playwright
    found, order = {}, []
    first_found, first_stream = [None], [None]
    resp_map, frame_of = {}, {}
    ready_result = [None]

    def add(u, headers, ct=""):
        if not u or u.startswith(("blob:", "data:")) or u in found:
            return
        if SEG_RE.search(u) or "mp2t" in ct or "iso.segment" in ct:
            return
        if len(found) >= 60:
            return
        k = kind_of(u, ct)
        found[u] = {"url": u, "headers": headers, "kind": k}
        order.append(u)
        if first_found[0] is None:
            first_found[0] = time.time()
        if k != "file" and first_stream[0] is None:
            first_stream[0] = time.time()

    def hdrs(req):
        h = {}
        try:
            rh = req.headers
            for k in ("referer", "origin", "user-agent"):
                if rh.get(k):
                    h[k] = rh[k]
            if "referer" not in h and req.frame:
                h["referer"] = req.frame.url
        except Exception:
            pass
        return h

    def on_request(req):
        try:
            if MEDIA_RE.search(req.url) or req.resource_type == "media":
                add(req.url, hdrs(req))
                frame_of.setdefault(req.url, req.frame)
        except Exception:
            pass

    def on_response(resp):
        try:
            ct = resp.headers.get("content-type", "")
            u = resp.url
            if kind_of(u, ct) == "hls" and (u in found or MEDIA_RE.search(u) or "mpegurl" in ct.lower()):
                resp_map[u] = resp
            if any(x in ct.lower() for x in CT_MEDIA) and u not in found:
                add(u, hdrs(resp.request), ct)
                frame_of.setdefault(u, resp.request.frame)
        except Exception:
            pass

    with sync_playwright() as p:
        browser = launch(p)
        try:
            ctx = browser.new_context(user_agent=UA(), ignore_https_errors=True,
                                      viewport={"width": 1366, "height": 768}, locale="en-US")
            page = ctx.new_page()

            def on_page(pg):
                if pg is not page:
                    try:
                        pg.close()
                    except Exception:
                        pass
            ctx.on("page", on_page)
            ctx.route("**/*", lambda r: r.abort() if r.request.resource_type in ("image", "font") else r.continue_())
            page.on("request", on_request)
            page.on("response", on_response)
            stage("Opening the page in the hidden browser...")
            try:
                page.goto(url, wait_until="domcontentloaded", timeout=45000)
            except Exception as e:
                log("[browser] goto:", str(e).splitlines()[0][:150])
            orig_host = urllib.parse.urlparse(url).netloc
            stage("Playing the video and capturing requests...")
            start, clicks = time.time(), 0
            while True:
                el = time.time() - start
                if el > 30:
                    break
                if first_stream[0] and time.time() - first_stream[0] > 6 and el > 8:
                    break
                if first_found[0] and time.time() - first_found[0] > 15 and el > 14:
                    break
                if clicks < 3 and el > 2 + clicks * 5:
                    clicks += 1
                    for fr in list(page.frames):
                        try:
                            fr.evaluate(JS_PLAY)
                        except Exception:
                            pass
                        if not first_stream[0]:
                            for sel in PLAY_SELECTORS:
                                try:
                                    h = fr.query_selector(sel)
                                    if h and h.is_visible():
                                        h.click(timeout=1500, force=True)
                                        break
                                except Exception:
                                    pass
                    try:
                        if not first_stream[0] and urllib.parse.urlparse(page.url).netloc != orig_host:
                            page.goto(url, wait_until="domcontentloaded", timeout=30000)   # an ad tab took over
                    except Exception:
                        pass
                try:
                    page.wait_for_timeout(500)
                except Exception:
                    break
            for fr in list(page.frames):
                try:
                    for s in fr.evaluate(JS_SRC) or []:
                        add(s, {"referer": fr.url})
                except Exception:
                    pass
            try:
                title = page.title()
            except Exception:
                title = ""
            cookies = ctx.cookies()
            bodies = {}
            for u, r in list(resp_map.items())[:40]:
                try:
                    if r.ok:
                        t = r.text()
                        if "#EXTM3U" in t:
                            bodies[u] = t
                except Exception:
                    pass
            # quality playlists the player never opened: read them through the page itself,
            # so every quality gets its duration and size even when the site blocks plain requests
            for mu, mt in list(bodies.items()):
                if "#EXT-X-STREAM-INF" not in mt:
                    continue
                vs, _ = parse_master(mt, mu)
                missing = [v["url"] for v in vs if v["url"] not in bodies][:12]
                if not missing:
                    continue
                fr = frame_of.get(mu) or page.main_frame
                try:
                    texts = fr.evaluate(JS_TEXT, missing) or []
                except Exception:
                    try:
                        texts = page.main_frame.evaluate(JS_TEXT, missing) or []
                    except Exception:
                        texts = []
                for vu, t in zip(missing, texts):
                    if t and "#EXTM3U" in t:
                        bodies[vu] = t
            for u in order:
                if found[u]["kind"] == "file" and not on_ready:
                    fr = frame_of.get(u) or page.main_frame
                    try:
                        pr = fr.evaluate(JS_PROBE, u) or {}
                        mm = re.search(r"/(\d+)$", pr.get("cr") or "")
                        if mm:
                            found[u]["probe_size"] = int(mm.group(1))
                    except Exception:
                        pass
            if on_ready:
                ready_result[0] = on_ready(page, [found[u] for u in order], cookies, bodies, frame_of)
        finally:
            browser.close()
    if on_ready:
        return ready_result[0]
    return [found[u] for u in order], title, cookies, bodies


def http_session(cookies):
    import requests
    s = requests.Session()
    for c in cookies or []:
        try:
            s.cookies.set(c["name"], c["value"], domain=c.get("domain"), path=c.get("path", "/"))
        except Exception:
            pass
    return s


def req_headers(h):
    out = {"User-Agent": h.get("user-agent") or UA()}
    if h.get("referer"):
        out["Referer"] = h["referer"]
    if h.get("origin"):
        out["Origin"] = h["origin"]
    return out


def parse_master(text, base):
    variants, children = [], set()
    lines = [x.strip() for x in text.splitlines()]
    for i, l in enumerate(lines):
        if l.startswith("#EXT-X-STREAM-INF"):
            m = re.search(r"RESOLUTION=\d+x(\d+)", l)
            bw = re.search(r"(?<![-A-Z])BANDWIDTH=(\d+)", l)
            avg = re.search(r"AVERAGE-BANDWIDTH=(\d+)", l)
            uri = next((x for x in lines[i + 1:] if x and not x.startswith("#")), None)
            if uri:
                full = urllib.parse.urljoin(base, uri)
                children.add(full)
                variants.append({"height": int(m.group(1)) if m else None,
                                 "bandwidth": int(bw.group(1)) if bw else None,
                                 "avg": int(avg.group(1)) if avg else None, "url": full})
        for mm in re.finditer(r'URI="([^"]+)"', l):
            if l.startswith(("#EXT-X-MEDIA", "#EXT-X-I-FRAME")):
                children.add(urllib.parse.urljoin(base, mm.group(1)))
    return variants, children


def m3u8_drm(text):
    t = text.lower()
    return ("method=sample-aes" in t or "edef8ba9-79d6-4ace-a3c8-27dcd51d21ed" in t
            or "com.apple.streamingkeydelivery" in t or "com.microsoft.playready" in t)


def enrich(cands, cookies, bodies=None):
    bodies = bodies or {}
    try:
        s = http_session(cookies)
    except Exception:
        return [dict(c, heights=[], duration=None, size=None, drm=False, note="") for c in cands]
    items, children = [], set()
    for c in cands:
        it = dict(c, heights=[], duration=None, size=None, drm=False, note="")
        h = req_headers(c.get("headers", {}))
        try:
            if c["kind"] == "hls":
                txt, base, code = bodies.get(c["url"], ""), c["url"], 200
                if not txt:
                    r = s.get(c["url"], headers=h, timeout=15)
                    txt, base, code = (r.text if r.ok else ""), r.url, r.status_code
                if "#EXT-X-STREAM-INF" in txt:
                    vs, ch = parse_master(txt, base)
                    children |= ch
                    it["master"] = True
                    it["heights"] = sorted({v["height"] for v in vs if v["height"]}, reverse=True)
                    it["drm"] = m3u8_drm(txt)
                    got = [v for v in vs if "#EXTINF" in bodies.get(v["url"], "")]
                    if got:
                        best = max(got, key=lambda v: (v["height"] or 0, v["bandwidth"] or 0))
                        it["local_media"] = best["url"]
                        vt = bodies[best["url"]]
                    elif vs:
                        best = max(vs, key=lambda v: (v["height"] or 0, v["bandwidth"] or 0))
                        r2 = s.get(best["url"], headers=h, timeout=15)
                        vt = r2.text if r2.ok else ""
                    else:
                        vt = ""
                    if vt:
                        it["duration"] = sum(float(x) for x in re.findall(r"#EXTINF:([\d.]+)", vt)) or None
                        it["drm"] = it["drm"] or m3u8_drm(vt)
                    if it["duration"]:
                        sizes = {}
                        for v in vs:
                            rate = v.get("avg") or v.get("bandwidth")
                            if v["height"] and rate:
                                b = int(rate / 8 * it["duration"])
                                if b > sizes.get(str(v["height"]), {}).get("b", 0):
                                    sizes[str(v["height"])] = {"b": b, "a": True}
                        it["sizes"] = sizes
                elif "#EXTM3U" in txt:
                    it["duration"] = sum(float(x) for x in re.findall(r"#EXTINF:([\d.]+)", txt)) or None
                    it["drm"] = m3u8_drm(txt)
                    if c["url"] in bodies:
                        it["local_media"] = c["url"]
                elif code >= 400:
                    it["note"] = f"HTTP {code}"
            elif c["kind"] == "dash":
                r = s.get(c["url"], headers=h, timeout=15)
                if r.ok:
                    it["drm"] = "contentprotection" in r.text.lower()
                    it["heights"] = sorted({int(x) for x in re.findall(r'height="(\d+)"', r.text)}, reverse=True)
            else:
                r = s.get(c["url"], headers=dict(h, Range="bytes=0-0"), timeout=15, stream=True)
                cr = r.headers.get("Content-Range", "")
                m = re.search(r"/(\d+)$", cr)
                if r.status_code in (200, 206):
                    if m:
                        it["size"] = int(m.group(1))
                    elif r.headers.get("Content-Length"):
                        it["size"] = int(r.headers["Content-Length"])
                r.close()
                if not it["size"] and c.get("probe_size"):
                    it["size"] = c["probe_size"]
                elif not r.ok:
                    it["note"] = f"HTTP {r.status_code}"
        except Exception as e:
            it["note"] = "not checked"
            log("[enrich]", str(e)[:150])
        items.append(it)
    items = [i for i in items if i["url"] not in children]
    items = [i for i in items if not (i["kind"] == "file" and i["size"] and i["size"] < 200_000)]
    for i in items:
        if (i["duration"] and i["duration"] < 60) or (i["kind"] == "file" and i["size"] and i["size"] < 5_000_000):
            i["note"] = (i["note"] + " - " if i["note"] else "") + "probably an ad or preview"
    rank = {"hls": 0, "dash": 1, "file": 2}
    items.sort(key=lambda i: (rank[i["kind"]], not i.get("master"), -(i["duration"] or 0), -(i["size"] or 0)))
    return items


def pick_match(fp, items):
    if not fp or not fp.get("kind"):
        good = [i for i in items if not i.get("drm") and i["kind"] in ("hls", "file")]
        good.sort(key=lambda i: (i["kind"] != "hls", not i.get("master"),
                                 -(i.get("duration") or 0), -(i.get("size") or 0)))
        return good[0] if good else None
    same = [i for i in items if i["kind"] == fp.get("kind")]
    if not same:
        return None
    path = fp.get("path")
    for i in same:
        if path and urllib.parse.urlparse(i["url"]).path == path:
            return i
    d = fp.get("duration")
    if d:
        close = [i for i in same if i.get("duration") and abs(i["duration"] - d) <= max(5, d * 0.05)]
        if close:
            return sorted(close, key=lambda i: not i.get("master"))[0]
    sz = fp.get("size")
    if sz:
        close = [i for i in same if i.get("size") and abs(i["size"] - sz) <= sz * 0.02]
        if close:
            return close[0]
    same.sort(key=lambda i: (not i.get("master"), -(i.get("duration") or 0), -(i.get("size") or 0)))
    return same[0]


def format_sizes(fmts, dur):
    """Estimated download size per video height: {"720": {"b": bytes, "a": approx}}."""
    def fsize(f):
        if f.get("filesize"):
            return f["filesize"], False
        if f.get("filesize_approx"):
            return f["filesize_approx"], True
        if f.get("tbr") and dur:
            return int(f["tbr"] * 1000 / 8 * dur), True
        return None, True
    audio = [f for f in fmts if f.get("vcodec") == "none" and f.get("acodec") not in (None, "none")]
    best_audio = max(audio, key=lambda f: f.get("abr") or f.get("tbr") or 0) if audio else None
    sizes = {}
    for f in fmts:
        h = f.get("height")
        if not h or f.get("vcodec") == "none":
            continue
        b, ap = fsize(f)
        if not b:
            continue
        if f.get("acodec") == "none" and best_audio:
            ab, aap = fsize(best_audio)
            if ab:
                b, ap = b + ab, ap or aap
        cur = sizes.get(str(h))
        if not cur or b > cur["b"]:
            sizes[str(h)] = {"b": int(b), "a": ap}
    # heights still unknown (or only estimated): ask the server for the real file size
    want = {}
    for f in fmts:
        h = f.get("height")
        if (not h or f.get("vcodec") == "none" or not f.get("url")
                or (f.get("protocol") or "https") not in ("https", "http")):
            continue
        cur = sizes.get(str(h))
        if cur and not cur["a"]:
            continue
        if str(h) not in want or (f.get("tbr") or 0) > (want[str(h)].get("tbr") or 0):
            want[str(h)] = f
    if want:
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=8) as ex:
            res = dict(zip(want.keys(), ex.map(lambda f: http_size(f["url"], f.get("http_headers")), want.values())))
        for h, b in res.items():
            if b:
                f = want[h]
                if f.get("acodec") == "none" and best_audio:
                    ab, _ = fsize(best_audio)
                    b += ab or 0
                sizes[h] = {"b": b, "a": False}
    return sizes


def http_size(url, headers=None):
    try:
        import requests
        h = dict(headers or {})
        h.setdefault("User-Agent", UA())
        h["Range"] = "bytes=0-0"
        r = requests.get(url, headers=h, timeout=15, stream=True)
        cr, cl, st = r.headers.get("Content-Range", ""), r.headers.get("Content-Length"), r.status_code
        r.close()
        m = re.search(r"/(\d+)$", cr)
        if st == 206 and m:
            return int(m.group(1))
        if st == 200 and cl and int(cl) > 100_000:
            return int(cl)
    except Exception:
        pass
    return None


def probe_ytdlp(url):
    cmd = YTDLP() + ["-J", "--no-warnings", "--no-playlist", "--ignore-config", "--user-agent", UA(), "--", url]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=150)
    if r.returncode != 0 or not r.stdout.strip():
        return []
    info = json.loads(r.stdout)
    entries = info.get("entries") if info.get("_type") == "playlist" else [info]
    out = []
    for e in (entries or [])[:50]:
        if not e:
            continue
        fmts = e.get("formats") or []
        heights = sorted({f["height"] for f in fmts if f.get("height") and f.get("vcodec") != "none"}, reverse=True)
        size = e.get("filesize") or e.get("filesize_approx")
        out.append({"kind": "page", "url": e.get("webpage_url") or e.get("url") or url,
                    "title": e.get("title") or "", "heights": heights,
                    "sizes": format_sizes(fmts, e.get("duration")),
                    "duration": e.get("duration"), "size": size,
                    "drm": bool(e.get("_has_drm")), "extractor": e.get("extractor_key", ""),
                    "headers": {}, "note": ""})
    return out


def run_analyze(url):
    hook = CTX["hook"]
    last = {"t": 0.0, "s": ""}
    lock = threading.Lock()

    def stage(s):
        with lock:
            if s == last["s"] or time.time() - last["t"] < 1.5:
                last["s"] = s
                return
            last.update(s=s, t=time.time())
        hook("/hook/analysis", {"stage": s}, tries=1, timeout=10)

    results = {"yt": [], "sn": [], "title": "", "err": []}

    def run_yt():
        try:
            results["yt"] = probe_ytdlp(url)
        except Exception as e:
            results["err"].append("yt-dlp: " + str(e)[:200])

    def run_sniff():
        try:
            c, t, ck, bd = sniff(url, stage)
            results["title"] = t
            stage("Checking the links that were found...")
            results["sn"] = enrich(c, ck, bd)
        except Exception as e:
            log("[sniff] error:", str(e)[:300])
            results["err"].append("Browser: " + (str(e).splitlines() or [""])[0][:200])

    stage("Analyzing the page...")
    t1 = threading.Thread(target=run_yt, daemon=True)
    t2 = threading.Thread(target=run_sniff, daemon=True)
    t1.start(); t2.start(); t1.join(); t2.join()

    title = results["title"] or (results["yt"][0]["title"] if results["yt"] else "")
    items = []
    for i in results["yt"]:
        i["source"] = "yt-dlp"
        items.append(i)
    seen = {i["url"] for i in items}
    for i in results["sn"]:
        if i["url"] not in seen:
            i["source"] = "browser"
            i["fp"] = {"kind": i["kind"], "path": urllib.parse.urlparse(i["url"]).path,
                       "master": bool(i.get("master")), "duration": i.get("duration"), "size": i.get("size")}
            items.append(i)
    for n, i in enumerate(items):
        i["idx"] = n
        base = i.get("title") or title or "video"
        i["name"] = safe_name(base if (i.get("title") or len(items) == 1) else f"{base} {n + 1}")
        i.pop("local_media", None)
        i.pop("probe_size", None)
    hook("/hook/analysis", {"status": "done", "items": items, "title": title,
                            "error": " | ".join(results["err"]) if not items else "",
                            "warnings": results["err"]}, tries=6)
    log(f"analysis done: {len(items)} item(s)")


# ---------------------------------------------------------------- download with yt-dlp
def absolutize(text, base):
    out = []
    for line in text.splitlines():
        t = line.strip()
        if t and not t.startswith("#"):
            out.append(urllib.parse.urljoin(base, t))
        elif 'URI="' in t:
            out.append(re.sub(r'URI="([^"]+)"', lambda mm: 'URI="%s"' % urllib.parse.urljoin(base, mm.group(1)), t))
        else:
            out.append(line)
    return "\n".join(out) + "\n"


def write_local(bodies, item, tmp):
    lm = item.get("local_media")
    if not lm or lm not in (bodies or {}):
        return None
    p = tmp / "local.m3u8"
    p.write_text(absolutize(bodies[lm], lm), encoding="utf-8")
    return p


def build_cmd(url, name, out, tmp, fmt, headers, cookies_txt, local, source):
    cfg = CTX["cfg"]
    cmd = YTDLP() + ["--newline", "--progress", "--no-colors", "--no-playlist", "--no-mtime",
                     "--continue", "--ignore-config", "--paths", "home:" + str(out), "--paths", "temp:" + str(tmp),
                     "-o", name.replace("%", "%%") + ".%(ext)s", "--merge-output-format", "mp4/mkv",
                     "--concurrent-fragments", str(int(cfg.get("frag") or 10)),
                     "--retries", "20", "--fragment-retries", "50", "--retry-sleep", "fragment:2",
                     "--progress-template", CTX["prog"], "--user-agent", headers.get("user-agent") or UA()]
    if headers.get("referer"):
        cmd += ["--referer", headers["referer"]]
    if headers.get("origin"):
        cmd += ["--add-header", "Origin:" + headers["origin"]]
    if cookies_txt:
        cp = tmp / "cookies.txt"
        cp.write_text(cookies_txt, encoding="utf-8")
        cmd += ["--cookies", str(cp)]
    if fmt:
        cmd += ["-f", fmt]
    if source in ("browser", "direct") and can_impersonate():
        cmd += ["--impersonate", "chrome"]
    sp = float(cfg.get("speed_mb") or 0)
    if sp > 0:
        cmd += ["--limit-rate", f"{int(sp * 1024)}K"]
    if local and local.exists():
        cmd += ["--enable-file-urls"]
        url = "file://" + str(local)
    return cmd + ["--", url]


def run_stream(job):
    rep, UserError = CTX["rep"], CTX["UserError"]
    o = job.get("opts") or {}
    source = o.get("source") or "direct"
    work = CTX["work"]
    out, tmp = work / "out", work / "tmp"
    shutil.rmtree(out, ignore_errors=True)
    out.mkdir(parents=True, exist_ok=True)
    tmp.mkdir(parents=True, exist_ok=True)
    folder = o.get("subdir") or ""
    name = safe_name(job.get("name") or job.get("title") or os.path.basename(urllib.parse.urlparse(job["url"]).path) or "video")
    height = o.get("height") or 0
    url, headers = job["url"], dict(o.get("headers") or {})
    cookies_txt, local = "", None
    page_url = o.get("page_url")

    if source == "browser" and page_url:
        # the link captured during analysis was made for another machine: capture a fresh one here
        rep.set(stage="Getting a fresh link from the site...")
        try:
            cands, _t, cookies, bodies = sniff(page_url, lambda s: rep.set(stage=s))
            items = enrich(cands, cookies, bodies)
            m = pick_match(o.get("fp") or {}, items)
            if m:
                url, headers = m["url"], dict(m.get("headers") or {})
                CTX["mask"](url)
                cookies_txt = cookies_to_netscape(cookies)
                local = write_local(bodies, m, tmp)
                log("[stream] got a fresh link")
            else:
                log("[stream] matching video not found again on the page, using the old link")
        except Exception as e:
            log("[stream] refresh failed:", str(e)[:200])
    elif source == "yt-dlp" and CTX.get("cookies"):
        cookies_txt = CTX["cookies"]

    fmt = "bv*+ba/b" if source == "direct" else fmt_for_height(height)
    rep.set(stage="Downloading", phase="download")
    cmd = build_cmd(url, name, out, tmp, fmt, headers, cookies_txt, local, source)
    rc, err, _ = CTX["run_ytdlp"](cmd)
    if CTX["stop"].is_set():
        return []
    if rc == 0:
        files = sorted((f for f in out.rglob("*") if f.is_file()), key=lambda f: -f.stat().st_size)
        if files:
            return [(f, folder) for f in files]
        err = err or "yt-dlp produced no file"
    err = err or f"yt-dlp stopped with code {rc}"
    blocked = bool(re.search(r"HTTP Error 4\d\d|Gone|Forbidden|impersonat|403", err))
    if source == "browser" and page_url and CTX["cfg"].get("browser_fallback", True):
        log(f"[stream] yt-dlp failed ({err[:80]}) -> browser download mode")
        shutil.rmtree(out, ignore_errors=True)
        out.mkdir(parents=True, exist_ok=True)
        final = browser_download(job, page_url, name, height, out)
        return [(final, folder)]
    raise UserError(err[:300], retry=not blocked)


# ---------------------------------------------------------------- browser download mode
JS_FETCH = """async (items) => {
  const out = new Array(items.length);
  await Promise.all(items.map(async (it, i) => {
    try {
      const r = await fetch(it.u, {headers: it.h || {}, cache: 'no-store'});
      if (!r.ok && r.status !== 206) { out[i] = {s: r.status}; return; }
      const b = new Uint8Array(await r.arrayBuffer());
      let s = ''; const C = 0x8000;
      for (let k = 0; k < b.length; k += C) s += String.fromCharCode.apply(null, b.subarray(k, k + C));
      out[i] = {s: r.status, b: btoa(s)};
    } catch (e) { out[i] = {s: 0, e: String(e)}; }
  }));
  return out;
}"""
JS_POOL = """async ({items, conc, retries}) => {
  let next = 0, stop = false, fatal = null, retried = 0, codes = {};
  async function one(it) {
    for (let a = 0; a <= retries; a++) {
      try {
        const r = await fetch(it.u, {headers: it.h || {}, cache: 'no-store'});
        if (r.status === 416) return {s: 416, b: ''};
        if (r.ok || r.status === 206) {
          const b = new Uint8Array(await r.arrayBuffer());
          let s = ''; const C = 0x8000;
          for (let k = 0; k < b.length; k += C) s += String.fromCharCode.apply(null, b.subarray(k, k + C));
          return {s: r.status, b: btoa(s)};
        }
        codes[r.status] = (codes[r.status] || 0) + 1;
        if (a === retries) return {s: r.status, e: 'HTTP ' + r.status};
      } catch (e) { codes['net'] = (codes['net'] || 0) + 1; if (a === retries) return {s: 0, e: String(e)}; }
      retried++;
      if (stop) return {s: 0, e: 'stopped'};
      await new Promise(res => setTimeout(res, 1500 * (a + 1)));
    }
  }
  async function worker() {
    while (!stop && next < items.length) {
      const it = items[next++];
      const res = await one(it);
      if (stop) break;
      const ans = await window.__sdl_save(it.k, res.s, res.b === undefined ? null : res.b, res.e || '');
      if (ans === 'stop') stop = true;
      else if (ans === 'fatal') { stop = true; fatal = res.e || ('HTTP ' + res.s); }
    }
  }
  await Promise.all(Array.from({length: Math.min(conc, items.length)}, worker));
  return {fatal, retried, codes};
}"""


class DLStop(Exception):
    pass


def check_stop():
    if CTX["stop"].is_set():
        raise DLStop()


class BrowserFetcher:
    """Downloads URLs with fetch() inside the page frame that played the video."""

    def __init__(self, frames, page=None):
        self.frames = [f for f in frames if f is not None]
        self.i = 0
        self.handler = None
        if page is not None:
            page.expose_function("__sdl_save", self._save)

    def _save(self, k, st, b64, err):
        try:
            return self.handler(k, st, b64, err) if self.handler else "stop"
        except Exception as e:
            log("[browser] save callback:", e)
            return "fatal"

    def frame(self):
        return self.frames[self.i]

    def get(self, reqs):
        payload = [{"u": r, "h": {}} if isinstance(r, str) else {"u": r[0], "h": r[1]} for r in reqs]
        last = None
        for k in range(self.i, len(self.frames)):
            try:
                res = self.frames[k].evaluate(JS_FETCH, payload)
            except Exception as e:
                last = str(e)
                continue
            if all(x.get("s") == 0 for x in res) and k + 1 < len(self.frames):
                last = res[0].get("e")
                continue
            self.i = k
            return [(x.get("s", 0), base64.b64decode(x["b"]) if x.get("b") is not None else None, x.get("e"))
                    for x in res]
        return [(0, None, last or "no usable frame")] * len(reqs)

    def text(self, url):
        st, b, e = self.get([url])[0]
        if b is None:
            raise RuntimeError(f"Fetching a playlist failed (status {st} {e or ''})")
        return b.decode("utf-8", "replace")


class Progress:
    def __init__(self, total_units, total_bytes=None):
        self.units, self.tbytes = total_units, total_bytes
        self.done, self.bytes = 0, 0
        self.samples = []

    def add(self, units, nbytes, counted=True):
        self.done += units
        self.bytes += nbytes
        now = time.time()
        if counted:
            self.samples.append((now, nbytes))
        self.samples = [x for x in self.samples if now - x[0] < 10]
        span = max(1.0, now - self.samples[0][0]) if self.samples else 1.0
        speed = sum(x[1] for x in self.samples) / span if self.samples else 0
        pct = self.done / self.units * 100 if self.units else None
        total = self.tbytes or (self.bytes / self.done * self.units if self.done else 0)
        eta = (total - self.bytes) / speed if speed and total else None
        CTX["rep"].set(phase="download", stage="Browser mode: downloading pieces",
                       pct=round(min(pct, 99.9), 1) if pct is not None else None,
                       done=self.bytes, total=total, speed=speed, eta=eta)


def hls_attr(line, key):
    m = re.search(key + r'=("([^"]*)"|[^,]*)', line)
    return (m.group(2) if m.group(2) is not None else m.group(1)) if m else None


def _write_part(path, data):
    with open(str(path) + ".part", "wb") as f:
        f.write(data)
    os.replace(str(path) + ".part", path)


def fetch_parts(fetcher, jobs_list, prog, conc):
    """jobs_list: [(url_or_(url,headers), path)] -> downloads missing files in parallel."""
    todo = []
    for req, path in jobs_list:
        if os.path.exists(path) and os.path.getsize(path) > 0:
            prog.add(1, os.path.getsize(path), counted=False)
        else:
            todo.append((req, path))
    if not todo:
        return
    check_stop()
    first_req, first_path = todo[0]
    for attempt in range(4):
        st, data, err = fetcher.get([first_req])[0]
        if st == 416:
            data = b""
        if data is not None and st in (200, 206, 416):
            _write_part(first_path, data)
            prog.add(1, len(data))
            break
        check_stop()
        if attempt == 3:
            raise RuntimeError(f"Segment download failed (status {st} {err or ''})")
        time.sleep(2 + attempt * 2)
    rest = todo[1:]
    if not rest:
        return
    paths = [p for _, p in rest]
    errors = []

    def handler(k, st, b64, err):
        if CTX["stop"].is_set():
            return "stop"
        if st in (200, 206, 416) and b64 is not None:
            data = base64.b64decode(b64) if b64 else b""
            _write_part(paths[k], data)
            prog.add(1, len(data))
            return "ok"
        errors.append(f"status {st} {err}")
        return "fatal"

    fetcher.handler = handler
    items = []
    for k, (req, _) in enumerate(rest):
        u, h = (req, {}) if isinstance(req, str) else req
        items.append({"u": u, "h": h, "k": k})
    log(f"[browser] {len(items)} parts, {conc} parallel connections")
    try:
        res = fetcher.frame().evaluate(JS_POOL, {"items": items, "conc": conc, "retries": 5})
    finally:
        fetcher.handler = None
    check_stop()
    if (res and res.get("fatal")) or errors:
        raise RuntimeError("Segment download failed (" + (errors[0] if errors else str(res.get("fatal"))) + ")")
    missing = [p for p in paths if not os.path.exists(p)]
    if missing:
        raise RuntimeError(f"{len(missing)} segments could not be downloaded")


def hls_via_browser(item, fetcher, bodies, tmp, height, batch):
    url = item["url"]
    text = bodies.get(url) or fetcher.text(url)
    audio_url = None
    if "#EXT-X-STREAM-INF" in text:
        lines = [x.strip() for x in text.splitlines()]
        variants, audio = [], {}
        for i, l in enumerate(lines):
            if l.startswith("#EXT-X-MEDIA") and hls_attr(l, "TYPE") == "AUDIO" and hls_attr(l, "URI"):
                g = hls_attr(l, "GROUP-ID")
                if g not in audio or hls_attr(l, "DEFAULT") == "YES":
                    audio[g] = urllib.parse.urljoin(url, hls_attr(l, "URI"))
            if l.startswith("#EXT-X-STREAM-INF"):
                uri = next((x for x in lines[i + 1:] if x and not x.startswith("#")), None)
                res = hls_attr(l, "RESOLUTION")
                h = int(res.split("x")[1]) if res and "x" in res else 0
                bw = int(hls_attr(l, "BANDWIDTH") or 0)
                if uri:
                    variants.append((h, bw, urllib.parse.urljoin(url, uri), hls_attr(l, "AUDIO")))
        if not variants:
            raise RuntimeError("The playlist is empty")
        cand = [v for v in variants if height and v[0] and v[0] <= int(height)] or variants
        h, bw, vurl, ag = max(cand, key=lambda v: (v[0], v[1]))
        audio_url = audio.get(ag) if ag else None
        log(f"[browser] variant {h or '?'}p")
        url, text = vurl, bodies.get(vurl) or fetcher.text(vurl)
    tracks = [("v", url, text)]
    if audio_url:
        tracks.append(("a", audio_url, bodies.get(audio_url) or fetcher.text(audio_url)))

    local_lists, all_parts = [], []
    for tag, base, body in tracks:
        if m3u8_drm(body):
            raise CTX["UserError"]("This video is DRM protected and cannot be downloaded", retry=False)
        out, n = [], 0
        for line in body.splitlines():
            t = line.strip()
            if not t:
                continue
            if t.startswith(("#EXT-X-KEY", "#EXT-X-MAP")) and 'URI="' in t:
                ku = urllib.parse.urljoin(base, hls_attr(t, "URI"))
                kp = os.path.join(tmp, f"{tag}_{'key' if 'KEY' in t else 'init'}{n}.bin")
                n += 1
                all_parts.append((ku, kp))
                t = re.sub(r'URI="[^"]*"', 'URI="%s"' % kp, t)
                out.append(t)
            elif t.startswith("#"):
                out.append(t)
            else:
                sp = os.path.join(tmp, f"{tag}_{n:06d}.seg")
                n += 1
                all_parts.append((urllib.parse.urljoin(base, t), sp))
                out.append(sp)
        lp = os.path.join(tmp, f"{tag}.m3u8")
        with open(lp, "w", encoding="utf-8") as f:
            f.write("\n".join(out) + "\n")
        local_lists.append(lp)
    prog = Progress(len(all_parts))
    fetch_parts(fetcher, all_parts, prog, batch)
    return local_lists


def file_via_browser(item, fetcher, tmp, batch):
    CH = 4 * 1024 * 1024
    size = item.get("size")
    if not size:
        try:
            pr = fetcher.frame().evaluate(JS_PROBE, item["url"])
            m = re.search(r"/(\d+)$", (pr or {}).get("cr") or "")
            if m:
                size = int(m.group(1))
        except Exception:
            pass
    if size:
        n = (size + CH - 1) // CH
        parts = [((item["url"], {"Range": f"bytes={k * CH}-{min(size, (k + 1) * CH) - 1}"}),
                  os.path.join(tmp, f"c_{k:06d}.bin")) for k in range(n)]
        fetch_parts(fetcher, parts, Progress(n, size), batch)
        return [p for _, p in parts]
    prog = Progress(0, None)
    k, parts, done = 0, [], False
    while not done:
        check_stop()
        group = []
        for _ in range(batch):
            p = os.path.join(tmp, f"c_{k:06d}.bin")
            group.append(((item["url"], {"Range": f"bytes={k * CH}-{(k + 1) * CH - 1}"}), p, k))
            k += 1
        fetch_parts(fetcher, [(r, p) for r, p, _ in group], prog, batch)
        for _, p, _ in group:
            parts.append(p)
            sz = os.path.getsize(p)
            if sz > CH:          # server ignored Range and sent the whole file
                parts = [p]
                done = True
                break
            if sz < CH:          # short chunk = end of file
                done = True
                break
    return parts


def browser_download(job, page_url, name, height, out):
    o = job.get("opts") or {}
    rep = CTX["rep"]
    rep.set(stage="Browser mode: opening the page...")
    tmp = CTX["work"] / "browser"
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir(parents=True, exist_ok=True)
    batch = max(2, min(32, int(CTX["cfg"].get("frag") or 10)))

    def work(page, cands, cookies, bodies, frame_of):
        check_stop()
        for fr in page.frames:
            try:
                fr.evaluate(JS_PAUSE)
            except Exception:
                pass
        items = enrich(cands, cookies, bodies)
        it = pick_match(o.get("fp") or {}, items)
        if not it:
            raise CTX["UserError"]("No video was found on the page")
        frames = [frame_of.get(it["url"])] + list(page.frames)
        seen, uniq = set(), []
        for f in frames:
            if f is not None and id(f) not in seen:
                seen.add(id(f))
                uniq.append(f)
        fetcher = BrowserFetcher(uniq, page)
        rep.set(stage="Browser mode: downloading pieces...")
        if it["kind"] == "hls":
            return "hls", hls_via_browser(it, fetcher, bodies, str(tmp), height, batch)
        if it["kind"] == "file":
            return "file", file_via_browser(it, fetcher, str(tmp), batch)
        raise CTX["UserError"]("This stream type (DASH) is not supported in browser mode", retry=False)

    kind, data = sniff(page_url, lambda s: rep.set(stage=s), on_ready=work)
    check_stop()
    rep.set(stage="Building the final file...", speed=0, eta=None)
    out_tmp = tmp / "out.mp4"
    if kind == "hls":
        cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
        for lp in data:
            cmd += ["-allowed_extensions", "ALL", "-protocol_whitelist", "file,crypto,data", "-i", lp]
        cmd += ["-map", "0:v?", "-map", ("1:a?" if len(data) > 1 else "0:a?"), "-c", "copy",
                "-bsf:a", "aac_adtstoasc", "-movflags", "+faststart", str(out_tmp)]
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode != 0:
            i = cmd.index("-bsf:a")
            r = subprocess.run(cmd[:i] + cmd[i + 2:], capture_output=True, text=True)
        if r.returncode != 0:
            log("[ffmpeg]", r.stderr[-500:])
            raise RuntimeError("Merging the pieces with ffmpeg failed")
    else:
        with open(out_tmp, "wb") as dst:
            for p in data:
                with open(p, "rb") as f:
                    shutil.copyfileobj(f, dst, 4 * 1024 * 1024)
    final = out / f"{name}.mp4"
    shutil.move(str(out_tmp), final)
    shutil.rmtree(tmp, ignore_errors=True)
    return final
