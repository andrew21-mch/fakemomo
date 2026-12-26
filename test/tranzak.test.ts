import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { EngineOptions } from '../src/core/engine.js';
import { SCENARIOS } from '../src/core/scenarios.js';
import { call, sleep, startFakemomo, startReceiver, waitFor } from './receiver.js';

const headers = { authorization: 'Bearer anything' };
const EXPECTED_CALLBACKS = { success: 1, failed: 1, 'late-callback': 1, 'duplicate-callback': 3, 'early-callback': 1, 'no-callback': 0, stuck: 0 };

function charge(changes: Record<string, unknown> = {}) {
  return {
    amount: 2000,
    currencyCode: 'XAF',
    description: 'A plate of fufu and eru',
    mchTransactionRef: randomUUID().replaceAll('-', ''),
    mobileWalletNumber: '237699999999',
    ...changes,
  };
}

function web(changes: Record<string, unknown> = {}) {
  return charge({ mobileWalletNumber: undefined, returnUrl: 'https://shop.example/done?o=1', cancelUrl: 'https://shop.example/no', ...changes });
}

async function setup(t: TestContext, options: Partial<EngineOptions> = {}, respond?: (n: number) => number | Promise<number>) {
  const receiver = await startReceiver(t, respond);
  const { url, engine } = await startFakemomo(t, { callbackUrls: { tranzak: receiver.url }, ...options });
  const api = `${url}/tranzak/xp021/v1/request`;
  return {
    ...receiver,
    url,
    engine,
    api,
    charge: (json: unknown, extra = {}) => call(`${api}/create-mobile-wallet-charge`, { json, headers: { ...headers, ...extra } }),
    web: (json: unknown, extra = {}) => call(`${api}/create`, { json, headers: { ...headers, ...extra } }),
    details: async (id: string) => (await call(`${api}/details?requestId=${id}`, { headers })).body,
    press: (page: string, action: string) => fetch(page, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ action }) }),
    view: (page: string) => fetch(page, { redirect: 'manual' }),
  };
}

test('token: returned in the envelope, and its appId is used in payments', async (t) => {
  const s = await setup(t);
  const res = await call(`${s.url}/tranzak/auth/token`, { json: { appId: 'ap123', appKey: 'SAND_X' } });
  assert.equal(res.status, 200);
  const { token } = res.body.data;
  assert.ok(token);
  assert.deepEqual(res.body, { data: { scope: 'collections', appId: 'ap123', token, expiresIn: 7200 }, success: true });
  assert.equal((await s.charge(charge(), { authorization: `Bearer ${token}` })).body.data.appId, 'ap123');

  const bad = await call(`${s.url}/tranzak/auth/token`, { json: { appId: 'ap123' } });
  assert.deepEqual([bad.body.success, bad.body.errorCode], [false, 4001]);
});

test('mobile charge: in progress, paid, webhook', async (t) => {
  const s = await setup(t);
  const body = charge({ payerNote: 'Order 7', returnUrl: 'https://shop.example/o/7' });
  const res = await s.charge(body);
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  const { data } = res.body;
  assert.match(data.requestId, /^REQ\d{6}[A-Z0-9]{11}$/);
  assert.match(data.createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/);
  assert.equal(data.status, 'PAYMENT_IN_PROGRESS');
  assert.equal(data.amount, 2000);
  assert.equal(data.mchTransactionRef, body.mchTransactionRef);
  assert.deepEqual(data.links, { returnUrl: 'https://shop.example/o/7' });
  assert.equal(data.transactionId, undefined);
  assert.equal((await s.details(data.requestId)).data.status, 'PAYMENT_IN_PROGRESS');

  await waitFor(() => s.received.length === 1, 'the webhook');
  const hook = s.received[0]!.body;
  assert.equal(hook.name, 'Tranzak Payment Notification (TPN)');
  assert.equal(hook.version, '1.0');
  assert.equal(hook.eventType, 'REQUEST.COMPLETED');
  assert.equal(hook.merchantId, null);
  assert.equal(hook.appId, 'fakemomo');
  assert.equal(hook.resourceId, data.requestId);
  assert.equal(hook.authKey, 'hook-key');
  assert.match(hook.creationDateTime, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert.match(hook.webhookId, /^WHM/);
  const paid = (await s.details(data.requestId)).data;
  assert.equal(paid.status, 'SUCCESSFUL');
  for (const field of ['transactionId', 'transactionTime', 'fee', 'payer', 'merchant']) assert.ok(field in paid, field);
  assert.equal(paid.payer.accountId, '237699999999');
  assert.deepEqual(hook.resource, { ...paid, transactionStatus: 'SUCCESSFUL' });
});

test('failed: integer errorCode and errorMessage, default and configured', async (t) => {
  const s = await setup(t);
  await s.charge(charge({ mobileWalletNumber: '237670000002' }));
  await waitFor(() => s.received.length === 1, 'the first webhook');
  await call(`${s.url}/_fakemomo/scenario`, { json: { next: 'failed', failureReason: 'PAYER_INSUFF_BALANCE' } });
  await s.charge(charge());
  await waitFor(() => s.received.length === 2, 'the second webhook');
  const [first, second] = s.received.map((r) => r.body.resource);
  assert.deepEqual([first.status, first.errorCode, first.errorMessage], ['FAILED', 5002, 'SYSTEM_GENERAL_VALIDATION_ERROR']);
  assert.deepEqual([second.status, second.errorCode, second.errorMessage], ['FAILED', 1001, 'PAYER_INSUFF_BALANCE']);
  assert.equal(first.transactionId, undefined);
});

test('every scenario works for mobile charges', async (t) => {
  const s = await setup(t);
  const replies = await Promise.all(SCENARIOS.map((_, i) => s.charge(charge({ mobileWalletNumber: `23767000000${i + 1}` }))));
  assert.ok(replies.every((r) => r.body.data.status === 'PAYMENT_IN_PROGRESS'), 'the reply never gives the result away');
  await sleep(100);
  const late = replies[2]!.body.data.requestId;
  assert.equal((await s.details(late)).data.status, 'SUCCESSFUL');
  assert.equal(s.received.filter((r) => r.body.resourceId === late).length, 0, 'late webhook is not there yet');
  await sleep(350);
  for (const [i, name] of SCENARIOS.entries()) {
    const id = replies[i]!.body.data.requestId;
    assert.equal(s.received.filter((r) => r.body.resourceId === id).length, EXPECTED_CALLBACKS[name], name);
    const { status } = (await s.details(id)).data;
    assert.equal(status, name === 'failed' ? 'FAILED' : name === 'stuck' ? 'PAYMENT_IN_PROGRESS' : 'SUCCESSFUL', name);
  }
});

test('early-callback: the webhook arrives before the API response', async (t) => {
  let answered = false;
  const s = await setup(t, {}, async () => {
    await sleep(50);
    answered = true;
    return 200;
  });
  await s.charge(charge({ mobileWalletNumber: '237670000005' }));
  assert.equal(answered, true);
  assert.equal(s.received[0]!.body.resource.status, 'SUCCESSFUL');
});

test('web redirect: Pay runs the scenario, then returns to the shop', async (t) => {
  const s = await setup(t, { settleMs: 150 });
  const { data } = (await s.web(web({ description: '<b>Soup</b>' }))).body;
  assert.equal(data.status, 'PENDING');
  const page = data.links.paymentAuthUrl;
  assert.equal(page, `${s.url}/tranzak/pay/${data.requestId}`);
  const html = await (await s.view(page)).text();
  assert.match(html, /&lt;b&gt;Soup/);
  assert.match(html, /value="pay"[\s\S]*value="cancel"/);
  await sleep(200);
  assert.equal((await s.details(data.requestId)).data.status, 'PENDING', 'waits for the payer');

  assert.equal((await s.press(page, 'pay')).status, 303);
  await s.press(page, 'pay');
  await s.press(page, 'cancel');
  assert.equal((await s.details(data.requestId)).data.status, 'PAYMENT_IN_PROGRESS');
  assert.match(await (await s.view(page)).text(), /Waiting for the payment/);
  await waitFor(() => s.received.length === 1, 'the webhook');
  const back = await s.view(page);
  assert.deepEqual([back.status, back.headers.get('location')], [302, 'https://shop.example/done?o=1']);
  await sleep(200);
  assert.equal(s.received.length, 1, 'pressed twice, paid once');
});

test('web redirect: every scenario works through the header', async (t) => {
  const s = await setup(t);
  const ids = await Promise.all(
    SCENARIOS.map(async (name) => {
      const { data } = (await s.web(web(), { 'x-fakemomo-scenario': name })).body;
      await s.press(data.links.paymentAuthUrl, 'pay');
      return data.requestId;
    }),
  );
  await sleep(450);
  SCENARIOS.forEach((name, i) => {
    assert.equal(s.received.filter((r) => r.body.resourceId === ids[i]).length, EXPECTED_CALLBACKS[name], name);
  });
});

test('web redirect: Cancel goes to cancelUrl without a webhook', async (t) => {
  const s = await setup(t);
  const { data } = (await s.web(web())).body;
  const page = data.links.paymentAuthUrl;
  await s.press(page, 'cancel');
  assert.equal((await s.view(page)).headers.get('location'), 'https://shop.example/no');
  await s.press(page, 'pay');
  await sleep(120);
  assert.equal((await s.details(data.requestId)).data.status, 'CANCELLED_BY_PAYER');
  assert.equal(s.received.length, 0);

  const plain = (await s.web(web({ cancelUrl: undefined }))).body.data.links.paymentAuthUrl;
  await s.press(plain, 'cancel');
  assert.match(await (await s.view(plain)).text(), /Payment cancelled/);
});

test('callbackUrl in the request wins over the CLI option', async (t) => {
  const s = await setup(t);
  const other = await startReceiver(t);
  await s.charge(charge({ callbackUrl: other.url }));
  await waitFor(() => other.received.length === 1, 'the webhook');
  assert.equal(s.received.length, 0);
});

test('a failed webhook is not retried, but can be resent', async (t) => {
  const s = await setup(t, {}, (n) => (n === 1 ? 500 : 200));
  const { data } = (await s.charge(charge())).body;
  await sleep(200);
  assert.equal(s.received.length, 1);
  const resend = await call(`${s.url}/_fakemomo/payments/tranzak/${data.requestId}/resend`, { json: {} });
  assert.equal(resend.body.delivered, true);
});

test('a repeated mchTransactionRef is refused', async (t) => {
  const s = await setup(t);
  const body = charge();
  await s.charge(body);
  const again = await s.charge(body);
  assert.equal(again.body.success, false);
  assert.deepEqual(again.body.data, {});
  assert.equal(s.engine.list().length, 1);
  await call(`${s.url}/_fakemomo/reset`, { method: 'POST' });
  assert.equal((await s.charge(body)).body.success, true, 'usable again after a reset');
  assert.equal((await s.web(web({ mchTransactionRef: undefined }))).body.success, true);
  assert.equal((await s.web(web({ mchTransactionRef: undefined }))).body.success, true, 'no reference is not a repeat');
});

test('validation errors use the envelope', async (t) => {
  const s = await setup(t);
  const cases: [string, Record<string, unknown>, number][] = [
    ['no amount', { amount: undefined }, 5002],
    ['no currency', { currencyCode: undefined }, 5002],
    ['no description', { description: '' }, 5002],
    ['no phone', { mobileWalletNumber: undefined }, 5002],
    ['no reference', { mchTransactionRef: undefined }, 5002],
    ['text amount', { amount: '2000' }, 5002],
    ['zero', { amount: 0 }, 3007],
    ['currency', { currencyCode: 'XAsF' }, 0],
    ['phone without 237', { mobileWalletNumber: '680657567' }, 5002],
    ['long reference', { mchTransactionRef: 'x'.repeat(33) }, 5002],
    ['long note', { payerNote: 'x'.repeat(33) }, 5002],
    ['script returnUrl', { returnUrl: 'javascript:alert(1)' }, 5002],
    ['bad callbackUrl', { callbackUrl: 'nope' }, 5002],
  ];
  for (const [name, changes, code] of cases) {
    const res = await s.charge(charge(changes));
    assert.equal(res.body.success, false, name);
    assert.deepEqual(res.body.data, {}, name);
    assert.equal(res.body.errorCode, code, name);
    assert.ok(res.body.errorMsg, name);
  }
  assert.equal((await call(`${s.api}/create`, { raw: '{', headers })).body.errorCode, 5001);
  assert.equal((await s.details('REQ0')).success, false);
  const noToken = await call(`${s.api}/details?requestId=x`);
  assert.deepEqual([noToken.status, noToken.body.success, noToken.body.errorCode], [401, false, 401]);
  assert.equal(s.engine.list().length, 0);
});
