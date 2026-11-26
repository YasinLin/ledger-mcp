# Ledger MCP

一个给所有 agent 共用的台账 MCP：SQLite 单一事实源、CRUD、审计、领取、进度、任务专属字段架构、约定检查、进度看板、HTTP/stdio 双模式。

## v1.1.1 修复（相对 1.1.0）

- 看板新增**状态过滤**（draft/confirmed/reconciled/archived/cancelled）和**时间倒序排序**（默认按更新时间，可切创建时间/台账日期）。
- `/api/dashboard` 默认按 `updated_at` 倒序返回。

## v1.1.0 修复（相对 1.0.0）

- `list` 新增 `status/taskId/claimedBy/createdBy/updatedBy/extraKey+extraValue` 过滤，并改为 **SQL 层 LIMIT/OFFSET**，返回 `{count,offset,limit,entries}`。
- `create` 新增可选 `dedupeKey` 自定义幂等键（优先于 `title+category+date`）。
- `update` 新增 `extraPatch` 服务端合并（值为 `null` 表示删除字段），避免多 agent 覆盖彼此字段。
- 所有 MCP 工具统一返回**纯 JSON 文本** + `structuredContent`，去掉 emoji 前缀；错误统一为 `{code,message}`。
- 工具 `description` 里写明状态机、硬删除/无权限校验等约束；旧行为不变处仍兼容（15 个工具、幂等键默认逻辑、审计表）。

## 已实现能力

- **15 个 MCP 工具**：`create/list/get/update/delete/audit/approve/stats/claim/unclaim/log/progress/set_schema/schema/lint`。
- **多 Agent 协作**：`claim` 独占领取，`unclaim` 释放，`log` 登记进度，`progress` 查询时间线。
- **乐观锁**：`update` 支持 `version`，冲突返回 `CONFLICT`。
- **状态机**：`draft → confirmed → reconciled → archived`，另有 `cancelled`。
- **任务字段架构**：`set_schema` 注册任务专属字段，`create/update` 自动校验，`lint` 检查约定。
- **金额精度**：数据库存整数分，工具/看板暴露元。
- **幂等创建**：`title + category + date` 相同则返回已有记录。
- **审计日志**：所有写操作记录 before/after。
- **双传输**：stdio 给本机 agent，Streamable HTTP 给远程 agent。
- **鉴权**：可选 `LEDGER_AUTH_TOKEN`，支持 `Authorization: Bearer` 或 `?token=`。
- **看板**：`/dashboard` 5 秒自动刷新，显示领取人、进度、任务动态列、Lint。
- **共享页**：`/share` 生成 OpenCode / Claude Code / 通用客户端配置。

## 宿主机快速开始

宿主机路径：`/opt/ledger-mcp`，数据库：`/opt/ledger-mcp/data/ledger.db`。

```sh
cd /opt/ledger-mcp
npm install
npm run build
mkdir -p data

# 1) 注册给宿主机 OpenCode（stdio，推荐）
opencode mcp add ledger --global -- node /opt/ledger-mcp/dist/index.js
opencode mcp list

# 2) 启动 HTTP 供远程 agent / 看板使用
export LEDGER_AUTH_TOKEN=$(openssl rand -hex 32)
echo "$LEDGER_AUTH_TOKEN" > /etc/ledger-mcp.env   # 仅示例，实际请按系统方式保存
LEDGER_TRANSPORT=http LEDGER_HTTP_PORT=3000 LEDGER_AUTH_TOKEN="$LEDGER_AUTH_TOKEN" \
  nohup node /opt/ledger-mcp/dist/index.js > /var/log/ledger-mcp.log 2>&1 &
```

验证：

```sh
wget -qO- http://127.0.0.1:3000/health
wget -qO- "http://127.0.0.1:3000/api/dashboard?token=$LEDGER_AUTH_TOKEN"
```

浏览器打开：

- 看板：`http://<HOST>:3000/dashboard?token=<TOKEN>`
- 共享配置：`http://<HOST>:3000/share?token=<TOKEN>`
- 健康检查：`http://<HOST>:3000/health`（无需 token）

看板默认按更新时间倒序；页面提供状态过滤（全部/各状态）和排序切换（更新时间/创建时间/台账日期）。静态页面默认从 `dist/../web` 读取，可用 `LEDGER_WEB_DIR` 覆盖；下载包路径可用 `LEDGER_ARCHIVE_FILE` 覆盖。

## OpenCode 配置

### 宿主机本地（V2）

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "ledger": {
        "type": "local",
        "command": ["node", "/opt/ledger-mcp/dist/index.js"],
        "pool": true,
      },
    },
  },
}
```

注册后工具名带前缀：`ledger_create`、`ledger_claim`、`ledger_progress` 等。

### 远程 OpenCode（V2）

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "ledger": {
        "type": "remote",
        "url": "https://ledger.example.com/mcp?token=<TOKEN>",
        "oauth": false,
        "codemode": false,
        "pool": true,
      },
    },
  },
}
```

> 远程服务使用 header 鉴权时必须 `oauth: false`；`codemode: false` 保留原生工具名，便于 agent 直接调用。

CLI 快速添加：

```sh
opencode mcp add ledger --global --url 'https://ledger.example.com/mcp?token=<TOKEN>'
opencode mcp list
```

## HTTP 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/mcp` 或任意路径 | MCP Streamable HTTP 入口 |
| GET | `/health` | 健康检查，绕过鉴权 |
| GET | `/dashboard` | 进度看板 HTML |
| GET | `/share` | 共享配置生成器 HTML |
| GET | `/download` | 下载部署包 `ledger-mcp-deploy.tar.gz` |
| GET | `/api/dashboard` | 看板 JSON |
| GET | `/api/schemas` | 任务架构 JSON |
| GET | `/api/lint` | Lint 汇总 JSON |

鉴权开启时，除 `/health` 外均需 `Authorization: Bearer <TOKEN>` 或 `?token=<TOKEN>`。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `LEDGER_TRANSPORT` | `stdio` | `http` 启用 HTTP 模式 |
| `LEDGER_HTTP_PORT` | `3000` | HTTP 监听端口 |
| `LEDGER_DB_PATH` | `/opt/ledger-mcp/data/ledger.db` | SQLite 路径 |
| `LEDGER_AUTH_TOKEN` | 空 | 访问令牌；空表示不鉴权（仅限可信内网） |

## MCP 工具

| 工具 | 关键参数 | 说明 |
| --- | --- | --- |
| `create` | `title, category?, amount?, date?, note?, status?, taskId?, createdBy?, dedupeKey?, extra?` | 创建；幂等键优先 `dedupeKey`，否则 `title+category+date` |
| `list` | `keyword?, category?, startDate?, endDate?, status?, taskId?, claimedBy?("unclaimed"=未领取), createdBy?, updatedBy?, extraKey?+extraValue?, limit?, offset?` | SQL 层分页过滤，返回 `{count,offset,limit,entries}` |
| `get` | `id` | 单条详情 |
| `update` | `id, version?, ..., extra?（整体替换）, extraPatch?（合并，null 删除）` | 更新；`version` 冲突返回 `CONFLICT`；状态机见 DESIGN.md |
| `delete` | `id` | 删除并写审计 |
| `audit` | `entryId?, limit?, offset?` | 审计事件 |
| `approve` | `id, decision? (reconcile\|archive), approver?` | 审批，仅 `confirmed` 可审批 |
| `stats` | `taskId?, actor?, status?` | 统计；`byX`=金额，`countByX`=条数 |
| `claim` | `id? / entryId?, agent` | 独占领取 |
| `unclaim` | `id? / entryId?, agent?` | 释放领取 |
| `log` | `entryId, note, percent?, agent?, extra?` | 进度登记 |
| `progress` | `entryId?, limit?, offset?` | 进度时间线 |
| `set_schema` | `taskId, schema, note?` | 注册任务字段架构 |
| `schema` | `taskId?` | 查看架构 |
| `lint` | `entryId?, taskId?, schemasOnly?` | 约定检查 |

## 多 Agent 工作流示例

```text
PM:      ledger_create  title="登录页改版" taskId="web-redesign" createdBy="pm"
Arch:    ledger_claim   id=LE-xxx agent="architect"
Arch:    ledger_update  id=LE-xxx version=0 status="confirmed" extra={"priority":"high","owner":"architect"}
Arch:    ledger_log     entryId=LE-xxx agent="architect" percent=30 note="接口方案已定"
Dev:     ledger_claim   id=LE-xxx agent="programmer"   // 被占用会返回 CONFLICT
Arch:    ledger_unclaim id=LE-xxx agent="architect"
Dev:     ledger_claim   id=LE-xxx agent="programmer"
Dev:     ledger_log     entryId=LE-xxx agent="programmer" percent=80 note="联调中"
QA:      ledger_update  id=LE-xxx version=2 status="confirmed"  // 状态机校验
PM:      ledger_approve id=LE-xxx decision="reconcile" approver="pm"
```

## 任务字段架构

```json
{
  "taskId": "web-redesign",
  "schema": {
    "desc": "前端改版任务",
    "fields": {
      "priority": { "type": "enum", "enum": ["low", "medium", "high", "critical"], "required": true },
      "owner": { "type": "string", "required": true },
      "due_at": { "type": "date" },
      "env": { "type": "enum", "enum": ["dev", "staging", "prod"], "default": "dev" },
      "acceptance_url": { "type": "string", "format": "url" }
    },
    "required": ["priority", "owner"]
  }
}
```

调用 `set_schema` 后：

- `create/update` 会校验必填、类型、enum、默认值、范围；
- `lint` 会检查 snake_case、保留字段、未声明字段、架构自身合法性；
- `/dashboard` 会为当前任务动态生成列。

## 基座字段约定

`extra` 中的通用字段建议统一使用：

`env`, `priority`, `due_at`, `deadline`, `percent`, `progress`, `owner`, `tags`, `external_id`, `url`。

命名规则：snake_case；不要重定义 `id/title/status/version/task_id/claimed_by/...` 等保留字段。

## 部署与备份

- 部署包：`/opt/ledger-mcp-deploy.tar.gz`，说明见 `deploy/README.md`。
- 数据目录：`/opt/ledger-mcp/data`（SQLite + WAL）。
- 备份：停止服务后复制 `ledger.db`、`ledger.db-wal`、`ledger.db-shm`，或直接 `sqlite3 ledger.db ".backup backup.db"`。
- 生产环境：务必设置 token、启用 HTTPS、限制来源 IP。

## 故障排查

```sh
# 服务日志
tail -f /var/log/ledger-mcp.log

# OpenCode MCP 连接状态
opencode mcp list

# 鉴权测试
wget -S -O- http://127.0.0.1:3000/api/dashboard       # 期望 401
wget -S -O- --header="Authorization: Bearer $LEDGER_AUTH_TOKEN" http://127.0.0.1:3000/api/dashboard
```

注意：不要重新引入启动时的 `DROP TABLE`；不要在 `progress_log` 建表前执行 `ALTER TABLE`。
