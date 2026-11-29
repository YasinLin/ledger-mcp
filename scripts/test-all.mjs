import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const ROOT = process.cwd();
const SERVER = `${ROOT}/dist/index.js`;
const tmp = (name) => `/tmp/${name}-${process.pid}.db`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (res) => (res.content || []).map((c) => c.text || '').join('\n');
const jsonText = (res) => {
  const t = text(res);
  const start = t.search(/[[{]/);
  const end = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
  if (start < 0 || end < start) throw new Error('no JSON in tool result: ' + t);
  return JSON.parse(t.slice(start, end + 1));
};

async function waitHealth(url, tries = 50) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch { /* not ready */ }
    await sleep(100);
  }
  throw new Error('health timeout: ' + url);
}

async function stdioTests() {
  const dbPath = tmp('ledger-stdio');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    cwd: ROOT,
    env: { ...process.env, LEDGER_DB_PATH: dbPath },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'ledger-selftest', version: '1.0.0' });
  await client.connect(transport);
  try {
    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name).sort();
    assert.equal(names.length, 24, 'expect 24 tools, got ' + names.join(','));
    for (const n of ['create', 'list', 'get', 'update', 'delete', 'audit', 'approve', 'stats', 'claim', 'unclaim', 'log', 'progress', 'set_schema', 'schema', 'lint', 'subtask_list', 'subtask_claim', 'subtask_update', 'subtask_log', 'subtask_unclaim', 'subtask_insert', 'task_config_get', 'task_config_set', 'task_config_delete']) {
      assert.ok(names.includes(n), 'missing tool ' + n);
    }

    const created = jsonText(await client.callTool({ name: 'create', arguments: { title: '自测任务', category: '测试', amount: 12.34, taskId: 'selftest', createdBy: 'tester' } }));
    assert.ok(created.id.startsWith('LE-'), 'created id');
    assert.equal(created.amount, 12.34, 'amount in yuan');

    const dup = jsonText(await client.callTool({ name: 'create', arguments: { title: '自测任务', category: '测试', amount: 99, taskId: 'selftest', createdBy: 'other' } }));
    assert.equal(dup.id, created.id, 'idempotent create');

    const badAgent = await client.callTool({ name: 'claim', arguments: { id: created.id, agent: 'architect' } });
    assert.equal(badAgent.isError, true, 'claim rejects non-session agent');
    assert.match(text(badAgent), /INVALID_AGENT/);

    const claimedRes = jsonText(await client.callTool({ name: 'claim', arguments: { id: created.id, agent: 'ses_test_architect_001', nick: '架构师' } }));
    assert.equal(claimedRes.claimedBy, 'ses_test_architect_001', 'claimedBy session id');
    assert.equal(claimedRes.claimedNick, '架构师', 'claimedNick stored');

    const conflict = await client.callTool({ name: 'claim', arguments: { id: created.id, agent: 'ses_test_programmer_002', nick: '程序员' } });
    assert.equal(conflict.isError, true, 'second claim conflict');
    assert.match(text(conflict), /CONFLICT/);

    const idem = jsonText(await client.callTool({ name: 'claim', arguments: { id: created.id, agent: 'ses_test_architect_001', nick: '架构师2' } }));
    assert.equal(idem.claimedNick, '架构师2', 'idempotent claim updates nick');

    const listedClaim = jsonText(await client.callTool({ name: 'list', arguments: { keyword: '自测任务' } }));
    assert.equal(listedClaim.entries[0].claimedBy, 'ses_test_architect_001', 'list returns claimedBy');
    assert.equal(listedClaim.entries[0].claimedNick, '架构师2', 'list returns claimedNick');

    const logged = jsonText(await client.callTool({ name: 'log', arguments: { entryId: created.id, agent: 'architect', percent: 42, note: '方案完成' } }));
    assert.ok(logged.id.startsWith('PL-'), 'progress id');
    const progress = jsonText(await client.callTool({ name: 'progress', arguments: { entryId: created.id } }));
    assert.match(JSON.stringify(progress), /方案完成/);

    const badUnclaim = await client.callTool({ name: 'unclaim', arguments: { id: created.id, agent: 'not-a-session' } });
    assert.equal(badUnclaim.isError, true, 'unclaim rejects non-session agent');
    assert.match(text(badUnclaim), /INVALID_AGENT/);
    const wrongUnclaim = await client.callTool({ name: 'unclaim', arguments: { id: created.id, agent: 'ses_test_programmer_002' } });
    assert.equal(wrongUnclaim.isError, true, 'unclaim conflict for other agent');
    const unclaimed = jsonText(await client.callTool({ name: 'unclaim', arguments: { id: created.id, agent: 'ses_test_architect_001' } }));
    assert.equal(unclaimed.claimedBy, undefined, 'unclaim clears claimedBy');
    assert.equal(unclaimed.claimedNick, undefined, 'unclaim clears claimedNick');
    const reclaimed = jsonText(await client.callTool({ name: 'claim', arguments: { id: created.id, agent: 'ses_test_architect_001', nick: '架构师' } }));
    assert.equal(reclaimed.claimedBy, 'ses_test_architect_001');

    await client.callTool({ name: 'set_schema', arguments: { taskId: 'selftest', schema: { fields: { owner: { type: 'string', required: true }, priority: { type: 'enum', enum: ['low', 'high'] } }, required: ['owner'] } } });
    const bad = await client.callTool({ name: 'create', arguments: { title: '缺字段任务', category: '测试', taskId: 'selftest', extra: { priority: 'urgent' } } });
    assert.equal(bad.isError, true, 'schema validation should fail');
    assert.match(text(bad), /INVALID_FIELDS/);

    const good = jsonText(await client.callTool({ name: 'create', arguments: { title: '合规任务', category: '测试', taskId: 'selftest', createdBy: 'pm', extra: { owner: 'pm', priority: 'high', env: 'dev' } } }));
    assert.equal(good.extra.owner, 'pm');
    assert.equal(good.extra.env, 'dev');

    const conflictUpdate = await client.callTool({ name: 'update', arguments: { id: good.id, version: 99, note: 'stale' } });
    assert.equal(conflictUpdate.isError, true, 'version conflict');
    assert.match(text(conflictUpdate), /CONFLICT/);
    const updated = jsonText(await client.callTool({ name: 'update', arguments: { id: good.id, version: good.version, note: 'ok', updatedBy: 'pm' } }));
    assert.equal(updated.note, 'ok');
    assert.equal(updated.version, good.version + 1);

    const stats = jsonText(await client.callTool({ name: 'stats', arguments: { taskId: 'selftest' } }));
    assert.equal(stats.totalEntries, 2);
    assert.equal(typeof stats.countByTask.selftest, 'number');

    const lint = jsonText(await client.callTool({ name: 'lint', arguments: { taskId: 'selftest' } }));
    assert.equal(lint.checked, 2);
    assert.equal(typeof lint.ok, 'boolean');

    const schemas = jsonText(await client.callTool({ name: 'lint', arguments: { schemasOnly: true } }));
    assert.equal(schemas.checked, 1);
    assert.equal(schemas.ok, true);

    // --- 子任务 + 依赖（合成模板，非建站流程）---
    const SUBTASK_TASK = 'subtask-selftest';
    const goodSubtaskSchema = {
      desc: '子任务自测（合成示例）',
      fields: { note_ref: { type: 'string', label: '备注引用' } },
      subtasks: [
        { key: 'collect', label: '收集', desc: '起点', depends_on: [], required: true },
        { key: 'draft', label: '初稿', desc: '等收集', depends_on: ['collect'], required: true },
        { key: 'review', label: '复核', desc: '与初稿并行', depends_on: ['collect'], required: true },
        { key: 'final', label: '定稿', desc: '等二者', depends_on: ['draft', 'review'], required: true }
      ]
    };
    await client.callTool({ name: 'set_schema', arguments: { taskId: SUBTASK_TASK, schema: goodSubtaskSchema } });
    const schemaWithSub = jsonText(await client.callTool({ name: 'schema', arguments: { taskId: SUBTASK_TASK } }));
    assert.equal(schemaWithSub.schema.subtasks.length, 4, 'schema returns subtasks template');
    assert.equal(schemaWithSub.schema.subtasks[0].key, 'collect');
    assert.deepEqual(schemaWithSub.schema.subtasks[0].depends_on, []);

    const dupSchema = await client.callTool({ name: 'set_schema', arguments: { taskId: SUBTASK_TASK, schema: { subtasks: [
      { key: 'collect', label: 'A', depends_on: [] },
      { key: 'collect', label: 'B', depends_on: [] }
    ] } } });
    assert.equal(dupSchema.isError, true, 'duplicate step key rejected');
    assert.match(text(dupSchema), /INVALID_SCHEMA/);

    await client.callTool({ name: 'set_schema', arguments: { taskId: SUBTASK_TASK, schema: { subtasks: [
      { key: 'step_a', label: 'A', depends_on: ['step_b'], required: true },
      { key: 'step_b', label: 'B', depends_on: ['step_a'], required: true }
    ] } } });
    const cycleLint = jsonText(await client.callTool({ name: 'lint', arguments: { schemasOnly: true } }));
    assert.ok(cycleLint.errors.some((x) => x.code === 'SUBTASK_CYCLE'), 'lint detects subtask cycle');
    await client.callTool({ name: 'set_schema', arguments: { taskId: SUBTASK_TASK, schema: goodSubtaskSchema } });

    const parent = jsonText(await client.callTool({ name: 'create', arguments: { title: '子任务父条目', category: '测试', taskId: SUBTASK_TASK, createdBy: 'tester' } }));
    const subList = jsonText(await client.callTool({ name: 'subtask_list', arguments: { entryId: parent.id } }));
    assert.equal(subList.items.length, 4, 'subtask_list materializes template');
    assert.deepEqual(subList.items.map((x) => x.stepKey), ['collect', 'draft', 'review', 'final'], 'template order');
    assert.ok(subList.items.every((x) => x.status === 'todo' && x.percent === 0), 'new rows are todo/0');
    assert.equal(subList.items[0].ready, true, 'root step ready');
    assert.equal(subList.items[1].ready, false, 'blocked step not ready');
    assert.deepEqual(subList.items[3].blockedBy, ['初稿', '复核'], 'blockedBy uses labels');

    const terminal = jsonText(await client.callTool({ name: 'create', arguments: { title: '终态父条目', category: '测试', taskId: SUBTASK_TASK, status: 'confirmed', createdBy: 'tester' } }));
    const terminalList = jsonText(await client.callTool({ name: 'subtask_list', arguments: { entryId: terminal.id } }));
    assert.ok(terminalList.items.every((x) => x.status === 'done' && x.percent === 100), 'terminal parent seeds done/100');

    const badStep = await client.callTool({ name: 'subtask_claim', arguments: { entryId: parent.id, stepKey: 'write', agent: 'ses_test_a' } });
    assert.equal(badStep.isError, true, 'invalid step rejected');
    assert.match(text(badStep), /INVALID_STEP/);
    assert.match(text(badStep), /collect, draft, review, final/);
    assert.match(text(badStep), /schema/);

    const claimA = jsonText(await client.callTool({ name: 'subtask_claim', arguments: { entryId: parent.id, stepKey: 'draft', agent: 'ses_test_a', nick: '甲' } }));
    assert.equal(claimA.claimedBy, 'ses_test_a');
    assert.equal(claimA.claimedNick, '甲');
    assert.ok(claimA.warnings && claimA.warnings.some((w) => /前置/.test(w)), 'soft dependency warning');
    const claimB = jsonText(await client.callTool({ name: 'subtask_claim', arguments: { entryId: parent.id, stepKey: 'review', agent: 'ses_test_b', nick: '乙' } }));
    assert.equal(claimB.claimedBy, 'ses_test_b', 'parallel claim on another step');
    const conflictClaim = await client.callTool({ name: 'subtask_claim', arguments: { entryId: parent.id, stepKey: 'draft', agent: 'ses_test_b' } });
    assert.equal(conflictClaim.isError, true, 'step claim conflict');
    assert.match(text(conflictClaim), /CONFLICT/);

    const subLog = jsonText(await client.callTool({ name: 'subtask_log', arguments: { entryId: parent.id, stepKey: 'draft', note: '初稿写到一半', percent: 60, agent: 'ses_test_a' } }));
    assert.equal(subLog.subtask.status, 'doing');
    assert.equal(subLog.subtask.percent, 60);
    const subProgress = jsonText(await client.callTool({ name: 'progress', arguments: { entryId: parent.id } }));
    const tagged = subProgress.entries.find((x) => x.note === '初稿写到一半');
    assert.ok(tagged, 'subtask log appended to progress_log');
    assert.equal(tagged.extra.step_key, 'draft');
    const subLog100 = jsonText(await client.callTool({ name: 'subtask_log', arguments: { entryId: parent.id, stepKey: 'draft', note: '初稿完成', percent: 100, agent: 'ses_test_a' } }));
    assert.equal(subLog100.subtask.status, 'done');
    assert.equal(subLog100.subtask.percent, 100);
    const afterLog = jsonText(await client.callTool({ name: 'subtask_list', arguments: { entryId: parent.id } }));
    assert.equal(afterLog.items.find((x) => x.stepKey === 'final').ready, false, 'no auto flow on dependency');

    const doneUpdate = jsonText(await client.callTool({ name: 'subtask_update', arguments: { entryId: parent.id, stepKey: 'final', status: 'done' } }));
    assert.equal(doneUpdate.percent, 100, 'status done forces 100');
    const todoUpdate = jsonText(await client.callTool({ name: 'subtask_update', arguments: { entryId: parent.id, stepKey: 'final', status: 'todo' } }));
    assert.equal(todoUpdate.percent, 0, 'status todo resets 0');
    const staleUpdate = await client.callTool({ name: 'subtask_update', arguments: { entryId: parent.id, stepKey: 'final', status: 'done', version: 0 } });
    assert.equal(staleUpdate.isError, true, 'subtask version conflict');
    assert.match(text(staleUpdate), /CONFLICT/);
    const badExtra = await client.callTool({ name: 'subtask_update', arguments: { entryId: parent.id, stepKey: 'final', extra: { BadKey: 1 } } });
    assert.equal(badExtra.isError, true, 'subtask extra must be snake_case');
    assert.match(text(badExtra), /INVALID_FIELDS/);
    const goodExtra = jsonText(await client.callTool({ name: 'subtask_update', arguments: { entryId: parent.id, stepKey: 'final', extra: { note_ref: 'x' } } }));
    assert.equal(goodExtra.extra.note_ref, 'x');

    const wrongSubUnclaim = await client.callTool({ name: 'subtask_unclaim', arguments: { entryId: parent.id, stepKey: 'draft', agent: 'ses_test_b' } });
    assert.equal(wrongSubUnclaim.isError, true, 'unclaim ownership check');
    assert.match(text(wrongSubUnclaim), /CONFLICT/);
    const goodSubUnclaim = jsonText(await client.callTool({ name: 'subtask_unclaim', arguments: { entryId: parent.id, stepKey: 'draft', agent: 'ses_test_a' } }));
    assert.equal(goodSubUnclaim.claimedBy, null);
    assert.equal(goodSubUnclaim.claimedNick, null);

    // --- 新增：自定义幂等键 ---
    const keyed = jsonText(await client.callTool({ name: 'create', arguments: { title: '按 key 创建', category: '测试', dedupeKey: 'run-42' } }));
    const keyedAgain = jsonText(await client.callTool({ name: 'create', arguments: { title: '完全不同的标题', category: '测试', dedupeKey: 'run-42' } }));
    assert.equal(keyedAgain.id, keyed.id, 'dedupeKey idempotency');

    // --- 新增：list 多条件过滤 + SQL 分页 ---
    await client.callTool({ name: 'create', arguments: { title: '过滤测试', category: '测试', taskId: 'selftest', status: 'confirmed', createdBy: 'pm', extra: { owner: 'pm', priority: 'high', env: 'dev' }, dedupeKey: 'filter-1' } });
    const filtered = jsonText(await client.callTool({ name: 'list', arguments: { taskId: 'selftest', status: 'confirmed', createdBy: 'pm', claimedBy: 'unclaimed', extraKey: 'priority', extraValue: 'high', limit: 10 } }));
    assert.equal(filtered.count, 1, 'list filters count');
    assert.equal(filtered.entries.length, 1, 'list filters entries');
    const paged = jsonText(await client.callTool({ name: 'list', arguments: { category: '测试', limit: 1, offset: 1 } }));
    assert.equal(paged.limit, 1);
    assert.equal(paged.offset, 1);
    assert.ok(paged.entries.length <= 1);

    // --- 新增：extraPatch 服务端合并（null 删除） ---
    const patchTarget = jsonText(await client.callTool({ name: 'create', arguments: { title: 'Patch 目标', category: '测试', taskId: 'selftest', createdBy: 'pm', extra: { owner: 'pm', priority: 'high', env: 'dev' }, dedupeKey: 'patch-1' } }));
    const patched = jsonText(await client.callTool({ name: 'update', arguments: { id: patchTarget.id, version: patchTarget.version, extraPatch: { priority: 'low', tmp_field: 'x' }, updatedBy: 'pm' } }));
    assert.equal(patched.extra.owner, 'pm', 'patch keeps other fields');
    assert.equal(patched.extra.priority, 'low', 'patch overrides field');
    assert.equal(patched.extra.tmp_field, 'x');
    const patched2 = jsonText(await client.callTool({ name: 'update', arguments: { id: patchTarget.id, version: patched.version, extraPatch: { tmp_field: null }, updatedBy: 'pm' } }));
    assert.equal(patched2.extra.tmp_field, undefined, 'patch null deletes field');
    assert.equal(patched2.extra.owner, 'pm');

    // --- 新增：所有工具输出为纯 JSON，无 emoji 前缀 ---
    const createText = text(await client.callTool({ name: 'create', arguments: { title: '格式检查', category: '测试', dedupeKey: 'fmt-1' } }));
    assert.equal(createText.trim()[0], '{', 'tool output should be pure JSON');
    const listText = text(await client.callTool({ name: 'list', arguments: { keyword: '格式检查' } }));
    assert.equal(listText.trim()[0], '{', 'list output should be pure JSON');

    console.log('stdio: 24 tools + CRUD/idempotency/claim/progress/schema/lock/stats/lint/filters/patch/format/subtasks/insert/task-config/delete OK');
  } finally {
    await client.close();
    for (const suffix of ['', '-wal', '-shm']) {
      const p = dbPath + suffix;
      if (existsSync(p)) rmSync(p);
    }
  }
}

async function httpTests() {
  const dbPath = tmp('ledger-http');
  const port = 33831 + (process.pid % 100);
  const token = 'selftest-token-' + process.pid;
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: {
      ...process.env,
      LEDGER_TRANSPORT: 'http',
      LEDGER_HTTP_PORT: String(port),
      LEDGER_DB_PATH: dbPath,
      LEDGER_AUTH_TOKEN: token,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d.toString(); });
  child.stderr.on('data', (d) => { logs += d.toString(); });
  const base = `http://127.0.0.1:${port}`;
  const client = new Client({ name: 'ledger-http-selftest', version: '1.0.0' });
  try {
    await waitHealth(base + '/health');
    const unauth = await fetch(base + '/api/dashboard');
    assert.equal(unauth.status, 401, 'unauth should be 401');
    const health = await fetch(base + '/health');
    assert.equal(health.ok, true, 'health bypasses auth');
    const dash = await fetch(`${base}/dashboard?token=${encodeURIComponent(token)}`);
    assert.equal(dash.ok, true, 'dashboard with token');
    const dashHtml = await dash.text();
    assert.match(dashHtml, /Ledger Dashboard/);
    assert.match(dashHtml, /statusFilter|全部状态/, 'dashboard has status filter');
    assert.match(dashHtml, /sortBy/, 'dashboard has time sort');
    assert.match(dashHtml, /sub-strip/, 'dashboard has subtask strip');
    assert.match(dashHtml, /BASE_LABELS/, 'dashboard has Chinese field labels');
    const share = await fetch(`${base}/share?token=${encodeURIComponent(token)}`);
    assert.equal(share.ok, true, 'share with token');
    assert.match(await share.text(), /共享配置生成器/);

    const transport = new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    });
    await client.connect(transport);
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 24, 'HTTP exposes 24 tools');
    const created = jsonText(await client.callTool({ name: 'create', arguments: { title: 'HTTP 自测', category: '测试', amount: 1, createdBy: 'remote-agent' } }));
    assert.ok(created.id.startsWith('LE-'));
    const listed = jsonText(await client.callTool({ name: 'list', arguments: { keyword: 'HTTP' } }));
    assert.match(JSON.stringify(listed), /HTTP 自测/);

    // --- HTTP 侧：子任务进度进入 dashboard API ---
    await client.callTool({ name: 'set_schema', arguments: { taskId: 'subtask-http', schema: { subtasks: [
      { key: 's1', label: '甲', depends_on: [], required: true },
      { key: 's2', label: '乙', depends_on: ['s1'], required: true }
    ] } } });
    const httpParent = jsonText(await client.callTool({ name: 'create', arguments: { title: 'HTTP 子任务父条目', category: '测试', taskId: 'subtask-http' } }));
    await client.callTool({ name: 'subtask_list', arguments: { entryId: httpParent.id } });
    await client.callTool({ name: 'subtask_update', arguments: { entryId: httpParent.id, stepKey: 's1', status: 'done' } });
    await client.callTool({ name: 'subtask_update', arguments: { entryId: httpParent.id, stepKey: 's2', status: 'doing', percent: 50 } });
    const dashRes = await fetch(`${base}/api/dashboard?token=${encodeURIComponent(token)}`);
    const dashJson = await dashRes.json();
    const httpEntry = dashJson.find((x) => x.id === httpParent.id);
    assert.ok(httpEntry, 'dashboard contains subtask parent');
    assert.equal(httpEntry.subtaskTotal, 2);
    assert.equal(httpEntry.subtaskDone, 1);
    assert.equal(httpEntry.subtaskProgress, 75);
    assert.equal(httpEntry.subtasks.length, 2);
    assert.equal(httpEntry.progressAvg, 75);
    console.log('http: auth/health/dashboard/share + MCP tools + subtask progress OK');
  } catch (err) {
    console.error('http test logs:\n' + logs);
    throw err;
  } finally {
    try { await client.close(); } catch { /* ignore */ }
    child.kill('SIGTERM');
    await sleep(200);
    for (const suffix of ['', '-wal', '-shm']) {
      const p = dbPath + suffix;
      if (existsSync(p)) rmSync(p);
    }
  }
}

await stdioTests();
await httpTests();
console.log('ALL TESTS PASSED');
