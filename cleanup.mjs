import Database from "better-sqlite3";
const db = new Database(process.env.LEDGER_DB_PATH ?? "/opt/ledger-mcp/data/ledger.db");
for (const t of ["progress_log", "audit_events", "entries", "task_schemas"]) {
  try { db.prepare(`DELETE FROM ${t}`).run(); } catch (e) { console.error("cleanup skip", t, e.message); }
}
const c = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
console.log(JSON.stringify({ entries: c("entries"), audits: c("audit_events"), logs: c("progress_log"), schemas: c("task_schemas") }));
db.close();
