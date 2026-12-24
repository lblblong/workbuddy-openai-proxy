// 国际版兼容测试：WorkBuddy/CLI 身份头、登录 platform、gzip、渠道校验回退、模型目录兜底。
// 参考 maiphucgiang/codebuddy2api 与 orangeboyChen/codebuddy2api 的实测协议实现。
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-intl-'));
const { setConfigDir, authPathFor, SITE_PRESETS, siteClientKind, siteVersions } = await import('../src/config.mjs');
setConfigDir(tmpDir);

const { chatHeaders, refreshHeaders, catalogHeaders } = await import('../src/headers.mjs');
const { loginPlatformFor, startLogin } = await import('../src/device-login.mjs');
const { openChat, fetchModels, isChannelCheckError, systemAsUserBody, selectProductModels } = await import('../src/upstream.mjs');

const PORT = 18_000 + Math.floor(Math.random() * 2000);

function mkAuth(over = {}) {
  return {
    accessToken: 'tok-abc',
    refreshToken: 'rt-abc',
    uid: 'uid-1',
    enterpriseId: '',
    domain: 'www.workbuddy.ai',
    expiresAt: Date.now() + 3600_000,
    ...over,
  };
}

function useAuth(site, auth) {
  setConfigDir(tmpDir);
  const f = authPathFor(site);
  fs.writeFileSync(f, JSON.stringify(auth, null, 2));
  const t = Date.now() / 1000 + 1;
  fs.utimesSync(f, t, t);
}

const mkCfg = (siteKey, apiBase, over = {}) => ({
  defaultSite: siteKey,
  defaultSystemPrompt: 'You are a helpful AI assistant.',
  stripFields: [],
  timeouts: { headerMs: 3000, idleMs: 3000, metaMs: 1500 },
  upstreamRetry: { attempts: 1, backoffMs: [0] },
  sites: {
    [siteKey]: {
      enabled: true,
      apiBase,
      billingBase: apiBase,
      origin: 'https://www.codebuddy.ai',
      domain: 'www.codebuddy.ai',
      product: 'SaaS',
      ...over,
    },
  },
});

describe('身份头：CLI vs WorkBuddy', () => {
  test('intl-cli 使用新版 CodeBuddy CLI 头', () => {
    const site = { ...SITE_PRESETS['intl-cli'] };
    const h = chatHeaders(site, mkAuth({ domain: 'www.codebuddy.ai' }));
    assert.match(h['User-Agent'], /^CLI\/2\.191\.1 CodeBuddy\/2\.191\.1$/);
    assert.equal(h['X-IDE-Type'], 'CLI');
    assert.equal(h['X-IDE-Name'], 'CLI');
    assert.equal(h['X-IDE-Version'], '2.191.1');
    assert.equal(h['X-Private-Data'], 'false');
    assert.equal(h['X-Agent-Runtime'], 'other');
    assert.equal(h['X-CodeBuddy-Request'], '1');
    assert.equal(h['X-Agent-Intent'], 'craft');
    assert.equal(h['X-Domain'], 'www.codebuddy.ai');
    assert.match(h['X-Request-ID'], /^[0-9a-f]{32}$/);
    assert.match(h['X-Conversation-Request-ID'], /^[0-9a-f]{32}$/);
    assert.match(h['traceparent'], /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    assert.ok(h['X-B3-TraceId']);
    assert.equal(h['x-stainless-package-version'], '7.39.0');
  });

  test('intl-work 使用 WorkBuddy 身份头与 UUID 形态请求 ID', () => {
    const site = { ...SITE_PRESETS['intl-work'] };
    const h = chatHeaders(site, mkAuth({ domain: 'www.workbuddy.ai' }));
    assert.match(h['User-Agent'], /^WorkBuddy\/5\.12\.5 WorkBuddy\/5\.12\.5 CLI\/2\.181\.0$/);
    assert.equal(h['X-IDE-Type'], 'WorkBuddy');
    assert.equal(h['X-IDE-Name'], 'WorkBuddy');
    assert.equal(h['X-IDE-Version'], '5.12.5');
    assert.equal(h['X-Private-Data'], 'true');
    assert.equal(h['X-Agent-Runtime'], 'local-agent');
    assert.equal(h['X-CodeBuddy-Request'], '1');
    assert.equal(h['X-Domain'], 'www.workbuddy.ai');
    assert.match(h['X-Request-ID'], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.match(h['X-Conversation-Message-ID'], /^[0-9a-f-]{36}$/);
    assert.equal(h['x-stainless-package-version'], '6.25.0');
  });

  test('旧配置没有 client/版本字段时按域名推断', () => {
    const oldWork = { apiBase: 'https://www.workbuddy.ai', origin: 'https://www.workbuddy.ai', userAgent: 'CLI/2.63.2 CodeBuddy/2.63.2' };
    assert.equal(siteClientKind(oldWork), 'workbuddy');
    assert.equal(siteVersions(oldWork).kind, 'workbuddy');
    const h = chatHeaders(oldWork, mkAuth());
    assert.match(h['User-Agent'], /^WorkBuddy\//, '旧默认 UA 应被升级为 WorkBuddy UA');
    assert.equal(h['X-IDE-Type'], 'WorkBuddy');

    const oldCli = { apiBase: 'https://www.codebuddy.ai', origin: 'https://www.codebuddy.ai', userAgent: 'CLI/2.63.2 CodeBuddy/2.63.2' };
    assert.equal(siteClientKind(oldCli), 'cli');
    assert.match(chatHeaders(oldCli, mkAuth())['User-Agent'], /^CLI\/2\.191\.1 /);
  });

  test('refreshHeaders：国际版带 plugin 刷新源、X-Domain 与 WorkBuddy 身份头', () => {
    const h = refreshHeaders({ ...SITE_PRESETS['intl-work'] }, mkAuth());
    assert.equal(h['X-Refresh-Token'], 'rt-abc');
    assert.equal(h['X-Auth-Refresh-Source'], 'plugin');
    assert.equal(h['X-Domain'], 'www.workbuddy.ai');
    assert.equal(h['X-IDE-Type'], 'WorkBuddy');
    assert.match(h['User-Agent'], /^WorkBuddy\//);
    // 国内版保持原刷新源，避免影响已验证路径
    const cn = refreshHeaders({ ...SITE_PRESETS['cn-cli'] }, mkAuth({ domain: 'www.codebuddy.cn' }));
    assert.equal(cn['X-Auth-Refresh-Source'], 'workbuddy');
  });

  test('catalogHeaders：CLI 带 x-client-platform=cli，WorkBuddy 不带', () => {
    assert.equal(catalogHeaders({ ...SITE_PRESETS['intl-cli'] }, mkAuth())['x-client-platform'], 'cli');
    assert.equal(catalogHeaders({ ...SITE_PRESETS['intl-work'] }, mkAuth())['x-client-platform'], undefined);
  });
});

describe('登录 platform 参数', () => {
  test('WorkBuddy 用 workbuddy，CLI 用 CLI（含旧配置推断）', () => {
    assert.equal(loginPlatformFor(SITE_PRESETS['intl-work']), 'workbuddy');
    assert.equal(loginPlatformFor(SITE_PRESETS['intl-cli']), 'CLI');
    assert.equal(loginPlatformFor(SITE_PRESETS['cn-cli']), 'CLI');
    assert.equal(loginPlatformFor({ apiBase: 'https://www.workbuddy.ai' }), 'workbuddy');
    assert.equal(loginPlatformFor({ apiBase: 'https://www.codebuddy.ai' }), 'CLI');
  });
});

describe('systemAsUserBody', () => {
  test('把有内容的 system 指令移入首条 user，保留最小 system', () => {
    const body = {
      messages: [
        { role: 'system', content: 'custom rules' },
        { role: 'user', content: 'hello' },
      ],
    };
    const out = systemAsUserBody(body);
    assert.equal(out.messages[0].role, 'system');
    assert.equal(out.messages[0].content, 'You are a helpful assistant.');
    assert.equal(out.messages[1].role, 'user');
    assert.match(out.messages[1].content, /<instructions>\n/);
    assert.match(out.messages[1].content, /custom rules/);
    assert.match(out.messages[1].content, /hello/);
  });

  test('只有默认 system 且无其他 system 时原样返回', () => {
    const body = { messages: [{ role: 'system', content: 'You are a helpful assistant.' }, { role: 'user', content: 'hi' }] };
    assert.equal(systemAsUserBody(body), body);
  });
});

describe('isChannelCheckError', () => {
  test('同时匹配 11128 与渠道文案', () => {
    assert.equal(isChannelCheckError('{"code":11128,"msg":"渠道校验失败"}'), true);
    assert.equal(isChannelCheckError('{"code":"11-128","error":"channel verification failed"}'), true);
    assert.equal(isChannelCheckError('{"code":11128,"msg":"other"}'), false);
    assert.equal(isChannelCheckError('{"code":400,"msg":"channel verification"}'), false);
  });
});

describe('selectProductModels', () => {
  const data = {
    models: [
      { id: 'm1', name: 'M1', credits: 'x0.5 credits' },
      { id: 'm2', name: 'M2', disabled: true },
      { id: 'm3', name: 'M3' },
    ],
    agents: [
      { name: 'cli', models: ['m1'] },
      { name: 'work', tags: ['default'], models: [{ id: 'm1' }, { name: 'M3' }] },
    ],
    availableModels: ['m1', 'm2', 'm3'],
  };
  test('CLI 取 cli agent，WorkBuddy 取 default agent', () => {
    assert.deepEqual(selectProductModels(data, 'cli').map((m) => m.id), ['m1']);
    assert.deepEqual(selectProductModels(data, 'workbuddy').map((m) => m.id), ['m1', 'm3']);
  });
});

// ---- 网络相关：假上游 ----
let server;
let handler = (req, res) => { res.writeHead(404); res.end('{}'); };
let seen = [];

before(async () => {
  server = http.createServer((req, res) => handler(req, res));
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
});
beforeEach(() => {
  setConfigDir(tmpDir);
  seen = [];
  handler = (req, res) => { res.writeHead(404); res.end('{}'); };
});
after(async () => {
  await new Promise((r) => server.close(r));
  setConfigDir(path.dirname(tmpDir));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let buf = Buffer.concat(chunks);
      if (String(req.headers['content-encoding'] || '').toLowerCase() === 'gzip') buf = gunzipSync(buf);
      resolve(buf.toString('utf8'));
    });
  });
}

describe('openChat：国际版 gzip + 渠道校验回退', () => {
  test('先 /v2/chat/completions，11128 后切 /console，再把 system 移入 user 重试', async () => {
    useAuth('intl-cli', mkAuth({ domain: 'www.codebuddy.ai' }));
    let consoleCount = 0;
    handler = async (req, res) => {
      const body = await readBody(req);
      seen.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
      if (req.url === '/v2/chat/completions') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 11128, msg: '渠道校验失败 channel verification' }));
      }
      if (req.url === '/console/chat/completions') {
        consoleCount++;
        if (consoleCount === 1) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ code: 11128, msg: '渠道校验失败 channel verification' }));
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n');
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      res.writeHead(404);
      res.end('{}');
    };
    const cfg = mkCfg('intl-cli', `http://127.0.0.1:${PORT}`, {
      ...SITE_PRESETS['intl-cli'],
      apiBase: `http://127.0.0.1:${PORT}`,
      billingBase: `http://127.0.0.1:${PORT}`,
      origin: 'https://www.codebuddy.ai',
    });
    const up = await openChat(cfg, 'intl-cli', {
      model: 'gpt-5.4',
      messages: [
        { role: 'system', content: 'custom rules' },
        { role: 'user', content: 'hi' },
      ],
    });
    assert.equal(up.ok, true);
    let text = '';
    for await (const payload of up.frames) text += payload;
    assert.match(text, /ok/);
    assert.equal(seen.length, 3);
    assert.equal(seen[0].url, '/v2/chat/completions');
    assert.equal(seen[0].headers['content-encoding'], 'gzip');
    assert.equal(seen[0].headers['x-ide-type'], 'CLI');
    assert.equal(seen[1].url, '/console/chat/completions');
    assert.equal(seen[2].url, '/console/chat/completions');
    // 第三次请求的 system 指令已被挪进 user
    assert.equal(seen[2].body.messages[0].content, 'You are a helpful assistant.');
    assert.match(seen[2].body.messages[1].content, /<instructions>/);
    assert.match(seen[2].body.messages[1].content, /custom rules/);
  });

  test('intl-work 聊天发送 WorkBuddy 身份头', async () => {
    useAuth('intl-work', mkAuth({ domain: 'www.workbuddy.ai' }));
    handler = async (req, res) => {
      const body = await readBody(req);
      seen.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    };
    const cfg = mkCfg('intl-work', `http://127.0.0.1:${PORT}`, {
      ...SITE_PRESETS['intl-work'],
      apiBase: `http://127.0.0.1:${PORT}`,
      billingBase: `http://127.0.0.1:${PORT}`,
      origin: 'https://www.workbuddy.ai',
      domain: 'www.workbuddy.ai',
    });
    const up = await openChat(cfg, 'intl-work', { model: 'auto', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(up.ok, true);
    for await (const _ of up.frames) { /* drain */ }
    assert.equal(seen.length, 1);
    assert.match(seen[0].headers['user-agent'], /^WorkBuddy\/5\.12\.5 /);
    assert.equal(seen[0].headers['x-ide-type'], 'WorkBuddy');
    assert.equal(seen[0].headers['x-private-data'], 'true');
    assert.equal(seen[0].headers['x-agent-runtime'], 'local-agent');
    assert.equal(seen[0].headers['x-domain'], 'www.workbuddy.ai');
    assert.equal(seen[0].headers['content-encoding'], 'gzip');
    assert.equal(seen[0].body.messages[0].role, 'system');
  });
});

describe('fetchModels：动态目录端点兜底', () => {
  test('前两个端点 404/500 时回退 /v3/config，并按 WorkBuddy 选择模型', async () => {
    useAuth('intl-work', mkAuth({ domain: 'www.workbuddy.ai' }));
    handler = (req, res) => {
      seen.push({ url: req.url, headers: req.headers });
      if (req.url === '/console/enterprises/personal/models') {
        res.writeHead(404); return res.end('not found');
      }
      if (req.url === '/v2/enterprises/personal/models') {
        res.writeHead(500); return res.end('boom');
      }
      if (req.url === '/v3/config') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          code: 0,
          data: {
            models: [
              { id: 'm1', name: 'M1', credits: 'x0.5 credits' },
              { id: 'm2', name: 'M2' },
              { id: 'off', name: 'Off', disabled: true },
            ],
            agents: [{ name: 'wb', tags: ['default'], models: ['m1', 'off'] }],
          },
        }));
      }
      res.writeHead(404); res.end('{}');
    };
    const cfg = mkCfg('intl-work', `http://127.0.0.1:${PORT}`, {
      ...SITE_PRESETS['intl-work'],
      apiBase: `http://127.0.0.1:${PORT}`,
      billingBase: `http://127.0.0.1:${PORT}`,
      origin: 'https://www.workbuddy.ai',
      domain: 'www.workbuddy.ai',
    });
    const list = await fetchModels(cfg, 'intl-work');
    assert.deepEqual(list.map((m) => m.id), ['m1']);
    assert.equal(list[0].credits, 'x0.5 credits');
    assert.ok(seen.some((r) => r.url === '/v3/config'));
    assert.equal(seen.find((r) => r.url === '/v3/config').headers['x-ide-type'], 'WorkBuddy');
  });
});

describe('device-login：WorkBuddy 登录 platform', () => {
  test('startLogin 对 intl-work 使用 platform=workbuddy', async () => {
    handler = (req, res) => {
      seen.push({ url: req.url, method: req.method, headers: req.headers });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, data: { state: 's1', authUrl: 'https://example.test/login?state=s1' } }));
    };
    const cfg = mkCfg('intl-work', `http://127.0.0.1:${PORT}`, {
      ...SITE_PRESETS['intl-work'],
      apiBase: `http://127.0.0.1:${PORT}`,
      billingBase: `http://127.0.0.1:${PORT}`,
      origin: 'https://www.workbuddy.ai',
      domain: 'www.workbuddy.ai',
    });
    const r = await startLogin(cfg, 'intl-work');
    assert.equal(r.state, 's1');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, '/v2/plugin/auth/state?platform=workbuddy');
    assert.match(seen[0].headers['user-agent'], /^WorkBuddy\//);
  });
});
