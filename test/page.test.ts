import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { GatewayRules } from '../src/core/engine.js';
import { SCENARIOS } from '../src/core/scenarios.js';
import { call, startFakemomo, startReceiver, waitFor } from './receiver.js';

const gateway: GatewayRules = {
  name: 'dummy',
  failureCodes: ['NOPE'],
  defaultFailure: 'NOPE',
  callback: { timeoutMs: 1000, retryDelaysMs: [60_000], isDelivered: (status) => status === 200 },
  callbackBody: () => ({}),
};

test('lists payments, newest first, with every callback attempt', async (t) => {
  const receiver = await startReceiver(t, (n) => (n === 1 ? 500 : 200));
  const { url, engine } = await startFakemomo(t, { callbackUrls: { dummy: receiver.url } });
  const get = async () => (await fetch(url)).text();
  assert.match(await get(), /No payments yet/);

  const payment = engine.create(gateway, { id: 'first', amount: '500', currency: 'XAF', scenario: 'failed' });
  await engine.start(payment);
  await waitFor(() => payment.deliveries.length === 2, 'two attempts');
  const stuck = engine.create(gateway, { id: 'second', amount: '700', currency: 'XAF', scenario: 'stuck' });
  await engine.start(stuck);

  const html = await get();
  assert.match(html, /500 XAF, dummy/);
  assert.match(html, /Scenario: failed\. Reason: NOPE\./);
  assert.match(html, /attempt 1: <span class="undelivered">not delivered<\/span>, HTTP 500/);
  assert.match(html, /attempt 2: delivered, HTTP 200/);
  assert.ok(html.indexOf('second') < html.indexOf('first'));
  const buttons = [...html.matchAll(/<button data-resend="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(buttons, ['/_fakemomo/payments/dummy/first/resend'], 'only final payments can be resent');
  assert.equal((await call(url + buttons[0], { json: {} })).body.delivered, true);
  assert.match(await get(), /Resent callback: delivered/);
});

test('the selector offers every scenario and shows the current default', async (t) => {
  const { url } = await startFakemomo(t);
  await call(`${url}/_fakemomo/scenario`, { json: { default: 'stuck' } });
  const html = await (await fetch(url)).text();
  assert.deepEqual([...html.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]), [...SCENARIOS]);
  assert.deepEqual([...html.matchAll(/<option value="([^"]+)" selected/g)].map((m) => m[1]), ['stuck']);
});

test('payment data is escaped, and only the page script may run', async (t) => {
  const { url, engine } = await startFakemomo(t);
  const evil = '"><script>alert(1)</script>';
  engine.create(gateway, { id: evil, amount: evil, currency: evil }).state = 'succeeded';
  const res = await fetch(url);
  const html = await res.text();
  assert.ok(!html.includes('<script>alert'));
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';
  const hash = createHash('sha256').update(script).digest('base64');
  const policy = res.headers.get('content-security-policy') ?? '';
  assert.ok(policy.includes(`script-src 'sha256-${hash}'`));
  assert.ok(policy.includes("default-src 'none'"));
});
