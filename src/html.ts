const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Makes text safe inside HTML and quoted attributes. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ENTITIES[char] ?? char);
}

export function isHttpUrl(text: string): boolean {
  return URL.canParse(text) && /^https?:$/.test(new URL(text).protocol);
}

/** Reloads itself until the payment settles. */
export function waitingPage(returnUrl: string | undefined): string {
  return layout(
    'Waiting for the payment',
    returnUrl === undefined
      ? '<p>This page updates when the payment settles.</p>'
      : `<p>You will go back to the shop when the payment settles.</p>
<p><a href="${escapeHtml(returnUrl)}">Go back now</a></p>`,
    '<meta http-equiv="refresh" content="1">',
  );
}

export function messagePage(title: string, text: string): string {
  return layout(title, `<p>${escapeHtml(text)}</p>`);
}

/** The frame of the pages a payer sees. The content must already be escaped. */
export function layout(title: string, content: string, head = ''): string {
  return `<!DOCTYPE html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${head}
<title>${escapeHtml(title)} - fakemomo</title>
<style>
:root { color-scheme: light dark; }
body { font: 1rem/1.5 system-ui, sans-serif; max-width: 24rem; margin: 2rem auto; padding: 0 1rem; }
label { display: block; margin-top: 1rem; }
input, select, button { font: inherit; width: 100%; box-sizing: border-box; padding: .6rem; }
output { font-weight: bold; }
button { margin-top: 1.5rem; }
[role=alert] { border-left: 4px solid #c00; padding-left: .6rem; }
</style>
<h1>${escapeHtml(title)}</h1>
<p>This is fakemomo, a local simulator. No real money moves.</p>
${content}
</html>
`;
}
