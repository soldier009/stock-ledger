/**
 * A 股交易日历（内置休市表 + 周末判定）
 *
 * 背景：仓内原本没有任何交易日历——定投应投日只看频率（daily/weekly/monthly），
 * 完全没有节假日概念，所以国庆、春节照样产生应投日。基金在休市日不开放申购，
 * 强行按休市日记账会拿到过期净值或直接失败。
 *
 * 本模块提供「顺延」所需的最小能力：
 * - isTradingDay(date)：是否交易日
 * - nextTradingDayOnOrAfter(date)：date 当天或之后的首个交易日（顺延落点）
 * - prevTradingDayBefore(date)：date 之前（不含）的最后一个交易日（分组边界用）
 * - tradingDaySupported(date)：该日期所在年份是否有官方休市表（决定是否降级）
 *
 * 数据来源与状态：
 * - 2025：上交所《关于 2025 年全年休市安排的通知》（〔2024〕38 号），已核验
 * - 2026：上交所《关于 2026 年全年休市安排的通知》（2025-12-22 公告），已核验
 * - 2027：依据国务院办公厅 2026-11-05《关于 2027 年部分节假日安排的通知》推导，
 *         交易所公告尚未发布 → 属于「暂定」，节后首个交易日可能微调
 * - 其它年份：没有官方表 → 降级为「只跳周末」，并在 UI 提示
 *
 * 注意：本表只覆盖沪深 A 股（基金申购跟随场内休市）。若后续要接港股/美股，
 * 应拆成按市场的独立表，不要混在一起。
 */

/**
 * 休市闭区间表（起止日均休市，含端点）。
 * 周末不在表内，由 isTradingDay 单独判定。
 */
const CLOSED_RANGES = {
  2025: [
    ['2025-01-01', '2025-01-01'], // 元旦
    ['2025-01-28', '2025-02-04'], // 春节
    ['2025-04-04', '2025-04-06'], // 清明
    ['2025-05-01', '2025-05-05'], // 劳动节
    ['2025-05-31', '2025-06-02'], // 端午
    ['2025-10-01', '2025-10-08'] // 国庆 + 中秋
  ],
  2026: [
    ['2026-01-01', '2026-01-03'], // 元旦
    ['2026-02-15', '2026-02-23'], // 春节
    ['2026-04-04', '2026-04-06'], // 清明
    ['2026-05-01', '2026-05-05'], // 劳动节
    ['2026-06-19', '2026-06-21'], // 端午
    ['2026-09-25', '2026-09-27'], // 中秋
    ['2026-10-01', '2026-10-07'] // 国庆
  ],
  2027: [
    ['2027-01-01', '2027-01-03'], // 元旦（暂定）
    ['2027-02-05', '2027-02-13'], // 春节（暂定）
    ['2027-04-03', '2027-04-05'], // 清明（暂定）
    ['2027-05-01', '2027-05-05'], // 劳动节（暂定）
    ['2027-06-09', '2027-06-09'], // 端午（暂定）
    ['2027-09-15', '2027-09-15'], // 中秋（暂定）
    ['2027-10-01', '2027-10-07'] // 国庆（暂定）
  ]
}

/** 有官方休市表的年份（2027 为暂定，单独标记） */
export const SUPPORTED_YEARS = Object.keys(CLOSED_RANGES).map(Number)
export const TENTATIVE_YEARS = [2027]

/** 日期字符串 → Date（本地时区，避免 UTC 偏移导致跨天） */
function toDate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''))
  if (!m) return null
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  if (Number.isNaN(d.getTime())) return null
  return d
}

function fmt(d) {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/**
 * 该日期所在年份是否有官方休市表。
 * 没有 → 降级为只跳周末（无法判断节假日）。
 */
export function tradingDaySupported(dateStr) {
  const d = toDate(dateStr)
  if (!d) return false
  return Object.prototype.hasOwnProperty.call(CLOSED_RANGES, d.getFullYear())
}

/** 该年份的休市表是否为「暂定」（交易所公告未发布） */
export function isTentativeYear(dateStr) {
  const d = toDate(dateStr)
  if (!d) return false
  return TENTATIVE_YEARS.indexOf(d.getFullYear()) >= 0
}

/**
 * 是否交易日。
 * - 周六/周日：休市
 * - 落在官方休市闭区间内：休市
 * - 其它年份：只判周末（降级）
 */
export function isTradingDay(dateStr) {
  const d = toDate(dateStr)
  if (!d) return false
  const dow = d.getDay()
  if (dow === 0 || dow === 6) return false
  const ranges = CLOSED_RANGES[d.getFullYear()]
  if (!ranges) return true
  const s = fmt(d)
  for (let i = 0; i < ranges.length; i++) {
    if (s >= ranges[i][0] && s <= ranges[i][1]) return false
  }
  return true
}

/**
 * date 当天或之后的首个交易日（顺延落点）。
 * date 本身是交易日就返回 date。
 * 最多向后找 60 天（覆盖最长假期的极端情况），超限返回原值避免死循环。
 */
export function nextTradingDayOnOrAfter(dateStr) {
  const d = toDate(dateStr)
  if (!d) return String(dateStr || '')
  for (let i = 0; i < 60; i++) {
    if (isTradingDay(fmt(d))) return fmt(d)
    d.setDate(d.getDate() + 1)
  }
  return fmt(d)
}

/**
 * date 之前（不含 date）的最后一个交易日。
 * 用于划定「顺延到同一交易日的原始应投日」区间边界。
 */
export function prevTradingDayBefore(dateStr) {
  const d = toDate(dateStr)
  if (!d) return ''
  for (let i = 0; i < 60; i++) {
    d.setDate(d.getDate() - 1)
    if (isTradingDay(fmt(d))) return fmt(d)
  }
  return ''
}

/**
 * 顺延落点是否真的发生了位移（date 非交易日 → 会被顺延）。
 */
export function isDeferred(dateStr) {
  return !isTradingDay(dateStr)
}
