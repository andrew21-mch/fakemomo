/** The local page at /. One plain HTML page, rendered here so that all data is escaped in one place. */
import { createHash } from 'node:crypto';
import type { Reply } from './adapter.js';
import type { Delivery } from './core/delivery.js';
import type { Engine, Payment } from './core/engine.js';
import { SCENARIOS, type Scenario } from './core/scenarios.js';
import { escapeHtml as e } from './html.js';

const ABOUT: Record<Scenario, string> = {
  success: 'succeeds, one callback',
  failed: 'fails, one callback',
  'late-callback': 'succeeds, callback comes much later',
  'duplicate-callback': 'succeeds, same callback three times',
  'early-callback': 'callback comes before the API response',
  'no-callback': 'succeeds, no callback',
  stuck: 'stays pending forever',
};

const STATE: Record<Payment['state'], string> = {
  accepted: 'Pending',
  processing: 'Pending',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

// Fetches this same page every 2 seconds and swaps in the parts that changed.
const SCRIPT = `
const message = document.getElementById('message');
const select = document.getElementById('default');
let choosing = false;

async function post(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

async function refresh() {
  const res = await fetch('/', { cache: 'no-store' });
  const next = new DOMParser().parseFromString(await res.text(), 'text/html');
  const list = document.getElementById('payments');
  const newList = next.getElementById('payments');
  if (list.innerHTML !== newList.innerHTML) {
    const focused = document.activeElement && document.activeElement.dataset.resend;
    list.replaceWith(document.adoptNode(newList));
    if (focused) for (const b of document.querySelectorAll('[data-resend]')) if (b.dataset.resend === focused) b.focus();
  }
  if (!choosing && document.activeElement !== select) select.value = next.querySelector('#default option[selected]').value;
}

document.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-resend]');
  if (!button) return;
  button.disabled = true;
  message.textContent = 'Sending the callback...';
  try {
    const sent = await post(button.dataset.resend, {});
    const result = sent.httpStatus ? 'your app answered HTTP ' + sent.httpStatus : sent.error;
    message.textContent = (sent.delivered ? 'Callback delivered: ' : 'Callback not delivered: ') + result;
    await refresh();
  } catch (err) {
    message.textContent = 'Could not resend: ' + err.message;
  }
  button.disabled = false;
});

select.addEventListener('change', async () => {
  choosing = true;
  try {
    const saved = await post('/_fakemomo/scenario', { default: select.value });
    message.textContent = 'New payments will use: ' + saved.default;
  } catch (err) {
    message.textContent = 'Could not change the scenario: ' + err.message;
  }
  choosing = false;
});

let offline = false;
setInterval(async () => {
  if (document.hidden) return;
  try {
    await refresh();
    if (offline) message.textContent = '';
    offline = false;
  } catch {
    offline = true;
    message.textContent = 'fakemomo is not answering. Is it still running?';
  }
}, 2000);
`;

const SCRIPT_HASH = createHash('sha256').update(SCRIPT).digest('base64');

export function homePage(engine: Engine): Reply {
  const payments = engine.list().reverse();
  const options = SCENARIOS.map(
    (name) => `<option value="${name}"${name === engine.scenarios.default ? ' selected' : ''}>${name}: ${ABOUT[name]}</option>`,
  ).join('\n');
  const html = `<!DOCTYPE html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>fakemomo</title>
<style>
:root { color-scheme: light dark; }
body { font: 1rem/1.5 system-ui, sans-serif; max-width: 44rem; margin: 0 auto; padding: 1rem; }
h1 { margin: 0; font-size: 1.5rem; }
h2 { margin: 0; font-size: 1rem; }
p { margin: .5rem 0; }
label { display: block; margin-top: 1rem; font-weight: bold; }
select, button { font: inherit; padding: .5rem; max-width: 100%; }
select { width: 100%; }
#message { min-height: 1.5rem; }
article { border: 1px solid #8888; border-radius: .5rem; padding: .75rem 1rem; margin: 1rem 0; }
.id { overflow-wrap: anywhere; font-family: ui-monospace, monospace; font-size: .85rem; }
.state { float: right; font-weight: bold; }
.succeeded { color: light-dark(#17663a, #7fd6a2); }
.failed, .undelivered { color: light-dark(#a81e1e, #ff9d9d); }
ol { list-style: none; margin: .5rem 0; padding: 0; }
li { border-top: 1px solid #8884; padding: .35rem 0; overflow-wrap: anywhere; }
</style>
<h1>fakemomo</h1>
<p>Local simulator of mobile money gateways. No real money moves.</p>
<label for="default">Scenario for new payments</label>
<select id="default" autocomplete="off">
${options}
</select>
<p><small>A scenario header or a test phone number (237670000001 to 237670000007) wins over this choice.</small></p>
<p id="message" role="status"></p>
<main id="payments">
${payments.length === 0 ? '<p>No payments yet. They appear here when your app creates one.</p>' : payments.map(card).join('\n')}
</main>
<script>${SCRIPT}</script>
</html>
`;
  return { status: 200, html, scriptHash: SCRIPT_HASH };
}

function card(payment: Payment): string {
  const { gateway, id, state, scenario, deliveries } = payment;
  const path = `/_fakemomo/payments/${encodeURIComponent(gateway.name)}/${encodeURIComponent(id)}/resend`;
  const final = state === 'succeeded' || state === 'failed';
  return `<article>
<span class="state ${state}">${STATE[state]}</span>
<h2>${e(payment.amount)} ${e(payment.currency)}, ${e(gateway.name)}</h2>
<p class="id">${e(id)}</p>
<p>Created ${clock(payment.createdAt)}. Scenario: ${scenario}.${state === 'failed' ? ` Reason: ${e(payment.failureReason)}.` : ''}</p>
${deliveries.length === 0 ? `<p>${noCallback(payment)}</p>` : `<ol>\n${deliveries.map(attempt).join('\n')}\n</ol>`}
${final ? `<button data-resend="${e(path)}">Resend callback</button>` : ''}
</article>`;
}

function noCallback({ state, scenario }: Payment): string {
  if (state === 'cancelled') return 'No callback: the payer cancelled.';
  if (scenario === 'no-callback' || scenario === 'stuck') return 'No callback will be sent in this scenario.';
  return 'No callback finished yet.';
}

function attempt(delivery: Delivery): string {
  const kind = { callback: `Callback, attempt ${delivery.attempt}`, duplicate: 'Duplicate callback', resend: 'Resent callback' };
  const answer = delivery.httpStatus === undefined ? (delivery.error ?? 'no answer') : `HTTP ${delivery.httpStatus}`;
  const result = delivery.delivered ? 'delivered' : '<span class="undelivered">not delivered</span>';
  return `<li>${clock(new Date(delivery.time))} ${kind[delivery.kind]}: ${result}, ${e(answer)}${
    delivery.url === null ? '' : `<br><small>${e(delivery.url)}</small>`
  }</li>`;
}

/** Local time, as in the terminal log. */
export function clock(date: Date): string {
  return date.toTimeString().slice(0, 8);
}
