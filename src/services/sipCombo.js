/**
 * 组合定投：存储结构 + 「单基金定投 ↔ 组合」互斥规则
 *
 * 本次范围只包含「组合存储骨架 + 互斥规则」：
 * - 组合能落库（独立 key settings.sipCombos，sipPlans 一字不改）
 * - 互斥规则可被两处调用：
 *   1) 新建独立定投时：基金已在某个组合里 → 提示，用户确认后移出组合再单独定投
 *   2) 给组合加成员时：基金已有独立定投 / 已在别的组合里 → 提示，用户确认后解除旧归属再加入
 *   3) 同一组合内重复添加同一只基金 → 直接拒绝（明确故意的拒绝行为）
 *
 * 本模块只放纯逻辑（无 UI、无副作用、不 import store）：
 * 交互（ElMessageBox.confirm）由 view 层发起，再回调 store 动作落库。
 */

/** 冲突类型 */
export const CONFLICT_NONE = 'none'
/** 基金已有独立定投计划（加成员场景 a） */
export const CONFLICT_STANDALONE = 'standalone'
/** 基金已在其他组合里（加成员场景 b） */
export const CONFLICT_OTHER_COMBO = 'otherCombo'
/** 同一组合内重复添加同一只基金（场景 d，直接拒绝） */
export const CONFLICT_DUPLICATE = 'duplicateInCombo'

/** 本地日期串 YYYY-MM-DD */
export function todayStr() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export function newComboId() {
  return 'combo_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
}

export function newMemberId() {
  return 'cmb_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
}

/**
 * 组合成员字段归一化：
 * { id, code, name, amount, freq, day, weekday, rate, noCash, enabled, lastRun, startFromToday, created }
 *
 * startFromToday：加入当天是否算第 1 期（默认 true＝当天生效；false＝首期顺延到加入日之后的第一个应投日）
 * created：成员加入日，作为首期起算基准（缺省取今天）
 */
export function normalizeMember(m) {
  if (!m || !/^\d{6}$/.test(String(m.code || ''))) return null
  return {
    id: m.id || newMemberId(),
    code: String(m.code),
    name: m.name || '',
    amount: Number(m.amount) || 0,
    freq: m.freq || 'monthly',
    day: Number(m.day) || 8,
    weekday: m.weekday == null ? 1 : Number(m.weekday),
    rate: m.rate == null || m.rate === '' ? null : Number(m.rate),
    noCash: m.noCash === false ? false : true,
    enabled: m.enabled === false ? false : true,
    lastRun: m.lastRun || '',
    startFromToday: m.startFromToday === false ? false : true,
    created: m.created || todayStr()
  }
}

/** 新建组合：{ id, name, enabled, lastRun, created, members } */
export function createCombo(name, members = []) {
  return {
    id: newComboId(),
    name: String(name || '').trim() || '未命名组合',
    enabled: true,
    lastRun: '',
    created: todayStr(),
    members: (members || []).map(normalizeMember).filter(Boolean)
  }
}

/** 找到 code 对应的独立定投计划 */
export function findStandalonePlan(plans, code) {
  const c = String(code || '').trim()
  if (!c) return null
  return (plans || []).find((p) => p && p.code === c) || null
}

/** 找到持有 code 的组合（可排除某个组合） */
export function findComboWithMember(combos, code, excludeComboId) {
  const c = String(code || '').trim()
  if (!c) return null
  for (const combo of combos || []) {
    if (!combo) continue
    if (excludeComboId && combo.id === excludeComboId) continue
    const member = (combo.members || []).find((m) => m && m.code === c)
    if (member) return { combo, member }
  }
  return null
}

/**
 * 判定「把 code 加入 targetComboId」会撞上什么。
 * 优先级：同组合重复（拒绝） > 其他组合 > 独立定投。
 */
export function detectAddComboConflict({ plans = [], combos = [], code, targetComboId = '' } = {}) {
  const c = String(code || '').trim()
  if (!c) return { type: CONFLICT_NONE }
  const target = (combos || []).find((x) => x && x.id === targetComboId)
  if (target) {
    const dup = (target.members || []).find((m) => m && m.code === c)
    if (dup) return { type: CONFLICT_DUPLICATE, combo: target, member: dup }
  }
  const inOther = findComboWithMember(combos, c, targetComboId)
  if (inOther) return { type: CONFLICT_OTHER_COMBO, combo: inOther.combo, member: inOther.member }
  const plan = findStandalonePlan(plans, c)
  if (plan) return { type: CONFLICT_STANDALONE, plan }
  return { type: CONFLICT_NONE }
}

/** 组合内移除某只基金（返回新数组，不改原对象） */
export function removeMemberFromCombo(combos, comboId, code) {
  const c = String(code || '').trim()
  return (combos || []).map((combo) => {
    if (!combo || combo.id !== comboId || !Array.isArray(combo.members)) return combo
    if (!combo.members.some((m) => m && m.code === c)) return combo
    return { ...combo, members: combo.members.filter((m) => !m || m.code !== c) }
  })
}

/** 从所有组合里移出某只基金 */
export function removeFundFromCombos(combos, code) {
  const c = String(code || '').trim()
  return (combos || []).map((combo) => {
    if (!combo || !Array.isArray(combo.members)) return combo
    if (!combo.members.some((m) => m && m.code === c)) return combo
    return { ...combo, members: combo.members.filter((m) => !m || m.code !== c) }
  })
}

/** 往组合里加成员（不判冲突，由调用方先 detectAddComboConflict） */
export function addMemberToCombo(combos, comboId, member) {
  const m = normalizeMember(member)
  if (!m) return combos || []
  return (combos || []).map((combo) => {
    if (!combo || combo.id !== comboId || !Array.isArray(combo.members)) return combo
    if (combo.members.some((x) => x && x.code === m.code)) return combo
    return { ...combo, members: [...combo.members, m] }
  })
}

/** 按 id 删除独立定投计划 */
export function removePlanById(plans, planId) {
  return (plans || []).filter((p) => p && p.id !== planId)
}

/**
 * 加成员场景的提示文案。
 * 返回 { title, message, confirmText, cancelText, needConfirm }
 * needConfirm=false 表示「同组合重复」，只需告知、不给继续的按钮。
 */
export function describeAddComboConflict(conflict, ctx = {}) {
  const targetName = ctx.targetComboName || '目标组合'
  if (!conflict || conflict.type === CONFLICT_NONE) return null
  if (conflict.type === CONFLICT_DUPLICATE) {
    const m = conflict.member || {}
    return {
      title: '组合内已有该基金',
      message: `「${m.name || m.code}」已经在组合「${(conflict.combo || {}).name || ''}」里了。\n\n同一个组合不能重复添加同一只基金。`,
      confirmText: '知道了',
      cancelText: '',
      needConfirm: false
    }
  }
  if (conflict.type === CONFLICT_STANDALONE) {
    const p = conflict.plan || {}
    return {
      title: '已有独立定投',
      message:
        `「${p.name || p.code}」已有独立的定投计划。同一只基金不能既单独定投、又放进组合。\n\n` +
        `确认后会删除该独立定投计划，并把它加入组合「${targetName}」。已自动生成的交易记录不受影响。`,
      confirmText: '删除独立定投并加入组合',
      cancelText: '取消',
      needConfirm: true
    }
  }
  if (conflict.type === CONFLICT_OTHER_COMBO) {
    const m = conflict.member || {}
    const from = (conflict.combo || {}).name || ''
    return {
      title: '其他组合里有该基金',
      message:
        `「${m.name || m.code}」已经在组合「${from}」里了。同一只基金不能同时属于两个组合。\n\n` +
        `确认后会把它从「${from}」移出，并加入组合「${targetName}」。`,
      confirmText: '移出并加入本组合',
      cancelText: '取消',
      needConfirm: true
    }
  }
  return null
}

/** 新建独立定投场景的提示文案（基金已在组合里） */
export function describeStandaloneConflict(hit) {
  if (!hit) return null
  const m = hit.member || {}
  const comboName = (hit.combo || {}).name || ''
  return {
    title: '该基金在组合里',
    message:
      `「${m.name || m.code}」在组合「${comboName}」里。同一只基金不能既在组合里、又单独定投。\n\n` +
      `确认后会把它移出组合「${comboName}」，改为单独定投。组合里其他成员不受影响。`,
    confirmText: '移出组合并单独定投',
    cancelText: '取消',
    needConfirm: true
  }
}
