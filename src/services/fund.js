/**
 * 场外基金数据服务（数据源：天天基金开放接口）
 *
 * 三个能力：
 *  1. fetchFundInfo   —— 批量最新净值（CORS 全开，fetch 直连）
 *  2. searchFunds     —— 按名称/代码/拼音搜索基金（无 CORS 头，走 JSONP）
 *  3. getNavHistory   —— 历史单位净值（pingzhongdata 静态脚本，无 Referer 校验，
 *                        走 script 标签加载后读全局变量，本地缓存 12 小时）
 *
 * 确认净值规则（未知价法）：交易日 15:00 前申购按当日净值成交，QDII 等
 * 净值公布更晚 —— 一律「从申请日起找第一个已公布的净值日」，天然兼容顺延，
 * 不需要独立的交易日历。
 */
import dayjs from 'dayjs'
import { loadScript } from '../utils/jsonp'

const MOB_INFO = 'https://fundmobapi.eastmoney.com/FundMNewApi/FundMNFInfo'
const SEARCH_API = 'https://fundsuggest.eastmoney.com/FundSearch/api/FundSearchAPI.ashx'
const PINGZHONG = 'https://fund.eastmoney.com/pingzhongdata/'

/** 批量获取基金基本信息：名称、最新单位净值、累计净值、日涨幅、净值日期 */
export async function fetchFundInfo(codes) {
  const out = {}
  const list = codes.map((c) => String(c).trim()).filter(Boolean)
  if (!list.length) return out
  for (let i = 0; i < list.length; i += 60) {
    const group = list.slice(i, i + 60)
    try {
      const res = await fetch(`${MOB_INFO}?pageIndex=1&pageSize=100&plat=Android&appType=ttjj&product=EFund&Version=1&deviceid=WAP&Fcodes=${group.join(',')}`, {
        cache: 'no-store'
      })
      if (!res.ok) continue
      const j = await res.json()
      for (const d of j?.Datas || []) {
        if (!d?.FCODE) continue
        out[d.FCODE] = {
          code: d.FCODE,
          name: d.SHORTNAME || '',
          nav: Number(d.NAV) || null,
          accNav: Number(d.ACCNAV) || null,
          chgPct: d.NAVCHGRT === null || d.NAVCHGRT === undefined ? null : Number(d.NAVCHGRT),
          date: d.PDATE || ''
        }
      }
    } catch {
      /* 单组失败继续下一组 */
    }
  }
  return out
}

/** JSONP：注入带 callback 的 script，拿到全局函数收到的数据后清理 */
function jsonp(url, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const cb = 'fundJsonp_' + Math.random().toString(36).slice(2)
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('请求超时'))
    }, timeout)
    function cleanup() {
      clearTimeout(timer)
      window[cb] = undefined
      if (el.parentNode) el.parentNode.removeChild(el)
    }
    window[cb] = (data) => {
      cleanup()
      resolve(data)
    }
    const el = document.createElement('script')
    el.src = url + (url.includes('?') ? '&' : '?') + 'callback=' + cb
    el.onerror = () => {
      cleanup()
      reject(new Error('网络异常'))
    }
    document.head.appendChild(el)
  })
}

/**
 * 基金搜索：支持名称 / 代码 / 拼音缩写
 * @returns {Array<{code, name, ftype}>} 仅保留公募基金（CATEGORY=700）
 */
export async function searchFunds(keyword) {
  const kw = String(keyword || '').trim()
  if (!kw) return []
  try {
    const j = await jsonp(`${SEARCH_API}?m=1&key=${encodeURIComponent(kw)}&pageIndex=0&pageSize=20`)
    return (j?.Datas || [])
      .filter((d) => d.CATEGORY === 700 && d.FundBaseInfo)
      .map((d) => ({
        code: d.CODE,
        name: d.FundBaseInfo.SHORTNAME || d.NAME || '',
        ftype: d.FundBaseInfo.FTYPE || '',
        nav: Number(d.FundBaseInfo.DWJZ) || null
      }))
  } catch {
    return []
  }
}

/** 历史净值缓存：localStorage，12 小时刷新一次（当日净值晚间公布，隔天中午取刚好） */
const NAV_TTL = 12 * 3600 * 1000

/**
 * 历史净值表：{ 'YYYY-MM-DD': { nav, accNav } }
 * pingzhongdata/{code}.js 定义约 15 个全局变量，这里只读 Data_netWorthTrend。
 * 注意：脚本用 var 声明该变量（全局属性不可配置），ES module 严格模式下
 * delete window.Data_netWorthTrend 会抛 TypeError，只能置 undefined 清理引用。
 * 又因为所有基金共用这一个全局变量，加载必须串行，否则并发会互相覆盖。
 */
let navQueue = Promise.resolve()
function withNavLock(fn) {
  const run = navQueue.then(fn, fn)
  navQueue = run.catch(() => {})
  return run
}

export async function getNavHistory(code, force = false) {
  const c = String(code).trim()
  const key = 'fund_nav_' + c
  const readCache = () => {
    try {
      const cached = JSON.parse(localStorage.getItem(key) || 'null')
      if (cached && cached.map && Date.now() - cached.ts < NAV_TTL) return cached.map
    } catch {
      /* 缓存损坏则重新拉取 */
    }
    return null
  }
  if (!force) {
    const hit = readCache()
    if (hit) return hit
  }
  return withNavLock(async () => {
    if (!force) {
      const hit = readCache()
      if (hit) return hit
    }
    // 加载前清空，避免读到上一只基金残留的值
    window.Data_netWorthTrend = undefined
    try {
      await loadScript(`${PINGZHONG}${c}.js?v=${Date.now()}`, 15000)
      const trend = window.Data_netWorthTrend
      if (!Array.isArray(trend) || !trend.length) {
        throw new Error(`未获取到「${c}」的历史净值（货币基金等无净值走势的品种需手动填写）`)
      }
      const map = {}
      for (const p of trend) {
        const d = dayjs(p.x).format('YYYY-MM-DD')
        if (p.y && !Number.isNaN(Number(p.y))) map[d] = { nav: Number(p.y), accNav: null }
      }
      localStorage.setItem(key, JSON.stringify({ ts: Date.now(), map }))
      return map
    } finally {
      window.Data_netWorthTrend = undefined
    }
  })
}

/**
 * 确认净值：申请日当天（或顺延后的第一个净值日）的单位净值
 * - 命中：{ pending: false, nav, date }（date = 实际成交净值日，可能与申请日不同）
 * - 未公布（当日申购、净值晚间才出）：{ pending: true, nav, date = 最新已知净值日 }，
 *   调用方可用 nav 作为暂估净值并在界面上标注「确认中」
 *
 * 本地历史净值缓存 12h：净值公布在晚间，昨天傍晚的缓存今天早上仍"未过期"，
 * 但里面还没有昨晚刚公布的净值 → 直接判 pending 会把该期卡住。
 * 所以未命中时先强制刷新一次历史净值再判，只有刷新后仍无才算真正未公布。
 */
export async function resolveConfirmNav(code, applyDate) {
  let map = await getNavHistory(code)
  const findHit = (m) => Object.keys(m).sort().find((d) => d >= applyDate)
  let hit = findHit(map)
  if (!hit) {
    map = await getNavHistory(code, true)
    hit = findHit(map)
  }
  if (!Object.keys(map).length) throw new Error('历史净值为空')
  if (hit) return { pending: false, nav: map[hit].nav, accNav: map[hit].accNav, date: hit }
  const last = Object.keys(map).sort()[Object.keys(map).length - 1]
  return { pending: true, nav: map[last].nav, accNav: map[last].accNav, date: last }
}

/** 最新已知净值（resolveConfirmNav 未命中时的暂估用） */
export async function latestNavOf(code) {
  const map = await getNavHistory(code)
  const dates = Object.keys(map).sort()
  if (!dates.length) return null
  const last = dates[dates.length - 1]
  return { nav: map[last].nav, date: last }
}

/**
 * 申购折算（外扣法）：实付金额 M，申购费率 r（百分数，如 0.15 表示 0.15%）
 *   净申购金额 = M / (1 + r/100)；申购费 = M - 净申购金额；份额 = 净申购金额 / 确认净值
 */
export function subscribeSplit(amount, ratePct, nav) {
  const M = Number(amount) || 0
  const r = (Number(ratePct) || 0) / 100
  const n = Number(nav) || 0
  if (M <= 0 || n <= 0) return { shares: 0, fee: 0, net: 0 }
  const net = M / (1 + r)
  // 份额按基金行业惯例截断到 2 位小数（不四舍五入，宁少勿多）
  const shares = Math.floor((net / n) * 100) / 100
  const fee = Math.round((M - net) * 100) / 100
  return { shares, fee, net: Math.round(net * 100) / 100 }
}

/** 赎回金额：份额 S × 确认净值 N，赎回费率 r（百分数）→ 到账 = S×N×(1 - r/100) */
export function redeemSplit(shares, ratePct, nav) {
  const s = Number(shares) || 0
  const r = (Number(ratePct) || 0) / 100
  const n = Number(nav) || 0
  const gross = Math.round(s * n * 100) / 100
  const fee = Math.round(gross * r * 100) / 100
  return { gross, fee, net: Math.round((gross - fee) * 100) / 100 }
}
