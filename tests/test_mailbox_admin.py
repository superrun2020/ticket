"""Exercise the admin page and both mailbox paths without external connections."""
import os
import secrets
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
import app
import mail_worker


class MailboxAdminTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        key = secrets.token_urlsafe(32)
        self.enterContext(patch.dict(os.environ, {
            "TICKET_SESSION_SECRET": key, "TICKET_MAILBOX_SOURCE": "local",
            "TICKET_PUBLIC_BASE_URL": "https://testserver", "TICKET_MAIL_WORKER": "0",
            "TICKET_MAILBOXES_FILE": str(self.root / "mailboxes.json"),
        }))
        self.enterContext(patch.object(app, "SESSION_SECRET", key))
        self.enterContext(patch.object(app, "DB_PATH", self.root / "data/tickets.db"))
        self.enterContext(patch.object(app, "LOGIN_PASSWORD", secrets.token_urlsafe()))
        self.enterContext(patch.object(app, "mailbox_runtime_configs",
            lambda: {cfg["id"]: cfg for cfg in mail_worker.load_configs(self.root)}))
        app.init_db()
        self.client = TestClient(app.app, base_url="https://testserver", headers={"Origin": "https://testserver"})
        self.addCleanup(self.client.close)
        self.login("geekforest")
        self.bind_url = "/api/admin/feishu-mailboxes"
        self.payload = dict(workspace_id="geekforest", mailbox_email="help@example.com",
                            app_password=secrets.token_urlsafe(20), mailbox_tag="未分类")

    def login(self, workspace):
        self.client.cookies.set("ticket_session", app.session_token("user-admin", workspace, int(time.time()) + 600))

    def test_admin_page_and_origins(self):
        page = self.client.get("/admin/mailboxes")
        self.assertEqual(page.status_code, 200)
        self.assertIn("新建邮箱", page.text)
        self.assertIn("绑定飞书邮箱", page.text)
        self.assertEqual(self.client.post(self.bind_url, json=self.payload, headers={"Origin":"https://other.invalid"}).status_code, 403)
        self.login("eddy-personal")
        self.assertEqual(self.client.post(self.bind_url, json=self.payload).status_code, 403)
        self.assertEqual(self.client.post(self.bind_url, json={**self.payload,"workspace_id":"eddy-personal"}).status_code, 403)
        with app.db() as conn:
            conn.execute("UPDATE users SET is_admin=0")
        for path in ["/admin/mailboxes", "/api/admin/mailboxes", "/api/admin/mailbox-domains"]:
            self.assertEqual(self.client.get(path).status_code, 403)
        self.assertEqual(self.client.post(self.bind_url, json=self.payload).status_code, 403)
        self.client.cookies.clear()
        self.assertEqual(self.client.get("/admin/mailboxes", follow_redirects=False).status_code, 303)

    def test_validation_and_provider_errors_are_private(self):
        with patch.object(mail_worker, "verify_feishu_mailbox", side_effect=ValueError(self.payload["app_password"])):
            for payload in [self.payload, {**self.payload, "app_password": self.payload["app_password"]*30}]:
                response = self.client.post(self.bind_url, json=payload)
                self.assertEqual(response.status_code, 422)
                self.assertNotIn(self.payload["app_password"], response.text)
        with app.db() as conn:
            self.assertFalse(conn.execute("SELECT 1 FROM managed_feishu_mailboxes").fetchone())

    def test_binding_verifies_without_sending_preserves_cursor_and_does_not_export_password(self):
        with patch.object(mail_worker.imaplib, "IMAP4_SSL") as imap, patch.object(mail_worker.smtplib, "SMTP_SSL") as smtp:
            imap.return_value.__enter__.return_value.status.return_value = ("OK", [b"INBOX (UIDNEXT 81)"])
            result = self.client.post(self.bind_url, json=self.payload)
            self.assertEqual(result.status_code, 200)
            smtp.return_value.__enter__.return_value.login.assert_called_once()
            smtp.return_value.__enter__.return_value.send_message.assert_not_called()
            self.assertEqual(self.client.post(self.bind_url, json=self.payload).status_code, 409)
            imap.assert_called_once()
        mid = result.json()["mailbox"]["id"]
        app.init_db()
        cfg, = mail_worker.load_configs(self.root)
        self.assertEqual((cfg["id"], cfg["provider"], cfg["workspace_id"]), (mid, "feishu", "geekforest"))
        self.assertTrue(cfg["password"] == self.payload["app_password"])
        listing = self.client.get("/api/admin/mailboxes")
        self.assertNotIn(self.payload["app_password"], listing.text)
        item = next(x for x in listing.json()["mailboxes"] if x["id"] == mid)
        self.assertFalse(item["password_available"])
        self.assertEqual(item["config"]["smtp_host"], "smtp.feishu.cn")
        for path in [f"/api/admin/mailboxes/{mid}/secret", f"/api/mailboxes/{mid}/client-config"]:
            self.assertEqual(self.client.post(path).status_code, 404)
        self.login("eddy-personal")
        self.assertNotIn(mid, self.client.get("/api/admin/mailboxes").text)
        with app.db() as conn:
            self.assertEqual(conn.execute("SELECT last_uid FROM mailbox_sync WHERE mailbox_id=?", (mid,)).fetchone()[0], 80)
            self.assertNotEqual(conn.execute("SELECT password_ciphertext FROM managed_feishu_mailboxes").fetchone()[0], cfg["password"])
            conn.execute("UPDATE mailboxes SET enabled=0 WHERE id=?", (mid,))
        mail_worker.MailWorker(self.root, app.db, app.receive_mail)._sync_config([cfg])
        self.assertFalse(mail_worker.load_configs(self.root))

    def test_first_new_message_imported_once_from_empty_inbox_without_ack(self):
        with patch.object(mail_worker, "verify_feishu_mailbox", return_value=0):
            self.assertEqual(self.client.post(self.bind_url, json=self.payload).status_code, 200)
        cfg, = mail_worker.load_configs(self.root)
        worker = mail_worker.MailWorker(self.root, app.db, app.receive_mail)
        with patch.object(mail_worker.imaplib, "IMAP4_SSL") as imap:
            def uid(action, *_):
                if action == "search":
                    return "OK", [b"1"]
                return "OK", [(b"1", b"From: User <sender@example.com>\r\nSubject: Example\r\n\r\nHello")]
            imap.return_value.uid.side_effect = uid
            worker.sync_mailbox(cfg)
            worker.sync_mailbox(cfg)
        with app.db() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM tickets WHERE mailbox_id=?", (cfg["id"],)).fetchone()[0], 1)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM outbox").fetchone()[0], 0)

    def test_mx_preference(self):
        self.assertTrue(app.mail2_primary_mx(["10 MAIL2.WILLECH.COM.", "20 backup.example.com."]))
        for records in [[], ["10 mail2.willech.com.invalid."], ["0 ."],
                        ["5 other.example.com.", "10 mail2.willech.com."],
                        ["10 other.example.com.", "10 mail2.willech.com."]]:
            self.assertFalse(app.mail2_primary_mx(records))

    def test_create_hosted_mailbox_then_reject_duplicate_and_wrong_workspace(self):
        payload = dict(username="finance", domain="example.com", display_name="Finance", receive_new_mail=True,
                       password=secrets.token_urlsafe(), workspace_id="geekforest", mailbox_tag="未分类")
        path = "/api/admin/mail-service/mailboxes"
        domains = [{"id":"1","name":"example.com"}, {"id":"2","name":"off.example.com","isEnabled":False}]
        created = {"methodResponses":[["x:Account/set", {"created":{"new":{"id":"3"}}}, "createMailbox"]]}
        with patch.object(app, "stalwart_list", side_effect=lambda key: domains if key=="Domain" else []), \
             patch.object(app, "stalwart_jmap", return_value=created) as create, patch.object(app, "sync_stalwart_catalog"):
            self.assertEqual(self.client.get("/api/admin/mailbox-domains").json()["domains"], ["example.com"])
            self.assertEqual(self.client.post(path, json={**payload,"workspace_id":"eddy-personal"}).status_code, 403)
            self.assertEqual(self.client.post(path, json={**payload,"domain":"off.example.com"}).status_code, 404)
            with patch.object(app, "dns_short", return_value=[]):
                self.assertEqual(self.client.post(path, json=payload).json()["detail"]["error"], "MAILBOX_MX_NOT_READY")
                create.assert_not_called()
            with patch.object(app, "dns_short", return_value=["10 mail2.willech.com."]):
                result = self.client.post(path, json=payload)
                self.assertEqual(result.status_code, 200)
                mid = result.json()["mailbox"]["mailbox_id"]
                self.assertNotIn(payload["password"], result.text)
            self.assertEqual(self.client.post(path, json=payload).status_code, 409)
            create.assert_called_once()
        cfg, = mail_worker.load_configs(self.root)
        self.assertEqual((cfg["email"], cfg["workspace_id"]), ("finance@example.com","geekforest"))

        url = f"/api/admin/mailboxes/{mid}/verify"
        with patch.object(mail_worker.imaplib, "IMAP4_SSL") as imap, patch.object(mail_worker.smtplib, "SMTP_SSL") as smtp, \
             patch.object(app, "worker") as worker, patch.object(app, "stalwart_list", return_value=domains), \
             patch.object(app, "domain_mail_status") as dns:
            self.login("eddy-personal")
            self.assertEqual(self.client.post(url).status_code, 404)
            self.login("geekforest")
            self.assertEqual(self.client.post(url, headers={"Origin": "https://other.invalid"}).status_code, 403)
            imap.assert_not_called()
            worker.thread.is_alive.return_value = True
            dns.return_value = {"checks":[{"id":"mx","passed":True}]}
            client = imap.return_value.__enter__.return_value
            client.select.return_value = ("OK", [b"0"])
            relay = smtp.return_value.__enter__.return_value
            self.assertTrue(self.client.post(url).json()["ready"])
            client.select.assert_called_once_with("INBOX", readonly=True)
            relay.login.assert_called_once()
            relay.send_message.assert_not_called()
            relay.login.side_effect = mail_worker.smtplib.SMTPAuthenticationError(535, payload["password"].encode())
            dns.return_value = {"checks":[{"id":"dkim","passed":False}]}
            response = self.client.post(url)
            self.assertNotIn(payload["password"], response.text)
            self.assertFalse(response.json()["ready"])
            self.assertFalse(response.json()["checks"]["smtp"])
            self.assertFalse(response.json()["checks"]["dkim"])
        worker = mail_worker.MailWorker(self.root, app.db, app.receive_mail)
        with patch.object(mail_worker.imaplib, "IMAP4_SSL") as imap:
            imap.return_value.uid.side_effect = [("OK", [b"1"]), ("OK", [(b"1", b"From: User <sender@example.com>\r\nSubject: Example\r\n\r\nHello")])]
            worker.sync_mailbox(cfg)
        with app.db() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM tickets WHERE mailbox_id=?", (mid,)).fetchone()[0], 1)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM outbox").fetchone()[0], 0)
            conn.execute("UPDATE mailboxes SET enabled=0 WHERE id=?", (mid,))
        worker._sync_config([cfg])
        self.assertFalse(mail_worker.load_configs(self.root))
        self.assertEqual(self.client.post(url).status_code, 404)

    def test_all_workspaces_is_membership_scoped_and_directory_only(self):
        with app.db() as conn:
            for wid in ("google-admob", "private"):
                conn.execute("INSERT INTO workspaces VALUES(?,?,?,?,?)", (wid, wid, wid, app.now(), app.now()))
                conn.execute("""INSERT INTO mailboxes(id,name,email,color,created_at,workspace_id)
                                VALUES(?,?,?,'#000000',?,?)""",
                             (wid, wid, wid+"@example.com", app.now(), wid))
            conn.execute("INSERT INTO workspace_memberships VALUES('user-admin','google-admob','admin',?)", (app.now(),))
        url = "/api/admin/mailboxes"
        expanded = url + "?all_workspaces=true"
        self.assertNotIn("google-admob@example.com", self.client.get(url).text)
        with patch.object(app, "mailbox_runtime_configs", return_value={"google-admob":{"password":secrets.token_urlsafe()}}):
            response = self.client.get(expanded)
            self.assertEqual(response.status_code, 200)
            result = response.json()
            self.assertEqual(result["workspace_id"], "geekforest")
            by_id = {m["id"]: m for m in result["mailboxes"]}
            self.assertNotIn("private", by_id)
            self.assertEqual(set(by_id["google-admob"]),
                             {"id","name","email","workspace_id","workspace_name","mailbox_tag","enabled"})
            self.assertEqual(self.client.post(url + "/google-admob/secret").status_code, 404)
        with app.db() as conn:
            conn.execute("DELETE FROM workspace_memberships WHERE workspace_id='google-admob'")
        self.assertNotIn("google-admob@example.com", self.client.get(expanded).text)
        with app.db() as conn:
            conn.execute("UPDATE users SET is_admin=0")
        self.assertEqual(self.client.get(expanded).status_code, 403)
        self.client.cookies.clear()
        self.assertEqual(self.client.get(expanded).status_code, 401)

    def test_project_dot_tenant_and_inbox_scope(self):
        path = "/api/admin/project-mail/read-keys"
        api = "/api/v1/mail/projects"
        payload = {"workspace_id": "geekforest", "scope": "all_enabled_projects"}
        app.init_db()  # additive schema is rerunnable
        with app.db() as conn:
            for i, mailbox in enumerate(["project-1", "project-2", "project-3", "project-4",
                                         "eddy-1", "project-5x", "project-6", "project-7"]):
                conn.execute("""INSERT INTO mailboxes(id,name,email,color,created_at,enabled,workspace_id)
                    VALUES(?,?,?,'blue',?,?,?)""", (mailbox, "Sample" if i < 6 else "Other" if i == 6 else "Empty",
                    f"m{i}@example.com", app.now(), int(i != 2), "eddy-personal" if i == 3 else "geekforest"))
                if i == 7:
                    continue
                conn.execute("""INSERT INTO tickets(id,subject,customer_name,customer_email,mailbox_id,status,
                    priority,assignee,created_at,updated_at) VALUES(?,'Support','T','t@example.com',?,
                    ?,'normal','test',?,?)""", (f"t{i}", mailbox, "resolved" if i == 1 else "open", app.now(), app.now()))
                for j, body in enumerate(["cannot connect", "still cannot connect", "secret outbound"]):
                    conn.execute("""INSERT INTO messages(id,ticket_id,direction,sender_name,sender_email,body,created_at)
                        VALUES(?,?,?,'Buyer','test@example.com',?,'2026-10-10T18:00:00+00:00')""",
                        (f"m{i}-{j}", f"t{i}", "outbound" if j == 2 else "inbound", body))
        self.assertEqual(self.client.post(path, json=payload, headers={"Origin": "https://other.invalid"}).status_code, 403)
        self.assertEqual(self.client.post(path, json={"workspace_id": "geekforest"}).status_code, 422)
        self.login("eddy-personal")
        self.assertEqual(self.client.get(path).status_code, 403)
        self.assertEqual(self.client.post(path, json=payload).status_code, 403)
        self.login("geekforest")
        self.assertEqual(self.client.post(api, json={}).status_code, 401)
        grant = self.client.post(path, json=payload).json()
        self.assertNotIn(grant["token"], self.client.get(path).text)
        auth = {"Authorization": "Bearer " + grant["token"]}
        view = {"view": "messages", "project": "Sample"}
        with TestClient(app.app, base_url="https://testserver", headers=auth) as dot:
            self.assertEqual(dot.post("/api/v1/mail/search", json={}).status_code, 401)
            self.assertEqual(dot.get(path).status_code, 401)
            res = dot.post(api, json={})
            self.assertEqual(res.headers["cache-control"], "no-store")
            projects = {p["project"]: p for p in res.json()["projects"]}
            self.assertEqual(set(projects), {"Sample", "Empty", "Other"})
            self.assertEqual(projects["Empty"]["messages"], 0)
            p = projects["Sample"]
            self.assertEqual((p["mailboxes"], p["messages"], p["tickets"], p["unresolved"]), (2, 4, 2, 1))
            self.assertEqual(p["topics"]["连接与速度"]["tickets"], 2)
            self.assertEqual(p["issue_tickets"], 2)
            self.assertEqual(p["issues"][0]["problem"], "连接与速度")
            self.assertEqual(set(p["issues"][0]["evidence"]), {"t0", "t1"})
            self.assertNotIn("cannot connect", res.text)
            for data in ({"view": "messages"}, {"cursor": "x"}, {"workspace_id": "eddy-personal"},
                         {**view, "limit": 21}, {"start": "2026-10-11", "end": "2026-10-10"}):
                self.assertEqual(dot.post(api, json=data).status_code, 422)
            search = {**view, "query": "CONNECT", "topic": "连接与速度", "limit": 2, "end": "2026-10-10"}
            page = dot.post(api, json=search).json()
            self.assertEqual(page["next_cursor"], "m1-0")
            self.assertNotIn("body", page["messages"][0])
            page = dot.post(api, json={**search, "cursor": page["next_cursor"]}).json()
            self.assertEqual([x["message_id"] for x in page["messages"]], ["m0-1", "m0-0"])
            self.assertIsNone(page["next_cursor"])
            self.assertEqual(dot.post(api, json={**view, "start": "2026-10-11"}).json()["messages"], [])
            detail = dot.post(api, json={**view, "message_id": "m0-0"}).json()
            self.assertEqual(detail["messages"][0]["body"], "cannot connect")
            for mid in ("m0-2", "m2-0", "m3-0", "m4-0", "m5-0", "m6-0"):
                self.assertEqual(dot.post(api, json={**view, "message_id": mid}).status_code, 404)
                self.assertEqual(dot.post(api, json={**view, "cursor": mid}).status_code, 400)
            with app.db() as conn:
                self.assertEqual(conn.execute("SELECT is_read FROM messages WHERE id='m0-0'").fetchone()[0], 0)
                conn.execute("UPDATE mailboxes SET enabled=0 WHERE id='project-1'")
            self.assertEqual(dot.post(api, json={**view, "message_id": "m0-0"}).status_code, 404)
            with app.db() as conn:
                conn.execute("UPDATE users SET is_admin=0 WHERE id='user-admin'")
            self.assertEqual(dot.post(api, json={}).status_code, 401)
            with app.db() as conn:
                conn.execute("UPDATE users SET is_admin=1 WHERE id='user-admin'")
            self.assertEqual(self.client.post(path + "/" + grant["key"]["id"] + "/revoke", json={}).status_code, 200)
            self.assertEqual(dot.post(api, json={}).status_code, 401)

    def test_project_mail_triage(self):
        from project_mail import topic
        self.assertEqual(topic("Failed to deliver message", "cannot connect", ""), "投递异常")
        self.assertEqual(topic("Help", "（无正文）", ""), "无正文")
        self.assertEqual(topic("App crashing", "Please help", "无需回复"), "启动与崩溃")
        self.assertEqual(topic("Support", "Hi\n> cannot connect", ""), "待甄别")
        self.assertEqual(topic("Support", "How do I watch videos?", ""), "视频使用咨询")

    def test_dot_read_only_mail_and_scope(self):
        path = "/api/admin/mailboxes/support/read-keys"
        api = "/api/v1/mail/search"
        with app.db() as conn:
            email = conn.execute("SELECT email FROM mailboxes WHERE id='support'").fetchone()[0]
            for i, mailbox in enumerate(["support", "support", "sales", "support"]):
                tid = f"dot-ticket-{i}"
                conn.execute("""INSERT INTO tickets(id,subject,customer_name,customer_email,mailbox_id,status,
                    priority,assignee,created_at,updated_at) VALUES(?, 'Receipt','Buyer','test@example.com',?,
                    'open','normal','test',?,?)""", (tid, mailbox, app.now(), app.now()))
                conn.execute("""INSERT INTO messages(id,ticket_id,direction,sender_name,sender_email,body,created_at)
                    VALUES(?,?,?,'Buyer','test@example.com','only-dot-测试正文',?)""",
                    (f"dot-{i}",tid,"outbound" if i == 3 else "inbound",app.now()))
        grant = {"workspace_id":"geekforest","email":email}
        self.assertEqual(self.client.post(path, json=grant, headers={"Origin":"https://other.invalid"}).status_code,403)
        self.assertEqual(self.client.post(path, json={**grant,"email":"other@example.com"}).status_code,404)
        self.assertEqual(self.client.post(path, json={**grant,"days":9999}).status_code,422)
        self.login("eddy-personal")
        self.assertEqual(self.client.post(path, json=grant).status_code,403)
        self.login("geekforest")
        created = self.client.post(path, json=grant)
        self.assertEqual(created.status_code,200)
        self.assertEqual(created.headers["cache-control"],"no-store")
        token = created.json()["token"]
        key_id = created.json()["key"]["id"]
        revoke = path + "/" + key_id + "/revoke"
        self.assertNotIn(token,self.client.get(path).text)
        auth = {"Authorization":"Bearer "+token}
        self.assertEqual(self.client.post(api,json={}).status_code,401)
        with TestClient(app.app,base_url="https://testserver",headers=auth) as dot:
            self.assertEqual(dot.post("/api/v1/mail/projects",json={}).status_code,401)
            self.assertEqual(dot.get("/api/admin/mailboxes").status_code,401)
            self.assertEqual(dot.post("/api/mail/incoming",json={}).status_code,401)
            self.assertEqual(dot.post(api,json={"mailbox_id":"sales"}).status_code,422)
            self.assertEqual(dot.post(api,json={"limit":21}).status_code,422)
            result=dot.post(api,json={"query":"测试正文","sender":"TEST@","limit":1})
            self.assertEqual(result.status_code,200)
            self.assertEqual(result.headers["cache-control"],"no-store")
            self.assertEqual(result.json()["messages"][0]["message_id"],"dot-1")
            self.assertNotIn("body",result.json()["messages"][0])
            cursor=result.json()["next_cursor"]
            page=dot.post(api,json={"query":"only-dot","cursor":cursor}).json()
            self.assertEqual([x["message_id"] for x in page["messages"]],["dot-0"])
            self.assertIsNone(page["next_cursor"])
            detail=dot.post(api,json={"message_id":"dot-1"}).json()
            self.assertEqual(detail["messages"][0]["body"],"only-dot-测试正文")
            for mid in ("dot-2","dot-3","unknown"):
                self.assertEqual(dot.post(api,json={"message_id":mid}).status_code,404)
                self.assertEqual(dot.post(api,json={"cursor":mid}).status_code,400)
            with app.db() as conn:
                self.assertEqual(conn.execute("SELECT is_read FROM messages WHERE id='dot-1'").fetchone()[0],0)
                self.assertNotEqual(conn.execute("SELECT digest FROM mailbox_read_keys").fetchone()[0],token)
                conn.execute("UPDATE mailboxes SET enabled=0 WHERE id='support'")
            self.assertEqual(dot.post(api,json={}).status_code,401)
            with app.db() as conn:
                conn.execute("UPDATE mailboxes SET enabled=1 WHERE id='support'")
                conn.execute("UPDATE users SET is_admin=0 WHERE id='user-admin'")
            self.assertEqual(dot.post(api,json={}).status_code,401)
            with app.db() as conn:
                conn.execute("UPDATE users SET is_admin=1 WHERE id='user-admin'")
                conn.execute("UPDATE mailbox_read_keys SET expires_at=1")
            self.assertEqual(dot.post(api,json={}).status_code,401)
            with app.db() as conn:
                conn.execute("UPDATE mailbox_read_keys SET expires_at=?", (int(time.time())+600,))
            self.login("eddy-personal")
            self.assertEqual(self.client.post(revoke).status_code,404)
            self.login("geekforest")
            self.assertEqual(self.client.post(revoke).status_code,200)
            self.assertEqual(dot.post(api,json={}).status_code,401)
            self.assertFalse(self.client.get(path).json()["keys"])
