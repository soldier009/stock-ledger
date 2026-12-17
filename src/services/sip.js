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
 *
 * onlyEnabled=false 时连停用的计划 / 成员也一并返回（只被停用过滤掉），
 * 供 UI 统计「待记 N 期」时用；自动补记引擎仍只跑 enabled 的源。
 */
export function collectSipSources(settings, options = {}) {
  const onlyEnabled = options.onlyEnabled !== false
  const sources = []
  const plans = (settings && settings.sipPlans) || []
  const combos = (settings && settings.sipCombos) || []
  for (const plan of plans) {
    if (!plan) continue
    if (onlyEnabled && !plan.enabled) continue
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
    if (!combo) continue
    if (onlyEnabled && !combo.enabled) continue // 组合是总开关
    const members = Array.isArray(combo.members) ? combo.members : []
    for (const member of members) {
      if (!member) continue
      if (onlyEnabled && member.enabled === false) continue
      if (!/^\d{6}$/.test(String(member.code || ''))) continue
      if (!(Number(member.amount) > 0)) continue
      sources.push({
        ...member,
        sourceId: member.id,
        comboId: combo.id,
        comboName: combo.name || '',
        // 成员有自己的加入日 created（首期起算基准）；老成员没有该字段时回落组合创建日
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
 * 完整期次日程：从计划创建日（created）起算、到 todayStr 为止的全部应投日（升序）。
 *
 * 与 dueDatesOf 的分工：
 * - dueDatesOf 依赖 lastRun，只给「上次之后」的期次，供自动补记用；
 * - scheduleOf 是绝对序列，供算「第 N 期」。期次号必须基于它，
 *   否则 lastRun 一推进，期次号就会跟着漂移。
 *
 * 首期口径与 dueDatesOf 完全一致（当天生效 / 顺延），保证两边不会算出两套期次。
 */
export function scheduleOf(src, todayStr, limit = MAX_PERIODS) {
  const created = src && src.created
  if (!created) return []
  const fromToday = src.startFromToday !== false
  const dates = []
  const end = dayjs(todayStr)
  if (src.freq === 'weekly' || src.freq === 'daily') {
    let d = dayjs(created).add(fromToday ? 0 : 1, 'day')
    while (!d.isAfter(end) && dates.length < limit) {
      // daily：每天都投；weekly：只投选定的星期几
      if (src.freq === 'daily' || d.day() === Number(src.weekday)) dates.push(d.format('YYYY-MM-DD'))
      d = d.add(1, 'day')
    }
    return dates
  }
  // 月度：day=1..31
  const day = Math.min(31, Math.max(1, Number(src.day) || 1))
  let y = dayjs(created).year()
  let m = dayjs(created).month()
  while (y * 12 + m <= end.year() * 12 + end.month() && dates.length < limit) {
    const cand = monthDay(y, m, day)
    const ok = fromToday ? cand >= created : cand > created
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
 * 某个应投日是该期次源的第几期（1 起）。不在日程里返回 0。
 */
export function periodNumberOf(src, date) {
  if (!src || !date) return 0
  const sched = scheduleOf(src, date, 2000)
  const i = sched.indexOf(date)
  return i >= 0 ? i + 1 : 0
}

/**
 * 定投待办清单：每个期次源取「最新一期尚未记录的应投日」。
 *
 * 口径：
 * - 只看启用中的源（停用的计划/成员不产生待办）；
 * - 「已记录」按全局查重：同基金 + 同应投日 + 买入（手动补录过也算已记）；
 * - 每个源最多 1 项待办（漏了多期时以最新一期为准，避免清单被历史欠账淹没）。
 */
export function sipTodoList(settings, portfolio, todayStr) {
  const today = todayStr || dayjs().format('YYYY-MM-DD')
  const sources = collectSipSources(settings)
  const trades = (portfolio && portfolio.trades) || []
  const out = []
  for (const src of sources) {
    const sched = scheduleOf(src, today, 2000)
    let pending = null
    let pendingCount = 0
    for (let i = 0; i < sched.length; i++) {
      const d = sched[i]
      const dup = trades.some((t) => t.market === 'O' && t.code === src.code && t.date === d && t.type === 'buy')
      if (!dup) {
        // pending 取最新一期（清单每源只列一条），pendingCount 记全部漏记期数（badge 用）
        pendingCount++
        pending = { date: d, period: i + 1 }
      }
    }
    if (!pending) continue
    out.push({
      sourceId: src.sourceId,
      comboId: src.comboId,
      comboName: src.comboName,
      code: src.code,
      name: src.name || src.code,
      amount: Number(src.amount) || 0,
      rate: src.rate === undefined || src.rate === null ? null : Number(src.rate),
      noCash: src.noCash !== false,
      freq: src.freq,
      day: src.day,
      weekday: src.weekday,
      date: pending.date,
      period: pending.period,
      pendingCount
    })
  }
  out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  return out
}

/**
 * 最近一个已到期的应投日（没有待办时手动记本期用它做默认日期）。
 */
export function lastDueDateOf(src, todayStr) {
  const today = todayStr || dayjs().format('YYYY-MM-DD')
  const sched = scheduleOf(src, today, 2000)
  return sched.length ? sched[sched.length - 1] : ''
}

/**
 * 某个期次源的「手动记本期」上下文（字段齐全，可直接传给 recordSipPeriod）。
 *
 * 待办项本身不含 created/lastRun/broker，所以这里把完整源合并进来；
 * 有待办时以待办为准，没有待办时回落到最近一个已到期应投日。
 */
export function sipRecordSource(settings, portfolio, sourceId, comboId, todayStr) {
  const all = collectSipSources(settings, { onlyEnabled: false })
  const src = all.find((s) => s.sourceId === sourceId && s.comboId === (comboId || ''))
  if (!src) return null
  const todo = sipTodoList(settings, portfolio, todayStr).find(
    (t) => t.sourceId === sourceId && t.comboId === (comboId || '')
  )
  const today = todayStr || dayjs().format('YYYY-MM-DD')
  const date = (todo && todo.date) || lastDueDateOf(src, today)
  const period = (todo && todo.period) || periodNumberOf(src, date)
  return {
    ...src,
    sourceId: src.sourceId,
    comboId: src.comboId,
    created: src.created,
    lastRun: src.lastRun,
    broker: src.broker,
    name: src.name || src.code,
    amount: todo ? todo.amount : Number(src.amount) || 0,
    rate: todo ? todo.rate : src.rate === undefined || src.rate === null ? null : Number(src.rate),
    noCash: todo ? todo.noCash : src.noCash !== false,
    date,
    period
  }
}

/**
 * 手动「记本期」：把某一期的定投申购落库。
 *
 * 与自动补记的差别（已冻结）：
 * - 净值未公布 → 暂估记账并标「待核对」(nav_pending=1)，T+2 由 navReconcile 自动按真实净值核对；
 *   自动补记则不暂估，等净值公布后再按真实净值记。
 * - 同基金 + 同应投日已有买入 → 返回 exists，不重复落库。
 * - 落库带溯源（sip_plan_id / sip_combo_id）与期次号（sip_period）。
 * - 不推进 lastRun：交给自动补记的本地查重去推进，避免手动记一期把中间漏掉的期次跳过去。
 */
export async function recordSipPeriod(src, options = {}) {
  const settings = useSettingsStore()
  const portfolio = usePortfolioStore()
  const date = options.date || dayjs().format('YYYY-MM-DD')
  const amount = Number(options.amount !== undefined ? options.amount : src.amount) || 0
  if (!(amount > 0)) return { ok: false, code: 'amount', message: '申购金额需大于 0' }
  const rate =
    options.rate !== undefined && options.rate !== null && options.rate !== ''
      ? Number(options.rate)
      : src.rate !== undefined && src.rate !== null
        ? Number(src.rate)
        : Number(settings.fundFee.buy) || 0
  const noCash = options.noCash !== undefined ? !!options.noCash : src.noCash !== false

  // 查重：同一只基金 + 同一应投日已记过 → 提示已存在，不重复落库
  const dup = portfolio.trades.find(
    (t) => t.market === 'O' && t.code === src.code && t.date === date && t.type === 'buy'
  )
  if (dup) {
    return {
      ok: false,
      code: 'exists',
      message: `${src.name || src.code} 在 ${date} 已有买入记录，不重复落库`,
      trade: dup
    }
  }

  let nav
  try {
    nav = await resolveConfirmNav(src.code, date)
  } catch (e) {
    return { ok: false, code: 'nav', message: `取净值失败：${(e && e.message) || e}` }
  }
  const navValue = Number(nav.nav) || 0
  if (!navValue) return { ok: false, code: 'nav', message: '未取到确认净值，无法记账' }

  const pending = !!nav.pending
  const { shares, fee } = subscribeSplit(amount, rate, navValue)
  const period = Number(options.period) || periodNumberOf(src, date)
  // 暂估时的备注必须带「请确认后核对份额」标记，navReconcile 认这个前缀做自动核对
  const note = pending
    ? `申购确认中：暂按 ${nav.date} 净值 ${navValue} 估算，请确认后核对份额；定投`
    : '定投'

  await portfolio.addTrade({
    date,
    market: 'O',
    code: src.code,
    name: src.name || src.code,
    type: 'buy',
    shares,
    price: navValue,
    fee,
    tax: 0,
    amount: 0,
    pay_amount: Math.round(amount * 100) / 100,
    no_cash: noCash ? 1 : 0,
    note,
    tag: [],
    purpose: '',
    broker: src.broker || portfolio.defaultBroker || DEFAULT_BROKER,
    // 溯源：独立计划填 plan.id / 组合成员填 member.id，组合成员另填组合 id
    sip_plan_id: src.sourceId || '',
    sip_combo_id: src.comboId || '',
    sip_period: period,
    nav_pending: pending ? 1 : 0,
    nav_rate: pending ? navValue : 0,
    nav_pending_date: pending ? date : ''
  })
  return {
    ok: true,
    pending,
    date,
    period,
    shares,
    fee,
    nav: navValue,
    navDate: nav.date,
    message: pending ? '已按暂估净值记账并标记「待核对」，净值公布后会自动核对' : '已按确认净值记账'
  }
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
    // 期次号必须基于绝对日程（scheduleOf），不能用 dueDatesOf 的相对序列，
    // 否则漏记过几期时会把「第 N 期」算错。
    const sched = scheduleOf(src, today, 2000)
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
        sip_combo_id: src.comboId || '',
        // 期次号：该应投日在绝对日程中的位置（1 起），不在日程里则 0
        sip_period: Math.max(0, sched.indexOf(d) + 1)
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
