// 每日自动签到测试：状态归一化、调度判定、mock 上游完整签到流程。
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-checkin-'));
const { setConfigDir } = await import('../src/config.mjs');
setConfigDir(tmpDir);
const checkin = await import('../src/checkin.mjs');
const pool = await import('../src/pool.mjs');

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const acct = (n, extra = {}) => ({
  id: `acc_${n}`,
  accessToken: `tok-${n}`,
  refreshToken: `rt-${n}`,
  uid: `uid-${n}`,
  nickname: `号${n}`,
  label: `账号${n}`,
  expiresAt: Date.now() + 3600_000,
  enabled: true,
  ...extra,
});

function freshPool(accounts) {
  setConfigDir(tmpDir);
  fs.rmSync(path.join(tmpDir, 'auth.cn-cli.pool.json'), { force: true });
  fs.rmSync(path.join(tmpDir, 'auth.cn-cli.json'), { force: true });
  fs.rmSync(path.join(tmpDir, 'auth.json'), { force: true });
  fs.rmSync(path.join(tmpDir, 'checkin.json'), { force: true });
  if (accounts) {
    fs.writeFileSync(path.join(tmpDir, 'auth.cn-cli.pool.json'), JSON.stringify({ version: 1, nextLabel: 1, accounts }));
  }
}

const baseCfg = () => ({
  defaultSite: 'cn-cli',
  sites: {
    'cn-cli': {
      enabled: true,
      apiBase: 'https://copilot.tencent.com',
      billingBase: 'https://www.codebuddy.cn',
      origin: 'https://www.codebuddy.cn',
      userAgent: 'CLI/2.63.2 CodeBuddy/2.63.2',
      product: 'SaaS',
    },
  },
  timeouts: { metaMs: 5000 },
  checkin: { enabled: true, site: 'cn-cli', time: '08:05', retryMinutes: 30 },
});

/** 造一个假的 fetch：按 URL 后缀返回预设响应，并记录调用。 */
function mockFetch(routes) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: init.body, headers: init.headers });
    for (const [suffix, handler] of Object.entries(routes)) {
      if (String(url).endsWith(suffix)) {
        const out = typeof handler === 'function' ? handler(url, init) : handler;
        const text = typeof out === 'string' ? out : JSON.stringify(out);
        return {
          ok: out?.__status ? out.__status < 400 : true,
          status: out?.__status || 200,
          text: async () => text,
        };
      }
    }
    return { ok: false, status: 404, text: async () => 'not found' };
  };
  return calls;
}

const creditResp = {
  code: 0,
  data: {
    Response: {
      Data: {
        Accounts: [{ PackageName: '体验版', CycleCapacitySize: 500, CycleCapacityRemain: 200, CycleCapacityUsed: 300 }],
      },
    },
  },
};

describe('normalizeCheckinStatus', () => {
  test('snake_case（主端点实测格式）', () => {
    const s = checkin.normalizeCheckinStatus({
      active: true,
      today_checked_in: true,
      streak_days: 10,
      daily_credit: 100,
      today_credit: 100,
      total_credits: 1000,
      cumulative_days: 10,
      tomorrow_credit: 100,
      activity_name: 'Buddy应用',
    });
    assert.equal(s.active, true);
    assert.equal(s.todayCheckedIn, true);
    assert.equal(s.streakDays, 10);
    assert.equal(s.dailyCredit, 100);
    assert.equal(s.totalCredits, 1000);
    assert.equal(s.activityName, 'Buddy应用');
  });

  test('camelCase（fallback 接口）', () => {
    const s = checkin.normalizeCheckinStatus({
      active: true,
      todayCheckedIn: false,
      streakDays: 3,
      dailyCredit: 100,
      weekCheckinDays: 2,
    });
    assert.equal(s.todayCheckedIn, false);
    assert.equal(s.streakDays, 3);
    assert.equal(s.weekCheckinDays, 2);
  });

  test('空值不崩溃', () => {
    assert.deepEqual(checkin.normalizeCheckinStatus(null), {});
    assert.equal(checkin.normalizeCheckinStatus({}).todayCheckedIn, false);
  });
});

describe('parseCheckinTime / isAlreadyCheckedMessage', () => {
  test('时间解析', () => {
    assert.equal(checkin.parseCheckinTime('08:05'), 485);
    assert.equal(checkin.parseCheckinTime('8:05'), 485);
    assert.equal(checkin.parseCheckinTime('23:59'), 1439);
    assert.equal(checkin.parseCheckinTime('24:00'), null);
    assert.equal(checkin.parseCheckinTime('abc'), null);
    assert.equal(checkin.parseCheckinTime(''), null);
  });

  test('已签到提示识别', () => {
    assert.equal(checkin.isAlreadyCheckedMessage('code=10001 今日已签到'), true);
    assert.equal(checkin.isAlreadyCheckedMessage('Already checked in today'), true);
    assert.equal(checkin.isAlreadyCheckedMessage('code=14018 额度已用尽'), false);
  });
});

describe('shouldRunScheduledCheckin', () => {
  const cfg = baseCfg();
  const at = (h, m) => new Date(2026, 11, 24, h, m, 0);

  test('到点且今天未签 → 执行', () => {
    assert.equal(checkin.shouldRunScheduledCheckin({ cfg, state: {}, now: at(8, 5) }), true);
    assert.equal(checkin.shouldRunScheduledCheckin({ cfg, state: {}, now: at(12, 0) }), true);
  });

  test('没到点 → 不执行', () => {
    assert.equal(checkin.shouldRunScheduledCheckin({ cfg, state: {}, now: at(8, 4) }), false);
  });

  test('今天已成功 → 不重复执行', () => {
    assert.equal(checkin.shouldRunScheduledCheckin({ cfg, state: { lastSuccessDate: '2026-12-24' }, now: at(12, 0) }), false);
    assert.equal(checkin.shouldRunScheduledCheckin({ cfg, state: { lastSuccessDate: '2026-12-23' }, now: at(12, 0) }), true);
  });

  test('失败后在 retryMinutes 内不重试，过了再试', () => {
    const lastAttemptAt = at(9, 0).getTime();
    assert.equal(checkin.shouldRunScheduledCheckin({ cfg, state: { lastAttemptAt }, now: at(9, 10) }), false);
    assert.equal(checkin.shouldRunScheduledCheckin({ cfg, state: { lastAttemptAt }, now: at(9, 31) }), true);
  });

  test('enabled=false → 永不执行', () => {
    const off = { ...cfg, checkin: { ...cfg.checkin, enabled: false } };
    assert.equal(checkin.shouldRunScheduledCheckin({ cfg: off, state: {}, now: at(12, 0) }), false);
  });
});

describe('runCheckin：mock 上游完整流程', () => {
  test('今日已签到 → 跳过签到接口，清理号池耗尽标记', async () => {
    freshPool([acct(1, { exhaustedAt: Date.now(), failCount: 3 })]);
    const calls = mockFetch({
      '/checkin-activity-status': { code: 0, data: { active: true, today_checked_in: true, daily_credit: 100, streak_days: 10 } },
      '/get-user-resource': creditResp,
    });
    const r = await checkin.runCheckin(baseCfg());
    assert.equal(r.ok, true);
    assert.equal(r.results.length, 1);
    assert.equal(r.results[0].success, true);
    assert.equal(r.results[0].skipped, true);
    assert.equal(r.results[0].reason, 'already');
    assert.equal(r.results[0].status.todayCheckedIn, true);
    assert.equal(r.results[0].creditRemain, 200);
    assert.ok(calls.some((c) => c.url.endsWith('/checkin-activity-status')), '应查询状态');
    assert.ok(!calls.some((c) => c.url.endsWith('/daily-checkin')), '已签到不应再调签到接口');
    // 余额 > 0 → 解除耗尽标记
    const acc = pool.listAccounts('cn-cli')[0];
    assert.equal(acc.exhaustedAt, null);
    assert.equal(acc.failCount, 0);
    // 状态落盘
    const st = JSON.parse(fs.readFileSync(path.join(tmpDir, 'checkin.json'), 'utf8'));
    assert.equal(st.lastSuccessDate, r.date);
  });

  test('今日未签到 → 调 daily-checkin 并返回获得积分', async () => {
    freshPool([acct(1)]);
    const calls = mockFetch({
      '/checkin-activity-status': { code: 0, data: { active: true, today_checked_in: false, daily_credit: 100 } },
      '/daily-checkin': { code: 0, data: {} },
      '/get-user-resource': creditResp,
    });
    const r = await checkin.runCheckin(baseCfg());
    assert.equal(r.ok, true);
    assert.equal(r.results[0].skipped, false);
    assert.equal(r.results[0].reason, 'ok');
    assert.equal(r.results[0].gained, 100);
    assert.equal(r.results[0].creditRemain, 200);
    assert.ok(calls.some((c) => c.url.endsWith('/daily-checkin')));
  });

  test('daily-checkin 返回「今日已签到」业务码 → 视为成功', async () => {
    freshPool([acct(1)]);
    mockFetch({
      '/checkin-activity-status': { code: 0, data: { active: true, today_checked_in: false } },
      '/daily-checkin': { code: 10001, msg: '今日已签到' },
      '/get-user-resource': creditResp,
    });
    const r = await checkin.runCheckin(baseCfg());
    assert.equal(r.ok, true);
    assert.equal(r.results[0].success, true);
    assert.equal(r.results[0].skipped, true);
    assert.equal(r.results[0].reason, 'already');
  });

  test('主状态端点失败 → 自动走 fallback checkin-status', async () => {
    freshPool([acct(1)]);
    const calls = mockFetch({
      '/checkin-activity-status': { __status: 500, code: 500, msg: 'boom' },
      '/checkin-status': { code: 0, data: { active: true, today_checked_in: true } },
      '/get-user-resource': creditResp,
    });
    const r = await checkin.runCheckin(baseCfg());
    assert.equal(r.ok, true);
    assert.equal(r.results[0].status.todayCheckedIn, true);
    assert.ok(calls.some((c) => c.url.endsWith('/checkin-status')));
  });

  test('上游失败 → ok=false，记录失败但不抛错', async () => {
    freshPool([acct(1)]);
    mockFetch({
      '/checkin-activity-status': { __status: 401, code: 12153, msg: 'Offline user session not found' },
      '/get-user-resource': creditResp,
    });
    const r = await checkin.runCheckin(baseCfg());
    assert.equal(r.ok, false);
    assert.equal(r.results[0].success, false);
    assert.match(r.results[0].message, /401/);
    const st = JSON.parse(fs.readFileSync(path.join(tmpDir, 'checkin.json'), 'utf8'));
    assert.ok(st.lastAttemptAt);
    assert.ok(!st.lastSuccessDate);
  });

  test('多账号：只签启用的，禁用的跳过', async () => {
    freshPool([acct(1), acct(2, { enabled: false })]);
    const calls = mockFetch({
      '/checkin-activity-status': { code: 0, data: { active: true, today_checked_in: true } },
      '/get-user-resource': creditResp,
    });
    const r = await checkin.runCheckin(baseCfg());
    assert.equal(r.results.length, 1);
    assert.equal(r.results[0].label, '账号1');
    assert.equal(calls.filter((c) => c.url.endsWith('/checkin-activity-status')).length, 1);
  });

  test('活动未开启 → skipped inactive 且不算成功', async () => {
    freshPool([acct(1)]);
    mockFetch({
      '/checkin-activity-status': { code: 0, data: { active: false, today_checked_in: false } },
      '/get-user-resource': creditResp,
    });
    const r = await checkin.runCheckin(baseCfg());
    assert.equal(r.ok, false);
    assert.equal(r.results[0].skipped, true);
    assert.equal(r.results[0].reason, 'inactive');
  });

  test('没有账号 → ok=false 并给出提示', async () => {
    freshPool([]);
    const r = await checkin.runCheckin(baseCfg());
    assert.equal(r.ok, false);
    assert.match(r.message, /没有可签到的账号/);
  });
});
