import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { listen, startReceiver, waitFor } from './receiver.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

test('--help and --version', () => {
  assert.match(run('--help').stdout, /--pawapay-callback/);
  assert.match(run('--version').stdout, /^\d+\.\d+\.\d+\n$/);
});

test('bad options give one clear line, not a stack trace', () => {
  for (const args of [['--port', 'abc'], ['--port', '70000'], ['--retry-speed', '0'], ['--pawapay-callback', 'ftp://x'], ['--nope']]) {
    const { status, stderr } = run(...args);
    assert.equal(status, 1, args.join(' '));
    assert.match(stderr, /^fakemomo: /);
    assert.doesNotMatch(stderr, /\n\s+at /);
  }
});

test('says so when the port is taken', async (t) => {
  const other = http.createServer();
  const { port } = new URL(await listen(other));
  t.after(() => other.close());
  const child = spawn(process.execPath, [cli, '--port', port]);
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  await new Promise((resolve) => child.on('close', resolve));
  assert.match(stderr, /already in use/);
});

test('a started CLI delivers a callback and never prints the token', async (t) => {
  const receiver = await startReceiver(t);
  const child = spawn(process.execPath, [cli, '--port', '0', '--settle-ms', '20', '--pawapay-callback', receiver.url]);
  t.after(() => child.kill());
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  await waitFor(() => /pawapay: http/.test(output), 'startup');
  const base = /pawapay: (http:\S+)/.exec(output)?.[1];
  const res = await fetch(`${base}/v2/deposits`, {
    method: 'POST',
    headers: { authorization: 'Bearer top-secret-token' },
    body: JSON.stringify({
      depositId: 'f4401bd2-1568-4140-bf2d-eb77d2b2b639',
      amount: '100',
      currency: 'XAF',
      payer: { type: 'MMO', accountDetails: { phoneNumber: '237670000001', provider: 'MTN_MOMO_CMR' } },
    }),
  });
  assert.equal(res.status, 200);
  await waitFor(() => /HTTP 200/.test(output), 'the delivery log line');
  assert.equal(receiver.received[0]?.body.status, 'COMPLETED');
  assert.doesNotMatch(output, /top-secret-token/);
});
