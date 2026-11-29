import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { readFileSync, existsSync, statSync, writeFileSync, unlinkSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
const dbPath = process.env.LEDGER_DB_PATH ?? "/opt/ledger-mcp/data/ledger.db";
let db = new Database(dbPath);
/* ---------- schema / migration（顺序重要：先建表再 ALTER） ---------- */
db.exec(`
  CREATE TABLE IF NOT EXISTS entries (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    category TEXT NOT NULL,
    amount INTEGER NOT NULL DEFAULT 0,
    date TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_dedup ON entries (lower(title), category, date);
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS audit_events (
    id TEXT PRIMARY KEY,
    entry_id TEXT NOT NULL,
    action TEXT NOT NULL,
    actor TEXT NOT NULL,
    task_id TEXT,
    before_json TEXT,
    after_json TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_audit_entry ON audit_events (entry_id);
  CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_events (created_at);
`);
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA busy_timeout = 5000;");
function columnExists(table, name) {
    const cols = db.prepare("PRAGMA table_info(" + table + ")").all();
    return cols.some((c) => String(c.name) === name);
}
if (!columnExists("entries", "task_id"))
    db.exec("ALTER TABLE entries ADD COLUMN task_id TEXT;");
if (!columnExists("entries", "created_by"))
    db.exec("ALTER TABLE entries ADD COLUMN created_by TEXT NOT NULL DEFAULT 'agent';");
if (!columnExists("entries", "updated_by"))
    db.exec("ALTER TABLE entries ADD COLUMN updated_by TEXT;");
if (!columnExists("entries", "status"))
    db.exec("ALTER TABLE entries ADD COLUMN status TEXT NOT NULL DEFAULT 'draft';");
if (!columnExists("entries", "version"))
    db.exec("ALTER TABLE entries ADD COLUMN version INTEGER NOT NULL DEFAULT 0;");
if (!columnExists("entries", "claimed_by"))
    db.exec("ALTER TABLE entries ADD COLUMN claimed_by TEXT;");
if (!columnExists("entries", "claimed_nick"))
    db.exec("ALTER TABLE entries ADD COLUMN claimed_nick TEXT;");
if (!columnExists("entries", "extra"))
    db.exec("ALTER TABLE entries ADD COLUMN extra TEXT NOT NULL DEFAULT '{}';");
if (!columnExists("entries", "dedupe_key"))
    db.exec("ALTER TABLE entries ADD COLUMN dedupe_key TEXT;");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_dedupe_key ON entries (dedupe_key) WHERE dedupe_key IS NOT NULL;");
db.exec(`
  CREATE TABLE IF NOT EXISTS task_schemas (
    task_id TEXT PRIMARY KEY,
    schema_json TEXT NOT NULL,
    desc TEXT,
    created_at TEXT NOT NULL
  );
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS task_configs (
    task_id TEXT PRIMARY KEY,
    config_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL,
    updated_by TEXT
  );
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS progress_log (
    id TEXT PRIMARY KEY,
    entry_id TEXT NOT NULL,
    agent TEXT NOT NULL DEFAULT '(无)',
    percent INTEGER,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
`);
if (!columnExists("progress_log", "extra"))
    db.exec("ALTER TABLE progress_log ADD COLUMN extra TEXT;");
db.exec("CREATE INDEX IF NOT EXISTS idx_progress_entry ON progress_log (entry_id)");
db.exec("CREATE INDEX IF NOT EXISTS idx_progress_created ON progress_log (created_at)");
db.exec(`
  CREATE TABLE IF NOT EXISTS entry_subtasks (
    entry_id     TEXT NOT NULL,
    step_key     TEXT NOT NULL,
    task_id      TEXT NOT NULL,
    label        TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'todo',
    claimed_by   TEXT,
    claimed_nick TEXT,
    percent      INTEGER NOT NULL DEFAULT 0,
    extra        TEXT NOT NULL DEFAULT '{}',
    version      INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    PRIMARY KEY (entry_id, step_key)
  );
  CREATE INDEX IF NOT EXISTS idx_subtasks_task ON entry_subtasks (task_id, status);
  CREATE INDEX IF NOT EXISTS idx_subtasks_claim ON entry_subtasks (claimed_by);
`);
/* ---------- 按任务备份 / 还原：每个 taskId 独立 SQLite 文件，6 槽位 + 还原前快照 ---------- */
const BACKUP_DIR = join(dirname(dbPath), "backups");
const EPOCH_FILE = join(dirname(dbPath), ".restore-epoch");
const BACKUP_SLOTS = [
    { key: "10m", label: "10 分钟前", ms: 10 * 60 * 1000 },
    { key: "20m", label: "20 分钟前", ms: 20 * 60 * 1000 },
    { key: "30m", label: "30 分钟前", ms: 30 * 60 * 1000 },
    { key: "6h", label: "6 小时前", ms: 6 * 60 * 60 * 1000 },
    { key: "1d", label: "1 天前", ms: 24 * 60 * 60 * 1000 },
    { key: "7d", label: "7 天前", ms: 7 * 24 * 60 * 60 * 1000 },
];
const BACKUP_PREFIX = "ledger-backup-";
const BACKUP_NAME_RE = /^ledger-backup-(10m|20m|30m|6h|1d|7d|pre-restore)-(.+)-(\d{8}-\d{6})\.db$/;
const TASK_TABLES = ["entries", "entry_subtasks", "progress_log", "audit_events", "task_schemas", "task_configs"];
const safeTaskId = (t) => t.replace(/[^A-Za-z0-9_-]+/g, "_");
const sqlQuote = (v) => v.replace(/'/g, "''");
let currentEpoch = "0";
try {
    currentEpoch = existsSync(EPOCH_FILE) ? (readFileSync(EPOCH_FILE, "utf8").trim() || "0") : "0";
}
catch { /* ignore */ }
if (!existsSync(BACKUP_DIR))
    mkdirSync(BACKUP_DIR, { recursive: true });
function backupFile(slot, taskId, ts) {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    return join(BACKUP_DIR, `${BACKUP_PREFIX}${slot}-${safeTaskId(taskId)}-${stamp}.db`);
}
function allTaskIds() {
    const set = new Set();
    try {
        for (const r of db.prepare("SELECT DISTINCT task_id FROM entries WHERE task_id IS NOT NULL AND task_id<>''").all())
            set.add(r.task_id);
        for (const r of db.prepare("SELECT task_id FROM task_schemas").all())
            set.add(r.task_id);
    }
    catch { /* ignore */ }
    return [...set];
}
function backupTask(taskId, file) {
    let dest = null;
    try {
        dest = new Database(file);
        dest.exec(`ATTACH DATABASE '${sqlQuote(dbPath)}' AS src`);
        const masters = dest.prepare("SELECT type,name,sql FROM src.sqlite_master WHERE sql IS NOT NULL ORDER BY (type='table') DESC").all();
        for (const m of masters) {
            try {
                dest.exec(m.sql);
            }
            catch { /* ignore: index on filtered table */ }
        }
        const esc = sqlQuote(taskId);
        const where = {
            entries: `task_id='${esc}'`,
            entry_subtasks: `task_id='${esc}'`,
            progress_log: `entry_id IN (SELECT id FROM src.entries WHERE task_id='${esc}')`,
            audit_events: `entry_id IN (SELECT id FROM src.entries WHERE task_id='${esc}')`,
            task_schemas: `task_id='${esc}'`,
        };
        for (const table of TASK_TABLES) {
            try {
                dest.exec(`INSERT INTO main.${table} SELECT * FROM src.${table} WHERE ${where[table]}`);
            }
            catch (err) {
                console.error("backupTask " + table + ":", err);
            }
        }
        dest.exec("DETACH DATABASE src");
        dest.close();
        return true;
    }
    catch (err) {
        console.error("backupTask failed:", err);
        try {
            dest?.close();
        }
        catch { /* ignore */ }
        return false;
    }
}
function listBackups(taskId) {
    const out = [];
    try {
        for (const name of readdirSync(BACKUP_DIR)) {
            const m = name.match(BACKUP_NAME_RE);
            if (!m)
                continue;
            if (taskId !== undefined && m[2] !== safeTaskId(taskId))
                continue;
            const file = join(BACKUP_DIR, name);
            const st = statSync(file);
            if (!st.isFile())
                continue;
            const stamp = m[3];
            const createdAt = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}`;
            const label = BACKUP_SLOTS.find((s) => s.key === m[1])?.label ?? (m[1] === "pre-restore" ? "还原前快照" : m[1]);
            out.push({ slot: m[1], label, taskId: m[2], file: name, createdAt, size: st.size });
        }
    }
    catch { /* ignore */ }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
function refreshBackupSlots(taskId) {
    const now = Date.now();
    for (const id of (taskId ? [taskId] : allTaskIds())) {
        const existing = listBackups(id);
        for (const s of BACKUP_SLOTS) {
            const mine = existing.filter((b) => b.slot === s.key);
            const latest = mine.reduce((a, b) => (!a || b.createdAt > a.createdAt ? b : a), null);
            const age = latest ? now - new Date(latest.createdAt).getTime() : Infinity;
            if (age <= s.ms)
                continue;
            for (const old of mine) {
                try {
                    unlinkSync(join(BACKUP_DIR, old.file));
                }
                catch { /* ignore */ }
            }
            backupTask(id, backupFile(s.key, id, now));
        }
    }
}
function readEpoch() {
    try {
        return existsSync(EPOCH_FILE) ? (readFileSync(EPOCH_FILE, "utf8").trim() || "0") : "0";
    }
    catch {
        return currentEpoch;
    }
}
function syncDbFromEpoch() {
    const epoch = readEpoch();
    if (epoch === currentEpoch)
        return;
    try {
        db.close();
    }
    catch { /* ignore */ }
    db = new Database(dbPath);
    currentEpoch = epoch;
}
function restoreTaskBackup(taskId, name) {
    if (!taskId)
        return { ok: false, error: "未选择任务" };
    const m = name.match(BACKUP_NAME_RE);
    if (!m)
        return { ok: false, error: "非法备份文件名" };
    if (m[2] !== safeTaskId(taskId))
        return { ok: false, error: "备份不属于该任务" };
    const file = join(BACKUP_DIR, name);
    if (!existsSync(file))
        return { ok: false, error: "备份文件不存在" };
    try {
        // 还原前先给该任务留一份快照，并只保留最近一份（6 + 1 = 7 份）
        backupTask(taskId, backupFile("pre-restore", taskId, Date.now()));
        const oldPre = listBackups(taskId).filter((b) => b.slot === "pre-restore")
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(1);
        for (const old of oldPre) {
            try {
                unlinkSync(join(BACKUP_DIR, old.file));
            }
            catch { /* ignore */ }
        }
        const esc = sqlQuote(taskId);
        db.exec(`ATTACH DATABASE '${sqlQuote(file)}' AS bk`);
        try {
            db.transaction(() => {
                db.exec(`DELETE FROM entry_subtasks WHERE task_id='${esc}'`);
                db.exec(`DELETE FROM progress_log WHERE entry_id IN (SELECT id FROM entries WHERE task_id='${esc}')`);
                db.exec(`DELETE FROM audit_events WHERE entry_id IN (SELECT id FROM entries WHERE task_id='${esc}')`);
                db.exec(`DELETE FROM entries WHERE task_id='${esc}'`);
                db.exec(`DELETE FROM task_schemas WHERE task_id='${esc}'`);
                for (const table of TASK_TABLES)
                    db.exec(`INSERT INTO main.${table} SELECT * FROM bk.${table}`);
            })();
        }
        finally {
            db.exec("DETACH DATABASE bk");
        }
        const epoch = String(Date.now());
        writeFileSync(EPOCH_FILE, epoch);
        currentEpoch = epoch;
        return { ok: true };
    }
    catch (err) {
        return { ok: false, error: String(err) };
    }
}
const backupTimer = setInterval(() => { try {
    refreshBackupSlots();
}
catch (err) {
    console.error("backup scheduler:", err);
} }, 60_000);
backupTimer.unref();
refreshBackupSlots();
/* ---------- helpers ---------- */
function rowToEntry(row) {
    const e = {
        id: String(row.id),
        title: String(row.title),
        category: String(row.category),
        amount: Number(row.amount) / 100,
        date: String(row.date),
        note: String(row.note ?? ""),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
    };
    if (row.status !== undefined && row.status !== null)
        e.status = String(row.status);
    if (row.version !== undefined && row.version !== null)
        e.version = Number(row.version);
    if (row.task_id !== undefined && row.task_id !== null)
        e.taskId = String(row.task_id);
    if (row.created_by !== undefined && row.created_by !== null)
        e.createdBy = String(row.created_by);
    if (row.updated_by !== undefined && row.updated_by !== null)
        e.updatedBy = String(row.updated_by);
    if (row.claimed_by !== undefined && row.claimed_by !== null)
        e.claimedBy = String(row.claimed_by);
    if (row.claimed_nick !== undefined && row.claimed_nick !== null)
        e.claimedNick = String(row.claimed_nick);
    if (row.extra !== undefined && row.extra !== null)
        e.extra = parseExtra(row.extra);
    return e;
}
function json(v) {
    if (v === null || v === undefined)
        return null;
    try {
        return JSON.stringify(v);
    }
    catch {
        return null;
    }
}
function insertAudit(entryId, action, actor, taskId, beforeJson, afterJson) {
    db.prepare("INSERT INTO audit_events (id, entry_id, action, actor, task_id, before_json, after_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("AE-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8), entryId, action, actor, taskId, beforeJson, afterJson, new Date().toISOString());
}
function result(text) { return { content: [{ type: "text", text }] }; }
/** 统一返回：纯 JSON 文本 + MCP structuredContent，避免 agent 解析 emoji 前缀。 */
function ok(value) {
    const payload = (Array.isArray(value) ? { items: value } : value);
    return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
}
function errorResult(code, message) {
    const payload = { code, message };
    return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload, isError: true };
}
function parseExtra(v) {
    if (v === null || v === undefined)
        return {};
    try {
        const p = JSON.parse(String(v));
        if (typeof p === "object" && p !== null)
            return p;
    }
    catch { /* ignore */ }
    return {};
}
/* ---------- 字段约定 ---------- */
const BASE_FIELDS = {
    env: { type: "enum", enum: ["dev", "staging", "prod"], desc: "部署环境" },
    priority: { type: "enum", enum: ["low", "medium", "high", "critical"], desc: "优先级" },
    due_at: { type: "date", format: "iso8601", desc: "到期时间" },
    deadline: { type: "string", format: "YYYY-MM-DD", desc: "截止日期" },
    percent: { type: "number", min: 0, max: 100, desc: "进度百分比" },
    progress: { type: "number", min: 0, max: 100, desc: "进度百分比" },
    owner: { type: "string", desc: "责任人" },
    tags: { type: "array", item_type: "string", desc: "标签" },
    external_id: { type: "string", desc: "外部系统 ID" },
    url: { type: "string", format: "url", desc: "链接" },
};
const RESERVED_FIELDS = new Set([
    "id", "title", "category", "amount", "date", "note", "status", "version",
    "task_id", "taskId", "claimed_by", "claimedBy", "created_by", "createdBy",
    "updated_by", "updatedBy", "created_at", "createdAt", "updated_at", "updatedAt",
]);
const SNAKE_CASE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
function getSubtaskTemplate(taskId) {
    const schema = getTaskSchema(taskId);
    if (!schema || !Array.isArray(schema.subtasks))
        return [];
    return schema.subtasks.map((s) => ({
        key: String(s?.key ?? ""),
        label: String(s?.label ?? s?.key ?? ""),
        ...(s?.desc === undefined ? {} : { desc: String(s.desc) }),
        depends_on: Array.isArray(s?.depends_on) ? s.depends_on.map((d) => String(d)) : [],
        required: s?.required === true,
    }));
}
/** shape 校验（重复 key 在这里拦）；引用/环留给 lint 校验。 */
function validateSubtaskTemplate(subtasks) {
    const errors = [];
    if (!Array.isArray(subtasks))
        return ["subtasks 必须是数组"];
    const seen = new Set();
    for (let i = 0; i < subtasks.length; i++) {
        const s = subtasks[i];
        if (!s || typeof s !== "object") {
            errors.push("subtasks[" + i + "] 必须是对象");
            continue;
        }
        const key = s.key;
        if (typeof key !== "string" || !SNAKE_CASE.test(key))
            errors.push("subtasks[" + i + "].key 必须是 snake_case: " + String(key));
        else if (seen.has(key))
            errors.push("subtasks[" + i + "].key 重复: " + key);
        else
            seen.add(key);
        if (typeof s.label !== "string" || !s.label.trim())
            errors.push("subtasks[" + i + "].label 必须是非空字符串");
        if (s.depends_on !== undefined && (!Array.isArray(s.depends_on) || s.depends_on.some((d) => typeof d !== "string")))
            errors.push("subtasks[" + i + "].depends_on 必须是字符串数组");
        if (s.required !== undefined && typeof s.required !== "boolean")
            errors.push("subtasks[" + i + "].required 必须是布尔值");
    }
    return errors;
}
/** 语义校验：引用存在、无自依赖、无环。环检测用 DFS 三色标记。 */
function lintSubtaskTemplate(taskId, subtasks) {
    const issues = [];
    if (subtasks === undefined || subtasks === null)
        return issues;
    if (!Array.isArray(subtasks)) {
        issues.push({ level: "error", code: "SUBTASK_SHAPE", field: "subtasks", message: "subtasks 必须是数组", taskId });
        return issues;
    }
    const list = subtasks;
    const keys = new Set();
    for (const s of list) {
        const key = String(s?.key ?? "");
        if (keys.has(key))
            issues.push({ level: "error", code: "SUBTASK_KEY", field: key, message: "step key 重复: " + key, taskId });
        keys.add(key);
        if (key && !SNAKE_CASE.test(key))
            issues.push({ level: "error", code: "SUBTASK_KEY", field: key, message: "step key 必须 snake_case: " + key, taskId });
        if (typeof s?.label !== "string" || !String(s.label).trim())
            issues.push({ level: "error", code: "SUBTASK_LABEL", field: key, message: "step 缺少非空 label: " + key, taskId });
        if (s?.required !== undefined && typeof s.required !== "boolean")
            issues.push({ level: "error", code: "SUBTASK_REQUIRED", field: key, message: "step required 必须是布尔值: " + key, taskId });
        const deps = Array.isArray(s?.depends_on) ? s.depends_on.map(String) : [];
        for (const dep of deps) {
            if (dep === key)
                issues.push({ level: "error", code: "SUBTASK_SELF", field: key, message: "step 不能依赖自己: " + key, taskId });
            else if (!list.some((x) => String(x?.key ?? "") === dep))
                issues.push({ level: "error", code: "SUBTASK_DEP", field: key, message: "依赖引用了不存在的 step key: " + dep, taskId });
        }
    }
    const graph = new Map();
    for (const s of list) {
        const key = String(s?.key ?? "");
        const deps = Array.isArray(s?.depends_on) ? s.depends_on.map(String).filter((d) => d !== key) : [];
        graph.set(key, deps);
    }
    const state = new Map();
    const visit = (k) => {
        if (state.get(k) === 1)
            return true;
        if (state.get(k) === 2)
            return false;
        state.set(k, 1);
        for (const dep of graph.get(k) ?? []) {
            if (graph.has(dep) && visit(dep))
                return true;
        }
        state.set(k, 2);
        return false;
    };
    for (const k of graph.keys()) {
        if (visit(k)) {
            issues.push({ level: "error", code: "SUBTASK_CYCLE", field: k, message: "subtasks 依赖存在环: " + k, taskId });
            break;
        }
    }
    return issues;
}
function clampPercent(v, fallback = 0) {
    const n = typeof v === "number" && Number.isFinite(v) ? v : fallback;
    return Math.max(0, Math.min(100, Math.round(n)));
}
/** done 强制 100；todo/skipped 重置 0；doing 保留 percent。percent=100 一律 done。skipped=延后处理，不算完成、按 0% 计入父进度。 */
function applyStatusPercent(status, percent, currentPercent) {
    if (status === "skipped")
        return { status: "skipped", percent: 0 };
    if (status === "done" || (percent !== undefined && clampPercent(percent, currentPercent) === 100))
        return { status: "done", percent: 100 };
    if (status === "todo")
        return { status: "todo", percent: 0 };
    return { status: "doing", percent: percent === undefined ? currentPercent : clampPercent(percent, currentPercent) };
}
function parentDone(entry) {
    return ["confirmed", "reconciled", "archived"].includes(String(entry.status ?? "draft"));
}
/** 存量推断只看父级状态：终态全 done/100，其余全 todo/0；不解析日志、不读任务专有字段。 */
function ensureSubtasks(entry) {
    const tpl = getSubtaskTemplate(String(entry.task_id ?? ""));
    if (!tpl.length)
        return;
    const done = parentDone(entry);
    const now = new Date().toISOString();
    const stmt = db.prepare("INSERT OR IGNORE INTO entry_subtasks (entry_id,step_key,task_id,label,status,claimed_by,claimed_nick,percent,extra,version,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
    db.transaction(() => {
        for (const s of tpl)
            stmt.run(String(entry.id), s.key, String(entry.task_id ?? ""), s.label, done ? "done" : "todo", null, null, done ? 100 : 0, "{}", 0, now, now);
    })();
}
function viewSubtask(row, tpl, order, byKey) {
    const step = tpl[order];
    const blockedBy = step.depends_on
        .filter((k) => {
        const tmpl = tpl.find((x) => x.key === k);
        if (tmpl && tmpl.required === false)
            return false; // 可选前置不阻塞后继
        const dep = byKey.get(k);
        return !dep || !["done", "skipped"].includes(String(dep.status));
    })
        .map((k) => { const d = tpl.find((x) => x.key === k); return d ? d.label : k; });
    const rawStatus = String(row.status ?? "todo");
    return {
        entryId: String(row.entry_id), stepKey: String(row.step_key), taskId: String(row.task_id),
        label: step ? step.label : String(row.label ?? row.step_key),
        status: (["done", "doing", "skipped"].includes(rawStatus) ? rawStatus : "todo"),
        percent: Number(row.percent ?? 0),
        claimedBy: row.claimed_by == null ? null : String(row.claimed_by),
        claimedNick: row.claimed_nick == null ? null : String(row.claimed_nick),
        ready: blockedBy.length === 0, blockedBy, order,
        version: Number(row.version ?? 0), extra: parseExtra(row.extra),
        createdAt: String(row.created_at ?? ""), updatedAt: String(row.updated_at ?? ""),
    };
}
function buildSubtaskViews(rows, tpl) {
    const byKey = new Map(rows.map((r) => [String(r.step_key), r]));
    return tpl.map((s, i) => {
        const row = byKey.get(s.key);
        return row ? viewSubtask(row, tpl, i, byKey) : null;
    }).filter((v) => v !== null);
}
function readSubtasks(entry) {
    ensureSubtasks(entry);
    const tpl = getSubtaskTemplate(String(entry.task_id ?? ""));
    if (!tpl.length)
        return [];
    const rows = db.prepare("SELECT * FROM entry_subtasks WHERE entry_id = ?").all(String(entry.id));
    return buildSubtaskViews(rows, tpl);
}
function resolveStep(entry, stepKey) {
    const view = readSubtasks(entry).find((v) => v.stepKey === stepKey);
    if (!view)
        return null;
    const row = db.prepare("SELECT * FROM entry_subtasks WHERE entry_id = ? AND step_key = ?").get(String(entry.id), stepKey);
    return { row, view };
}
function stepError(entry, stepKey) {
    const keys = getSubtaskTemplate(String(entry.task_id ?? "")).map((s) => s.key).join(", ");
    return errorResult("INVALID_STEP", "非法 stepKey: " + stepKey + "；合法值: " + keys + "。先调用 schema({taskId}) 获取 subtasks[].key，不要自创 key");
}
function checkFieldValue(name, v, spec) {
    const type = spec.type;
    if (type === "string" && typeof v !== "string")
        return "字段 " + name + " 需要 string 类型";
    if (type === "number" && typeof v !== "number")
        return "字段 " + name + " 需要 number 类型";
    if (type === "boolean" && typeof v !== "boolean")
        return "字段 " + name + " 需要 boolean 类型";
    if (type === "array" && !Array.isArray(v))
        return "字段 " + name + " 需要 array 类型";
    if (type === "object" && (typeof v !== "object" || v === null || Array.isArray(v)))
        return "字段 " + name + " 需要 object 类型";
    if (type === "enum") {
        const allowed = Array.isArray(spec.enum) ? spec.enum : [];
        if (allowed.length && !allowed.includes(v))
            return "字段 " + name + " 值 " + JSON.stringify(v) + " 不在允许集合: " + allowed.join(", ");
    }
    if ((type === "date" || spec.format === "iso8601") && (typeof v !== "string" || Number.isNaN(Date.parse(v))))
        return "字段 " + name + " 需要 ISO8601 时间字符串";
    if (spec.format === "YYYY-MM-DD" && (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)))
        return "字段 " + name + " 需要 YYYY-MM-DD 格式";
    if (spec.format === "url" && (typeof v !== "string" || !/^https?:\/\//i.test(v)))
        return "字段 " + name + " 需要 http(s) URL";
    if (typeof v === "number") {
        if (spec.min !== undefined && v < spec.min)
            return "字段 " + name + " 不能小于 " + spec.min;
        if (spec.max !== undefined && v > spec.max)
            return "字段 " + name + " 不能大于 " + spec.max;
    }
    if (Array.isArray(v)) {
        if (spec.min !== undefined && v.length < spec.min)
            return "字段 " + name + " 至少需要 " + spec.min + " 项";
        if (spec.max !== undefined && v.length > spec.max)
            return "字段 " + name + " 最多 " + spec.max + " 项";
    }
    return null;
}
function validateBaseFields(extra) {
    const errors = [];
    for (const [name, spec] of Object.entries(BASE_FIELDS)) {
        if (extra[name] === undefined)
            continue;
        const err = checkFieldValue(name, extra[name], spec);
        if (err)
            errors.push(err);
    }
    return errors;
}
function getTaskSchema(taskId) {
    if (!taskId)
        return null;
    const row = db.prepare("SELECT schema_json FROM task_schemas WHERE task_id = ?").get(taskId);
    if (!row || !row.schema_json)
        return null;
    try {
        return JSON.parse(String(row.schema_json));
    }
    catch {
        return null;
    }
}
function validateExtra(taskId, extra) {
    const errors = validateBaseFields(extra);
    const schema = getTaskSchema(taskId);
    if (!schema)
        return { ok: errors.length === 0, errors };
    const fields = (schema.fields || {});
    const topRequired = Array.isArray(schema.required) ? schema.required : [];
    for (const name of topRequired)
        if (extra[name] === undefined)
            errors.push("缺少字段: " + name);
    for (const [name, spec] of Object.entries(fields)) {
        if (spec && spec.required === true && extra[name] === undefined)
            errors.push("缺少字段: " + name);
        const v = extra[name];
        if (v === undefined) {
            if (spec && spec.default !== undefined)
                extra[name] = spec.default;
            continue;
        }
        const err = checkFieldValue(name, v, spec ?? {});
        if (err)
            errors.push(err);
    }
    return { ok: errors.length === 0, errors };
}
function lintExtra(entryId, taskId, extra) {
    const issues = [];
    validateBaseFields(extra).forEach((message) => issues.push({ level: "error", code: "BASE_FIELD", field: "", message, entryId, taskId }));
    for (const key of Object.keys(extra)) {
        if (!SNAKE_CASE.test(key))
            issues.push({ level: "warning", code: "NAMING", field: key, message: "字段名应使用 snake_case: " + key, entryId, taskId });
        if (RESERVED_FIELDS.has(key))
            issues.push({ level: "warning", code: "RESERVED", field: key, message: "字段 " + key + " 是系统保留字段，不应在 extra 中重定义", entryId, taskId });
    }
    const schema = getTaskSchema(taskId);
    if (schema) {
        const fields = (schema.fields || {});
        const topRequired = Array.isArray(schema.required) ? schema.required : [];
        for (const name of [...new Set([...topRequired, ...Object.keys(fields).filter((k) => fields[k]?.required === true)])]) {
            if (extra[name] === undefined)
                issues.push({ level: "error", code: "REQUIRED", field: name, message: "缺少必填字段: " + name, entryId, taskId });
        }
        for (const [name, spec] of Object.entries(fields)) {
            if (extra[name] === undefined)
                continue;
            const err = checkFieldValue(name, extra[name], spec ?? {});
            if (err)
                issues.push({ level: "error", code: "TYPE", field: name, message: err, entryId, taskId });
        }
        for (const key of Object.keys(extra)) {
            if (!fields[key] && !BASE_FIELDS[key])
                issues.push({ level: "warning", code: "UNDECLARED", field: key, message: "字段未在任务架构中声明: " + key, entryId, taskId });
        }
    }
    return issues;
}
function lintSchemas() {
    const issues = [];
    const rows = db.prepare("SELECT task_id, schema_json FROM task_schemas ORDER BY task_id").all();
    const knownTypes = ["string", "number", "boolean", "enum", "array", "object", "date", "url", "id", "ref", "money"];
    for (const row of rows) {
        const taskId = String(row.task_id);
        if (!/^[a-z0-9][a-z0-9_-]*$/.test(taskId))
            issues.push({ level: "warning", code: "TASK_ID", field: "taskId", message: "任务 id 建议使用小写字母/数字/-/_ : " + taskId, taskId });
        const schema = parseExtra(row.schema_json);
        const fields = (schema.fields || {});
        for (const [name, spec] of Object.entries(fields)) {
            if (!SNAKE_CASE.test(name))
                issues.push({ level: "warning", code: "NAMING", field: name, message: "字段名应使用 snake_case: " + name, taskId });
            if (RESERVED_FIELDS.has(name))
                issues.push({ level: "warning", code: "RESERVED", field: name, message: "字段 " + name + " 是系统保留字段", taskId });
            if (!spec || !knownTypes.includes(String(spec.type)))
                issues.push({ level: "error", code: "TYPE", field: name, message: "未知字段类型: " + String(spec?.type), taskId });
            if (spec?.type === "enum" && (!Array.isArray(spec.enum) || spec.enum.length === 0))
                issues.push({ level: "error", code: "ENUM", field: name, message: "enum 类型必须提供非空 enum 列表", taskId });
            if (spec?.default !== undefined) {
                const err = checkFieldValue(name, spec.default, spec);
                if (err)
                    issues.push({ level: "error", code: "DEFAULT", field: name, message: "默认值非法: " + err, taskId });
            }
        }
        const topRequired = Array.isArray(schema.required) ? schema.required : [];
        for (const name of topRequired)
            if (!fields[name])
                issues.push({ level: "error", code: "REQUIRED", field: name, message: "required 引用了未定义字段: " + name, taskId });
        issues.push(...lintSubtaskTemplate(taskId, schema.subtasks));
    }
    return issues;
}
const ALLOWED_TRANSITIONS = {
    draft: ["confirmed", "cancelled", "archived"],
    confirmed: ["reconciled", "archived", "cancelled"],
    reconciled: ["archived"],
    cancelled: [],
    archived: [],
};
function newServer() {
    const server = new McpServer({ name: "ledger", version: "1.1.1", description: "Agent ledger with CRUD, task schemas, claim/progress and dashboard" });
    registerTools(server);
    return server;
}
function registerTools(server) {
    // 统一入口：每次工具调用前检查还原 epoch，跨进程热切换 DB 连接
    const registerTool = server.registerTool.bind(server);
    server.registerTool = (name, cfg, handler) => registerTool(name, cfg, async (...args) => { syncDbFromEpoch(); return handler(...args); });
    /* create */
    server.registerTool("create", {
        description: "创建台账记录。幂等：提供 dedupeKey 时按该键去重；否则按 title+category+date。extra 按 taskId 架构校验，基座字段全局校验。状态仅允许 draft/confirmed/reconciled/cancelled/archived。",
        inputSchema: {
            title: z.string().describe("Title"),
            category: z.string().optional(),
            amount: z.number().optional(),
            date: z.string().optional().describe("YYYY-MM-DD"),
            note: z.string().optional(),
            status: z.string().optional().describe("draft|confirmed|reconciled|cancelled|archived"),
            taskId: z.string().optional(),
            createdBy: z.string().optional(),
            dedupeKey: z.string().optional().describe("自定义幂等键；优先于 title+category+date"),
            extra: z.record(z.string(), z.unknown()).optional().describe("Task-specific fields"),
        },
    }, async (args) => {
        const input = args;
        const now = new Date().toISOString();
        const category = input.category ?? "未分类";
        const date = input.date ?? now.slice(0, 10);
        const dedupeKey = input.dedupeKey ?? null;
        const dup = dedupeKey
            ? db.prepare("SELECT * FROM entries WHERE dedupe_key = ?").get(dedupeKey)
            : db.prepare("SELECT * FROM entries WHERE lower(title) = lower(?) AND category = ? AND date = ?").get(input.title, category, date);
        if (dup)
            return ok(rowToEntry(dup));
        const id = "LE-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
        const taskId = input.taskId ?? null;
        const createdBy = input.createdBy ?? "agent";
        const extra = (input.extra ?? {});
        const vres = validateExtra(taskId ?? "", extra);
        if (!vres.ok)
            return errorResult("INVALID_FIELDS", vres.errors.join("; "));
        const status = input.status ?? "draft";
        const entry = { id, title: input.title, category, amount: input.amount ?? 0, date, note: input.note ?? "", createdAt: now, updatedAt: now, status, taskId: taskId ?? undefined, createdBy, version: 0, extra, ...(dedupeKey ? { dedupeKey } : {}) };
        db.prepare("INSERT INTO entries (id,title,category,amount,date,note,status,task_id,created_by,version,created_at,updated_at,extra,dedupe_key) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
            .run(id, input.title, category, Math.round((input.amount ?? 0) * 100), date, input.note ?? "", status, taskId, createdBy, 0, now, now, JSON.stringify(extra), dedupeKey);
        insertAudit(id, "create", createdBy, taskId, null, json(entry));
        return ok(entry);
    });
    /* list */
    server.registerTool("list", {
        description: "查询台账列表。支持 keyword/category/日期/status/taskId/claimedBy(传 unclaimed 查未领取, 否则按会话ID精确匹配)/createdBy/updatedBy/extraKey+extraValue 过滤；SQL 层分页，返回 {count,offset,limit,entries}。",
        inputSchema: {
            keyword: z.string().optional(), category: z.string().optional(),
            startDate: z.string().optional(), endDate: z.string().optional(),
            status: z.string().optional(), taskId: z.string().optional(),
            claimedBy: z.string().optional(), createdBy: z.string().optional(), updatedBy: z.string().optional(),
            extraKey: z.string().optional(), extraValue: z.union([z.string(), z.number()]).optional(),
            limit: z.number().optional(), offset: z.number().optional(),
        },
    }, async (args) => {
        const conditions = [];
        const params = [];
        if (args.category) {
            conditions.push("category = ?");
            params.push(args.category);
        }
        if (args.startDate) {
            conditions.push("date >= ?");
            params.push(args.startDate);
        }
        if (args.endDate) {
            conditions.push("date <= ?");
            params.push(args.endDate);
        }
        if (args.status) {
            conditions.push("status = ?");
            params.push(args.status);
        }
        if (args.taskId) {
            conditions.push("task_id = ?");
            params.push(args.taskId);
        }
        if (args.claimedBy === "unclaimed") {
            conditions.push("claimed_by IS NULL");
        }
        else if (args.claimedBy) {
            conditions.push("claimed_by = ?");
            params.push(args.claimedBy);
        }
        if (args.createdBy) {
            conditions.push("created_by = ?");
            params.push(args.createdBy);
        }
        if (args.updatedBy) {
            conditions.push("updated_by = ?");
            params.push(args.updatedBy);
        }
        if (args.keyword) {
            conditions.push("(lower(title) LIKE ? OR lower(category) LIKE ? OR lower(note) LIKE ?)");
            const like = "%" + args.keyword.toLowerCase() + "%";
            params.push(like, like, like);
        }
        if (args.extraKey) {
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(args.extraKey))
                return errorResult("INVALID_ARGS", "extraKey 必须是 snake_case 字段名");
            if (args.extraValue === undefined)
                return errorResult("INVALID_ARGS", "extraKey 需要同时提供 extraValue");
            conditions.push("CAST(json_extract(extra, ?) AS TEXT) = ?");
            params.push("$." + args.extraKey, String(args.extraValue));
        }
        const where = conditions.length ? " WHERE " + conditions.join(" AND ") : "";
        const lim = Math.max(1, Math.min(args.limit ?? 50, 200));
        const off = Math.max(0, args.offset ?? 0);
        const countRow = db.prepare("SELECT COUNT(*) AS n FROM entries" + where).get(...params);
        const rows = db.prepare("SELECT * FROM entries" + where + " ORDER BY date DESC, id DESC LIMIT ? OFFSET ?").all(...params, lim, off);
        const entries = rows.map((r) => {
            const e = rowToEntry(r);
            return { id: e.id, title: e.title, category: e.category, amount: e.amount, date: e.date, note: e.note, status: e.status, version: e.version, taskId: e.taskId, claimedBy: e.claimedBy, claimedNick: e.claimedNick, extra: e.extra ?? {} };
        });
        return ok({ count: Number(countRow.n ?? 0), offset: off, limit: lim, entries });
    });
    /* get */
    server.registerTool("get", {
        description: "按 id 查询单条台账。",
        inputSchema: { id: z.string() },
    }, async (args) => {
        const row = db.prepare("SELECT * FROM entries WHERE id = ?").get(args.id);
        if (!row)
            return errorResult("NOT_FOUND", "未找到记录: " + args.id);
        return ok(rowToEntry(row));
    });
    /* update */
    server.registerTool("update", {
        description: "更新台账（建议先 claim 并在关键节点 log）。乐观锁：version 冲突返回 CONFLICT。extra=整体替换；extraPatch=服务端合并（值为 null 表示删除该字段），两者同传时先替换再合并。状态机: draft→confirmed/cancelled/archived, confirmed→reconciled/archived/cancelled, reconciled→archived, cancelled/archived 为终态。无权限校验，任何 agent 可调用，操作写审计。",
        inputSchema: {
            id: z.string(), title: z.string().optional(), category: z.string().optional(),
            amount: z.number().optional(), date: z.string().optional(), note: z.string().optional(),
            status: z.string().optional(), taskId: z.string().optional(), updatedBy: z.string().optional(),
            version: z.number().optional().describe("Expected current version for CAS"),
            extra: z.record(z.string(), z.unknown()).optional().describe("整体替换 extra"),
            extraPatch: z.record(z.string(), z.unknown()).optional().describe("合并 extra；null 删除字段"),
        },
    }, async (args) => {
        const { id, ...rest } = args;
        const existing = db.prepare("SELECT * FROM entries WHERE id = ?").get(id);
        if (!existing)
            return errorResult("NOT_FOUND", "未找到记录: " + id);
        if (rest.version !== undefined && Number(rest.version) !== Number(existing.version ?? 0)) {
            return errorResult("CONFLICT", "version conflict, current=" + Number(existing.version ?? 0));
        }
        const finalTaskId = rest.taskId !== undefined ? String(rest.taskId) : existing.task_id !== undefined && existing.task_id !== null ? String(existing.task_id) : "";
        let finalExtra = rest.extra !== undefined ? { ...rest.extra } : parseExtra(existing.extra);
        if (rest.extraPatch !== undefined) {
            for (const [key, value] of Object.entries(rest.extraPatch)) {
                if (value === null)
                    delete finalExtra[key];
                else
                    finalExtra[key] = value;
            }
        }
        const vres = validateExtra(finalTaskId, finalExtra);
        if (!vres.ok)
            return errorResult("INVALID_FIELDS", vres.errors.join("; "));
        const now = new Date().toISOString();
        const status = rest.status ?? String(existing.status ?? "draft");
        const fromStatus = String(existing.status ?? "draft");
        if (status !== fromStatus && !(ALLOWED_TRANSITIONS[fromStatus] ?? []).includes(status)) {
            return errorResult("INVALID_TRANSITION", "非法状态流转: " + fromStatus + " -> " + status);
        }
        const info = db.prepare("UPDATE entries SET title=?,category=?,amount=?,date=?,note=?,status=?,task_id=?,updated_by=?,version=version+1,updated_at=?,extra=? WHERE id=? AND version=?").run(rest.title !== undefined ? rest.title : String(existing.title), rest.category !== undefined ? rest.category : String(existing.category), Math.round((rest.amount !== undefined ? rest.amount : Number(existing.amount)) * 100), rest.date !== undefined ? rest.date : String(existing.date), rest.note !== undefined ? rest.note : String(existing.note ?? ""), status, rest.taskId !== undefined ? String(rest.taskId) : (existing.task_id ?? null), rest.updatedBy ?? (existing.updated_by ?? null), now, JSON.stringify(finalExtra), id, Number(existing.version ?? 0));
        if (info.changes === 0)
            return errorResult("CONFLICT", "version conflict");
        const row = db.prepare("SELECT * FROM entries WHERE id = ?").get(id);
        insertAudit(id, "update", String(rest.updatedBy ?? existing.updated_by ?? existing.created_by ?? "agent"), finalTaskId || null, json(existing), json(row));
        return ok(rowToEntry(row));
    });
    /* delete */
    server.registerTool("delete", {
        description: "删除台账记录（硬删除，不可恢复；审计表保留 before_json）。无权限校验，任何 agent 可调用。",
        inputSchema: { id: z.string() },
    }, async (args) => {
        const existing = db.prepare("SELECT * FROM entries WHERE id = ?").get(args.id);
        if (!existing)
            return errorResult("NOT_FOUND", "未找到记录: " + args.id);
        db.prepare("DELETE FROM entries WHERE id = ?").run(args.id);
        insertAudit(args.id, "delete", String(existing.created_by ?? "agent"), existing.task_id ? String(existing.task_id) : null, json(existing), null);
        return ok(rowToEntry(existing));
    });
    /* audit */
    server.registerTool("audit", {
        description: "查询操作审计日志。",
        inputSchema: { entryId: z.string().optional(), limit: z.number().optional(), offset: z.number().optional() },
    }, async (args) => {
        const rows = args.entryId
            ? db.prepare("SELECT * FROM audit_events WHERE entry_id = ? ORDER BY created_at DESC").all(args.entryId)
            : db.prepare("SELECT * FROM audit_events ORDER BY created_at DESC").all();
        const data = rows.slice(args.offset ?? 0, (args.offset ?? 0) + Math.min(args.limit ?? 50, 200)).map((e) => ({
            id: String(e.id), entryId: String(e.entry_id), action: String(e.action), actor: String(e.actor),
            taskId: e.task_id == null ? undefined : String(e.task_id),
            beforeJson: e.before_json == null ? null : JSON.parse(String(e.before_json)),
            afterJson: e.after_json == null ? null : JSON.parse(String(e.after_json)),
            createdAt: String(e.created_at),
        }));
        return ok({ count: data.length, events: data });
    });
    /* approve */
    server.registerTool("approve", {
        description: "审批：仅 confirmed 可审批。decision=reconcile → reconciled；archive → archived。approver 仅作审计字段，无权限校验。审批不级联到子任务，不改任何子任务的状态或进度。",
        inputSchema: { id: z.string(), decision: z.enum(["reconcile", "archive"]).optional(), approver: z.string().optional() },
    }, async (args) => {
        const entry = db.prepare("SELECT * FROM entries WHERE id = ?").get(args.id);
        if (!entry)
            return errorResult("NOT_FOUND", "未找到记录: " + args.id);
        const from = String(entry.status ?? "draft");
        if (from !== "confirmed")
            return errorResult("INVALID_STATE", "当前状态 " + from + " 不允许审批，仅 confirmed 可审批");
        const to = args.decision === "archive" ? "archived" : "reconciled";
        const approver = args.approver ?? "approver";
        db.prepare("UPDATE entries SET status=?,updated_by=?,version=version+1,updated_at=? WHERE id=? AND version=?").run(to, approver, new Date().toISOString(), args.id, Number(entry.version ?? 0));
        const row = db.prepare("SELECT * FROM entries WHERE id = ?").get(args.id);
        insertAudit(args.id, "approve", approver, entry.task_id ? String(entry.task_id) : null, json(entry), json(row));
        return ok(rowToEntry(row));
    });
    /* stats */
    server.registerTool("stats", {
        description: "汇总统计。byX=金额汇总（元），countByX=条目数。支持 taskId/actor/status 过滤。",
        inputSchema: { taskId: z.string().optional(), actor: z.string().optional(), status: z.string().optional() },
    }, async (args) => {
        const conditions = [];
        const params = [];
        if (args.taskId) {
            conditions.push("task_id = ?");
            params.push(args.taskId);
        }
        if (args.actor) {
            conditions.push("(created_by = ? OR updated_by = ?)");
            params.push(args.actor, args.actor);
        }
        if (args.status) {
            conditions.push("status = ?");
            params.push(args.status);
        }
        const where = conditions.length ? " WHERE " + conditions.join(" AND ") : "";
        const rows = db.prepare("SELECT * FROM entries" + where).all(...params);
        const totalAmount = rows.reduce((s, e) => s + Number(e.amount || 0) / 100, 0);
        const byCategory = {}, byTask = {}, byActor = {}, byStatus = {};
        const countByCategory = {}, countByTask = {}, countByActor = {}, countByStatus = {};
        for (const e of rows) {
            const amt = Number(e.amount || 0) / 100;
            const cat = String(e.category), task = String(e.task_id ?? "(无)"), actor = String(e.updated_by ?? e.created_by ?? "(无)"), status = String(e.status ?? "(无)");
            byCategory[cat] = (byCategory[cat] || 0) + amt;
            countByCategory[cat] = (countByCategory[cat] || 0) + 1;
            byTask[task] = (byTask[task] || 0) + amt;
            countByTask[task] = (countByTask[task] || 0) + 1;
            byActor[actor] = (byActor[actor] || 0) + amt;
            countByActor[actor] = (countByActor[actor] || 0) + 1;
            byStatus[status] = (byStatus[status] || 0) + amt;
            countByStatus[status] = (countByStatus[status] || 0) + 1;
        }
        return ok({ totalEntries: rows.length, totalAmount, byCategory, byTask, byActor, byStatus, countByCategory, countByTask, countByActor, countByStatus });
    });
    /* claim */
    const SESSION_ID_RE = /^ses_[A-Za-z0-9_-]+$/;
    function normalizeNick(nick) {
        if (nick === undefined || nick === null)
            return null;
        const s = String(nick).trim();
        return s ? s.slice(0, 64) : null;
    }
    server.registerTool("claim", {
        description: "领取台账条目（独占，开始工作前必须先 claim）。agent 必须是会话 ID（ses_...）；nick 为可选昵称用于展示。同一 agent 重复领取幂等（可更新 nick）；已被他人领取返回 CONFLICT。领取后请用 log 持续登记进度，完成后 unclaim 或更新状态。条目的子任务请用 subtask_claim / subtask_log 独立认领与登记；stepKey 从 schema({taskId}).subtasks[].key 获取。父级 claim 不级联到子任务，不改任何子任务的认领或状态。",
        inputSchema: {
            id: z.string().optional(),
            entryId: z.string().optional(),
            agent: z.string().describe("Claimant session ID, must match ses_..."),
            nick: z.string().optional().describe("Optional display nickname"),
        },
    }, async (args) => {
        const id = args.id ?? args.entryId;
        if (!id)
            return errorResult("INVALID_ARGS", "need id or entryId");
        if (!SESSION_ID_RE.test(args.agent))
            return errorResult("INVALID_AGENT", "agent must be a session ID (ses_...)");
        const nick = normalizeNick(args.nick);
        const entry = db.prepare("SELECT * FROM entries WHERE id = ?").get(id);
        if (!entry)
            return errorResult("NOT_FOUND", "未找到记录: " + id);
        const current = entry.claimed_by == null ? null : String(entry.claimed_by);
        if (current && current !== args.agent)
            return errorResult("CONFLICT", "条目已被 " + current + " 领取");
        if (current === args.agent) {
            if (nick !== null && nick !== (entry.claimed_nick == null ? null : String(entry.claimed_nick))) {
                db.prepare("UPDATE entries SET claimed_nick=?,updated_at=?,version=version+1 WHERE id=?").run(nick, new Date().toISOString(), id);
                const row = db.prepare("SELECT * FROM entries WHERE id = ?").get(id);
                insertAudit(id, "claim", args.agent, entry.task_id ? String(entry.task_id) : null, json(entry), json(row));
                return ok({ ...rowToEntry(row), reminder: "已领取。请在关键节点用 log 登记中文进度，完成后 unclaim 或更新状态。" });
            }
            return ok({ ...rowToEntry(entry), reminder: "已领取。请在关键节点用 log 登记中文进度，完成后 unclaim 或更新状态。" });
        }
        db.prepare("UPDATE entries SET claimed_by=?,claimed_nick=?,updated_at=?,version=version+1 WHERE id=?").run(args.agent, nick, new Date().toISOString(), id);
        const row = db.prepare("SELECT * FROM entries WHERE id = ?").get(id);
        insertAudit(id, "claim", args.agent, entry.task_id ? String(entry.task_id) : null, json(entry), json(row));
        return ok({ ...rowToEntry(row), reminder: "已领取。请在关键节点用 log 登记中文进度，完成后 unclaim 或更新状态。" });
    });
    /* unclaim */
    server.registerTool("unclaim", {
        description: "解除领取（清空 claimed_by/claimed_nick）。传 agent 时必须是会话 ID（ses_...）且校验归属；不传则任何 agent 可解绑，操作写审计。",
        inputSchema: { id: z.string().optional(), entryId: z.string().optional(), agent: z.string().optional().describe("Claimant session ID (ses_...) for ownership check") },
    }, async (args) => {
        const id = args.id ?? args.entryId;
        if (!id)
            return errorResult("INVALID_ARGS", "need id or entryId");
        if (args.agent && !SESSION_ID_RE.test(args.agent))
            return errorResult("INVALID_AGENT", "agent must be a session ID (ses_...)");
        const entry = db.prepare("SELECT * FROM entries WHERE id = ?").get(id);
        if (!entry)
            return errorResult("NOT_FOUND", "未找到记录: " + id);
        if (args.agent && entry.claimed_by != null && String(entry.claimed_by) !== args.agent) {
            return errorResult("CONFLICT", "条目属于 " + String(entry.claimed_by));
        }
        db.prepare("UPDATE entries SET claimed_by=NULL,claimed_nick=NULL,updated_at=?,version=version+1 WHERE id=?").run(new Date().toISOString(), id);
        const row = db.prepare("SELECT * FROM entries WHERE id = ?").get(id);
        insertAudit(id, "unclaim", args.agent ?? "agent", entry.task_id ? String(entry.task_id) : null, json(entry), json(row));
        return ok(rowToEntry(row));
    });
    /* log */
    server.registerTool("log", {
        description: "进度登记（关键节点必须记录），返回进度条目 id。note 请用中文简要说明；建议先 claim 再 log，agent 传会话 ID。extra 可带任务字段。子任务的进度请用 subtask_log：stepKey 从 schema({taskId}).subtasks[].key 获取，不要自创。父级 log 只追加 progress_log，不级联到子任务、不改子任务 percent/status；有子任务行的条目父进度由子任务平均决定，不再由日志平均决定。",
        inputSchema: {
            entryId: z.string(), note: z.string(), percent: z.number().optional(),
            agent: z.string().optional(), extra: z.record(z.string(), z.unknown()).optional(),
        },
    }, async (args) => {
        const entry = db.prepare("SELECT * FROM entries WHERE id = ?").get(args.entryId);
        if (!entry)
            return errorResult("NOT_FOUND", "未找到台账记录: " + args.entryId);
        const agent = args.agent ?? "agent";
        const warnings = [];
        const claimedBy = entry.claimed_by == null ? null : String(entry.claimed_by);
        if (!claimedBy)
            warnings.push("条目未领取，建议先 claim 再记录进度");
        else if (args.agent && claimedBy !== args.agent)
            warnings.push("条目当前由 " + claimedBy + " 领取，当前 agent 与领取人不一致");
        const id = "PL-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
        const percent = args.percent !== undefined ? Math.max(0, Math.min(100, Math.round(args.percent))) : null;
        db.prepare("INSERT INTO progress_log (id,entry_id,agent,percent,note,created_at,extra) VALUES (?,?,?,?,?,?,?)")
            .run(id, args.entryId, agent, percent, args.note ?? "", new Date().toISOString(), args.extra ? JSON.stringify(args.extra) : null);
        const payload = { id, entryId: args.entryId, agent, percent, note: args.note ?? "", ...(args.extra ? { extra: args.extra } : {}) };
        if (warnings.length)
            payload.warnings = warnings;
        return ok(payload);
    });
    /* progress */
    server.registerTool("progress", {
        description: "进度查询，按时间倒序。",
        inputSchema: { entryId: z.string().optional(), limit: z.number().optional(), offset: z.number().optional() },
    }, async (args) => {
        const rows = args.entryId
            ? db.prepare("SELECT * FROM progress_log WHERE entry_id=? ORDER BY created_at DESC,id DESC").all(args.entryId)
            : db.prepare("SELECT * FROM progress_log ORDER BY created_at DESC,id DESC").all();
        const data = rows.slice(args.offset ?? 0, (args.offset ?? 0) + Math.min(args.limit ?? 50, 200)).map((r) => ({
            id: String(r.id), entryId: String(r.entry_id), agent: String(r.agent ?? ""),
            percent: r.percent == null ? null : Number(r.percent), note: String(r.note ?? ""),
            createdAt: String(r.created_at), extra: parseExtra(r.extra),
        }));
        return ok({ count: rows.length, offset: args.offset ?? 0, limit: Math.min(args.limit ?? 50, 200), entries: data });
    });
    /* set_schema */
    const TaskSchemaSchema = z.object({
        fields: z.record(z.string(), z.object({
            type: z.string(), required: z.boolean().optional(), enum: z.array(z.string()).optional(),
            default: z.unknown().optional(), desc: z.string().optional(), label: z.string().optional(),
            display: z.enum(["text", "progress", "link", "image", "badge", "tags", "json", "code", "datetime", "date", "boolean"]).optional(),
        }).passthrough()).optional(),
        desc: z.string().optional(),
        subtasks: z.array(z.object({
            key: z.string(), label: z.string(), desc: z.string().optional(),
            depends_on: z.array(z.string()).default([]), required: z.boolean().default(false),
        }).passthrough()).optional(),
    }).passthrough();
    server.registerTool("set_schema", {
        description: "注册/更新任务架构（也是子任务结构的唯一入口；系统零内置步骤，不注册就没有子任务）。建子任务流程：① 先调 schema({taskId}) 读回现有架构 ② 本工具整体替换 schema_json，必须把原有 fields/required/desc 原样带回、只新增 subtasks，否则会冲掉已注册字段 ③ 调 lint({schemasOnly:true,taskId}) 检查 key 命名/依赖引用/环 ④ agent 开工时 schema() 取合法 key → subtask_list({entryId}) 幂等物化 → subtask_claim / subtask_log 推进。schema: { fields: { 字段名: { type, required?, enum?, default?, desc?, label?, display? } }, desc?, subtasks?: [{ key, label, desc?, depends_on: [], required }] }。subtasks 的 key 由 agent 自定（snake_case 且唯一），label 是中文显示名，depends_on 引用其它 key、空数组=并行起点；模板注册顺序即看板显示顺序；模板按 taskId 定义步骤，每个父条目各自物化一套子任务行，粒度 = 一条父条目 × 一个 stepKey，因此不同子任务可并行分派给不同 agent；依赖是软约束，未满足只返回 blockedBy/警告，不硬拦截也不自动流转。已注册模板的条目改用子任务时，模板变更不回写历史子任务行；删除或改名的 key 不再计入父进度（历史 progress_log 保留）。display 可选: text/progress/link/image/badge/tags/json/code/datetime/date/boolean。",
        inputSchema: { taskId: z.string(), schema: TaskSchemaSchema.or(z.string()), note: z.string().optional() },
    }, async (args) => {
        let s = args.schema;
        if (typeof s === "string") {
            try {
                s = JSON.parse(s);
            }
            catch {
                return errorResult("INVALID_SCHEMA", "Invalid JSON string schema");
            }
        }
        if (s.subtasks !== undefined && s.subtasks !== null) {
            const errs = validateSubtaskTemplate(s.subtasks);
            if (errs.length)
                return errorResult("INVALID_SCHEMA", errs.join("; "));
        }
        db.prepare("INSERT INTO task_schemas (task_id,schema_json,desc,created_at) VALUES (?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET schema_json=excluded.schema_json, desc=COALESCE(excluded.desc,task_schemas.desc)")
            .run(args.taskId, JSON.stringify(s), args.note ?? null, new Date().toISOString());
        return ok({ taskId: args.taskId, schema: s });
    });
    /* schema */
    server.registerTool("schema", {
        description: "查看任务架构。无参=全部，带 taskId=单个。返回的 schema.subtasks[] 是子任务模板（key/label/desc/depends_on/required），是 subtask_* 工具 stepKey 的唯一合法来源；开工前先调一次。要新增子任务时也先调本工具读回 fields：set_schema 是整体替换，漏带 fields 会冲掉已注册字段。",
        inputSchema: { taskId: z.string().optional() },
    }, async (args) => {
        if (args.taskId) {
            const row = db.prepare("SELECT * FROM task_schemas WHERE task_id = ?").get(args.taskId);
            if (!row)
                return ok({ taskId: args.taskId, registered: false, schema: null, desc: null });
            return ok({ taskId: args.taskId, registered: true, desc: row.desc == null ? null : String(row.desc), schema: parseExtra(row.schema_json) });
        }
        const rows = db.prepare("SELECT task_id,schema_json,desc FROM task_schemas ORDER BY task_id").all();
        return ok(rows.map((r) => ({ taskId: String(r.task_id), schema: parseExtra(r.schema_json), desc: r.desc == null ? null : String(r.desc) })));
    });
    /* lint */
    server.registerTool("lint", {
        description: "约定检查：基座字段/命名/保留字段/必填/类型/enum/默认值；schemasOnly=true 检查架构（含 subtasks 的 key 唯一/snake_case、depends_on 引用存在、无自依赖、无环）。",
        inputSchema: { entryId: z.string().optional(), taskId: z.string().optional(), schemasOnly: z.boolean().optional() },
    }, async (args) => {
        if (args.schemasOnly) {
            const issues = lintSchemas();
            const checked = Number(db.prepare("SELECT COUNT(*) AS n FROM task_schemas").get()?.n ?? 0);
            return ok({ checked, errors: issues.filter((i) => i.level === "error"), warnings: issues.filter((i) => i.level === "warning"), ok: !issues.some((i) => i.level === "error") });
        }
        let rows;
        if (args.entryId) {
            const row = db.prepare("SELECT * FROM entries WHERE id = ?").get(args.entryId);
            if (!row)
                return errorResult("NOT_FOUND", "未找到记录: " + args.entryId);
            rows = [row];
        }
        else if (args.taskId) {
            rows = db.prepare("SELECT * FROM entries WHERE task_id = ?").all(args.taskId);
        }
        else {
            rows = db.prepare("SELECT * FROM entries").all();
        }
        const issues = [];
        for (const row of rows)
            issues.push(...lintExtra(String(row.id), row.task_id ? String(row.task_id) : "", parseExtra(row.extra)));
        return ok({ checked: rows.length, errors: issues.filter((i) => i.level === "error"), warnings: issues.filter((i) => i.level === "warning"), ok: !issues.some((i) => i.level === "error") });
    });
    /* subtask_list —— 读取会按模板幂等物化；stepKey 从 schema.subtasks[].key 获取 */
    server.registerTool("subtask_list", {
        description: "列出父条目的子任务，并按 schema.subtasks 模板幂等自动物化（stepKey 必须先通过 schema({taskId}) 获取，不要自创）。传 entryId（会物化）或 taskId（只读已有行）；支持 status/claimedBy(unclaimed)/ready 过滤。每项返回 status/percent/claimedBy/claimedNick/ready/blockedBy；依赖未满足只给 blockedBy，不阻断。存量条目改用子任务时：首次物化按父状态推断——confirmed/reconciled/archived → 全部 done/100，其余 → 全部 todo/0；不解析旧日志、不读任务专有字段，不符时用 subtask_update 修正。有子任务行后父进度 = 子任务 percent 平均，progress_log 仅作追加式审计。",
        inputSchema: {
            entryId: z.string().optional(), taskId: z.string().optional(),
            status: z.string().optional(), claimedBy: z.string().optional(), ready: z.boolean().optional(),
        },
    }, async (args) => {
        let items = [];
        let taskId = args.taskId ?? "";
        let hint;
        if (args.entryId) {
            const entry = db.prepare("SELECT * FROM entries WHERE id = ?").get(args.entryId);
            if (!entry)
                return errorResult("NOT_FOUND", "未找到记录: " + args.entryId);
            taskId = entry.task_id == null ? "" : String(entry.task_id);
            items = readSubtasks(entry);
            if (!items.length)
                hint = "该任务未注册 subtasks 模板";
        }
        else if (taskId) {
            const rows = db.prepare("SELECT * FROM entry_subtasks WHERE task_id = ?").all(taskId);
            items = buildSubtaskViews(rows, getSubtaskTemplate(taskId));
            if (!items.length)
                hint = "该任务未注册 subtasks 模板或无子任务行";
        }
        else {
            return errorResult("INVALID_ARGS", "need entryId or taskId");
        }
        if (args.status)
            items = items.filter((v) => v.status === args.status);
        if (args.claimedBy === "unclaimed")
            items = items.filter((v) => v.claimedBy === null);
        else if (args.claimedBy)
            items = items.filter((v) => v.claimedBy === args.claimedBy);
        if (args.ready !== undefined)
            items = items.filter((v) => v.ready === args.ready);
        return ok({ ...(args.entryId ? { entryId: args.entryId } : {}), taskId, items, ...(hint ? { hint } : {}) });
    });
    /* subtask_claim */
    server.registerTool("subtask_claim", {
        description: "认领父条目下的一个子任务（独占）。粒度：父 entry 仍是一行，子任务按 (entry_id, step_key) 一行一个；同一父条目的不同子任务可由不同 agent 并行认领、互不冲突，同一子任务同一时间只能一人领取。stepKey 必须先通过 schema({taskId}) 获取；schema.subtasks[].key 是唯一合法值，不要自创。subtask_list 会按模板自动物化子任务。agent 必须是会话 ID（ses_...），nick 可选；同一 agent 重复认领幂等（可更新 nick），他人已领返回 CONFLICT。claim 不改 status；依赖未满足时仅返回 blockedBy/warnings，仍允许认领。",
        inputSchema: { entryId: z.string(), stepKey: z.string(), agent: z.string(), nick: z.string().optional() },
    }, async (args) => {
        if (!SESSION_ID_RE.test(args.agent))
            return errorResult("INVALID_AGENT", "agent must be a session ID (ses_...)");
        const entry = db.prepare("SELECT * FROM entries WHERE id = ?").get(args.entryId);
        if (!entry)
            return errorResult("NOT_FOUND", "未找到记录: " + args.entryId);
        const found = resolveStep(entry, args.stepKey);
        if (!found)
            return stepError(entry, args.stepKey);
        const current = found.row.claimed_by == null ? null : String(found.row.claimed_by);
        if (current && current !== args.agent)
            return errorResult("CONFLICT", "子任务已被 " + current + " 认领");
        const nick = normalizeNick(args.nick);
        const oldNick = found.row.claimed_nick == null ? null : String(found.row.claimed_nick);
        if (current !== args.agent || nick !== oldNick) {
            db.prepare("UPDATE entry_subtasks SET claimed_by=?,claimed_nick=?,version=version+1,updated_at=? WHERE entry_id=? AND step_key=?")
                .run(args.agent, nick, new Date().toISOString(), args.entryId, args.stepKey);
        }
        const row = db.prepare("SELECT * FROM entry_subtasks WHERE entry_id=? AND step_key=?").get(args.entryId, args.stepKey);
        const view = readSubtasks(entry).find((v) => v.stepKey === args.stepKey);
        insertAudit(args.entryId, "subtask_claim", args.agent, entry.task_id ? String(entry.task_id) : null, json(found.row), json(row));
        const warnings = view.blockedBy.length ? ["前置未完成：" + view.blockedBy.join("、") + "（软约束，仍可认领）"] : [];
        return ok({ ...view, reminder: "已认领子任务；请用 subtask_log 登记中文进度。", warnings, blockedBy: view.blockedBy, ready: view.ready });
    });
    /* subtask_update */
    server.registerTool("subtask_update", {
        description: "更新子任务状态/进度/字段。stepKey 必须先通过 schema({taskId}) 获取；schema.subtasks[].key 是唯一合法值，不要自创。status 允许 todo|doing|done|skipped：done 强制 percent=100，todo/skipped 重置 0；**skipped 只允许模板里 required:false 的步骤**，表示延后处理（以后仍要做）：不算完成、按 0% 计入父进度，但可选前置不阻塞后继。percent 0-100（100 自动 done）。version 为乐观锁，冲突返回 CONFLICT；extra 必须 snake_case。依赖未满足时标 done/skipped 只给警告、不硬拦截。",
        inputSchema: {
            entryId: z.string(), stepKey: z.string(),
            status: z.enum(["todo", "doing", "done", "skipped"]).optional(),
            percent: z.number().optional(),
            extra: z.record(z.string(), z.unknown()).optional(),
            version: z.number().optional(), note: z.string().optional(), agent: z.string().optional(),
        },
    }, async (args) => {
        const entry = db.prepare("SELECT * FROM entries WHERE id = ?").get(args.entryId);
        if (!entry)
            return errorResult("NOT_FOUND", "未找到记录: " + args.entryId);
        const found = resolveStep(entry, args.stepKey);
        if (!found)
            return stepError(entry, args.stepKey);
        if (args.status === "skipped") {
            const spec = getSubtaskTemplate(String(entry.task_id ?? "")).find((s) => s.key === args.stepKey);
            if (spec && spec.required !== false)
                return errorResult("NOT_OPTIONAL", "该步骤是必做项（required:true），不能跳过；只有 required:false 的可选步骤可标 skipped");
        }
        const currentVersion = Number(found.row.version ?? 0);
        if (args.version !== undefined && Number(args.version) !== currentVersion)
            return errorResult("CONFLICT", "version conflict, current=" + currentVersion);
        const extra = args.extra !== undefined ? { ...args.extra } : parseExtra(found.row.extra);
        for (const k of Object.keys(args.extra ?? {})) {
            if (!SNAKE_CASE.test(k) || RESERVED_FIELDS.has(k))
                return errorResult("INVALID_FIELDS", "子任务 extra 字段名必须 snake_case 且非保留字段: " + k);
        }
        const baseStatus = args.status ?? (args.percent !== undefined && found.view.status === "todo" ? "doing" : found.view.status);
        const next = applyStatusPercent(baseStatus, args.percent, found.view.percent);
        const info = db.prepare("UPDATE entry_subtasks SET status=?,percent=?,extra=?,version=version+1,updated_at=? WHERE entry_id=? AND step_key=? AND version=?")
            .run(next.status, next.percent, JSON.stringify(extra), new Date().toISOString(), args.entryId, args.stepKey, currentVersion);
        if (info.changes === 0)
            return errorResult("CONFLICT", "version conflict");
        const row = db.prepare("SELECT * FROM entry_subtasks WHERE entry_id=? AND step_key=?").get(args.entryId, args.stepKey);
        const view = readSubtasks(entry).find((v) => v.stepKey === args.stepKey);
        const afterJson = args.note ? { ...row, note: args.note } : row;
        insertAudit(args.entryId, "subtask_update", args.agent ?? "agent", entry.task_id ? String(entry.task_id) : null, json(found.row), json(afterJson));
        const warnings = (next.status === "done" || next.status === "skipped") && view.blockedBy.length ? ["前置未完成：" + view.blockedBy.join("、") + "（软约束，已标" + (next.status === "skipped" ? "跳过" : "完成") + "）"] : [];
        return ok({ ...view, warnings, blockedBy: view.blockedBy, ready: view.ready });
    });
    /* subtask_log —— 日志继续追加到 progress_log，带 extra.step_key */
    server.registerTool("subtask_log", {
        description: "为子任务登记进度（追加式审计）。stepKey 必须先通过 schema({taskId}) 获取；schema.subtasks[].key 是唯一合法值，不要自创。note 用中文简要说明；带 percent 时同步更新子任务 percent，100% 自动置 done。写入 progress_log 时附带 extra.step_key。",
        inputSchema: {
            entryId: z.string(), stepKey: z.string(), note: z.string(),
            percent: z.number().optional(), agent: z.string().optional(),
        },
    }, async (args) => {
        const entry = db.prepare("SELECT * FROM entries WHERE id = ?").get(args.entryId);
        if (!entry)
            return errorResult("NOT_FOUND", "未找到记录: " + args.entryId);
        const found = resolveStep(entry, args.stepKey);
        if (!found)
            return stepError(entry, args.stepKey);
        const agent = args.agent ?? "agent";
        const percent = args.percent !== undefined ? clampPercent(args.percent) : null;
        const warnings = [];
        if (!found.view.claimedBy)
            warnings.push("子任务未认领，建议先 subtask_claim 再登记进度");
        else if (args.agent && found.view.claimedBy !== args.agent)
            warnings.push("子任务当前由 " + found.view.claimedBy + " 认领，当前 agent 与领取人不一致");
        const id = "PL-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
        db.prepare("INSERT INTO progress_log (id,entry_id,agent,percent,note,created_at,extra) VALUES (?,?,?,?,?,?,?)")
            .run(id, args.entryId, agent, percent, args.note ?? "", new Date().toISOString(), JSON.stringify({ step_key: args.stepKey }));
        let view = found.view;
        if (percent !== null) {
            const baseStatus = found.view.status === "todo" ? "doing" : found.view.status;
            const next = applyStatusPercent(baseStatus, percent, found.view.percent);
            db.prepare("UPDATE entry_subtasks SET status=?,percent=?,version=version+1,updated_at=? WHERE entry_id=? AND step_key=?")
                .run(next.status, next.percent, new Date().toISOString(), args.entryId, args.stepKey);
            view = readSubtasks(entry).find((v) => v.stepKey === args.stepKey);
        }
        const rowAfter = db.prepare("SELECT * FROM entry_subtasks WHERE entry_id=? AND step_key=?").get(args.entryId, args.stepKey);
        insertAudit(args.entryId, "subtask_log", agent, entry.task_id ? String(entry.task_id) : null, json(found.row), json(rowAfter));
        return ok({ id, entryId: args.entryId, stepKey: args.stepKey, agent, percent, note: args.note ?? "", subtask: view, ...(warnings.length ? { warnings } : {}) });
    });
    /* subtask_unclaim */
    server.registerTool("subtask_unclaim", {
        description: "解除子任务认领（清空 claimed_by/claimed_nick）。stepKey 必须先通过 schema({taskId}) 获取。传 agent 时必须是会话 ID（ses_...）且校验归属，否则 CONFLICT；不传则任何 agent 可解绑。写审计。",
        inputSchema: { entryId: z.string(), stepKey: z.string(), agent: z.string().optional() },
    }, async (args) => {
        if (args.agent && !SESSION_ID_RE.test(args.agent))
            return errorResult("INVALID_AGENT", "agent must be a session ID (ses_...)");
        const entry = db.prepare("SELECT * FROM entries WHERE id = ?").get(args.entryId);
        if (!entry)
            return errorResult("NOT_FOUND", "未找到记录: " + args.entryId);
        const found = resolveStep(entry, args.stepKey);
        if (!found)
            return stepError(entry, args.stepKey);
        if (args.agent && found.view.claimedBy && found.view.claimedBy !== args.agent)
            return errorResult("CONFLICT", "子任务属于 " + found.view.claimedBy);
        db.prepare("UPDATE entry_subtasks SET claimed_by=NULL,claimed_nick=NULL,version=version+1,updated_at=? WHERE entry_id=? AND step_key=?")
            .run(new Date().toISOString(), args.entryId, args.stepKey);
        const row = db.prepare("SELECT * FROM entry_subtasks WHERE entry_id=? AND step_key=?").get(args.entryId, args.stepKey);
        const view = readSubtasks(entry).find((v) => v.stepKey === args.stepKey);
        insertAudit(args.entryId, "subtask_unclaim", args.agent ?? "agent", entry.task_id ? String(entry.task_id) : null, json(found.row), json(row));
        return ok(view);
    });
    /* subtask_insert —— 在现有步骤之间插入一步，顺延紧随其后步骤的依赖，并回填历史条目 */
    server.registerTool("subtask_insert", {
        description: "在现有子任务步骤之间插入一个新步骤，并自动调整依赖：新步骤默认继承被顶替步骤的 depends_on，紧随其后的步骤把对 afterKey 的依赖改为新 key，因此流程顺序变成 afterKey → 新步骤 → 原后继。会更新 schema.subtasks 模板，并按模板幂等回填该任务全部已有条目（只新增、不覆盖已有进度/认领）。参数：taskId、afterKey（插在它之后）、key（snake_case 且未占用）、label；可选 desc / required / depends_on（显式指定则不自动继承）/ backfill（默认 true）。",
        inputSchema: {
            taskId: z.string(), afterKey: z.string(), key: z.string(), label: z.string(),
            desc: z.string().optional(), required: z.boolean().optional(),
            depends_on: z.array(z.string()).optional(), backfill: z.boolean().optional(),
        },
    }, async (args) => {
        const row = db.prepare("SELECT schema_json FROM task_schemas WHERE task_id=?").get(args.taskId);
        if (!row)
            return errorResult("NOT_FOUND", "任务未注册架构: " + args.taskId);
        let schema;
        try {
            schema = JSON.parse(row.schema_json);
        }
        catch {
            return errorResult("INVALID_SCHEMA", "架构 JSON 损坏");
        }
        const tpl = Array.isArray(schema.subtasks) ? schema.subtasks : [];
        if (!tpl.length)
            return errorResult("NO_TEMPLATE", "该任务没有子任务模板，先用 set_schema 注册");
        if (!SNAKE_CASE.test(args.key))
            return errorResult("INVALID_KEY", "key 必须 snake_case: " + args.key);
        if (tpl.some((s) => s.key === args.key))
            return errorResult("CONFLICT", "stepKey 已存在: " + args.key);
        const at = tpl.findIndex((s) => s.key === args.afterKey);
        if (at < 0)
            return errorResult("INVALID_STEP", "afterKey 不存在: " + args.afterKey + "；合法值: " + tpl.map((s) => s.key).join(", "));
        const oldNext = tpl[at + 1] ?? null;
        const newDep = args.depends_on ?? (oldNext ? [...(oldNext.depends_on ?? [])] : [args.afterKey]);
        const newStep = {
            key: args.key, label: args.label, ...(args.desc ? { desc: args.desc } : {}),
            depends_on: newDep, required: args.required ?? false,
        };
        const next = tpl.map((s) => ({ ...s, depends_on: [...(s.depends_on ?? [])] }));
        if (oldNext)
            next[at + 1].depends_on = next[at + 1].depends_on.map((d) => d === args.afterKey ? args.key : d);
        next.splice(at + 1, 0, newStep);
        const errs = validateSubtaskTemplate(next);
        if (errs.length)
            return errorResult("INVALID_SCHEMA", errs.join("; "));
        schema.subtasks = next;
        db.prepare("UPDATE task_schemas SET schema_json=? WHERE task_id=?").run(JSON.stringify(schema), args.taskId);
        let backfilled = 0;
        if (args.backfill !== false) {
            const entries = db.prepare("SELECT * FROM entries WHERE task_id=?").all(args.taskId);
            db.transaction(() => { for (const e of entries) {
                ensureSubtasks(e);
                backfilled++;
            } })();
        }
        const lintErrors = lintSubtaskTemplate(args.taskId, next).filter((i) => i.level === "error");
        return ok({ taskId: args.taskId, inserted: newStep, subtasks: next, backfilled, ...(lintErrors.length ? { warnings: lintErrors } : {}) });
    });
    /* task_config_get —— 任务级 key-value 数据设置（只记录/展示，不影响流程） */
    server.registerTool("task_config_get", {
        description: "查看任务级数据配置（每个 taskId 一份 key-value JSON）。这些设置只记录/展示，不影响子任务的依赖、就绪或进度。带 taskId 返回单个，不带则返回全部任务。",
        inputSchema: { taskId: z.string().optional() },
    }, async (args) => {
        if (args.taskId) {
            const row = db.prepare("SELECT * FROM task_configs WHERE task_id=?").get(args.taskId);
            return ok({ taskId: args.taskId, config: row ? parseExtra(String(row.config_json ?? "{}")) : {}, updatedAt: row?.updated_at ?? null, updatedBy: row?.updated_by ?? null });
        }
        const rows = db.prepare("SELECT * FROM task_configs ORDER BY task_id").all();
        return ok(rows.map((r) => ({ taskId: r.task_id, config: parseExtra(String(r.config_json ?? "{}")), updatedAt: r.updated_at, updatedBy: r.updated_by })));
    });
    /* task_config_set */
    server.registerTool("task_config_set", {
        description: "写入任务级数据配置：传 key+value 设置单个键（value 可为任意 JSON 值，字符串/数字/布尔/对象/数组），或传 config 整体替换（未带的键会丢失）。只记录/展示，不影响子任务流程。agent 传会话 ID 记录到 updated_by。",
        inputSchema: {
            taskId: z.string(), key: z.string().optional(), value: z.unknown().optional(),
            config: z.record(z.string(), z.unknown()).optional(), agent: z.string().optional(),
        },
    }, async (args) => {
        if (!args.key && !args.config)
            return errorResult("INVALID_ARGS", "need key+value or config");
        if (args.key && !String(args.key).trim())
            return errorResult("INVALID_KEY", "key 不能为空");
        const row = db.prepare("SELECT config_json FROM task_configs WHERE task_id=?").get(args.taskId);
        const current = row ? parseExtra(String(row.config_json ?? "{}")) : {};
        const next = args.config ? { ...args.config } : { ...current, [String(args.key)]: args.value };
        const now = new Date().toISOString();
        db.prepare("INSERT INTO task_configs (task_id,config_json,updated_at,updated_by) VALUES (?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET config_json=excluded.config_json, updated_at=excluded.updated_at, updated_by=excluded.updated_by")
            .run(args.taskId, JSON.stringify(next), now, args.agent ?? null);
        return ok({ taskId: args.taskId, config: next, updatedAt: now, updatedBy: args.agent ?? null });
    });
    /* task_config_delete —— 删除任务数据设置中的一个 key */
    server.registerTool("task_config_delete", {
        description: "删除任务数据设置中的一个 key（taskId + key）。key 不存在时幂等返回，不会报错；agent 记入 updated_by。只影响该任务的 key-value 配置，不动子任务流程。",
        inputSchema: { taskId: z.string(), key: z.string(), agent: z.string().optional() },
    }, async (args) => {
        if (!String(args.key).trim())
            return errorResult("INVALID_KEY", "key 不能为空");
        const row = db.prepare("SELECT config_json FROM task_configs WHERE task_id=?").get(args.taskId);
        const current = row ? parseExtra(String(row.config_json ?? "{}")) : {};
        const existed = Object.prototype.hasOwnProperty.call(current, args.key);
        const next = { ...current };
        delete next[args.key];
        const now = new Date().toISOString();
        db.prepare("INSERT INTO task_configs (task_id,config_json,updated_at,updated_by) VALUES (?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET config_json=excluded.config_json, updated_at=excluded.updated_at, updated_by=excluded.updated_by")
            .run(args.taskId, JSON.stringify(next), now, args.agent ?? null);
        return ok({ taskId: args.taskId, deleted: args.key, existed, config: next, updatedAt: now, updatedBy: args.agent ?? null });
    });
}
/* ---------- HTTP / dashboard ---------- */
const WEB_DIR = process.env.LEDGER_WEB_DIR ?? join(dirname(fileURLToPath(import.meta.url)), "..", "web");
const DASHBOARD_HTML = join(WEB_DIR, "dashboard.html");
const SHARE_HTML = join(WEB_DIR, "share.html");
const ARCHIVE_FILE = process.env.LEDGER_ARCHIVE_FILE ?? "/opt/ledger-mcp-deploy.tar.gz";
function dashboardData() {
    const entries = db.prepare("SELECT * FROM entries ORDER BY updated_at DESC,id DESC").all();
    const statsRows = db.prepare("SELECT entry_id, COUNT(*) AS n, AVG(percent) AS avg FROM progress_log WHERE percent IS NOT NULL GROUP BY entry_id").all();
    const statsByEntry = new Map();
    for (const r of statsRows) {
        statsByEntry.set(String(r.entry_id), {
            n: Number(r.n ?? 0),
            avg: r.avg === null || r.avg === undefined ? null : Math.round(Number(r.avg) * 10) / 10,
        });
    }
    const progressRows = db.prepare("SELECT * FROM progress_log ORDER BY created_at DESC,id DESC").all();
    const progressByEntry = new Map();
    for (const r of progressRows) {
        const eid = String(r.entry_id);
        const list = progressByEntry.get(eid);
        if (!list)
            progressByEntry.set(eid, [r]);
        else if (list.length < 10)
            list.push(r);
    }
    // GET 路径只读：不物化子任务。有子任务行才用子任务平均，否则兼容旧日志平均。
    const subtaskRows = db.prepare("SELECT * FROM entry_subtasks").all();
    const subtasksByEntry = new Map();
    const lastActivityByEntry = new Map();
    for (const r of subtaskRows) {
        const eid = String(r.entry_id);
        const list = subtasksByEntry.get(eid);
        if (!list)
            subtasksByEntry.set(eid, [r]);
        else
            list.push(r);
        const t = String(r.updated_at ?? "");
        const prev = lastActivityByEntry.get(eid);
        if (!prev || t > prev)
            lastActivityByEntry.set(eid, t);
    }
    for (const [eid, list] of progressByEntry) {
        const t = String(list[0]?.created_at ?? "");
        const prev = lastActivityByEntry.get(eid);
        if (t && (!prev || t > prev))
            lastActivityByEntry.set(eid, t);
    }
    return entries.map((e) => {
        const id = String(e.id);
        const counts = statsByEntry.get(id);
        const all = progressByEntry.get(id) ?? [];
        const tpl = getSubtaskTemplate(e.task_id ? String(e.task_id) : "");
        const subtasks = buildSubtaskViews(subtasksByEntry.get(id) ?? [], tpl);
        const subtaskTotal = subtasks.length;
        const subtaskDone = subtasks.filter((v) => v.status === "done").length;
        const subtaskProgress = subtaskTotal ? Math.round(subtasks.reduce((s, v) => s + v.percent, 0) / subtaskTotal) : null;
        return {
            id, title: String(e.title), category: String(e.category), amount: Number(e.amount) / 100,
            date: String(e.date), status: String(e.status ?? "draft"), taskId: e.task_id ? String(e.task_id) : null,
            claimedBy: e.claimed_by ? String(e.claimed_by) : null,
            claimedNick: e.claimed_nick ? String(e.claimed_nick) : null,
            createdAt: String(e.created_at), updatedAt: String(e.updated_at),
            lastActivityAt: (() => { const a = String(e.updated_at ?? ""), b = lastActivityByEntry.get(id) ?? ""; return b > a ? b : a; })(),
            extra: parseExtra(e.extra), progressCount: counts?.n ?? 0,
            progressAvg: subtaskProgress !== null ? subtaskProgress : (counts?.avg ?? null),
            subtasks, subtaskTotal, subtaskDone, subtaskProgress,
            progress: all.map((r) => ({ id: String(r.id), percent: r.percent == null ? null : Number(r.percent), note: String(r.note ?? ""), agent: String(r.agent ?? ""), createdAt: String(r.created_at), extra: parseExtra(r.extra) })),
        };
    });
}
function schemasData() {
    const rows = db.prepare("SELECT task_id,schema_json,desc FROM task_schemas ORDER BY task_id").all();
    return rows.map((r) => ({ taskId: String(r.task_id), schema: parseExtra(r.schema_json), desc: r.desc == null ? null : String(r.desc) }));
}
function lintSummary() {
    const issues = lintSchemas();
    const rows = db.prepare("SELECT * FROM entries").all();
    for (const row of rows)
        issues.push(...lintExtra(String(row.id), row.task_id ? String(row.task_id) : "", parseExtra(row.extra)));
    return { checkedEntries: rows.length, errors: issues.filter((i) => i.level === "error").length, warnings: issues.filter((i) => i.level === "warning").length, issues: issues.slice(0, 50) };
}
async function startHttp() {
    const port = Number(process.env.LEDGER_HTTP_PORT ?? "3000");
    const authToken = process.env.LEDGER_AUTH_TOKEN ?? "";
    const isAuthorized = (req) => {
        const reqPath = (req.url ?? "").split("?")[0];
        if (reqPath === "/health")
            return true;
        if (!authToken)
            return true;
        if (req.headers?.authorization === "Bearer " + authToken)
            return true;
        try {
            if (new URL(req.url ?? "/", "http://localhost").searchParams.get("token") === authToken)
                return true;
        }
        catch { /* ignore */ }
        const staticExt = { ".js": true, ".css": true, ".map": true, ".svg": true, ".png": true, ".ico": true };
        const ext = extname(reqPath).toLowerCase();
        if (staticExt[ext]) {
            const webRoot = resolve(WEB_DIR);
            const safe = resolve(webRoot, "." + reqPath);
            if (safe.startsWith(webRoot + sep))
                return true;
        }
        return false;
    };
    const http = await import("node:http");
    const httpServer = http.createServer(async (req, res) => {
        if (!isAuthorized(req)) {
            res.writeHead(401, { "Content-Type": "application/json", "WWW-Authenticate": "Bearer" });
            res.end(JSON.stringify({ code: "UNAUTHORIZED", message: "need Authorization: Bearer <token> or ?token=<token>" }));
            return;
        }
        syncDbFromEpoch();
        if (req.method === "POST") {
            const postPath = (req.url ?? "").split("?")[0];
            if (postPath === "/api/backup" || postPath === "/api/restore" || postPath === "/api/task-config") {
                try {
                    let body = "";
                    for await (const chunk of req)
                        body += String(chunk);
                    const data = body ? JSON.parse(body) : {};
                    const taskId = String(data.taskId ?? "");
                    if (postPath === "/api/backup") {
                        refreshBackupSlots(taskId || undefined);
                        res.writeHead(200, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ ok: true, taskId, backups: listBackups(taskId || undefined) }));
                    }
                    else if (postPath === "/api/task-config") {
                        if (!taskId)
                            throw new Error("need taskId");
                        const key = String(data.key ?? "");
                        const row = db.prepare("SELECT config_json FROM task_configs WHERE task_id=?").get(taskId);
                        const current = row ? parseExtra(String(row.config_json ?? "{}")) : {};
                        const next = data.config && typeof data.config === "object" ? { ...data.config } : { ...current, [key]: data.value };
                        const now = new Date().toISOString();
                        db.prepare("INSERT INTO task_configs (task_id,config_json,updated_at,updated_by) VALUES (?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET config_json=excluded.config_json, updated_at=excluded.updated_at, updated_by=excluded.updated_by")
                            .run(taskId, JSON.stringify(next), now, data.agent ?? null);
                        res.writeHead(200, { "Content-Type": "application/json" });
                        res.end(JSON.stringify({ ok: true, taskId, config: next, updatedAt: now }));
                    }
                    else {
                        const result = restoreTaskBackup(taskId, String(data.file ?? ""));
                        res.writeHead(result.ok ? 200 : 400, { "Content-Type": "application/json" });
                        res.end(JSON.stringify(result));
                    }
                }
                catch (err) {
                    res.writeHead(400, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ ok: false, error: String(err) }));
                }
                return;
            }
            try {
                const server = newServer();
                const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
                await server.connect(transport);
                await transport.handleRequest(req, res);
            }
            catch (err) {
                console.error("handleRequest failed:", err);
                try {
                    res.writeHead(500);
                    res.end();
                }
                catch { /* ignore */ }
            }
            return;
        }
        if (req.method === "GET") {
            const path = req.url?.split("?")[0] ?? "/";
            const jsonRes = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj, null, 2)); };
            if (path === "/health")
                return jsonRes({ ok: true });
            if (path === "/api/dashboard")
                return jsonRes(dashboardData());
            if (path === "/api/backups") {
                const task = new URL(req.url ?? "/", "http://localhost").searchParams.get("task") || "";
                return jsonRes({ ok: true, slots: BACKUP_SLOTS.map((s) => ({ key: s.key, label: s.label, ms: s.ms })), taskId: task, backups: listBackups(task || undefined) });
            }
            if (path === "/api/schemas")
                return jsonRes(schemasData());
            if (path === "/api/task-config") {
                const task = new URL(req.url ?? "/", "http://localhost").searchParams.get("task") || "";
                if (!task)
                    return jsonRes({ ok: false, error: "need task" });
                const row = db.prepare("SELECT * FROM task_configs WHERE task_id=?").get(task);
                return jsonRes({ ok: true, taskId: task, config: row ? parseExtra(String(row.config_json ?? "{}")) : {}, updatedAt: row?.updated_at ?? null, updatedBy: row?.updated_by ?? null });
            }
            if (path === "/api/lint")
                return jsonRes(lintSummary());
            if (path === "/" || path === "/dashboard" || path === "/share") {
                const file = path === "/share" ? SHARE_HTML : DASHBOARD_HTML;
                try {
                    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
                    res.end(readFileSync(file, "utf8"));
                }
                catch (err) {
                    res.writeHead(500);
                    res.end(String(err));
                }
                return;
            }
            if (path === "/download" || path === "/download/ledger-mcp-deploy.tar.gz") {
                try {
                    const buf = readFileSync(ARCHIVE_FILE);
                    res.writeHead(200, {
                        "Content-Type": "application/gzip",
                        "Content-Disposition": 'attachment; filename="ledger-mcp-deploy.tar.gz"',
                        "Content-Length": buf.length,
                    });
                    res.end(buf);
                }
                catch (err) {
                    res.writeHead(404, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: "archive not found", detail: String(err) }));
                }
                return;
            }
            const staticExt = { ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".map": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };
            const ext = extname(path).toLowerCase();
            if (staticExt[ext]) {
                const webRoot = resolve(WEB_DIR);
                const safe = resolve(webRoot, "." + path);
                if (safe.startsWith(webRoot + sep) && existsSync(safe) && statSync(safe).isFile()) {
                    res.writeHead(200, { "Content-Type": staticExt[ext], "Cache-Control": "no-cache" });
                    res.end(readFileSync(safe));
                    return;
                }
            }
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "not found", path }));
            return;
        }
        res.writeHead(405, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "METHOD_NOT_ALLOWED", detail: "use POST /mcp or GET /dashboard" }));
    });
    httpServer.listen(port, () => {
        console.error(`ledger mcp http listening on http://0.0.0.0:${port}/mcp (dashboard: /dashboard, share: /share), db=${dbPath}, auth=${authToken ? "TOKEN" : "OFF"}`);
    });
}
async function main() {
    if (process.env.LEDGER_TRANSPORT === "http") {
        await startHttp();
        return;
    }
    console.error("ledger mcp starting (stdio), db=" + dbPath);
    await newServer().connect(new StdioServerTransport());
}
main().catch((err) => { console.error("Failed to start ledger MCP server:", err); process.exit(1); });
