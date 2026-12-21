<script setup>
import { ref, computed, reactive, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import dayjs from 'dayjs'
import { usePortfolioStore } from '../stores/portfolio'
import { useSettingsStore } from '../stores/settings'
import { searchFunds, fetchFundInfo } from '../services/fund'
import { runSipAutoRecord, sipTodoList, sipRecordSource, collectSipSources } from '../services/sip'
import {
  describeStandaloneConflict,
  describeAddComboConflict,
  CONFLICT_NONE,
  CONFLICT_STANDALONE,
  CONFLICT_OTHER_COMBO,
  CONFLICT_DUPLICATE
} from '../services/sipCombo'
import { Delete } from '@element-plus/icons-vue'
import { exportBytes, listLocalSnapshots, getLocalSnapshotBytes, listCloudArchives } from '../db'
import { exportExcel, exportPdf, buildReportData } from '../services/export'
import { testConnection, downloadBackup, parseRepo } from '../services/github'
import { testIpoConnection } from '../services/ipo'
import { fmtMoney } from '../utils/format'
import SipTodoDialog from '../components/SipTodoDialog.vue'
import SipQuickRecord from '../components/SipQuickRecord.vue'

const router = useRouter()
const portfolio = usePortfolioStore()
const settings = useSettingsStore()

const fileInput = ref(null)
const testing = ref(false)
const itickTesting = ref(false)
const backingUp = ref(false)
const restoring = ref(false)

const backupStateMap = {
  idle: { text: '未备份', cls: 'muted' },
  running: { text: '备份中...', cls: 'up' },
  ok: { text: '备份成功', cls: 'down' },
  error: { text: '备份失败', cls: 'up' }
}
import { APP_VERSION, BUILD_TIME } from 'virtual:build-info'

function escHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// ===== 列表右侧状态文案 =====
// 统一用相对时间（"2 分钟前"），避免完整时间戳把一行撑开
function relTime(ts) {
  if (!ts) return '从未'
  const diff = Date.now() - new Date(ts).getTime()
  if (diff < 0) return dayjs(ts).format('MM-DD HH:mm')
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hour = Math.floor(min / 60)
  if (hour < 24) return `${hour} 小时前`
  const day = Math.floor(hour / 24)
  if (day < 30) return `${day} 天前`
  return dayjs(ts).format('YYYY-MM-DD')
}

const syncValueText = computed(() => {
  if (settings.syncing) return '同步中...'
  if (!settings.isGithubReady) return '未配置'
  if (settings.syncConflict) return '待选择方向'
  return settings.lastSyncAt ? relTime(settings.lastSyncAt) : '从未同步'
})

const backupValueText = computed(() => {
  if (backingUp.value) return '备份中...'
  if (!settings.isGithubReady) return '未配置'
  if (settings.backupState === 'error') return '上次失败'
  if (!settings.lastBackupAt) return settings.github.autoBackup ? '自动备份已开' : '从未备份'
  return relTime(settings.lastBackupAt)
})

const rateValueText = computed(() => (settings.rates.auto ? '自动获取' : `USD ${settings.rates.usd}`))

// ===== 底部抽屉 =====
const sheet = ref('')
const sheetVisible = ref(false)
const SHEET_TITLES = {
  sync: '同步配置',
  snapshots: '同步自动留底',
  itick: '新股数据源（iTick）',
  refresh: '行情刷新',
  rates: '汇率设置',
  tags: '标签管理',
  purposes: '用途标签管理',
  sip: '定投计划',
  docs: '数据说明'
}
const sheetTitle = computed(() => SHEET_TITLES[sheet.value] || '')
// 表单类抽屉给足高度，纯说明/选项类收紧一些
const sheetSize = computed(() =>
  ['sync', 'tags', 'purposes', 'sip'].includes(sheet.value) ? 'min(640px, 84vh)' : 'min(640px, 62vh)'
)

/** 验证 iTick API key：只发一个请求，结果直接弹提示，不用开控制台 */
async function testItick() {
  if (!settings.itick.token) {
    ElMessage.warning('请先填写 API key')
    return
  }
  itickTesting.value = true
  try {
    const r = await testIpoConnection(settings.itick.token)
    ElMessage.success(`连接成功：港股新股 ${r.count} 条${r.count ? '' : '（当前暂无）'}`)
  } catch (e) {
    ElMessage.error(e.message || '连接失败')
  } finally {
    itickTesting.value = false
  }
}

function openSheet(name) {
  sheet.value = name
  sheetVisible.value = true
  if (name === 'snapshots') refreshSnapshots()
}

function setRefresh(minutes) {
  settings.saveRefreshMinutes(minutes)
}

// 多端数字对不上时的标准解法：丢弃本机行情缓存后整段重拉（只重拉行情，不动账本与同步）
async function resetKlineCache() {
  try {
    await ElMessageBox.confirm(
      '将丢弃本机的行情日K缓存，并重新拉取全部历史行情。\n\n' +
        '只影响行情数据：账本里的交易、现金流水、券商与各项设置都不会动，也不影响多端同步。\n\n' +
        '多端显示的数值不一致时使用（日K缓存本身不参与同步，各设备拉到的历史价可能不同）。\n' +
        '重拉需要一点时间，请保持网络畅通。',
      '重拉行情日K',
      { type: 'warning', confirmButtonText: '开始重拉', cancelButtonText: '取消' }
    )
  } catch {
    return /* 取消 */
  }
  const busy = ElMessage({ message: '正在重拉行情日K…', type: 'info', duration: 0 })
  try {
    await portfolio.resetKlines()
    busy.close()
    ElMessage.success('行情日K已重拉完成')
  } catch (e) {
    busy.close()
    ElMessage.error('重拉失败：' + (e && e.message ? e.message : '未知错误'))
  }
}

function showVersion() {
  ElMessageBox.alert(
    `股票记账本 v${APP_VERSION}，构建于 ${BUILD_TIME}。数据保存在本机浏览器（IndexedDB），通过 GitHub 私有仓库多端自动同步。`,
    '版本信息',
    { confirmButtonText: '知道了' }
  )
}

async function test() {
  testing.value = true
  try {
    const info = await testConnection(settings.github.token, settings.github.repo, settings.github.path)
    ElMessage.success(`连接成功：${info.repo}（令牌账号 ${info.login}，尾号 ${info.tokenTail}）`)
  } catch (e) {
    const msg = e.message || '连接失败'
    const isLong = msg.includes('\n')
    if (isLong) {
      // 多行报错用对话框展示，保留换行与代码样式，便于用户阅读和复制诊断信息
      ElMessageBox.alert(
        `<div style="white-space: pre-wrap; word-break: break-all; line-height: 1.6; font-family: Consolas, Monaco, monospace; font-size: 13px; text-align: left">${escHtml(msg)}</div>`,
        '连接失败',
        { dangerouslyUseHTMLString: true, confirmButtonText: '知道了', customStyle: { maxWidth: '560px' } }
      )
    } else {
      ElMessage.error(msg)
    }
  } finally {
    testing.value = false
  }
}

async function backup() {
  backingUp.value = true
  try {
    const ok = await settings.backupNow(false)
    if (ok) ElMessage.success('备份完成')
    else ElMessage.error(settings.backupError || '备份失败')
  } finally {
    backingUp.value = false
  }
}

async function syncNow() {
  restoring.value = true
  try {
    const action = await settings.sync(false)
    if (action === 'downloaded') {
      await portfolio.loadData()
      portfolio.syncKlines()
      ElMessage.success('已下载云端最新数据')
    } else if (action === 'uploaded') {
      ElMessage.success('本地数据已同步到云端')
    } else if (action === 'same') {
      ElMessage.success('数据已是最新')
    } else if (action === 'conflict') {
      // 本地与云端在上次达成一致后各自都有新改动，让用户选择覆盖方向（不再静默覆盖）
      restoring.value = false
      const fmtLocal = settings.syncConflictLocalAt
        ? dayjs(settings.syncConflictLocalAt).format('YYYY-MM-DD HH:mm')
        : '未知'
      const fmtCloud = settings.syncConflictCloudAt
        ? dayjs(settings.syncConflictCloudAt).format('YYYY-MM-DD HH:mm')
        : '未知'
      try {
        await ElMessageBox.confirm(
          `本地与云端在达成一致后各自都新增了改动，无法自动合并，已暂停自动覆盖。\n\n本地最后修改：${fmtLocal}\n云端最后修改：${fmtCloud}\n\n下载云端：以云端数据覆盖本地（覆盖前本地会自动留底）；\n上传本地：以本地数据覆盖云端（覆盖前云端旧版本会自动留底到 backup/history/）。`,
          '需要选择同步方向',
          { confirmButtonText: '下载云端', cancelButtonText: '上传本地', distinguishCancelAndClose: true }
        )
        await settings.restore()
        await portfolio.loadData()
        portfolio.syncKlines()
        ElMessage.success('已用云端数据覆盖本地（覆盖前本地已自动留底）')
      } catch (err) {
        if (err === 'cancel') {
          // 用户选择以本地覆盖云端
          try {
            await settings.uploadNow()
            ElMessage.success('已用本地数据覆盖云端（覆盖前云端版本已自动留底）')
          } catch (e) {
            ElMessage.error(e.message || '上传失败')
          }
        } else if (err && err !== 'close') {
          ElMessage.error(err.message || '同步失败')
        }
      }
      return
    }
  } catch (e) {
    ElMessage.error(e.message || '同步失败')
  } finally {
    restoring.value = false
    refreshSnapshots()
  }
}

function doExportExcel() {
  exportExcel(buildReportData(portfolio))
  ElMessage.success('Excel 已导出')
}

function doExportPdf() {
  exportPdf(buildReportData(portfolio))
  ElMessage.success('PDF 已导出')
}

function downloadLocalBackup() {
  saveBytesAsFile(`stock-ledger-${dayjs().format('YYYYMMDD-HHmmss')}.db`, exportBytes())
}

function saveBytesAsFile(name, bytes) {
  if (!bytes || !bytes.length) return
  const blob = new Blob([bytes], { type: 'application/octet-stream' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  URL.revokeObjectURL(url)
}

// ===== 同步留底：覆盖前自动保存的版本，可下载或恢复到本地 =====
const snapshotRows = ref([])

async function refreshSnapshots() {
  try {
    const [local, cloud] = await Promise.all([listLocalSnapshots(), listCloudArchives()])
    const rows = [
      ...local.map((x) => ({ ...x, kind: 'local' })),
      ...cloud.map((x) => ({ ...x, kind: 'cloud' }))
    ]
    rows.sort((a, b) => b.ts - a.ts)
    snapshotRows.value = rows
  } catch {
    snapshotRows.value = []
  }
}

async function getSnapshotBytes(row) {
  if (row.kind === 'local') return getLocalSnapshotBytes(row.ts)
  if (!settings.isGithubReady) throw new Error('未配置 GitHub，无法读取云端留底')
  const [owner, repo] = parseRepo(settings.github.repo)
  const r = await downloadBackup(settings.github.token, owner, repo, row.path)
  return r ? r.bytes : null
}

async function downloadSnapshot(row) {
  try {
    const bytes = await getSnapshotBytes(row)
    saveBytesAsFile(`stock-ledger-snapshot-${dayjs(row.ts).format('YYYYMMDD-HHmmss')}.db`, bytes)
    ElMessage.success('留底文件已下载')
  } catch (e) {
    ElMessage.error('下载失败：' + (e.message || String(e)))
  }
}

async function restoreSnapshot(row) {
  try {
    await ElMessageBox.confirm(
      `确定把当前本地数据恢复到 ${dayjs(row.ts).format('YYYY-MM-DD HH:mm')} 这份留底吗？\n\n当前本地数据会被这份留底替换（不会改动云端）。恢复后请到「账户同步 → 立即同步」选择一次方向，避免与云端再次冲突。`,
      '恢复留底',
      { type: 'warning', confirmButtonText: '恢复', cancelButtonText: '取消' }
    )
    const bytes = await getSnapshotBytes(row)
    if (!bytes || !bytes.length) throw new Error('留底内容为空或已不可用')
    await portfolio.importData(bytes)
    await settings.flagSyncConflict()
    ElMessage.success('已恢复到该留底版本，请执行一次同步确认方向')
    refreshSnapshots()
  } catch (err) {
    if (err && err !== 'cancel' && err !== 'close') {
      ElMessage.error('恢复失败：' + (err.message || String(err)))
    }
  }
}

onMounted(refreshSnapshots)

// ===== 定投计划管理（自动补记引擎见 services/sip.js） =====
const WEEKDAYS = [
  { v: 1, label: '周一' },
  { v: 2, label: '周二' },
  { v: 3, label: '周三' },
  { v: 4, label: '周四' },
  { v: 5, label: '周五' },
  { v: 6, label: '周六' },
  { v: 0, label: '周日' }
]

function sipEmptyForm() {
  // skipHolidays：应投日遇休市（周末/节假日）是否顺延到节后首个交易日
  return { id: '', code: '', name: '', amount: null, freq: 'monthly', day: 8, weekday: 1, rate: null, noCash: true, skipHolidays: false }
}
const sipEditing = ref(false)
const sipForm = reactive(sipEmptyForm())
// 新建时的「当天生效」开关：true=创建日当天算第 1 期；false=首期顺延到下一个应投日。
// 存下后不能改，所以编辑入口不暴露该开关（见 sipSave：编辑时保留原值）。
const sipStartFromToday = ref(true)

const sipCache = ref({})
async function sipSearch(kw, cb) {
  const k = String(kw || '').trim()
  if (!k) return cb([])
  if (sipCache.value[k]) return cb(sipCache.value[k])
  const list = await searchFunds(k)
  const mapped = list.map((f) => ({ value: `${f.name}（${f.code}）`, code: f.code, name: f.name }))
  sipCache.value = { ...sipCache.value, [k]: mapped }
  cb(mapped)
}
function sipPick(item) {
  sipForm.code = item.code
  sipForm.name = item.name
  // C 类基金无申购费（销售服务费已含在净值里）
  if (/C\s*$/.test(String(item.name || '')) && sipForm.rate == null) sipForm.rate = 0
}

function sipAdd() {
  Object.assign(sipForm, sipEmptyForm())
  sipStartFromToday.value = true
  sipEditing.value = true
}
function sipEdit(p) {
  // 编辑不暴露「当天生效」开关：把该字段从表单里剔除，保存时原计划的值原样保留
  const { startFromToday, ...rest } = p || {}
  Object.assign(sipForm, sipEmptyForm(), { ...rest, day: p.day || 8, weekday: p.weekday ?? 1 })
  sipStartFromToday.value = startFromToday !== false
  sipEditing.value = true
}
// 场内基金（深市 ETF 15/16、LOF 16；沪市 ETF 50/51/56/58、LOF 50）没有「申购确认净值」，
// 定投自动补记按确认净值折份额的模型不适用，直接拦截并提示
function isInnerFund(code) {
  return /^(15|16|50|51|56|58)\d{4}$/.test(String(code))
}
function innerFundMsg(code) {
  return `${code} 是场内基金（ETF/LOF），场内买入按市价即时成交，不适用场外定投自动补记。请在交易里手动记买入；若你定投的是它的场外联接基金，请改用联接基金的 6 位代码`
}

/**
 * 互斥规则（场景 c）：新建独立定投时，同一只基金不能既在组合里、又单独定投。
 * 命中时提示用户，确认后把它移出组合再单独定投；取消则中止保存。
 * 返回 true 表示可以继续保存。
 */
async function resolveComboConflictForStandalone(codes) {
  const hits = []
  for (const code of codes) {
    const hit = settings.standaloneConflictFor(code)
    if (hit) hits.push(hit)
  }
  if (!hits.length) return true
  if (hits.length === 1) {
    const d = describeStandaloneConflict(hits[0])
    try {
      await ElMessageBox.confirm(d.message, d.title, {
        type: 'warning',
        confirmButtonText: d.confirmText,
        cancelButtonText: d.cancelText
      })
    } catch {
      return false
    }
    await settings.removeFundFromAllCombos(hits[0].member.code)
    return true
  }
  const names = hits.map((h) => `「${h.member?.name || h.member?.code}」`).join('、')
  const comboNames = [...new Set(hits.map((h) => h.combo?.name || ''))].filter(Boolean).join('、')
  try {
    await ElMessageBox.confirm(
      `${names} 已经在组合「${comboNames}」里。同一只基金不能既在组合里、又单独定投。\n\n` +
        '确认后会把它从组合里移出，改为单独定投。组合里其他成员不受影响。',
      '该基金在组合里',
      { type: 'warning', confirmButtonText: '移出组合并单独定投', cancelButtonText: '取消' }
    )
  } catch {
    return false
  }
  for (const h of hits) await settings.removeFundFromAllCombos(h.member.code)
  return true
}

async function sipSave() {
  if (!/^\d{6}$/.test(sipForm.code)) return ElMessage.warning('请先选择基金（搜索或直接输入 6 位代码）')
  if (isInnerFund(sipForm.code)) return ElMessage.warning(innerFundMsg(sipForm.code))
  if (!(Number(sipForm.amount) > 0)) return ElMessage.warning('请填写每期金额')
  // 互斥：该基金若已在某个组合里，确认后才允许单独定投
  if (!(await resolveComboConflictForStandalone([sipForm.code]))) return
  const list = [...settings.sipPlans]
  if (sipForm.id) {
    const i = list.findIndex((p) => p.id === sipForm.id)
    // 编辑不改动首期口径：startFromToday 不在表单里，原值原样保留
    if (i >= 0) list[i] = { ...list[i], ...sipForm }
  } else {
    list.push({
      ...sipForm,
      id: 'sip_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      created: dayjs().format('YYYY-MM-DD'),
      enabled: true,
      lastRun: '',
      // 当天生效：true=创建日当天算第 1 期；false=首期顺延到下一个应投日
      startFromToday: sipStartFromToday.value !== false
    })
  }
  await settings.saveSipPlans(list)
  sipEditing.value = false
  ElMessage.success('定投计划已保存')
}
async function sipToggle(p) {
  await settings.saveSipPlans(settings.sipPlans.map((x) => (x.id === p.id ? { ...x, enabled: !x.enabled } : x)))
}
async function sipDel(p) {
  try {
    await ElMessageBox.confirm(
      `删除「${p.name || p.code}」的定投计划？已自动生成的记录不受影响。`,
      '删除定投计划',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' }
    )
  } catch {
    return
  }
  await settings.saveSipPlans(settings.sipPlans.filter((x) => x.id !== p.id))
}
function sipFreqText(p) {
  if (p.freq === 'daily') return '每天'
  if (p.freq === 'weekly') return `每周${(WEEKDAYS.find((w) => w.v === Number(p.weekday)) || {}).label || ''}`
  return `每月 ${p.day} 日`
}

// 重新核算：清空 lastRun 全量重算（自查/多设备异常后的自救入口），完成后弹窗诊断结果
async function sipRecalc() {
  try {
    await ElMessageBox.confirm(
      '将清空各计划的「已记至」进度，并按计划从创建日全量重算。已有记录的期次会自动跳过，不会重复记账。',
      '重新核算定投',
      { type: 'info', confirmButtonText: '重新核算', cancelButtonText: '取消' }
    )
  } catch {
    return
  }
  await settings.resetSipRuns()
  const r = await runSipAutoRecord()
  if (!r.plans) {
    await ElMessageBox.alert(
      '当前没有启用中的定投计划。如果你之前添加过，说明计划数据已被云同步覆盖回滚，请重新添加（重新添加前建议先在「账户同步 → 立即同步」里做一次方向确认）。',
      '诊断结果',
      { confirmButtonText: '知道了' }
    )
    return
  }
  await ElMessageBox.alert(
    `启用计划 ${r.plans} 个：本次自动记录 ${r.recorded} 期、该日已有记录跳过 ${r.skipped} 期、等待净值公布 ${r.waiting} 期${r.failed ? '、部分期次取净值失败（下次打开自动重试）' : ''}。` +
      (r.waitingList && r.waitingList.length
        ? '\n\n等待中的期次：\n' + r.waitingList.map((w) => `${w.name}（${w.code}）· 应投日 ${w.date} · 该基金净值目前只公布到 ${w.latest}`).join('\n')
        : '') +
      (r.recorded ? '\n\n详情见总览顶部提示条。' : ''),
    '重新核算结果',
    { confirmButtonText: '知道了', customStyle: { maxWidth: '90vw', whiteSpace: 'pre-wrap' } }
  )
}

// ===== 手动记本期（快速记录） =====
// 一次记 1 只：独立计划用 plan.id，组合成员用 member.id + combo.id。
// 「记本期」只是手动补记最近一期，不推进 lastRun（自动补记仍按原逻辑推进）。
const showSipTodo = ref(false)
const showSipQuick = ref(false)
const quickSource = ref(null)

// 待办清单：sipTodoList 内部只返回启用中的独立计划与组合成员，每源最多 1 条
const sipTodos = computed(() => sipTodoList(settings, portfolio))

// 汇总卡：计划数 / 每月合计 / 已记期数 / 待记期数
const sipSummary = computed(() => {
  const sources = collectSipSources(settings)
  const months = sources.reduce((sum, s) => {
    const amount = Number(s.amount) || 0
    if (s.freq === 'daily') return sum + amount * 30
    if (s.freq === 'weekly') return sum + amount * 4
    return sum + amount
  }, 0)
  const recorded = (portfolio.trades || []).filter(
    (t) => !!(t.sip_plan_id && t.sip_plan_id !== '') || !!(t.sip_combo_id && t.sip_combo_id !== '')
  ).length
  const pending = sipTodos.value.reduce((sum, t) => sum + (Number(t.pendingCount) || 0), 0)
  return { count: sources.length, months, recorded, pending }
})

// 某个源的待记期数；0 表示没有待办（已同步）
function sipPendingOf(sourceId, comboId) {
  const t = sipTodos.value.find((x) => x.sourceId === sourceId && x.comboId === (comboId || ''))
  return t ? Number(t.pendingCount) || 0 : 0
}

// 打开「记本期」：取该源的手动记录上下文（有待办用待办日期/期次，否则用最近一个已到期应投日）
function openSipQuick(sourceId, comboId) {
  const src = sipRecordSource(settings, portfolio, sourceId, comboId)
  if (!src) {
    ElMessage.warning('找不到这个定投源，可能已被删除或停用')
    return
  }
  quickSource.value = src
  showSipQuick.value = true
}

function onSipSaved() {
  portfolio.loadData()
}

// ===== 组合定投（容器 + 成员各自周期金额） =====
// 组合本身没有周期与金额：它是成员的容器，同时是成员的总开关（enabled=false 时成员全部不参与补记）；
// 成员另有成员级 enabled，可单独停用某一只。
const comboOpen = ref('')
const comboAdding = ref(false)
const comboForm = reactive(comboEmptyForm())
// 从「已有场外基金」选择：弹层状态 + 批量回填行
const comboPickerOpen = ref(false)
const comboPickerSel = ref([])
const comboBatchRows = ref([])
// 批量加入组合的提交中状态：防止重复点击，并给按钮一个可见的进行中反馈
const comboSubmitting = ref(false)
let comboBatchKey = 0

function comboEmptyForm() {
  // startFromToday：加入当天是否算第 1 期（true＝当天生效；false＝首期顺延到下一个应投日）
  // skipHolidays：成员应投日遇休市是否顺延到节后首个交易日
  return { code: '', name: '', amount: null, freq: 'monthly', day: 8, weekday: 1, rate: null, noCash: true, startFromToday: true, skipHolidays: false }
}
function resetComboForm() {
  Object.assign(comboForm, comboEmptyForm())
  comboBatchRows.value = []
}
function comboMembersOf(c) {
  return (c && Array.isArray(c.members)) ? c.members : []
}
// 参与补记的成员数：组合本身停用时算 0 个
function comboEnabledCount(c) {
  if (!c || c.enabled === false) return 0
  return comboMembersOf(c).filter((m) => m && m.enabled !== false).length
}

async function comboCreate() {
  let name = ''
  try {
    const r = await ElMessageBox.prompt('给这组定投起个名字，例如「核心+卫星」', '新建组合定投', {
      confirmButtonText: '创建',
      cancelButtonText: '取消',
      inputPattern: /\S+/,
      inputErrorMessage: '请填写组合名称'
    })
    name = String(r.value || '').trim()
  } catch {
    return
  }
  const c = await settings.createSipCombo(name)
  comboOpen.value = c.id
  comboAdding.value = true
  ElMessage.success('组合已创建，往里加成员吧')
}

async function comboRename(c) {
  let name = ''
  try {
    const r = await ElMessageBox.prompt('修改组合名称', '组合改名', {
      confirmButtonText: '保存',
      cancelButtonText: '取消',
      inputValue: c.name || '',
      inputPattern: /\S+/,
      inputErrorMessage: '请填写组合名称'
    })
    name = String(r.value || '').trim()
  } catch {
    return
  }
  await settings.updateSipCombo(c.id, { name })
}

async function comboToggle(c) {
  await settings.updateSipCombo(c.id, { enabled: !c.enabled })
}

async function comboDel(c) {
  const n = comboMembersOf(c).length
  try {
    await ElMessageBox.confirm(
      `删除组合「${c.name || ''}」？${n ? `其中的 ${n} 个成员也会一并移除。` : ''}已自动生成的交易记录不受影响。`,
      '删除组合定投',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' }
    )
  } catch {
    return
  }
  await settings.removeSipCombo(c.id)
  if (comboOpen.value === c.id) {
    comboOpen.value = ''
    comboAdding.value = false
    resetComboForm()
  }
  ElMessage.success('组合已删除')
}

function comboToggleOpen(c) {
  comboOpen.value = comboOpen.value === c.id ? '' : c.id
  comboAdding.value = false
  resetComboForm()
}

/** 成员级开关：只改这一个成员的 enabled，组合其他成员不受影响 */
async function comboMemberToggle(c, m) {
  const members = comboMembersOf(c).map((x) =>
    x && x.id === m.id ? { ...x, enabled: !(x.enabled !== false) } : x
  )
  await settings.updateSipCombo(c.id, { members })
}

async function comboMemberRemove(c, m) {
  try {
    await ElMessageBox.confirm(
      `把「${m.name || m.code}」移出组合「${c.name || ''}」？已自动生成的交易记录不受影响。`,
      '移出组合',
      { type: 'warning', confirmButtonText: '移出', cancelButtonText: '取消' }
    )
  } catch {
    return
  }
  await settings.removeSipComboMember(c.id, m.code)
  ElMessage.success('已移出组合')
}

// 成员表单的基金搜索：与独立计划共用搜索源，但取值走 comboForm
function comboPick(item) {
  comboForm.code = item.code
  comboForm.name = item.name
  if (/C\s*$/.test(String(item.name || '')) && comboForm.rate == null) comboForm.rate = 0
}
// 6 位代码直输：识别出代码立即落码
async function onComboInput(v) {
  const m = String(v || '').match(/\d{6}/)
  if (m) {
    comboForm.code = m[0]
    if (!comboForm.name) await resolveComboName(m[0])
  } else if (!v) {
    comboForm.code = ''
    comboForm.name = ''
  }
}
// 直输代码时补名称（顺带做 C 类费率识别）
async function resolveComboName(code) {
  try {
    const infos = await fetchFundInfo([code])
    const info = infos && infos[code]
    if (info) {
      comboForm.name = info.name
      if (/C\s*$/.test(String(info.name || '')) && comboForm.rate == null) comboForm.rate = 0
    }
  } catch {
    /* 名称拿不到不阻塞保存 */
  }
}

/**
 * 给组合加成员。互斥规则（services/sipCombo）：
 * - 同一组合内重复同一只基金 → 明确拒绝，不给继续的按钮
 * - 该基金已有独立定投 → 确认后删除独立计划再入组合
 * - 该基金已在别的组合 → 确认后从原组合移出再入本组合
 */
async function comboAddMember(c) {
  const code = String(comboForm.code || '').trim()
  if (!/^\d{6}$/.test(code)) return ElMessage.warning('请先选择基金（搜索或直接输入 6 位代码）')
  if (isInnerFund(code)) return ElMessage.warning(innerFundMsg(code))
  if (!(Number(comboForm.amount) > 0)) return ElMessage.warning('请填写每期金额')

  let resolve = 'none'
  const conflict = settings.comboConflictFor(c.id, code)
  if (conflict && conflict.type !== CONFLICT_NONE) {
    const d = describeAddComboConflict(conflict, { targetComboName: c.name || '' })
    if (!d) return ElMessage.warning('该基金无法加入组合')
    if (!d.needConfirm) {
      // 同组合重复：只告知，直接拒绝
      await ElMessageBox.alert(d.message, d.title, {
        confirmButtonText: d.confirmText || '知道了',
        customStyle: { whiteSpace: 'pre-wrap' }
      })
      return
    }
    try {
      await ElMessageBox.confirm(d.message, d.title, {
        type: 'warning',
        confirmButtonText: d.confirmText,
        cancelButtonText: d.cancelText || '取消',
        customStyle: { whiteSpace: 'pre-wrap' }
      })
    } catch {
      return
    }
    resolve = conflict.type === CONFLICT_STANDALONE ? 'removeStandalone' : 'moveFromOtherCombo'
  }

  const r = await settings
    .addSipComboMember(c.id, { ...comboForm, code, name: comboForm.name || '' }, resolve)
    .catch((e) => {
      // 兜底：异常必须让用户看到，否则界面会表现为「点了没反应」
      const msg = (e && e.message) || String(e)
      ElMessage.error('加入组合失败：' + msg)
      return null
    })
  if (!r || !r.ok) {
    if (r && r.reason === 'duplicate') return ElMessage.warning('该基金已在本组合内，已拒绝重复添加')
    if (r && r.reason === 'needConfirm') return ElMessage.warning('该基金已有其他定投归属，需确认后才能加入')
    if (!r) return
    return ElMessage.warning('加入组合失败')
  }
  ElMessage.success('已加入组合')
  comboAdding.value = false
  resetComboForm()
}

// ===== 从「已有场外基金」选择 → 加成员 =====
// 候选集三组并集，按 ① 持有中 → ② 已清仓 → ③ 定投中 的优先级去重标注（先到先得，不覆盖分组）。
// 场外唯一可靠标记是 market === 'O'；assetType === 'fund' 不可用（人工标注，缺失时为空）。
const COMBO_GROUP_HOLD = 'hold'
const COMBO_GROUP_CLOSED = 'closed'
const COMBO_GROUP_SIP = 'sip'

function isFundCode(code) {
  return /^\d{6}$/.test(String(code || '').trim())
}
function isOtcFund(item) {
  return !!(item && item.market === 'O')
}

// 已解析的名称缓存（外部接口补名后缓存在这里）
const comboPickerNames = ref({})

// 候选集：code → { code, name, group }
const comboFundCandidates = computed(() => {
  const map = new Map()
  const put = (code, name, group) => {
    const c = String(code || '').trim()
    if (!isFundCode(c)) return
    const exist = map.get(c)
    if (exist) {
      // 已在更高优先级的组里：不改分组，只补名字
      if (!exist.name && name) exist.name = name
      return
    }
    map.set(c, { code: c, name: name || '', group })
  }
  // ① 持有中
  for (const p of portfolio.positions || []) {
    if (!isOtcFund(p)) continue
    put(p.code, p.name, COMBO_GROUP_HOLD)
  }
  // ② 已清仓（stocks + trades 去重；已在①里的不会落到这里）
  const closed = new Map()
  for (const s of portfolio.stocks || []) {
    if (!isOtcFund(s)) continue
    if (!closed.has(s.code)) closed.set(s.code, s.name || '')
  }
  for (const t of portfolio.trades || []) {
    if (!isOtcFund(t)) continue
    if (!closed.has(t.code)) closed.set(t.code, t.name || '')
  }
  for (const [code, name] of closed) put(code, name, COMBO_GROUP_CLOSED)
  // ③ 定投中（独立计划 + 组合成员）
  for (const p of settings.sipPlans || []) put(p.code, p.name, COMBO_GROUP_SIP)
  for (const c of settings.sipCombos || []) {
    for (const m of comboMembersOf(c)) put(m.code, m.name, COMBO_GROUP_SIP)
  }
  return map
})

// 预填来源：code → { hasPlan, planAmount, planRate, buyAmount, buyRate }
const comboFundPrefill = computed(() => {
  const map = new Map()
  const get = (code) => {
    const c = String(code || '').trim()
    if (!map.has(c)) {
      map.set(c, { hasPlan: false, planAmount: null, planRate: null, buyAmount: null, buyRate: null })
    }
    return map.get(c)
  }
  // 已有定投 / 组合成员：金额与费率优先沿用
  const takePlan = (p) => {
    if (!p || !isFundCode(p.code)) return
    const e = get(p.code)
    if (e.hasPlan) return
    e.hasPlan = true
    e.planAmount = Number(p.amount) > 0 ? Number(p.amount) : null
    e.planRate = p.rate == null || p.rate === '' ? null : Number(p.rate)
  }
  for (const p of settings.sipPlans || []) takePlan(p)
  for (const c of settings.sipCombos || []) {
    for (const m of comboMembersOf(c)) takePlan(m)
  }
  // 最近一笔场外买入：date 倒序，同日按 id 倒序
  const buys = new Map()
  for (const t of portfolio.trades || []) {
    if (!isOtcFund(t) || t.type !== 'buy') continue
    const c = String(t.code || '').trim()
    if (!isFundCode(c)) continue
    const old = buys.get(c)
    if (!old) {
      buys.set(c, t)
      continue
    }
    const d = String(t.date || '').localeCompare(String(old.date || ''))
    if (d > 0 || (d === 0 && Number(t.id || 0) > Number(old.id || 0))) buys.set(c, t)
  }
  for (const [code, t] of buys) {
    const e = get(code)
    const pay = Number(t.pay_amount)
    const amt = Number(t.amount)
    e.buyAmount = pay > 0 ? pay : (amt > 0 ? amt : null)
    // nav_rate 语义在「下单时费率快照」与「暂记净值」之间不一致：
    // 排除 nav_pending=1（那不是费率），并只接受合理区间内的值
    if (!t.nav_pending) {
      const v = Number(t.nav_rate)
      if (v > 0 && v <= 5) e.buyRate = v
    }
  }
  return map
})

// 名称：外部补名优先，其次候选集里的名字
function comboFundNameOf(code) {
  const c = String(code || '').trim()
  const extra = comboPickerNames.value[c]
  if (extra) return extra
  const cand = comboFundCandidates.value.get(c)
  return (cand && cand.name) || ''
}

// 预填值：已有定投/成员的 amount+rate 优先；否则最近买入的 amount+rate；再否则 C 类 0；再否则留空跟随默认
function comboFundPrefillOf(code, name) {
  const e = comboFundPrefill.value.get(String(code || '').trim()) || {}
  const amount = e.planAmount != null ? e.planAmount : (e.buyAmount != null ? e.buyAmount : null)
  let rate = null
  if (e.hasPlan) rate = e.planRate == null ? null : Number(e.planRate)
  else if (e.buyRate != null) rate = Number(e.buyRate)
  else if (/C\s*$/.test(String(name || ''))) rate = 0
  return { amount, rate }
}

// 三个分组（供 el-option-group 使用）
const comboFundGroups = computed(() => {
  const groups = [
    { key: COMBO_GROUP_HOLD, label: '持有中', items: [] },
    { key: COMBO_GROUP_CLOSED, label: '已清仓', items: [] },
    { key: COMBO_GROUP_SIP, label: '定投中', items: [] }
  ]
  const byKey = {}
  for (const g of groups) byKey[g.key] = g
  for (const [code, cand] of comboFundCandidates.value) {
    const name = comboFundNameOf(code)
    const pf = comboFundPrefillOf(code, name)
    const g = byKey[cand.group]
    if (!g) continue
    g.items.push({
      code,
      name: name || code,
      amount: pf.amount,
      rate: pf.rate,
      group: cand.group,
      disabled: isInnerFund(code)
    })
  }
  return groups
})

async function openComboPicker() {
  comboPickerSel.value = []
  comboPickerOpen.value = true
  // 补名：候选集里没有名字的去外部接口兜底（拿不到也不阻塞）
  const missing = []
  for (const [code, cand] of comboFundCandidates.value) {
    if (!cand.name) missing.push(code)
  }
  if (!missing.length) return
  try {
    const infos = await fetchFundInfo(missing)
    const next = { ...comboPickerNames.value }
    for (const code of missing) {
      const info = infos && infos[code]
      if (info && info.name) next[code] = info.name
    }
    comboPickerNames.value = next
  } catch {
    /* 名称拿不到不阻塞使用 */
  }
}

function closeComboPicker() {
  comboPickerOpen.value = false
  comboPickerSel.value = []
}

/**
 * 把选中的基金回填到「加成员」表单：
 * - 选中 1 只 → 填单只表单（代码/名称/金额/费率）
 * - 选中多只 → 进批量模式，每只一行独立金额与费率
 * 已在批量模式时 → 追加到现有行
 */
async function applyComboPicker() {
  const codes = Array.isArray(comboPickerSel.value) ? comboPickerSel.value.slice() : []
  if (!codes.length) return ElMessage.warning('请先选择基金')
  // 兜底补名
  const missing = codes.filter((code) => !comboFundNameOf(code))
  if (missing.length) {
    try {
      const infos = await fetchFundInfo(missing)
      const next = { ...comboPickerNames.value }
      for (const code of missing) {
        const info = infos && infos[code]
        if (info && info.name) next[code] = info.name
      }
      comboPickerNames.value = next
    } catch {
      /* 名称拿不到不阻塞使用 */
    }
  }
  const rows = codes.map((code) => {
    const name = comboFundNameOf(code)
    const pf = comboFundPrefillOf(code, name)
    return { key: ++comboBatchKey, code, name, amount: pf.amount, rate: pf.rate }
  })
  if (rows.length === 1 && !comboBatchRows.value.length) {
    const r = rows[0]
    comboForm.code = r.code
    comboForm.name = r.name
    comboForm.amount = r.amount
    comboForm.rate = r.rate
    ElMessage.success(`已填入「${r.name}」，确认金额后点「加入组合」`)
  } else {
    const exist = new Set(comboBatchRows.value.map((x) => x.code))
    const added = rows.filter((r) => !exist.has(r.code))
    if (!added.length) {
      ElMessage.warning('选中的基金已经在列表里了')
    } else {
      comboBatchRows.value = [...comboBatchRows.value, ...added]
      ElMessage.success(`已选 ${added.length} 只基金，确认各自金额后点「批量加入组合」`)
    }
  }
  closeComboPicker()
}

function removeComboBatchRow(r) {
  comboBatchRows.value = comboBatchRows.value.filter((x) => x.key !== r.key)
}

function cancelComboAdding() {
  comboAdding.value = false
  resetComboForm()
}

/**
 * 批量加入组合：共用一套周期与扣款方式，每只基金独立金额与费率。
 * 冲突处理与单只添加一致（同组合重复=明确拒绝、独立定投/其他组合=先汇总一次确认再逐只落库），
 * 但整批只确认一次；部分失败不回滚已成功的成员。
 */
async function comboAddMembersBatch(c) {
  if (comboSubmitting.value) return
  comboSubmitting.value = true
  try {
    await comboAddMembersBatchInner(c)
  } catch (e) {
    // 兜底：任何未预期的异常都必须让用户看到，否则界面会表现为「点了没反应」
    const msg = (e && e.message) || String(e)
    ElMessage.error('批量加入组合失败：' + msg)
  } finally {
    comboSubmitting.value = false
  }
}

async function comboAddMembersBatchInner(c) {
  const rows = (comboBatchRows.value || []).filter((r) => r && isFundCode(r.code))
  if (!rows.length) return ElMessage.warning('请先从「已有基金」选择要加入的基金')
  const dups = []
  const standalones = []
  const others = []
  const normals = []
  const invalid = []
  for (const r of rows) {
    if (isInnerFund(r.code)) {
      invalid.push({ r, reason: innerFundMsg(r.code) })
      continue
    }
    if (!(Number(r.amount) > 0)) {
      invalid.push({ r, reason: '每期金额必须大于 0' })
      continue
    }
    const conflict = settings.comboConflictFor(c.id, r.code)
    if (conflict && conflict.type === CONFLICT_DUPLICATE) {
      dups.push({ r, conflict })
    } else if (conflict && conflict.type === CONFLICT_STANDALONE) {
      standalones.push({ r, conflict })
    } else if (conflict && conflict.type === CONFLICT_OTHER_COMBO) {
      others.push({ r, conflict })
    } else {
      normals.push({ r })
    }
  }
  // 同组合重复：明确拒绝（只告知，不给继续按钮），本次直接剔除
  if (dups.length) {
    const list = dups.map((x) => `· ${x.r.name || x.r.code}（${x.r.code}）`).join('\n')
    try {
      await ElMessageBox.alert(
        `以下基金已经在组合「${c.name || ''}」里了，同一个组合不能重复添加：\n${list}\n\n本次不会加入它们。`,
        '组合内已有该基金',
        { confirmButtonText: '知道了', customStyle: { whiteSpace: 'pre-wrap' } }
      )
    } catch {
      /* 关掉弹窗也算已知悉，继续处理其余基金 */
    }
  }
  if (invalid.length) {
    const list = invalid.map((x) => `· ${x.r.name || x.r.code}（${x.r.code}）：${x.reason}`).join('\n')
    try {
      await ElMessageBox.alert(`以下基金无法加入组合：\n${list}`, '有基金不满足条件', {
        confirmButtonText: '知道了',
        customStyle: { whiteSpace: 'pre-wrap' }
      })
    } catch {
      /* 关掉弹窗也算已知悉，继续处理其余基金 */
    }
  }
  const pending = [...normals, ...standalones, ...others]
  if (!pending.length) return
  // 需要用户确认的变更汇总成一次确认
  const lines = []
  if (standalones.length) {
    lines.push(
      '将删除以下独立定投计划：\n' +
        standalones.map((x) => `· ${x.r.name || x.r.code}（${x.r.code}）`).join('\n')
    )
  }
  if (others.length) {
    lines.push(
      '将从以下组合移出：\n' +
        others
          .map((x) => `· ${x.r.name || x.r.code}（${x.r.code}）← 组合「${(x.conflict.combo || {}).name || ''}」`)
          .join('\n')
    )
  }
  if (lines.length) {
    lines.push(`以上处理完成后，这 ${pending.length} 只基金会加入组合「${c.name || ''}」。已生成的交易记录不受影响。`)
    try {
      await ElMessageBox.confirm(lines.join('\n\n'), '确认批量加入组合', {
        type: 'warning',
        confirmButtonText: '确认加入',
        cancelButtonText: '取消',
        customStyle: { whiteSpace: 'pre-wrap' }
      })
    } catch {
      return
    }
  }
  // 逐只落库
  let ok = 0
  const failed = []
  const okCodes = []
  for (const item of pending) {
    const resolve =
      !item.conflict || item.conflict.type === CONFLICT_NONE
        ? 'none'
        : item.conflict.type === CONFLICT_STANDALONE
          ? 'removeStandalone'
          : 'moveFromOtherCombo'
    const res = await settings.addSipComboMember(
      c.id,
      {
        ...comboForm,
        code: item.r.code,
        name: item.r.name,
        amount: Number(item.r.amount),
        rate: item.r.rate == null || item.r.rate === '' ? null : Number(item.r.rate)
      },
      resolve
    )
    if (res && res.ok) {
      ok += 1
      okCodes.push(item.r.code)
    } else {
      failed.push(item)
    }
  }
  if (!failed.length) {
    comboAdding.value = false
    resetComboForm()
    ElMessage.success(`已加入 ${ok} 只基金到组合「${c.name || ''}」`)
    return
  }
  // 部分失败：保留已成功的成员，失败项留在表单里可重试
  const failedCodes = new Set(failed.map((x) => x.r.code))
  comboBatchRows.value = comboBatchRows.value.filter((r) => failedCodes.has(r.code))
  ElMessage.warning(`已加入 ${ok} 只，${failed.length} 只未成功（仍留在表单里，可改好后重试）`)
}

// ===== 批量添加：一篮子基金共用周期，每只金额可不同 =====
// batch.startFromToday 与单条表单同一个开关：批量面板一次创建多个计划，
// 开关对本次创建的全部计划统一生效（样图 n3）。
const sipBatching = ref(false)
const batch = reactive({ freq: 'daily', day: 8, weekday: 1, noCash: true, startFromToday: true, skipHolidays: false })
const batchRows = ref([{ key: 1, code: '', name: '', amount: null, rate: null }])
let batchKey = 1
function resetBatch() {
  Object.assign(batch, { freq: 'daily', day: 8, weekday: 1, noCash: true, startFromToday: true, skipHolidays: false })
  batchRows.value = [{ key: ++batchKey, code: '', name: '', amount: null, rate: null }]
}
function addBatchRow() {
  batchRows.value.push({ key: ++batchKey, code: '', name: '', amount: null, rate: null })
}
function removeBatchRow(i) {
  if (batchRows.value.length <= 1) return
  batchRows.value.splice(i, 1)
}
function batchPick(row, item) {
  row.code = item.code
  row.name = item.name
  if (/C\s*$/.test(String(item.name || '')) && row.rate == null) row.rate = 0
}
// 6 位代码直输：识别出代码立即落码
function onBatchInput(row, v) {
  const m = String(v || '').match(/\d{6}/)
  if (m) {
    row.code = m[0]
    resolveBatchNames()
  } else if (!v) {
    row.code = ''
    row.name = ''
  }
}
// 给只有代码没有名称的行批量补名称（顺带做 C 类费率识别）
async function resolveBatchNames() {
  const need = [...new Set(batchRows.value.filter((r) => r.code && !r.name).map((r) => r.code))]
  if (!need.length) return
  try {
    const infos = await fetchFundInfo(need)
    for (const r of batchRows.value) {
      if (!r.name && infos[r.code]) {
        r.name = infos[r.code].name
        if (/C\s*$/.test(r.name) && r.rate == null) r.rate = 0
      }
    }
  } catch {
    /* 名称拿不到不阻塞保存 */
  }
}
async function applyBatchPaste() {
  try {
    const { value } = await ElMessageBox.prompt(
      '每行一条：6位代码 + 金额（兼容空格/逗号/Tab 分隔）',
      '从记录粘贴',
      { inputType: 'textarea', inputPlaceholder: '016640 100\n270044, 20', confirmButtonText: '解析', cancelButtonText: '取消' }
    )
    const list = batchRows.value.filter((r) => /^\d{6}$/.test(r.code))
    let n = 0
    for (const line of String(value || '').split('\n')) {
      const m = line.match(/(\d{6})\D+(\d+(?:\.\d+)?)/)
      if (!m) continue
      n++
      const dup = list.find((r) => r.code === m[1])
      if (dup) dup.amount = Number(m[2])
      else list.push({ key: ++batchKey, code: m[1], name: '', amount: Number(m[2]), rate: null })
    }
    if (!n) return ElMessage.warning('没有解析出「6位代码 + 金额」，请检查格式')
    batchRows.value = list
    resolveBatchNames()
    ElMessage.success(`已解析 ${n} 条，请核对金额与基金`)
  } catch {
    /* 用户取消 */
  }
}
async function saveSipBatch() {
  const inner = batchRows.value.find((r) => /^\d{6}$/.test(r.code) && isInnerFund(r.code))
  if (inner) return ElMessage.warning(innerFundMsg(inner.code))
  const valid = batchRows.value.filter((r) => /^\d{6}$/.test(r.code) && Number(r.amount) > 0)
  if (!valid.length) return ElMessage.warning('请至少填一行「基金 + 金额」')
  // 互斥：批量里若有基金已在组合中，确认后才允许批量建独立定投
  if (!(await resolveComboConflictForStandalone(valid.map((r) => r.code)))) return
  const created = dayjs().format('YYYY-MM-DD')
  const list = [...settings.sipPlans]
  for (const r of valid) {
    list.push({
      id: 'sip_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      code: r.code,
      name: r.name || '',
      amount: Number(r.amount),
      freq: batch.freq,
      day: batch.day,
      weekday: batch.weekday,
      rate: r.rate == null || r.rate === '' ? null : Number(r.rate),
      noCash: batch.noCash,
      created,
      enabled: true,
      lastRun: '',
      // 当天生效：批量面板的开关对本次创建的全部计划统一生效
      startFromToday: batch.startFromToday !== false,
      // 节假日顺延：批量面板的开关对本次创建的全部计划统一生效
      skipHolidays: batch.skipHolidays === true
    })
  }
  await settings.saveSipPlans(list)
  sipBatching.value = false
  resetBatch()
  ElMessage.success(`已添加 ${valid.length} 个定投计划`)
}

function onImportFile(e) {
  const file = e.target.files?.[0]
  if (!file) return
  const reader = new FileReader()
  reader.onload = async () => {
    try {
      const bytes = new Uint8Array(reader.result)
      await portfolio.importData(bytes)
      // 导入会改变本地数据，标记冲突待处理，避免自动同步把这份数据静默推上云端覆盖
      await settings.flagSyncConflict()
      refreshSnapshots()
      ElMessage.success('导入成功（已暂停自动同步，请做一次「立即同步」确认方向）')
    } catch (err) {
      ElMessage.error('导入失败：' + (err.message || String(err)))
    }
  }
  reader.readAsArrayBuffer(file)
  e.target.value = ''
}

async function clearAll() {
  try {
    await ElMessageBox.confirm('此操作将删除全部交易记录、资金流水和设置，且无法撤销。建议先备份再清空。确定继续吗？', '危险操作', { type: 'error', confirmButtonText: '清空' })
    await portfolio.clearAll()
    ElMessage.success('数据已清空')
  } catch {
    /* 取消 */
  }
}

function saveRates() {
  settings.saveRates({ usd: settings.rates.usd, hkd: settings.rates.hkd, auto: settings.rates.auto })
  portfolio.rates = { usd: settings.rates.usd, hkd: settings.rates.hkd }
  portfolio.recompute()
  ElMessage.success('汇率已保存')
}

// 券商资料与佣金档位在独立页面管理（/brokers），这里只做入口跳转

// ===== 标签管理 =====
const newTag = ref('')
const editingTag = ref('')
const renameInput = ref('')

function addTag() {
  const t = newTag.value.trim()
  if (!t) return
  if (settings.tags.includes(t)) return ElMessage.warning('标签已存在')
  settings.saveTags([...settings.tags, t])
  newTag.value = ''
  ElMessage.success('已添加')
}

async function removeTag(t) {
  try {
    await ElMessageBox.confirm(`将「${t}」从标签组移除？已使用该标签的持仓不受影响。`, '移除标签', { type: 'warning' })
    settings.saveTags(settings.tags.filter((x) => x !== t))
    ElMessage.success('已移除')
  } catch {
    /* 取消 */
  }
}

function startRename(t) {
  editingTag.value = t
  renameInput.value = t
}

function commitRename(oldTag) {
  const name = renameInput.value.trim()
  if (!name) return ElMessage.warning('名称不能为空')
  if (settings.tags.includes(name) && name !== oldTag) return ElMessage.warning('标签已存在')
  settings.saveTags(settings.tags.map((x) => (x === oldTag ? name : x)))
  editingTag.value = ''
  ElMessage.success('已重命名')
}

// ===== 用途标签管理 =====
const newPurpose = ref('')
const editingPurpose = ref('')
const purposeInput = ref('')

function addPurpose() {
  const t = newPurpose.value.trim()
  if (!t) return
  if (settings.purposes.includes(t)) return ElMessage.warning('用途已存在')
  settings.savePurposes([...settings.purposes, t])
  newPurpose.value = ''
  ElMessage.success('已添加')
}

async function removePurpose(t) {
  try {
    await ElMessageBox.confirm(`将「${t}」从用途标签组移除？已使用该用途的持仓不受影响。`, '移除用途', { type: 'warning' })
    settings.savePurposes(settings.purposes.filter((x) => x !== t))
    ElMessage.success('已移除')
  } catch {
    /* 取消 */
  }
}

function startRenamePurpose(t) {
  editingPurpose.value = t
  purposeInput.value = t
}

function commitRenamePurpose(oldTag) {
  const name = purposeInput.value.trim()
  if (!name) return ElMessage.warning('名称不能为空')
  if (settings.purposes.includes(name) && name !== oldTag) return ElMessage.warning('用途已存在')
  settings.savePurposes(settings.purposes.map((x) => (x === oldTag ? name : x)))
  editingPurpose.value = ''
  ElMessage.success('已重命名')
}
</script>

<template>
  <div>
    <div class="page-header">
      <div class="page-title">设置</div>
    </div>

    <div v-if="settings.syncConflict" class="warn-tip">
      ⚠ 本地与云端在上次同步后各自都有新改动，为避免误覆盖已暂停自动同步。点下方「立即同步」选择方向。
    </div>

    <!-- ===== 账户同步 ===== -->
    <div class="group-title">账户同步</div>
    <div class="group">
      <div class="srow" @click="openSheet('sync')">
        <el-icon class="ico"><Operation /></el-icon>
        <span class="row-title">同步配置</span>
        <span class="row-value" :class="{ ok: settings.isGithubReady }">{{ settings.isGithubReady ? '已连接' : '未配置' }}</span>
        <el-icon class="chev"><ArrowRight /></el-icon>
      </div>
      <div class="srow" @click="syncNow">
        <el-icon class="ico"><Refresh /></el-icon>
        <span class="row-title">立即同步</span>
        <span class="row-value" :class="{ warn: settings.syncConflict }">{{ syncValueText }}</span>
        <el-icon v-if="restoring || settings.syncing" class="chev spin"><Loading /></el-icon>
      </div>
      <div class="srow" @click="backup">
        <el-icon class="ico"><Cloudy /></el-icon>
        <span class="row-title">立即备份</span>
        <span class="row-value">{{ backupValueText }}</span>
        <el-icon v-if="backingUp" class="chev spin"><Loading /></el-icon>
      </div>
      <div class="srow" @click="openSheet('snapshots')">
        <el-icon class="ico"><Timer /></el-icon>
        <span class="row-title">同步自动留底</span>
        <span class="row-value">{{ snapshotRows.length }} 条</span>
        <el-icon class="chev"><ArrowRight /></el-icon>
      </div>
    </div>
    <div class="group-note">
      在每台设备填入相同的仓库地址与令牌，打开应用会自动同步，多端共享同一份账本。任何覆盖发生前都会自动留底，可随时找回。
    </div>

    <!-- ===== 数据管理 ===== -->
    <div class="group-title">数据管理</div>
    <div class="group">
      <div class="srow" @click="doExportExcel">
        <el-icon class="ico"><Tickets /></el-icon>
        <span class="row-title">导出 Excel</span>
      </div>
      <div class="srow" @click="doExportPdf">
        <el-icon class="ico"><Document /></el-icon>
        <span class="row-title">导出 PDF</span>
      </div>
      <div class="srow" @click="downloadLocalBackup">
        <el-icon class="ico"><Download /></el-icon>
        <span class="row-title">下载本地备份</span>
      </div>
      <div class="srow" @click="fileInput.click()">
        <el-icon class="ico"><Upload /></el-icon>
        <span class="row-title">从备份恢复</span>
      </div>
      <input ref="fileInput" type="file" accept=".db,.sqlite,.sqlite3" style="display: none" @change="onImportFile" />
    </div>
    <div class="group-note">
      报表包含总览、持仓、交易流水、月度/年度盈亏与年度个股明细；备份文件为 SQLite 数据库（.db），可用于本地存档或手动迁移。
    </div>

    <!-- ===== 定投计划 ===== -->
    <div class="group-title">定投计划</div>
    <div class="group">
      <div class="srow" @click="openSheet('sip')">
        <el-icon class="ico"><AlarmClock /></el-icon>
        <span class="row-title">场外基金定投</span>
        <span class="row-value">{{ settings.sipPlans.filter((p) => p.enabled).length }} 个进行中</span>
        <el-icon class="chev"><ArrowRight /></el-icon>
      </div>
    </div>
    <div class="group-note">
      打开应用时自动补记到期未记的定投期次：等确认净值公布后按真实净值入账，节假日顺延自动兼容。
    </div>

    <div class="group" style="margin-top: 12px">
      <div class="srow danger" @click="clearAll">
        <span class="row-title">清空所有数据</span>
      </div>
    </div>

    <!-- ===== 显示设置 ===== -->
    <div class="group-title">显示设置</div>
    <div class="group">
      <div class="srow" @click="openSheet('refresh')">
        <el-icon class="ico"><Clock /></el-icon>
        <span class="row-title">行情刷新</span>
        <span class="row-value">每 {{ settings.refreshMinutes }} 分钟</span>
        <el-icon class="chev"><ArrowRight /></el-icon>
      </div>
      <div class="srow" @click="openSheet('rates')">
        <el-icon class="ico"><Coin /></el-icon>
        <span class="row-title">汇率设置</span>
        <span class="row-value">{{ rateValueText }}</span>
        <el-icon class="chev"><ArrowRight /></el-icon>
      </div>
      <div class="srow" @click="router.push('/brokers')">
        <el-icon class="ico"><OfficeBuilding /></el-icon>
        <span class="row-title">券商管理</span>
        <span class="row-value">{{ portfolio.brokers.length }} 个账户</span>
        <el-icon class="chev"><ArrowRight /></el-icon>
      </div>
      <div class="srow" @click="openSheet('tags')">
        <el-icon class="ico"><PriceTag /></el-icon>
        <span class="row-title">标签管理</span>
        <span class="row-value">{{ settings.tags.length }} 个标签</span>
        <el-icon class="chev"><ArrowRight /></el-icon>
      </div>
      <div class="srow" @click="openSheet('purposes')">
        <el-icon class="ico"><Aim /></el-icon>
        <span class="row-title">用途标签管理</span>
        <span class="row-value">{{ settings.purposes.length }} 个用途</span>
        <el-icon class="chev"><ArrowRight /></el-icon>
      </div>
      <div class="srow" @click="openSheet('itick')">
        <el-icon class="ico"><Calendar /></el-icon>
        <span class="row-title">新股数据源</span>
        <span class="row-value">{{ settings.itick.token ? '已配置' : '未配置（可手动录入）' }}</span>
        <el-icon class="chev"><ArrowRight /></el-icon>
      </div>
    </div>

    <!-- ===== 关于 ===== -->
    <div class="group-title">关于</div>
    <div class="group" style="margin-bottom: 8px">
      <div class="srow" @click="resetKlineCache">
        <el-icon class="ico"><InfoFilled /></el-icon>
        <span class="row-title">重拉行情日K</span>
        <span class="row-value">多端数值不一致时用</span>
        <el-icon class="chev"><ArrowRight /></el-icon>
      </div>
      <div class="srow" @click="showVersion">
        <el-icon class="ico"><InfoFilled /></el-icon>
        <span class="row-title">版本信息</span>
        <span class="row-value">v{{ APP_VERSION }} · {{ BUILD_TIME }}</span>
        <el-icon class="chev"><ArrowRight /></el-icon>
      </div>
      <div class="srow" @click="openSheet('docs')">
        <el-icon class="ico"><Reading /></el-icon>
        <span class="row-title">数据说明</span>
        <el-icon class="chev"><ArrowRight /></el-icon>
      </div>
      <router-link to="/privacy" class="srow">
        <el-icon class="ico"><Lock /></el-icon>
        <span class="row-title">隐私政策</span>
        <el-icon class="chev"><ArrowRight /></el-icon>
      </router-link>
    </div>

    <!-- ===== 底部抽屉：承载复杂表单与列表 ===== -->
    <el-drawer v-model="sheetVisible" direction="btt" :size="sheetSize" :with-header="false" class="st-drawer">
      <div class="st-sheet">
        <div class="st-handle"></div>
        <div class="st-head">
          <span class="st-title">{{ sheetTitle }}</span>
          <span class="st-close" @click="sheetVisible = false"><el-icon><Close /></el-icon></span>
        </div>
        <div class="st-body">
          <!-- 新股数据源：iTick API key -->
          <template v-if="sheet === 'itick'">
            <div class="st-note">
              新股日历的数据来自 <b>iTick</b>，覆盖 A股 / 港股 / 美股，提供招股期、中签公布、上市日等节点。<br />
              免费套餐限 <b>每分钟 5 次调用</b>：一次刷新按市场发 4 个请求，「即将上市」与「近期已上市」请分开点，
              同分钟内连点会被限流（提示 429）。超出额度或接口变更时拉取会失败 —— 此时可在新股日历页点「添加」手动录入，功能不受影响。
            </div>
            <el-form label-position="top" size="default" class="st-form">
              <el-form-item label="iTick API key">
                <el-input
                  v-model="settings.itick.token"
                  type="password"
                  show-password
                  placeholder="留空则只用手动录入的数据"
                  @change="settings.saveItick()"
                />
              </el-form-item>
            </el-form>
            <div class="st-btns">
              <el-button :loading="itickTesting" @click="testItick">测试连接</el-button>
            </div>

            <div class="st-note">
              获取方式：打开 <b>itick.org</b> 注册，在个人中心复制 API key。<br />
              注意这个 key 与上面「同步配置」里的 GitHub 令牌<b>不是同一个东西</b>，别填串了 —— 填错会返回
              <code>401 Invalid API key</code>。<br />
              本应用是纯前端，key 保存在本机浏览器；它会与其它设置一起写入本地数据库，若开启了 GitHub 同步，请知悉这一点。
            </div>
          </template>

          <!-- 同步配置 -->
          <template v-if="sheet === 'sync'">
            <div class="st-note">
              在<b>每台设备</b>上填入<b>相同的仓库地址与令牌</b>，打开应用会自动同步最新数据。同步按整份账本的新旧整体替换；若本机与云端在达成一致后各自都有新改动，会暂停并请您选择方向（不会静默覆盖）。
            </div>
            <el-form label-position="top" size="default" class="st-form">
              <el-form-item label="仓库地址（owner/仓库名）">
                <el-input v-model="settings.github.repo" placeholder="如 myname/stock-ledger-backup" @change="settings.saveGithub()" />
              </el-form-item>
              <el-form-item label="访问令牌 (PAT)">
                <el-input v-model="settings.github.token" type="password" show-password placeholder="ghp_..." @change="settings.saveGithub()" />
              </el-form-item>
              <el-form-item label="备份路径">
                <el-input v-model="settings.github.path" placeholder="backup/stock-ledger.db" @change="settings.saveGithub()" />
              </el-form-item>
            </el-form>
            <div class="srow switch-row">
              <span class="row-title">自动备份（变更后延迟保存）</span>
              <el-switch v-model="settings.github.autoBackup" @change="settings.saveGithub()" />
            </div>

            <div class="st-btns">
              <el-button :loading="testing" @click="test">测试连接</el-button>
              <el-button type="primary" :loading="restoring" @click="syncNow">立即同步</el-button>
              <el-button :loading="backingUp" @click="backup">立即备份</el-button>
            </div>

            <div class="st-status">
              <div>
                上次备份：
                <span v-if="settings.lastBackupAt">{{ dayjs(settings.lastBackupAt).format('YYYY-MM-DD HH:mm') }}</span>
                <span v-else>从未</span>
                · 状态：<span :class="backupStateMap[settings.backupState]?.cls || 'muted'">{{ backupStateMap[settings.backupState]?.text }}</span>
              </div>
              <div>
                上次同步：
                <span v-if="settings.lastSyncAt">{{ dayjs(settings.lastSyncAt).format('YYYY-MM-DD HH:mm') }}</span>
                <span v-else>从未</span>
                <template v-if="settings.syncing"> · 同步中...</template>
              </div>
              <div v-if="settings.syncConflict" class="warn-text">待处理：本地与云端在上次同步后各自都有新改动，请点上方「立即同步」选择覆盖方向。</div>
              <div v-if="settings.backupError" class="up">备份错误：{{ settings.backupError }}</div>
              <div v-if="settings.syncError" class="up">同步错误：{{ settings.syncError }}</div>
            </div>

            <el-collapse class="st-guide">
              <el-collapse-item title="如何创建 PAT 令牌？">
                <ol class="guide">
                  <li>打开 <b>github.com → Settings → Developer settings → Personal access tokens → Tokens (classic)</b></li>
                  <li>点击 <b>Generate new token (classic)</b>，勾选 <b>repo</b> 权限</li>
                  <li>生成后复制形如 <code>ghp_xxxx</code> 的令牌（只显示一次）</li>
                  <li>在 GitHub 上先创建一个 <b>私有仓库（Private）</b>，如 stock-ledger-backup</li>
                  <li>回到本页填入仓库地址与令牌，点击「测试连接」</li>
                </ol>
                <div class="muted">令牌仅保存在本机浏览器数据库中，不会上传到任何第三方。</div>
              </el-collapse-item>
            </el-collapse>
          </template>

          <!-- 同步自动留底 -->
          <template v-else-if="sheet === 'snapshots'">
            <div class="st-note">
              每次同步覆盖发生前（无论以云端覆盖本地、还是以本地覆盖云端），系统都会自动留一份底：本地留底保存在本机，云端留底存放在仓库的 backup/history/ 目录。每类自动保留最近 12 份。「恢复」会替换当前本地数据，之后请做一次同步确认方向。
            </div>
            <template v-if="snapshotRows.length">
              <div v-for="r in snapshotRows" :key="r.kind + '-' + r.ts" class="tag-row">
                <div style="flex: 1; min-width: 0">
                  <div class="row gap8">
                    <span class="tag-name">{{ r.kind === 'local' ? '本地留底' : '云端留底' }}</span>
                    <span class="muted" style="font-size: 12px">{{ dayjs(r.ts).format('YYYY-MM-DD HH:mm') }}</span>
                  </div>
                  <div v-if="r.note" class="muted" style="font-size: 12px">{{ r.note }}</div>
                </div>
                <div class="row gap4">
                  <el-button size="small" text type="primary" @click="downloadSnapshot(r)">下载</el-button>
                  <el-button size="small" text @click="restoreSnapshot(r)">恢复</el-button>
                </div>
              </div>
            </template>
            <div v-else class="muted" style="margin-top: 12px">暂无留底记录（发生覆盖行为后才会自动生成）</div>
          </template>

          <!-- 行情刷新 -->
          <template v-else-if="sheet === 'refresh'">
            <div class="st-note">行情（价格、涨跌幅）按此间隔在应用前台自动刷新；切回应用到前台时也会立即刷新一次。</div>
            <div class="st-opts">
              <div v-for="m in [5, 10, 15, 30]" :key="m" class="st-opt" @click="setRefresh(m)">
                <span>每 {{ m }} 分钟</span>
                <el-icon v-if="settings.refreshMinutes === m" class="st-check"><Check /></el-icon>
              </div>
            </div>
          </template>

          <!-- 汇率设置 -->
          <template v-else-if="sheet === 'rates'">
            <div class="st-note">港股与美股持仓需要按汇率折算成人民币。开启自动获取后，汇率从公开行情接口读取。</div>
            <div class="srow switch-row">
              <span class="row-title">自动获取汇率</span>
              <el-switch v-model="settings.rates.auto" @change="saveRates" />
            </div>
            <div v-if="!settings.rates.auto" class="row gap8" style="margin-top: 12px">
              <div class="flex1">
                <div class="muted" style="margin-bottom: 4px">USD/CNY</div>
                <el-input-number v-model="settings.rates.usd" :precision="4" :step="0.01" :controls="false" style="width: 100%" @change="saveRates" />
              </div>
              <div class="flex1">
                <div class="muted" style="margin-bottom: 4px">HKD/CNY</div>
                <el-input-number v-model="settings.rates.hkd" :precision="4" :step="0.01" :controls="false" style="width: 100%" @change="saveRates" />
              </div>
            </div>
            <div class="muted" style="margin-top: 12px">当前汇率：USD/CNY {{ settings.rates.usd }} · HKD/CNY {{ settings.rates.hkd }}</div>
          </template>

          <!-- 标签管理 -->
          <template v-else-if="sheet === 'tags'">
            <div class="st-note">用于给持仓分类，同一标签的股票在资产页归为一组，可在「记一笔」时直接新建。</div>
            <div class="row gap8" style="margin: 12px 0">
              <el-input v-model="newTag" placeholder="输入新标签，如：长期持有" @keyup.enter="addTag" />
              <el-button type="primary" @click="addTag">添加</el-button>
            </div>
            <template v-if="settings.tags.length">
              <div v-for="tg in settings.tags" :key="tg" class="tag-row">
                <template v-if="editingTag === tg">
                  <el-input v-model="renameInput" size="small" style="flex: 1" @keyup.enter="commitRename(tg)" />
                  <el-button size="small" type="primary" @click="commitRename(tg)">保存</el-button>
                  <el-button size="small" @click="editingTag = ''">取消</el-button>
                </template>
                <template v-else>
                  <span class="tag-name">{{ tg }}</span>
                  <div class="row gap4">
                    <el-button size="small" text @click="startRename(tg)">重命名</el-button>
                    <el-button size="small" text type="danger" @click="removeTag(tg)">删除</el-button>
                  </div>
                </template>
              </div>
            </template>
            <div v-else class="muted">暂无标签，点击上方添加</div>
          </template>

          <!-- 用途标签管理 -->
          <template v-else-if="sheet === 'purposes'">
            <div class="st-note">与「资产类别标签」并列的第二个维度，每只股票只能选一个用途；不填的持仓归为「未设置」。</div>
            <div class="row gap8" style="margin: 12px 0">
              <el-input v-model="newPurpose" placeholder="输入新用途，如：网格" @keyup.enter="addPurpose" />
              <el-button type="primary" @click="addPurpose">添加</el-button>
            </div>
            <template v-if="settings.purposes.length">
              <div v-for="pp in settings.purposes" :key="pp" class="tag-row">
                <template v-if="editingPurpose === pp">
                  <el-input v-model="purposeInput" size="small" style="flex: 1" @keyup.enter="commitRenamePurpose(pp)" />
                  <el-button size="small" type="primary" @click="commitRenamePurpose(pp)">保存</el-button>
                  <el-button size="small" @click="editingPurpose = ''">取消</el-button>
                </template>
                <template v-else>
                  <span class="tag-name">{{ pp }}</span>
                  <div class="row gap4">
                    <el-button size="small" text @click="startRenamePurpose(pp)">重命名</el-button>
                    <el-button size="small" text type="danger" @click="removePurpose(pp)">删除</el-button>
                  </div>
                </template>
              </div>
            </template>
            <div v-else class="muted">暂无用途标签，点击上方添加</div>
          </template>

          <!-- 定投计划 -->
          <template v-else-if="sheet === 'sip'">
            <div class="st-note">
              打开应用时自动补记到期未记的定投期次：等确认净值公布后按真实净值入账，节假日顺延自动兼容；
              与理财通实际扣款对不上时，到交易记录里删掉或改金额即可。
            </div>

            <template v-if="!sipEditing && !sipBatching">
              <!-- 组合定投：组合是容器 + 总开关，成员各自有周期与金额 -->
              <div v-if="settings.sipCombos.length" class="combo-block">
                <div class="combo-block-title">组合定投</div>
                <div v-for="c in settings.sipCombos" :key="c.id" class="combo-card">
                  <div class="combo-head">
                    <div class="flex1" style="min-width: 0">
                      <div class="tag-name">
                        {{ c.name || '未命名组合' }}
                        <span class="muted" style="font-size: 11px">{{ comboMembersOf(c).length }} 个成员</span>
                        <span v-if="!c.enabled" class="muted" style="font-size: 11px">· 已停用</span>
                      </div>
                      <div class="muted" style="font-size: 12px; margin-top: 2px">
                        创建于 {{ c.created || '—' }}
                        <span v-if="comboMembersOf(c).length"> · {{ comboEnabledCount(c) }} 只参与补记</span>
                      </div>
                    </div>
                    <el-switch :model-value="c.enabled" @update:model-value="comboToggle(c)" />
                    <div class="row gap4">
                      <el-button size="small" text @click="comboToggleOpen(c)">{{ comboOpen === c.id ? '收起' : '管理' }}</el-button>
                      <el-button size="small" text @click="comboRename(c)">改名</el-button>
                      <el-button size="small" text type="danger" @click="comboDel(c)">删除</el-button>
                    </div>
                  </div>

                  <div v-if="comboOpen === c.id" class="combo-body">
                    <div v-if="comboMembersOf(c).length" class="combo-members">
                      <div v-for="m in comboMembersOf(c)" :key="m.id" class="combo-member">
                        <div class="flex1" style="min-width: 0">
                          <div class="tag-name" style="font-size: 13px">
                            {{ m.name || m.code }}
                            <span class="muted" style="font-size: 11px">{{ m.code }}</span>
                            <span v-if="m.enabled === false" class="muted" style="font-size: 11px">· 已停用</span>
                          </div>
                          <div class="muted" style="font-size: 12px; margin-top: 2px">
                            {{ sipFreqText(m) }} · ¥{{ m.amount }}{{ m.rate != null ? ` · 费率 ${m.rate}%` : '' }}
                            <span v-if="m.skipHolidays"> · 节假日顺延</span>
                            <span v-if="m.lastRun"> · 已记至 {{ m.lastRun }}</span>
                          </div>
                          <div v-if="c.enabled && m.enabled !== false" class="row gap4" style="margin-top: 6px">
                            <span v-if="sipPendingOf(m.id, c.id) > 0" class="badge">待记 {{ sipPendingOf(m.id, c.id) }} 期</span>
                            <span v-else class="badge g">已同步</span>
                          </div>
                        </div>
                        <el-switch :model-value="m.enabled !== false" @update:model-value="comboMemberToggle(c, m)" />
                        <div class="row gap4">
                          <el-button size="small" text @click="openSipQuick(m.id, c.id)">记本期</el-button>
                          <el-button size="small" text type="danger" @click="comboMemberRemove(c, m)">移出</el-button>
                        </div>
                      </div>
                    </div>
                    <div v-else class="muted" style="font-size: 13px">这个组合还没有成员</div>

                    <template v-if="comboAdding">
                      <div class="combo-add">
                        <!-- 批量模式：每只基金独立金额与费率，共用下方周期与扣款方式 -->
                        <div v-if="comboBatchRows.length" class="combo-batch">
                          <div class="combo-batch-tip">
                            共 {{ comboBatchRows.length }} 只基金，共用下面的周期与扣款方式，每只金额可不同。
                          </div>
                          <div v-for="r in comboBatchRows" :key="r.key" class="combo-batch-row">
                            <div class="flex1" style="min-width: 0">
                              <div class="tag-name" style="font-size: 13px">
                                {{ r.name || r.code }}
                                <span class="muted" style="font-size: 11px">{{ r.code }}</span>
                              </div>
                              <div class="row gap8" style="margin-top: 6px">
                                <el-input-number v-model="r.amount" :min="0" :precision="2" :controls="false" placeholder="每期金额" style="flex: 1" />
                                <el-input-number v-model="r.rate" :min="0" :max="5" :precision="3" :step="0.05" :controls="false" placeholder="费率默认" style="flex: 1" />
                              </div>
                            </div>
                            <el-button size="small" text type="danger" @click="removeComboBatchRow(r)">移除</el-button>
                          </div>
                        </div>
                        <!-- 单只模式：搜索 + 金额 + 费率 -->
                        <div v-else class="row gap8" style="margin-bottom: 12px">
                          <el-autocomplete
                            v-model="comboForm.name"
                            :fetch-suggestions="sipSearch"
                            :trigger-on-focus="false"
                            :debounce="400"
                            placeholder="搜基金名/代码，或直接输 6 位代码"
                            style="flex: 1"
                            @select="comboPick"
                            @update:model-value="onComboInput"
                          />
                          <el-input-number v-model="comboForm.amount" :min="0" :precision="2" :controls="false" placeholder="每期金额" style="flex: 0.9" />
                          <el-input-number v-model="comboForm.rate" :min="0" :max="5" :precision="3" :step="0.05" :controls="false" placeholder="费率默认" style="flex: 0.8" />
                        </div>
                        <div class="row gap8" style="margin-bottom: 10px">
                          <el-radio-group v-model="comboForm.freq" size="small">
                            <el-radio-button value="daily">每天</el-radio-button>
                            <el-radio-button value="weekly">每周</el-radio-button>
                            <el-radio-button value="monthly">每月</el-radio-button>
                          </el-radio-group>
                          <el-select v-if="comboForm.freq === 'weekly'" v-model="comboForm.weekday" style="width: 110px">
                            <el-option v-for="w in WEEKDAYS" :key="w.v" :label="w.label" :value="w.v" />
                          </el-select>
                          <el-input-number v-if="comboForm.freq === 'monthly'" v-model="comboForm.day" :min="1" :max="31" :controls="false" style="width: 90px" />
                          <span v-if="comboForm.freq === 'monthly'" class="muted" style="font-size: 12px">日（当月无此日则记在月末）</span>
                        </div>
                        <!-- 「当天生效」开关：决定该成员首期起算日（加入当天算不算第 1 期） -->
                        <div class="row between" style="margin-bottom: 12px; align-items: flex-start">
                          <div class="flex1">
                            <div style="font-size: 13px">是否当天生效</div>
                            <div class="muted" style="font-size: 12px; margin-top: 2px">
                              开启：加入当天算第 1 期；关闭：首期从下一个应投日开始
                            </div>
                            <div v-if="comboBatchRows.length" class="muted" style="font-size: 12px; margin-top: 2px">
                              对本次加入的全部成员统一生效
                            </div>
                          </div>
                          <el-switch v-model="comboForm.startFromToday" style="margin-top: 2px" />
                        </div>
                        <!-- 「跳过节假日」开关：应投日遇休市顺延到节后首个交易日；多期顺延到同一天会合并为一笔 -->
                        <div class="row between" style="margin-bottom: 12px; align-items: flex-start">
                          <div class="flex1">
                            <div style="font-size: 13px">跳过节假日（顺延到节后首个交易日）</div>
                            <div class="muted" style="font-size: 12px; margin-top: 2px">
                              开启：应投日遇周末或法定休市，顺延到节后第一个交易日；多期顺延到同一天会合并为一笔，总投入不变
                            </div>
                            <div v-if="comboBatchRows.length" class="muted" style="font-size: 12px; margin-top: 2px">
                              对本次加入的全部成员统一生效
                            </div>
                          </div>
                          <el-switch v-model="comboForm.skipHolidays" style="margin-top: 2px" />
                        </div>
                        <div class="row gap8" style="margin-bottom: 12px">
                          <span style="font-size: 13px; flex: 1">钱从银行卡 / 理财通出（不动券商现金）</span>
                          <el-switch v-model="comboForm.noCash" />
                        </div>
                        <div class="muted" style="font-size: 12px; margin-bottom: 10px">
                          费率留空跟随默认 {{ settings.fundFee.buy }}%；C 类基金（名字以 C 结尾）自动填 0。
                        </div>
                        <div class="row gap8" style="justify-content: flex-end">
                          <el-button size="small" @click="cancelComboAdding">取消</el-button>
                          <el-button size="small" @click="openComboPicker()">从已有基金选择</el-button>
                          <el-button
                            size="small"
                            type="primary"
                            :loading="comboSubmitting"
                            :disabled="comboSubmitting"
                            @click="comboBatchRows.length ? comboAddMembersBatch(c) : comboAddMember(c)"
                          >
                            {{ comboBatchRows.length ? '批量加入组合' : '加入组合' }}
                          </el-button>
                        </div>
                      </div>
                    </template>
                    <div v-else class="row gap8" style="margin-top: 10px">
                      <el-button size="small" @click="comboAdding = true; resetComboForm()">加成员</el-button>
                    </div>
                  </div>
                </div>
              </div>

              <div v-if="settings.sipPlans.length" class="sip-list">
                <div v-for="p in settings.sipPlans" :key="p.id" class="sip-row">
                  <div class="flex1" style="min-width: 0">
                    <div class="tag-name">
                      {{ p.name || p.code }}
                      <span class="muted" style="font-size: 11px">{{ p.code }}</span>
                      <span v-if="!p.enabled" class="muted" style="font-size: 11px">· 已停用</span>
                    </div>
                    <div class="muted" style="font-size: 12px; margin-top: 2px">
                      {{ sipFreqText(p) }} · ¥{{ p.amount }}{{ p.rate != null ? ` · 费率 ${p.rate}%` : '' }}
                      <span v-if="p.skipHolidays"> · 节假日顺延</span>
                      <span v-if="p.lastRun"> · 已记至 {{ p.lastRun }}</span>
                    </div>
                    <div v-if="p.enabled" class="row gap4" style="margin-top: 6px">
                      <span v-if="sipPendingOf(p.id, '') > 0" class="badge">待记 {{ sipPendingOf(p.id, '') }} 期</span>
                      <span v-else class="badge g">已同步</span>
                    </div>
                  </div>
                  <el-switch :model-value="p.enabled" @update:model-value="sipToggle(p)" />
                  <div class="row gap4">
                    <el-button size="small" text @click="openSipQuick(p.id, '')">记本期</el-button>
                    <el-button size="small" text @click="sipEdit(p)">编辑</el-button>
                    <el-button size="small" text type="danger" @click="sipDel(p)">删除</el-button>
                  </div>
                </div>
              </div>
              <div v-else class="muted">还没有定投计划，点下方按钮添加</div>
              <div class="row gap8" style="margin-top: 12px">
                <el-button type="primary" @click="sipAdd">添加定投计划</el-button>
                <el-button @click="sipBatching = true">批量添加</el-button>
                <el-button @click="comboCreate">新建组合</el-button>
                <el-button v-if="settings.sipPlans.length || settings.sipCombos.length" text @click="sipRecalc">重新核算</el-button>
              </div>

              <!-- 汇总卡：计划数 / 每月合计 / 已记期数 / 待记期数 -->
              <div v-if="sipSummary.count" class="sip-summary">
                <div class="flex1">
                  <div style="font-size: 12.5px; line-height: 1.6">
                    {{ sipSummary.count }} 个计划 · 每月合计 ¥{{ fmtMoney(sipSummary.months, 0) }}<br />
                    <span style="opacity: 0.8">已记 {{ sipSummary.recorded }} 期 · 待记 {{ sipSummary.pending }} 期</span>
                  </div>
                </div>
                <el-button size="small" :disabled="!sipSummary.pending" @click="showSipTodo = true">批量确认</el-button>
              </div>
            </template>

            <template v-else-if="sipBatching">
              <div class="muted" style="margin-top: 8px; font-size: 13px">一篮子基金共用下面的周期，每只金额单独填</div>
              <div class="row gap8" style="margin: 12px 0">
                <el-radio-group v-model="batch.freq" size="small">
                  <el-radio-button value="daily">每天</el-radio-button>
                  <el-radio-button value="weekly">每周</el-radio-button>
                  <el-radio-button value="monthly">每月</el-radio-button>
                </el-radio-group>
                <el-select v-if="batch.freq === 'weekly'" v-model="batch.weekday" style="width: 110px">
                  <el-option v-for="w in WEEKDAYS" :key="w.v" :label="w.label" :value="w.v" />
                </el-select>
                <el-input-number v-if="batch.freq === 'monthly'" v-model="batch.day" :min="1" :max="31" :controls="false" style="width: 90px" />
                <span v-if="batch.freq === 'monthly'" class="muted" style="font-size: 12px">日（当月无此日则记在月末）</span>
              </div>
              <!-- 批量面板的「当天生效」开关：对本次创建的全部计划统一生效 -->
              <div class="row between" style="margin-bottom: 12px; align-items: flex-start">
                <div class="flex1">
                  <div style="font-size: 13px">是否当天生效</div>
                  <div class="muted" style="font-size: 12px; margin-top: 2px">对本次创建的全部计划统一生效</div>
                </div>
                <el-switch v-model="batch.startFromToday" style="margin-top: 2px" />
              </div>
              <!-- 批量面板的「跳过节假日」开关：应投日遇休市顺延到节后首个交易日 -->
              <div class="row between" style="margin-bottom: 12px; align-items: flex-start">
                <div class="flex1">
                  <div style="font-size: 13px">跳过节假日（顺延到节后首个交易日）</div>
                  <div class="muted" style="font-size: 12px; margin-top: 2px">对本次创建的全部计划统一生效；多期顺延到同一天会合并为一笔，总投入不变</div>
                </div>
                <el-switch v-model="batch.skipHolidays" style="margin-top: 2px" />
              </div>
              <div class="row gap8" style="margin-bottom: 12px">
                <span style="font-size: 13px; flex: 1">钱从银行卡 / 理财通出（不动券商现金）</span>
                <el-switch v-model="batch.noCash" />
              </div>

              <div v-for="(r, i) in batchRows" :key="r.key" class="row gap8" style="margin-bottom: 8px">
                <el-autocomplete
                  v-model="r.name"
                  :fetch-suggestions="sipSearch"
                  :trigger-on-focus="false"
                  :debounce="400"
                  placeholder="搜基金名/代码"
                  style="flex: 1.4"
                  @select="(item) => batchPick(r, item)"
                  @update:model-value="(v) => onBatchInput(r, v)"
                />
                <el-input-number v-model="r.amount" :min="0" :precision="2" :controls="false" placeholder="金额" style="flex: 1" />
                <el-input-number v-model="r.rate" :min="0" :max="5" :precision="3" :step="0.05" :controls="false" placeholder="费率默认" style="flex: 0.8" />
                <el-button :icon="Delete" text type="danger" :disabled="batchRows.length <= 1" @click="removeBatchRow(i)" />
              </div>
              <div class="row gap8" style="margin-top: 8px">
                <el-button size="small" @click="addBatchRow">加一只</el-button>
                <el-button size="small" @click="applyBatchPaste">从记录粘贴</el-button>
              </div>
              <div class="muted" style="margin-top: 8px; font-size: 12px">
                费率留空跟随默认 {{ settings.fundFee.buy }}%；C 类基金（名字以 C 结尾）自动填 0。
              </div>
              <div class="muted" style="margin-top: 6px; font-size: 12px">
                开关默认开启（与现有行为一致）；关闭后仅把第一期顺延到下一个应投日，后续期次不受影响。已有老计划没有这个字段，按原逻辑执行，不受影响。
              </div>
              <div class="row gap8" style="margin-top: 12px; justify-content: flex-end">
                <el-button @click="sipBatching = false">取消</el-button>
                <el-button type="primary" @click="saveSipBatch">保存 {{ batchRows.filter((r) => /^\d{6}$/.test(r.code) && Number(r.amount) > 0).length }} 只</el-button>
              </div>
            </template>

            <template v-else>
              <div class="row gap8" style="margin: 12px 0">
                <el-autocomplete
                  v-model="sipForm.name"
                  :fetch-suggestions="sipSearch"
                  :trigger-on-focus="false"
                  :debounce="400"
                  placeholder="搜基金名/代码，或直接输 6 位代码"
                  style="flex: 1"
                  @select="sipPick"
                />
              </div>
              <div class="row gap8" style="margin-bottom: 12px">
                <div class="flex1">
                  <div class="muted" style="margin-bottom: 4px">每期金额</div>
                  <el-input-number v-model="sipForm.amount" :min="0" :precision="2" :controls="false" placeholder="金额" style="width: 100%" />
                </div>
                <div class="flex1">
                  <div class="muted" style="margin-bottom: 4px">申购费率（%，留空跟随默认 {{ settings.fundFee.buy }}%）</div>
                  <el-input-number v-model="sipForm.rate" :min="0" :max="5" :precision="3" :step="0.05" :controls="false" placeholder="默认" style="width: 100%" />
                </div>
              </div>
              <div class="row gap8" style="margin-bottom: 12px">
                <el-radio-group v-model="sipForm.freq" size="small">
                  <el-radio-button value="daily">每天</el-radio-button>
                  <el-radio-button value="monthly">每月</el-radio-button>
                  <el-radio-button value="weekly">每周</el-radio-button>
                </el-radio-group>
                <el-input-number v-if="sipForm.freq === 'monthly'" v-model="sipForm.day" :min="1" :max="31" :controls="false" style="width: 90px" />
                <el-select v-else-if="sipForm.freq === 'weekly'" v-model="sipForm.weekday" style="width: 110px">
                  <el-option v-for="w in WEEKDAYS" :key="w.v" :label="w.label" :value="w.v" />
                </el-select>
                <span v-if="sipForm.freq === 'monthly'" class="muted" style="font-size: 12px">日（当月无此日则记在月末）</span>
              </div>
              <!-- 「当天生效」开关：仅新建时显示。存下后不能改首期，所以编辑入口不暴露。 -->
              <div v-if="!sipForm.id" class="row between" style="margin-bottom: 12px; align-items: flex-start">
                <div class="flex1">
                  <div style="font-size: 13px">是否当天生效</div>
                  <div class="muted" style="font-size: 12px; margin-top: 2px">
                    开启：今天算第 1 期；关闭：首期从下一个应投日开始
                  </div>
                </div>
                <el-switch v-model="sipStartFromToday" style="margin-top: 2px" />
              </div>
              <div v-if="!sipForm.id" class="muted" style="margin: -6px 0 12px; font-size: 12px">
                该开关只影响第一期的起算日；计划存下后不能改首期，想改需删掉重建。
              </div>
              <!-- 「跳过节假日」开关：新建与编辑都可见（存下后允许随时改） -->
              <div class="row between" style="margin-bottom: 12px; align-items: flex-start">
                <div class="flex1">
                  <div style="font-size: 13px">跳过节假日（顺延到节后首个交易日）</div>
                  <div class="muted" style="font-size: 12px; margin-top: 2px">
                    开启：应投日遇周末或法定休市，顺延到节后第一个交易日；多期顺延到同一天会合并为一笔，总投入不变
                  </div>
                </div>
                <el-switch v-model="sipForm.skipHolidays" style="margin-top: 2px" />
              </div>
              <div class="row between" style="margin-bottom: 12px">
                <span style="font-size: 13px">钱从银行卡 / 理财通出（不动券商现金）</span>
                <el-switch v-model="sipForm.noCash" />
              </div>
              <div class="row gap8" style="justify-content: flex-end">
                <el-button @click="sipEditing = false">取消</el-button>
                <el-button type="primary" @click="sipSave">保存</el-button>
              </div>
            </template>
          </template>

          <!-- 数据说明 -->
          <template v-else-if="sheet === 'docs'">
            <div class="st-note">
              <b>行情来源</b>：A股/港股（腾讯实时行情）、美股与汇率（Yahoo Finance）。行情接口为免费公开接口，可能出现延迟或中断，请以实际成交为准。
            </div>
            <div class="st-note">
              <b>数据存储</b>：数据保存在本机浏览器（IndexedDB），并通过 GitHub 私有仓库多端自动同步，手机与电脑可共同使用同一份数据。
            </div>
            <div class="st-note">
              <b>报表与备份</b>：Excel / PDF 报表包含总览、持仓、交易流水、月度/年度盈亏与年度个股明细；备份为 SQLite 数据库（.db）文件，可用于本地存档或手动迁移。
            </div>
          </template>
        </div>
      </div>
    </el-drawer>

    <!-- 从「已有场外基金」选择：组合加成员的候选集（持有中 / 已清仓 / 定投中） -->
    <el-dialog
      v-model="comboPickerOpen"
      title="从已有基金选择"
      width="92%"
      :close-on-click-modal="false"
      @closed="closeComboPicker"
    >
      <div class="muted" style="font-size: 12px; margin-bottom: 10px">
        候选来自你的持仓、清仓记录和已有定投计划（仅场外基金）。选中的基金会填回「加成员」表单，不会直接写入。
        已在本组合内的基金会被拒绝；已有独立定投或在其他组合里的，确认后会改为归入本组合。
      </div>
      <el-select
        v-model="comboPickerSel"
        multiple
        filterable
        collapse-tags
        collapse-tags-tooltip
        placeholder="输入基金名或 6 位代码筛选，可多选"
        style="width: 100%"
      >
        <el-option-group v-for="g in comboFundGroups" :key="g.key" :label="g.label">
          <el-option
            v-for="o in g.items"
            :key="o.code"
            :label="`${o.name} ${o.code}`"
            :value="o.code"
            :disabled="o.disabled"
          >
            <div class="row between" style="gap: 12px">
              <span>{{ o.name }}<span class="muted" style="font-size: 11px"> {{ o.code }}</span></span>
              <span class="muted" style="font-size: 11px">
                <template v-if="o.disabled">场内基金，不可加定投</template>
                <template v-else-if="o.amount">建议 ¥{{ o.amount }}</template>
                <template v-else>无金额记录</template>
              </span>
            </div>
          </el-option>
        </el-option-group>
      </el-select>
      <div v-if="!comboFundGroups.some((g) => g.items.length)" class="muted" style="font-size: 13px; margin-top: 12px">
        还没有可选的场外基金记录，先买过场外基金或建过定投计划再来选。
      </div>
      <template #footer>
        <div class="row gap8" style="justify-content: flex-end">
          <el-button size="small" @click="closeComboPicker">取消</el-button>
          <el-button size="small" type="primary" @click="applyComboPicker">回填到加成员</el-button>
        </div>
      </template>
    </el-dialog>

    <!-- 手动记本期：待办清单批量确认 / 单只快速记录 -->
    <SipTodoDialog v-model="showSipTodo" @saved="onSipSaved" />
    <SipQuickRecord v-model="showSipQuick" :source="quickSource" @saved="onSipSaved" />
  </div>
</template>

<style scoped>
/* ===== 分组列表 ===== */
.group-title {
  font-size: 13px;
  color: var(--text-2);
  padding: 18px 16px 8px;
}

.group {
  background: var(--card);
  margin: 0 12px;
  border-radius: 14px;
  overflow: hidden;
  box-shadow: 0 1px 6px rgba(15, 23, 42, 0.05);
}

.srow {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 52px;
  padding: 0 14px;
  position: relative;
  cursor: pointer;
  text-decoration: none;
  color: inherit;
}

.srow + .srow::before {
  content: '';
  position: absolute;
  left: 48px;
  right: 0;
  top: 0;
  height: 1px;
  background: var(--border);
}

.srow:active {
  background: rgba(15, 23, 42, 0.03);
}

.srow .ico {
  flex: 0 0 20px;
  font-size: 19px;
  color: var(--primary);
}

.srow .row-title {
  flex: 1;
  min-width: 0;
  font-size: 15px;
}

.srow .row-value {
  font-size: 13px;
  color: #9aa3af;
  white-space: nowrap;
}
.srow .row-value.ok {
  color: var(--primary);
}
.srow .row-value.warn {
  color: #b45309;
}

.srow .chev {
  flex: 0 0 15px;
  font-size: 15px;
  color: #cbd2da;
}

.srow.danger {
  justify-content: center;
}
.srow.danger .row-title {
  flex: 0 0 auto;
  text-align: center;
  color: var(--up);
  font-weight: 500;
}

.spin {
  animation: st-spin 1s linear infinite;
}
@keyframes st-spin {
  to {
    transform: rotate(360deg);
  }
}

.group-note {
  font-size: 12px;
  color: var(--text-2);
  padding: 8px 16px 0;
  line-height: 1.7;
}

.warn-tip {
  margin: 10px 12px 0;
  padding: 10px 12px;
  border-radius: 10px;
  font-size: 12.5px;
  line-height: 1.6;
  color: #b45309;
  background: #fef3c7;
  border: 1px solid #fde68a;
}

/* ===== 抽屉内容 ===== */
.st-sheet {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.st-handle {
  width: 38px;
  height: 4px;
  border-radius: 2px;
  background: #e3e7ec;
  margin: 8px auto 10px;
  flex: 0 0 auto;
}
.st-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 18px 12px;
  flex: 0 0 auto;
}
.st-title {
  font-size: 16px;
  font-weight: 600;
}
.st-close {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: #f1f3f6;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #8a94a2;
  cursor: pointer;
}
.st-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 18px 20px;
}
.st-note {
  font-size: 12.5px;
  color: var(--text-2);
  line-height: 1.75;
}
.st-note + .st-note {
  margin-top: 10px;
}
.st-form {
  margin-top: 12px;
}
.switch-row {
  min-height: 44px;
  padding: 0;
}
.switch-row::before {
  display: none;
}
.st-btns {
  display: flex;
  gap: 8px;
  margin-top: 14px;
}
.st-btns .el-button {
  flex: 1;
}
.st-btns :deep(.el-button + .el-button) {
  margin-left: 0;
}
.st-status {
  margin-top: 12px;
  font-size: 12px;
  color: var(--text-2);
  line-height: 1.8;
}
.warn-text {
  color: #b45309;
}
.st-guide {
  margin-top: 8px;
  border: none;
}
.st-opts {
  margin-top: 8px;
}
.st-opt {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 48px;
  font-size: 14.5px;
  border-bottom: 1px solid var(--border);
  cursor: pointer;
}
.st-opt:last-child {
  border-bottom: none;
}
.st-check {
  color: var(--primary);
  font-size: 18px;
}

.guide {
  padding-left: 18px;
  margin: 6px 0;
  line-height: 1.9;
  font-size: 13px;
}
.guide code {
  background: #f1f5f9;
  padding: 1px 6px;
  border-radius: 4px;
}
.tag-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 2px;
  border-bottom: 1px solid var(--border);
}
.tag-row:last-child {
  border-bottom: none;
}
.sip-list {
  margin-top: 8px;
}
.sip-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 2px;
  border-bottom: 1px solid var(--border);
}
.sip-row:last-child {
  border-bottom: none;
}

/* 手动记本期：待记期数徽章 + 底部汇总卡 */
.badge {
  display: inline-block;
  font-size: 11px;
  line-height: 1.6;
  padding: 1px 7px;
  border-radius: 20px;
  font-weight: 600;
  background: var(--warn-soft, #fef6e7);
  color: #b45309;
}
.badge.g {
  background: var(--primary-soft, #e8f6f1);
  color: var(--primary-dark, #0b7a5e);
}
.sip-summary {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 12px;
  padding: 12px 14px;
  border-radius: 12px;
  background: var(--primary-soft, #e8f6f1);
  color: var(--primary-dark, #0b7a5e);
}

/* 组合定投 */
.combo-block {
  margin-top: 8px;
}
.combo-block-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-2, #666);
  padding: 8px 2px 2px;
}
.combo-card {
  border: 1px solid var(--border);
  border-radius: 10px;
  margin-bottom: 10px;
  overflow: hidden;
}
.combo-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px;
}
.combo-body {
  padding: 0 10px 10px;
  border-top: 1px dashed var(--border);
}
.combo-members {
  padding-top: 4px;
}
.combo-member {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 0;
  border-bottom: 1px solid var(--border);
}
.combo-member:last-child {
  border-bottom: none;
}
.combo-add {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px dashed var(--border);
}
/* 批量加成员：每只一行独立金额与费率 */
.combo-batch {
  margin-bottom: 12px;
}
.combo-batch-tip {
  font-size: 12px;
  color: var(--text-2, #666);
  margin-bottom: 6px;
}
.combo-batch-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 0;
  border-bottom: 1px solid var(--border);
}
.combo-batch-row:last-child {
  border-bottom: none;
}

.tag-name {
  font-size: 14px;
}
.gap4 {
  gap: 4px;
}
</style>

<style>
/* 底部抽屉挂载到 body：需全局样式；宽度收在 520px 手机列内居中 */
.el-drawer.st-drawer {
  width: min(100%, 520px) !important;
  left: 0 !important;
  right: 0 !important;
  margin: 0 auto;
}
.st-drawer .el-drawer__body {
  padding: 0;
  overflow: hidden;
}
</style>
