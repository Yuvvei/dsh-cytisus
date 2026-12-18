/** Private transport between the DSH plugin and its own workbench process.
 * Requests still go through the same authenticated AI handler as the legacy route.
 * Never fall back to HTTP after dispatch — the model may already be running.
 */
import { randomUUID } from 'node:crypto';

export const IPC_URL = 'ipc:cytisus';
const REQUEST = 'cytisus.ai.request';
const CANCEL = 'cytisus.ai.cancel';
const RESULT = 'cytisus.ai.result';

function send(channel, packet, onFailure = () => {}) {
  if (!channel.connected) return onFailure();
  try {
    channel.send(packet, error => { if (error) onFailure(); });
  } catch { onFailure(); }
}

export function attachAIHost(child, complete) {
  const active = new Map();
  async function receive(packet) {
    const { type, id, token, sessionId, body } = packet ?? {};
    if (typeof id !== 'string') return;
    if (type === CANCEL) {
      active.get(id)?.abort();
      return;
    }
    if (type !== REQUEST || active.has(id)) return;
    const controller = new AbortController();
    active.set(id, controller);
    try {
      const response = await complete(new Request('http://127.0.0.1/plugins/cytisus/ai/complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-cytisus-ai-token': token,
          ...(sessionId ? { 'x-cytisus-dsh-session': sessionId } : {}) },
        body, signal: controller.signal,
      }));
      const text = await response.text();
      if (!controller.signal.aborted) send(child, { type: RESULT, id, status: response.status, body: text });
    } catch {
      if (!controller.signal.aborted) send(child, { type: RESULT, id, status: 502, body: '' });
    } finally { active.delete(id); }
  }
  function close() {
    child.off('message', receive);
    child.off('exit', close);
    child.off('disconnect', close);
    for (const controller of active.values()) controller.abort();
    active.clear();
  }
  child.on('message', receive);
  child.once('exit', close);
  child.once('disconnect', close);
}

export function createIPCTransport(channel = process) {
  const pending = new Map();
  function receive(packet) {
    if (packet?.type === RESULT) pending.get(packet.id)?.reply(packet);
  }
  if (channel.connected) {
    channel.on('message', receive);
    channel.once('disconnect', () => {
      channel.off('message', receive);
      for (const request of pending.values()) request.offline();
    });
  }
  return (_url, {headers, body, signal}) => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const id = randomUUID();
    function settle(error, response) {
      if (!pending.delete(id)) return;
      signal.removeEventListener('abort', cancel);
      if (error) reject(error);
      else resolve(response);
    }
    function cancel() {
      settle(signal.reason);
      send(channel, { type: CANCEL, id });
    }
    const offline = () => settle(Object.assign(new Error('DSH IPC disconnected'), {code:'ERR_IPC_CHANNEL_CLOSED'}));
    pending.set(id, {
      offline,
      reply: ({status, body}) => settle(null, {status, ok:status === 200, text:async () => body}),
    });
    signal.addEventListener('abort', cancel, {once:true});
    send(channel, { type: REQUEST, id, body, token: headers['x-cytisus-ai-token'],
      sessionId: headers['x-cytisus-dsh-session'] }, offline);
  });
}
