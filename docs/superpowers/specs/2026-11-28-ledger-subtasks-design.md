# 台账子任务（entry_subtasks）设计

日期：2026-11-28
状态：已实现（dev，2026-11-28；prod 迁移另行排期）

## intent / 为什么要做

台账要支持的是**通用的「子任务 + 依赖」能力**：任意一个 `taskId` 下，一条 entry 可以拆成若干子任务，子任务之间可以并行或串行依赖，不同 agent 可分别认领。建站流水线只是用来说明这个能力的一个例子，**不是要内置的业务流程**——系统里不会出现任何写死的「数据收集 / 主题建立 / 部署」步骤，也不会预注册该任务的模板。

当前 `entries` 一行只有一个 `status`、一个 `claimed_by`、`extra` 包；`progress_log` 是追加式事件。子任务只能写在备注或日志文字里，没有各自的状态与负责人。由此产生两个具体问题：

1. 看板无法表达「不同 agent 认领不同子任务」的并行协作；
2. 表格进度来自 `AVG(progress_log.percent)`，历史日志永久拉偏当前进度，且无法纠正。

目标：让子任务成为可独立认领、有独立状态和进度、但归属于同一父 entry 的一等实体；父条目总进度从子任务当前状态推导，不再由日志平均值决定。**能力通用，模板由每个 `taskId` 自己注册，系统零内置步骤。**

## 目标 / 非目标 / 反目标

**目标**

- 子任务有 `step_key / label / status / claimed_by / claimed_nick / percent / extra`。
- 子任务之间可有依赖：部分步骤并行，部分必须等前置步骤完成。
- 不同 agent 可以并行认领同一父条目的不同子任务。
- 每个子任务保留自己的追加式日志（写入 `progress_log`，带 `step_key` 标签）。
- 父条目总进度 = 子任务当前进度的汇总，日志仅作审计明细。
- Agent 能在不知道内部表结构的情况下，通过现有工具发现并遵守子任务格式。
- 看板能按父条目展示子任务状态条与认领人。

**非目标**

- 不做依赖自动流转：依赖只用于「就绪 / 阻塞」提示，不自动把步骤改成 `done`，也不自动认领。
- 不改内置状态机（`draft→confirmed→reconciled→archived`），子任务用自己的轻量状态。
- 不做子任务的强认领 enforcement（沿用现有软约束：提醒 + 警告）。
- 不做每个 `taskId` 一张物理表。
- 不改 prod 数据；dev 先实现验证，prod 单独排期。

**反目标（做了就算失败）**

- 把子任务变成 `entries` 里的独立行，撑爆父条目默认列表。
- 让 `progress_log` 可编辑/删除——日志必须保持追加式审计。
- 用一坨 `extra.subtasks` JSON 代替一等实体，导致无法筛选/认领/校验。
- 内置或预注册任何具体业务的任务模板（建站流水线只是例子，不落库、不注册）。

## 约束（来自现有项目）

- 仓库 `tools/ledger-mcp`；`dist/` 纳入 git，前端是 Vue 单文件无构建。
- 现有工具：`claim` / `unclaim` / `log` / `progress` / `schema` / `set_schema` / `lint` 等（MCP 侧带 `ledger_` 前缀）。
- `claim.agent` 必须是会话 ID（`ses_...`），`nick` 可选；这条规则同样适用于子任务认领。
- `extra` 字段必须 snake_case；保留字段规则不变。
- `task_schemas` 已按 `taskId` 存字段架构，`schema({taskId})` 已存在——复用它承载子任务模板，不另建模板表。
- dev/prod 分离：dev 库是快照，prod 仍在旧代码；改动只在 dev。
- 单测入口 `scripts/test-all.mjs`（stdio + HTTP 两条链路）。

## 方案（已选 B）

### A. 子任务作为独立 `entries` 行（`parent_id`）

子任务是普通台账行，复用现有 claim/log/update。

- 优点：零新工具。
- 缺点：父条目列表会被子任务淹没；需另外做父行聚合与子任务隐藏；幂等键 `title+category+date` 要另起一套。
- 结论：否决，牺牲了「一行 = 一个父条目」这个现有列表/看板/脚本共同依赖的约定。

### B. 独立 `entry_subtasks` 表 + 专用工具（选中）

父 entry 行保持一行；新增子任务表与 5 个工具；步骤模板挂到现有 `task_schemas`。

- 优点：列表干净；认领人/状态是一等字段可筛选可聚合；总进度由子任务状态直接算出，顺带修复日志平均值问题；步骤由各 `taskId` 自定义。
- 缺点：新表 + 新工具 + 看板改造，改动量中等。
- 结论：选中。

### C. `extra.subtasks` JSON + 日志打标签

- 优点：零结构改动。
- 缺点：无法独立认领/查询/筛选，JSON 膨胀后最难维护。
- 结论：否决。

## 数据模型（方案 B 的具体设计）

### `entry_subtasks` 表

```sql
CREATE TABLE IF NOT EXISTS entry_subtasks (
  entry_id     TEXT NOT NULL,
  step_key     TEXT NOT NULL,          -- 来自该 taskId 自己注册的 schema.subtasks[].key
  task_id      TEXT NOT NULL,          -- 从父 entry 冗余，便于按任务隔离查询
  label        TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'todo',  -- todo | doing | done（blocked 为派生，不落库）
  claimed_by   TEXT,                   -- ses_...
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
```

- **任务隔离口径（我的决定）**：一张表 + `task_id` 列 + 组合主键 + 所有查询强制带 `task_id` 范围。不做物理分表——那会让建表、迁移、备份、查询全变成运维灾难。若以后确实需要物理隔离，再加按 `taskId` 的视图即可。这一条你可以否决。
- `progress_log` 不拆表：`subtask_log` 写入时把 `step_key` 放进 `extra`，日志继续是全局追加式审计流。

### 步骤模板放在 `task_schemas.schema_json`

沿用现有 `fields`，新增顶层 `subtasks` 数组。**系统不内置任何步骤；每个 `taskId` 通过 `set_schema` 自己注册自己的子任务结构和依赖。** 结构如下（合成示例键名，仅示意格式）：

```json
{
  "desc": "任务说明",
  "fields": { "...": "..." },
  "subtasks": [
    { "key": "step_a", "label": "步骤 A（中文显示名）", "desc": "步骤说明", "depends_on": [], "required": true },
    { "key": "step_b", "label": "步骤 B", "desc": "可与 A 并行", "depends_on": [], "required": true },
    { "key": "step_c", "label": "步骤 C", "desc": "等 A 和 B 都完成", "depends_on": ["step_a", "step_b"], "required": true }
  ]
}
```

- 模板是唯一结构来源（single source of truth）；父 entry 只在 `entry_subtasks` 里存自己的状态/认领/进度，不复制整份模板。
- **不预置任何真实任务的模板**：系统零内置步骤；README 与测试用合成示例（step_a / step_b / step_c）说明格式。用户需要时自己用 `set_schema` 为自己的 `taskId` 注册子任务和依赖图。

## 依赖（通用 DAG）

依赖由每个 `taskId` 在模板里用 `depends_on` 声明：空数组 = 可立即开始；列出若干 key = 等这些前置都 `done` 才就绪。系统只提供 DAG 判定能力，不绑定任何具体业务步骤。

示意（仅说明 `depends_on` 如何表达并行/串行，不是要内置的步骤）：

```
step_a
   ↓
step_b ┐
step_c ├─ 三者并行（都只依赖 step_a）
step_d ┘
   ↓
step_e（依赖 b/c/d 全部 done）
```

- **依赖只放在模板里**：`depends_on` 是 `schema.subtasks[]` 的一部分，`entry_subtasks` 不复制依赖字段，避免两处不一致。
- **就绪判定**：某步骤的所有 `depends_on` 步骤都为 `done` 才算「就绪」。`subtask_list` 对每步返回 `ready: boolean` 和 `blockedBy: string[]`（未完成前置的 label 列表）。
- **软约束（已确认）**：`subtask_claim` / `subtask_update(done)` 遇到未满足依赖时**返回警告但仍允许操作**，并在返回值 `blockedBy` 里列出未完成前置；看板据此显示锁标记（`blocked` 是派生视图，不落库）。不做硬拦截。
- **不自动流转**：前置完成后不会自动把后续步骤改成 `doing`，也不会自动认领——避免和人工分工打架。
- **lint 校验**：`depends_on` 引用的 key 必须存在、不允许自依赖、不允许环。环检测在 `lint({schemasOnly:true})` 里做。

## Agent 怎么「建」结构（本次核心问题）

**前提**：数据结构是 agent 建立的，系统零内置步骤。所以重点不是「给它看一个结构」，而是给出明确的注册契约，让 agent 知道自己该怎么建。

### 唯一建结构入口：`set_schema`

每个 `taskId` 自己注册模板；不注册就没有子任务（不塞默认模板）。契约：

```js
ledger_set_schema({
  taskId: "my-research",
  schema: {
    desc: "我的研究任务",
    fields: { source_title: { label: "来源标题", desc: "原始资料标题" } },
    subtasks: [
      { key: "collect", label: "资料收集", desc: "汇总材料", depends_on: [], required: true },
      { key: "draft",   label: "初稿撰写", desc: "写出初稿", depends_on: ["collect"], required: true },
      { key: "review",  label: "交叉复核", desc: "独立复核", depends_on: ["collect"], required: true },
      { key: "final",   label: "定稿归档", desc: "合并归档", depends_on: ["draft", "review"], required: true }
    ]
  }
})
```

- `key` 由 agent 自己定义（snake_case），`label` 是中文显示名，`depends_on` 引用其它 key，空数组 = 并行起点。
- 模板是唯一结构来源：`entry_subtasks` 只存每个站点自己的状态/认领/进度，不复制依赖。
- 建站流水线（7 步）只是 README 里的示例一，**不预注册、不内置**；其它任务可建完全不同的结构与依赖图。

### 工具描述里就写清格式（agent 读定义即知道）

在 `subtask_claim` / `subtask_update` / `subtask_log` 的 description 明写：

> stepKey 必须先通过 `schema({taskId})` 获取；`schema.subtasks[].key` 是唯一合法值，不要自创。`subtask_list` 会按模板自动物化子任务。

### 注册后怎么让 agent 知道（发现顺序）

按以下顺序保证 agent 不需要猜：

1. **工具描述即说明**：`subtask_claim` / `subtask_update` / `subtask_log` 的 description 明写「`stepKey` 必须先通过 `schema({taskId})` 获取，`schema.subtasks[].key` 是唯一合法值，不要自创」。`claim`/`log` 的现有描述也补一句子任务入口指引。
2. **`schema({taskId})` 返回模板**：在现有响应里增加 `subtasks` 数组（含 key/label/desc/required/depends_on）。agent 开工前调一次即可拿到完整结构。
3. **`subtask_list({entryId})` 返回父条目实际状态并自动物化**：如果父条目还没有子任务行，按模板幂等生成（已存在的跳过），然后返回 `stepKey/label/status/claimedBy/claimedNick/percent/ready/blockedBy`。这样 agent 不需要单独执行「初始化」步骤。
4. **错误即教学**：`subtask_claim/update/log` 收到非法 `stepKey` 时返回 `INVALID_STEP`，错误信息里附合法 key 列表与 `schema({taskId})` 提示。错了立刻知道对的值是什么。
5. **`subtask_next` 式导航**：作为 `subtask_list` 的筛选参数实现（如 `ready` / `claimedBy`），一次返回「未认领 / 你已认领 / 被阻断」的子任务，减少 agent 自己拼条件；不额外增加工具数量。
6. **lint 校验模板**：`lint({schemasOnly:true})` 检查 `subtasks` 的 key 唯一、snake_case、`depends_on` 引用的 key 存在、无自依赖、无环，`required` 为布尔。
7. **README 写标准流程**：`set_schema（建结构）→ schema（读结构）→ subtask_list（物化）→ subtask_claim → subtask_log → subtask_update(status)`，附一个完整的中文注册示例与 log 示例。

### 依赖信息展示分层（避免依赖图混进列表）

- **台账列表页**：不显示依赖图。列表只有父条目、子任务状态条、🔒 锁标记；展开行才看到 `blockedBy` 文字。
- **Agent 视角**：必须从 `schema({taskId}).subtasks[].depends_on` 读到依赖——这是它建结构与排程的依据。
- **人视角**：依赖放在「任务字段架构 / 模板查看」里由 `set_schema` 的 JSON 直接呈现，不额外画 DAG，不进列表。

## 工具契约（新增 5 个）

| 工具 | 入参 | 行为 |
|---|---|---|
| `subtask_list` | `entryId?` / `taskId?` / `status?` / `claimedBy?` / `ready?` | 按 `taskId` 范围查询；传 `entryId` 且无行时按模板幂等物化；返回子任务数组，每项含 `ready` / `blockedBy` + 模板来源提示 |
| `subtask_claim` | `entryId, stepKey, agent(ses_...), nick?` | 幂等，同 agent 可更新 nick；冲突返回 `CONFLICT`；依赖未满足时返回警告（不拦截）；写审计 |
| `subtask_update` | `entryId, stepKey, status? / percent? / extra?`, `version?` | 版本冲突校验；置 `done` 时依赖未满足返回警告；`extra` 走 snake_case 校验；可选 `note` 写审计 |
| `subtask_log` | `entryId, stepKey, note`, `percent?`, `agent?` | 写 `progress_log`（`extra.step_key`）；带 `percent` 时同步更新子任务 `percent` 并在 100% 时置 `done`；返回进度快照 |
| `subtask_unclaim` | `entryId, stepKey`, `agent?` | 解除子任务认领；传 `agent` 时校验 `ses_...` 归属，写审计 |

落库状态枚举：`todo | doing | done`；`blocked` 为派生视图；`percent` 0–100。`subtask_claim` 不改状态（保留 agent 显式控制），但返回提醒文案与 `ready/blockedBy`。

## 进度与看板

- **父条目总进度**：`/api/dashboard` 里每个 entry 增加 `subtaskTotal` / `subtaskDone` / `subtaskProgress`（= 该条目所有子任务 `percent` 的平均，四舍五入）；`progressAvg` 改为取自 `subtaskProgress`，不再用 `AVG(progress_log.percent)`。
- **表格**：标题旁已有状态 badge；新增一行按模板顺序显示的子任务条，例：`步骤A✓ 步骤B60% 步骤C🔒`，点击展开看认领人；未就绪步骤显示锁标记并在 title 里列出前置步骤。模板注册顺序即显示顺序；`depends_on` 只影响就绪判定，不自动改变显示顺序。
- **进度详情抽屉**：继续显示完整 `progress_log` 历史（含 `step_key` 标签），保留审计能力。
- **模板结构不入台账列表**：`schema.subtasks` 的 JSON 放在「任务字段架构 / 模板查看」标签下（与 `set_schema` 注册说明同处），不放进台账列表页；列表页只保留状态与锁标记。
- **筛选**：支持按子任务状态/认领人筛选父条目（按之前决定留在 Vue 前端做）。

## 兼容与迁移

- 新表用 `CREATE TABLE IF NOT EXISTS`，启动即建，无需数据迁移；旧父条目首次 `subtask_list` 时按「父级推断」规则物化（见「builder check 后补充的实现口径」第 1–3 条）。
- `progress_log` 表结构不变，只多一种 `extra.step_key` 约定。
- `progressAvg` 语义变化（日志平均 → 子任务当前平均），这是有意的行为变更，需在 README 与 CHANGELOG 写明。
- dev 先实现和回归；prod 仍是旧代码，单独排期部署与数据校验。

## 工作规模

这是一个**中等偏大的项目**：一张新表、5 个 MCP 工具、schema 扩展、dashboard 子任务展示与筛选、`test-all.mjs` 回归、README 文档。预计需要分几步实现，先落数据层与工具，再落看板。

## 留给实现者的决定

- 具体 API 路径与错误码命名（遵循现有风格即可）。
- `subtask_list` 自动物化是放在读时还是独立 `subtask_init`——设计稿选读时自动物化，实现者若发现并发问题可加幂等写锁。
- 前端子任务条的视觉细节与折叠方式（沿用现有 CSS token 与 Vue 单文件结构）。
- 测试用例的具体条目与断言（覆盖并行认领、非法 stepKey、进度汇总、日志带 step_key、依赖软警告）。

## builder check 后补充的实现口径（我的决定，可推翻）

### 第二轮审阅（依赖 + 存量推断）后的修正

1. **终态判定**：父 entry 的 `status ∈ {confirmed, reconciled, archived}` 视为完成，其所有子任务种成 `done/100%`。不依赖任何任务专有字段（如 `build_state` / `deploy_state`）——那是某个 taskId 的 extra，不是通用能力的一部分。
2. **不解析历史日志**：存量日志大多没有 `extra.step_key`（dev 库 95/127 条为空），不写 note 解析器；非终态父行一律 `todo/0%`。
3. **推断粒度是父级整体**：只按父 entry 状态给全部子任务统一种子值，不推断「哪一步先完成」——通用能力不知道某个 taskId 的步骤语义，绝不写死键名。
4. **`blocked` 只派生不落库**：`entry_subtasks.status` 只能是 `todo | doing | done`；「阻塞」由 `subtask_list` 根据 `ready` 实时算出并作为 `blockedBy` 返回，看板据此显示锁标记。去掉持久化 `blocked`，否则前置完成后没人清它，会永久卡住。
5. **状态与百分比的同步规则**：`status=done` 强制 `percent=100`；`status=todo` 重置 `percent=0`；`status=doing` 保留原 `percent`。`subtask_log` 带 `percent=100` 时也置 `done`。这样进度平均值不会和状态打架。

审阅者提出的其余问题，我按现有约定做了如下决定，写在这里供你核对：

1. **补第 5 个工具 `subtask_unclaim({entryId, stepKey, agent?})`**：claim 没有 TTL，agent 崩了会永久占住步骤；必须有释放入口，行为对齐现有 `unclaim`（带 session ID 归属校验）。工具数从 4 变 5。
2. **只给有 `subtasks` 模板的 taskId 生成子任务**：没有注册 schema 的 taskId，`subtask_list` 返回空数组 + 提示「该任务未注册 subtasks 模板」，不塞内置默认模板。
3. **看板只读不物化**：`/api/dashboard` 是 GET，不在读路径写库。没有子任务行的父条目，进度继续沿用现有日志平均作为兜底；一旦该条目有子任务行，进度改由子任务决定。
4. **父级动作不级联**：父 entry 的 `claim/approve/log` 与子任务互不联动；`reconcile` 不要求所有步骤 done。保持现有「软约束」风格。
5. **模板变更不回写历史行**：`set_schema` 改 `subtasks` 后，新增 key 在下次 `subtask_list` 时物化；删除/改名的旧 key 不影响已有行，也不计入总进度（只统计模板中仍存在的 key）。
6. **筛选留在前端**：看板 API 把子任务随 entry 一起返回，Vue 端按「至少有一步匹配」筛选父条目，不加后端筛选参数，避免 API 与前端双改。

## 字段中文显示名（新增需求）

问题：看板「字段详情」目前直接显示 `extra` 里的 snake_case 字段名（`source_title` / `build_state` / `deploy_state`…），不好看。

方案（在方案 B 范围内一起做）：

- `task_schemas` 的字段 spec 增加可选 `label`（中文显示名）；`set_schema` 的 `TaskSchemaSchema` 放宽接收该键，`lint` 不把它当未知字段。
- 看板详情格渲染优先级：`schema.fields[key].label` → 内置 `BASE_LABELS[key]` → 原始 key。`desc` 继续作为 `title` 提示（鼠标悬停看说明）。
- 内置常用字段中文名表放在 `web/dashboard.html`，覆盖：`seq` 序号、`country` 国家、`brand` 品牌、`domain` 域名、`source_title` 来源标题、`suggested_category` 建议分类、`score` 得分、`judgment` 判定依据、`blog_id` 站点 ID、`theme` 主题、`build_state` 建站状态、`round_no` 轮次、`evidence_path` 证据路径、`deploy_state` 部署状态，以及 `task_id` 任务、`created_at` 创建时间、`updated_at` 更新时间、`claimed_by` 领取人。
- 子任务模板的 `label` 本身已是中文，看板直接显示；`step_key` 作为 `title` 提示保留。
- 这是显示层改动：不改字段名、不改存储、不改 MCP 工具的入参口径（仍用 snake_case key），避免破坏现有数据与脚本。

## 你已确认的点（2026-11-28）

1. **任务隔离**：一张 `entry_subtasks` 表 + `task_id` 列，不做物理分表。✅
2. **进度口径**：父条目总进度 = 所有子任务 `percent` 的平均。✅
3. **存量条目**：允许从父级状态推断初始子任务值（终态全 `done/100%`，非终态全 `todo/0%`；不解析旧日志、不推断具体步骤）。✅
4. **依赖关系**：通用 `depends_on` DAG，软约束（未就绪可操作，只警告 + 看板锁标记）。✅
5. **方向修正**：建站流水线只是举例；系统不内置步骤、不预注册该任务模板，也不拟合任何历史流程。✅
6. **字段中文显示名**：按上面方案做。✅

## 待你确认

文档还在你复核中；**尚未动任何代码**。确认无误后我再写实施计划并开工。
