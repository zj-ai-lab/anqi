import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'anjian-closed-on-http-'));
const port = 39917;
const child = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: {
    ...process.env,
    DB_PATH: path.join(scratch, 'db.sqlite'),
    PORT: String(port),
    HOST: '127.0.0.1',
    NODE_ENV: 'test',
    ANJIAN_UNSAFE_NO_AUTH: '1',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
});

const request = async (url, options = {}) => {
  const response = await fetch(`http://127.0.0.1:${port}${url}`, {
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { response, json };
};

for (let i = 0; i < 80; i++) {
  try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 100));
}

try {
  const created = await request('/api/cases', {
    method: 'POST',
    body: JSON.stringify({ name: '结案日期测试案（虚构）', procedure: '一审', accepted_at: '2023-03-15' }),
  });
  assert.equal(created.response.status, 200, '建案应成功');
  const id = created.json.id;

  const closeDefault = await request(`/api/cases/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'closed' }),
  });
  assert.equal(closeDefault.response.status, 200);
  assert.match(closeDefault.json.closed_on, /^\d{4}-\d{2}-\d{2}$/, '改已结未给日期时默认今天');

  const reopen = await request(`/api/cases/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'active' }),
  });
  assert.equal(reopen.response.status, 200);
  assert.equal(reopen.json.closed_on, '', '离开已结应清空结案日期');

  const badEarly = await request(`/api/cases/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'closed', closed_on: '2023-03-01' }),
  });
  assert.equal(badEarly.response.status, 400);
  assert.match(badEarly.json.error, /收案/);

  const badFuture = await request(`/api/cases/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'closed', closed_on: '2099-01-01' }),
  });
  assert.equal(badFuture.response.status, 400);
  assert.match(badFuture.json.error, /晚于今天|今天/);

  const closed = await request(`/api/cases/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'closed', closed_on: '2023-03-20' }),
  });
  assert.equal(closed.response.status, 200);
  assert.equal(closed.json.closed_on, '2023-03-20');

  const leaveClears = await request(`/api/cases/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'shelved', closed_on: '2023-03-21' }),
  });
  assert.equal(leaveClears.response.status, 200);
  assert.equal(leaveClears.json.status, 'shelved');
  assert.equal(leaveClears.json.closed_on, '', '离开已结时即使带上 closed_on 也清空');

  const activeId = (await request('/api/cases', {
    method: 'POST',
    body: JSON.stringify({ name: '在办不可写结案日（虚构）', procedure: '一审' }),
  })).json.id;
  const onlyDateOnActive = await request(`/api/cases/${activeId}`, {
    method: 'PATCH',
    body: JSON.stringify({ closed_on: '2023-03-21' }),
  });
  assert.equal(onlyDateOnActive.response.status, 400);
  assert.match(onlyDateOnActive.json.error, /已结/);

  // 回到已结后只改结案日
  await request(`/api/cases/${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'closed', closed_on: '2023-03-20' }) });
  const editDate = await request(`/api/cases/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ closed_on: '2023-04-01' }),
  });
  assert.equal(editDate.response.status, 200);
  assert.equal(editDate.json.closed_on, '2023-04-01');

  const clearClosedOn = await request(`/api/cases/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ closed_on: '' }),
  });
  assert.equal(clearClosedOn.response.status, 400);
  assert.match(clearClosedOn.json.error, /须填写结案日期/);
  assert.equal((await request(`/api/cases/${id}`)).json.case.closed_on, '2023-04-01', '清空结案日不得落库');

  const lateAccepted = await request(`/api/cases/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ accepted_at: '2023-05-01' }),
  });
  assert.equal(lateAccepted.response.status, 400);
  assert.match(lateAccepted.json.error, /收案日期/);

  const leaveAgain = await request(`/api/cases/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'active' }),
  });
  assert.equal(leaveAgain.response.status, 200);
  assert.equal(leaveAgain.json.closed_on, '', '离开已结后 closed_on 须清空');

  const createdClosed = await request('/api/cases', {
    method: 'POST',
    body: JSON.stringify({
      name: '直接建已结旧案（虚构）',
      procedure: '一审',
      status: 'closed',
      accepted_at: '2023-03-15',
      closed_on: '2023-03-20',
    }),
  });
  assert.equal(createdClosed.response.status, 200);
  assert.equal(createdClosed.json.status, 'closed');
  assert.equal(createdClosed.json.closed_on, '2023-03-20');

  const stats = await request('/api/stats');
  assert.equal(stats.response.status, 200);
  assert.equal(stats.json.cases.closed_this_year, 0, '2023 结案不得计入今年结案数');
  assert.ok(Array.isArray(stats.json.trend.closed));
  assert.ok(stats.json.trend.closed.every((n) => Number(n) === 0), '近 6 个月结案趋势应全为 0（旧结案日）');

  console.log('case closed_on http: default/clear/validate/create/stats ok');
} finally {
  child.kill('SIGTERM');
  await new Promise((resolve) => child.once('exit', resolve));
}
