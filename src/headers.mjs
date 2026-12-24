// 上游请求头构造（站点感知）：对齐 CodeBuddy CLI / WorkBuddy 官方客户端的调用形态。
//
// 两个产品的协议同构，但身份头不同（参考 maiphucgiang/codebuddy2api 的实测实现）：
//   - CLI（cn-cli / intl-cli）：UA=CLI/<v> CodeBuddy/<v>，X-IDE-Type=CLI，
//     X-Private-Data=false，X-Agent-Runtime=other
//   - WorkBuddy（cn-work / intl-work）：UA=WorkBuddy/<v> ... CLI/<v>，
//     X-IDE-Type=WorkBuddy，X-Private-Data=true，X-Agent-Runtime=local-agent
// 另外新版客户端会带一组 x-stainless / X-Agent-* / X-CodeBuddy-Request 与会话追踪头，
// 国际版缺少这些时容易被上游判成非官方客户端（11128 渠道校验）。
import crypto from 'node:crypto';
import { siteDomain, siteVersions } from './config.mjs';

const LEGACY_DEFAULT_UA = 'CLI/2.63.2 CodeBuddy/2.63.2';
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';

/** 国际版站点（.ai 域名）：计费头/刷新源等与国际站保持一致。 */
export function isIntlSite(siteOrKey) {
  const site = siteOrKey && typeof siteOrKey === 'object' ? siteOrKey : {};
  const hay = `${site.apiBase || ''} ${site.billingBase || ''} ${site.origin || ''}`.toLowerCase();
  return hay.includes('.ai');
}

function effectiveUserAgent(site, versions) {
  const configured = typeof site?.userAgent === 'string' ? site.userAgent.trim() : '';
  // 旧版默认 UA 来自更老的客户端，保留它会让国际版继续用过期指纹；自动升级到预设 UA。
  if (configured && configured !== LEGACY_DEFAULT_UA) return configured;
  if (versions.kind === 'workbuddy') {
    return `WorkBuddy/${versions.clientVersion} WorkBuddy/${versions.clientVersion} CLI/${versions.cliVersion}`;
  }
  return `CLI/${versions.cliVersion} CodeBuddy/${versions.cliVersion}`;
}

function identityHeaders(site, versions) {
  const ua = effectiveUserAgent(site, versions);
  if (versions.kind === 'workbuddy') {
    return {
      'User-Agent': ua,
      'X-IDE-Type': 'WorkBuddy',
      'X-IDE-Name': 'WorkBuddy',
      'X-IDE-Version': versions.clientVersion,
      'X-Private-Data': 'true',
    };
  }
  return {
    'User-Agent': ua,
    'X-IDE-Type': 'CLI',
    'X-IDE-Name': 'CLI',
    'X-IDE-Version': versions.cliVersion,
    'X-Private-Data': 'false',
  };
}

/** 官方 SDK 形态的通用身份头（CLI 与 WorkBuddy 共用，版本字段按产品区分）。 */
function sdkHeaders(versions) {
  return {
    'x-stainless-arch': process.arch === 'x64' ? 'x64' : process.arch,
    'x-stainless-lang': 'js',
    'x-stainless-os': process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'MacOS' : 'Linux',
    'x-stainless-package-version': versions.kind === 'cli' ? '7.39.0' : '6.25.0',
    'x-stainless-retry-count': '0',
    'x-stainless-runtime': 'node',
    'x-stainless-runtime-version': process.version,
    'X-Agent-Intent': 'craft',
    'X-Agent-Purpose': 'conversation',
    'X-Agent-Type': 'main',
    'X-Private-Data': versions.kind === 'workbuddy' ? 'true' : 'false',
    'X-CodeBuddy-Request': '1',
  };
}

function decodeJwtPayload(token) {
  if (typeof token !== 'string' || token.split('.').length !== 3) return null;
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = '='.repeat((4 - (part.length % 4)) % 4);
    const obj = JSON.parse(Buffer.from(part + pad, 'base64').toString('utf8'));
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

const str = (v) => (typeof v === 'string' ? v.trim() : v === undefined || v === null ? '' : String(v));

/** 从 JWT / 凭证里补 X-Id-Source / X-Auth-Method / X-Userinfo（官方客户端会带）。 */
function claimHeaders(auth, versions) {
  const claims = decodeJwtPayload(auth?.accessToken) || {};
  const idSource = str(auth?.idSource || auth?.id_source || claims.id_source);
  const tokenSource = str(claims.token_source || auth?.method);
  const enterpriseId = str(auth?.enterpriseId || auth?.enterprise_id);
  const uid = str(auth?.uid || claims.sub);
  const h = {};
  if (idSource) h['X-Id-Source'] = idSource;
  if (tokenSource) h['X-Auth-Method'] = tokenSource;
  if (uid && (enterpriseId || idSource || tokenSource)) {
    const userinfo = { uin: uid };
    if (enterpriseId) userinfo.owner_uin = enterpriseId;
    if (idSource) userinfo.id_source = idSource;
    if (tokenSource) userinfo.token_source = tokenSource;
    h['X-Userinfo'] = Buffer.from(JSON.stringify(userinfo), 'utf8').toString('base64');
  }
  return h;
}

/** 账号身份头：X-User-Id / X-Enterprise-Id / X-Tenant-Id / X-Domain。 */
function accountHeaders(site, auth) {
  const enterpriseId = str(auth?.enterpriseId || auth?.enterprise_id);
  const uid = str(auth?.uid);
  return {
    'X-User-Id': uid,
    'X-Enterprise-Id': enterpriseId,
    'X-Tenant-Id': enterpriseId,
    // 以站点配置为准：凭证里的 domain 可能来自 JWT issuer 的子域名，不一定是上游要求的 X-Domain。
    'X-Domain': siteDomain(site) || str(auth?.domain),
  };
}

function hexToUuid(hex) {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** 每次请求独立的会话/追踪头；WorkBuddy 的 ID 用 UUID 形态，CLI 用 32 位 hex。 */
export function sessionHeaders(site, versions, { conversationId = null } = {}) {
  const messageHex = crypto.randomBytes(16).toString('hex');
  const requestHex = crypto.randomBytes(16).toString('hex');
  const traceHex = crypto.randomBytes(16).toString('hex');
  const root = crypto.randomBytes(16).toString('hex');
  const span = crypto.randomBytes(8).toString('hex');
  const parent = crypto.randomBytes(8).toString('hex');
  const work = versions.kind === 'workbuddy';
  const messageId = work ? hexToUuid(messageHex) : messageHex;
  const requestId = work ? hexToUuid(requestHex) : messageHex;
  const traceId = work ? traceHex : root;
  return {
    'X-Conversation-ID': conversationId || crypto.randomUUID(),
    'X-Request-ID': requestId,
    'X-Request-Trace-Id': crypto.randomUUID(),
    'X-Conversation-Message-ID': messageId,
    'X-Conversation-Request-ID': root,
    'X-Root-Request-ID': root,
    'X-Trace-ID': traceId,
    'traceparent': `00-${traceId}-${span}-01`,
    'b3': `${traceId}-${span}-1-${parent}`,
    'X-B3-TraceId': traceId,
    'X-B3-SpanId': span,
    'X-B3-ParentSpanId': parent,
    'X-B3-Sampled': '1',
    'X-Agent-Runtime': work ? 'local-agent' : 'other',
  };
}

/** 通用头（所有上游接口共用） */
export function commonHeaders(site) {
  const versions = siteVersions(site);
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    Origin: site.origin,
    Referer: site.origin + '/',
    'User-Agent': effectiveUserAgent(site, versions),
  };
}

/** 聊天接口头：身份头 + 账号头 + 会话追踪头。 */
export function chatHeaders(site, auth, opts = {}) {
  const versions = siteVersions(site);
  const h = {
    ...commonHeaders(site),
    ...sdkHeaders(versions),
    ...identityHeaders(site, versions),
    ...claimHeaders(auth, versions),
    ...accountHeaders(site, auth),
    ...sessionHeaders(site, versions, opts),
  };
  h.Accept = 'text/event-stream';
  h.Authorization = 'Bearer ' + auth.accessToken;
  h['X-Product'] = site.product || 'SaaS';
  return h;
}

/** token 刷新头：X-Refresh-Token 只允许出现在刷新接口。 */
export function refreshHeaders(site, auth) {
  const versions = siteVersions(site);
  const h = {
    ...commonHeaders(site),
    ...sdkHeaders(versions),
    ...identityHeaders(site, versions),
    ...claimHeaders(auth, versions),
    ...accountHeaders(site, auth),
  };
  if (auth.accessToken) h.Authorization = 'Bearer ' + auth.accessToken;
  h['X-Refresh-Token'] = auth.refreshToken;
  // 国际版用官方插件刷新源；cn-cli 保持旧值，避免影响已正常工作的国内账号。
  h['X-Auth-Refresh-Source'] = isIntlSite(site) ? 'plugin' : 'workbuddy';
  return h;
}

/** 计费/额度接口头。 */
export function billingHeaders(site, auth) {
  const versions = siteVersions(site);
  const h = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    'X-Client-Platform': 'web',
    Authorization: 'Bearer ' + auth.accessToken,
    Origin: site.origin,
    Referer: site.origin + '/',
    'User-Agent': isIntlSite(site) ? BROWSER_UA : effectiveUserAgent(site, versions),
  };
  if (auth.uid) h['X-User-Id'] = auth.uid;
  const enterpriseId = str(auth?.enterpriseId || auth?.enterprise_id);
  if (enterpriseId) {
    h['X-Enterprise-Id'] = enterpriseId;
    h['X-Tenant-Id'] = enterpriseId;
  }
  h['X-Domain'] = siteDomain(site) || str(auth?.domain);
  return h;
}

/** 模型目录接口头：走账号身份头，不强制 SSE；CLI 产品带 x-client-platform=cli。 */
export function catalogHeaders(site, auth) {
  const versions = siteVersions(site);
  const h = {
    ...commonHeaders(site),
    ...identityHeaders(site, versions),
    ...claimHeaders(auth, versions),
    ...accountHeaders(site, auth),
    Accept: 'application/json, text/plain, */*',
    Connection: 'close',
    'X-Request-ID': crypto.randomBytes(16).toString('hex'),
    'X-Product': site.product || 'SaaS',
    Authorization: 'Bearer ' + auth.accessToken,
  };
  if (versions.kind === 'cli') h['x-client-platform'] = 'cli';
  return h;
}
