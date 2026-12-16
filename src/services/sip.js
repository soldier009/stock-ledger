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
 *
 * 「期次源」抽象：独立定投计划与组合成员被统一成同一种形状喂进引擎，
 * 区别只在溯源字段：
 * - 独立计划：sourceId = plan.id，comboId = ''
 * - 组合成员：sourceId = member.id，comboId = combo.id
 * 写入交易时分别落到 trades.sip_plan_id / trades.sip_combo_id。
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

/**
 * 汇总所有「期次源」：独立定投计划 + 组合成员。
 * 组合本身是总开关（enabled=false 时其成员全部不参与）；
 * 组合成员还有成员级 enabled。
 * 字段尽量保留原始值，语义与独立计划完全一致。
 */
export function collectSipSources(settings) {
  const sources = []
  const plans = (settings && settings.sipPlans) || []
  const combos = (settings && settings.sipCombos) || []
  for (const plan of plans) {
    if (!plan || !plan.enabled) continue
    if (!/^\d{6}$/.test(String(plan.code || ''))) continue
    if (!(Number(plan.amount) > 0)) continue
    sources.push({
      ...plan,
      sourceId: plan.id,
      comboId: '',
      comboName: '',
      lastRun: plan.lastRun || '',
      created: plan.created || ''
    })
  }
  for (const combo of combos) {
    if (!combo || !combo.enabled) continue // 组合是总开关
    const members = Array.isArray(combo.members) ? combo.members : []
    for (const member of members) {
      if (!member || member.enabled === false) continue
      if (!/^\d{6}$/.test(String(member.code || ''))) continue
      if (!(Number(member.amount) > 0)) continue
      sources.push({
        ...member,
        sourceId: member.id,
        comboId: combo.id,
        comboName: combo.name || '',
        // 成员自身没有 created，用组合创建日作为起算基准
        created: member.created || combo.created || '',
        lastRun: member.lastRun || ''
      })
    }
  }
  return sources
}

/**
 * 计划在 (lastRun, today] 内的应投日列表（升序）。无 lastRun 时从计划创建日起算。
 *
 * startFromToday（新建时的「当天生效」开关）：
 * - 缺省 / true：创建日当天算第 1 期（老计划没有这个字段，按此原逻辑执行）
 * - false：创建日当天不算，首期顺延到下一个应投日
 * 只影响第一期；一旦存下（写入计划对象）就不能再改，编辑入口不暴露该开关。
 */
export function dueDatesOf(plan, todayStr) {
  const start = plan.lastRun || plan.created
  if (!start) return []
  const dates = []
  if (plan.freq === 'weekly' || plan.freq === 'daily') {
    const fromToday = plan.startFromToday !== false
    let d = dayjs(plan.lastRun ? plan.lastRun : start).add(plan.lastRun ? 1 : fromToday ? 0 : 1, 'day')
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
    // 首期口径：当天生效 → cand >= created；不生效 → 首期顺延（cand 必须晚于 created）
    const ok = plan.lastRun ? cand > plan.lastRun : plan.startFromToday === false ? cand > plan.created : cand >= plan.created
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
  const sources = collectSipSources(settings)
  if (!sources.length) return { plans: 0, recorded: 0, skipped: 0, waiting: 0, waitingList: [], failed: false }
  const today = dayjs().format('YYYY-MM-DD')
  const items = []
  const skipped = []
  let failed = false
  let waiting = 0
  const waitingList = []
  for (const src of sources) {
    for (const d of dueDatesOf(src, today)) {
      // 本地查重：同基金同应投日已有一笔买入（含手动补录）→ 视为已记，推进 lastRun
      const dup = portfolio.trades.some(
        (t) => t.market === 'O' && t.code === src.code && t.date === d && t.type === 'buy'
      )
      if (dup) {
        skipped.push({ date: d, code: src.code, name: src.name || src.code, amount: src.amount })
        await markSourceRun(settings, src, d)
        continue
      }
      let nav
      try {
        nav = await resolveConfirmNav(src.code, d)
      } catch {
        failed = true
        break // 网络失败：本次停止该源，lastRun 未推进，下次打开重试
      }
      if (nav.pending) {
        // 应投日净值未公布：等下次打开按真实净值记，不暂估
        waiting++
        waitingList.push({ date: d, code: src.code, name: src.name || src.code, latest: nav.date })
        break
      }
      const { shares, fee } = subscribeSplit(src.amount, src.rate ?? settings.fundFee.buy, nav.nav)
      await portfolio.addTrade({
        date: d,
        market: 'O',
        code: src.code,
        name: src.name || src.code,
        type: 'buy',
        shares,
        price: nav.nav,
        fee,
        tax: 0,
        amount: 0,
        // 定投按金额申购：存下每期实付金额，编辑时可原样回填
        pay_amount: Math.round((Number(src.amount) || 0) * 100) / 100,
        no_cash: src.noCash ? 1 : 0,
        note: '定投',
        tag: [],
        purpose: '',
        broker: src.broker || portfolio.defaultBroker || DEFAULT_BROKER,
        // 溯源：独立计划填 plan.id / 组合成员填 member.id，组合成员另填组合 id
        sip_plan_id: src.sourceId || '',
        sip_combo_id: src.comboId || ''
      })
      await markSourceRun(settings, src, d)
      items.push({ date: d, code: src.code, name: src.name || src.code, amount: src.amount })
    }
  }
  if (items.length || skipped.length || failed) {
    await settings.saveSipNotice({ ts: Date.now(), items, skipped, failed })
  }
  return { plans: sources.length, recorded: items.length, skipped: skipped.length, waiting, waitingList, failed }
}

/** 推进期次源的 lastRun：组合成员推进成员级，独立计划推进计划级 */
async function markSourceRun(settings, src, date) {
  if (src.comboId) await settings.markSipMemberRun(src.comboId, src.sourceId, date)
  else await settings.markSipRun(src.sourceId, date)
}
