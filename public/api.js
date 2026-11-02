const OFFLINE = 'Superagent is not responding. Check that it is still running in your terminal, then try again.';
const SIGNED_OUT = 'This tab is not signed in. Open the link Superagent printed in your terminal.';

export async function api(method, path, body) {
  const options = method === 'GET' ? {} : {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  };
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw new Error(OFFLINE);
  }
  if (response.status === 401 || response.status === 403) {
    const denied = await response.json().catch(() => null);
    throw new Error(denied?.error || SIGNED_OUT);
  }
  const envelope = await response.json().catch(() => null);
  if (!envelope) throw new Error(`Superagent sent an unreadable answer (HTTP ${response.status}). Reload the page and try again.`);
  if (!envelope.ok) throw new Error(envelope.error || 'That did not work. Reload the page and try again.');
  return envelope.data;
}
