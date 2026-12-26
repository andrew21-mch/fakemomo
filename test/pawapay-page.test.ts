import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { EngineOptions } from '../src/core/engine.js';
import { SCENARIOS } from '../src/core/scenarios.js';
import { call, sleep, startFakemomo, startReceiver, waitFor } from './receiver.js';

const headers = { authorization: 'Bearer anything' };
const RETURN = 'https://shop.example/done?team=1&p=2';

function session(changes: Record<string, unknown> = {}) {
  return {
    depositId: randomUUID() as string,
    returnUrl: RETURN,
    customerMessage: 'sshship Pro',
    amountDetails: { amount: '5000', currency: 'XAF' },
    language: 'FR',
    country: 'CMR',
    reason: 'Pro plan (monthly)',
    metadata: [{ paymentId: '7' }],
    ...changes,
  };
}

async function setup(t: TestContext, options: Partial<EngineOptions> = {}) {
  const receiver = await startReceiver(t);
  const { url, engine } = await startFakemomo(t, { callbackUrls: { pawapay: receiver.url }, ...options });
  const create = (json: unknown, extra = {}) => call(`${url}/pawapay/v2/paymentpage`, { json, headers: { ...headers, ...extra } });
  return {
    ...receiver,
    url,
    engine,
    create,
    open: async (json: unknown, extra = {}): Promise<string> => (await create(json, extra)).body.redirectUrl,
    view: (page: string) => fetch(page, { redirect: 'manual' }),
    pay: (page: string, form: Record<string, string> = {}) =>
      fetch(page, {
        method: 'POST',
        redirect: 'manual',
        body: new URLSearchParams({ phoneNumber: '237699999999', provider: 'MTN_MOMO_CMR', ...form }),
      }),
    check: async (id: string) => (await call(`${url}/pawapay/v2/deposits/${id}`, { headers })).body,
  };
}

test('page flow: nothing until Pay, then waiting, then back to the shop', async (t) => {
  const s = await setup(t, { settleMs: 200 });
  const body = session();
  const created = await s.create(body);
  assert.equal(created.status, 200);
  assert.deepEqual(Object.keys(created.body), ['redirectUrl']);
  const page: string = created.body.redirectUrl;
  assert.ok(page.startsWith(`${s.url}/pawapay/pay?token=`));

  const form = await s.view(page);
  assert.equal(form.status, 200);
  assert.match(form.headers.get('content-type') ?? '', /text\/html/);
  const html = await form.text();
  assert.match(html, /5000/);
  assert.match(html, /Pro plan \(monthly\)/);
  assert.deepEqual(await s.check(body.depositId), { status: 'NOT_FOUND' });

  const paid = await s.pay(page);
  assert.equal(paid.status, 303);
  assert.equal(new URL(paid.headers.get('location')!, page).href, page);
  assert.match(await (await s.view(page)).text(), /Waiting for the payment/);
  assert.equal((await s.check(body.depositId)).data.status, 'ACCEPTED');

  await waitFor(() => s.received.length === 1, 'the callback');
  const back = await s.view(page);
  assert.equal(back.status, 302);
  assert.equal(back.headers.get('location'), `${RETURN}&depositId=${body.depositId}`);

  const callback = s.received[0]!.body;
  assert.equal(callback.status, 'COMPLETED');
  assert.equal(callback.amount, '5000');
  assert.equal(callback.customerMessage, 'sshship Pro');
  assert.deepEqual(callback.metadata, { paymentId: '7' });
  assert.deepEqual(callback.payer.accountDetails, { phoneNumber: '237699999999', provider: 'MTN_MOMO_CMR' });
});

test('every scenario works from the page', async (t) => {
  const s = await setup(t);
  const expected = { success: 1, failed: 1, 'late-callback': 1, 'duplicate-callback': 3, 'early-callback': 1, 'no-callback': 0, stuck: 0 };
  const ids = await Promise.all(
    SCENARIOS.map(async (_, i) => {
      const body = session();
      await s.pay(await s.open(body), { phoneNumber: `67000000${i + 1}` }); // Local format, without 237.
      return body.depositId;
    }),
  );
  await sleep(450);
  for (const [i, name] of SCENARIOS.entries()) {
    const got = s.received.filter((r) => r.body.depositId === ids[i]);
    assert.equal(got.length, expected[name], name);
    const { status } = (await s.check(ids[i]!)).data;
    assert.equal(status, name === 'failed' ? 'FAILED' : name === 'stuck' ? 'PROCESSING' : 'COMPLETED', name);
  }
});

test('the scenario header is remembered, and "next" is used when Pay is pressed', async (t) => {
  const s = await setup(t);
  const a = session();
  const b = session();
  await call(`${s.url}/_fakemomo/scenario`, { json: { next: 'no-callback' } });
  await s.pay(await s.open(a, { 'x-fakemomo-scenario': 'stuck' }));
  await s.pay(await s.open(b));
  assert.equal(s.engine.get('pawapay', a.depositId)?.scenario, 'stuck');
  assert.equal(s.engine.get('pawapay', b.depositId)?.scenario, 'no-callback');
});

test('pressing Pay twice pays once', async (t) => {
  const s = await setup(t);
  const page = await s.open(session());
  await Promise.all([s.pay(page), s.pay(page)]);
  await sleep(150);
  assert.equal((await s.pay(page)).status, 303);
  assert.equal(s.received.length, 1);
  assert.equal(s.engine.list().length, 1);
});

test('the customer cannot change a fixed amount or phone, but can fill in free ones', async (t) => {
  const s = await setup(t);
  const fixed = session({ phoneNumber: '237688888888' });
  await s.pay(await s.open(fixed), { amount: '1' });
  const payment = s.engine.get('pawapay', fixed.depositId);
  assert.equal(payment?.amount, '5000');
  assert.equal(payment?.data.phoneNumber, '237688888888');

  const free = session({ amountDetails: undefined, country: undefined });
  const page = await s.open(free);
  for (const amount of ['', 'abc', '10.5', '0']) assert.equal((await s.pay(page, { amount })).status, 422, amount);
  assert.equal((await s.pay(page, { amount: '10', phoneNumber: '12' })).status, 422);
  assert.equal(s.engine.get('pawapay', free.depositId), undefined);
  assert.equal((await s.pay(page, { amount: '750' })).status, 303);
  assert.equal(s.engine.get('pawapay', free.depositId)?.amount, '750');
});

test('pages expire after 15 minutes, and are forgotten on reset', async (t) => {
  const s = await setup(t);
  const page = await s.open(session());
  await call(`${s.url}/_fakemomo/reset`, { method: 'POST' });
  assert.equal((await s.view(page)).status, 404);
  assert.equal((await s.pay(page)).status, 404);

  const second = await s.open(session());
  const real = Date.now;
  t.after(() => (Date.now = real));
  Date.now = () => real() + 15 * 60_000;
  assert.equal((await s.view(second)).status, 410);
  assert.equal((await s.pay(second)).status, 410);
  assert.equal(s.engine.list().length, 0);
});

test('request data is escaped on the page', async (t) => {
  const s = await setup(t);
  const page = await s.open(session({ reason: '<script>alert("x")</script>', returnUrl: 'https://shop.example/?a="><b>' }));
  assert.doesNotMatch(await (await s.view(page)).text(), /<script>/);
  await s.pay(page, { phoneNumber: '237670000007' });
  assert.doesNotMatch(await (await s.view(page)).text(), /"><b>/);
});

test('validation errors', async (t) => {
  const s = await setup(t);
  const cases: [string, Record<string, unknown>, number, string][] = [
    ['no depositId', { depositId: undefined }, 400, 'MISSING_PARAMETER'],
    ['no returnUrl', { returnUrl: undefined }, 400, 'MISSING_PARAMETER'],
    ['no currency', { amountDetails: { amount: '5' } }, 400, 'MISSING_PARAMETER'],
    ['amount without country', { country: undefined }, 400, 'MISSING_PARAMETER'],
    ['bad UUID', { depositId: 'x' }, 400, 'INVALID_PARAMETER'],
    ['script returnUrl', { returnUrl: 'javascript:alert(1)' }, 400, 'INVALID_PARAMETER'],
    ['relative returnUrl', { returnUrl: '/done' }, 400, 'INVALID_PARAMETER'],
    ['language', { language: 'DE' }, 400, 'INVALID_PARAMETER'],
    ['country', { country: 'CM' }, 400, 'INVALID_PARAMETER'],
    ['long reason', { reason: 'x'.repeat(51) }, 400, 'INVALID_PARAMETER'],
    ['number amount', { amountDetails: { amount: 5, currency: 'XAF' } }, 400, 'INVALID_PARAMETER'],
    ['decimals', { amountDetails: { amount: '5.5', currency: 'XAF' } }, 200, 'INVALID_AMOUNT'],
    ['limits', { amountDetails: { amount: '0', currency: 'XAF' } }, 200, 'AMOUNT_OUT_OF_BOUNDS'],
    ['currency', { amountDetails: { amount: '5', currency: 'USD' } }, 200, 'INVALID_CURRENCY'],
    ['phone', { phoneNumber: '123' }, 200, 'INVALID_PHONE_NUMBER'],
  ];
  for (const [name, changes, status, code] of cases) {
    const res = await s.create(session(changes));
    assert.equal(res.status, status, name);
    assert.equal(res.body.status, 'REJECTED', name);
    assert.equal(res.body.failureReason.failureCode, code, name);
  }
  assert.equal((await call(`${s.url}/pawapay/v2/paymentpage`, { json: session() })).status, 401);
});
