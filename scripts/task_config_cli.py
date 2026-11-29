#!/usr/bin/env python3
"""任务配置 CLI：当前会话 MCP 工具目录只有 15 个、看不到 task_config_get 时，
走 dev HTTP MCP 端点（跑的是新代码，24 工具）调用 task_config_get 读取配置。

所有读取都经 MCP tools/call，不直接读 SQLite。

用法：
  python task_config_cli.py                       # 列出所有任务配置
  python task_config_cli.py gandb-213             # 查单个任务
  python task_config_cli.py gandb-213 ref_site    # 只取某个键

环境变量：LEDGER_MCP_URL / LEDGER_AUTH_TOKEN（默认 dev 的 3001 + dev-token）
"""
import json
import sys

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except AttributeError:
    pass

from subtask_cli import call  # 复用同一 HTTP MCP 客户端（URL/token/鉴权一致）


def main():
    args = sys.argv[1:]
    if len(args) > 2:
        print("usage: task_config_cli.py [taskId [key]]", file=sys.stderr)
        sys.exit(2)

    if not args:
        result = call("task_config_get", {})
    elif len(args) == 1:
        result = call("task_config_get", {"taskId": args[0]})
    else:
        task_id, key = args
        result = call("task_config_get", {"taskId": task_id})
        # 兼容返回数组 / 单对象 / {config:...} 几种形态
        cfg = {}
        if isinstance(result, list):
            for item in result:
                if isinstance(item, dict) and item.get("taskId") == task_id:
                    cfg = item.get("config") or {}
                    break
        elif isinstance(result, dict):
            cfg = result.get("config") or result
        result = {
            "taskId": task_id,
            "key": key,
            "value": cfg.get(key),
            "found": key in cfg,
        }

    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
