import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { EngineOptions } from '../src/core/engine.js';
import { SCENARIOS } from '../src/core/scenarios.js';
import { call, sleep, startFakemomo, startReceiver, waitFor } from './receiver.js';

const key = { 'ocp-apim-subscription-key': 'any-key' };
const auth = { ...key, authorization: 'Bearer anything', 'x-target-environment': 'sandbox' };

function payment(changes: Record<string, unknown> = {}, partyId = '237699999999') {
  return {
    amount: '100',
    currency: 'EUR',
    externalId: 'INV-7',
    payer: { partyIdType: 'MSISDN', partyId },
    payerMessage: 'Invoice 7',
    payeeNote: 'Thanks',
    ...changes,
  };
}

async function setup(t: TestContext, options: Partial<EngineOptions> = {}, respond?: (n: number) => number | Promise<number>) {
  const receiver = await startReceiver(t, respond);
  const { url, engine } = await startFakemomo(t, { callbackUrls: { mtn: receiver.url }, ...options });
  const api = `${url}/mtn/collection/v1_0/requesttopay`;
  return {
    ...receiver,
    url,
    engine,
    api,
    pay: (json: unknown, id: string = randomUUID(), extra: Record<string, string> = {}) =>
      call(api, { json, headers: { ...auth, 'x-reference-id': id, ...extra } }),
    check: (id: string) => call(`${api}/${id}`, { headers: auth }),
  };
}

test('provisioning and token', async (t) => {
  const { url } = await startFakemomo(t);
  const id = randomUUID();
  const create = (extra = {}) =>
    call(`${url}/mtn/v1_0/apiuser`, { json: { providerCallbackHost: 'clinic.com' }, headers: { ...key, 'x-reference-id': id, ...extra } });
  assert.deepEqual(await create(), { status: 201, body: undefined });
  const again = await create();
  assert.deepEqual([again.status, again.body.code], [409, 'RESOURCE_ALREADY_EXIST']);
  assert.equal((await create({ 'x-reference-id': 'nope' })).status, 400);

  const apiKey = await call(`${url}/mtn/v1_0/apiuser/${id}/apikey`, { method: 'POST', headers: key });
  assert.equal(apiKey.status, 201);
  assert.match(apiKey.body.apiKey, /^[0-9a-f]{32}$/);
  assert.equal((await call(`${url}/mtn/v1_0/apiuser/${randomUUID()}/apikey`, { method: 'POST', headers: key })).status, 404);

  const basic = (text: string) => ({ ...key, authorization: `Basic ${Buffer.from(text).toString('base64')}` });
  for (const path of ['token/', 'token']) {
    const token = await call(`${url}/mtn/collection/${path}`, { method: 'POST', headers: basic(`${id}:${apiKey.body.apiKey}`) });
    assert.equal(token.status, 200);
    assert.equal(token.body.access_token.split('.').length, 3);
    assert.deepEqual([token.body.token_type, token.body.expires_in], ['access_token', 3600]);
  }
  const bad = await call(`${url}/mtn/collection/token/`, { method: 'POST', headers: basic('no-key') });
  assert.equal(bad.status, 401);
  assert.ok(bad.body.error);
});

test('success: 202 without a body, PENDING, SUCCESSFUL, one callback', async (t) => {
  const s = await setup(t);
  const id = randomUUID();
  const body = payment();
  assert.deepEqual(await s.pay(body, id), { status: 202, body: undefined });
  assert.deepEqual(await s.check(id), { status: 200, body: { ...body, status: 'PENDING' } });

  await waitFor(() => s.received.length === 1, 'the callback');
  const callback = s.received[0]!;
  assert.equal(callback.method, 'POST');
  const { financialTransactionId } = callback.body;
  assert.match(financialTransactionId, /^\d+$/);
  assert.deepEqual(callback.body, { ...body, financialTransactionId, status: 'SUCCESSFUL' });
  assert.deepEqual((await s.check(id)).body, callback.body);
  assert.ok(!JSON.stringify(callback.body).includes(id), 'the callback has no reference ID');
});

test('failed: reason with code and message, default and configured', async (t) => {
  const s = await setup(t);
  await s.pay(payment({}, '237670000002'));
  await waitFor(() => s.received.length === 1, 'the first callback');
  assert.equal(s.received[0]!.body.status, 'FAILED');
  assert.equal(s.received[0]!.body.reason.code, 'APPROVAL_REJECTED');
  assert.equal(s.received[0]!.body.financialTransactionId, undefined);
  await call(`${s.url}/_fakemomo/scenario`, { json: { next: 'failed', failureReason: 'PAYER_NOT_FOUND' } });
  await s.pay(payment());
  await waitFor(() => s.received.length === 2, 'the second callback');
  assert.deepEqual(s.received[1]!.body.reason, { code: 'PAYER_NOT_FOUND', message: 'Payee does not exist' });
});

test('every scenario works', async (t) => {
  const s = await setup(t);
  const expected = { success: 1, failed: 1, 'late-callback': 1, 'duplicate-callback': 3, 'early-callback': 1, 'no-callback': 0, stuck: 0 };
  const ids = SCENARIOS.map(() => randomUUID() as string);
  const replies = await Promise.all(SCENARIOS.map((name, i) => s.pay(payment({ externalId: name }, `23767000000${i + 1}`), ids[i])));
  assert.ok(replies.every((r) => r.status === 202));
  const count = (name: string) => s.received.filter((r) => r.body.externalId === name).length;
  await sleep(100);
  assert.equal((await s.check(ids[2]!)).body.status, 'SUCCESSFUL');
  assert.equal(count('late-callback'), 0);
  await sleep(350);
  for (const [i, name] of SCENARIOS.entries()) {
    assert.equal(count(name), expected[name], name);
    const { status } = (await s.check(ids[i]!)).body;
    assert.equal(status, name === 'failed' ? 'FAILED' : name === 'stuck' ? 'PENDING' : 'SUCCESSFUL', name);
  }
});

test('early-callback: arrives before the 202', async (t) => {
  let answered = false;
  const s = await setup(t, {}, async () => {
    await sleep(50);
    answered = true;
    return 200;
  });
  assert.equal((await s.pay(payment({}, '237670000005'))).status, 202);
  assert.equal(answered, true);
});

test('X-Callback-Url wins over the CLI option', async (t) => {
  const s = await setup(t);
  const other = await startReceiver(t);
  await s.pay(payment(), randomUUID(), { 'x-callback-url': other.url });
  await waitFor(() => other.received.length === 1, 'the callback');
  assert.equal(s.received.length, 0);
});

test('a failed callback is not retried, but can be resent', async (t) => {
  const s = await setup(t, {}, (n) => (n === 1 ? 500 : 200));
  const id = randomUUID();
  await s.pay(payment(), id);
  await sleep(200);
  assert.equal(s.received.length, 1);
  const resend = await call(`${s.url}/_fakemomo/payments/mtn/${id}/resend`, { json: {} });
  assert.equal(resend.body.delivered, true);
});

test('repeated and unknown references, and reset', async (t) => {
  const s = await setup(t);
  const id = randomUUID();
  await s.pay(payment(), id);
  assert.deepEqual(await s.pay(payment(), id), {
    status: 409,
    body: { code: 'RESOURCE_ALREADY_EXIST', message: 'Duplicated reference id. Creation of resource failed.' },
  });
  await call(`${s.url}/_fakemomo/reset`, { method: 'POST' });
  assert.deepEqual(await s.check(id), {
    status: 404,
    body: { code: 'RESOURCE_NOT_FOUND', message: 'Requested resource was not found.' },
  });
  await sleep(100);
  assert.equal(s.received.length, 0);
  assert.equal((await s.pay(payment(), id)).status, 202);
  assert.equal((await s.check('nope')).status, 400);
});

test('missing or wrong headers', async (t) => {
  const s = await setup(t);
  const id = randomUUID();
  const cases: [Record<string, string>, number][] = [
    [{ 'ocp-apim-subscription-key': '' }, 401],
    [{ authorization: '' }, 401],
    [{ 'x-target-environment': '' }, 400],
    [{ 'x-reference-id': '' }, 400],
    [{ 'x-reference-id': '11111111-1111-1111-1111-111111111111' }, 400], // Not version 4.
    [{ 'x-callback-url': 'nope' }, 400],
  ];
  for (const [extra, status] of cases) assert.equal((await s.pay(payment(), id, extra)).status, status, JSON.stringify(extra));
  const target = await s.pay(payment(), id, { 'x-target-environment': 'cameroon' });
  assert.deepEqual([target.status, target.body.code], [500, 'NOT_ALLOWED_TARGET_ENVIRONMENT']);
  assert.equal((await call(`${s.api}/${id}`, { headers: { ...key, authorization: 'Bearer x' } })).status, 400);
  assert.equal(s.engine.list().length, 0);
});

test('invalid bodies give an empty 400 with the reason in a header', async (t) => {
  const s = await setup(t);
  const bad: Record<string, unknown>[] = [
    { amount: undefined },
    { amount: 100 },
    { amount: '0' },
    { currency: undefined },
    { currency: 'eur' },
    { payer: undefined },
    { payer: { partyIdType: 'PHONE', partyId: '237699999999' } },
    { payer: { partyIdType: 'MSISDN', partyId: '+237699999999' } },
    { payer: { partyIdType: 'EMAIL', partyId: 'nope' } },
    { externalId: 7 },
    { payerMessage: 'x'.repeat(161) },
    { payeeNote: "Joe's shop" },
  ];
  for (const changes of bad) {
    const res = await fetch(s.api, {
      method: 'POST',
      headers: { ...auth, 'x-reference-id': randomUUID() },
      body: JSON.stringify(payment(changes)),
    });
    assert.equal(res.status, 400, JSON.stringify(changes));
    assert.equal(await res.text(), '');
    assert.ok(res.headers.get('x-fakemomo-reason'), JSON.stringify(changes));
  }
  assert.equal((await call(s.api, { raw: '{', headers: { ...auth, 'x-reference-id': randomUUID() } })).status, 400);
});

test('the sandbox only takes EUR, other environments take their own currency', async (t) => {
  const s = await setup(t);
  const sandbox = await s.pay(payment({ currency: 'XAF' }));
  assert.deepEqual([sandbox.status, sandbox.body.code], [500, 'INVALID_CURRENCY']);
  assert.equal((await s.pay(payment({ currency: 'XAF' }), randomUUID(), { 'x-target-environment': 'mtncameroon' })).status, 202);
});
