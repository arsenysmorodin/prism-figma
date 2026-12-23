"""Company-owned publication receipts and a serialized marketplace worker."""
import hashlib
import json
import re
import os
import secrets
import subprocess
import threading
import time
from contextlib import closing
from pathlib import Path

from flask import abort, jsonify, request
from PIL import Image


class Worker:
    def __init__(self):
        self.process = None
        self.lock = threading.Lock()

    def call(self, **command):
        with self.lock:
            if self.process is None or self.process.poll() is not None:
                self.process = subprocess.Popen(
                    ["node", "--max-old-space-size=32", "--max-semi-space-size=1", str(Path(__file__).with_name("worker.mjs"))],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env={"PATH":os.environ["PATH"]},
                )
            self.process.stdin.write(json.dumps(command) + "\n")
            self.process.stdin.flush()
            reply = json.loads(self.process.stdout.readline())
            if "error" in reply:
                raise ValueError(reply["error"])
            return reply["value"]


def register(app, db, credentials, key, origin, photos, signer):
    worker = Worker()
    publish_lock = threading.Lock()
    with closing(db()) as conn, conn:
        conn.execute("""CREATE TABLE IF NOT EXISTS jobs (
            id TEXT PRIMARY KEY, owner TEXT, created REAL, stamp TEXT, snapshot TEXT,
            images TEXT, state TEXT, results TEXT)""")
        conn.execute("CREATE TABLE IF NOT EXISTS wb_writes (card TEXT PRIMARY KEY, started REAL)")
        conn.execute("UPDATE jobs SET state='uncertain' WHERE state='sending'")

    def stores(targets):
        keys = {}
        for target in targets:
            store = key(target["provider"])
            if not store:
                abort(409, "Подключите магазин в кабинете PRISM.")
            keys.update(store)
        return keys

    def stamp(keys):
        return hashlib.sha256(json.dumps(keys, sort_keys=True).encode()).hexdigest()

    def load(job_id):
        owner = credentials()
        with closing(db()) as conn:
            row = conn.execute("SELECT stamp,snapshot,images,state,results FROM jobs WHERE id=? AND owner=? AND created>?",
                               (job_id, owner, time.time()-86400)).fetchone()
        if not row:
            abort(404, "Задание не найдено.")
        signature, snapshot, images, state, results = row
        return signature, json.loads(snapshot), json.loads(images), state, json.loads(results)

    @app.post("/api/jobs")
    def prepare():
        owner = credentials()
        if (request.content_length or 0) > 32768:
            abort(413)
        data = request.get_json()
        if not isinstance(data, dict):
            abort(400)
        targets, images = data.get("targets"), data.get("images")
        if not isinstance(targets, list) or not 1 <= len(targets) <= 2 or not all(
            isinstance(t, dict) and t.get("provider") in ("ozon","wb") and isinstance(t.get("value"), str)
            and isinstance(t.get("kind"), str) for t in targets):
            abort(400)
        if not isinstance(images, list) or not 1 <= len(images) <= 30 or not all(
            isinstance(i, dict) and all(type(i.get(k)) is int and i[k] > 0 for k in ("width","height","size")) for i in images):
            abort(400)
        targets = [{k:t[k] for k in ("provider","kind","value")} for t in targets]
        images = [{k:i[k] for k in ("size","width","height")} for i in images]
        options = {"targets":targets, "mode":data.get("mode")}
        keys = stores(targets)
        try:
            snapshot = worker.call(action="prepare", keys=keys, options=options, images=images)
        except ValueError as exc:
            abort(422, str(exc))
        job_id = secrets.token_hex(16)
        with closing(db()) as conn, conn:
            conn.execute("DELETE FROM jobs WHERE created<?", (time.time()-86400,))
            conn.execute("INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?)",
                         (job_id, owner, time.time(), stamp(keys), json.dumps(snapshot), json.dumps(images), "ready", "null"))
        return jsonify(id=job_id, plans=snapshot["plans"], wbType=keys.get("wbType","basic"))

    def finish(job_id, keys, snapshot, files, confirmed):
        try:
            results = worker.call(action="publish", keys=keys, snapshot=snapshot, images=files, confirmed=confirmed)
            state = "done"
        except ValueError as exc:
            results = [{"provider":p["provider"], "error":str(exc)} for p in snapshot["plans"]]
            state = "done"
        except Exception:
            results, state = None, "uncertain"
        finally:
            try:
                with closing(db()) as conn, conn:
                    conn.execute("UPDATE jobs SET results=?,state=? WHERE id=?", (json.dumps(results), state, job_id))
            finally:
                publish_lock.release()

    @app.post("/api/jobs/<job_id>/publish")
    def submit(job_id):
        signature, snapshot, images, state, _ = load(job_id)
        if state != "ready":
            return jsonify(state=state)
        if (request.content_length or 0) > 32768:
            abort(413)
        data = request.get_json()
        if not isinstance(data, dict):
            abort(400)
        confirmed = data.get("confirmed") is True
        if snapshot["options"]["mode"] == "replace" and not confirmed:
            abort(400, "Подтвердите замену.")
        receipts = data.get("receipts")
        if not isinstance(receipts, list) or len(receipts) != len(images):
            abort(400)
        owner = credentials()
        files = []
        for receipt, spec in zip(receipts, images):
            try:
                identity, name = signer.loads(receipt, max_age=3600)
            except Exception:
                abort(400, "Срок хранения фото истёк.")
            if identity != owner or not re.fullmatch(r"[0-9a-f]{48}\.jpg", name):
                abort(403)
            path = photos / name
            if not path.exists():
                abort(410, "Загрузите фото повторно.")
            with Image.open(path) as image:
                if image.size != (spec["width"],spec["height"]) or path.stat().st_size != spec["size"]:
                    abort(400, "Параметры JPG отличаются от проверенных.")
            files.append({"path":str(path), "url":origin+"/photos/"+name})
        keys = stores(snapshot["options"]["targets"])
        if signature != stamp(keys):
            abort(409, "Настройки магазина изменились. Проверьте карточки заново.")
        if not publish_lock.acquire(blocking=False):
            abort(409, "Компания уже отправляет фото. Дождитесь результата.")
        try:
            with closing(db()) as conn, conn:
                wb_card = next((p["id"] for p in snapshot["plans"] if p["provider"] == "wb"), None)
                if wb_card and keys.get("wbType") == "basic":
                    previous = conn.execute("SELECT started FROM wb_writes WHERE card=?", (wb_card,)).fetchone()
                    if previous and previous[0] >= snapshot["wbReadAt"]:
                        abort(409, "После проверки уже началась другая отправка в эту карточку WB.")
                changed = conn.execute("UPDATE jobs SET state='sending' WHERE id=? AND state='ready'", (job_id,)).rowcount
                if changed and wb_card:
                    conn.execute("INSERT OR REPLACE INTO wb_writes VALUES (?,?)", (wb_card, time.time()*1000))
            if changed:
                threading.Thread(target=finish,args=(job_id,keys,snapshot,files,confirmed),daemon=True).start()
            else:
                publish_lock.release()
        except Exception:
            publish_lock.release()
            raise
        return jsonify(state="sending"), 202

    @app.get("/api/jobs/<job_id>")
    def status(job_id):
        _, _, _, state, results = load(job_id)
        return jsonify(state=state, results=results)

    @app.post("/api/jobs/<job_id>/verify")
    def verify(job_id):
        signature, snapshot, _, state, results = load(job_id)
        if state not in ("done","uncertain"):
            abort(409)
        keys = stores(snapshot["options"]["targets"])
        if signature != stamp(keys):
            abort(409, "Настройки магазина изменились.")
        results = results or [{"provider":p["provider"]} for p in snapshot["plans"]]
        return jsonify(worker.call(action="verify",keys=keys,snapshot=snapshot,results=results))
