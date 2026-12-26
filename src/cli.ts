#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { DEFAULTS, Engine } from './core/engine.js';
import { createGateways } from './gateways/index.js';
import { STRIPE_WEBHOOK_SECRET } from './gateways/stripe.js';
import { clock } from './page.js';
import { createServer } from './server.js';

const DEFAULT_PORT = 23710;

const HELP = `fakemomo - local simulator of payment gateways: pawaPay, Tranzak, MTN MoMo and Stripe

Usage: npx fakemomo [options]

  --port <n>                Port (default ${DEFAULT_PORT})
  --host <address>          Address to listen on (default 127.0.0.1)
  --settle-ms <n>           Time until a payment settles (default ${DEFAULTS.settleMs})
  --late-ms <n>             Extra wait for late-callback (default ${DEFAULTS.lateMs})
  --retry-speed <n>         Speed-up for retry waits (default ${DEFAULTS.retrySpeed}: 1 minute becomes 1 second)
  --pawapay-callback <url>  Where to send pawaPay callbacks
  --tranzak-callback <url>  Where to send Tranzak webhooks
  --tranzak-auth-key <key>  The authKey to put in Tranzak webhooks
  --mtn-callback <url>      Where to send MTN callbacks
  --stripe-callback <url>   Where to send Stripe webhooks
  --stripe-webhook-secret <secret>
                            Signs Stripe webhooks (default ${STRIPE_WEBHOOK_SECRET})
  --help, --version`;

function fail(message: string): never {
  console.error(`fakemomo: ${message}`);
  process.exit(1);
}

function readOptions() {
  try {
    return parseArgs({
      options: {
        port: { type: 'string' },
        host: { type: 'string', default: '127.0.0.1' },
        'settle-ms': { type: 'string' },
        'late-ms': { type: 'string' },
        'retry-speed': { type: 'string' },
        'pawapay-callback': { type: 'string' },
        'tranzak-callback': { type: 'string' },
        'tranzak-auth-key': { type: 'string' },
        'mtn-callback': { type: 'string' },
        'stripe-callback': { type: 'string' },
        'stripe-webhook-secret': { type: 'string' },
        help: { type: 'boolean' },
        version: { type: 'boolean' },
      },
    }).values;
  } catch (err) {
    fail(`${(err as Error).message}\nRun with --help to see the options.`);
  }
}

const options = readOptions();

function number(name: 'port' | 'settle-ms' | 'late-ms' | 'retry-speed', fallback: number, min: number, max: number): number {
  const text = options[name];
  if (text === undefined) return fallback;
  const value = Number(text);
  const whole = name === 'retry-speed' || Number.isInteger(value);
  if (text.trim() === '' || !whole || !(value >= min && value <= max)) fail(`--${name} must be a number from ${min} to ${max}`);
  return value;
}

function callbackUrl(name: 'pawapay-callback' | 'tranzak-callback' | 'mtn-callback' | 'stripe-callback'): string | undefined {
  const text = options[name];
  if (text === undefined) return undefined;
  if (!URL.canParse(text) || !/^https?:$/.test(new URL(text).protocol)) fail(`--${name} must be an http(s) URL`);
  return text;
}

if (options.help) {
  console.log(HELP);
  process.exit(0);
}
if (options.version) {
  const file = new URL('../../package.json', import.meta.url);
  console.log((JSON.parse(readFileSync(file, 'utf8')) as { version: string }).version);
  process.exit(0);
}

const MAX_TIMER = 2 ** 31 - 1;
const port = number('port', DEFAULT_PORT, 0, 65535);
const callbackUrls: Record<string, string | undefined> = {
  pawapay: callbackUrl('pawapay-callback'),
  tranzak: callbackUrl('tranzak-callback'),
  mtn: callbackUrl('mtn-callback'),
  stripe: callbackUrl('stripe-callback'),
};
if (options['stripe-webhook-secret'] === '') fail('--stripe-webhook-secret must not be empty');
const gateways = createGateways({
  tranzakAuthKey: options['tranzak-auth-key'],
  stripeWebhookSecret: options['stripe-webhook-secret'],
});
const engine = new Engine({
  settleMs: number('settle-ms', DEFAULTS.settleMs, 0, MAX_TIMER),
  lateMs: number('late-ms', DEFAULTS.lateMs, 0, MAX_TIMER),
  retrySpeed: number('retry-speed', DEFAULTS.retrySpeed, 0.01, 1_000_000),
  callbackUrls,
  log: (line) => console.log(`${clock(new Date())} ${line}`),
});

const server = createServer(engine, gateways);
server.on('error', (err: NodeJS.ErrnoException) => {
  fail(err.code === 'EADDRINUSE' ? `port ${port} is already in use, try --port <other>` : err.message);
});
server.listen(port, options.host, () => {
  const address = server.address();
  const actual = typeof address === 'object' && address ? address.port : port;
  const host = options.host.includes(':') ? `[${options.host}]` : options.host;
  console.log(`fakemomo is running. See your payments at http://${host}:${actual}`);
  for (const { name } of gateways) {
    const callbacks = callbackUrls[name] ? '' : `  (no --${name}-callback set)`;
    console.log(`  ${name}: http://${host}:${actual}/${name}${callbacks}`);
  }
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(0));
