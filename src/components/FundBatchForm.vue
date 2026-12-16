<script setup>
import { reactive, ref, computed } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import dayjs from 'dayjs'
import { Delete, Search } from '@element-plus/icons-vue'
import { usePortfolioStore } from '../stores/portfolio'
import { useSettingsStore } from '../stores/settings'
import { searchFunds, fetchFundInfo, resolveConfirmNav, subscribeSplit } from '../services/fund'
import { fmtNum, fmtMoney } from '../utils/format'
import { DEFAULT_BROKER } from '../constants'

const emit = defineEmits(['saved'])
const portfolio = usePortfolioStore()
const settings = useSettingsStore()

const submitting = ref(false)
const form = reactive({
  date: dayjs().format('YYYY-MM-DD'),
  feeRate: settings.fundFee.buy, // 申购费率（百分数，0.15 = 0.15%）
  broker: portfolio.defaultBroker || DEFAULT_BROKER,
  purpose: '',
  // 关联扣款账户：打开 = 申购款从该券商账户现金扣除；关闭 = 钱从银行卡/理财通出，不动券商现金
  chargeCash: false
})

// 用途整批共用（一次批量申购通常是一个决策），可新建
function syncPurposes(v) {
  if (v && !settings.purposes.includes(v)) settings.savePurposes([...settings.purposes, v])
}

// 多行批量：一次申购一篮子基金。rate 留空 = 跟随批量的申购费率
let rowKey = 0

// 建档复用：打开表单自动带入已持有的场外基金（首次申购后建档，之后只需填金额）
const heldFunds = []
const seenCodes = new Set()
for (const p of portfolio.positions) {
  if (p.market !== 'O' || seenCodes.has(p.code)) continue
  seenCodes.add(p.code)
  heldFunds.push({
    key: ++rowKey,
    code: p.code,
    name: p.name || '',
    amount: null,
    // C 类基金无申购费：名字以 C 结尾自动填 0
    rate: /C\s*$/.test(String(p.name || '')) ? 0 : null
  })
}
// 叠加上次提交的组合：金额直接预填（定投场景打开即确认）；费率留空过的不覆盖
for (const h of heldFunds) {
  const m = (settings.lastFundBatch || []).find((x) => x.code === h.code)
  if (m) {
    h.amount = m.amount
    if (m.rate != null) h.rate = m.rate
    h.name = m.name || h.name
  }
}
// 上次买过但当前无持仓的基金（已清仓又在定投 / 刚赎回想继续买）同样带出
for (const m of settings.lastFundBatch || []) {
  if (seenCodes.has(m.code)) continue
  seenCodes.add(m.code)
  heldFunds.push({ key: ++rowKey, code: m.code, name: m.name || '', amount: m.amount, rate: m.rate })
}
const rows = ref(heldFunds.length ? heldFunds : [{ key: ++rowKey, code: '', name: '', amount: null, rate: null }])

function addRow() {
  rows.value.push({ key: ++rowKey, code: '', name: '', amount: null, rate: null })
}
function removeRow(i) {
  if (rows.value.length <= 1) return
  rows.value.splice(i, 1)
}

// ===== 基金搜索（名称/代码/拼音），选中后带出名称 =====
const searchCache = ref({})
async function querySearch(kw, cb) {
  const k = String(kw || '').trim()
  if (!k) return cb([])
  if (searchCache.value[k]) return cb(searchCache.value[k])
  const list = await searchFunds(k)
  const mapped = list.map((f) => ({ value: `${f.name}（${f.code}）`, code: f.code, name: f.name, ftype: f.ftype }))
  searchCache.value = { ...searchCache.value, [k]: mapped }
  cb(mapped)
}
function pickFund(row, item) {
  row.code = item.code
  row.name = item.name
  // C 类基金无申购费（销售服务费已在净值里扣）：名字以 C 结尾自动填 0，可手改
  if (/C\s*$/.test(String(item.name || '')) && row.rate == null) row.rate = 0
}
// 直接输入 6 位代码（不从下拉选）：识别出代码立即落码，名称稍后由净值接口补
function onRowInput(row, v) {
  const m = String(v || '').match(/\d{6}/)
  if (m) {
    row.code = m[0]
    resolveNames()
  } else if (!v) {
    row.code = ''
    row.name = ''
  }
}

// ===== 整段粘贴解析：「代码 金额」每行一条，分隔符兼容空格/逗号/Tab =====
const pasteOpen = ref(false)
const pasteText = ref('')
function applyPaste() {
  const parsed = []
  for (const line of pasteText.value.split('\n')) {
    const m = line.match(/(\d{6})\D+(\d+(?:\.\d+)?)/)
    if (m) parsed.push({ code: m[1], amount: Number(m[2]) })
  }
  if (!parsed.length) return ElMessage.warning('没有解析出「6位代码 + 金额」，请检查格式')
  // 保留所有已落码的行（含预填但还没填金额的持仓基金），粘贴命中则直接填金额
  const base = rows.value.filter((r) => /^\d{6}$/.test(r.code))
  const list = [...base]
  for (const p of parsed) {
    const dup = list.find((r) => r.code === p.code)
    if (dup) dup.amount = p.amount
    else list.push({ key: ++rowKey, code: p.code, name: '', amount: p.amount })
  }
  rows.value = list
  pasteOpen.value = false
  pasteText.value = ''
  resolveNames()
  ElMessage.success(`已解析 ${parsed.length} 条，请核对金额与基金`)
}

// 给只有代码没有名称的行批量补名称（净值接口顺带返回基金名）
async function resolveNames() {
  const need = [...new Set(rows.value.filter((r) => r.code && !r.name).map((r) => r.code))]
  if (!need.length) return
  const infos = await fetchFundInfo(need)
  for (const r of rows.value) {
    if (!r.name && infos[r.code]) {
      r.name = infos[r.code].name
      // C 类基金无申购费：识别到名字以 C 结尾自动填 0
      if (/C\s*$/.test(r.name) && r.rate == null) r.rate = 0
    }
  }
}

const validRows = computed(() => rows.value.filter((r) => /^\d{6}$/.test(r.code) && Number(r.amount) > 0))
const totalAmount = computed(() => validRows.value.reduce((s, r) => s + (Number(r.amount) || 0), 0))
const brokerBalance = computed(() => (portfolio.totals.brokerCash || {})[form.broker] || 0)

async function submit() {
  if (!form.date) return ElMessage.warning('请选择申购日期')
  if (!validRows.value.length) return ElMessage.warning('请至少填一行「基金代码 + 申购金额」')
  const duplicate = validRows.value.find((r, i) => validRows.value.findIndex((x) => x.code === r.code) !== i)
  if (duplicate) return ElMessage.warning(`基金 ${duplicate.code} 出现了多行，请合并金额后重试`)
  const summary = validRows.value
    .map((r) => `${r.name || r.code} ¥${fmtNum(r.amount, 2)}`)
    .join('、')
  try {
    await ElMessageBox.confirm(
      `${form.date} 申购 ${validRows.value.length} 只基金，合计 ¥${fmtNum(totalAmount.value, 2)}：${summary}`,
      '确认批量申购',
      { confirmButtonText: '确认', type: 'info' }
    )
  } catch {
    return
  }
  submitting.value = true
  try {
    await settings.saveFundFee({ buy: Number(form.feeRate) || 0 })
    const pendingRows = []
    let ok = 0
    const errors = []
    for (const r of validRows.value) {
      try {
        const c = await resolveConfirmNav(r.code, form.date)
        pendingRows.push({ row: r, nav: c.nav, navDate: c.date, pending: c.pending })
      } catch (e) {
        errors.push(`${r.name || r.code}：${e.message}`)
      }
    }
    for (const p of pendingRows) {
      // 行级费率留空则跟随批量默认费率（C 类基金自动填了 0）
      const { shares, fee } = subscribeSplit(p.row.amount, p.row.rate ?? form.feeRate, p.nav)
      await portfolio.addTrade({
        date: form.date,
        market: 'O',
        code: p.row.code,
        name: p.row.name || p.row.code,
        type: 'buy',
        shares,
        price: p.nav,
        fee,
        tax: 0,
        amount: 0,
        // 申购按金额录入：存下用户输入的金额，编辑时可原样回填
        pay_amount: Math.round((Number(p.row.amount) || 0) * 100) / 100,
        no_cash: form.chargeCash ? 0 : 1,
        note: p.pending ? `申购确认中：暂按 ${p.navDate} 净值 ${p.nav} 估算，请确认后核对份额` : '',
        // 净值未公布：标记待核对，等净值公布后由 reconcilePendingNavs 按确认净值重算份额与费用
        nav_pending: p.pending ? 1 : 0,
        // 费率快照（写入当时的申购费率），避免日后改费率把历史记录改写
        nav_rate: p.pending ? Number(p.row.rate ?? form.feeRate) || 0 : 0,
        nav_pending_date: p.pending ? form.date : '',
        tag: [],
        purpose: form.purpose || '',
        broker: form.broker || portfolio.defaultBroker || DEFAULT_BROKER
      })
      ok++
    }
    if (ok) ElMessage.success(`已记录 ${ok} 笔申购`)
    if (errors.length) ElMessage.warning(`有 ${errors.length} 只未能记录：${errors.join('；')}`)
    if (ok) {
      // 记住本次组合：下次打开预填金额（定投场景打开即确认）
      await settings.saveLastFundBatch(validRows.value.map((r) => ({ code: r.code, name: r.name || '', amount: r.amount, rate: r.rate ?? null })))
      emit('saved')
      rows.value = [{ key: ++rowKey, code: '', name: '', amount: null }]
    }
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <div>
    <div class="init-tip">
      按行业通行的<b>未知价法</b>记账：填「申购日期 + 金额」，确认净值自动从历史净值里取
      （15 点前申购按当日净值；当日净值未公布时先按最新净值暂估，标记「确认中」）。
      份额按外扣法折算（实付 ÷ (1+申购费率) ÷ 净值），全部可事后在交易记录中修正。
      申购费率一折常见 0.15%，提交后会记住；<b>C 类基金无申购费</b>（销售服务费已含在净值里），名字以 C 结尾会自动填 0。
      混合批次可在每行末尾单独改费率，留空则跟随顶部的默认费率。
      已持有的基金会自动带入，下次申购直接填金额；要买新基金点「加一只」。
      适合理财通 / 支付宝 / 天天基金的一篮子批量买入。
    </div>

    <el-form label-position="top" size="large">
      <div class="row gap8">
        <el-form-item label="申购日期" class="flex1">
          <el-date-picker v-model="form.date" type="date" value-format="YYYY-MM-DD" placeholder="申请日" style="width: 100%" :editable="false" />
        </el-form-item>
        <el-form-item label="申购费率（%）" class="flex1">
          <el-input-number v-model="form.feeRate" :min="0" :max="5" :precision="3" :step="0.05" :controls="false" style="width: 100%" />
        </el-form-item>
      </div>

      <div class="rows-box">
        <div v-for="(r, i) in rows" :key="r.key" class="row gap8 fund-row">
          <el-autocomplete
            v-model="r.name"
            :fetch-suggestions="querySearch"
            placeholder="搜基金名/代码，如：纳指"
            :trigger-on-focus="false"
            :debounce="400"
            style="flex: 1.4"
            @select="(item) => pickFund(r, item)"
            @input="(v) => onRowInput(r, v)"
          >
            <template #default="{ item }">
              <div class="fund-opt">
                <span>{{ item.value }}</span>
                <span class="muted" style="font-size: 11px">{{ item.ftype }}</span>
              </div>
            </template>
          </el-autocomplete>
          <el-input-number v-model="r.amount" :min="0" :precision="2" :controls="false" placeholder="金额" style="flex: 1" />
          <el-input-number
            v-model="r.rate"
            :min="0"
            :max="5"
            :precision="3"
            :step="0.05"
            :controls="false"
            :placeholder="String(form.feeRate)"
            style="flex: 0.7"
          />
          <el-button :icon="Delete" text type="danger" :disabled="rows.length <= 1" @click="removeRow(i)" />
        </div>
        <div class="row gap8" style="margin-top: 8px">
          <el-button size="small" :icon="Search" @click="addRow">加一只</el-button>
          <el-button size="small" @click="pasteOpen = !pasteOpen">从记录粘贴</el-button>
        </div>
        <div v-if="pasteOpen" style="margin-top: 8px">
          <el-input
            v-model="pasteText"
            type="textarea"
            :rows="5"
            placeholder="每行一条：6位代码 + 金额，如&#10;161725 1000&#10;270044, 500.5"
          />
          <el-button size="small" type="primary" plain style="margin-top: 6px" @click="applyPaste">解析并填入</el-button>
        </div>
      </div>

      <el-form-item label="用途" style="margin-top: 16px">
        <el-select
          v-model="form.purpose"
          filterable
          allow-create
          clearable
          default-first-option
          :reserve-keyword="false"
          placeholder="未设置"
          style="width: 100%"
          @change="syncPurposes"
        >
          <el-option v-for="pp in settings.purposes" :key="pp" :label="pp" :value="pp" />
        </el-select>
        <div class="muted" style="margin-top: 4px">本批基金共用一个用途，如长期持有 / 定投 / 养老</div>
      </el-form-item>

      <el-form-item label="资金账户">
        <div class="row gap8" style="width: 100%">
          <el-select v-model="form.broker" style="flex: 1" :disabled="!form.chargeCash">
            <el-option v-for="b in portfolio.brokers" :key="b" :label="b" :value="b" />
          </el-select>
          <el-switch v-model="form.chargeCash" />
        </div>
        <div class="muted" style="margin-top: 4px">
          <template v-if="form.chargeCash">
            合计 ¥{{ fmtNum(totalAmount, 2) }} 将从「{{ form.broker }}」扣除（当前可用 {{ fmtMoney(brokerBalance, 2) }}）
          </template>
          <template v-else>
            钱从银行卡 / 理财通等外部账户出，不动券商现金 —— 记账后净资产会偏高{{ totalAmount ? ' ' + fmtNum(totalAmount, 2) + ' 元' : '' }}；如需口径一致，请先给账户入金再打开扣款
          </template>
        </div>
      </el-form-item>

      <div v-if="totalAmount > 0" class="amount-preview num">
        本批合计：<b>¥{{ fmtNum(totalAmount, 2) }}</b>
      </div>
    </el-form>

    <el-button type="primary" class="submit-btn" :loading="submitting" @click="submit">
      确认申购
    </el-button>
  </div>
</template>

<style scoped>
.init-tip {
  background: #fff7ed;
  border-radius: 8px;
  padding: 10px 12px;
  font-size: 13px;
  line-height: 1.7;
  color: #7c4a03;
  margin-bottom: 16px;
}
.rows-box {
  background: var(--bg);
  border-radius: 8px;
  padding: 10px;
}
.fund-row {
  margin-bottom: 8px;
}
.fund-opt {
  display: flex;
  justify-content: space-between;
  gap: 8px;
}
.amount-preview {
  background: #f0fdf9;
  border-radius: 8px;
  padding: 10px 12px;
  margin-bottom: 8px;
  font-size: 14px;
}
.amount-preview b {
  color: var(--primary);
  font-size: 16px;
}
.submit-btn {
  width: 100%;
  margin-top: 8px;
}
</style>
