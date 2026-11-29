#!/usr/bin/env python3
"""子任务 CLI 兜底：当前会话没刷新出 ledger_subtask_* 工具时，走 dev MCP 的 HTTP 端点操作子任务。

所有命令都经过 MCP tools/call，写入照常进 audit_events（不是直接改 SQLite）。

用法见 AGENTS.md §10「子任务模式」；或 `python subtask_cli.py --help`。
"""
import json
import os
import sys
import urllib.request

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except AttributeError:
    pass

URL = os.environ.get("LEDGER_MCP_URL", "http://127.0.0.1:3001/mcp?token=dev-token")
TOKEN = os.environ.get("LEDGER_AUTH_TOKEN", "dev-token")
_rpc_id = 0


def call(name, args):
    """调用 MCP 工具，返回 structuredContent（没有则退回 content[0].text 解析为 JSON）。"""
    global _rpc_id
    _rpc_id += 1
    body = json.dumps({
        "jsonrpc": "2.0", "id": _rpc_id, "method": "tools/call",
        "params": {"name": name, "arguments": args},
    }).encode("utf-8")
    req = urllib.request.Request(
        URL, data=body,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "Authorization": "Bearer " + TOKEN,
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        raw = resp.read().decode("utf-8", "replace")
    payload = None
    for line in raw.splitlines():
        if line.startswith("data: "):
            payload = json.loads(line[6:])
            break
    if payload is None:
        payload = json.loads(raw)
    if "error" in payload:
        raise RuntimeError(json.dumps(payload["error"], ensure_ascii=False))
    result = payload.get("result", {})
    if result.get("isError"):
        raise RuntimeError(result.get("content", [{}])[0].get("text", "tool error"))
    structured = result.get("structuredContent")
    if structured is not None:
        return structured
    text = result.get("content", [{}])[0].get("text", "null")
    try:
        return json.loads(text)
    except Exception:
        return text


def find_entry(ref):
    """按 entry id 或域名/关键词定位 gandb-213 条目。"""
    ref = str(ref)
    try:
        got = call("get", {"id": ref})
        if got.get("id"):
            return got
    except Exception:
        pass
    found = []
    for offset in (0, 200):
        page = call("list", {"taskId": "gandb-213", "limit": 200, "offset": offset})
        found.extend(page.get("entries", []))
    low = ref.lower()
    exact = [e for e in found if str(e.get("title", "")).lower() == low]
    if len(exact) == 1:
        return exact[0]
    match = [e for e in found if low in str(e.get("title", "")).lower()]
    if len(match) == 1:
        return match[0]
    if match:
        raise RuntimeError("域名匹配到多条，请用完整域名或 entry id: " + ", ".join(e["title"] for e in match[:10]))
    raise RuntimeError("未找到条目: " + ref)


def show_schema():
    s = call("schema", {"taskId": "gandb-213"})
    subs = s.get("schema", {}).get("subtasks", [])
    print("taskId: gandb-213  子任务数:", len(subs))
    for i, st in enumerate(subs, 1):
        print(f"  {i}. {st['key']:<22} {st['label']:<20} depends_on={st.get('depends_on', [])}")


def show_list(entry_id):
    r = call("subtask_list", {"entryId": entry_id})
    e = call("get", {"id": entry_id})
    print(f"{entry_id}  {e.get('title','')}  (taskId={r.get('taskId')})")
    for it in r.get("items", []):
        lock = " [LOCK]" if it.get("blockedBy") else ""
        who = it.get("claimedNick") or it.get("claimedBy") or "-"
        print(f"  {it['stepKey']:<22} {it['status']:<6} {it['percent']:>3}%  领取={who}{lock}")
        if it.get("blockedBy"):
            print("      前置未完成: " + ", ".join(it["blockedBy"]))


def show_next(ref):
    e = find_entry(ref)
    items = call("subtask_list", {"entryId": e["id"]}).get("items", [])
    todo = [x for x in items if x["status"] == "todo" and x.get("ready") and not x.get("claimedBy")]
    if not todo:
        print(f"{e['id']} {e.get('title','')}: 没有 ready 且未认领的下一步（可能被阻塞或全部完成）")
        return
    x = todo[0]
    print(json.dumps({
        "entryId": e["id"], "domain": e.get("title"), "stepKey": x["stepKey"],
        "label": x["label"], "status": x["status"], "blockedBy": x.get("blockedBy", []),
    }, ensure_ascii=False))


def main(argv):
    if not argv or argv[0] in ("-h", "--help"):
        print(__doc__)
        print("commands: schema | list <entryId> | next <domain-or-entryId> | claim <entryId> <stepKey> <agent> [nick] | log <entryId> <stepKey> <agent> <percent> <note> | done <entryId> <stepKey> [agent] [note] | unclaim <entryId> <stepKey> [agent]")
        return 0
    cmd, a = argv[0], argv[1:]
    if cmd == "schema":
        show_schema()
    elif cmd == "list" and len(a) >= 1:
        show_list(a[0])
    elif cmd == "next" and len(a) >= 1:
        show_next(a[0])
    elif cmd == "claim" and len(a) >= 3:
        args = {"entryId": a[0], "stepKey": a[1], "agent": a[2]}
        if len(a) > 3:
            args["nick"] = a[3]
        print(json.dumps(call("subtask_claim", args), ensure_ascii=False, indent=2))
    elif cmd == "log" and len(a) >= 5:
        print(json.dumps(call("subtask_log", {
            "entryId": a[0], "stepKey": a[1], "agent": a[2],
            "percent": int(a[3]), "note": " ".join(a[4:]),
        }), ensure_ascii=False, indent=2))
    elif cmd == "done" and len(a) >= 2:
        args = {"entryId": a[0], "stepKey": a[1], "status": "done", "percent": 100}
        if len(a) > 2 and a[2]:
            args["agent"] = a[2]
        if len(a) > 3:
            args["note"] = " ".join(a[3:])
        print(json.dumps(call("subtask_update", args), ensure_ascii=False, indent=2))
    elif cmd == "unclaim" and len(a) >= 2:
        args = {"entryId": a[0], "stepKey": a[1]}
        if len(a) > 2 and a[2]:
            args["agent"] = a[2]
        print(json.dumps(call("subtask_unclaim", args), ensure_ascii=False, indent=2))
    else:
        print("参数错误，见 --help", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception as exc:
        print("ERROR: " + str(exc), file=sys.stderr)
        sys.exit(1)
