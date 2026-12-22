"""Read-only, single-mailbox access for external assistants."""
import hashlib
import logging
import re
import secrets
import time
import uuid
from typing import Literal

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

SEARCH_PATH = "/api/v1/mail/search"
ADMIN_PATH = "/api/admin/mailboxes/{mailbox_id}/read-keys"
audit = logging.getLogger("ticket-audit")


class Grant(BaseModel):
    model_config = ConfigDict(extra="forbid")
    workspace_id: str = Field(min_length=1, max_length=100)
    email: str = Field(min_length=3, max_length=320)
    days: Literal[7, 30, 90] = 30


class Search(BaseModel):
    model_config = ConfigDict(extra="forbid")
    query: str = Field(default="", max_length=200)
    sender: str = Field(default="", max_length=254)
    limit: int = Field(default=10, ge=1, le=20)
    cursor: str | None = Field(default=None, min_length=1, max_length=160)
    message_id: str | None = Field(default=None, min_length=1, max_length=160)


def private(**fields):
    return JSONResponse({"ok": True, **fields}, headers={"Cache-Control": "no-store"})


def token_owner(conn, request):
    match = re.fullmatch(r"Bearer (gfm_[A-Za-z0-9_-]{43})", request.headers.get("authorization", ""), re.I)
    if match:
        digest = hashlib.sha256(match[1].encode()).hexdigest()
        row = conn.execute("""SELECT k.id,k.mailbox_id,k.mailbox_email,k.workspace_id,k.user_id
            FROM mailbox_read_keys k JOIN users u ON u.id=k.user_id
            JOIN workspace_memberships wm ON wm.user_id=u.id AND wm.workspace_id=k.workspace_id
            JOIN mailboxes m ON m.id=k.mailbox_id AND m.workspace_id=k.workspace_id AND m.email=k.mailbox_email
            WHERE k.digest=? AND k.revoked_at IS NULL AND k.expires_at>?
              AND u.enabled=1 AND u.is_admin=1 AND m.enabled=1""", (digest, int(time.time()))).fetchone()
        if row:
            return row
    raise HTTPException(401, detail={"error": "INVALID_MAIL_KEY"}, headers={"WWW-Authenticate": "Bearer"})


def read_messages(conn, mailbox_id, payload):
    conditions = ["t.mailbox_id=?", "m.direction='inbound'"]
    args = [mailbox_id]
    if payload.message_id:
        if payload.cursor or payload.query or payload.sender:
            raise HTTPException(422, detail={"error": "USE_MESSAGE_ID_ONLY"})
        conditions.append("m.id=?")
        args.append(payload.message_id)
    if payload.cursor:
        cursor = conn.execute("""SELECT m.created_at,m.id FROM messages m JOIN tickets t ON t.id=m.ticket_id
            WHERE t.mailbox_id=? AND m.direction='inbound' AND m.id=?""", (mailbox_id, payload.cursor)).fetchone()
        if not cursor:
            raise HTTPException(400, detail={"error": "INVALID_CURSOR"})
        conditions.append("(m.created_at,m.id)<(?,?)")
        args.extend(cursor)
    if payload.sender.strip():
        conditions.append("instr(lower(m.sender_email),lower(?))>0")
        args.append(payload.sender.strip())
    if payload.query.strip():
        fields = ("t.subject", "m.sender_name", "m.sender_email", "m.body")
        conditions.append("(" + " OR ".join(f"instr(lower({field}),lower(?))>0" for field in fields) + ")")
        args.extend([payload.query.strip()] * len(fields))
    content = "m.body" if payload.message_id else "substr(m.body,1,200) AS preview"
    rows = [dict(row) for row in conn.execute(f"""
        SELECT m.id AS message_id, m.created_at, m.sender_name, m.sender_email, t.subject, {content}
        FROM tickets t JOIN messages m ON m.ticket_id=t.id
        WHERE {' AND '.join(conditions)}
        ORDER BY m.created_at DESC, m.id DESC LIMIT ?""", (*args, payload.limit + 1))]
    if payload.message_id and not rows:
        raise HTTPException(404, detail={"error": "MESSAGE_NOT_FOUND"})
    cursor = rows[payload.limit - 1]["message_id"] if len(rows) > payload.limit else None
    return rows[:payload.limit], cursor


def install(a):
    @a.app.get(ADMIN_PATH)
    def list_keys(mailbox_id: str, request: Request):
        ctx = a.require_admin(request)
        with a.db() as conn:
            keys = [dict(row) for row in conn.execute("""SELECT id,created_at,expires_at
                FROM mailbox_read_keys WHERE user_id=? AND workspace_id=? AND mailbox_id=?
                AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC""",
                (ctx["id"], ctx["workspace_id"], mailbox_id, int(time.time())))]
        return private(keys=keys, workspace_id=ctx["workspace_id"])

    @a.app.post(ADMIN_PATH)
    def issue_key(mailbox_id: str, payload: Grant, request: Request):
        ctx = a.mailbox_admin_write(request, payload.workspace_id)
        scope = (ctx["id"], ctx["workspace_id"], mailbox_id)
        now = int(time.time())
        expiry = now + payload.days * 86400
        key_id = uuid.uuid4().hex
        token = "gfm_" + secrets.token_urlsafe(32)
        with a.db() as conn:
            conn.execute("BEGIN IMMEDIATE")
            if not conn.execute("""SELECT 1 FROM mailboxes WHERE id=? AND workspace_id=?
                    AND enabled=1 AND email=? AND instr(email,'@')>1""",
                    (mailbox_id, ctx["workspace_id"], payload.email)).fetchone():
                raise HTTPException(404, detail={"error": "MAILBOX_NOT_FOUND"})
            count = conn.execute("""SELECT count(*) FROM mailbox_read_keys WHERE user_id=? AND workspace_id=?
                AND mailbox_id=? AND revoked_at IS NULL AND expires_at>?""", (*scope, now)).fetchone()[0]
            if count >= 5:
                raise HTTPException(409, detail={"error": "MAIL_KEY_LIMIT"})
            conn.execute("""INSERT INTO mailbox_read_keys
                (id,digest,user_id,workspace_id,mailbox_id,mailbox_email,created_at,expires_at)
                VALUES(?,?,?,?,?,?,?,?)""",
                (key_id, hashlib.sha256(token.encode()).hexdigest(), *scope, payload.email, now, expiry))
        audit.info("mail key created user=%s workspace=%s mailbox=%s key=%s ip=%s",
                   *scope, key_id, request.client.host if request.client else "-")
        return private(token=token, key={"id": key_id, "created_at": now, "expires_at": expiry})

    @a.app.post(ADMIN_PATH + "/{key_id}/revoke")
    def revoke_key(mailbox_id: str, key_id: uuid.UUID, request: Request):
        ctx = a.mailbox_admin_write(request)
        scope = (ctx["id"], ctx["workspace_id"], mailbox_id)
        with a.db() as conn:
            changed = conn.execute("""UPDATE mailbox_read_keys SET revoked_at=COALESCE(revoked_at,?)
                WHERE user_id=? AND workspace_id=? AND mailbox_id=? AND id=?""",
                (int(time.time()), *scope, key_id.hex)).rowcount
            if not changed:
                raise HTTPException(404, detail={"error": "MAIL_KEY_NOT_FOUND"})
        audit.info("mail key revoked user=%s workspace=%s mailbox=%s key=%s ip=%s",
                   *scope, key_id.hex, request.client.host if request.client else "-")
        return private()

    @a.app.post(SEARCH_PATH)
    def search_mail(payload: Search, request: Request):
        with a.db() as conn:
            conn.execute("BEGIN")
            grant = token_owner(conn, request)
            rows, cursor = read_messages(conn, grant["mailbox_id"], payload)
        audit.info("mail read key=%s mailbox=%s detail=%s count=%d ip=%s", grant["id"],
                   grant["mailbox_id"], bool(payload.message_id), len(rows), request.client.host if request.client else "-")
        return private(mailbox=grant["mailbox_email"], messages=rows, next_cursor=cursor)
