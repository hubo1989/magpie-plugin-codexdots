# @magpie-community/opencode-codexdots-auth

将本机 Codex App Server（`codex app-server --stdio`）封装为 magpie / OpenCode Provider 插件（provider ID: `codexdots`）。

相比原 `codex-sub2api` 独立 HTTP 网关，本插件直接通过 magpie 的 `auth.loader().fetch` 拦截 `/v1/models` 与 `/v1/responses` 请求，在进程内调用 `codex app-server --stdio`，无需常驻本地监听端口。

## 能力范围

- 协议：OpenAI Responses API（`GET /v1/models`、`POST /v1/responses`），支持普通 JSON 与 SSE 流式响应。
- 上下文续接：默认 `store: true`，通过 `node:sqlite` 将 `response.id` 映射到 Codex `threadId` / `turnId`，支持 `previous_response_id` 分叉续接。
- 子代理：单次请求独占一个 `codex app-server` 进程组，主代理可按需调度 Codex 子代理并在结束或取消时整体清理进程组。
- 并发与超时：单实例最多 4 路并发，单轮超时 10 分钟。

## 环境要求

- Node.js ≥ 22.13（需内置 `node:sqlite`）
- 本机 `PATH` 中可执行的 `codex` CLI（或在账号 metadata / 环境变量 `CODEX_BIN` 中指定路径）

## 安装与配置

在 magpie 中添加插件后，提供两种登录方式：

### 方式一：ChatGPT 订阅（推荐，无需 API Key）

1. 先在本机终端运行 `codex login`，用你的 ChatGPT 订阅账号完成登录（凭据保存在 `~/.codex/auth.json`）。
2. 在 magpie 中选择 **Codex Bridge** → **ChatGPT 订阅（复用本机 Codex CLI 登录态）**。
3. 按需填写 `model`（默认 `gpt-5.4`）、`codexHome`（留空默认 `~/.codex`）、`workspace`、`sandbox`，确认即可。

### 方式二：Upstream API Key（自定义上游 Responses API）

选择 **Upstream API Key (Codex App Server)** 登录方式：

| 字段 | 说明 | 默认值 |
| --- | --- | --- |
| API Key | 上游 Responses API Key | 必填 |
| `model` | 透传给 Codex 的模型 ID | `gpt-5.4` |
| `upstreamBaseUrl` | 上游 Responses API 基址（仅允许 HTTPS 或本机回环 HTTP） | `https://api.openai.com/v1` |
| `workspace` | Codex 执行任务的工作目录 | 当前目录 |
| `sandbox` | `read-only` 或 `workspace-write` | `read-only` |

## 本地测试

```bash
npm test
```
