#!/usr/bin/env python3
"""Lagor runner - runs inside GitHub Actions.

The Cloudflare Worker (the panel) starts this workflow with a job id. This script asks
the Worker for the job, downloads it (aria2 / yt-dlp / browser), cuts the result into
19 MB pieces, posts them to the private Telegram storage channel and tells the Worker
where they are. The Worker streams the pieces back as one file for 12 hours.

Usage (from the workflow):
  python3 runner/lagor.py          -> do the job
  python3 runner/lagor.py failed   -> tell the panel the GitHub job crashed
"""
import hashlib
import json
import math
import os
import random
import re
import secrets
import shutil
import signal
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

try:
    with open(os.environ.get("GITHUB_EVENT_PATH") or "/nonexistent", encoding="utf-8") as _f:
        P = json.load(_f).get("client_payload") or {}
except Exception:
    P = json.loads(os.environ.get("LAGOR_PAYLOAD") or "{}")   # local tests

ID = str(P.get("id") or "")
KIND = str(P.get("kind") or "")
ATTEMPT = int(P.get("attempt") or 0)
BASE = str(P.get("base") or "").rstrip("/")
KEY = os.environ.get("LAGOR_KEY", "")
RUN_ID = os.environ.get("GITHUB_RUN_ID", "0")
TG_API = os.environ.get("LAGOR_TG_API", "https://api.telegram.org")
WORK = Path(os.environ.get("RUNNER_TEMP") or "/tmp") / "lagor"
DEADLINE = time.time() + 325 * 60          # GitHub stops the job at 340 minutes

MiB = 1024 * 1024
GiB = 1024 * MiB
CHUNK = 19 * MiB                           # under the 20 MB limit of the Bot API getFile
KEEP_HOURS = 12                           # set from the panel (0 = keep until deleted)
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

VIDEO_EXT = {"mp4", "mkv", "mov", "webm", "avi", "m4v", "3gp", "flv", "wmv", "mpeg", "mpg", "m2ts", "mts", "ts"}
AUDIO_EXT = {"mp3", "m4a", "flac", "ogg", "oga", "opus", "wav", "aac"}
KNOWN_EXT = VIDEO_EXT | AUDIO_EXT | {
    "jpg", "jpeg", "png", "webp", "gif", "bmp", "zip", "rar", "7z", "tar", "gz", "xz", "bz2", "apk",
    "apks", "xapk", "exe", "msi", "dmg", "iso", "img", "bin", "pdf", "epub", "doc", "docx", "xls",
    "xlsx", "ppt", "pptx", "txt", "srt", "ass", "vtt", "json", "csv", "ipa", "deb", "rpm", "torrent"}
NO_RETRY = re.compile(r"unavailable|private video|sign in|not a bot|members-only|copyright|removed|"
                      r"unsupported url|requires authentication|age-restricted|login required|no video|"
                      r"drm protected|HTTP Error 404|HTTP Error 410|not enough space", re.I)

JOB, CFG, BOT_TOKEN, STORE, COOKIES = {}, {}, "", "", ""
UPLOAD_LOCK_HELD = False
SECRETS = set()
PROCS = []
STOP = threading.Event()


class UserError(Exception):
    """An error shown in the panel as-is. retry=False skips auto resume."""

    def __init__(self, msg, retry=True):
        super().__init__(msg)
        self.retry = retry


# ---------------------------------------------------------------- logging / secrets
def mask(value):
    value = str(value or "").strip()
    if len(value) >= 6 and value not in SECRETS:
        SECRETS.add(value)
        if os.environ.get("GITHUB_ACTIONS"):
            print(f"::add-mask::{value}", flush=True)


def redact(text):
    text = str(text)
    for s in sorted(SECRETS, key=len, reverse=True):
        text = text.replace(s, "***")
    return text


def log(*a):
    print(time.strftime("%H:%M:%S"), redact(" ".join(str(x) for x in a)), flush=True)


def human(n):
    n = float(n or 0)
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024 or unit == "TB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.2f} {unit}"
        n /= 1024


# ---------------------------------------------------------------- talking to the panel
def hook(path, body, tries=4, timeout=30):
    data = json.dumps({"id": ID, "attempt": ATTEMPT, **body}).encode()
    last = None
    for attempt in range(tries):
        req = urllib.request.Request(BASE + path, data=data, method="POST", headers={
            "Content-Type": "application/json", "X-Lagor-Key": KEY, "User-Agent": "lagor-runner"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            last = f"HTTP {e.code}"
            if e.code == 403:
                log("The panel refused the key: the LAGOR_KEY secret does not match Account -> Setup")
                return {"stop": True, "forbidden": True}
            if e.code < 500:
                break
        except Exception as e:
            last = repr(e)
        time.sleep(2 + attempt * 2)
    log(f"[hook] {path} failed: {last}")
    return {}


def stop_now(reason="stopped from the panel"):
    log(f"[stop] {reason}")
    STOP.set()
    for p in list(PROCS):
        try:
            os.killpg(os.getpgid(p.pid), signal.SIGTERM)
        except Exception:
            pass
    time.sleep(2)
    for p in list(PROCS):
        try:
            os.killpg(os.getpgid(p.pid), signal.SIGKILL)
        except Exception:
            pass
    os._exit(0)


def popen(cmd, **kw):
    p = subprocess.Popen(cmd, start_new_session=True, **kw)
    PROCS.append(p)
    return p


class Reporter:
    """Sends progress to the panel every few seconds; the answer can tell us to stop."""

    def __init__(self):
        self.s = {"phase": "download", "stage": "Preparing..."}
        self.lock = threading.Lock()
        self.dirty = True
        self.last = 0.0
        threading.Thread(target=self.loop, daemon=True).start()

    def set(self, **kw):
        with self.lock:
            self.s.update(kw)
            self.dirty = True

    def loop(self):
        while True:
            time.sleep(1)
            if time.time() > DEADLINE:
                fail("The job took longer than GitHub allows (about 5.5 hours)", retry=False)
                os._exit(0)
            now = time.time()
            if now - self.last < 4 and not (self.dirty and now - self.last >= 2):
                continue
            with self.lock:
                body = dict(self.s)
                self.dirty = False
            self.last = now
            r = hook("/hook/progress", body, tries=1, timeout=15)
            if r.get("stop"):
                stop_now()


REP = None


class Meter:
    """Average speed over the last 8 seconds."""

    def __init__(self):
        self.samples = []

    def __call__(self, done):
        now = time.time()
        self.samples.append((now, done))
        self.samples = [s for s in self.samples if now - s[0] <= 8]
        if len(self.samples) < 2:
            return 0.0
        (t0, d0), (t1, d1) = self.samples[0], self.samples[-1]
        return max(0.0, (d1 - d0) / max(t1 - t0, 0.001))


def eta(total, done, speed):
    return (total - done) / speed if speed > 0 and total and total > done else None


def fail(msg, retry=True):
    hook("/hook/fail", {"error": str(msg)[:400], "retry": retry})


# ---------------------------------------------------------------- disk
def free_bytes():
    WORK.mkdir(parents=True, exist_ok=True)
    return shutil.disk_usage(WORK).free


def ensure_space(need):
    if free_bytes() > need + GiB:
        return True
    REP and REP.set(stage="Freeing disk space on the GitHub runner...")
    for d in ("/usr/share/dotnet", "/usr/local/lib/android", "/opt/ghc", "/usr/local/.ghcup",
              "/opt/hostedtoolcache/CodeQL", "/usr/share/swift", "/usr/local/share/boost",
              "/usr/local/share/powershell", "/opt/az"):
        subprocess.run(["sudo", "rm", "-rf", d], capture_output=True)
    subprocess.run(["sudo", "docker", "system", "prune", "-af"], capture_output=True)
    log(f"[disk] free after cleanup: {human(free_bytes())}")
    return free_bytes() > need + GiB


# ---------------------------------------------------------------- names
def safe_name(name, limit=180):
    name = os.path.basename(str(name or "").replace("\\", "/"))
    name = re.sub(r'[\x00-\x1f<>:"/\\|?*]', "_", name).strip(" .")
    return name[:limit].strip() or ""


def has_known_ext(name):
    return os.path.splitext(name)[1].lower().lstrip(".") in KNOWN_EXT


def url_basename(url):
    try:
        return urllib.parse.unquote(Path(urllib.parse.urlparse(url).path).name)
    except Exception:
        return ""


# ---------------------------------------------------------------- Telegram storage (same layout as demonfile2link)
def sleep_interruptible(seconds):
    end = time.time() + max(0.0, float(seconds))
    while True:
        if STOP.is_set():
            raise RuntimeError("stopped")
        left = end - time.time()
        if left <= 0:
            return
        time.sleep(min(1.0, left))


def tg_permanent(msg):
    return bool(re.search(
        r"unauthorized|forbidden|chat not found|bot was blocked|bot is not a member|"
        r"have no rights|invalid bot token|bot token.*invalid", str(msg), re.I))


def bot_call(method, data=None, files=None, tries=8):
    """Telegram Bot API call with flood-aware backoff.

    Transient failures (network, 429/flood, 5xx) are retried with growing
    delays; only clearly permanent errors (bad token/chat/rights) give up
    early. Callers that upload pieces add their own resume rounds on top, so
    a piece that still fails here is retried later instead of failing the
    whole job and forcing a fresh download.
    """
    import requests
    last = ""
    for attempt in range(tries):
        if STOP.is_set():
            raise RuntimeError("stopped")
        try:
            r = requests.post(f"{TG_API}/bot{BOT_TOKEN}/{method}", data=data, files=files, timeout=(30, 900))
            j = r.json()
        except Exception as e:
            last = redact(repr(e))[:200]
            if attempt + 1 < tries:
                sleep_interruptible(min(60, 3 * 2 ** attempt) + random.uniform(0, 2))
            continue
        if j.get("ok"):
            return j["result"]
        retry = (j.get("parameters") or {}).get("retry_after")
        last = j.get("description", str(j))[:200]
        if retry:
            wait = min(int(retry) + 1, 900)
            log(f"[telegram] {method}: flood wait {retry}s")
            if attempt + 1 < tries:
                sleep_interruptible(wait + random.uniform(0, 2))
            continue
        if r.status_code in (400, 401, 403, 404) or tg_permanent(last):
            break
        if attempt + 1 < tries:
            sleep_interruptible(min(60, 3 * 2 ** attempt) + random.uniform(0, 2))
    raise UserError(f"Telegram {method} failed: {last}", retry=not tg_permanent(last))


def acquire_upload(name):
    """Wait for the panel-wide upload turn.

    Only one runner uploads to the Telegram storage channel at a time, no
    matter how many downloads run in parallel. Other runners keep their
    downloaded file on disk and wait here (heartbeats keep flowing through
    Reporter), instead of flooding the bot/channel together and erroring.
    Returns False when an older panel without the lock endpoint answers, so
    a mixed-version rollout still uploads instead of deadlocking.
    """
    global UPLOAD_LOCK_HELD
    while True:
        if STOP.is_set():
            raise RuntimeError("stopped")
        if time.time() > DEADLINE - 600:
            raise UserError("Timed out waiting for the upload turn; the download is kept "
                            "in the panel queue and will resume automatically")
        r = hook("/hook/upload-acquire", {}, tries=2, timeout=15)
        if r.get("ok"):
            UPLOAD_LOCK_HELD = True
            return True
        if r.get("stop"):
            stop_now()
        if not r:
            log("[upload] panel has no upload lock yet; uploading without it")
            return False
        REP.set(phase="upload", stage=f"Waiting for upload turn ({name})...")
        wait = r.get("wait") or 15
        sleep_interruptible(max(5, min(20, float(wait))) + random.uniform(0, 3))


def release_upload():
    global UPLOAD_LOCK_HELD
    if not UPLOAD_LOCK_HELD:
        return
    UPLOAD_LOCK_HELD = False
    hook("/hook/upload-release", {}, tries=2, timeout=15)


def upload_file(path, folder, done_before, grand_total, meter):
    """Post one file to the storage channel in pieces, then register it.

    Every uploaded piece is checkpointed in the panel as soon as it lands.
    If Telegram errors mid-upload, only the missing pieces are retried --
    in this same run while the downloaded file is still on disk, and on a
    later attempt from the checkpoint -- never the whole download again.
    """
    size = path.stat().st_size
    name = path.name
    n = max(1, math.ceil(size / CHUNK))
    out = [None] * n
    src = JOB.get("url") or JOB.get("title") or ""
    fp = hashlib.sha256(f"{ID}|{src}|{folder}|{name}|{size}|{CHUNK}".encode()).hexdigest()[:24]
    key = f"{ID}:{fp}"

    def expected(i):
        return min(CHUNK, size - i * CHUNK)

    state = hook("/hook/upload-state",
                 {"key": key, "name": name, "folder": folder, "size": size, "chunk": CHUNK},
                 tries=4, timeout=15)
    for k, v in (state.get("pieces") or {}).items():
        try:
            i = int(k)
            if 0 <= i < n and v and str(v[0]) and int(v[2]) == expected(i):
                out[i] = (str(v[0]), int(v[1]), int(v[2]))
        except Exception:
            continue
    resumed = sum(1 for x in out if x)
    if resumed:
        log(f"[upload] {name}: resuming, {resumed}/{n} pieces already in Telegram")
    sent = {"bytes": sum(x[2] for x in out if x)}
    lock = threading.Lock()
    manifest_state = state.get("manifest") or {}
    mfid = str(manifest_state.get("mfid") or "")
    mpath = str(manifest_state.get("mpath") or "")
    manifest_mid = int(manifest_state.get("mid") or 0)

    def progress(stage=None):
        with lock:
            done = done_before + sent["bytes"]
            sp = meter(done)
            REP.set(phase="upload",
                    stage=stage or f"Uploading to Telegram ({sum(1 for x in out if x)}/{n} pieces)",
                    done=done, total=grand_total, speed=sp, eta=eta(grand_total, done, sp),
                    pct=done * 100 / grand_total if grand_total else None)

    def checkpoint_piece(i):
        return bool(hook("/hook/upload-piece",
                         {"key": key, "name": name, "folder": folder, "size": size,
                          "chunk": CHUNK, "chat": STORE, "index": i, "piece": list(out[i])},
                         tries=3, timeout=15))

    def checkpoint_all():
        pieces = {str(i): list(out[i]) for i in range(n) if out[i]}
        return bool(hook("/hook/upload-piece",
                         {"key": key, "name": name, "folder": folder, "size": size,
                          "chunk": CHUNK, "chat": STORE, "pieces": pieces},
                         tries=4, timeout=15))

    def send_one(i):
        with open(path, "rb") as f:
            f.seek(i * CHUNK)
            data = f.read(CHUNK)
        m = bot_call("sendDocument", {"chat_id": STORE, "disable_notification": "true",
                                      "disable_content_type_detection": "true"},
                     {"document": (f"{i:04d}.bin", data, "application/octet-stream")}, tries=4)
        return (m["document"]["file_id"], m["message_id"],
                m["document"].get("file_size") or len(data))

    progress()
    round_no = 0
    while True:
        missing = [i for i in range(n) if not out[i]]
        if not missing:
            break
        failures = []
        permanent = None
        # Two pieces in flight at most, and the panel lock guarantees this
        # runner is the only uploader: no more multi-job upload floods.
        with ThreadPoolExecutor(2) as pool:
            futs = {pool.submit(send_one, i): i for i in missing}
            for fut in as_completed(futs):
                i = futs[fut]
                try:
                    out[i] = fut.result()
                except Exception as e:
                    failures.append((i, e))
                    if tg_permanent(e):
                        permanent = e
                    continue
                with lock:
                    sent["bytes"] += out[i][2]
                if not checkpoint_piece(i):
                    log(f"[upload] piece {i + 1}/{n} uploaded; checkpoint will be re-sent")
                progress()
        if permanent is not None:
            raise UserError(str(permanent), retry=False)
        missing = [i for i in range(n) if not out[i]]
        if not missing:
            break
        done_pieces = n - len(missing)
        if time.time() > DEADLINE - 300:
            raise UserError(f"Upload interrupted at {done_pieces}/{n} pieces; progress is "
                            "saved and the resume uploads only the missing pieces")
        wait = min(60, 10 * 2 ** round_no) + random.uniform(0, 5)
        round_no += 1
        log(f"[upload] {len(failures)} piece(s) failed "
            f"({failures[0][1] if failures else 'unknown'}); "
            f"resuming missing pieces in {wait:.0f}s, no re-download")
        progress(stage=f"Upload interrupted ({done_pieces}/{n} pieces saved). "
                       f"Resuming missing pieces in {wait:.0f}s...")
        sleep_interruptible(wait)

    # Finalize (paths -> manifest -> register) with its own resume rounds:
    # pieces are already in Telegram, so a failure here must never send the
    # job back to downloading.
    round_no = 0
    while True:
        try:
            checkpoint_all()
            with ThreadPoolExecutor(3) as pool:
                paths = list(pool.map(
                    lambda c: bot_call("getFile", {"file_id": c[0]}, tries=8)["file_path"], out))
            exp = int(time.time() + KEEP_HOURS * 3600) if KEEP_HOURS else 4102444800
            if not mfid:
                manifest = {"v": 1, "n": name, "s": size, "c": CHUNK, "e": exp,
                            "p": [[p, c[0], c[2]] for p, c in zip(paths, out)]}
                mres = bot_call("sendDocument",
                                {"chat_id": STORE, "disable_notification": "true",
                                 "disable_content_type_detection": "true"},
                                {"document": ("manifest.json", json.dumps(manifest).encode(),
                                              "application/json")}, tries=8)
                mfid = mres["document"]["file_id"]
                manifest_mid = mres["message_id"]
                mpath = ""
                hook("/hook/upload-manifest",
                     {"key": key, "manifest": {"mfid": mfid, "mpath": mpath, "mid": manifest_mid}},
                     tries=3, timeout=15)
            if not mpath:
                mpath = bot_call("getFile", {"file_id": mfid}, tries=8)["file_path"]
                hook("/hook/upload-manifest",
                     {"key": key, "manifest": {"mfid": mfid, "mpath": mpath, "mid": manifest_mid}},
                     tries=3, timeout=15)
            ids = [c[1] for c in out] + ([manifest_mid] if manifest_mid else [])
            r = hook("/hook/file",
                     {"file": {"name": name, "folder": folder, "size": size, "mfid": mfid,
                               "mpath": mpath, "ids": ids, "chat": STORE, "exp": exp,
                               "upload_key": key}},
                     tries=8)
            if not r:
                raise UserError("Could not register the uploaded file in the panel")
            break
        except Exception as e:
            if STOP.is_set():
                raise
            if tg_permanent(e):
                raise UserError(str(e), retry=False)
            if time.time() > DEADLINE - 180:
                raise UserError(f"Upload finished ({n}/{n} pieces in Telegram) but registering "
                                "it was interrupted; the resume reuses the saved pieces")
            wait = min(60, 10 * 2 ** round_no) + random.uniform(0, 5)
            round_no += 1
            log(f"[upload] finalizing interrupted ({e}); retrying in {wait:.0f}s, pieces are saved")
            progress(stage=f"Upload saved ({n}/{n} pieces). Finishing registration in {wait:.0f}s...")
            sleep_interruptible(wait)
    log(f"[upload] {name}: {human(size)} in {n} pieces"
        + (f" ({resumed} resumed)" if resumed else ""))
    return size


def upload_all(items):
    """items: [(path, folder)] -- uploaded one file at a time, panel-wide."""
    items = [(p, f) for p, f in items if p.exists() and p.is_file()]
    empty = [p for p, _ in items if p.stat().st_size == 0]
    items = [(p, f) for p, f in items if p.stat().st_size > 0]
    if empty:
        log(f"[upload] skipping {len(empty)} empty file(s)")
    if not items:
        raise UserError("The download produced no file")
    total = sum(p.stat().st_size for p, _ in items)
    REP.set(phase="upload", stage="Waiting for upload turn...", done=0, total=total,
            speed=0, eta=None, pct=0)
    meter = Meter()
    done = 0
    for p, folder in items:
        acquire_upload(p.name)
        try:
            done += upload_file(p, folder, done, total, meter)
        finally:
            release_upload()
        p.unlink(missing_ok=True)
    return total


# ---------------------------------------------------------------- aria2 (direct links and torrents)
class Aria2:
    def __init__(self, dl_dir, extra):
        self.secret = secrets.token_hex(12)
        self.port = 6800 + secrets.randbelow(500)
        dl_dir.mkdir(parents=True, exist_ok=True)
        cmd = ["aria2c", "--enable-rpc", f"--rpc-listen-port={self.port}", f"--rpc-secret={self.secret}",
               f"--dir={dl_dir}", "--quiet=true", "--file-allocation=none", "--check-certificate=false",
               "--auto-file-renaming=false", "--allow-overwrite=true", "--max-tries=10", "--retry-wait=3",
               "--connect-timeout=30", "--timeout=60", "--content-disposition-default-utf8=true",
               "--seed-time=0", "--bt-save-metadata=false", "--follow-torrent=mem", "--enable-dht=true",
               "--bt-enable-lpd=true", "--bt-max-peers=120", "--disk-cache=64M"] + extra
        self.errlog = open(WORK / "aria2.log", "w")
        self.proc = popen(cmd, stdout=self.errlog, stderr=subprocess.STDOUT)
        for _ in range(50):
            try:
                self.call("getVersion")
                return
            except Exception:
                time.sleep(0.2)
        raise RuntimeError("aria2 did not start")

    def call(self, method, *params):
        body = json.dumps({"jsonrpc": "2.0", "id": "l", "method": "aria2." + method,
                           "params": ["token:" + self.secret, *params]}).encode()
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/jsonrpc", data=body,
                                     headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=20) as r:
            res = json.loads(r.read())
        if "error" in res:
            raise RuntimeError(res["error"].get("message", "aria2 error"))
        return res["result"]

    def close(self):
        try:
            self.call("forceShutdown")
        except Exception:
            pass
        try:
            self.proc.wait(10)
        except Exception:
            self.proc.kill()


def aria2_watch(a, gid, label):
    """Polls aria2 until the download finishes. Returns the final tellStatus."""
    meter = Meter()
    keys = ["status", "totalLength", "completedLength", "downloadSpeed", "connections", "numSeeders",
            "errorMessage", "errorCode", "followedBy", "files", "bittorrent", "dir"]
    meta_seen = False
    while True:
        time.sleep(2)
        st = a.call("tellStatus", gid, keys)
        status = st.get("status")
        total, done = int(st.get("totalLength") or 0), int(st.get("completedLength") or 0)
        name = ((st.get("bittorrent") or {}).get("info") or {}).get("name") or ""
        files = st.get("files") or []
        is_meta = any("[METADATA]" in (f.get("path") or "") for f in files) or (not name and KIND == "tr" and not total)
        if status == "complete" and st.get("followedBy"):
            gid = st["followedBy"][0]           # magnet: metadata done, the real torrent starts
            meta_seen = True
            continue
        if status == "complete":
            return st
        if status == "error":
            msg = st.get("errorMessage") or f"aria2 error {st.get('errorCode')}"
            raise UserError(f"Download failed: {msg}")
        if status == "removed":
            raise UserError("Download was removed")
        sp = float(st.get("downloadSpeed") or 0) or meter(done)
        peers = int(st.get("connections") or 0)
        if KIND == "tr" and is_meta and not meta_seen:
            REP.set(phase="download", stage="Fetching torrent metadata...", done=0, total=0, speed=0,
                    eta=None, pct=None, peers=peers)
            continue
        if name:
            REP.set(title=name)
        REP.set(phase="download", stage=label, done=done, total=total, speed=sp, eta=eta(total, done, sp),
                pct=done * 100 / total if total else None, peers=peers if KIND == "tr" else None)


def speed_opt(mb):
    mb = float(mb or 0)
    return f"{int(mb * 1024)}K" if mb > 0 else "0"


def plain_download(url, dest):
    """Single connection fallback when aria2 is missing or failed."""
    import requests
    meter = Meter()
    with requests.get(url, headers={"User-Agent": UA}, stream=True, timeout=60, allow_redirects=True) as r:
        if r.status_code >= 400:
            raise UserError(f"The server answered HTTP {r.status_code}", retry=r.status_code >= 500)
        total = int(r.headers.get("content-length") or 0)
        if total and not ensure_space(total):
            raise UserError(f"The file ({human(total)}) is bigger than the free space on GitHub", retry=False)
        done = 0
        limit = float(CFG.get("speed_mb") or 0) * MiB
        t0 = time.time()
        with open(dest, "wb") as f:
            for chunk in r.iter_content(1 * MiB):
                if STOP.is_set():
                    raise RuntimeError("stopped")
                f.write(chunk)
                done += len(chunk)
                sp = meter(done)
                REP.set(phase="download", stage="Downloading", done=done, total=total, speed=sp,
                        eta=eta(total, done, sp), pct=done * 100 / total if total else None)
                if limit:
                    ahead = done / limit - (time.time() - t0)
                    if ahead > 0:
                        time.sleep(ahead)
        if total and done < total:
            raise UserError("The connection closed before the file was complete")


def name_from_headers(url):
    """File name the server suggests (Content-Disposition) or the URL's last part."""
    import requests
    cd, final = "", url
    try:
        r = requests.head(url, headers={"User-Agent": UA}, allow_redirects=True, timeout=20)
        if r.status_code < 400:
            cd, final = r.headers.get("content-disposition", ""), r.url
    except Exception:
        pass
    m = re.search(r"filename\*\s*=\s*[^']*''([^;]+)", cd, re.I)
    if m:
        return safe_name(urllib.parse.unquote(m.group(1).strip().strip('"')))
    m = re.search(r'filename\s*=\s*"?([^";]+)"?', cd, re.I)
    if m:
        return safe_name(m.group(1).strip())
    return safe_name(url_basename(final) or url_basename(url))


def run_direct():
    url = JOB["url"]
    name = safe_name(JOB.get("name") or "")
    if name and not has_known_ext(name):
        ext = os.path.splitext(url_basename(url))[1]
        if ext.lower().lstrip(".") in KNOWN_EXT:
            name += ext
    dl_dir = WORK / "dl"
    dl_dir.mkdir(parents=True, exist_ok=True)
    threads = max(1, min(16, int(CFG.get("threads") or 8)))
    REP.set(stage="Connecting...")
    if shutil.which("aria2c"):
        a = Aria2(dl_dir, [f"--max-overall-download-limit={speed_opt(CFG.get('speed_mb'))}"])
        try:
            opts = {"split": str(threads), "max-connection-per-server": str(threads), "min-split-size": "1M",
                    "user-agent": UA}
            if name:
                opts["out"] = name
            gid = a.call("addUri", [url], opts)
            st = aria2_watch(a, gid, "Downloading")
            path = Path(st["files"][0]["path"])
            if path.exists():
                return [(path, "")]
        except Exception as e:
            if STOP.is_set():
                raise
            log(f"[aria2] {e}; trying a single connection")
            if re.search(r"No space|not enough", str(e), re.I):
                raise UserError(str(e), retry=False)
        finally:
            a.close()
    name = name or name_from_headers(url) or "download"
    dest = dl_dir / name
    plain_download(url, dest)
    return [(dest, "")]


def run_torrent():
    dl_dir = WORK / "dl"
    if not shutil.which("aria2c"):
        raise UserError("aria2 is not installed on the runner")
    stall = max(3, int(CFG.get("stall_min") or 15)) * 60
    a = Aria2(dl_dir, [f"--max-overall-download-limit={speed_opt(CFG.get('speed_mb'))}",
                       f"--bt-stop-timeout={stall}"])
    try:
        opts = {}
        if JOB.get("opts", {}).get("torrent"):
            gid = a.call("addTorrent", JOB["opts"]["torrent"], [], opts)
        else:
            gid = a.call("addUri", [JOB["url"]], opts)
        st = aria2_watch(a, gid, "Downloading")
        total, done = int(st.get("totalLength") or 0), int(st.get("completedLength") or 0)
        if total and done < total:
            raise UserError(f"The torrent stalled: no download for {stall // 60} minutes (no peers?)")
        name = ((st.get("bittorrent") or {}).get("info") or {}).get("name") or ""
        if name:
            REP.set(title=name)
        base = Path(st.get("dir") or dl_dir)
        items = []
        for f in st.get("files") or []:
            if f.get("selected") == "false" or not f.get("path"):
                continue
            p = Path(f["path"])
            if not p.exists() or p.name.endswith(".aria2"):
                continue
            try:
                rel = p.relative_to(base)
            except ValueError:
                rel = Path(p.name)
            folder = str(rel.parent) if str(rel.parent) != "." else ""
            items.append((p, folder))
        return items
    finally:
        a.close()


# ---------------------------------------------------------------- yt-dlp (YouTube / Twitter / streams)
PROG_TMPL = ("download:LAGOR|%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|"
             "%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|"
             "%(progress.fragment_index)s|%(progress.fragment_count)s")
PHASES = (("[Merger]", "Merging video and audio..."), ("[ExtractAudio]", "Converting audio..."),
          ("[VideoConvertor]", "Converting video..."), ("[VideoRemuxer]", "Remuxing video..."),
          ("[Fixup", "Fixing the file..."), ("[MoveFiles]", "Finishing..."))


def ytdlp_cmd():
    return [sys.executable, "-m", "yt_dlp"]


def _num(x):
    try:
        v = float(x)
        return v if v == v else None
    except (TypeError, ValueError):
        return None


def run_ytdlp(cmd, label="Downloading", title_file=None):
    """Runs yt-dlp, turns its progress lines into panel updates. Returns (rc, last_error, title)."""
    log("[yt-dlp] starting")
    p = popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,
              errors="replace", env={**os.environ, "PYTHONIOENCODING": "utf-8"})
    last_err, title, part = "", "", 0
    tail = []
    for raw in p.stdout:
        line = raw.rstrip("\n")
        if title_file and not title and title_file.exists():
            title = title_file.read_text(encoding="utf-8", errors="replace").strip().splitlines()[0:1]
            title = title[0] if title else ""
            if title and title != "NA":
                REP.set(title=title)
        if line.startswith("LAGOR|"):
            f = (line.split("|") + ["NA"] * 9)[:9]
            dl, tot, est, sp, et, fi, fc = (_num(x) for x in f[2:9])
            total = tot or est or 0
            if fc and fi is not None and fc > 0:
                pct = fi / fc * 100
            elif total and dl is not None:
                pct = dl / total * 100
            else:
                pct = None
            stage = label + (f" (part {part})" if part > 1 else "")
            REP.set(phase="download", stage=stage, done=dl or 0, total=total, speed=sp or 0,
                    eta=et, pct=min(pct, 99.9) if pct is not None else None)
            continue
        tail = (tail + [line])[-40:]
        if line.startswith("[download] Destination:"):
            part += 1
        for tag, txt in PHASES:
            if line.startswith(tag):
                REP.set(stage=txt, speed=0, eta=None)
        if line.startswith("ERROR"):
            last_err = re.sub(r"^ERROR:\s*(\[[^\]]+\]\s*)?", "", line)
    rc = p.wait()
    if rc != 0:
        log("[yt-dlp] output tail:\n" + "\n".join(tail[-15:]))
    return rc, last_err, title


def nice_error(msg):
    msg = (msg or "Unknown error")[:300]
    if re.search(r"sign in|not a bot|login required|requires authentication", msg, re.I):
        msg += " >> Fix: upload your browser cookies in this tab's Settings > Cookies"
    elif re.search(r"no video could be found", msg, re.I):
        msg += " >> Make sure the tweet really has a video. For sensitive tweets upload x.com cookies in Settings > Cookies"
    return msg


def write_cookies(text, name="cookies.txt"):
    if not text:
        return []
    p = WORK / name
    p.write_text(text, encoding="utf-8")
    os.chmod(p, 0o600)
    return ["--cookies", str(p)]


def output_template(name, default="%(title).150B [%(id)s]"):
    if name:
        base = re.sub(r"\.(mp4|mkv|webm|mp3|m4a|opus|ogg|wav|flac)$", "", safe_name(name), flags=re.I)
        return base.replace("%", "%%") + ".%(ext)s"
    return default + ".%(ext)s"


def collect_output(outdir, folder=""):
    files = sorted((f for f in outdir.rglob("*") if f.is_file() and not f.name.endswith((".part", ".ytdl"))),
                   key=lambda f: -f.stat().st_size)
    if not files:
        raise UserError("yt-dlp produced no file")
    return [(f, folder) for f in files]


def run_media():
    o = JOB.get("opts") or {}
    out = WORK / "out"
    tmp = WORK / "tmp"
    out.mkdir(parents=True, exist_ok=True)
    tmp.mkdir(parents=True, exist_ok=True)
    h = int(o.get("height") or 0)
    if o.get("format"):
        spec = o["format"]                      # the exact quality picked after "Check"
    elif o.get("mode") == "audio":
        spec = "ba/b"
    elif h:
        spec = f"bv*[height<={h}]+ba/b[height<={h}]/bv*+ba/b"
    else:
        spec = "bv*+ba/b"
    title_file = WORK / "title.txt"
    title_file.unlink(missing_ok=True)
    cmd = ytdlp_cmd() + ["--no-playlist", "--newline", "--no-colors", "--no-warnings", "--progress",
                         "--progress-template", PROG_TMPL,
                         "--print-to-file", "before_dl:%(title)s", str(title_file),
                         "-f", spec, "-P", "home:" + str(out), "-P", "temp:" + str(tmp),
                         "-o", output_template(JOB.get("name")), "-N", "4", "--retries", "10",
                         "--fragment-retries", "10", "--socket-timeout", "30", "--no-mtime"]
    if o.get("mode") == "audio":
        cmd += ["-x", "--audio-format", o.get("audio_fmt") or "mp3"]
    else:
        cmd += ["--merge-output-format", o.get("container") or "mp4"]
    sp = float(CFG.get("speed_mb") or 0)
    if sp > 0:
        cmd += ["--limit-rate", f"{int(sp * 1024)}K"]
    cmd += write_cookies(COOKIES) + ["--", JOB["url"]]
    rc, err, _title = run_ytdlp(cmd, title_file=title_file)
    if rc != 0:
        msg = nice_error(err or f"yt-dlp stopped with code {rc}")
        raise UserError(msg, retry=not NO_RETRY.search(msg))
    return collect_output(out)


def fsize(f, dur):
    s = f.get("filesize") or f.get("filesize_approx")
    if s:
        return int(s)
    tbr = f.get("tbr")
    return int(tbr * 125 * dur) if tbr and dur else 0


def media_options(info):
    """The quality lists shown in the panel (same as the Ubuntu Lagor)."""
    fmts = info.get("formats") or []
    dur = info.get("duration") or 0
    vids, auds = {}, {}
    for f in fmts:
        vc, ac = f.get("vcodec"), f.get("acodec")
        if vc != "none":
            h, fps = f.get("height") or 0, f.get("fps") or 0
            key = (h, 1 if fps > 30 else 0, h or str(f.get("format_id")))
            sc = (1 if f.get("ext") == "mp4" else 0,
                  1 if str(f.get("protocol", "")).startswith("http") else 0, f.get("tbr") or 0)
            if key not in vids or sc > vids[key][0]:
                vids[key] = (sc, f)
        elif ac != "none":
            abr = int(f.get("abr") or f.get("tbr") or 0)
            key = (abr, f.get("ext"), f.get("language"))
            if key not in auds:
                auds[key] = f
    audio = []
    for key in sorted(auds, key=lambda k: -k[0])[:12]:
        f = auds[key]
        lang = (" - " + str(f["language"])) if f.get("language") else ""
        audio.append({"id": str(f["format_id"]), "size": fsize(f, dur),
                      "label": "%s%s%s" % ("%dk" % key[0] if key[0] else "audio", " - " + str(f.get("ext") or ""), lang)})
    video = []
    for key in sorted(vids, key=lambda k: (-k[0], -k[1]) if isinstance(k[2], int) else (0, 0)):
        f = vids[key][1]
        h, fps = key[0], f.get("fps") or 0
        res = ("%dp%s" % (h, "%d" % round(fps) if fps > 30 else "")) if h else str(f.get("resolution") or f.get("format_id"))
        muxed = f.get("acodec") != "none" or not audio
        video.append({"id": str(f["format_id"]), "size": fsize(f, dur), "muxed": muxed,
                      "label": "%s - %s%s" % (res, f.get("ext") or "", " (with audio)" if muxed and audio else "")})
    thumb = info.get("thumbnail") or ""
    return {"title": info.get("title") or "video", "uploader": info.get("uploader") or "",
            "duration": dur, "thumbnail": thumb if thumb.startswith("https://") else "", "video": video, "audio": audio}


def run_media_probe(url):
    hook("/hook/analysis", {"stage": "Reading the video information..."}, tries=1)
    cmd = ytdlp_cmd() + ["--no-playlist", "--no-warnings", "-J"] + write_cookies(COOKIES) + ["--", url]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=300, errors="replace")
    except subprocess.TimeoutExpired:
        hook("/hook/fail", {"error": "Timed out while reading the link"})
        return
    if r.returncode != 0:
        errs = [l for l in r.stderr.splitlines() if l.startswith("ERROR")]
        msg = re.sub(r"^ERROR:\s*(\[[^\]]+\]\s*)?", "", errs[-1] if errs else (r.stderr.strip().splitlines() or ["Unknown error"])[-1])
        hook("/hook/fail", {"error": nice_error(redact(msg))})
        return
    try:
        info = json.loads(r.stdout)
    except Exception:
        hook("/hook/fail", {"error": "Could not read the video information"})
        return
    if info.get("entries"):
        info = next((e for e in info["entries"] if e), info)
    opts = media_options(info)
    hook("/hook/analysis", {"status": "done", "info": opts, "title": opts["title"]}, tries=6)
    log(f"probe done: {len(opts['video'])} video and {len(opts['audio'])} audio qualities")


# ---------------------------------------------------------------- main
def main():
    global JOB, CFG, BOT_TOKEN, STORE, COOKIES, REP, KEEP_HOURS
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    mask(KEY)
    mask(BASE)
    if not KEY or not BASE or not ID:
        log("Missing LAGOR_KEY secret or job information. Add the LAGOR_KEY secret (Account -> Setup in the panel).")
        sys.exit(1)
    if mode == "failed":
        if ID.startswith("x"):
            hook("/hook/fail", {"error": "The GitHub job stopped with an error (see the Actions tab)"})
        elif not ID.startswith("p"):
            fail("The GitHub job stopped with an error (see the Actions tab of your repo)")
        return
    if KIND == "ping":
        hook("/hook/ping", {"run_id": RUN_ID})
        log("ping sent")
        return

    r = hook("/hook/start", {"run_id": RUN_ID}, tries=6)
    if r.get("forbidden"):
        sys.exit(1)
    if not r or r.get("stop") or not r.get("job"):
        log("Nothing to do (the job was paused or removed in the panel)")
        return
    JOB, CFG = r["job"], r.get("cfg") or {}
    BOT_TOKEN, STORE, COOKIES = r.get("bot_token") or "", str(r.get("store") or ""), r.get("cookies") or ""
    KEEP_HOURS = int(r.get("keep_hours", 12) or 0)
    mask(BOT_TOKEN)
    mask(JOB.get("url"))
    for v in (JOB.get("opts") or {}).get("headers", {}).values():
        mask(v)
    WORK.mkdir(parents=True, exist_ok=True)

    if KIND == "mprobe":
        run_media_probe(JOB["url"])
        return
    if KIND == "analyze":
        import stream
        stream.CTX.update(hook=hook, log=log, mask=mask, cfg=CFG, ua=UA, work=WORK)
        stream.run_analyze(JOB["url"])
        return

    REP = Reporter()
    if not BOT_TOKEN or not STORE:
        fail("BOT_TOKEN or STORE_CHAT is not set in the Worker", retry=False)
        return
    try:
        if KIND == "dl":
            items = run_direct()
        elif KIND == "tr":
            items = run_torrent()
        elif KIND in ("yt", "tw"):
            items = run_media()
        elif KIND == "st":
            import stream
            stream.CTX.update(hook=hook, log=log, mask=mask, cfg=CFG, ua=UA, work=WORK, rep=REP,
                              popen=popen, run_ytdlp=run_ytdlp, prog=PROG_TMPL, stop=STOP,
                              ensure_space=ensure_space, UserError=UserError, cookies=COOKIES)
            items = stream.run_stream(JOB)
        else:
            raise UserError(f"Unknown job type {KIND}", retry=False)
        if STOP.is_set():
            return
        total = upload_all(items)
        hook("/hook/done", {"title": REP.s.get("title", ""), "total": total}, tries=6)
        log("done")
    except UserError as e:
        log(f"[error] {e}")
        fail(redact(e), retry=e.retry)
    except Exception as e:
        if STOP.is_set():
            return
        traceback.print_exc()
        fail(redact(f"{type(e).__name__}: {e}"))


if __name__ == "__main__":
    main()
