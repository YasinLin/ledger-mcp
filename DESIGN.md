# Ledger 任务台账格式设计

## 1. 目标

把「记账」扩展成多 agent 可协作的任务台账：

1. 一个共享事实源，所有 agent 读写同一份数据；
2. 支持领取、进度登记、审批和审计；
3. 不同任务类型有不同字段，但通用字段有统一约定；
4. 人可以看进度看板，agent 可以用 MCP 工具自服务；
5. 本地 stdio 与远程 HTTP 两种接入方式共用同一套逻辑。

## 2. 数据模型

### entries（台账主表）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | TEXT PK | `LE-<时间戳36>-<随机>` |
| title | TEXT | 标题；幂等键之一 |
| category | TEXT | 类目；默认「未分类」 |
| amount | INTEGER | 金额，单位分；工具层暴露元 |
| date | TEXT | `YYYY-MM-DD`；幂等键之一 |
| note | TEXT | 备注 |
| status | TEXT | `draft/confirmed/reconciled/cancelled/archived` |
| version | INTEGER | 乐观锁版本号 |
| task_id | TEXT | 任务类型 id，决定专属 schema |
| created_by / updated_by | TEXT | 操作者 |
| claimed_by | TEXT | 当前领取人；独占 |
| created_at / updated_at | TEXT | ISO8601 |
| extra | TEXT(JSON) | 任务专属字段 |

唯一索引：`lower(title), category, date`。重复创建返回已有记录，避免并发 agent 重复登记。

### audit_events

记录 `create/update/delete/approve/claim/unclaim` 的 before/after JSON、actor、task_id、时间。

### task_schemas

`task_id → schema_json`，由 `set_schema` 注册。

### progress_log

`entry_id, agent, percent, note, created_at, extra`。每次 `log` 追加一条，不覆盖历史；看板展示时间线与平均值。

## 3. 状态机

```text
draft ──confirm──> confirmed ──reconcile──> reconciled ──archive──> archived
  │                   │
  └──cancel───────────┴──cancel──> cancelled
```

- `update` 可做状态流转，但必须符合状态机；
- `approve` 只对 `confirmed` 生效，可 `reconcile` 或 `archive`；
- `cancelled/archived` 为终态。

## 4. 并发与一致性

- SQLite WAL + `busy_timeout=5000`；
- `update` 使用 `version` 做 CAS：客户端传入期望版本，不匹配返回 `CONFLICT`；
- `claim` 是独占锁：同一条目只能一个 agent 持有，重复领取幂等，他人领取返回 `CONFLICT`；
- `unclaim` 可带 `agent` 校验归属；
- 所有写操作写审计，便于冲突追溯。

## 5. 任务字段约定

### 基座字段（全局约定）

| 字段 | 类型 | 约定 |
| --- | --- | --- |
| env | enum | dev / staging / prod |
| priority | enum | low / medium / high / critical |
| due_at | date | ISO8601 时间 |
| deadline | string | YYYY-MM-DD |
| percent | number | 0-100 |
| progress | number | 0-100 |
| owner | string | 责任人 |
| tags | array<string> | 标签 |
| external_id | string | 外部系统 ID |
| url | string | http(s) URL |

### 命名规则

- `extra` 字段名使用 snake_case；
- 禁止重定义保留字段：`id/title/category/amount/date/note/status/version/task_id/claimed_by/created_by/updated_by/created_at/updated_at`；
- 任务专属字段必须在 `task_schemas` 中声明，否则 `lint` 给出 `UNDECLARED` 警告。

### Schema 格式

```json
{
  "desc": "任务描述",
  "fields": {
    "field_name": {
      "type": "string | number | boolean | enum | array | object | date | url | id | ref | money",
      "required": true,
      "enum": ["a", "b"],
      "default": "a",
      "desc": "字段说明",
      "min": 0,
      "max": 100
    }
  },
  "required": ["field_name"]
}
```

支持三层校验：

1. **基座字段**：任何任务都校验；
2. **任务 schema**：`create/update` 强制必填、类型、enum、范围；默认值自动补齐；
3. **lint**：人工/定时检查命名、保留字段、未声明字段、架构自身合法性。

## 6. 看板映射

`/dashboard` 每 5 秒拉取 `/api/dashboard`、`/api/schemas`、`/api/lint`：

- 汇总卡：条目数、金额、已领取数、平均进度、Lint 错误/警告；
- 表格：基础字段 + 当前任务 schema 动态列；
- 进度条：优先用 `progress_log.percent` 平均值，缺失时取最新值；
- 详情：展开时间线，显示 agent、百分比、备注、进度 extra；
- 筛选：任务 + 关键词；关键词覆盖标题、类目、备注、extra。

## 7. 接入方式

| 场景 | 传输 | 配置 |
| --- | --- | --- |
| 宿主机 OpenCode agent | stdio | `opencode mcp add ledger --global -- node /opt/ledger-mcp/dist/index.js` |
| 远程 OpenCode agent | Streamable HTTP | `type=remote, url=.../mcp?token=..., oauth=false, codemode=false` |
| Claude Code | Streamable HTTP | `claude mcp add --transport http ledger <url>` |
| 通用客户端 | HTTP | `{"mcpServers":{"ledger":{"url":"..."}}}` |
| 人看进度 | HTTP | `/dashboard?token=...` |

## 8. 当前限制 / 后续迭代

- Lint 目前检查约定与 schema 合法性，尚未按 `strict/soft/off` 分任务级别强制；
- `pattern` 正则约束尚未实现；
- 看板动态列按当前筛选任务的字段并集渲染，跨任务混合视图列可能较多；
- 鉴权是单 token，不是按 agent 的 RBAC；
- HTTP 模式没有多进程集群；多实例需要共享数据库与外部锁；
- 状态流转为内置规则，暂不支持任务自定义状态机。
