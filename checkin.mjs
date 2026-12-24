// 每日自动签到（手动执行 / 查看状态）：
//   node checkin.mjs             立即执行签到（默认针对 config.json checkin.site 的全部启用账号）
//   node checkin.mjs --status    只查询今日签到状态，不签到
//   node checkin.mjs --site cn-cli
//   node checkin.mjs --account acc_xxx
//
// 服务进程（server.mjs）在后台也会按 config.json 的 checkin.time 自动执行，
// 这里主要用于手动触发、排障和查看结果。
import { loadConfig, siteKeys } from './src/config.mjs';
import { listAccounts } from './src/pool.mjs';
import { runCheckin, fetchCheckinStatus, checkinSnapshot } from './src/checkin.mjs';

const args = process.argv.slice(2);
const valOf = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : null;
};
const statusOnly = args.includes('--status');
const cfg = loadConfig();
const site = valOf('--site') || cfg.checkin?.site || 'cn-cli';
const accountId = valOf('--account');

if (!cfg.sites?.[site]) {
  console.error(`未知站点：${site}（可用：${siteKeys(cfg).join(', ')}）`);
  process.exit(1);
}

function fmtStatus(s) {
  if (!s || !s.active) return '活动未开启';
  return `${s.todayCheckedIn ? '今日已签到' : '今日未签到'}`
    + `${s.streakDays ? ` · 连续 ${s.streakDays} 天` : ''}`
    + `${s.dailyCredit ? ` · 每日 ${s.dailyCredit} 积分` : ''}`
    + `${s.totalCredits ? ` · 累计已领 ${s.totalCredits}` : ''}`;
}

if (statusOnly) {
  const accounts = listAccounts(site).filter((a) => (accountId ? a.id === accountId : a.enabled !== false));
  if (!accounts.length) {
    console.log(`[${site}] 没有可查询的账号（未登录或全部被禁用）`);
    process.exit(1);
  }
  let bad = 0;
  for (const a of accounts) {
    const label = a.label || a.nickname || a.id;
    try {
      const s = await fetchCheckinStatus(cfg, site, a.id);
      console.log(`[${site}] ${label}  ${fmtStatus(s)}`);
    } catch (e) {
      bad++;
      console.log(`[${site}] ${label}  查询失败：${e.message}`);
    }
  }
  const last = checkinSnapshot().lastRun;
  if (last) console.log(`\n上次自动签到：${last.at}  ${last.ok ? '成功' : '失败'}  ${last.summary || ''}`);
  process.exit(bad ? 1 : 0);
}

try {
  const r = await runCheckin(cfg, { site, accountId });
  console.log(`[签到] ${r.date} 站点 ${r.site}`);
  for (const a of r.results) {
    const credit = typeof a.creditRemain === 'number' ? `  剩余积分 ${a.creditRemain}` : '';
    console.log(`  · ${a.label}：${a.success ? a.message : '失败：' + a.message}${credit}`);
  }
  if (!r.ok) {
    console.log(`\n签到未全部成功，稍后（${cfg.checkin?.retryMinutes ?? 30} 分钟）服务会自动重试。`);
    process.exit(1);
  }
} catch (e) {
  console.error('签到失败：' + (e.message || e));
  process.exit(1);
}
