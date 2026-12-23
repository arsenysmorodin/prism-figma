"""Run with python -m unittest discover -s tests -p company_test.py after npm run build."""
import io
import json
import os
import re
import secrets
import tempfile
import time
import unittest
import zipfile
from unittest.mock import patch, MagicMock
from cryptography.fernet import Fernet
from PIL import Image

sandbox = tempfile.TemporaryDirectory()
os.environ.update(DATA_DIR=sandbox.name, PUBLIC_ORIGIN="https://team.example", PRISM_ADMIN_TOKEN=secrets.token_urlsafe(32), PRISM_MASTER_KEY=Fernet.generate_key().decode())
from company import server


class CompanyWorkflow(unittest.TestCase):
    def test_cabinet_plugin_and_photos(self):
        client = server.app.test_client()
        page = client.get("/", auth=("admin", server.admin)).text
        csrf = re.search(r'name="csrf" value="([^"]+)"', page)[1]
        self.assertEqual(page.count('<form '), page.count('name="csrf"'))
        def edit(**data):
            return client.post("/", auth=("admin", server.admin), headers={"Origin":"null"}, data={**data,"csrf":csrf})
        self.assertEqual(client.get("/").status_code, 401)
        self.assertEqual(client.post("/", auth=("admin",server.admin), data={"action":"issue"}).status_code,403)
        self.assertEqual(client.get("/api/account").status_code,401)
        secret=secrets.token_urlsafe(32)
        self.assertEqual(edit(action="ozon",client="1234",apiKey=secret).status_code,200)
        issued=edit(action="issue",label="Designer").text
        token=re.search(r"<code>(prism_[\w-]+)</code>", issued)[1]
        headers={"Authorization":"Bearer "+token}
        self.assertEqual(client.get("/",headers=headers).status_code,401)
        result=client.get("/api/account",headers=headers)
        self.assertEqual(result.json,{"ozon":True,"wb":False,"wbType":"basic"})
        self.assertNotIn(secret, issued)
        with server.db() as db:
            self.assertNotIn(secret.encode(),db.execute("select sealed from credentials").fetchone()[0])
            self.assertNotEqual(token,db.execute("select hash from tokens").fetchone()[0])
        bundle=zipfile.ZipFile(io.BytesIO(client.get("/plugin.zip").data))
        manifest=json.loads(bundle.read("manifest.json"))
        self.assertEqual(manifest["networkAccess"]["allowedDomains"],[server.origin])
        self.assertIn(server.origin.encode(),bundle.read("ui.html"))
        self.assertNotIn(b"prism-marketplaces-v1",bundle.read("code.js"))
        self.assertEqual(client.post("/api/ozon/v1/other",json={},headers=headers).status_code,404)
        photo=io.BytesIO()
        Image.new("RGB",(900,1200)).save(photo,format="JPEG")
        r=client.post("/api/photos",data=photo.getvalue(),content_type="image/jpeg",headers=headers)
        self.assertEqual(r.status_code,200)
        path=r.json["url"].removeprefix(server.origin)
        receipt = r.json["receipt"]
        options = {"mode":"replace","targets":[{"provider":"ozon","kind":"offer","value":"001"}]}
        specs = [{"size":len(photo.getvalue()),"width":900,"height":1200}]
        def execute(**cmd):
            self.assertEqual(cmd["keys"]["apiKey"], secret)
            if cmd["action"] == "prepare":
                return {"plans":[{"provider":"ozon"}],"options":options}
            self.assertEqual(cmd["images"][0]["url"],server.origin+path)
            return [{"provider":"ozon","task":"24"}]
        with patch("company.jobs.Worker.call",side_effect=execute) as worker:
            job = client.post("/api/jobs",json={**options,"images":specs},headers=headers).json
            url = "/api/jobs/"+job["id"]
            body = {"receipts":[receipt],"confirmed":False}
            self.assertEqual(client.post(url+"/publish",json=body,headers=headers).status_code,400)
            body["confirmed"]=True
            self.assertEqual(client.post(url+"/publish",json=body,headers=headers).status_code,202)
            for _ in range(100):
                state = client.get(url,headers=headers).json
                if state["state"] != "sending": break
                time.sleep(.01)
            self.assertEqual(state["results"],[{"provider":"ozon","task":"24"}])
            self.assertEqual(client.post(url+"/publish",json=body,headers=headers).json["state"],"done")
            self.assertEqual(worker.call_count,2)
        with client.get(path) as response:
            self.assertEqual(response.data,photo.getvalue())
        self.assertEqual(client.post("/api/photos",data=b"x"*500,content_type="image/jpeg",headers=headers).status_code,422)
        os.utime(server.photos/path.rsplit("/",1)[1],(1,1))
        self.assertEqual(client.get(path).status_code,404)
        self.assertEqual(edit(action="revoke",id=1).status_code,200)
        self.assertEqual(client.get("/api/account",headers=headers).status_code,401)
