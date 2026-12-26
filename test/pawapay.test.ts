import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { EngineOptions } from '../src/core/engine.js';
import { call, sleep, startFakemomo, startReceiver, waitFor } from './receiver.js';
import type { TestContext } from 'node:test';

const auth = { authorization: 'Bearer anything' };

function deposit(changes: Record<string, unknown> = {}, account: Record<string, unknown> = {}) {
  return {
    depositId: randomUUID() as string,
    amount: '500',
    currency: 'XAF',
    payer: { type: 'MMO', accountDetails: { phoneNumber: '237699999999', provider: 'MTN_MOMO_CMR', ...account } },
    ...changes,
  };
}

async function setup(t: TestContext, respond?: (n: number) => number | Promise<number>, options: Partial<EngineOptions> = {}) {
  const receiver = await startReceiver(t, respond);
  const { url, engine } = await startFakemomo(t, { callbackUrls: { pawapay: receiver.url }, ...options });
  const api = `${url}/pawapay/v2/deposits`;
  return {
    ...receiver,
    base: url,
    api,
    engine,
    send: (json: unknown, headers: Record<string, string> = {}) => call(api, { json, headers: { ...auth, ...headers } }),
    check: async (id: string) => (await call(`${api}/${id}`, { headers: auth })).body,
    deliveries: (id: string) => engine.get('pawapay', id)?.deliveries ?? [],
  };
}

const CREATED = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

test('success: accepted, processing, completed, one callback', async (t) => {
  const s = await setup(t, undefined, { settleMs: 300 });
  const body = deposit({
    clientReferenceId: 'INV-1',
    customerMessage: 'Order 42',
    metadata: [{ orderId: 'ORD-1' }, { customerId: 'c@example.com', isPII: true }],
  });
  const res = await s.send(body);
  assert.equal(res.status, 200);
  assert.match(res.body.created, CREATED);
  const { created } = res.body;
  assert.deepEqual(res.body, { depositId: body.depositId, status: 'ACCEPTED', nextStep: 'FINAL_STATUS', created });

  const base = {
    depositId: body.depositId,
    amount: '500',
    currency: 'XAF',
    country: 'CMR',
    payer: body.payer,
    customerMessage: 'Order 42',
    clientReferenceId: 'INV-1',
    created,
    metadata: { orderId: 'ORD-1', customerId: 'c@example.com' },
  };
  assert.deepEqual(await s.check(body.depositId), { status: 'FOUND', data: { ...base, status: 'ACCEPTED' } });
  await sleep(180);
  assert.deepEqual(await s.check(body.depositId), { status: 'FOUND', data: { ...base, status: 'PROCESSING' } });

  await waitFor(() => s.received.length === 1, 'the callback');
  const callback = s.received[0]!;
  assert.equal(callback.method, 'POST');
  assert.equal(callback.headers['content-type'], 'application/json');
  const { providerTransactionId } = callback.body;
  assert.ok(providerTransactionId);
  assert.deepEqual(callback.body, { ...base, status: 'COMPLETED', providerTransactionId });
  assert.deepEqual(await s.check(body.depositId), { status: 'FOUND', data: callback.body });
  await sleep(100);
  assert.equal(s.received.length, 1);
});

test('failed: default reason, then a configured one', async (t) => {
  const s = await setup(t);
  await s.send(deposit(), { 'x-fakemomo-scenario': 'failed' });
  await waitFor(() => s.received.length === 1, 'the first callback');
  assert.equal(s.received[0]!.body.status, 'FAILED');
  assert.equal(s.received[0]!.body.providerTransactionId, undefined);
  assert.deepEqual(s.received[0]!.body.failureReason, {
    failureCode: 'PAYMENT_NOT_APPROVED',
    failureMessage: 'The customer did not approve the authorisation for this payment',
  });

  await call(`${s.base}/_fakemomo/scenario`, { json: { next: 'failed', failureReason: 'INSUFFICIENT_BALANCE' } });
  await s.send(deposit());
  await waitFor(() => s.received.length === 2, 'the second callback');
  assert.equal(s.received[1]!.body.failureReason.failureCode, 'INSUFFICIENT_BALANCE');
  await s.send(deposit());
  await waitFor(() => s.received.length === 3, 'the third callback');
  assert.equal(s.received[2]!.body.status, 'COMPLETED');
});

test('late-callback: completed long before the callback', async (t) => {
  const s = await setup(t);
  const body = deposit({}, { phoneNumber: '237670000003' });
  await s.send(body);
  await sleep(120);
  assert.equal((await s.check(body.depositId)).data.status, 'COMPLETED');
  assert.equal(s.received.length, 0);
  await waitFor(() => s.received.length === 1, 'the late callback');
});

test('duplicate-callback: two together, a third shortly after', async (t) => {
  const s = await setup(t);
  const body = deposit({}, { phoneNumber: '237670000004' });
  await s.send(body);
  await waitFor(() => s.received.length === 3, 'three callbacks');
  await sleep(100);
  assert.equal(s.received.length, 3);
  const [a, b, c] = s.received as [any, any, any];
  assert.deepEqual(a.body, b.body);
  assert.deepEqual(a.body, c.body);
  assert.ok(b.at - a.at < 40, 'first two arrive together');
  assert.ok(c.at - b.at >= 30, 'third arrives later');
});

test('early-callback: arrives before the API response', async (t) => {
  let answered = 0;
  const s = await setup(t, async () => {
    await sleep(50);
    answered = Date.now();
    return 200;
  });
  const body = deposit({}, { phoneNumber: '237670000005' });
  const res = await s.send(body);
  assert.ok(answered > 0 && answered <= Date.now(), 'receiver finished first');
  assert.equal(s.received[0]!.body.status, 'COMPLETED');
  assert.equal(res.body.status, 'ACCEPTED');
});

test('no-callback: completed, nothing sent until a resend', async (t) => {
  const s = await setup(t);
  const body = deposit({}, { phoneNumber: '237670000006' });
  await s.send(body);
  await sleep(150);
  assert.equal((await s.check(body.depositId)).data.status, 'COMPLETED');
  assert.equal(s.received.length, 0);
  const resend = await call(`${s.base}/_fakemomo/payments/pawapay/${body.depositId}/resend`, { json: {} });
  assert.equal(resend.status, 200);
  assert.equal(resend.body.kind, 'resend');
  assert.equal(resend.body.httpStatus, 200);
  assert.equal(s.received.length, 1);
});

test('stuck: stays in PROCESSING and cannot be resent', async (t) => {
  const s = await setup(t);
  const body = deposit({}, { phoneNumber: '237670000007' });
  await s.send(body);
  await sleep(150);
  assert.equal((await s.check(body.depositId)).data.status, 'PROCESSING');
  assert.equal(s.received.length, 0);
  assert.equal((await call(`${s.base}/_fakemomo/payments/pawapay/${body.depositId}/resend`, { json: {} })).status, 409);
});

test('retries: 8 attempts, and only HTTP 200 counts as delivered', async (t) => {
  const s = await setup(t, (n) => [500, 201, 204, 302, 404, 503, 202, 500][n - 1] ?? 200);
  const body = deposit();
  await s.send(body);
  await waitFor(() => s.deliveries(body.depositId).length === 8, '8 attempts');
  await sleep(80);
  assert.equal(s.received.length, 8);
  assert.deepEqual(s.deliveries(body.depositId).map((d) => d.attempt), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.ok(s.deliveries(body.depositId).every((d) => !d.delivered));
});

test('retry waits follow 1,1,3,5,5,5,5 minutes', async (t) => {
  // 1 minute becomes 60ms.
  const s = await setup(t, () => 500, { retrySpeed: 1000 });
  const body = deposit();
  await s.send(body);
  await waitFor(() => s.received.length === 8, '8 attempts');
  const gaps = s.received.slice(1).map((r, i) => r.at - s.received[i]!.at);
  [60, 60, 180, 300, 300, 300, 300].forEach((expected, i) => {
    assert.ok(gaps[i]! >= expected - 2 && gaps[i]! < expected + 55, `gap ${i + 1} was ${gaps[i]}ms, expected ${expected}ms`);
  });
});

test('retries stop after the first 200', async (t) => {
  const s = await setup(t, (n) => (n < 3 ? 500 : 200));
  const body = deposit();
  await s.send(body);
  await waitFor(() => s.received.length === 3, '3 attempts');
  await sleep(80);
  assert.equal(s.received.length, 3);
  assert.equal(s.deliveries(body.depositId)[2]?.delivered, true);
});

test('repeated depositId is ignored', async (t) => {
  const s = await setup(t);
  const body = deposit();
  await s.send(body);
  const again = await s.send({ ...body, amount: '900' });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, { depositId: body.depositId, status: 'DUPLICATE_IGNORED' });
  await sleep(150);
  assert.equal(s.received.length, 1);
  assert.equal(s.received[0]!.body.amount, '500');
});

test('unknown deposit is NOT_FOUND', async (t) => {
  const s = await setup(t);
  assert.deepEqual(await s.check(randomUUID()), { status: 'NOT_FOUND' });
});

test('missing token gives 401 NO_AUTHENTICATION on both routes', async (t) => {
  const s = await setup(t);
  const body = deposit();
  for (const authorization of ['', 'Bearer', 'Basic abc']) {
    const res = await call(s.api, { json: body, headers: { authorization } });
    assert.equal(res.status, 401);
    assert.equal(res.body.depositId, body.depositId);
    assert.equal(res.body.status, 'REJECTED');
    assert.equal(res.body.failureReason.failureCode, 'NO_AUTHENTICATION');
  }
  const res = await call(`${s.api}/${body.depositId}`);
  assert.equal(res.status, 401);
  assert.equal(res.body.failureReason.failureCode, 'NO_AUTHENTICATION');
});

test('validation errors', async (t) => {
  const s = await setup(t);
  const noAccount = { type: 'MMO' };
  const cases: [string, unknown, number, string, string?][] = [
    ['no depositId', deposit({ depositId: undefined }), 400, 'MISSING_PARAMETER', 'depositId'],
    ['no amount', deposit({ amount: undefined }), 400, 'MISSING_PARAMETER', 'amount'],
    ['no currency', deposit({ currency: null }), 400, 'MISSING_PARAMETER', 'currency'],
    ['no payer', deposit({ payer: undefined }), 400, 'MISSING_PARAMETER', 'payer'],
    ['no accountDetails', deposit({ payer: noAccount }), 400, 'MISSING_PARAMETER', 'accountDetails'],
    ['no phone', deposit({}, { phoneNumber: undefined }), 400, 'MISSING_PARAMETER', 'phoneNumber'],
    ['no provider', deposit({}, { provider: undefined }), 400, 'MISSING_PARAMETER', 'provider'],
    ['bad UUID', deposit({ depositId: '123' }), 400, 'INVALID_PARAMETER', 'depositId'],
    ['number amount', deposit({ amount: 500 }), 400, 'INVALID_PARAMETER', 'amount'],
    ['text amount', deposit({ amount: 'abc' }), 400, 'INVALID_PARAMETER', 'amount'],
    ['leading zero', deposit({ amount: '0500' }), 400, 'INVALID_PARAMETER', 'amount'],
    ['bad payer', deposit({ payer: 'me' }), 400, 'INVALID_PARAMETER', 'payer'],
    ['payer type', deposit({ payer: { ...deposit().payer, type: 'BANK' } }), 400, 'INVALID_PARAMETER', 'type'],
    ['number phone', deposit({}, { phoneNumber: 237699999999 }), 400, 'INVALID_PARAMETER', 'phoneNumber'],
    ['long message', deposit({ customerMessage: 'x'.repeat(23) }), 400, 'INVALID_PARAMETER', 'customerMessage'],
    ['body is a list', [], 400, 'INVALID_INPUT'],
    ['decimals', deposit({ amount: '10.5' }), 200, 'INVALID_AMOUNT'],
    ['currency', deposit({ currency: 'USD' }), 200, 'INVALID_CURRENCY'],
    ['short phone', deposit({}, { phoneNumber: '23769999' }), 200, 'INVALID_PHONE_NUMBER'],
    ['plus sign', deposit({}, { phoneNumber: '+237699999999' }), 200, 'INVALID_PHONE_NUMBER'],
    ['provider', deposit({}, { provider: 'MTN_MOMO_XXX' }), 200, 'INVALID_PROVIDER'],
    ['zero', deposit({ amount: '0' }), 200, 'AMOUNT_OUT_OF_BOUNDS'],
    ['too much', deposit({ amount: '1000001' }), 200, 'AMOUNT_OUT_OF_BOUNDS'],
  ];
  for (const [name, body, status, code, parameter] of cases) {
    const res = await s.send(body);
    assert.equal(res.status, status, name);
    assert.equal(res.body.status, 'REJECTED', name);
    assert.equal(res.body.failureReason.failureCode, code, name);
    assert.ok(res.body.failureReason.failureMessage, name);
    if (parameter) assert.ok(res.body.failureReason.failureMessage.includes(`'${parameter}'`), name);
  }
  const broken = await call(s.api, { raw: '{"depositId":', headers: auth });
  assert.equal(broken.status, 400);
  assert.equal(broken.body.failureReason.failureCode, 'INVALID_INPUT');
  assert.equal(s.engine.list().length, 0, 'rejected deposits are not stored');
});

test('rejected and repeated requests do not use up the next scenario', async (t) => {
  const s = await setup(t);
  const body = deposit();
  await s.send(body);
  await call(`${s.base}/_fakemomo/scenario`, { json: { next: 'stuck' } });
  await s.send(deposit({ currency: 'USD' }));
  await s.send(body);
  const last = deposit();
  await s.send(last);
  assert.equal(s.engine.get('pawapay', last.depositId)?.scenario, 'stuck');
});

test('without a callback URL the payment settles and the log says why', async (t) => {
  const s = await setup(t, undefined, { callbackUrls: {} });
  const body = deposit();
  await s.send(body);
  await waitFor(() => s.deliveries(body.depositId).length === 1, 'the log entry');
  await sleep(50);
  assert.equal(s.deliveries(body.depositId).length, 1);
  assert.equal(s.deliveries(body.depositId)[0]?.error, 'no callback URL configured');
  assert.equal((await s.check(body.depositId)).data.status, 'COMPLETED');
});
