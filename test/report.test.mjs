import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/server.mjs';

test('Подписанные запросы, версии отчёта и изоляция порталов', async t => {
  const a = { path: 'a', member: 'same', host: 'cloud.example', secret: 'a'.repeat(32), users: [7, 8], sales: [{ userId: 7, day: '2026-11-01', revenueMinor: 1250 }] };
  const b = { ...a, path: 'b', host: 'box.example', secret: 'b'.repeat(32), sales: [] };
  const app = createApp({ connections: [a, b], fixture: true });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => app.close());
  const url = 'http://127.0.0.1:' + app.address().port;
  const ts = Math.floor(Date.now() / 1000);
  function req(c, body, operation = 'call') {
    const raw = body ? JSON.stringify(body) : '';
    return fetch(url + '/' + c.path + '/api/mcp/' + operation, {
      method: body ? 'POST' : 'GET', body: body ? raw : undefined,
      headers: { 'X-Shef-Ts': String(ts), 'X-Shef-Member': c.member, 'X-Shef-Signature': createHmac('sha256', c.secret).update(ts + '.' + raw).digest('hex') }
    });
  }
  const body = (c, tool, args, user = 7) => ({ tool, args, ts, who: { host: c.host, member_id: c.member, user_id: user }, nonce: randomBytes(16).toString('hex') });
  async function call(c, tool, args, user) {
    const response = await req(c, body(c, tool, args, user));
    assert.equal(response.status, 200);
    const result = await response.json();
    return result.isError ? result._meta.code : JSON.parse(result.content[0].text);
  }
  assert.equal((await (await fetch(url + '/health')).json()).ready, true);
  const manifest = await (await req(a, null, 'manifest')).json();
  assert.equal(manifest.tools.length, 5);
  assert.doesNotMatch(JSON.stringify(manifest), /"pattern"/);
  const spec = { title: 'Продажи', from: '2026-11-01', to: '2026-11-30' };
  assert.equal((await call(a, 'bi_report_preview', spec)).revenueMinor, 1250);
  assert.deepEqual(await call(a, 'bi_report_list', {}), []);
  const saved = await call(a, 'bi_report_save', spec);
  assert.equal(saved.version, 1);
  assert.equal(await call(b, 'bi_report_get', { id: saved.id }), 'bi_404');
  assert.equal(await call(a, 'bi_report_get', { id: saved.id }, 8), 'bi_404');
  assert.equal((await call(a, 'bi_report_run', { id: saved.id, from: '2026-11-02' })).deals, 0);
  assert.equal((await call(a, 'bi_report_save', { ...spec, id: saved.id, version: 1 })).version, 2);
  assert.equal(await call(a, 'bi_report_save', { ...spec, id: saved.id, version: 1 }), 'bi_409');
  assert.equal((await req(b, body(a, 'bi_report_list', {}))).status, 401);
  const replay = body(a, 'bi_report_list', {});
  assert.equal((await req(a, replay)).status, 200);
  assert.equal((await req(a, replay)).status, 409);
});
