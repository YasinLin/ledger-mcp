# Implementation Plan: 通用子任务 + 依赖（entry_subtasks）

日期：2026-11-28
规格：`docs/superpowers/specs/2026-11-28-ledger-subtasks-design.md`（已批准）
仓库：`D:\projects\g-and-b\tools\ledger-mcp`（**dev 副本**，prod `C:\Users\Administrator\ledger-mcp` 全程不动）

---

## 背景（给没看过代码的人）

`tools/ledger-mcp` 是一个 TypeScript + better-sqlite3 的 MCP server，`src/index.ts` 单文件包含：建表/迁移、helpers、`registerTools()`（目前 15 个工具）、`dashboardData()`、HTTP 静态服务。`web/dashboard.html` 是无构建的 Vue 3 单文件页面，通过 `/api/dashboard`、`/api/schemas`、`/api/lint` 取数。`dist/index.js` 由 `npm run build`（tsc）生成并纳入 git。`scripts/test-all.mjs` 起两个临时 DB，分别跑 stdio MCP 与 HTTP 两条链路。

现状问题：一个 `entries` 行只有一个 `status` / `claimed_by`，`progress_log` 只追加；看板进度是 `AVG(progress_log.percent)`，历史日志会永久拉偏进度。

本次要让子任务成为一等实体（独立认领/状态/进度），但**系统零内置步骤**：模板由每个 `taskId` 通过现有 `set_schema` 自己注册，依赖用 `depends_on` 表达且只是软约束。父行仍是一行。建站流水线只是 README 示例，不落库、不预注册。

**关键口径**（规格已定，实现者不要重新设计）：

| 项 | 定的值 |
|---|---|
| 表 | 一张 `entry_subtasks` + `task_id` 列，组合主键 `(entry_id, step_key)`，不物理分表 |
| 工具 | 新增 5 个：`subtask_list` / `subtask_claim` / `subtask_update` / `subtask_log` / `subtask_unclaim`（总数 15 → **20**） |
| 状态 | 落库只存 `todo \| doing \| done`；`blocked` 是派生视图，不落库 |
| 状态/百分比 | `done` → `percent=100`；`todo` → `percent=0`；`doing` 保留 percent；`subtask_log percent=100` → `done` |
| 存量推断 | 父 `status ∈ {confirmed,reconciled,archived}` → 全部 `done/100`；其余 → 全部 `todo/0`；不解析旧日志、不推断具体步骤、不读专有 extra |
| 依赖 | 软约束：未就绪仍可认领/推进，只返回 `warnings` + `blockedBy`；不自动流转 |
| 父进度 | 有子任务行 → 子任务 percent 平均；无子任务行 → 兼容旧日志平均（看板 GET 不物化） |
| 模板变更 | 不回写历史行；已删除/改名的 key 不计入进度（只统计模板中仍存在的 key） |
| 父级动作 | `claim` / `approve` / `log` 不级联到子任务 |
| 字段显示名 | `schema.fields[key].label` → `BASE_LABELS[key]` → 原始 key；`desc` 作 tooltip |
| 展示分层 | 台账列表只显示状态条 + 🔒；依赖图/`schema.subtasks` JSON 放「Agent 怎么建结构 / 模板查看」标签，不进列表 |

**执行纪律**：只在 dev 工作；每步结束本地 commit（GitHub push 因无写凭据暂缓）；不碰 prod；`dist/` 随代码提交；改完 `dist` 后如需验证看板，重启 dev 3001 进程。

---

## Task 1: 先写失败测试（Red）

**Files:** `scripts/test-all.mjs`

- [ ] 把两处工具数断言从 `15` 改成 `20`（stdio 第 46 行附近、HTTP 第 203 行附近），并把必含工具名列表加上 5 个 `subtask_*`。
- [ ] 在 `stdioTests()` 中（现有 `lint` 断言之后）新增 `subtask-selftest` 任务段的断言。模板用**合成 key**，不要写建站步骤：

  ```js
  await client.callTool({ name: 'set_schema', arguments: {
    taskId: 'subtask-selftest',
    schema: {
      desc: '子任务自测（合成示例）',
      fields: { note_ref: { type: 'string', label: '备注引用' } },
      subtasks: [
        { key: 'collect', label: '收集', desc: '起点', depends_on: [], required: true },
        { key: 'draft',   label: '初稿', desc: '等收集', depends_on: ['collect'], required: true },
        { key: 'review',  label: '复核', desc: '与初稿并行', depends_on: ['collect'], required: true },
        { key: 'final',   label: '定稿', desc: '等二者', depends_on: ['draft', 'review'], required: true }
      ]
    }
  }});
  ```

  断言清单（每条一个 `assert`）：

  1. `schema({taskId:'subtask-selftest'})` 返回的 `schema.subtasks` 长度为 4，第一步 `key='collect'`、`depends_on=[]`。
  2. 非法模板（重复 key，如两个 `collect`）`set_schema` 返回 `isError`，文本含 `INVALID_SCHEMA`。
  3. 有环模板（`step_a→step_b→step_a`）可以注册（shape 合法），但 `lint({schemasOnly:true})` 的 `errors` 含 `code==='SUBTASK_CYCLE'`；注册后**立刻覆盖回正确模板**，避免污染后续断言。
  4. `create({taskId:'subtask-selftest', title:'子任务父条目', category:'测试'})` → `subtask_list({entryId})` 物化 4 行：全部 `status='todo'`、`percent=0`；`collect.ready===true`；`draft/review/final.ready===false` 且 `blockedBy` 分别含「收集」「收集」「初稿、复核」（顺序按模板）。
  5. 终态父行推断：`create({..., status:'confirmed'})` → `subtask_list` 的 4 行全 `done/100`。
  6. `subtask_claim({entryId, stepKey:'write', agent:'ses_test_a'})` → `INVALID_STEP`，文本同时含合法 key 列表和 `schema({taskId})` 提示。
  7. 并行认领：`subtask_claim({stepKey:'draft', agent:'ses_test_a', nick:'甲'})` 与 `subtask_claim({stepKey:'review', agent:'ses_test_b', nick:'乙'})` 都成功；`ses_test_b` 再认领 `draft` 返回 `CONFLICT`；`draft` 被阻塞时认领的返回值 `isError!==true` 且 `warnings` 含前置提示（软约束）。
  8. `subtask_log({entryId, stepKey:'draft', note:'初稿写到一半', percent:60, agent:'ses_test_a'})` → 子任务 `status='doing'`/`percent=60`；`progress({entryId})` 能查到该 note，且该条 `extra.step_key==='draft'`。
  9. `subtask_log(..., percent:100)` → `status='done'`/`percent=100`；`subtask_list` 里 `final` 仍 `blocked`（因 `review` 未完），说明没有自动流转。
  10. `subtask_update({entryId, stepKey:'final', status:'done'})` → `percent=100`；再 `status:'todo'` → `percent=0`；带旧 `version` 的更新返回 `CONFLICT`。
  11. `subtask_update` 的 `extra` 传 `BadKey:1` → `INVALID_FIELDS`；传 `note_ref:'x'` → 成功且回读可见。
  12. `subtask_unclaim({entryId, stepKey:'draft', agent:'ses_test_b'})` → `CONFLICT`；用 `ses_test_a` → 成功，`claimedBy/claimedNick` 清空。
- [ ] 在 `httpTests()` 内、MCP client 连上之后新增：注册 2 步模板（`s1` 无依赖、`s2` 依赖 `s1`）→ `create({taskId:'subtask-http', title:'HTTP 子任务父条目'})` → `subtask_list({entryId})` → `subtask_update({entryId, stepKey:'s1', status:'done'})` → `subtask_update({entryId, stepKey:'s2', percent:50})`（s2 变 `doing/50`）→ `fetch('/api/dashboard?token=...')` 断言该 entry：`subtaskTotal===2`、`subtaskDone===1`、`subtaskProgress===75`（100 与 50 的平均）、`subtasks.length===2`、`progressAvg===75`。
- [ ] HTML 断言补两条：`assert.match(dashHtml, /sub-strip/)`、`assert.match(dashHtml, /BASE_LABELS/)`。
- [ ] 运行：`npm run build && node scripts/test-all.mjs`。**预期失败**（工具不存在、工具数不符）——这是 Red 阶段，不要改断言去迁就实现。

> 注意：现有测试里 `selftest` 的 `stats.totalEntries===2` 与 `lint.checked===2` 依赖该 taskId 的条目数；新段务必用新 taskId，不要往 `selftest` 加条目。

---

## Task 2: 数据层 + 模板校验 + lint（Green 第一部分）

**Files:** `src/index.ts`（顶部迁移区、helpers 区、`TaskSchemaSchema` / `set_schema` / `schema` / `lint` / 工具 description）

- [ ] 顶部迁移区（`progress_log` 建表之后）加：

  ```sql
  CREATE TABLE IF NOT EXISTS entry_subtasks (
    entry_id TEXT NOT NULL, step_key TEXT NOT NULL, task_id TEXT NOT NULL, label TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'todo', claimed_by TEXT, claimed_nick TEXT,
    percent INTEGER NOT NULL DEFAULT 0, extra TEXT NOT NULL DEFAULT '{}',
    version INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY (entry_id, step_key)
  );
  CREATE INDEX IF NOT EXISTS idx_subtasks_task ON entry_subtasks (task_id, status);
  CREATE INDEX IF NOT EXISTS idx_subtasks_claim ON entry_subtasks (claimed_by);
  ```

  用 `db.exec`，无列迁移；旧库启动即自动建表。

- [ ] helpers 区新增类型与函数（放在 `parseExtra()` 之后、`BASE_FIELDS` 之前）：

  ```ts
  type SubtaskStatus = 'todo' | 'doing' | 'done';
  type SubtaskTemplateItem = { key: string; label: string; desc?: string; depends_on: string[]; required: boolean };
  type SubtaskView = {
    entryId: string; stepKey: string; taskId: string; label: string;
    status: SubtaskStatus; percent: number; claimedBy: string | null; claimedNick: string | null;
    ready: boolean; blockedBy: string[]; order: number;
    version: number; extra: Record<string, unknown>; createdAt: string; updatedAt: string;
  };
  function getSubtaskTemplate(taskId: string): SubtaskTemplateItem[]   // schema?.subtasks，非数组返回 []
  function validateSubtaskTemplate(subtasks: unknown): string[]       // shape 校验，见下
  function lintSubtaskTemplate(taskId: string, subtasks: unknown): LintIssue[] // 引用/自依赖/环，见下
  function clampPercent(v: unknown): number
  function applyStatusPercent(status: SubtaskStatus, percent?: number): { status: SubtaskStatus; percent: number }
  function parentDone(entry: Record<string, unknown>): boolean          // status ∈ confirmed/reconciled/archived
  function ensureSubtasks(entry: Record<string, unknown>): void        // 幂等物化，父级推断
  function viewSubtask(row, tpl: SubtaskTemplateItem[], index: number, rowsByKey: Map<string, any>): SubtaskView
  function readSubtasks(entry: Record<string, unknown>): SubtaskView[]  // 模板顺序，含 ready/blockedBy
  function findStepOrError(entry, stepKey): { row: any; view: SubtaskView } | null // 内部直接 errorResult(INVALID_STEP)
  ```

  实现要点：

  - `validateSubtaskTemplate`：数组；每项 `key` 为 snake_case（`SNAKE_CASE`）、**唯一**；`label` 为非空字符串；`depends_on` 为字符串数组；`required` 若出现必须是 boolean。只做 shape 校验，**不查引用/环**（那是 lint 的活，这样 Task 1 第 3 条才能测到环）。
  - `lintSubtaskTemplate`：`LintIssue` 的 `code` 用 `SUBTASK_KEY`（重复/非 snake_case）、`SUBTASK_DEP`（引用不存在）、`SUBTASK_SELF`（自依赖）、`SUBTASK_CYCLE`（环，DFS 三色标记）、`SUBTASK_LABEL`（缺 label）、`SUBTASK_REQUIRED`。`field` 填 step key、`level` 填 `error`。
  - `applyStatusPercent`：`done`→100，`todo`→0，`doing`→ clamp 后的 percent（未给则保留原值）；显式 `percent===100` 一律 `done`。
  - `ensureSubtasks`：遍历模板，`INSERT OR IGNORE` 行（种子 = `parentDone(entry) ? done/100 : todo/0`）；`label` 从模板取，`task_id` 从父 entry 取；**无模板时什么都不做**。不写 audit（物化不是用户动作）。
  - `viewSubtask`：`blockedBy = depends_on.filter(k => rowsByKey.get(k)?.status !== 'done').map(k => tplLabel(k))`；`ready = blockedBy.length===0`；`order = index`。
  - `readSubtasks`：先 `ensureSubtasks`，再按模板顺序 map 行；模板里已删除的 key 不出现在返回里。
  - `findStepOrError`：先 `ensureSubtasks`，再查 `(entry_id, step_key)`；不存在时 `errorResult("INVALID_STEP", "非法 stepKey: " + stepKey + "；合法值: " + keys.join(", ") + "。先调用 schema({taskId}) 获取 subtasks[].key")`，返回 null。

- [ ] `TaskSchemaSchema` 增加 `label: z.string().optional()`（字段 spec 内）与 `subtasks: z.array(z.object({ key:z.string(), label:z.string(), desc:z.string().optional(), depends_on:z.array(z.string()).default([]), required:z.boolean().default(false) }).passthrough()).optional()`。顶层已有 `.passthrough()`，但显式声明才能让 agent 从工具定义看到格式。
- [ ] `set_schema` handler：解析字符串 schema 后，若 `Array.isArray(s.subtasks)` 则调 `validateSubtaskTemplate`，有错返回 `errorResult("INVALID_SCHEMA", errors.join("; "))`；其余逻辑不变。
- [ ] `schema` handler 无需改结构（已返回整个 schema），只把 description 改成：「查看任务架构。无参=全部，带 taskId=单个。返回的 `schema.subtasks[]` 是子任务模板（key/label/desc/depends_on/required），是 subtask_* 工具 stepKey 的唯一来源。」
- [ ] `lintSchemas()`：对每个 schema 调 `lintSubtaskTemplate` 并 push 到 issues。
- [ ] 工具 description  discovery 文案：`claim` / `log` 各补一句「条目子任务请用 `subtask_claim` / `subtask_log`；stepKey 从 `schema({taskId}).subtasks[].key` 获取」；`set_schema` description 增加 `subtasks` 契约摘要（含 `depends_on: []` = 并行起点、零内置步骤）。
- [ ] 运行 `npm run build`；`node scripts/test-all.mjs` 仍会因缺 5 个工具而红（预期）。

---

## Task 3: 实现 5 个 subtask_* 工具（Green 第二部分）

**Files:** `src/index.ts` → `registerTools()` 末尾（`lint` 注册之后、`}` 之前）

统一约定：`entryId` 必填；先用 `SELECT * FROM entries WHERE id=?` 找父条目，找不到 `NOT_FOUND`；`findStepOrError` 处理 step；所有写操作 `insertAudit(entryId, "subtask_<动作>", actor, taskId, beforeJson, afterJson)`，before/after 用子任务行 JSON（`subtask_update` 若有 `note`，塞进 afterJson 的 `note` 键）。

- [ ] `subtask_list`：

  ```
  input: { entryId?: string, taskId?: string, status?: string, claimedBy?: string, ready?: boolean }
  ```

  有 `entryId` → `readSubtasks(entry)`（会物化）；只有 `taskId` → 直接 `SELECT * FROM entry_subtasks WHERE task_id=?` 再按该任务模板包成 view（**不物化**，因为不知道父行）。再前端式过滤：`status`、`claimedBy`（`unclaimed` 或精确 ses_ ID）、`ready`。返回 `ok({ entryId?:..., taskId, items, hint? })`；无模板/无行时 `hint: "该任务未注册 subtasks 模板"`。description 写明它会按模板自动物化。

- [ ] `subtask_claim`：

  ```
  input: { entryId, stepKey, agent (ses_...), nick? }
  ```

  复用 `SESSION_ID_RE` / `normalizeNick`。校验 step → 冲突检查（他人领取 → `CONFLICT`）→ 同 agent 幂等更新 nick → 更新 `claimed_by/claimed_nick/version+1/updated_at` → audit → 返回 `ok({ ...view, reminder, warnings, blockedBy, ready })`。`status` **不改**。`blockedBy` 非空时 `warnings: ["前置未完成：X（软约束，仍可认领）"]`。

- [ ] `subtask_update`：

  ```
  input: { entryId, stepKey, status?, percent?, extra?, version?, note?, agent? }
  ```

  校验 step → `version` CAS（不等于当前 → `CONFLICT`）→ `status` 只允许 `todo|doing|done`（否则 `INVALID_ARGS`）→ `extra` 所有 key 过 `SNAKE_CASE` 且不在 `RESERVED_FIELDS`（否则 `INVALID_FIELDS`）→ `applyStatusPercent` 合成最终状态/百分比（`status=done` 且依赖未满足 → `warnings`，不拦截）→ 更新 → audit → 返回 view（含 `ready/blockedBy/warnings`）。

- [ ] `subtask_log`：

  ```
  input: { entryId, stepKey, note, percent?, agent? }
  ```

  校验 step → 写 `progress_log`，`extra` 固定 `{ step_key: stepKey }`（保留追加式审计，不拆表）→ 若给了 `percent`，用 `applyStatusPercent(view.status, percent)` 更新子任务（`100` 自动 `done`）并 bump version → audit → 返回 `{ id, entryId, stepKey, agent, percent, note, subtask: view, warnings? }`。未领取或 agent 不一致时给软提醒（对齐现有 `log`）。

- [ ] `subtask_unclaim`：

  ```
  input: { entryId, stepKey, agent? }
  ```

  校验 step → 传了 `agent` 必须 `ses_...` 且匹配当前领取人，否则 `CONFLICT` → 清空 `claimed_by/claimed_nick`、version+1 → audit → 返回 view。

- [ ] 运行 `npm run build && node scripts/test-all.mjs`。预期 stdio 全绿；若 HTTP dashboard 断言仍红属正常（Task 4 处理）。任何 `INVALID_STEP` 文案必须含合法 key 列表，否则 Task 1 第 6 条不会过。

---

## Task 4: dashboard API + types（HTTP Green）

**Files:** `src/index.ts` → `dashboardData()`；`src/types.ts`

- [ ] `src/types.ts` 增加 `SubtaskStatus` / `SubtaskTemplateItem` / `SubtaskView` 导出接口，并给 `LedgerEntry` 加可选字段 `subtasks?: SubtaskView[]`、`subtaskTotal?: number`、`subtaskDone?: number`、`subtaskProgress?: number | null`。
- [ ] `dashboardData()`：

  - 一次查询 `SELECT * FROM entry_subtasks`（dev 规模足够，避免 N+1），按 `entry_id` 分组。
  - 每个 entry 用该 taskId 的模板顺序包成 `SubtaskView[]`（复用 `viewSubtask` 逻辑，但**不要调用 `ensureSubtasks`**——GET 只读）。可抽一个 `buildSubtaskViews(entry, rows, tpl)` 供 `readSubtasks` 与这里共用，避免重复 ready/blockedBy 计算。
  - 输出新增 `subtasks`、`subtaskTotal`（模板中仍存在的 key 的行数）、`subtaskDone`、`subtaskProgress`（`Math.round(avg)`；无行时 `null`）。
  - `progressAvg`：`subtaskProgress !== null ? subtaskProgress : 原有日志平均`（兼容兜底）。`progressCount` / `progress` 历史明细保持不变。
  - 注意：模板被删掉/改名的旧行不计入 `subtaskTotal`；但 `progress` 历史仍完整保留。
- [ ] 运行 `npm run build && node scripts/test-all.mjs`。除 Task 5 的两条 HTML 正则断言外应全绿；最终 `ALL TESTS PASSED` 在 Task 5 完成后达成。

---

## Task 5: dashboard UI（Vue 单文件，无构建）

**Files:** `web/dashboard.html`

原型来源：`web/subtasks-prototype.html`（**已验证的交互形态**，照它搬，不要重新设计；但产品页不放 DAG、不放模板 JSON）。

- [ ] CSS token 区追加 `.sub-strip` / `.sub-chip`（含 `.done`/`.doing`/`.locked`/`.pct`/`.who`）/ `.lock-note`；沿用现有 `:root` 变量与 `[v-cloak]` / `prefers-reduced-motion` 约定。
- [ ] 表格第一列的按钮行下方加状态条：

  ```html
  <div class="sub-strip" v-if="(e.subtasks||[]).length">
    <span v-for="v in e.subtasks" :key="v.stepKey" class="sub-chip"
          :class="chipClass(v)" :title="chipTitle(v)" @click="toggleRow(e.id)">
      <span v-if="!v.ready">🔒</span><span>{{ v.label }}</span>
      <span class="pct" v-if="v.status==='done'">✓</span>
      <span class="pct" v-else-if="v.status==='doing'">{{ v.percent }}%</span>
      <span class="pct" v-else>·</span>
      <span class="who" v-if="v.claimedNick">{{ v.claimedNick }}</span>
    </span>
  </div>
  ```

  列表**只显示状态**，不显示依赖图、不显示模板 JSON。
- [ ] 展开行（`<tr v-if="expandedRows.has(e.id)">`）在字段详情之前加「子任务」box：每行 `label`（`title=stepKey`）、状态/percent、`claimedNick` 或「未认领」、`blockedBy` 文字（`前置未完成：…`）。**只读**：看板不直连 MCP，认领/推进仍通过工具完成；不要加假按钮。
- [ ] 筛选区加「子任务」select（全部 / todo / doing / done / mine / blocked）+ 当选 `mine` 时显示 session ID 输入框 `subAgent`（localStorage 持久化，沿用现有 `taskFilter` 的持久化写法）。过滤函数放前端：父条目只要**至少一步**匹配就保留；`blocked` 匹配 `!v.ready`。无子任务的父条目只在「全部」时显示。脚本里相应新增 `subFilter` / `subAgent` ref、`chipClass(v)` / `chipTitle(v)` 方法，并把 `filteredRows` computed 串上子任务过滤；`watch` 里加 `subAgent` 持久化。
- [ ] 字段中文名：`BASE_LABELS` 常量覆盖规格第 263 行列出的 key；新增 `fieldLabel(taskId, k)` 返回 `spec.label || BASE_LABELS[k] || k`，详情格 `.k` 显示它，`title` 用原始 key + `fieldDesc`。渲染值 `renderExtraValue` 不动。
- [ ] 进度列不用改：`latestPercent(e)` 已优先取 `progressAvg`，Task 4 后它自动变成子任务平均。
- [ ] 运行 `npm run build && node scripts/test-all.mjs`（HTML 正则断言应转绿）；若 dev 3001 进程占用 `dist/index.js`，先停进程再 build，之后按 `docs/ledger-mcp-dev-setup.md` 的命令重启。

---

## Task 6: README + 最终验收

**Files:** `README.md`、`docs/superpowers/specs/2026-11-28-ledger-subtasks-design.md`（状态行）

- [ ] README 顶部 `v1.1.2（开发中）` 段落加子任务要点；新增「子任务 + 依赖」章节：

  1. **建结构**：完整 `set_schema` 示例（合成 key `collect/draft/review/final`，含 `depends_on`），明确「系统零内置步骤、建站只是示例、不注册就没有子任务」。
  2. **发现顺序**（给 agent 看）：工具描述 → `schema({taskId})` → `subtask_list({entryId})` 自动物化 → `INVALID_STEP` 错误教学 → `lint({schemasOnly:true})`。
  3. 5 个工具的参数表与状态/百分比规则、软约束、父级动作不级联、模板变更不回写。
  4. **行为变更**：`progressAvg` 从日志平均改为子任务平均（无子任务时兼容旧口径）；`progress_log` 仍追加，子任务日志带 `extra.step_key`。
  5. 字段中文显示名规则；看板只显示状态条与 🔒，依赖在模板查看里。
  6. 明确 dev/prod 边界：「本次仅在 dev 验证；prod 迁移单独排期」。
- [ ] 规格文档第 4 行状态从「待确认（设计稿，尚未实现）」更新为「已实现（dev，2026-11-28）」。
- [ ] 最终验收命令：

  ```sh
  cd D:/projects/g-and-b/tools/ledger-mcp
  npm run build
  node scripts/test-all.mjs      # 必须输出 ALL TESTS PASSED（20 个工具）
  git status --short             # 确认只含 dev 仓库预期文件
  ```

  再打开 `http://127.0.0.1:3001/dashboard?token=dev-token&task=subtask-selftest`（dev server 重启后），肉眼确认状态条与展开详情、筛选可用。
- [ ] 本地 commit（不 push，凭据未通）；记录 commit hash 给用户。

---

## 实施中容易踩的坑（实现者必读）

1. `ok()` 会把**数组**包成 `{items: [...]}`；`subtask_list` 请显式返回对象 `{entryId, taskId, items, hint?}`，测试按对象取值。
2. `SESSION_ID_RE` 与 `normalizeNick` 定义在 `registerTools()` 内（约 490 行），5 个工具写在它们之后才能直接复用。
3. `LintIssue` 类型定义在 helpers 区；`lintSubtaskTemplate` 要返回同类型，`lintSummary()` 走 `lintSchemas()` 自动包含新检查，无需改。
4. `progress_log.extra` 是 TEXT，新增 `{step_key}` 后 `parseExtra` 能直接读；不要改列结构。
5. `dist/` 是 git 跟踪的构建产物，必须随源码一起提交；dev 3001 进程开着时 rebuild 可能 EPERM，先停进程。
6. **不要**写任何任务专有键名（`build_state` / `deploy_state` / 建站七步）进 `src/index.ts`；它们只能出现在 README 示例与原型里。
7. `set_schema` 当前用 `.passthrough()`，所以哪怕不改 Zod 也能存下 `subtasks`；但要显式声明，agent 才能从工具描述知道格式。

---

## Self-review（写完计划后对照规格）

| 规格要求 | 落在哪个任务 |
|---|---|
| 一张表 + task_id 列、组合主键、索引 | Task 2 迁移段 |
| 5 个新工具 / 总数 20 | Task 1 断言、Task 3 实现 |
| todo/doing/done + 派生 blocked | Task 2 `applyStatusPercent` / `viewSubtask`，Task 3 工具 |
| 父级推断（终态全 done、非终态 todo）、不解析日志、不读专有字段 | Task 2 `parentDone` / `ensureSubtasks`，Task 1 第 5 条 |
| 软依赖 warning + blockedBy、无自动流转 | Task 2 `viewSubtask`，Task 3 claim/update，Task 1 第 7/9 条 |
| 自动物化 + INVALID_STEP + 发现顺序 | Task 2 description / Task 3 `findStepOrError`，Task 1 第 4/6 条 |
| lint 校验 key/引用/自依赖/环/required | Task 2 `lintSubtaskTemplate`，Task 1 第 3 条 |
| 父进度 = 子任务平均、无子任务兼容日志平均、GET 不物化 | Task 4，Task 1 HTTP 断言 |
| 看板状态条 + 🔒 + 展开认领人；无 DAG/模板 JSON 在列表 | Task 5，原型 `subtasks-prototype.html` |
| 字段中文名 label→BASE_LABELS→key | Task 2 Zod label、Task 5 `fieldLabel` |
| 前端筛选（状态/认领人/blocked） | Task 5 |
| 模板变更不回写、删除 key 不计进度 | Task 2 `readSubtasks`、Task 4 `subtaskTotal` |
| 父级动作不级联 | Task 3 只改子任务表；Task 1 未要求级联断言 |
| dev only、prod 不动、dist 提交、README 行为变更 | Task 6 + 执行纪律 |

每个 Task 都有明确文件、函数名、断言与运行命令；实现者无需再做设计决策。唯一需要运行时确认的是 HTTP 测试里 `subtaskProgress` 的期望值按实际 seeding 计算（Task 1 已注明）。
