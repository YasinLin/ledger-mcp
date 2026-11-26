import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
const dbPath = process.env.LEDGER_DB_PATH ?? "/opt/ledger-mcp/data/ledger.db";
const db = new Database(dbPath);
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
        description: "查询台账列表。支持 keyword/category/日期/status/taskId/claimedBy(传 unclaimed 查未领取)/createdBy/updatedBy/extraKey+extraValue 过滤；SQL 层分页，返回 {count,offset,limit,entries}。",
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
            return { id: e.id, title: e.title, category: e.category, amount: e.amount, date: e.date, note: e.note, status: e.status, version: e.version, taskId: e.taskId, claimedBy: e.claimedBy, extra: e.extra ?? {} };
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
        description: "更新台账。乐观锁：version 冲突返回 CONFLICT。extra=整体替换；extraPatch=服务端合并（值为 null 表示删除该字段），两者同传时先替换再合并。状态机: draft→confirmed/cancelled/archived, confirmed→reconciled/archived/cancelled, reconciled→archived, cancelled/archived 为终态。无权限校验，任何 agent 可调用，操作写审计。",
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
        description: "审批：仅 confirmed 可审批。decision=reconcile → reconciled；archive → archived。approver 仅作审计字段，无权限校验。",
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
    server.registerTool("claim", {
        description: "领取台账条目（独占）。同一 agent 重复领取幂等；已被他人领取返回 CONFLICT。",
        inputSchema: { id: z.string().optional(), entryId: z.string().optional(), agent: z.string().describe("Agent id") },
    }, async (args) => {
        const id = args.id ?? args.entryId;
        if (!id)
            return errorResult("INVALID_ARGS", "need id or entryId");
        const entry = db.prepare("SELECT * FROM entries WHERE id = ?").get(id);
        if (!entry)
            return errorResult("NOT_FOUND", "未找到记录: " + id);
        const current = entry.claimed_by == null ? null : String(entry.claimed_by);
        if (current && current !== args.agent)
            return errorResult("CONFLICT", "条目已被 " + current + " 领取");
        if (current === args.agent)
            return ok(rowToEntry(entry));
        db.prepare("UPDATE entries SET claimed_by=?,updated_at=?,version=version+1 WHERE id=?").run(args.agent, new Date().toISOString(), id);
        const row = db.prepare("SELECT * FROM entries WHERE id = ?").get(id);
        insertAudit(id, "claim", args.agent, entry.task_id ? String(entry.task_id) : null, json(entry), json(row));
        return ok(rowToEntry(row));
    });
    /* unclaim */
    server.registerTool("unclaim", {
        description: "解除领取（清空 claimed_by）。传 agent 时校验归属；不传则任何 agent 可解绑，操作写审计。",
        inputSchema: { id: z.string().optional(), entryId: z.string().optional(), agent: z.string().optional() },
    }, async (args) => {
        const id = args.id ?? args.entryId;
        if (!id)
            return errorResult("INVALID_ARGS", "need id or entryId");
        const entry = db.prepare("SELECT * FROM entries WHERE id = ?").get(id);
        if (!entry)
            return errorResult("NOT_FOUND", "未找到记录: " + id);
        if (args.agent && entry.claimed_by != null && String(entry.claimed_by) !== args.agent) {
            return errorResult("CONFLICT", "条目属于 " + String(entry.claimed_by));
        }
        db.prepare("UPDATE entries SET claimed_by=NULL,updated_at=?,version=version+1 WHERE id=?").run(new Date().toISOString(), id);
        const row = db.prepare("SELECT * FROM entries WHERE id = ?").get(id);
        insertAudit(id, "unclaim", args.agent ?? "agent", entry.task_id ? String(entry.task_id) : null, json(entry), json(row));
        return ok(rowToEntry(row));
    });
    /* log */
    server.registerTool("log", {
        description: "进度登记，返回进度条目 id。extra 可带任务字段。",
        inputSchema: {
            entryId: z.string(), note: z.string(), percent: z.number().optional(),
            agent: z.string().optional(), extra: z.record(z.string(), z.unknown()).optional(),
        },
    }, async (args) => {
        const entry = db.prepare("SELECT * FROM entries WHERE id = ?").get(args.entryId);
        if (!entry)
            return errorResult("NOT_FOUND", "未找到台账记录: " + args.entryId);
        const agent = args.agent ?? "agent";
        const id = "PL-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
        const percent = args.percent !== undefined ? Math.max(0, Math.min(100, Math.round(args.percent))) : null;
        db.prepare("INSERT INTO progress_log (id,entry_id,agent,percent,note,created_at,extra) VALUES (?,?,?,?,?,?,?)")
            .run(id, args.entryId, agent, percent, args.note ?? "", new Date().toISOString(), args.extra ? JSON.stringify(args.extra) : null);
        const payload = { id, entryId: args.entryId, agent, percent, note: args.note ?? "", ...(args.extra ? { extra: args.extra } : {}) };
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
            type: z.string(), required: z.boolean().optional(), enum: z.array(z.string()).optional(), desc: z.string().optional(),
        }).passthrough()).optional(),
        desc: z.string().optional(),
    }).passthrough();
    server.registerTool("set_schema", {
        description: "注册/更新任务字段架构。schema: { fields: { 字段名: { type, required?, enum?, default?, desc? } }, desc? }",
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
        db.prepare("INSERT INTO task_schemas (task_id,schema_json,desc,created_at) VALUES (?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET schema_json=excluded.schema_json, desc=COALESCE(excluded.desc,task_schemas.desc)")
            .run(args.taskId, JSON.stringify(s), args.note ?? null, new Date().toISOString());
        return ok({ taskId: args.taskId, schema: s });
    });
    /* schema */
    server.registerTool("schema", {
        description: "查看任务架构。无参=全部，带 taskId=单个。",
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
        description: "约定检查：基座字段/命名/保留字段/必填/类型/enum/默认值。schemasOnly=true 检查架构。",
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
}
/* ---------- HTTP / dashboard ---------- */
const WEB_DIR = process.env.LEDGER_WEB_DIR ?? join(dirname(fileURLToPath(import.meta.url)), "..", "web");
const DASHBOARD_HTML = join(WEB_DIR, "dashboard.html");
const SHARE_HTML = join(WEB_DIR, "share.html");
const ARCHIVE_FILE = process.env.LEDGER_ARCHIVE_FILE ?? "/opt/ledger-mcp-deploy.tar.gz";
function dashboardData() {
    const entries = db.prepare("SELECT * FROM entries ORDER BY updated_at DESC,id DESC").all();
    return entries.map((e) => {
        const counts = db.prepare("SELECT COUNT(*) AS n, AVG(percent) AS avg FROM progress_log WHERE entry_id=? AND percent IS NOT NULL").get(String(e.id));
        const all = db.prepare("SELECT * FROM progress_log WHERE entry_id=? ORDER BY created_at DESC,id DESC LIMIT 10").all(String(e.id));
        return {
            id: String(e.id), title: String(e.title), category: String(e.category), amount: Number(e.amount) / 100,
            date: String(e.date), status: String(e.status ?? "draft"), taskId: e.task_id ? String(e.task_id) : null,
            claimedBy: e.claimed_by ? String(e.claimed_by) : null,
            createdAt: String(e.created_at), updatedAt: String(e.updated_at),
            extra: parseExtra(e.extra), progressCount: Number(counts?.n ?? 0),
            progressAvg: counts && counts.avg !== null ? Math.round(Number(counts.avg) * 10) / 10 : null,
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
        if ((req.url ?? "").split("?")[0] === "/health")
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
        return false;
    };
    const http = await import("node:http");
    const httpServer = http.createServer(async (req, res) => {
        if (!isAuthorized(req)) {
            res.writeHead(401, { "Content-Type": "application/json", "WWW-Authenticate": "Bearer" });
            res.end(JSON.stringify({ code: "UNAUTHORIZED", message: "need Authorization: Bearer <token> or ?token=<token>" }));
            return;
        }
        if (req.method === "POST") {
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
            if (path === "/api/schemas")
                return jsonRes(schemasData());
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
