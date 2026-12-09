import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runTurn } from './rpc.mjs';

const PROVIDER = 'codexdots';
const VIRTUAL_BASE = 'https://codexdots.local/v1';
const DEFAULT_UPSTREAM = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-5.4';
const DEFAULT_SANDBOX = 'read-only';
const MAX_WORKERS = 4;
const TURN_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT_CHARS = 4 * 1024 * 1024;

const err = (status, message) => Object.assign(new Error(message), { status });

function defaultStateRoot() {
  const xdg = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  return join(xdg, 'magpie-codexdots');
}

function defaultWorkspace() {
  return process.env.CODEXDOTS_WORKSPACE || process.cwd();
}

function defaultCodexHome() {
  return process.env.CODEX_HOME || join(homedir(), '.codex');
}

function readCodexAuth(codexHome) {
  const authPath = join(codexHome, 'auth.json');
  if (!existsSync(authPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(authPath, 'utf8'));
    const tokens = raw?.tokens ?? raw;
    const access = tokens?.access_token || raw?.access_token || raw?.OPENAI_API_KEY || '';
    if (!access) return null;
    return {
      authPath,
      hasTokens: Boolean(tokens?.access_token || raw?.access_token),
      accountId: tokens?.account_id || raw?.account_id || '',
      email: tokens?.email || raw?.email || '',
    };
  } catch {
    return null;
  }
}

function validateUpstream(raw) {
  const value = String(raw || DEFAULT_UPSTREAM).trim() || DEFAULT_UPSTREAM;
  const upstream = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(upstream.hostname);
  if (upstream.protocol !== 'https:' && !(upstream.protocol === 'http:' && loopback)) {
    throw err(400, 'Upstream base URL needs HTTPS or loopback HTTP');
  }
  if (upstream.username || upstream.password || upstream.search || upstream.hash) {
    throw err(400, 'Expected upstream API base URL without credentials, query, or hash');
  }
  return upstream;
}

function validateSandbox(raw) {
  const value = String(raw || DEFAULT_SANDBOX).trim() || DEFAULT_SANDBOX;
  if (!['read-only', 'workspace-write'].includes(value)) {
    throw err(400, 'Invalid sandbox mode: expected read-only or workspace-write');
  }
  return value;
}

function authConfig(auth) {
  const meta = auth?.metadata ?? {};
  const model = String(meta.model || process.env.CODEX_MODEL || DEFAULT_MODEL).trim();
  const sandbox = validateSandbox(meta.sandbox || process.env.BRIDGE_SANDBOX || DEFAULT_SANDBOX);
  const rawWorkspace = String(meta.workspace || defaultWorkspace()).trim();
  const workspace = realpathSync(resolve(rawWorkspace));
  const rawState = String(meta.stateDir || process.env.BRIDGE_STATE || defaultStateRoot()).trim();
  mkdirSync(resolve(rawState), { recursive: true, mode: 0o700 });
  const state = realpathSync(resolve(rawState));
  if (state === workspace || state.startsWith(workspace + '/')) {
    throw err(400, 'State directory must be placed outside the task workspace');
  }
  const codex = String(meta.codexBin || process.env.CODEX_BIN || 'codex').trim();

  const isSubscription = auth?.type === 'oauth' || meta.mode === 'codex-subscription';
  if (isSubscription) {
    const rawCodexHome = String(auth?.refresh || meta.codexHome || defaultCodexHome()).trim();
    const codexHome = realpathSync(resolve(rawCodexHome));
    if (!readCodexAuth(codexHome)) {
      throw err(401, `Codex CLI is not signed in (${join(codexHome, 'auth.json')} missing). Run \`codex login\` first.`);
    }
    const owner = createHash('sha256').update('subscription:' + codexHome).digest('hex');
    return {
      owner,
      model,
      modelProvider: null,
      sandbox,
      workspace,
      state,
      codex,
      childEnv: {
        PATH: process.env.PATH || '',
        HOME: homedir(),
        CODEX_HOME: codexHome,
      },
      args: [
        'app-server',
        '--stdio',
        '-c', 'shell_environment_policy.inherit="none"',
      ],
    };
  }

  const upstreamKey = String(auth?.key || auth?.access || '').trim();
  if (!upstreamKey) throw err(401, 'Codex Bridge is not configured: missing upstream API key');
  const upstream = validateUpstream(meta.upstreamBaseUrl || process.env.UPSTREAM_BASE_URL || DEFAULT_UPSTREAM);
  const codexHome = join(state, 'codex');
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  const owner = createHash('sha256').update(upstreamKey).digest('hex');
  return {
    owner,
    model,
    modelProvider: 'bridge_api',
    sandbox,
    workspace,
    state,
    codex,
    upstreamKey,
    childEnv: {
      PATH: process.env.PATH || '',
      HOME: state,
      CODEX_HOME: codexHome,
      BRIDGE_UPSTREAM_KEY: upstreamKey,
    },
    args: [
      'app-server',
      '--stdio',
      '-c', 'model_provider="bridge_api"',
      '-c', 'model_providers.bridge_api.name="Bridge upstream"',
      '-c', 'model_providers.bridge_api.base_url=' + JSON.stringify(upstream.href),
      '-c', 'model_providers.bridge_api.env_key="BRIDGE_UPSTREAM_KEY"',
      '-c', 'model_providers.bridge_api.wire_api="responses"',
      '-c', 'shell_environment_policy.inherit="none"',
    ],
  };
}

const dbCache = new Map();
function getDb(stateDir) {
  let entry = dbCache.get(stateDir);
  if (entry) return entry;
  const db = new DatabaseSync(join(stateDir, 'responses.sqlite'));
  db.exec(
    'PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS responses (id TEXT PRIMARY KEY, owner TEXT NOT NULL, thread TEXT NOT NULL, turn TEXT NOT NULL)',
  );
  entry = {
    db,
    lookup: db.prepare('SELECT thread, turn FROM responses WHERE id=? AND owner=?'),
    save: db.prepare('INSERT INTO responses VALUES (?, ?, ?, ?)'),
  };
  dbCache.set(stateDir, entry);
  return entry;
}

function extractText(input) {
  if (typeof input === 'string') return input;
  if (Array.isArray(input)) {
    return input
      .map((item) => {
        if (item?.role !== 'user' || (item.type && item.type !== 'message')) {
          throw err(400, 'Expected user message');
        }
        if (typeof item.content === 'string') return item.content;
        if (!Array.isArray(item.content)) throw err(400, 'Expected text content');
        return item.content
          .map((part) => {
            if (part?.type !== 'input_text' || typeof part.text !== 'string') {
              throw err(400, 'Expected input_text');
            }
            return part.text;
          })
          .join('');
      })
      .join('\n');
  }
  throw err(400, 'Expected nonempty text input');
}

function parseRequest(rawBody, configuredModel) {
  let body;
  try {
    body = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody;
  } catch {
    throw err(400, 'Invalid JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw err(400, 'Expected JSON object');
  }
  const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : configuredModel;
  for (const key of ['stream', 'store']) {
    if (key in body && typeof body[key] !== 'boolean') {
      throw err(400, 'Expected boolean: ' + key);
    }
  }
  if (body.previous_response_id != null && typeof body.previous_response_id !== 'string') {
    throw err(400, 'Invalid previous_response_id');
  }
  if (body.instructions != null && typeof body.instructions !== 'string') {
    throw err(400, 'Invalid instructions');
  }
  const text = extractText(body.input);
  if (typeof text !== 'string' || !text.trim()) {
    throw err(400, 'Expected nonempty text input');
  }
  return {
    model,
    text,
    instructions: body.instructions ?? '',
    previous_response_id: body.previous_response_id ?? null,
    stream: body.stream ?? false,
    store: body.store ?? true,
  };
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'X-Magpie-Sign-In': 'kept',
    },
  });
}

function modelDefinition(modelId) {
  return {
    id: modelId,
    providerID: PROVIDER,
    name: `Codex (${modelId})`,
    api: {
      id: modelId,
      url: VIRTUAL_BASE,
      npm: '@ai-sdk/openai',
    },
    limit: {
      context: 200_000,
      output: 32_768,
    },
    capabilities: {
      reasoning: true,
      attachment: false,
      toolcall: false,
      input: { text: true, image: false },
    },
  };
}

export async function CodexDotsPlugin() {
  const active = new Set();

  return {
    async config(cfg) {
      cfg.provider ??= {};
      const existing = cfg.provider[PROVIDER] ?? {};
      const modelId = process.env.CODEX_MODEL || DEFAULT_MODEL;
      cfg.provider[PROVIDER] = {
        ...existing,
        id: PROVIDER,
        name: 'Codex Bridge',
        npm: '@ai-sdk/openai',
        api: VIRTUAL_BASE,
        models: {
          ...(existing.models ?? {}),
          [modelId]: existing.models?.[modelId] ?? modelDefinition(modelId),
        },
      };
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: 'oauth',
          label: 'ChatGPT 订阅（复用本机 Codex CLI 登录态）',
          prompts: [
            {
              type: 'text',
              key: 'model',
              message: 'Codex model ID',
              placeholder: DEFAULT_MODEL,
            },
            {
              type: 'text',
              key: 'codexHome',
              message: 'Codex 配置目录（留空使用默认 ~/.codex）',
              placeholder: defaultCodexHome(),
            },
            {
              type: 'text',
              key: 'workspace',
              message: 'Task workspace directory',
              placeholder: defaultWorkspace(),
            },
            {
              type: 'select',
              key: 'sandbox',
              message: 'Codex sandbox mode',
              options: [
                { label: 'read-only (recommended)', value: 'read-only' },
                { label: 'workspace-write', value: 'workspace-write' },
              ],
            },
          ],
          async authorize(inputs = {}) {
            const rawHome = String(inputs.codexHome || defaultCodexHome()).trim();
            const codexHome = existsSync(resolve(rawHome)) ? realpathSync(resolve(rawHome)) : resolve(rawHome);
            const info = readCodexAuth(codexHome);
            if (!info) {
              throw new Error(`未找到本机 Codex 登录态（${join(codexHome, 'auth.json')}）。请先在终端运行 \`codex login\` 登录 ChatGPT 订阅账号。`);
            }
            const metadata = {
              mode: 'codex-subscription',
              codexHome,
              model: String(inputs.model || process.env.CODEX_MODEL || DEFAULT_MODEL).trim(),
              workspace: String(inputs.workspace || defaultWorkspace()).trim(),
              sandbox: validateSandbox(inputs.sandbox || DEFAULT_SANDBOX),
            };
            return {
              url: '',
              instructions: info.email
                ? `已检测到本机 Codex 登录态（${info.email}）。`
                : `已检测到本机 Codex 登录态（${codexHome}）。`,
              method: 'auto',
              async callback() {
                return {
                  type: 'success',
                  access: 'codex-subscription',
                  refresh: codexHome,
                  expires: Date.now() + 365 * 24 * 60 * 60 * 1000,
                  ...(info.accountId ? { accountId: info.accountId } : {}),
                  metadata,
                };
              },
            };
          },
        },
        {
          type: 'api',
          label: 'Upstream API Key (Codex App Server)',
          prompts: [
            {
              type: 'text',
              key: 'model',
              message: 'Codex model ID',
              placeholder: DEFAULT_MODEL,
            },
            {
              type: 'text',
              key: 'upstreamBaseUrl',
              message: 'Upstream Responses API base URL',
              placeholder: DEFAULT_UPSTREAM,
              validate: (v) => {
                if (!String(v ?? '').trim()) return undefined;
                try {
                  validateUpstream(v);
                  return undefined;
                } catch (e) {
                  return e.message;
                }
              },
            },
            {
              type: 'text',
              key: 'workspace',
              message: 'Task workspace directory',
              placeholder: defaultWorkspace(),
            },
            {
              type: 'select',
              key: 'sandbox',
              message: 'Codex sandbox mode',
              options: [
                { label: 'read-only (recommended)', value: 'read-only' },
                { label: 'workspace-write', value: 'workspace-write' },
              ],
            },
          ],
        },
      ],

      async loader(getAuth) {
        const initial = await getAuth();
        if (!initial || (!initial.key && !initial.access && !initial.refresh)) return {};
        return {
          baseURL: VIRTUAL_BASE,
          apiKey: 'codexdots',
          async fetch(input, init = {}) {
            const auth = await getAuth();
            const cfg = authConfig(auth);
            const url = new URL(typeof input === 'string' ? input : input.url);
            const method = (init.method || (typeof input === 'object' && input.method) || 'GET').toUpperCase();

            if (url.pathname.endsWith('/models') && method === 'GET') {
              return jsonResponse(200, {
                object: 'list',
                data: [{ id: cfg.model, object: 'model', created: 0, owned_by: PROVIDER }],
              });
            }
            if (!url.pathname.endsWith('/responses') || method !== 'POST') {
              return jsonResponse(404, { error: { code: 'bridge_404', message: 'Unknown endpoint' } });
            }

            const rawBody =
              typeof init.body === 'string'
                ? init.body
                : init.body instanceof Uint8Array
                  ? Buffer.from(init.body).toString('utf8')
                  : typeof input === 'object' && typeof input.text === 'function'
                    ? await input.text()
                    : '';

            let parsed;
            try {
              parsed = parseRequest(rawBody, cfg.model);
            } catch (e) {
              const status = e.status || 400;
              return jsonResponse(status, { error: { code: 'bridge_' + status, message: e.message } });
            }

            const storeDb = getDb(cfg.state);
            const previous =
              parsed.previous_response_id == null
                ? null
                : storeDb.lookup.get(parsed.previous_response_id, cfg.owner);
            if (parsed.previous_response_id != null && !previous) {
              return jsonResponse(404, { error: { code: 'bridge_404', message: 'Unknown previous response' } });
            }
            if (active.size >= MAX_WORKERS) {
              return jsonResponse(429, { error: { code: 'bridge_429', message: 'All four workers are busy' } });
            }

            const controller = new AbortController();
            const onOuterAbort = () => controller.abort(init.signal?.reason || err(499, 'Client disconnected'));
            if (init.signal) {
              if (init.signal.aborted) onOuterAbort();
              else init.signal.addEventListener('abort', onOuterAbort, { once: true });
            }
            active.add(controller);
            const timer = setTimeout(() => controller.abort(err(504, 'Codex turn timed out')), TURN_TIMEOUT_MS);

            const id = 'resp_' + randomUUID();
            const message = {
              type: 'message',
              id: 'msg_' + randomUUID(),
              status: 'in_progress',
              role: 'assistant',
              content: [],
            };
            const response = {
              object: 'response',
              id,
              model: parsed.model,
              status: 'in_progress',
              created_at: Math.floor(Date.now() / 1000),
              previous_response_id: parsed.previous_response_id,
              error: null,
              output: [],
              usage: null,
            };
            const part = { type: 'output_text', text: '', annotations: [] };
            const item = { output_index: 0, item_id: message.id };
            const pos = { ...item, content_index: 0 };

            if (!parsed.stream) {
              try {
                const result = await runTurn(cfg, parsed, previous, controller.signal, (delta) => {
                  if (part.text.length + delta.length > MAX_OUTPUT_CHARS) {
                    throw err(502, 'Output limit exceeded');
                  }
                  part.text += delta;
                });
                message.content = [part];
                message.status = 'completed';
                response.output = [message];
                response.status = 'completed';
                if (parsed.store) storeDb.save.run(id, cfg.owner, result.thread, result.turn);
                return jsonResponse(200, response);
              } catch (error) {
                const status = error.status || 502;
                const detail = {
                  code: 'bridge_' + status,
                  message: error.status ? error.message : 'Codex upstream or protocol failure',
                };
                return jsonResponse(status, { error: detail });
              } finally {
                clearTimeout(timer);
                active.delete(controller);
                init.signal?.removeEventListener('abort', onOuterAbort);
              }
            }

            const encoder = new TextEncoder();
            let seq = 0;
            const stream = new ReadableStream({
              async start(streamController) {
                const emit = (type, data) => {
                  const chunk =
                    'event: ' +
                    type +
                    '\ndata: ' +
                    JSON.stringify({ type, sequence_number: seq++, ...data }) +
                    '\n\n';
                  streamController.enqueue(encoder.encode(chunk));
                };
                try {
                  emit('response.created', { response });
                  emit('response.in_progress', { response });
                  emit('response.output_item.added', { output_index: 0, item: message });
                  emit('response.content_part.added', { ...pos, part });
                  const result = await runTurn(cfg, parsed, previous, controller.signal, (delta) => {
                    if (part.text.length + delta.length > MAX_OUTPUT_CHARS) {
                      throw err(502, 'Output limit exceeded');
                    }
                    part.text += delta;
                    emit('response.output_text.delta', { ...pos, delta });
                  });
                  message.content = [part];
                  message.status = 'completed';
                  response.output = [message];
                  response.status = 'completed';
                  if (parsed.store) storeDb.save.run(id, cfg.owner, result.thread, result.turn);
                  emit('response.output_text.done', { ...pos, text: part.text });
                  emit('response.content_part.done', { ...pos, part });
                  emit('response.output_item.done', { output_index: 0, item: message });
                  emit('response.completed', { response });
                  streamController.enqueue(encoder.encode('data: [DONE]\n\n'));
                } catch (error) {
                  const status = error.status || 502;
                  const detail = {
                    code: 'bridge_' + status,
                    message: error.status ? error.message : 'Codex upstream or protocol failure',
                  };
                  emit('response.failed', { response: { ...response, status: 'failed', error: detail } });
                  streamController.enqueue(encoder.encode('data: [DONE]\n\n'));
                } finally {
                  clearTimeout(timer);
                  active.delete(controller);
                  init.signal?.removeEventListener('abort', onOuterAbort);
                  streamController.close();
                }
              },
              cancel() {
                controller.abort(err(499, 'Client disconnected'));
              },
            });

            return new Response(stream, {
              status: 200,
              headers: {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'X-Magpie-Sign-In': 'kept',
              },
            });
          },
        };
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const have = provider?.models ?? {};
        const modelId = String(auth?.metadata?.model || process.env.CODEX_MODEL || DEFAULT_MODEL).trim();
        return {
          ...have,
          [modelId]: {
            ...(have[modelId] ?? {}),
            ...modelDefinition(modelId),
          },
        };
      },
    },
  };
}

export const _internal = {
  parseRequest,
  validateUpstream,
  validateSandbox,
  authConfig,
  readCodexAuth,
  modelDefinition,
};
