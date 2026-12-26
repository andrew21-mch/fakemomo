/** HTML for the local stand-in of pawaPay's Payment Page. It does not copy the real design. */
import { SCENARIOS } from '../core/scenarios.js';
import { escapeHtml as e } from '../html.js';

export interface PayView {
  /** Fixed by the shop, or undefined when the customer chooses. */
  amount: string | undefined;
  phoneNumber: string | undefined;
  reason: string | undefined;
  currency: string;
  providers: string[];
  error?: string;
}

export function payPage(view: PayView): string {
  const phone =
    view.phoneNumber === undefined
      ? `<input id="phone" name="phoneNumber" type="tel" list="test" required placeholder="237670000001">
<datalist id="test">${SCENARIOS.map((name, i) => `<option value="23767000000${i + 1}">${name}</option>`).join('')}</datalist>`
      : `<output id="phone">${e(view.phoneNumber)}</output>`;
  const amount =
    view.amount === undefined
      ? `<input id="amount" name="amount" inputmode="numeric" required>`
      : `<output id="amount">${e(view.amount)}</output>`;
  return layout(
    'Test payment',
    `${view.reason === undefined ? '' : `<p>${e(view.reason)}</p>`}
${view.error === undefined ? '' : `<p role="alert">${e(view.error)}</p>`}
<form method="post">
<label for="amount">Amount (${e(view.currency)})</label>${amount}
<label for="provider">Network</label>
<select id="provider" name="provider">${view.providers.map((p) => `<option>${e(p)}</option>`).join('')}</select>
<label for="phone">Phone number</label>${phone}
<button>Pay</button>
</form>
<p><small>Numbers 237670000001 to 237670000007 run the seven test scenarios. To test an abandoned payment, close this page.</small></p>`,
  );
}

/** Reloads itself until the payment settles. */
export function waitingPage(returnUrl: string): string {
  return layout(
    'Waiting for the payment',
    `<p>You will go back to the shop when the payment settles.</p>
<p><a href="${e(returnUrl)}">Go back now</a></p>`,
    '<meta http-equiv="refresh" content="1">',
  );
}

export function messagePage(title: string, text: string): string {
  return layout(title, `<p>${e(text)}</p>`);
}

function layout(title: string, content: string, head = ''): string {
  return `<!DOCTYPE html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${head}
<title>${e(title)} - fakemomo</title>
<style>
:root { color-scheme: light dark; }
body { font: 1rem/1.5 system-ui, sans-serif; max-width: 24rem; margin: 2rem auto; padding: 0 1rem; }
label { display: block; margin-top: 1rem; }
input, select, button { font: inherit; width: 100%; box-sizing: border-box; padding: .6rem; }
output { font-weight: bold; }
button { margin-top: 1.5rem; }
[role=alert] { border-left: 4px solid #c00; padding-left: .6rem; }
</style>
<h1>${e(title)}</h1>
<p>This is fakemomo, a local simulator. No real money moves.</p>
${content}
</html>
`;
}
