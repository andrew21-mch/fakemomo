import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Engine, type GatewayRules } from '../src/core/engine.js';
import { SCENARIOS } from '../src/core/scenarios.js';
import { sleep, startReceiver, waitFor } from './receiver.js';

// A made-up gateway: proves the core works without knowing any real one.
const dummy: GatewayRules = {
  name: 'dummy',
  failureCodes: ['NOPE', 'BROKE'],
  defaultFailure: 'NOPE',
  callback: { timeoutMs: 150, retryDelaysMs: [60_000, 120_000], isDelivered: (status) => status === 204 },
  callbackBody: (p) => ({ ref: p.id, result: p.state, why: p.failureReason }),
};
const input = { id: 'a', amount: '1', currency: 'XAF' };
const fast = { settleMs: 20, lateMs: 100, retrySpeed: 6000 };

test('selection order: header, test phone, next, default', () => {
  const { scenarios } = new Engine();
  scenarios.default = 'stuck';
  scenarios.next = { scenario: 'no-callback' };
  assert.equal(scenarios.pick('failed', '237670000003').scenario, 'failed');
  assert.equal(scenarios.pick(undefined, '237670000003').scenario, 'late-callback');
  assert.equal(scenarios.pick(undefined, '237699999999').scenario, 'no-callback', 'next was not used up');
  assert.equal(scenarios.pick(undefined, '237699999999').scenario, 'stuck', 'next works only once');
});

test('test phones 1 to 7 match scenarios 1 to 7', () => {
  const { scenarios } = new Engine();
  const picked = [1, 2, 3, 4, 5, 6, 7].map((n) => scenarios.pick(undefined, `23767000000${n}`).scenario);
  assert.deepEqual(picked, [...SCENARIOS]);
  assert.equal(scenarios.pick(undefined, '237670000008').scenario, 'success');
});

test('the gateway decides what counts as delivered and when to retry', async (t) => {
  const receiver = await startReceiver(t, (n) => (n === 1 ? 200 : 204));
  const engine = new Engine({ ...fast, callbackUrls: { dummy: receiver.url } });
  t.after(() => engine.reset());
  const payment = engine.create(dummy, input);
  await engine.start(payment);
  await waitFor(() => payment.deliveries.length === 2, 'two attempts');
  assert.deepEqual(payment.deliveries.map((d) => [d.attempt, d.httpStatus, d.delivered]), [[1, 200, false], [2, 204, true]]);
  await sleep(60);
  assert.equal(receiver.received.length, 2, 'no attempts after delivery');
});

test('stops after the last retry, and retry-speed shortens the waits', async (t) => {
  const receiver = await startReceiver(t, () => 500);
  const engine = new Engine({ ...fast, callbackUrls: { dummy: receiver.url } });
  t.after(() => engine.reset());
  const payment = engine.create(dummy, input);
  await engine.start(payment);
  await waitFor(() => payment.deliveries.length === 3, 'three attempts');
  await sleep(60);
  assert.equal(receiver.received.length, 3);
  const [first, second, third] = receiver.received.map((r) => r.at) as [number, number, number];
  assert.ok(second - first >= 9, 'waited about 10ms (60s / 6000)');
  assert.ok(third - second >= 19, 'waited about 20ms (120s / 6000)');
});

test('timeouts and network errors are logged and retried', async (t) => {
  const slow = await startReceiver(t, () => sleep(400).then(() => 204));
  const engine = new Engine({ ...fast, retrySpeed: 1, callbackUrls: { dummy: slow.url } });
  t.after(() => engine.reset());
  const timedOut = engine.create(dummy, input);
  const refused = engine.create(dummy, { ...input, id: 'b', callbackUrl: 'http://127.0.0.1:1/' });
  await Promise.all([engine.start(timedOut), engine.start(refused)]);
  await waitFor(() => timedOut.deliveries.length === 1 && refused.deliveries.length === 1, 'both attempts');
  assert.match(timedOut.deliveries[0]?.error ?? '', /no response within/);
  assert.equal(refused.deliveries[0]?.error, 'ECONNREFUSED');
});

test('early callback does not hold the API response longer than the limit', async (t) => {
  const slow = await startReceiver(t, () => sleep(120).then(() => 204));
  const engine = new Engine({ ...fast, earlyWaitMs: 40, callbackUrls: { dummy: slow.url } });
  t.after(() => engine.reset());
  const payment = engine.create(dummy, { ...input, scenario: 'early-callback' });
  const start = Date.now();
  await engine.start(payment);
  assert.ok(Date.now() - start < 110, 'returned before the receiver answered');
  await waitFor(() => payment.deliveries.length === 1, 'the callback to finish');
  assert.equal(payment.deliveries[0]?.delivered, true);
});

test('failure reasons: known codes are used, unknown ones fall back', () => {
  const engine = new Engine();
  engine.scenarios.failureReason = 'BROKE';
  assert.equal(engine.create(dummy, input).failureReason, 'BROKE');
  engine.scenarios.failureReason = 'CODE_OF_ANOTHER_GATEWAY';
  assert.equal(engine.create(dummy, { ...input, id: 'b' }).failureReason, 'NOPE');
});

test('cancel ends the payment without a callback', async (t) => {
  const receiver = await startReceiver(t, () => 204);
  const engine = new Engine({ ...fast, callbackUrls: { dummy: receiver.url } });
  t.after(() => engine.reset());
  const payment = engine.create(dummy, input);
  await engine.start(payment);
  assert.equal(engine.cancel(payment), true);
  assert.equal(engine.cancel(payment), false);
  await sleep(80);
  assert.equal(payment.state, 'cancelled');
  assert.equal(receiver.received.length, 0);
});

test('reset stops settling, retries and requests in flight', async (t) => {
  let release = () => {};
  const receiver = await startReceiver(t, () => new Promise((resolve) => (release = () => resolve(500))));
  const engine = new Engine({ ...fast, callbackUrls: { dummy: receiver.url } });
  t.after(() => release());
  const inFlight = engine.create(dummy, { ...input, scenario: 'early-callback' });
  void engine.start(inFlight);
  await waitFor(() => receiver.received.length === 1, 'the request to be in flight');
  const waiting = engine.create(dummy, { ...input, id: 'b' });
  await engine.start(waiting);
  engine.reset();
  await sleep(100);
  assert.equal(engine.list().length, 0);
  assert.equal(waiting.state, 'accepted');
  assert.equal(receiver.received.length, 1);
  assert.equal(inFlight.deliveries.length, 0);
});

test('query strings and credentials in callback URLs are not logged', async (t) => {
  const receiver = await startReceiver(t, () => 204);
  const lines: string[] = [];
  const engine = new Engine({ ...fast, log: (line) => lines.push(line) });
  t.after(() => engine.reset());
  const callbackUrl = `${receiver.url.replace('http://', 'http://user:hidden@')}?token=secret`;
  const payment = engine.create(dummy, { ...input, callbackUrl });
  await engine.start(payment);
  await waitFor(() => payment.deliveries.length === 1, 'the callback');
  assert.equal(payment.deliveries[0]?.url, receiver.url);
  assert.doesNotMatch(lines.join('\n'), /secret|hidden/);
});
