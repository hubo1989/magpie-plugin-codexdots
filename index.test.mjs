import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CodexDotsPlugin, _internal } from './index.mjs';

function startMockUpstream() {
  let turnCount = 0;
  const server = http.createServer(async (req, res) => {
    if (req.url !== '/v1/responses' || req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    turnCount += 1;
    const reply = `mock-reply-${turnCount}:${body.model}`;
    const respId = `resp_mock_${turnCount}`;
    const msgId = `msg_mock_${turnCount}`;

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (type, data) => {
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    };
    send('response.created', {
      response: { id: respId, object: 'response', status: 'in_progress', model: body.model, output: [] },
    });
    send('response.output_item.added', {
      output_index: 0,
      item: { id: msgId, type: 'message', role: 'assistant', status: 'in_progress', content: [] },
    });
    send('response.output_text.delta', { item_id: msgId, output_index: 0, content_index: 0, delta: reply });
    send('response.output_item.done', {
      output_index: 0,
      item: {
        id: msgId,
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: reply, annotations: [] }],
      },
    });
    send('response.completed', {
      response: {
        id: respId,
        object: 'response',
        status: 'completed',
        model: body.model,
        output: [
          {
            id: msgId,
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: reply, annotations: [] }],
          },
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    });
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('parseRequest validates input and message arrays', () => {
  const plain = _internal.parseRequest(JSON.stringify({ model: 'gpt-5.4', input: 'hello' }), 'gpt-5.4');
  assert.equal(plain.text, 'hello');
  assert.equal(plain.store, true);
  assert.equal(plain.stream, false);

  const arr = _internal.parseRequest(
    JSON.stringify({
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'part1' }, { type: 'input_text', text: 'part2' }] }],
      store: false,
      stream: true,
    }),
    'gpt-5.4',
  );
  assert.equal(arr.text, 'part1part2');
  assert.equal(arr.store, false);
  assert.equal(arr.stream, true);

  assert.throws(() => _internal.parseRequest('not-json', 'gpt-5.4'), { status: 400 });
  assert.throws(() => _internal.parseRequest(JSON.stringify({ input: '   ' }), 'gpt-5.4'), { status: 400 });
});

test('subscription oauth method reads CODEX_HOME auth.json and omits bridge_api override', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'codexdots-sub-'));
  const fakeHome = join(root, 'codex-home');
  const workspace = join(root, 'work');
  const stateDir = join(root, 'state');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeFileSync(
    join(fakeHome, 'auth.json'),
    JSON.stringify({ tokens: { access_token: 'eyJ.fake.token', account_id: 'acct_123', email: 'user@example.com' } }),
  );

  const hooks = await CodexDotsPlugin();
  const oauthMethod = hooks.auth.methods.find((m) => m.type === 'oauth');
  assert.ok(oauthMethod);

  const flow = await oauthMethod.authorize({
    codexHome: fakeHome,
    model: 'gpt-5.4',
    workspace,
    sandbox: 'read-only',
  });
  assert.equal(flow.method, 'auto');
  assert.match(flow.instructions, /user@example\.com/);

  const cred = await flow.callback();
  assert.equal(cred.type, 'success');
  assert.equal(cred.accountId, 'acct_123');

  const cfg = _internal.authConfig({
    type: 'oauth',
    access: cred.access,
    refresh: cred.refresh,
    metadata: { ...cred.metadata, stateDir },
  });
  assert.equal(cfg.modelProvider, null);
  assert.equal(cfg.childEnv.CODEX_HOME, cred.refresh);
  assert.ok(!cfg.args.some((a) => a.includes('bridge_api')));
});

test('plugin config, models, and loader end-to-end with real codex CLI', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'codexdots-test-'));
  const workspace = join(root, 'work');
  const stateDir = join(root, 'state');
  writeFileSync(join(root, 'sentinel.txt'), 'ok');
  const upstream = await startMockUpstream();

  t.after(async () => {
    await upstream.close();
    rmSync(root, { recursive: true, force: true });
  });

  // Ensure workspace exists
  const { mkdirSync } = await import('node:fs');
  mkdirSync(workspace, { recursive: true });

  const hooks = await CodexDotsPlugin();
  const cfg = {};
  await hooks.config(cfg);
  assert.equal(cfg.provider.codexdots.id, 'codexdots');
  assert.equal(cfg.provider.codexdots.npm, '@ai-sdk/openai');

  const auth = {
    type: 'api',
    key: 'sk-test-upstream',
    metadata: {
      model: 'gpt-5.4-test',
      upstreamBaseUrl: upstream.url,
      workspace,
      stateDir,
      sandbox: 'read-only',
    },
  };

  const models = await hooks.provider.models({ models: {} }, { auth });
  assert.ok(models['gpt-5.4-test']);
  assert.equal(models['gpt-5.4-test'].api.npm, '@ai-sdk/openai');

  const loaded = await hooks.auth.loader(async () => auth);
  assert.equal(loaded.baseURL, 'https://codexdots.local/v1');

  // 1. GET /v1/models
  const modelsRes = await loaded.fetch('https://codexdots.local/v1/models', { method: 'GET' });
  assert.equal(modelsRes.status, 200);
  const modelsJson = await modelsRes.json();
  assert.equal(modelsJson.data[0].id, 'gpt-5.4-test');

  // 2. Non-streaming POST /v1/responses
  const turn1Res = await loaded.fetch('https://codexdots.local/v1/responses', {
    method: 'POST',
    body: JSON.stringify({ model: 'gpt-5.4-test', input: 'hello turn 1' }),
  });
  assert.equal(turn1Res.status, 200);
  const turn1 = await turn1Res.json();
  assert.equal(turn1.status, 'completed');
  assert.match(turn1.output[0].content[0].text, /mock-reply-1:gpt-5\.4-test/);

  // 3. Streaming continuation via previous_response_id
  const turn2Res = await loaded.fetch('https://codexdots.local/v1/responses', {
    method: 'POST',
    body: JSON.stringify({
      model: 'gpt-5.4-test',
      input: 'follow up',
      previous_response_id: turn1.id,
      stream: true,
    }),
  });
  assert.equal(turn2Res.status, 200);
  const sse = await turn2Res.text();
  assert.match(sse, /event: response\.created/);
  assert.match(sse, /event: response\.output_text\.delta/);
  assert.match(sse, /mock-reply-2:gpt-5\.4-test/);
  assert.match(sse, /event: response\.completed/);
  assert.match(sse, /data: \[DONE\]/);

  // 4. Unknown previous_response_id returns 404
  const missingRes = await loaded.fetch('https://codexdots.local/v1/responses', {
    method: 'POST',
    body: JSON.stringify({ model: 'gpt-5.4-test', input: 'bad prev', previous_response_id: 'resp_missing' }),
  });
  assert.equal(missingRes.status, 404);
});
