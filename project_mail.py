"""Read-only Dot access to GeekForest project inboxes. No mailbox credentials."""
import hashlib
import re
import secrets
import time
import uuid
from datetime import date, timedelta
from typing import Literal

from fastapi import HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from mail_api import audit, private

PATH = "/api/v1/mail/projects"
ADMIN = "/api/admin/project-mail/read-keys"
SCOPE = """b.workspace_id='geekforest' AND b.enabled=1 AND b.id GLOB 'project-[0-9]*'
           AND substr(b.id,9) NOT GLOB '*[^0-9]*' AND trim(b.name)<>''"""
# Triage hints only. Prefer explicit service notifications over quoted user text.
RULES = [(name, re.compile(pattern, re.I)) for name, pattern in (
    ("投递异常", r"failed to deliver|delay in message delivery|delivery status notification|undeliverable|mail delivery (?:failed|subsystem)|returned mail|your message (?:did not reach|could not be delivered|wasn't delivered)|problem delivering your message|退信|投递失败"),
    ("自动通知", r"family group to connect|if the button doesn.t work|centro de ayuda|登录.{0,8}(?:广告|Google)|ID.{0,30}登录|received your .{0,35}created .{0,10}ticket"),
    ("自动通知", r"verification code|one.time (?:password|code)|验证码|automatic reply|auto.?reply|out of office|we have received your (?:email|request|message)|ticket (?:has been )?created|continue (?:this|the) conversation|your request .{0,30}received"),
    ("平台政策", r"policy (?:issue|violation|warning|update)|violat.{0,30}polic|ad serving (?:has been |is )?(?:limit|restrict|disabl)|app (?:suspend|reject|remov)|account (?:suspend|disable)|政策违规|违反.{0,12}政策|广告投放受限|应用下架"),
    ("商务推广", r"appscreens|let.s connect|connect me (?:with|to)|connection (?:flow|states|details|controls|status)|real vpn connection tests|features like|your screenshots|users tap|when a server stops|increase your|quick question|development team"),
    ("商务推广", r"unsubscribe|business (?:proposal|inquiry)|monetiz|increase.{0,20}revenue|partnership|合作邀请|新客优选|商务合作|广告变现"),
    ("时长限制", r"time is (?:too )?short|un ?limited time|increase.{0,10}(?:minutes|time)|时长太短"),
    ("取消请求", r"cancel(?:l?ation)? (?:and delete|please)|can you cancel|取消服务"),
    ("支付受阻", r"can ?not pay|can.t pay|payment failed|支付失败"),
    ("下载失败", r"(?:app|application).{0,14}(?:not download|can.t download)|下载失败"),
    ("网页不可用", r"webpage.{0,24}not available|网页打不开"),
    ("界面无内容", r"not showing on the screen|not seeing anything|no se ve nada|白屏|黑屏"),
    ("激活失败", r"يتفعل|cannot activate|激活失败"),
    ("语言支持", r"traducir al espa[nñ]ol|change (?:the )?language|切换语言"),
    ("手机号验证", r"invalid phone number|phone number.{0,32}invalid|手机号.{0,6}无效"),
    ("安装与卸载", r"help me (?:to )?(?:install|delete it)|please remove$|uninstall|无法安装|卸载"),
    ("视频使用咨询", r"not getting videos|can.t access the movies|watch movies|no puedo ver.{0,10}video|(?:how|can.t|cannot|where|why|please|connected).{0,85}(?:video|watch|drama)|(?:watch|play).{0,18}video|看不了视频"),
    ("订阅与扣费", r"refund|cancel.{0,24}(?:subscr|payment|trial|premium)|charged (?:me|twice|for)|billing (?:issue|problem)|paid (?:for|but)|restore purchase|退款|扣费|取消订阅|оплат|подписк|вернуть деньги|reembolso|suscripci[oó]n"),
    ("账号与登录", r"log[ -]?in|sign[ -]?in|reset.{0,20}password|delete.{0,15}account|登录|登陆|注销账号|войти|парол|iniciar sesi[oó]n"),
    ("启动与崩溃", r"\b(?:crash\w*|freez\w*|stuck)\b|won.t open|not open|闪退|卡死|崩溃|вылета|не открыв"),
    ("连接与速度", r"\bconnect(?:ing|ion|ed)?\b|disconnect|too slow|no internet|无法连接|连不上|断连|掉线|网速|подключ|соединен|не работает|скорост|conectar|no conecta|اتصال|وصل نم|متصل نم"),
    ("功能不可用", r"\b(?:bug|error)\b|won.t work|not work|aren.t working|doesn.t work|کار نمیکند|no funciona|报错|ошибк"),
    ("广告体验", r"too many ads|stop all ads|remove ads|ads? (?:not|won.t|every)|广告太多|去广告|реклам"),
    ("播放失败", r"can not play|not playing|无法播放"),
    ("使用咨询", r"how (?:to|do|does|can)\b(?! get a new job| i help you)|please help|need help|怎么|如何|помогите|как (?:мне|можно)|\bayuda\b|c[oó]mo (?:puedo|se)\b"),
)]


def topic(subject, body, category):
    text = (body or "").strip()
    if text in ("", "（无正文）", "(无正文)"):
        text = ""
    # Do not let an old quoted message override the latest reply.
    snippet = re.split(r"\n(?:>|On .{1,160} wrote:|---+ ?Original Message)", text[:2500], maxsplit=1)[0]
    sample = " ".join((subject[:240] + " " + snippet).split())
    for name, pattern in RULES:
        if pattern.search(sample):
            return name
    if re.search(r"continue.{0,14}conversation|created.{0,14}ticket.{0,90}review", " ".join(text[:2500].split()), re.I):
        return "自动通知"
    if not text:
        return "无正文"
    if re.fullmatch(r"(?i)(?:hi|hola|hello|hey|ok|thanks|отправлено с iphone|sent from my iphone)[!. ]*", text):
        return "问候或签名"
    if category in ("Bug反馈", "使用咨询", "商务合作", "谷歌AdMob专区"):
        return category
    return "待甄别"


# Only actionable topics appear in issues. Counts for all remaining mail stay in topics.
NEXT_STEPS = {
    "时长限制": "核对免费时长和续时条件，检查页面是否写清规则。",
    "取消请求": "确认要取消的服务及订单归属，未核实前不要操作账户。",
    "支付受阻": "确认支付渠道和失败阶段，核对支付回调。",
    "下载失败": "核对商店地区、系统要求、下载链接与剩余空间。",
    "网页不可用": "补充页面地址、网络环境及报错，区分站点与连接异常。",
    "界面无内容": "核对首屏加载、权限和内容展示条件。",
    "激活失败": "核对激活入口、授权状态及报错。",
    "语言支持": "检查所需语言的入口和翻译覆盖。",
    "手机号验证": "确认是应用本身还是第三方服务提示号码无效，勿索取验证码。",
    "安装与卸载": "根据设备系统提供安装或移除步骤。",
    "视频使用咨询": "核对宣传与实际功能，区分内容获取和播放故障。",
    "订阅与扣费": "核查订单状态、续订和恢复购买记录。",
    "账号与登录": "检查登录流程，确认第三方账号与本应用的边界。",
    "启动与崩溃": "收集系统、版本、复现步骤及崩溃日志。",
    "连接与速度": "核查网络、地区、节点可用性和客户端连接日志。",
    "功能不可用": "先核实具体失效功能、版本和触发步骤。",
    "广告体验": "检查广告频率、关闭入口及免广告规则。",
    "播放失败": "确认播放来源、网络状态和失败提示。",
    "使用咨询": "核对首次使用流程，完善操作指引。",
    "谷歌AdMob专区": "到政策中心核实邮件事项，分类本身不代表违规。",
    "平台政策": "核对平台后台的政策通知和截止日期。",
    "Bug反馈": "复现问题并记录影响版本。",
}


class Grant(BaseModel):
    model_config = ConfigDict(extra="forbid")
    workspace_id: Literal["geekforest"]
    scope: Literal["all_enabled_projects"]
    days: Literal[7, 30, 90] = 7


class Query(BaseModel):
    model_config = ConfigDict(extra="forbid")
    view: Literal["summary", "messages"] = "summary"
    project: str | None = Field(default=None, min_length=1, max_length=128)
    start: date | None = None
    end: date | None = None
    topic: str | None = Field(default=None, min_length=1, max_length=64)
    query: str | None = Field(default=None, min_length=1, max_length=200)
    limit: int = Field(default=10, ge=1, le=20)
    cursor: str | None = Field(default=None, min_length=1, max_length=160)
    message_id: str | None = Field(default=None, min_length=1, max_length=160)


def query_projects(conn, q):
    if (q.start and q.end and q.start > q.end) or q.end == date.max:
        raise HTTPException(422, detail={"error": "INVALID_DATE_RANGE"})
    if q.view == "summary" and (q.cursor or q.message_id or q.topic or q.query):
        raise HTTPException(422, detail={"error": "USE_MESSAGES_VIEW"})
    if q.view == "messages" and not q.project:
        raise HTTPException(422, detail={"error": "PROJECT_REQUIRED"})
    if q.message_id and (q.cursor or q.query or q.topic or q.start or q.end):
        raise HTTPException(422, detail={"error": "USE_MESSAGE_ID_ONLY"})

    scope, values = SCOPE, []
    if q.project:
        scope += " AND b.name=?"
        values.append(q.project)
    boxes = list(conn.execute(f"SELECT b.name,count(*) FROM mailboxes b WHERE {scope} GROUP BY b.name ORDER BY b.name", values))
    if q.project and not boxes:
        raise HTTPException(404, detail={"error": "PROJECT_NOT_FOUND"})
    source = f""" FROM mailboxes b JOIN tickets t ON t.mailbox_id=b.id
        JOIN messages m ON m.ticket_id=t.id WHERE {scope} AND m.direction='inbound'"""
    if q.start:
        source += " AND m.created_at>=?"
        values.append(q.start.isoformat())
    if q.end:
        source += " AND m.created_at<?"
        values.append((q.end + timedelta(days=1)).isoformat())
    if q.message_id:
        source += " AND m.id=?"
        values.append(q.message_id)
    if q.query:
        source += " AND (instr(lower(t.subject),lower(?)) OR instr(lower(m.body),lower(?)))"
        values.extend([q.query, q.query])
    if q.cursor:
        anchor = conn.execute("SELECT m.created_at,m.id" + source + " AND m.id=?", (*values, q.cursor)).fetchone()
        if not anchor:
            raise HTTPException(400, detail={"error": "INVALID_CURSOR"})
        source += " AND (m.created_at,m.id)<(?,?)"
        values.extend(anchor)
    if q.view == "messages":
        if q.topic:
            conn.create_function("project_topic", 3, topic)
            source += " AND project_topic(t.subject,substr(m.body,1,2500),t.ai_category)=?"
            values.append(q.topic)
        content = "m.body" if q.message_id else "substr(m.body,1,2500) AS snippet"
        rows = [dict(r) for r in conn.execute(f"""SELECT b.name AS project,t.id AS ticket_id,t.subject,
            t.status,t.priority,t.ai_category,m.id AS message_id,m.created_at,{content}""" + source +
            " ORDER BY m.created_at DESC,m.id DESC LIMIT ?", (*values, q.limit + 1))]
        if q.message_id and not rows:
            raise HTTPException(404, detail={"error": "MESSAGE_NOT_FOUND"})
        for row in rows:
            body = row["body"] if q.message_id else row.pop("snippet")
            row["topic"] = topic(row["subject"], body[:2500], row["ai_category"])
            if not q.message_id:
                row["preview"] = body[:200]
        cursor = rows[q.limit-1]["message_id"] if len(rows) > q.limit else None
        return {"messages": rows[:q.limit], "next_cursor": cursor}

    projects = {code: dict(project=code, mailboxes=n, messages=0, tickets=0, unresolved=0,
                           latest=None, issue_tickets=0, topics={}) for code, n in boxes}
    # Count each ticket once per topic. Multiple inbound replies still count as messages.
    previous = None
    for code, tid, status, category, subject, body, mid, stamp in conn.execute(
            """SELECT b.name,t.id,t.status,t.ai_category,t.subject,substr(m.body,1,2500),m.id,m.created_at"""
            + source + " ORDER BY t.id,m.created_at DESC,m.id DESC", values):
        p = projects[code]
        if tid != previous:
            seen = set()
            counted_issue = False
            p["tickets"] += 1
            p["unresolved"] += int(status != "resolved")
            previous = tid
        p["messages"] += 1
        p["latest"] = max(p["latest"] or "", stamp)
        label = topic(subject, body, category)
        if label in NEXT_STEPS and not counted_issue:
            p["issue_tickets"] += 1
            counted_issue = True
        bucket = p["topics"].setdefault(label, dict(messages=0, tickets=0, unresolved=0, latest="", sample_tickets=[]))
        bucket["messages"] += 1
        if label == "投递异常":
            codes = bucket.setdefault("smtp_codes", {})
            for code_value in set(re.findall(r"\b[45]\.[0-9]\.[0-9]{1,2}\b", body)):
                codes[code_value] = codes.get(code_value, 0) + 1
        if label not in seen:
            bucket["tickets"] += 1
            bucket["unresolved"] += int(status != "resolved")
            seen.add(label)
            samples = bucket["sample_tickets"]
            samples.append((stamp, tid))
            samples.sort(reverse=True)
            del samples[3:]
        if stamp > bucket["latest"]:
            bucket.update(latest=stamp, ticket_id=tid, message_id=mid)
    for project in projects.values():
        project["issues"] = []
        for label, item in project["topics"].items():
            item["sample_tickets"] = [tid for _, tid in item["sample_tickets"]]
            if label in NEXT_STEPS:
                project["issues"].append(dict(problem=label, tickets=item["tickets"],
                    unresolved=item["unresolved"], latest=item["latest"],
                    evidence=item["sample_tickets"], next_step=NEXT_STEPS[label]))
        project["issues"].sort(key=lambda issue: (-issue["tickets"], issue["problem"]))
    return {"projects": list(projects.values()), "timezone": "UTC", "classification": "heuristic-v1"}


def admin(ctx):
    if ctx["workspace_id"] != "geekforest":
        raise HTTPException(403, detail={"error": "WORKSPACE_FORBIDDEN"})
    return ctx["id"]


def install(a):
    @a.app.get(ADMIN)
    def list_keys(request: Request):
        uid = admin(a.require_admin(request))
        with a.db() as conn:
            keys = [dict(r) for r in conn.execute("""SELECT id,created_at,expires_at FROM project_mail_read_keys
                WHERE user_id=? AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC""",
                (uid, int(time.time())))]
        return private(keys=keys, workspace_id="geekforest")

    @a.app.post(ADMIN)
    def issue(request: Request, payload: Grant):
        uid = admin(a.mailbox_admin_write(request, payload.workspace_id))
        now = int(time.time())
        key = dict(id=uuid.uuid4().hex, created_at=now, expires_at=now + payload.days * 86400)
        token = "gfp_" + secrets.token_urlsafe(32)
        with a.db() as conn:
            conn.execute("BEGIN IMMEDIATE")
            if conn.execute("""SELECT count(*) FROM project_mail_read_keys
                    WHERE user_id=? AND revoked_at IS NULL AND expires_at>?""", (uid, now)).fetchone()[0] >= 5:
                raise HTTPException(409, detail={"error": "MAIL_KEY_LIMIT"})
            conn.execute("""INSERT INTO project_mail_read_keys(id,user_id,digest,created_at,expires_at)
                VALUES(?,?,?,?,?)""", (key["id"], uid, hashlib.sha256(token.encode()).hexdigest(), now, key["expires_at"]))
        audit.info("project mail key created user=%s key=%s ip=%s", uid, key["id"], request.client.host if request.client else "-")
        return private(token=token, key=key)

    @a.app.post(ADMIN + "/{key_id}/revoke")
    def revoke(request: Request, key_id: uuid.UUID):
        uid = admin(a.mailbox_admin_write(request))
        with a.db() as conn:
            if not conn.execute("""UPDATE project_mail_read_keys SET revoked_at=COALESCE(revoked_at,?)
                    WHERE id=? AND user_id=?""", (int(time.time()), key_id.hex, uid)).rowcount:
                raise HTTPException(404, detail={"error": "MAIL_KEY_NOT_FOUND"})
        audit.info("project mail key revoked user=%s key=%s ip=%s", uid, key_id.hex, request.client.host if request.client else "-")
        return private()

    @a.app.post(PATH)
    def projects(request: Request, payload: Query):
        match = re.fullmatch(r"(?i:Bearer) (gfp_[A-Za-z0-9_-]{43})", request.headers.get("authorization", ""))
        with a.db() as conn:
            conn.execute("BEGIN")
            grant = match and conn.execute("""SELECT k.id FROM project_mail_read_keys k
                JOIN users u ON u.id=k.user_id JOIN workspace_memberships wm ON wm.user_id=u.id
                WHERE k.digest=? AND k.revoked_at IS NULL AND k.expires_at>? AND u.enabled=1
                  AND u.is_admin=1 AND wm.workspace_id='geekforest'""",
                (hashlib.sha256(match[1].encode()).hexdigest(), int(time.time()))).fetchone()
            if not grant:
                raise HTTPException(401, detail={"error": "INVALID_MAIL_KEY"})
            result = query_projects(conn, payload)
        audit.info("project mail read key=%s view=%s detail=%s count=%d ip=%s", grant["id"], payload.view,
                   bool(payload.message_id), len(result.get("projects", result.get("messages", []))),
                   request.client.host if request.client else "-")
        return private(**result)
