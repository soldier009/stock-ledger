/**
 * 场外基金「确认中」交易的事后净值核对重算
 *
 * 背景：未知价法下，当日/最新净值尚未公布时，申购（赎回）会先按暂估净值入账，
 * 并在备注里写明「确认中 … 暂按 X 净值估算，请确认后核对份额」。
 * 净值公布后，这笔记录的真实份额 / 费用需要按真实净值重算一次。
 *
 * 触发：每次打开 app（App.vue 的 onMounted / onFocus / onVisibility），
 * 与定投自动补记 runSipAutoRecord() 同期执行。
 *
 * 口径（已冻结）：
 * - 只处理 market = 'O' 且 nav_pending = 1 的场外交易；老数据不回填标记，保持现状。
 * - 申购：按实付金额 M 重算（M 优先取 pay_amount，缺失时按原记录反推 shares*price+fee），
 *   份额 = floor(M/(1+r)/nav)，申购费 = round((M-net)*100)/100（外扣法，与写入侧同一函数）。
 * - 赎回：份额不动，price = 确认净值，赎回费 = round(份额*净值*r*100)/100。
 * - 费率取写入时快照的 nav_rate（不是当前设置里的费率，避免费率改过之后历史被改写）。
 * - 备注：剥掉「确认中」前缀，保留用户备注，追加「已按 YYYY-MM-DD 净值 N 核对」。
 * - 净值未公布 → 保留待核对标记，下次再试；取净值失败 → 同样保留标记，不报错不打扰用户。
 * - 现金口径不受影响：calc.js 每次 recompute 都从 trades 重算，改 trades 行即可，
 *   不需要动 cash_flows。
 */
import { all, run, markDirty, persist } from '../db'
import { getNavHistory, resolveConfirmNav, subscribeSplit, redeemSplit } from './fund'
import { usePortfolioStore } from '../stores/portfolio'

/** 确认中备注的两种已知前缀：批量申购（含净值数值）/ 单笔快速录入（不含净值数值） */
const PENDING_PREFIX_RE = /^(申购)?确认中[：:]/

/**
 * 剥离「确认中」前缀，拆出用户备注。
 * @returns {{ pending: boolean, remark: string }}
 */
function stripPendingNote(note) {
  const s = String(note || '').trim()
  if (!PENDING_PREFIX_RE.test(s)) return { pending: false, remark: s }
  const marker = '请确认后核对份额'
  const idx = s.indexOf(marker)
  let rest = ''
  if (idx >= 0) {
    rest = s.slice(idx + marker.length)
  } else {
    // 前缀被用户手改过：退回「冒号后第一段」为前缀，冒号后的分号之后是用户备注
    const colon = s.indexOf('：')
    const seg = colon >= 0 ? s.slice(colon + 1) : s
    const semi = seg.indexOf('；')
    rest = semi >= 0 ? seg.slice(semi + 1) : ''
  }
  return { pending: true, remark: rest.replace(/^[；;，,]\s*/, '').trim() }
}

/** 核对后的备注：核对说明 + 用户原备注 */
function buildVerifiedNote(navDate, nav, remark) {
  const head = `已按 ${navDate} 净值 ${nav} 核对`
  return remark ? `${head}；${remark}` : head
}

/**
 * 取申请日（含）之后第一个已公布净值。
 * force = true 时绕过 12 小时本地缓存直连刷新（手动补全用）；
 * 自动同步走 resolveConfirmNav，保留既有缓存语义（未命中时它自己会强制刷新一次）。
 */
async function resolveNav(code, applyDate, force) {
  if (!force) return resolveConfirmNav(code, applyDate)
  const map = await getNavHistory(code, true)
  const dates = Object.keys(map).sort()
  if (!dates.length) throw new Error('历史净值为空')
  const hit = dates.find((d) => d >= applyDate)
  if (hit) return { pending: false, nav: map[hit].nav, date: hit }
  const last = dates[dates.length - 1]
  return { pending: true, nav: map[last].nav, date: last }
}

/**
 * 重算所有待核对的场外交易。
 * @param {{ force?: boolean }} options force=true 时忽略净值缓存，强制刷新历史净值
 * @returns {{ checked:number, updated:number, waiting:number, failed:number, items:Array }}
 */
export async function reconcilePendingNavs(options = {}) {
  const force = !!options.force
  const rows = all("SELECT * FROM trades WHERE nav_pending = 1 AND market = 'O' ORDER BY date, id")
  const result = { checked: rows.length, updated: 0, waiting: 0, failed: 0, items: [] }
  if (!rows.length) return result

  let touched = false
  for (const t of rows) {
    let nav
    try {
      // 申请日：写入时快照的 nav_pending_date 优先，退回交易日期
      nav = await resolveNav(t.code, t.nav_pending_date || t.date, force)
    } catch {
      // 取不到净值（网络 / 接口异常 / 货币基金无走势）：保留待核对标记，下次再试
      result.failed++
      continue
    }
    if (nav.pending) {
      // 净值还没公布：继续等
      result.waiting++
      continue
    }

    const rate = Number(t.nav_rate) || 0
    const note = stripPendingNote(t.note)
    const origPrice = Number(t.price) || 0
    let shares = Number(t.shares) || 0
    let price = nav.nav
    let fee = Number(t.fee) || 0

    if (t.type === 'sell') {
      // 赎回按份额：份额不动，只按确认净值重算成交价与赎回费
      if (shares <= 0) {
        result.failed++
        continue
      }
      fee = redeemSplit(shares, rate, nav.nav).fee
    } else {
      // 申购按金额（外扣法）：M 优先用 pay_amount，缺失时按原记录反推
      // 反推用原暂估成交价 origPrice（不是刚取到的确认净值），否则 M 会被高估
      const M = Number(t.pay_amount) > 0 ? Number(t.pay_amount) : shares * origPrice + fee
      if (M <= 0) {
        result.failed++
        continue
      }
      const split = subscribeSplit(M, rate, nav.nav)
      if (split.shares <= 0) {
        result.failed++
        continue
      }
      shares = split.shares
      fee = split.fee
    }

    const newNote = buildVerifiedNote(nav.date, nav.nav, note.remark)
    // 核对完成后清除待核对标记（nav_pending_date 随之置空，与手动编辑的语义一致）
    run(
      'UPDATE trades SET shares=?, price=?, fee=?, note=?, nav_pending=0, nav_rate=0, nav_pending_date=? WHERE id=?',
      [shares, price, fee, newNote, '', t.id]
    )
    touched = true
    result.updated++
    result.items.push({
      id: t.id,
      code: t.code,
      name: t.name || t.code,
      date: t.date,
      type: t.type,
      navDate: nav.date,
      nav: nav.nav,
      shares,
      fee
    })
  }

  if (touched) {
    const portfolio = usePortfolioStore()
    await portfolio.loadData()
    markDirty()
    await persist()
  }
  return result
}
