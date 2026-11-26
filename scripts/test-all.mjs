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
    assert.equal(names.length, 15, 'expect 15 tools, got ' + names.join(','));
    for (const n of ['create', 'list', 'get', 'update', 'delete', 'audit', 'approve', 'stats', 'claim', 'unclaim', 'log', 'progress', 'set_schema', 'schema', 'lint']) {
      assert.ok(names.includes(n), 'missing tool ' + n);
    }

    const created = jsonText(await client.callTool({ name: 'create', arguments: { title: '自测任务', category: '测试', amount: 12.34, taskId: 'selftest', createdBy: 'tester' } }));
    assert.ok(created.id.startsWith('LE-'), 'created id');
    assert.equal(created.amount, 12.34, 'amount in yuan');

    const dup = jsonText(await client.callTool({ name: 'create', arguments: { title: '自测任务', category: '测试', amount: 99, taskId: 'selftest', createdBy: 'other' } }));
    assert.equal(dup.id, created.id, 'idempotent create');

    const claimed = await client.callTool({ name: 'claim', arguments: { id: created.id, agent: 'architect' } });
    assert.equal(claimed.isError, undefined, 'claim ok');
    const conflict = await client.callTool({ name: 'claim', arguments: { id: created.id, agent: 'programmer' } });
    assert.equal(conflict.isError, true, 'second claim conflict');
    assert.match(text(conflict), /CONFLICT/);

    const logged = jsonText(await client.callTool({ name: 'log', arguments: { entryId: created.id, agent: 'architect', percent: 42, note: '方案完成' } }));
    assert.ok(logged.id.startsWith('PL-'), 'progress id');
    const progress = jsonText(await client.callTool({ name: 'progress', arguments: { entryId: created.id } }));
    assert.match(JSON.stringify(progress), /方案完成/);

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

    console.log('stdio: 15 tools + CRUD/idempotency/claim/progress/schema/lock/stats/lint/filters/patch/format OK');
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
    assert.match(dashHtml, /statusFilter/, 'dashboard has status filter');
    assert.match(dashHtml, /sortBy/, 'dashboard has time sort');
    const share = await fetch(`${base}/share?token=${encodeURIComponent(token)}`);
    assert.equal(share.ok, true, 'share with token');
    assert.match(await share.text(), /共享配置生成器/);

    const transport = new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    });
    await client.connect(transport);
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 15, 'HTTP exposes 15 tools');
    const created = jsonText(await client.callTool({ name: 'create', arguments: { title: 'HTTP 自测', category: '测试', amount: 1, createdBy: 'remote-agent' } }));
    assert.ok(created.id.startsWith('LE-'));
    const listed = jsonText(await client.callTool({ name: 'list', arguments: { keyword: 'HTTP' } }));
    assert.match(JSON.stringify(listed), /HTTP 自测/);
    console.log('http: auth/health/dashboard/share + MCP tools OK');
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
