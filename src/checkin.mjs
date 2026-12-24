// 每日自动签到：调用 WorkBuddy / CodeBuddy 的后端签到接口领取每日积分。
//
// 接口口径来自社区实测（Maquer/workbuddy-checkin，源自 cpa-plugin/workbuddy 的
// billing.go / keepalive.go）：
//   POST {billingBase}/v2/billing/meter/checkin-activity-status
//   POST {billingBase}/v2/billing/meter/checkin-status        （主端点失败时的兜底）
//   POST {billingBase}/v2/billing/meter/daily-checkin
// 仅国内版账号支持签到（国际版账号跳过）；签到接口幂等，当日已签到会直接跳过。
//
// 状态落盘到 config 目录下的 checkin.json（跟随 setConfigDir / WB_CONFIG_DIR 变化）。
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './config.mjs';
import { ensureToken, getAuth } from './auth.mjs';
import { listAccounts, markSuccess } from './pool.mjs';
import { billingHeaders } from './headers.mjs';
import { queryCredit } from './upstream.mjs';
import { recordBalance } from './usage.mjs';
import { log, warn } from './log.mjs';

const EP_STATUS = '/v2/billing/meter/checkin-activity-status';
const EP_STATUS_FALLBACK = '/v2/billing/meter/checkin-status';
const EP_DAILY_CHECKIN = '/v2/billing/meter/daily-checkin';

/** 与 config.json 同目录。 */
const stateFile = () => path.join(paths.root, 'checkin.json');

/** 本地日期键 YYYY-MM-DD（不能用 toISOString，东八区会错位到前一天）。 */
export function localDateKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 解析 HH:mm 为当天分钟数；非法输入返回 null。 */
export function parseCheckinTime(str) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(str || '').trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

const boolOf = (v) => v === true || v === 1 || v === 'true' || v === '1';
const numOf = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * 归一化签到状态（兼容 snake_case 与 camelCase 两种字段命名）。
 * 主端点实测返回 snake_case（today_checked_in），fallback 新接口可能返回 camelCase。
 */
export function normalizeCheckinStatus(data) {
  if (!data || typeof data !== 'object') return {};
  const pick = (...keys) => {
    for (const k of keys) if (data[k] !== undefined && data[k] !== null) return data[k];
    return undefined;
  };
  return {
    active: boolOf(pick('active', 'Active')),
    todayCheckedIn: boolOf(pick('today_checked_in', 'todayCheckedIn')),
    streakDays: numOf(pick('streak_days', 'streakDays')),
    dailyCredit: numOf(pick('daily_credit', 'dailyCredit')),
    todayCredit: numOf(pick('today_credit', 'todayCredit')),
    totalCredits: numOf(pick('total_credits', 'totalCredits')),
    cumulativeDays: numOf(pick('cumulative_days', 'cumulativeDays')),
    tomorrowCredit: numOf(pick('tomorrow_credit', 'tomorrowCredit')),
    weekCheckinDays: numOf(pick('week_checkin_days', 'weekCheckinDays')),
    activityName: String(pick('activity_name', 'activityName') || ''),
    startTime: String(pick('start_time', 'startTime') || ''),
    endTime: String(pick('end_time', 'endTime') || ''),
  };
}

/** 上游「今日已签到」类软失败/提示的识别。 */
export function isAlreadyCheckedMessage(msg) {
  const s = String(msg || '');
  const low = s.toLowerCase();
  return /already|checked[\s_-]?in/.test(low) || /已签|今日/.test(s);
}

function loadState() {
  try {
    const f = stateFile();
    if (fs.existsSync(f)) {
      const s = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (s && typeof s === 'object') return s;
    }
  } catch (e) {
    warn('[签到] checkin.json 读取失败，忽略旧记录：', e.message);
  }
  return { version: 1, lastSuccessDate: null, lastAttemptAt: null, lastRun: null };
}

function saveState(state) {
  try {
    fs.writeFileSync(stateFile(), JSON.stringify(state, null, 2) + '\n', 'utf8');
  } catch (e) {
    warn('[签到] checkin.json 写入失败：', e.message);
  }
}

/** 最近一次签到结果（供 CLI / 控制台查看）。 */
export function checkinSnapshot() {
  return loadState();
}

class CheckinError extends Error {
  constructor(message, { status = 0, code = null, raw = null } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.raw = raw;
  }
}

/** POST 计费接口，返回 data；业务错误抛 CheckinError（带 status / code / raw）。 */
async function postBilling(cfg, site, accountId, endpoint, body = {}, fetchImpl = fetch) {
  await ensureToken(cfg, site, { accountId });
  const siteCfg = cfg.sites[site];
  const auth = getAuth(site);
  const base = siteCfg.billingBase || siteCfg.apiBase;
  if (!base) throw new CheckinError(`[${site}] 站点未配置 billingBase，无法签到`);
  const timeoutMs = cfg.timeouts?.metaMs ?? 30000;
  let res;
  let text;
  try {
    res = await fetchImpl(base + endpoint, {
      method: 'POST',
      headers: billingHeaders(siteCfg, auth),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (e) {
    throw new CheckinError(`[${site}] 签到接口请求失败：${e?.message || e}`);
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new CheckinError(`[${site}] 签到接口返回无法解析（HTTP ${res.status}）`, { status: res.status });
  }
  if (!res.ok) {
    const msg = json?.msg || json?.error?.message || text.slice(0, 200);
    throw new CheckinError(`HTTP ${res.status}：${msg}`, { status: res.status, code: json?.code ?? null, raw: json });
  }
  if (json && json.code !== undefined && json.code !== 0) {
    throw new CheckinError(`code=${json.code} ${json.msg || ''}`.trim(), { status: res.status, code: json.code, raw: json });
  }
  return json?.data;
}

/** 查询签到状态（主端点失败自动试 fallback）。 */
export async function fetchCheckinStatus(cfg, site, accountId, { fetchImpl = fetch } = {}) {
  let lastErr = null;
  for (const ep of [EP_STATUS, EP_STATUS_FALLBACK]) {
    try {
      const data = await postBilling(cfg, site, accountId, ep, {}, fetchImpl);
      return normalizeCheckinStatus(data);
    } catch (e) {
      lastErr = e;
      if (e.status === 401) break; // 鉴权问题换端点也没用
    }
  }
  throw lastErr || new CheckinError(`[${site}] 签到状态查询失败`);
}

/** 执行每日签到（幂等；已签到返回 skipped 结果）。 */
export async function performDailyCheckin(cfg, site, accountId, { fetchImpl = fetch } = {}) {
  try {
    const data = await postBilling(cfg, site, accountId, EP_DAILY_CHECKIN, {}, fetchImpl);
    return { success: true, skipped: false, ...(data && typeof data === 'object' ? data : {}) };
  } catch (e) {
    // 业务软失败（如当日已签到）按已有状态处理，不当作异常
    if (isAlreadyCheckedMessage(e.message)) {
      return { success: true, skipped: true, already: true, message: e.message };
    }
    return { success: false, skipped: false, error: e.message, status: e.status || 0, code: e.code ?? null };
  }
}

function isGlobalAccount(auth) {
  const d = String(auth?.domain || '').toLowerCase();
  return d === 'workbuddy.ai' || d.endsWith('.workbuddy.ai');
}

/** 对单个账号执行：查状态 → 未签则签 → 查余额 → 余额 > 0 时解除号池耗尽标记。 */
async function checkinAccount(cfg, site, account, { fetchImpl = fetch } = {}) {
  const base = {
    id: account.id,
    label: account.label || account.nickname || account.id,
    uid: account.uid ? String(account.uid).slice(0, 8) + '…' : null,
    site,
  };
  if (isGlobalAccount(account)) {
    return { ...base, success: false, skipped: true, reason: 'global', message: '国际版账号不支持签到' };
  }
  try {
    await ensureToken(cfg, site, { accountId: account.id });
    const status = await fetchCheckinStatus(cfg, site, account.id, { fetchImpl });
    const out = { ...base, status };
    let result;
    if (status.todayCheckedIn) {
      result = { ...out, success: true, skipped: true, reason: 'already', message: '今日已签到' };
    } else if (!status.active) {
      result = { ...out, success: false, skipped: true, reason: 'inactive', message: '签到活动未开启' };
    } else {
      const r = await performDailyCheckin(cfg, site, account.id, { fetchImpl });
      if (!r.success) {
        result = { ...out, success: false, skipped: false, reason: 'error', message: r.error || '签到失败' };
      } else if (r.skipped) {
        result = { ...out, success: true, skipped: true, reason: 'already', message: '今日已签到（上游确认）', checkin: r };
      } else {
        const gained = r.dailyCredit ?? r.rewardCredit ?? r.credit ?? status.dailyCredit ?? 0;
        result = {
          ...out,
          success: true,
          skipped: false,
          reason: 'ok',
          message: gained ? `签到成功，+${gained} 积分` : '签到成功',
          gained,
          checkin: r,
        };
      }
    }

    // 查询签到后的余额；余额 > 0 时清掉号池里的「额度耗尽」标记，避免刚领的积分要等 6 小时才生效
    try {
      const credit = await queryCredit(cfg, site, account.id);
      result.creditRemain = credit.remain;
      if (typeof credit.remain === 'number') recordBalance(`${site}/${base.label}`, credit.remain);
      if (credit.remain > 0) markSuccess(site, account.id);
    } catch (e) {
      result.creditError = e.message;
    }
    return result;
  } catch (e) {
    return { ...base, success: false, skipped: false, reason: 'error', message: e.message || String(e) };
  }
}

/**
 * 执行一次签到（默认针对 config.checkin.site / 全部启用账号）。
 * 返回 { ok, site, date, at, results }。只要启用的账号全部成功（含已签到）即 ok=true。
 */
export async function runCheckin(cfg, { site = cfg.checkin?.site || 'cn-cli', accountId = null, fetchImpl = fetch, save = true } = {}) {
  const at = new Date();
  const date = localDateKey(at);
  const siteCfg = cfg.sites?.[site];
  if (!siteCfg) throw new Error(`未知签到站点：${site}`);
  const all = listAccounts(site);
  const accounts = all.filter((a) => (accountId ? a.id === accountId : a.enabled !== false));
  if (!accounts.length) {
    const empty = { ok: false, site, date, at: at.toISOString(), results: [], message: '没有可签到的账号（未登录或全部被禁用）' };
    if (save) saveState({ ...loadState(), lastAttemptAt: at.getTime(), lastRun: empty });
    return empty;
  }

  const results = [];
  for (const acc of accounts) {
    results.push(await checkinAccount(cfg, site, acc, { fetchImpl }));
  }
  const ok = results.length > 0 && results.every((r) => r.success);
  const summary = results
    .map((r) => `${r.label}: ${r.success ? r.message : '失败：' + r.message}`)
    .join('；');
  const report = { ok, site, date, at: at.toISOString(), summary, results };

  if (save) {
    const prev = loadState();
    saveState({
      ...prev,
      version: 1,
      lastAttemptAt: at.getTime(),
      lastAttemptDate: date,
      lastSuccessDate: ok ? date : prev.lastSuccessDate,
      lastRun: report,
    });
  }

  if (ok) log(`[签到] ${summary}`);
  else warn(`[签到] ${summary}`);
  return report;
}

/**
 * 调度判定（纯函数，便于单测）：此刻是否应该自动签到。
 * 条件：已启用；到了设定时间；今天尚未成功；不在失败重试冷却中。
 */
export function shouldRunScheduledCheckin({ cfg, state, now = new Date() }) {
  const conf = cfg.checkin || {};
  if (conf.enabled === false) return false;
  const target = parseCheckinTime(conf.time ?? '08:05');
  if (target === null) return false;
  const nowMin = now.getHours() * 60 + now.getMinutes();
  if (nowMin < target) return false;
  const today = localDateKey(now);
  if (state?.lastSuccessDate === today) return false;
  const retryMs = Math.max(1, Number(conf.retryMinutes ?? 30)) * 60_000;
  if (state?.lastAttemptAt && now.getTime() - state.lastAttemptAt < retryMs) return false;
  return true;
}

let schedulerTimer = null;

/**
 * 在服务进程内启动签到定时器（每分钟检查一次，到点且今天未签就执行）。
 * 返回停止函数。注意：interval 已 unref，不会阻止进程退出。
 */
export function startCheckinScheduler(cfg, { intervalMs = 60_000, startupDelayMs = 3000 } = {}) {
  if (cfg.checkin?.enabled === false) {
    log('[签到] 已禁用（config.json checkin.enabled = false）');
    return () => {};
  }
  const tick = async () => {
    try {
      if (!shouldRunScheduledCheckin({ cfg, state: loadState(), now: new Date() })) return;
      await runCheckin(cfg);
    } catch (e) {
      warn('[签到] 定时任务执行失败：', e.message || e);
    }
  };
  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = setInterval(tick, intervalMs);
  schedulerTimer.unref?.();
  const startup = setTimeout(tick, startupDelayMs);
  startup.unref?.();
  log(`[签到] 自动签到已启用：每天 ${cfg.checkin?.time ?? '08:05'} 检查 ${cfg.checkin?.site || 'cn-cli'} 账号`);
  return () => {
    if (schedulerTimer) clearInterval(schedulerTimer);
    schedulerTimer = null;
    clearTimeout(startup);
  };
}
