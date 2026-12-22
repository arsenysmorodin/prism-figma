import hashlib
import io
import json
import os
import re
import shutil
import tempfile
import base64
import secrets
import sqlite3
import threading
import time
import zipfile
from contextlib import closing
from pathlib import Path
from urllib.parse import urlsplit

import requests
from PIL import Image, UnidentifiedImageError
from cryptography.fernet import Fernet
from itsdangerous import BadData, URLSafeTimedSerializer
from flask import Flask, Response, abort, jsonify, render_template, request, send_file

os.umask(0o077)
app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 33_000_000
root = Path(os.environ.get("DATA_DIR", "/data"))
root.mkdir(parents=True, exist_ok=True)
photos = root / "photos"
photos.mkdir(exist_ok=True)
origin = os.environ["PUBLIC_ORIGIN"].rstrip("/")
if not re.fullmatch(r"https://[a-zA-Z0-9.-]+", origin):
    raise RuntimeError("PUBLIC_ORIGIN must be an HTTPS origin")
admin = os.environ["PRISM_ADMIN_TOKEN"]
if len(admin) < 32:
    raise RuntimeError("Use a random PRISM_ADMIN_TOKEN of at least 32 characters")
form_signer = URLSafeTimedSerializer(admin, salt="prism-cabinet-form-v1")
cipher = Fernet(os.environ["PRISM_MASTER_KEY"])
digest = lambda value: hashlib.sha256(value.encode()).hexdigest()
photo_lock = threading.Lock()
bundle = Path(__file__).resolve().parents[1] / "public/prism-figma.zip"


def db():
    return sqlite3.connect(root / "prism.sqlite", timeout=10)


with closing(db()) as conn:
    conn.executescript("""
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS credentials (provider TEXT PRIMARY KEY, sealed BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS tokens (id INTEGER PRIMARY KEY, label TEXT NOT NULL, hash TEXT UNIQUE NOT NULL);
    """)


def key(provider):
    with closing(db()) as conn:
        row = conn.execute("SELECT sealed FROM credentials WHERE provider=?", (provider,)).fetchone()
    return json.loads(cipher.decrypt(row[0])) if row else {}


def credentials():
    token = request.headers.get("Authorization", "").removeprefix("Bearer ")
    with closing(db()) as conn:
        if not token.startswith("prism_") or not conn.execute(
            "SELECT 1 FROM tokens WHERE hash=?", (digest(token),)
        ).fetchone():
            abort(401)


@app.after_request
def headers(response):
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    if request.path.startswith(("/api/", "/photos/")):
        response.headers["Access-Control-Allow-Origin"] = "*"
        response.headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type, X-Nm-Id, X-Photo-Number"
        response.headers["Access-Control-Allow-Methods"] = "POST,GET,HEAD,OPTIONS"
    else:
        response.headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'"
    return response


@app.route("/health")
def health():
    return "ok"


@app.route("/", methods=["GET", "POST"])
def cabinet():
    auth = request.authorization
    if not auth or auth.type != "basic" or auth.username != "admin" or not secrets.compare_digest(digest(auth.password or ""), digest(admin)):
        return Response(status=401, headers={"WWW-Authenticate": 'Basic realm="PRISM"'})
    issued = None
    if request.method == "POST":
        try:
            form_signer.loads(request.form.get("csrf", ""), max_age=86400)
        except BadData:
            abort(403, "Обновите страницу кабинета и отправьте форму ещё раз.")
        action = request.form.get("action")
        with closing(db()) as conn, conn:
            if action == "issue":
                label = request.form.get("label", "").strip()
                if not 1 <= len(label) <= 80:
                    abort(400)
                issued = "prism_" + secrets.token_urlsafe(32)
                conn.execute("INSERT INTO tokens(label,hash) VALUES(?,?)", (label, digest(issued)))
            elif action == "revoke":
                conn.execute("DELETE FROM tokens WHERE id=?", (request.form["id"],))
            elif action in ("ozon", "wb"):
                values = {k: request.form.get(k, "").strip() for k in (("client","apiKey") if action == "ozon" else ("token",))}
                if any(not re.fullmatch(r"[!-~]{1,4096}", v) for v in values.values()):
                    abort(400)
                if action == "ozon" and not values["client"].isdigit():
                    abort(400)
                if action == "wb":
                    try:
                        payload = values["token"].split(".")[1]
                        claims = json.loads(base64.urlsafe_b64decode(payload + "==="))
                        personal = claims.get("acc") == 3 and claims.get("for") == "self"
                        basic = claims.get("acc") == 1 and not claims.get("for")
                        if not (basic or personal) or claims.get("t") or not claims["s"] & 2 or claims["s"] & (1 << 30) or claims.get("exp", float("inf")) <= time.time():
                            raise ValueError()
                    except (ValueError, KeyError, IndexError, TypeError, AttributeError):
                        abort(400, "Нужен действующий базовый или персональный токен WB с правом записи контента.")
                    values["wbType"] = "personal" if personal else "basic"
                conn.execute("INSERT OR REPLACE INTO credentials VALUES (?,?)", (action, cipher.encrypt(json.dumps(values).encode())))
            elif action == "disconnect":
                provider = request.form.get("provider")
                if provider not in ("ozon", "wb"):
                    abort(400)
                conn.execute("DELETE FROM credentials WHERE provider=?", (provider,))
            else:
                abort(400)
    with closing(db()) as conn:
        tokens = conn.execute("SELECT id,label FROM tokens ORDER BY id DESC").fetchall()
    return render_template("cabinet.html", csrf=form_signer.dumps(secrets.token_urlsafe(24)), tokens=tokens, issued=issued, ozon=bool(key("ozon")), wb=key("wb").get("wbType"))


@app.get("/plugin.zip")
def plugin_zip():
    result = io.BytesIO()
    with zipfile.ZipFile(bundle) as source, zipfile.ZipFile(result, "w", zipfile.ZIP_DEFLATED) as dest:
        for name in ("manifest.json", "code.js", "ui.html"):
            data = source.read(name).decode()
            if name == "manifest.json":
                manifest = json.loads(data)
                manifest["networkAccess"] = {"allowedDomains":[origin], "reasoning":"Доступ к корпоративному серверу PRISM."}
                data = json.dumps(manifest, ensure_ascii=False)
            elif name == "code.js":
                data = data.replace("prism-marketplaces-v1", "prism-company-" + urlsplit(origin).hostname)
            else:
                data = data.replace("const companyOrigin = ''", "const companyOrigin = " + json.dumps(origin))
            dest.writestr(name, data)
    result.seek(0)
    return send_file(result, mimetype="application/zip", download_name="prism-company.zip", as_attachment=True)


@app.get("/api/account")
def account():
    credentials()
    return jsonify(ozon=bool(key("ozon")), wb=bool(key("wb")), wbType=key("wb").get("wbType","basic"))


paths = {
    "ozon": {"v3/product/info/list","v2/product/pictures/import","v1/product/import/info"},
    "wb": {"content/v2/get/cards/list","content/v3/media/file","content/v3/media/save"}
}


@app.post("/api/<provider>/<path:path>")
def forward(provider, path):
    credentials()
    if path not in paths.get(provider, ()):
        abort(404)
    store = key(provider)
    if not store:
        abort(403)
    if provider == "ozon":
        host = "https://api-seller.ozon.ru/"
        headers = {"Client-Id":store["client"], "Api-Key":store["apiKey"]}
    else:
        host = "https://content-api.wildberries.ru/"
        headers = {"Authorization":store["token"]}
    headers["Content-Type"] = request.content_type or ""
    if path.endswith("/media/file"):
        if request.mimetype != "multipart/form-data":
            abort(415)
        for name in ("X-Nm-Id","X-Photo-Number"):
            value = request.headers.get(name, "")
            if not re.fullmatch(r"[1-9]\d{0,14}", value):
                abort(400)
            headers[name] = value
    elif request.mimetype != "application/json" or not request.content_length or request.content_length > 262144:
        abort(400)
    try:
        with tempfile.SpooledTemporaryFile(max_size=262144) as body:
            shutil.copyfileobj(request.stream, body)
            body.seek(0)
            with requests.post(host + path, params={"locale":"ru"} if path.endswith("/cards/list") else None,
                               headers=headers, data=body, timeout=(8,65), allow_redirects=False) as upstream:
                if not 200 <= upstream.status_code < 300:
                    return jsonify(error=True), upstream.status_code if upstream.status_code >= 400 else 502
                return jsonify(upstream.json())
    except (requests.RequestException, ValueError):
        abort(502)


def prune():
    cutoff = time.time() - 3600
    for p in photos.iterdir():
        if p.is_file() and p.stat().st_mtime <= cutoff:
            p.unlink(missing_ok=True)


def cleanup():
    while True:
        with photo_lock:
            prune()
        time.sleep(60)


threading.Thread(target=cleanup, daemon=True).start()


@app.post("/api/photos")
def upload():
    credentials()
    size = request.content_length
    if request.mimetype != "image/jpeg" or not size or not 256 <= size <= 32_000_000:
        abort(400)
    name = secrets.token_hex(24) + ".jpg"
    pending = photos / (name + ".part")
    with photo_lock:
        prune()
        if sum(p.stat().st_size for p in photos.iterdir()) + size > 512_000_000:
            abort(429)
        try:
            with pending.open("xb") as out:
                shutil.copyfileobj(request.stream, out)
            with pending.open("rb") as src:
                if src.read(3) != b"\xff\xd8\xff" or src.seek(-2, 2) != size-2 or src.read() != b"\xff\xd9":
                    abort(422)
            try:
                with Image.open(pending, formats=["JPEG"]) as image:
                    w, h = image.size
                    if not (200 <= w <= 7680 and 200 <= h <= 7680 and w*h <= 32_000_000):
                        abort(422)
                    image.verify()
            except (UnidentifiedImageError, OSError, Image.DecompressionBombError):
                abort(422)
            pending.rename(photos / name)
        finally:
            pending.unlink(missing_ok=True)
    return jsonify(url=origin+"/photos/"+name)


@app.get("/photos/<name>")
def download(name):
    if not re.fullmatch(r"[0-9a-f]{48}\.jpg", name):
        abort(404)
    path = photos / name
    with photo_lock:
        if not path.exists() or time.time() - path.stat().st_mtime >= 3600:
            abort(404)
        return send_file(path, mimetype="image/jpeg", conditional=False)
