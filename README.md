# Ledger MCP

一个给所有 agent 共用的台账 MCP：SQLite 单一事实源、CRUD、审计、领取、进度、任务专属字段架构、约定检查、进度看板、HTTP/stdio 双模式。

## v1.1.2（开发中）

- **通用子任务 + 依赖 + 任务数据设置**（24 个工具，原 15 个）：新增 `subtask_list / subtask_claim / subtask_update / subtask_log / subtask_unclaim / subtask_insert` + `task_config_get / task_config_set / task_config_delete`。父条目仍是一行，子任务独立认领/状态/进度；**系统零内置步骤**，模板由每个 `taskId` 通过 `set_schema` 注册；任务级 key-value 配置只记录/展示、不影响流程。**仅 dev 验证，prod 迁移另行排期**，详见下方「子任务 + 依赖」章节。
- **父进度口径变更**：有子任务行时父进度 = 子任务 percent 平均；无子任务行才兼容旧的 `AVG(progress_log.percent)`。`progress_log` 仍追加，子任务日志带 `extra.step_key`。
- `claim`/`unclaim` 的 `agent` 强制为会话 ID（`ses_...`）；`claim` 支持可选 `nick` 昵称，`entries` 新增 `claimed_nick`，`list/get/dashboard` 返回 `claimedNick`。
- `set_schema` 字段支持可选 `display`：`text/progress/link/image/badge/tags/json/code/datetime/date/boolean`，dashboard 按 display/type 自动渲染进度条、链接、图片、徽标、标签、JSON 等；字段另支持 `label` 中文显示名（优先于内置映射）。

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

- **24 个 MCP 工具**：`create/list/get/update/delete/audit/approve/stats/claim/unclaim/log/progress/set_schema/schema/lint` + 6 个 `subtask_*` + 3 个 `task_config_*`。
- **多 Agent 协作**：`claim` 独占领取（`agent` 必须是会话 ID `ses_...`，可选 `nick` 昵称），`unclaim` 释放（可校验归属），`log` 登记进度，`progress` 查询时间线。
- **子任务 + 依赖**：一条父 entry 拆成多个可独立认领的子任务，模板由 `set_schema` 注册、`depends_on` 表达软依赖；父进度从子任务当前状态汇总（零内置步骤，建站流水线只是示例）。
- **乐观锁**：`update` 支持 `version`，冲突返回 `CONFLICT`。
- **状态机**：`draft → confirmed → reconciled → archived`，另有 `cancelled`。
- **任务字段架构**：`set_schema` 注册任务专属字段，`create/update` 自动校验，`lint` 检查约定。字段支持 `type/required/enum/default/desc/display`，`display` 控制 dashboard 渲染（progress/link/image/badge/tags/json/code/datetime/date/boolean）。
- **金额精度**：数据库存整数分，工具/看板暴露元。
- **幂等创建**：`title + category + date` 相同则返回已有记录。
- **审计日志**：所有写操作记录 before/after。
- **双传输**：stdio 给本机 agent，Streamable HTTP 给远程 agent。
- **鉴权**：可选 `LEDGER_AUTH_TOKEN`，支持 `Authorization: Bearer` 或 `?token=`。
- **看板**：`/dashboard` 5 秒自动刷新，显示领取人、进度、任务动态列、Lint；子任务以状态条 + 🔒 展示，展开行有只读详情，支持按子任务状态/认领人/阻塞过滤。
- **共享页**：`/share` 生成 OpenCode / Claude Code / 通用客户端配置。

## 关键工具说明

### claim / unclaim

- `claim({id, agent, nick?})`：`agent` 必须是会话 ID（`ses_...`），`nick` 可选，仅用于 dashboard 展示。已被他人领取返回 `CONFLICT`；同一 agent 重复领取幂等，可更新 nick。
- `unclaim({id, agent?})`：清空 `claimed_by/claimed_nick`；传 `agent` 时必须是会话 ID 且必须匹配当前领取人。

### log / progress

- `log({entryId, note, percent?, agent?, extra?})`：登记进度记录。`percent` 0-100，`agent` 可填会话 ID 或约定名。
- `progress({entryId?, limit?, offset?})`：按时间倒序查询进度。

### set_schema display

字段定义示例：

```json
{
  "fields": {
    "progress": { "type": "number", "display": "progress" },
    "doc_url": { "type": "url", "display": "link" },
    "labels": { "type": "array", "display": "tags" },
    "meta": { "type": "object", "display": "json" }
  }
}
```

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
| `set_schema` | `taskId, schema（含 subtasks?）, note?` | 注册任务字段架构 / 子任务模板（唯一建结构入口） |
| `schema` | `taskId?` | 查看架构（含 `subtasks[]`，stepKey 唯一来源） |
| `lint` | `entryId?, taskId?, schemasOnly?` | 约定检查（含子任务 key/依赖/环） |
| `subtask_list` | `entryId? / taskId?, status?, claimedBy?, ready?` | 列出子任务；传 entryId 时按模板幂等物化 |
| `subtask_claim` | `entryId, stepKey, agent (ses_...), nick?` | 独占认领一个子任务；依赖未满足只警告 |
| `subtask_update` | `entryId, stepKey, status?, percent?, extra?, version?, note?, agent?` | 更新子任务状态/进度/字段；`version` 乐观锁 |
| `subtask_log` | `entryId, stepKey, note, percent?, agent?` | 子任务进度登记（追加 `progress_log`，带 `extra.step_key`） |
| `subtask_unclaim` | `entryId, stepKey, agent?` | 释放子任务认领；传 agent 时校验归属 |
| `subtask_insert` | `taskId, afterKey, key, label, desc?, required?, depends_on?, backfill?` | 在现有步骤之间插入一步并顺延依赖；回填该任务全部条目（只新增不覆盖） |
| `task_config_get` | `taskId?` | 查看任务级 key-value 配置（只记录/展示，不影响流程） |
| `task_config_set` | `taskId, key?, value?, config?, agent?` | 写单个键（任意 JSON 值）或整体替换 config；agent 记入 updated_by |
| `task_config_delete` | `taskId, key, agent?` | 删除单个键，不存在时幂等返回；agent 记入 updated_by |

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

## 子任务 + 依赖（通用能力）

一条父 `entries` 行仍然只是一行；子任务存在独立的 `entry_subtasks` 表（组合主键 `(entry_id, step_key)`），可以各自认领、推进、写日志。**系统零内置步骤**：下面示例里的 `collect/draft/review/final` 是合成示例，建站流水线也只是示例——系统里没有预注册任何任务的子任务模板，不 `set_schema` 就没有子任务。

### 1. 建结构（唯一的建结构入口：`set_schema`）

```json
{
  "taskId": "subtask-demo",
  "schema": {
    "desc": "合成示例：四步、带软依赖",
    "fields": { "note_ref": { "type": "string", "label": "备注引用" } },
    "subtasks": [
      { "key": "collect", "label": "收集", "desc": "并行起点", "depends_on": [], "required": true },
      { "key": "draft",   "label": "初稿", "desc": "等收集",   "depends_on": ["collect"], "required": true },
      { "key": "review",  "label": "复核", "desc": "与初稿并行", "depends_on": ["collect"], "required": true },
      { "key": "final",   "label": "定稿", "desc": "等前两步", "depends_on": ["draft", "review"], "required": true }
    ]
  }
}
```

- `key` 必须 snake_case 且唯一；`label` 是中文显示名；`depends_on` 引用别的 key，`[]` = 并行起点；`required` 仅记录用途。
- 模板注册顺序就是看板显示顺序。`set_schema` 只做 shape 校验（重复 key 直接 `INVALID_SCHEMA`）；引用不存在 / 自依赖 / 环由 `lint({schemasOnly:true})` 报 `SUBTASK_DEP` / `SUBTASK_SELF` / `SUBTASK_CYCLE`，不阻止注册。
- **模板变更不回写历史子任务行**：删除或改名的 key 不计入父进度（历史 `progress_log` 仍完整保留）。

### 2. Agent 的发现顺序（不用问人、不用猜 key）

1. **工具 description**：`claim` / `log` / `subtask_claim` / `subtask_update` / `subtask_log` 都写明 stepKey 来自 `schema({taskId}).subtasks[].key`。
2. **`schema({taskId})`**：返回整个模板（`subtasks[]` 含 `depends_on`），这是 stepKey 的唯一合法来源。
3. **`subtask_list({entryId})`**：按模板**幂等自动物化**子任务行并返回；新父条目按父状态推断（终态 `confirmed/reconciled/archived` → 全部 `done/100`；其余 → 全部 `todo/0`），不解析旧日志、不读任务专有字段。
4. **`INVALID_STEP` 错误教学**：传了模板里没有的 key（如 `write`）时，错误文本会列出合法 key 列表并提示先调 `schema({taskId})`。
5. **`lint({schemasOnly:true})`**：检查模板自身的命名/引用/环。

### 3. 六个工具与规则

| 工具 | 作用 |
|---|---|
| `subtask_list` | 列子任务（传 `entryId` 会物化；传 `taskId` 只读已有行）；支持 `status` / `claimedBy`（`unclaimed`）/ `ready` 过滤 |
| `subtask_claim` | 独占认领；`agent` 必须 `ses_...`，`nick` 可选；同 agent 幂等、他人占用 `CONFLICT`；**不改 status** |
| `subtask_update` | `status` 只允许 `todo\|doing\|done`；`version` 乐观锁；`extra` 必须 snake_case 且非保留字段 |
| `subtask_log` | 追加一条 `progress_log`（`extra.step_key` = 当前 step）；带 `percent` 时同步子任务进度 |
| `subtask_unclaim` | 清空认领；传 `agent` 时校验归属 |
| `subtask_insert` | 在 `afterKey` 之后插入一步：新步骤继承原后继的 `depends_on`，原后继对 `afterKey` 的依赖改为新 key（顺序变成 `afterKey → 新步骤 → 原后继`）；更新模板并按模板幂等回填该任务全部条目，`backfill:false` 可关闭。**只新增不覆盖已有进度/认领** |

状态/百分比规则：

- `done` → `percent=100`；`todo` → `percent=0`；`doing` 保留原 percent。显式 `percent=100` 一律 `done`。
- **可延后步骤**：模板里 `required:false` 的步骤可以延后处理，用 `subtask_update({status:"skipped"})` 标记；必做项（`required:true`）标 skipped 会返回 `NOT_OPTIONAL`。`skipped` → `percent=0`，**不算完成**（`subtaskDone` 不含它），父进度按 0% 计入——这些步骤最终仍要做，只是延后。
- **延后不阻塞**：`blockedBy` 计算会忽略 `required:false` 的未完成前置（不管是 todo 还是 skipped），所以延后可选步骤不会卡住后继；只有 `done` 的前置算已满足。
- `subtask_log({percent})` 会把 `todo` 自动推到 `doing`，再到 100 自动 `done`。
- **依赖是软约束**：未满足前置仍可认领/推进，只返回 `warnings` + `blockedBy`，不硬拦截、不自动流转（不会替你把后继标成 `done`）。
- **父级 `claim` / `approve` / `log` 不级联**到子任务；子任务各自独立。

示例（两个 agent 并行）：

```text
A: ledger_subtask_claim  entryId=LE-xxx stepKey="draft"  agent="ses_a" nick="甲"
B: ledger_subtask_claim  entryId=LE-xxx stepKey="review" agent="ses_b" nick="乙"   // 并行，互不冲突
A: ledger_subtask_log    entryId=LE-xxx stepKey="draft"  agent="ses_a" percent=60 note="初稿写到一半"
A: ledger_subtask_log    entryId=LE-xxx stepKey="draft"  agent="ses_a" percent=100 note="初稿完成"
B: ledger_subtask_claim  entryId=LE-xxx stepKey="final"  agent="ses_b"            // 可认领，但 warning 提示前置未完
A: ledger_subtask_unclaim entryId=LE-xxx stepKey="draft" agent="ses_a"
```

### 4. 行为变更（要看）

- **父进度口径**：有子任务行 → 子任务 percent 平均；无子任务行 → 兼容旧的日志平均。看板 GET 路径只读、不物化子任务。
- **`progress_log` 仍是追加式审计明细**，不再决定有子任务的条目进度；子任务日志多带一个 `extra.step_key` 标签。
- **字段中文显示名**：渲染优先级 `schema.fields[key].label` → 内置 `BASE_LABELS[key]` → 原始 key；`desc` 作 tooltip。
- **看板**：列表只显示子任务状态条 + 🔒，**不显示依赖图、不显示模板 JSON**；展开行是只读详情（认领/推进仍走 MCP 工具）。筛选区新增「子任务」下拉（全部 / todo / doing / done / mine / blocked），`mine` 需填会话 ID（localStorage 持久化）。
- **dev / prod 边界**：本次仅在 dev 副本验证（`tools/ledger-mcp`，看板 3001），**prod `C:\Users\Administrator\ledger-mcp` 未改动**；prod 迁移单独排期。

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
