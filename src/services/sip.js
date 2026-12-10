/**
 * 定投自动补记引擎
 *
 * 无后端 PWA 做不到「到点自动记」，等价形态：每次打开 app 时，
 * 把每个启用计划「上次已记期」之后到期未记的期次自动生成申购记录。
 *
 * 关键规则：
 * - 只在确认净值已公布后才入账（应投日净值未出 → 本期跳过，下次打开再记）。
 *   自动记账晚半天没关系，换来净值永远真实，不需要「确认中暂估 + 事后修份额」。
 * - 双重防重：计划 lastRun 逐期推进 + 本地交易查重（同基金+同应投日+买入，
 *   用户手动补录过也算已记），多设备同时打开不会双记。
 * - 网络失败：该计划本次停止，lastRun 不推进，下次打开重试，绝不漏记。
 */
import dayjs from 'dayjs'
import { resolveConfirmNav, subscribeSplit } from './fund'
import { useSettingsStore } from '../stores/settings'
import { usePortfolioStore } from '../stores/portfolio'
import { DEFAULT_BROKER } from '../constants'

const MAX_PERIODS = 62 // 单次最多补 62 期，防止异常数据导致死循环

/** 某月「第 day 日」的实际日期（day 超出当月天数时取月末，如 31 日在 2 月记 28/29 日） */
function monthDay(y, m, day) {
  const last = new Date(y, m + 1, 0).getDate()
  return dayjs(new Date(y, m, Math.min(day, last))).format('YYYY-MM-DD')
}

/** 计划在 (lastRun, today] 内的应投日列表（升序）。无 lastRun 时从计划创建日起算 */
export function dueDatesOf(plan, todayStr) {
  const start = plan.lastRun || plan.created
  if (!start) return []
  const dates = []
  if (plan.freq === 'weekly' || plan.freq === 'daily') {
    let d = dayjs(plan.lastRun ? plan.lastRun : start).add(plan.lastRun ? 1 : 0, 'day')
    const end = dayjs(todayStr)
    while (!d.isAfter(end) && dates.length < MAX_PERIODS) {
      // daily：每天都投；weekly：只投选定的星期几
      if (plan.freq === 'daily' || d.day() === Number(plan.weekday)) dates.push(d.format('YYYY-MM-DD'))
      d = d.add(1, 'day')
    }
    return dates
  }
  // 月度：day=1..31
  const day = Math.min(31, Math.max(1, Number(plan.day) || 1))
  let y = dayjs(start).year()
  let m = dayjs(start).month()
  const end = dayjs(todayStr)
  while (y * 12 + m <= end.year() * 12 + end.month() && dates.length < MAX_PERIODS) {
    const cand = monthDay(y, m, day)
    const ok = plan.lastRun ? cand > plan.lastRun : cand >= plan.created
    if (ok && !dayjs(cand).isAfter(end)) dates.push(cand)
    m++
    if (m > 11) {
      m = 0
      y++
    }
  }
  return dates
}

/**
 * 打开 app 时调用：补记所有到期未记的定投期次。
 * 结果写入 settings.sipNotice 供总览提示条展示：
 * - items：本次自动生成的期次
 * - skipped：因「该日已有一笔买入」（含手动补录）而跳过的期次——不提示会让人以为漏记了
 * - failed：取确认净值失败（网络/接口异常），本期未记，下次打开自动重试
 * 返回统计 { plans, recorded, skipped, waiting, failed }（「重新核算」诊断弹窗用）。
 */
export async function runSipAutoRecord() {
  const settings = useSettingsStore()
  const portfolio = usePortfolioStore()
  const plans = (settings.sipPlans || []).filter(
    (p) => p.enabled && /^\d{6}$/.test(p.code) && Number(p.amount) > 0
  )
  if (!plans.length) return { plans: 0, recorded: 0, skipped: 0, waiting: 0, waitingList: [], failed: false }
  const today = dayjs().format('YYYY-MM-DD')
  const items = []
  const skipped = []
  let failed = false
  let waiting = 0
  const waitingList = []
  for (const plan of plans) {
    for (const d of dueDatesOf(plan, today)) {
      // 本地查重：同基金同应投日已有一笔买入（含手动补录）→ 视为已记，推进 lastRun
      const dup = portfolio.trades.some(
        (t) => t.market === 'O' && t.code === plan.code && t.date === d && t.type === 'buy'
      )
      if (dup) {
        skipped.push({ date: d, code: plan.code, name: plan.name || plan.code, amount: plan.amount })
        await settings.markSipRun(plan.id, d)
        continue
      }
      let nav
      try {
        nav = await resolveConfirmNav(plan.code, d)
      } catch {
        failed = true
        break // 网络失败：本次停止该计划，lastRun 未推进，下次打开重试
      }
      if (nav.pending) {
        // 应投日净值未公布：等下次打开按真实净值记，不暂估
        waiting++
        waitingList.push({ date: d, code: plan.code, name: plan.name || plan.code, latest: nav.date })
        break
      }
      const { shares, fee } = subscribeSplit(plan.amount, plan.rate ?? settings.fundFee.buy, nav.nav)
      await portfolio.addTrade({
        date: d,
        market: 'O',
        code: plan.code,
        name: plan.name || plan.code,
        type: 'buy',
        shares,
        price: nav.nav,
        fee,
        tax: 0,
        amount: 0,
        // 定投按金额申购：存下每期实付金额，编辑时可原样回填
        pay_amount: Math.round((Number(plan.amount) || 0) * 100) / 100,
        no_cash: plan.noCash ? 1 : 0,
        note: '定投',
        tag: [],
        purpose: '',
        broker: plan.broker || portfolio.defaultBroker || DEFAULT_BROKER
      })
      await settings.markSipRun(plan.id, d)
      items.push({ date: d, code: plan.code, name: plan.name || plan.code, amount: plan.amount })
    }
  }
  if (items.length || skipped.length || failed) {
    await settings.saveSipNotice({ ts: Date.now(), items, skipped, failed })
  }
  return { plans: plans.length, recorded: items.length, skipped: skipped.length, waiting, waitingList, failed }
}
