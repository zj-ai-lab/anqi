// cli/anqi（给外部 Agent 的 JSON 命令行）HTTP 回归：真实 server.js + 登录门 + 静态令牌。
// 验证：令牌鉴权与退出码、写操作默认预演不落库、--yes 才写、审计 actor 署名、
// 案件名称解析（唯一/多义）、事件录入由引擎派生期限、日期校验、配置文件权限检查、schema。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import passwordHash from '../src/lib/password-hash.cjs';

const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'anjian-anqi-cli-'));
const dbPath = path.join(scratch, 'db.sqlite');
const token = randomBytes(24).toString('hex');
const port = 39911;
const url = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: {
    ...process.env, DB_PATH: dbPath, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test',
    ANJIAN_UNSAFE_NO_AUTH: '', ANJIAN_USER: 'cli-test', ANJIAN_PASS_HASH: passwordHash.hashPassword(randomBytes(12).toString('hex')),
    ANJIAN_STATIC_TOKEN: token, ANJIAN_INTERNAL_KEY: randomBytes(24).toString('hex'), ANJIAN_TRUST_PROXY: 'false',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
});
let stderr = ''; child.stderr.on('data', (d) => { stderr += d; });

const missingConfig = path.join(scratch, 'no-such-config.json');
function anqi(args, env = {}, input) {
  const r = spawnSync(process.execPath, [path.join(root, 'cli/anqi'), ...args], {
    cwd: scratch, input, encoding: 'utf8',
    env: { PATH: process.env.PATH, ANQI_URL: url, ANQI_TOKEN: token, ANQI_ACTOR: 'cli:test-agent', ANQI_CONFIG: missingConfig, ...env },
  });
  const line = r.stdout.trim().split('\n').at(-1) || '';
  let json; try { json = JSON.parse(line); } catch { json = null; }
  return { code: r.status, json, stdout: r.stdout };
}

for (let i = 0; i < 80; i++) { try { if ((await fetch(`${url}/healthz`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 100)); }
try {
  // 鉴权与退出码
  let r = anqi(['status']);
  assert.equal(r.code, 0, r.stdout); assert.equal(r.json.ok, true); assert.ok(r.json.data.version);
  r = anqi(['status'], { ANQI_TOKEN: 'wrong-token' });
  assert.equal(r.code, 2); assert.equal(r.json.ok, false); assert.equal(r.json.error.status, 401);
  r = anqi(['status'], { ANQI_TOKEN: '' });
  assert.equal(r.code, 2); assert.match(r.json.error.message, /未配置令牌/);
  r = anqi(['status'], { ANQI_URL: 'http://127.0.0.1:1' });
  assert.equal(r.code, 4);
  r = anqi(['no-such-command']);
  assert.equal(r.code, 1);

  // schema 是机器可读的命令清单
  r = anqi(['schema']);
  assert.equal(r.code, 0); assert.ok(r.json.commands.some((c) => c.name === 'event add' && c.kind === 'write'));

  // 建案：默认预演不落库，--yes 才写
  r = anqi(['case', 'add', '--name', '张三诉李四借款纠纷（CLI）', '--client', '张三']);
  assert.equal(r.code, 0); assert.equal(r.json.dry_run, true); assert.equal(r.json.would.method, 'POST');
  assert.equal(anqi(['cases']).json.data.length, 0, '预演不得落库');
  r = anqi(['case', 'add', '--name', '张三诉李四借款纠纷（CLI）', '--client', '张三', '--yes']);
  assert.equal(r.code, 0, r.stdout); const caseId = r.json.data.id;
  anqi(['case', 'add', '--name', '王五诉赵六借款纠纷（CLI）', '--yes']);

  // 案件名称：唯一匹配可用，多义返回候选
  r = anqi(['case', '张三']);
  assert.equal(r.code, 0); assert.equal(r.json.data.case.id, caseId);
  r = anqi(['case', '借款纠纷']);
  assert.equal(r.code, 3); assert.equal(r.json.error.candidates.length, 2);

  // 待办：日期快捷写法、完成、日期校验
  r = anqi(['task', 'add', '起草上诉状', '--case', '张三', '--plan', 'tomorrow', '--due', '+2', '--yes']);
  assert.equal(r.code, 0, r.stdout); const taskId = r.json.data.id; assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(r.json.data.plan_date));
  r = anqi(['task', 'done', String(taskId), '--yes']);
  assert.equal(r.json.data.status, 'done');
  r = anqi(['task', 'add', 'x', '--due', '2026-02-30']);
  assert.equal(r.code, 1); assert.match(r.json.error.message, /不是合法日期/);

  // 事件录入 → 引擎派生期限（CLI 不自己算日期）
  r = anqi(['event', 'add', '--case', String(caseId), '--type', 'judgment_served', '--date', '2099-03-01', '--service', '直接送达', '--yes']);
  assert.equal(r.code, 0, r.stdout); assert.ok(r.json.data.derived.deadlines.length >= 1, '收到判决应派生上诉期');
  r = anqi(['deadlines', '--case', String(caseId)]);
  assert.ok(r.json.data.some((d) => /上诉/.test(d.name)));

  // 审计署名 = ANQI_ACTOR
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(dbPath, { readonly: true });
  const actors = db.prepare('SELECT DISTINCT actor FROM audit_log').all().map((x) => x.actor);
  db.close();
  assert.ok(actors.includes('cli:test-agent'), `audit actor 应含 cli:test-agent，实际 ${actors}`);

  // 配置文件：令牌只从 stdin 读入，文件 600；权限过宽拒读
  const cfg = path.join(scratch, 'cli.json');
  r = anqi(['config', 'set', '--url', url, '--token-stdin'], { ANQI_CONFIG: cfg, ANQI_TOKEN: '' }, token + '\n');
  assert.equal(r.code, 0); assert.equal(fs.statSync(cfg).mode & 0o777, 0o600);
  assert.equal(anqi(['status'], { ANQI_CONFIG: cfg, ANQI_TOKEN: '', ANQI_URL: '' }).code, 0);
  if (process.platform !== 'win32') {
    fs.chmodSync(cfg, 0o644);
    r = anqi(['status'], { ANQI_CONFIG: cfg, ANQI_TOKEN: '', ANQI_URL: '' });
    assert.equal(r.code, 2); assert.match(r.json.error.message, /权限过宽/);
  }
  r = anqi(['config', 'show'], { ANQI_CONFIG: cfg, ANQI_TOKEN: '' });
  assert.ok(!r.stdout.includes(token), 'config show 不得输出完整令牌');

  console.log('anqi CLI: token auth/exit codes, dry-run vs --yes, actor audit, case resolution, engine-derived deadlines, config perms passed');
} catch (error) {
  console.error(stderr.slice(-2000));
  throw error;
} finally {
  child.kill();
  fs.rmSync(scratch, { recursive: true, force: true });
}
