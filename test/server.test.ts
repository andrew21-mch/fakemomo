import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { call, sleep, startFakemomo, startReceiver, waitFor } from './receiver.js';

function deposit(phoneNumber = '237699999999') {
  return {
    depositId: randomUUID() as string,
    amount: '500',
    currency: 'XAF',
    payer: { type: 'MMO', accountDetails: { phoneNumber, provider: 'ORANGE_CMR' } },
  };
}
const headers = { authorization: 'Bearer top-secret-token' };

test('GET /payments lists payments and callback attempts, without secrets', async (t) => {
  const receiver = await startReceiver(t);
  const { url } = await startFakemomo(t, { callbackUrls: { pawapay: `${receiver.url}?key=hidden` } });
  const body = deposit('237670000002');
  await call(`${url}/pawapay/v2/deposits`, { json: body, headers });
  await waitFor(() => receiver.received.length === 1, 'the callback');
  await sleep(30);
  const res = await call(`${url}/_fakemomo/payments`);
  assert.equal(res.status, 200);
  const [payment] = res.body.payments;
  assert.equal(payment.id, body.depositId);
  assert.equal(payment.gateway, 'pawapay');
  assert.equal(payment.scenario, 'failed');
  assert.equal(payment.state, 'failed');
  assert.equal(payment.status, 'FAILED');
  assert.equal(payment.failureReason, 'PAYMENT_NOT_APPROVED');
  assert.equal(payment.callbackUrl, receiver.url);
  assert.equal(payment.deliveries[0].httpStatus, 200);
  assert.doesNotMatch(JSON.stringify(res.body), /top-secret-token|hidden/);
});

test('POST /scenario sets default, next and failure reason', async (t) => {
  const { url, engine } = await startFakemomo(t);
  const set = (json: unknown) => call(`${url}/_fakemomo/scenario`, { json });
  assert.deepEqual((await set({ default: 'failed', failureReason: 'PAYER_NOT_FOUND' })).body, {
    default: 'failed',
    next: null,
    failureReason: 'PAYER_NOT_FOUND',
  });
  assert.equal((await set({ next: 'stuck' })).body.next, 'stuck');
  const ids = [deposit(), deposit()];
  for (const json of ids) await call(`${url}/pawapay/v2/deposits`, { json, headers });
  assert.deepEqual(ids.map((d) => engine.get('pawapay', d.depositId)?.scenario), ['stuck', 'failed']);

  for (const bad of [{ default: 'nope' }, { next: 1 }, { failureReason: 'NOPE' }, { other: 1 }, []]) {
    assert.equal((await set(bad)).status, 400, JSON.stringify(bad));
  }
});

test('POST /reset clears payments and stops pending callbacks', async (t) => {
  const receiver = await startReceiver(t);
  const { url } = await startFakemomo(t, { callbackUrls: { pawapay: receiver.url } });
  const body = deposit();
  await call(`${url}/pawapay/v2/deposits`, { json: body, headers });
  assert.equal((await call(`${url}/_fakemomo/reset`, { method: 'POST' })).status, 200);
  await sleep(120);
  assert.equal(receiver.received.length, 0);
  assert.deepEqual((await call(`${url}/_fakemomo/payments`)).body, { payments: [] });
  const again = await call(`${url}/pawapay/v2/deposits`, { json: body, headers });
  assert.equal(again.body.status, 'ACCEPTED', 'the same id can be used after a reset');
});

test('control POSTs need Content-Type: application/json', async (t) => {
  const { url } = await startFakemomo(t);
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'text/plain; application/json']) {
    const res = await call(`${url}/_fakemomo/reset`, { raw: '{}', headers: { 'content-type': type } });
    assert.equal(res.status, 415, type);
  }
  const ok = await call(`${url}/_fakemomo/reset`, { raw: '{}', headers: { 'content-type': 'application/json; charset=utf-8' } });
  assert.equal(ok.status, 200);
  const preflight = await fetch(`${url}/_fakemomo/reset`, { method: 'OPTIONS' });
  assert.equal(preflight.status, 404);
  assert.equal(preflight.headers.get('access-control-allow-origin'), null);
});

test('invalid JSON, large bodies, bad headers and unknown routes give clean errors', async (t) => {
  const { url } = await startFakemomo(t);
  assert.deepEqual(await call(`${url}/_fakemomo/scenario`, { raw: '{oops' }), { status: 400, body: { error: 'invalid JSON' } });
  const big = 'x'.repeat(1024 * 1024 + 1);
  assert.equal((await call(`${url}/pawapay/v2/deposits`, { raw: big, headers })).status, 413);
  const atLimit = JSON.stringify('x'.repeat(1024 * 1024 - 2));
  assert.equal((await call(`${url}/pawapay/v2/deposits`, { raw: atLimit, headers })).status, 400);
  const badScenario = await call(`${url}/pawapay/v2/deposits`, {
    json: deposit(),
    headers: { ...headers, 'x-fakemomo-scenario': 'sucess' },
  });
  assert.equal(badScenario.status, 400);
  assert.match(badScenario.body.error, /must be one of/);
  for (const path of ['/', '/nope', '/pawapay', '/pawapay/v2/payouts', '/_fakemomo/nope', '/_fakemomo/payments/pawapay/x/resend']) {
    const res = await call(url + path, { json: {} });
    assert.equal(res.status, 404, path);
    assert.ok(res.body.error, path);
  }
});
