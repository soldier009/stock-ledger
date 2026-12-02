<script setup>
import { reactive, ref, computed, watch, nextTick } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import dayjs from 'dayjs'
import { usePortfolioStore } from '../stores/portfolio'
import { useSettingsStore } from '../stores/settings'
import { lookupQuote } from '../services/quotes'
import { fmtNum, parseTags, marketLabel, assetClass } from '../utils/format'
import { calcBrokerFee } from '../utils/fee'
import { debounce } from '../utils/debounce'
import { DEFAULT_BROKER } from '../constants'

const visible = defineModel({ type: Boolean, default: false })
const props = defineProps({
  // 编辑模式：传入要修改的交易记录
  trade: { type: Object, default: null },
  // 预填：传入 { market, code, name, tag, broker } 用于详情页快速记一笔
  preset: { type: Object, default: null }
})

const defaultBroker = () => portfolio.defaultBroker || DEFAULT_BROKER
const portfolio = usePortfolioStore()
const settings = useSettingsStore()
const submitting = ref(false)
// 从证券详情页进入的新增记账：证券身份（市场/代码/名称/券商/标签）由 preset 锁定，无需也不可修改
const locked = computed(() => !props.trade && !!props.preset)
const title = ref('记一笔')
const lookupError = ref('')
const tagSelect = ref(null)
// 费用两个字段的「自动值」标记：手改过就不再覆盖（券商还有过户费/平台费等，以手填为准）。
// 旧写法按「字段为 0 才填」判断，导致先填数量带出税、再改数量时税额不再更新
const feeTouched = ref(false)
const taxTouched = ref(false)

const form = reactive({
  type: 'div',
  market: 'A',
  code: '',
  name: '',
  date: dayjs().format('YYYY-MM-DD'),
  shares: null,
  price: null,
  fee: 0,
  tax: 0,
  amount: null,
  note: '',
  tag: [],
  purpose: '',
  broker: ''
})
/**
 * 这笔交易的资金是否真的与券商现金账户联动。
 * 买入类关掉：持仓与成本照记，但那个券商的现金不动 —— 净资产会偏高，
 * 适合「钱不从记录账户出」的情况（典型：中签冻结资金或从别处付款）。
 * 卖出关掉：卖出照记，但到账金额不进任何券商现金 —— 净资产会偏低，
 * 适合「卖出所得不进这个账户」的情况（如场外变现、帮别人挂单）。
 */
const chargeCash = ref(true)
const isBuyLikeType = computed(() => form.type === 'buy' || form.type === 'rights' || form.type === 'win')

watch(visible, (v) => {
  if (!v) return
  lookupError.value = ''
  if (props.trade) {
    // 编辑模式
    title.value = '编辑交易'
    const t = props.trade
    const st = portfolio.stocks.find((s) => s.market === t.market && s.code === t.code)
    Object.assign(form, {
      // 建仓记录只能是买入（下同端口径由 store 兜底拦截）
      type: t.origin === 'initial' ? 'buy' : t.type,
      market: t.market,
      code: t.code,
      name: st?.name || t.name || '',
      date: t.date,
      shares: t.shares || null,
      price: t.price || null,
      fee: t.fee || 0,
      tax: t.tax || 0,
      amount: t.amount || null,
      note: t.note || '',
      tag: st ? parseTags(st.tag) : [],
      purpose: st ? st.purpose || '' : '',
      broker: t.broker || (st && st.broker) || defaultBroker()
    })
    chargeCash.value = !t.no_cash
    // 编辑已有记录：费用都是当时实付的，保留原值，不参与自动估算
    feeTouched.value = true
    taxTouched.value = true
  } else {
    title.value = '记一笔'
    // 新增一定回到「扣款」。不重置的话，编辑过一笔 no_cash=1 的记录之后再记新交易，
    // 开关会残留在「不扣款」上，让人不知不觉记出错账
    chargeCash.value = true
    // 新记录恢复自动估算
    feeTouched.value = false
    taxTouched.value = false
    if (props.preset) {
      Object.assign(form, {
        type: 'div',
        market: props.preset.market || 'A',
        code: props.preset.code || '',
        name: props.preset.name || '',
        date: dayjs().format('YYYY-MM-DD'),
        shares: null,
        price: null,
        fee: 0,
        tax: 0,
        amount: null,
        note: '',
        tag: Array.isArray(props.preset.tag) ? [...props.preset.tag] : [],
        purpose: props.preset.purpose || '',
        broker: props.preset.broker || defaultBroker()
      })
    } else {
      reset()
    }
  }
})

// 新建券商：保存到券商列表后自动选中
async function openAddBroker() {
  try {
    const { value } = await ElMessageBox.prompt('请输入券商名称（如：华泰证券、东方财富）', '新建券商', {
      confirmButtonText: '创建',
      cancelButtonText: '取消',
      inputPattern: /\S+/,
      inputErrorMessage: '名称不能为空'
    })
    const name = String(value || '').trim()
    if (!name) return
    if (portfolio.brokers.includes(name)) return ElMessage.warning('券商已存在')
    await portfolio.addBroker(name)
    form.broker = name
    ElMessage.success(`已创建券商「${name}」`)
  } catch {
    /* 取消 */
  }
}

// 资产类别标签为单选：底层仍按数组存储（兼容历史数据），这里做单值桥接
const tagValue = computed({
  get: () => (Array.isArray(form.tag) && form.tag.length ? form.tag[0] : ''),
  set: (v) => {
    form.tag = v ? [v] : []
  }
})

// 选择下拉中新建的标签时，立即并入标签组（无需等待表单提交）
function syncTags(v) {
  if (v && !settings.tags.includes(v)) settings.saveTags([...settings.tags, v])
  // 选中后自动收起下拉，避免面板一直展开
  nextTick(() => tagSelect.value?.blur?.())
}

// 用途标签同样是单选，新建的值并入用途标签组
function syncPurposes(v) {
  if (v && !settings.purposes.includes(v)) settings.savePurposes([...settings.purposes, v])
}

// 类型标签随市场变化：场外基金的买入/卖出叫「申购/赎回」
const typeOptions = computed(() => {
  const o = form.market === 'O'
  return [
    { label: o ? '申购' : '买入', value: 'buy' },
    { label: o ? '赎回' : '卖出', value: 'sell' },
    { label: '分红', value: 'div' },
    { label: '送股', value: 'gift' },
    { label: '配股', value: 'rights' },
    // 中签：与买入同口径（按发行价扣款、计成本），但单独留一个类型以便区分打新收益
    { label: '中签', value: 'win' }
  ]
})

// 新增时只提供分红 / 送股 / 配股：买入 / 卖出已改到股票详情页的「快捷交易」，
// 建仓走「新增资产 › 股票」，避免同一个动作有两个入口、口径分散；
// 编辑时不限制——所有类型都能改，由用户自己负责口径
const baseTypeOptions = computed(() => typeOptions.value.filter((o) => o.value !== 'buy' && o.value !== 'sell'))

// 「新建仓」补录的记录恒定是买入：它天然绑定了一笔自动入金作为资金来源，
// 改成卖出/分红会让这笔入金失去对应含义（成本、本金口径都会错），故禁止改类型
const lockType = computed(() => !!props.trade && props.trade.origin === 'initial')
const shownTypeOptions = computed(() =>
  lockType.value ? typeOptions.value.filter((o) => o.value === 'buy') : props.trade ? typeOptions.value : baseTypeOptions.value
)

watch(
  () => form.type,
  (t) => {
    if (t !== 'div') form.amount = null
    if (t === 'div' || t === 'gift') form.price = null
    if (t === 'div') {
      form.shares = null
      form.fee = 0
      form.tax = 0
    }
    if (t === 'gift') {
      form.price = null
      form.fee = 0
      form.tax = 0
    }
  }
)

const computedAmount = computed(() => {
  if (form.type === 'div') return form.amount
  if (form.type === 'gift') return null
  const q = Number(form.shares) || 0
  const p = Number(form.price) || 0
  const fee = Number(form.fee) || 0
  const tax = Number(form.tax) || 0
  if (form.type === 'sell') return q * p - fee - tax
  return q * p + fee + tax
})

// 这笔交易的资产类别：人工标注优先，未标注按代码推断 —— 用来选券商的费率档位
const assetClassOf = computed(() => {
  const st = portfolio.stocks.find((s) => s.market === form.market && s.code === form.code)
  return assetClass(form.market, form.code, st ? st.asset_type : '')
})

// 费用两个字段的「自动值」规则见 feeTouched / taxTouched（声明在文件上方）
// 手续费：按所属券商的佣金档位估算（股票/基金/可转债各一档，未命中落兜底档），买卖都算
function suggestFee() {
  if (feeTouched.value) return
  // 场外基金不走券商佣金：申购费按费率在申购表单/批量页里算，这里保持 0
  if (form.market === 'O') return
  const q = Number(form.shares) || 0
  const p = Number(form.price) || 0
  const amt = q > 0 && p > 0 ? q * p : 0
  const next = calcBrokerFee(amt, (portfolio.brokerFee || {})[form.broker], assetClassOf.value)
  if (Number(form.fee) !== next) form.fee = next
}

// 税费：A股卖出按全局印花税率带出（可转债免印花税，不带）；其余情况自动值归零，
// 避免切换类型后残留
function suggestTax() {
  if (taxTouched.value) return
  const q = Number(form.shares) || 0
  const p = Number(form.price) || 0
  const next =
    form.type === 'sell' && form.market === 'A' && assetClassOf.value !== 'bond' && q > 0 && p > 0
      ? Math.round(q * p * (settings.stampTaxRate || 0.0005) * 100) / 100
      : 0
  if (Number(form.tax) !== next) form.tax = next
}

watch(() => [form.type, form.market, form.shares, form.price, form.broker, assetClassOf.value], () => {
  suggestFee()
  suggestTax()
})

// A股没有碎股：数量输入精度按市场切换（港股/美股 3 位；场外基金份额 2 位）
const sharePrecision = computed(() => (form.market === 'A' ? 0 : form.market === 'O' ? 2 : 3))

// silent=true 用于自动补全：不弹「代码无效/网络异常」，避免用户刚敲几个字符就报错
async function lookup(silent = false) {
  const code = String(form.code || '').trim()
  if (!code) return
  lookupError.value = ''
  // 该股票已有主数据时，自动带出名称与所属券商
  const st = portfolio.stocks.find((s) => s.market === form.market && s.code === code)
  if (st) {
    if (!form.name) form.name = st.name || ''
    if (st.broker) form.broker = st.broker
  }
  try {
    const q = await lookupQuote(form.market, code)
    if (q) {
      if (!form.name) form.name = q.name
      // 中签的「价格」是发行价（可转债为面值 100），不能用当前市价自动填
      if (
        form.type !== 'div' &&
        form.type !== 'gift' &&
        form.type !== 'win' &&
        (!form.price || Number(form.price) === 0)
      ) {
        form.price = q.price
      }
    } else if (!st && !silent) {
      // 行情源无此代码且本地也没有该证券主数据 → 判定为代码无效
      lookupError.value = `未查询到代码「${code}」对应的证券，请检查代码或所选市场是否正确`
    }
  } catch {
    // 网络异常：仅当本地也无此证券时才提示
    if (!st && !silent) lookupError.value = '网络异常，行情获取失败，请稍后重试'
  }
}

// 输入代码或切换市场后自动带出名称与现价（防抖，避免逐字符请求）
const autoLookup = debounce(() => lookup(true), 600)
watch(
  () => [form.market, String(form.code || '').trim()],
  () => {
    // 编辑已有交易时沿用原成交价，不自动带出现价
    if (!visible.value || props.trade) return
    autoLookup()
  }
)

// 打开表单时标的已确定（如从证券详情页「记一笔」带入），立即取一次现价填进价格栏
watch(visible, (v) => {
  if (!v || props.trade) return
  if (String(form.code || '').trim()) lookup(true)
})

async function submit() {
  if (!form.date) return ElMessage.warning('请选择日期')
  const code = String(form.code || '').trim()
  if (!code) return ElMessage.warning('请输入股票代码')
  const t = form.type
  if (t === 'div') {
    if (!form.amount || Number(form.amount) <= 0) return ElMessage.warning('请输入分红金额')
  } else if (t === 'gift') {
    if (!form.shares || Number(form.shares) <= 0) return ElMessage.warning('请输入送股数量')
  } else {
    if (!form.shares || Number(form.shares) <= 0) return ElMessage.warning('请输入数量')
    if (!form.price || Number(form.price) <= 0)
      return ElMessage.warning(t === 'win' ? '请输入发行价（可转债填面值 100）' : '请输入价格')
  }
  submitting.value = true
  try {
    const payload = {
      date: form.date,
      market: form.market,
      code,
      name: form.name.trim(),
      type: t,
      shares: t === 'div' ? 0 : Number(form.shares) || 0,
      price: t === 'div' || t === 'gift' ? 0 : Number(form.price) || 0,
      fee: Number(form.fee) || 0,
      tax: Number(form.tax) || 0,
      amount: t === 'div' ? Number(form.amount) || 0 : 0,
      note: form.note.trim(),
      no_cash: chargeCash.value ? 0 : 1,
      tag: Array.isArray(form.tag) ? [...form.tag] : [],
      purpose: form.purpose || '',
      broker: form.broker || defaultBroker()
    }
    if (props.trade) {
      await portfolio.updateTrade(props.trade.id, payload)
      ElMessage.success('已保存')
    } else {
      await portfolio.addTrade(payload)
      ElMessage.success('记录成功')
    }
    // 新标签并入标签组，便于下次选择
    if (payload.tag.length) {
      settings.saveTags([...settings.tags, ...payload.tag])
    }
    visible.value = false
    reset()
  } finally {
    submitting.value = false
  }
}

function reset() {
  lookupError.value = ''
  chargeCash.value = true
  Object.assign(form, {
    type: 'div',
    market: 'A',
    code: '',
    name: '',
    date: dayjs().format('YYYY-MM-DD'),
    shares: null,
    price: null,
    fee: 0,
    tax: 0,
    amount: null,
    note: '',
    tag: [],
    purpose: '',
    broker: defaultBroker()
  })
}
</script>

<template>
  <el-dialog v-model="visible" :title="title" width="92%" :show-close="false">
    <el-form label-position="top" size="large">
      <el-form-item label="交易类型">
        <el-radio-group v-model="form.type" class="type-group">
          <el-radio-button v-for="o in shownTypeOptions" :key="o.value" :value="o.value">{{ o.label }}</el-radio-button>
        </el-radio-group>
        <div v-if="lockType" class="muted" style="margin-top: 4px">
          建仓记录固定为买入（可在下方改数量/价格/日期，自动入金会同步）。如需换成其他类型，请先删除该建仓记录，再另行记账
        </div>
        <div v-else-if="!props.trade" class="muted" style="margin-top: 4px">
          仅记录分红 / 送股 / 配股；买入与卖出请在股票详情页的「快捷交易」中操作（新建仓走「＋ 新增资产」）
        </div>
      </el-form-item>

      <!-- 详情页记一笔：证券已锁定，仅作展示，供确认记账对象 -->
      <div v-if="locked" class="target-line">
        为 <b>{{ form.name || '该证券' }}</b>（{{ marketLabel(form.market) }} · {{ form.code }}）记一笔 · 所属券商 {{ form.broker }}
      </div>

      <div class="row gap8">
        <el-form-item v-if="!locked" label="市场" class="flex1">
          <el-select v-model="form.market" style="width: 100%">
            <el-option label="A股" value="A" />
            <el-option label="港股" value="HK" />
            <el-option label="美股" value="US" />
            <el-option label="场外基金" value="O" />
          </el-select>
        </el-form-item>
        <el-form-item label="日期" class="flex1">
          <el-date-picker v-model="form.date" type="date" value-format="YYYY-MM-DD" placeholder="日期" style="width: 100%" :editable="false" />
        </el-form-item>
      </div>

      <el-form-item v-if="!locked" label="证券代码">
        <div class="row gap8" style="width: 100%">
          <el-input
            v-model="form.code"
            placeholder="股票:600519 / ETF:510300 / 转债:113050 / 港股:00700 / 美股:AAPL"
            @blur="() => lookup()"
          />
          <el-button @click="lookup">查询</el-button>
        </div>
        <div class="muted" style="margin-top: 4px">输入代码后自动获取名称与现价（需联网），支持股票、场内基金(ETF/LOF)、可转债</div>
        <div v-if="lookupError" class="lookup-error">{{ lookupError }}</div>
      </el-form-item>

      <el-form-item v-if="!locked" label="股票名称">
        <el-input v-model="form.name" placeholder="可留空，自动补全" />
      </el-form-item>

      <el-form-item v-if="!locked" label="所属券商">
        <div class="row gap8" style="width: 100%">
          <el-select v-model="form.broker" style="flex: 1" placeholder="选择券商">
            <el-option v-for="b in portfolio.brokers" :key="b" :label="b" :value="b" />
          </el-select>
          <el-button @click="openAddBroker">新建</el-button>
        </div>
        <div class="muted" style="margin-top: 4px">买卖资金只在该券商账户内流动（可在设置中管理券商）</div>
      </el-form-item>

      <el-form-item v-if="!locked" label="资产类别（单选，用于持仓分类）">
        <el-select
          ref="tagSelect"
          v-model="tagValue"
          filterable
          allow-create
          clearable
          default-first-option
          :reserve-keyword="false"
          placeholder="选择或输入新标签后回车"
          style="width: 100%"
          @change="syncTags"
        >
          <el-option v-for="tg in settings.tags" :key="tg" :label="tg" :value="tg" />
        </el-select>
      </el-form-item>

      <el-form-item v-if="!locked" label="用途">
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
        <div class="muted" style="margin-top: 4px">每只股票只能选一个用途，如长期持有 / 打新 / 波段</div>
      </el-form-item>

      <template v-if="form.type !== 'div' && form.type !== 'gift'">
        <div class="row gap8">
          <el-form-item label="数量" class="flex1">
            <el-input-number v-model="form.shares" :min="0" :precision="sharePrecision" :controls="false" placeholder="股数" style="width: 100%" />
          </el-form-item>
          <el-form-item label="价格" class="flex1">
            <el-input-number v-model="form.price" :min="0" :precision="4" :controls="false" placeholder="成交价" style="width: 100%" />
          </el-form-item>
        </div>
      </template>

      <template v-if="form.type === 'gift'">
        <el-form-item label="送股数量">
          <el-input-number v-model="form.shares" :min="0" :precision="sharePrecision" :controls="false" style="width: 100%" />
        </el-form-item>
      </template>

      <template v-if="form.type === 'win'">
        <div class="muted" style="margin: 6px 0; font-size: 11px; line-height: 1.6">
          中签按<b>发行价</b>扣款并计入持仓成本 —— 它要冻结资金，不要用「送股」记（那会让现金虚高）。<br />
          可转债：价格填面值 <b>100</b>，数量填中签<b>张数</b>。
        </div>
      </template>

      <template v-if="form.type === 'div'">
        <el-form-item label="分红金额（元）">
          <el-input-number v-model="form.amount" :min="0" :precision="2" :controls="false" style="width: 100%" />
        </el-form-item>
      </template>

      <template v-if="form.type !== 'div' && form.type !== 'gift'">
        <div class="row gap8">
          <el-form-item label="手续费" class="flex1">
            <el-input-number v-model="form.fee" :min="0" :precision="2" :controls="false" style="width: 100%" @change="feeTouched = true" />
          </el-form-item>
          <el-form-item label="税费(印花税等)" class="flex1">
            <el-input-number v-model="form.tax" :min="0" :precision="2" :controls="false" style="width: 100%" @change="taxTouched = true" />
          </el-form-item>
        </div>
        <div v-if="computedAmount !== null" class="amount-preview num">
          {{ form.type === 'sell' ? '实收金额' : '总成本' }}：<b>¥{{ fmtNum(computedAmount, 2) }}</b>
          <span class="muted">（手续费按券商佣金自动带出，A股卖出印花税默认 0.05%，均可手改）</span>
        </div>
        <el-form-item v-if="isBuyLikeType || form.type === 'sell'" :label="form.type === 'sell' ? '资金进券商账户' : '从券商扣款'">
          <el-switch v-model="chargeCash" />
          <span class="muted" style="margin-left: 8px; font-size: 11px; line-height: 1.5">
            <template v-if="form.type === 'sell'">
              <template v-if="chargeCash">
                到账金额将计入「{{ form.broker }}」的现金
              </template>
              <template v-else>
                券商现金<b>不变</b>：卖出照记，但净资产会偏低 —— 用于卖出所得不进这个账户的情况（如场外变现）
              </template>
            </template>
            <template v-else>
              <template v-if="chargeCash">
                应付金额将从「{{ form.broker }}」扣除
              </template>
              <template v-else>
                券商现金<b>不变</b>：成本照记，但净资产会偏高 —— 用于钱不是从这个账户出的情况
              </template>
            </template>
          </span>
        </el-form-item>
      </template>

      <el-form-item label="备注">
        <el-input v-model="form.note" placeholder="可选" />
      </el-form-item>
    </el-form>

    <template #footer>
      <el-button @click="visible = false">取消</el-button>
      <el-button type="primary" :loading="submitting" @click="submit">保存</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.type-group {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.type-group :deep(.el-radio-button__inner) {
  border-radius: 8px !important;
  border: 1px solid var(--border);
  padding: 8px 14px;
}
.amount-preview {
  background: #f0fdf9;
  border-radius: 8px;
  padding: 10px 12px;
  margin-bottom: 16px;
  font-size: 14px;
}
.amount-preview b {
  color: var(--primary);
  font-size: 16px;
}
.lookup-error {
  color: #e63946;
  font-size: 12px;
  margin-top: 4px;
}
.target-line {
  background: #f1f5f9;
  border-radius: 8px;
  padding: 9px 12px;
  margin-bottom: 4px;
  font-size: 13px;
  color: var(--text-2);
}
.target-line b {
  color: var(--text-1);
}
</style>
