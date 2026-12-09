import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// One process owns one Responses turn, including all of its subagents.
export async function runTurn(config, request, previous, signal, onText) {
  signal.throwIfAborted();
  const child = spawn(config.codex, config.args, {
    cwd: config.workspace,
    env: config.childEnv,
    stdio: ['pipe', 'pipe', 'ignore'],
    detached: process.platform !== 'win32',
  });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  const finished = Promise.withResolvers();
  finished.promise.catch(() => {});
  let failure, serial = 0, threadId, turnId;
  const lengths = new Map();
  function fail(error) {
    failure ??= error;
    for (const waiter of pending.values()) waiter.reject(failure);
    pending.clear();
    finished.reject(failure);
  }
  function send(msg) {
    if (failure) throw failure;
    child.stdin.write(JSON.stringify(msg) + '\n');
  }
  function rpc(method, params) {
    const id = ++serial;
    const waiter = Promise.withResolvers();
    send({ id, method, params });
    pending.set(id, waiter);
    return waiter.promise;
  }
  function append(id, delta) {
    if (!delta) return;
    const size = lengths.get(id) || 0;
    onText((size === 0 && lengths.size ? '\n' : '') + delta);
    lengths.set(id, size + delta.length);
  }
  lines.on('line', line => {
    if (failure) return;
    try {
      const msg = JSON.parse(line);
      if ('id' in msg && msg.method) {
        // Never grants interactive approvals or supplies credentials.
        send({ id: msg.id, error: { code: -32601, message: 'Interactive requests are unsupported' } });
      } else if ('id' in msg) {
        const waiter = pending.get(msg.id);
        if (!waiter) return;
        pending.delete(msg.id);
        if (msg.error) waiter.reject(new Error(String(msg.error.message).slice(0, 512)));
        else waiter.resolve(msg.result);
      } else {
        const p = msg.params;
        if (!threadId || p?.threadId !== threadId) return;
        if (msg.method === 'item/agentMessage/delta') append(p.itemId, p.delta);
        if (msg.method === 'item/completed' && p.item?.type === 'agentMessage') {
          append(p.item.id, p.item.text.slice(lengths.get(p.item.id) || 0));
        }
        if (msg.method === 'turn/completed') {
          if (p.turn.status === 'completed') finished.resolve(p.turn.id);
          else fail(new Error(p.turn.error?.message || ('Turn ' + p.turn.status)));
        }
      }
    } catch (error) { fail(error); }
  });
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('close', code => fail(new Error('Codex exited (' + code + ')')));
  const abort = () => fail(signal.reason || new Error('Request cancelled'));
  signal.addEventListener('abort', abort, { once: true });
  try {
    await rpc('initialize', { clientInfo: { name: 'magpie_codexdots', version: '0.1.0' } });
    send({ method: 'initialized', params: {} });
    const options = {
      model: request.model,
      ...(config.modelProvider ? { modelProvider: config.modelProvider } : {}),
      cwd: config.workspace,
      developerInstructions: request.instructions || '',
      approvalPolicy: 'never',
      sandbox: config.sandbox,
      ephemeral: !request.store,
    };
    const opened = previous
      ? await rpc('thread/fork', { ...options, threadId: previous.thread, lastTurnId: previous.turn })
      : await rpc('thread/start', options);
    threadId = opened.thread.id;
    const started = await rpc('turn/start', {
      threadId,
      input: [{ type: 'text', text: request.text, text_elements: [] }],
    });
    turnId = started.turn.id;
    if (await finished.promise !== turnId) throw new Error('Unexpected completed turn');
    return { thread: threadId, turn: turnId };
  } finally {
    signal.removeEventListener('abort', abort);
    lines.close();
    child.stdin.destroy();
    if (child.pid) {
      try {
        if (process.platform === 'win32') child.kill();
        else process.kill(-child.pid, 'SIGKILL');
      } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }
}
