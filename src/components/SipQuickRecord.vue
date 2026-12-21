<script setup>
/**
 * 「记本期」直达表单（样图屏 5）
 *
 * 从计划/组合成员点「记本期」直接落到这张表：代码、金额、费率、日期、现金口径全部带出，
 * 只改要改的字段即可保存。
 *
 * 冻结口径：
 * - 一次只记 1 只基金、1 期；
 * - 申购类型固定为「申购（买）」：定投本期就是申购，赎回不在此表单落库；
 * - 费率跟随定投计划设置，本次不改动全局默认费率；
 * - 同一只基金 + 同一应投日已记过 → 保存时提示已存在，不重复落库；
 * - 净值未公布 → 暂估记账并标「待核对」，T+2 由 navReconcile 自动核对；
 * - 不推进 lastRun（手动记一期不把中间漏掉的期次跳过去）；
 * - 「存为模板」写入 lastFundBatch，供批量申购表单复用。
 */
import { reactive, ref, computed, watch } from 'vue'
import { ElMessage } from 'element-plus'
import dayjs from 'dayjs'
import { useSettingsStore } from '../stores/settings'
import { resolveConfirmNav, subscribeSplit } from '../services/fund'
import { recordSipPeriod } from '../services/sip'
import { fmtNum } from '../utils/format'

const visible = defineModel({ type: Boolean, default: false })
const props = defineProps({
  // 手动「记本期」的上下文：由 sipRecordSource() 产出，字段齐全可直接落库
  source: { type: Object, default: null }
})
const emit = defineEmits(['saved'])

const settings = useSettingsStore()
const submitting = ref(false)
const navInfo = ref(null) // { pending, nav, date } —— 用于展示 pending 提示与预计份额
const navError = ref('')
// 已取过净值的日期，避免同一日期重复请求（resetForm 与 watch 可能同时触发）
const navLoadedFor = ref('')

const form = reactive({
  amount: null,
  date: '',
  // 定投本期固定为申购；赎回选项在 UI 上禁用，这里仍显式初始化避免绑定到未声明属性
  type: 'buy',
  noCash: true
})

const QUICK_AMOUNTS = [1000, 1500, 2000, 3000]

const src = computed(() => props.source || null)
// 费率：跟随计划（src.rate 为空则用全局默认），只读展示
const rate = computed(() => {
  const s = src.value
  if (!s) return Number(settings.fundFee.buy) || 0
  return s.rate === undefined || s.rate === null ? Number(settings.fundFee.buy) || 0 : Number(s.rate)
})
const weekdayText = computed(() => (form.date ? dayjs(form.date).format('dddd') : ''))
// 金额是否已被显式填写（区分「空」与「显式填 0」）
const amountFilled = computed(() => form.amount !== null && form.amount !== undefined && form.amount !== '')
const amountValue = computed(() => (amountFilled.value ? Number(form.amount) || 0 : 0))
// 是否为「本期未申购」（显式填 0）
const skipMode = computed(() => amountFilled.value && amountValue.value === 0)
// 预计份额：按当前净值预演（外扣法，与落库口径一致）
const previewShares = computed(() => {
  const n = Number(navInfo.value?.nav) || 0
  if (!n || amountValue.value <= 0) return 0
  return subscribeSplit(amountValue.value, rate.value, n).shares
})
const pending = computed(() => !!navInfo.value?.pending)

/** 打开时预取净值：用于判断「确认净值是否已公布」并给出预计份额 */
async function loadNav(force = false) {
  const s = src.value
  // 同一日期只取一次（resetForm 与 watch 可能连续触发）；上次失败则允许重试
  if (!force && navLoadedFor.value === form.date && !navError.value) return
  navInfo.value = null
  navError.value = ''
  if (!s || !s.code) return
  navLoadedFor.value = form.date // 先占位，避免并发重复请求
  try {
    navInfo.value = await resolveConfirmNav(s.code, form.date)
  } catch (e) {
    navError.value = (e && e.message) || '取净值失败'
  }
}

function resetForm() {
  const s = src.value
  navInfo.value = null
  navError.value = ''
  navLoadedFor.value = ''
  form.amount = s ? Number(s.amount) || null : null
  form.date = (s && s.date) || dayjs().format('YYYY-MM-DD')
  form.type = 'buy'
  form.noCash = s ? s.noCash !== false : true
  loadNav()
}

watch(
  () => visible.value,
  (v) => {
    if (v) resetForm()
  }
)

// 改日期要重新判断净值是否已公布
watch(
  () => form.date,
  () => {
    if (visible.value) loadNav()
  }
)

function pickAmount(v) {
  form.amount = v
}

/** 存为模板：把本次的代码/名称/金额/费率存进 lastFundBatch，批量申购表单可复用 */
async function saveAsTemplate() {
  const s = src.value
  if (!s || !s.code) return
  if (skipMode.value) {
    ElMessage.warning('本期未申购的 0 元金额不能存为模板')
    return
  }
  await settings.saveLastFundBatch([
    { code: s.code, name: s.name || '', amount: amountValue.value, rate: rate.value }
  ])
  ElMessage.success('已存为模板')
}

async function submit() {
  const s = src.value
  if (!s) return
  if (!amountFilled.value) {
    ElMessage.warning('请填写申购金额')
    return
  }
  if (amountValue.value < 0) {
    ElMessage.warning('申购金额不能为负数')
    return
  }
  submitting.value = true
  try {
    const r = await recordSipPeriod(s, {
      date: form.date,
      amount: amountValue.value,
      rate: rate.value,
      noCash: form.noCash,
      // 改了日期就不再沿用原期次号：交给服务层按新日期重算（非应投日记 0，不显示期次标签）
      period: form.date === (s.date || '') ? s.period : undefined
    })
    if (!r.ok) {
      if (r.code === 'exists') ElMessage.warning(r.message)
      else ElMessage.error(r.message || '记录失败')
      return
    }
    ElMessage.success(r.message || (r.skipped ? '已记为本期未申购' : '记录成功'))
    visible.value = false
    emit('saved')
  } catch (e) {
    ElMessage.error('记录失败：' + ((e && e.message) || e))
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <el-dialog v-model="visible" title="记定投" width="92%" :show-close="false" :close-on-click-modal="false">
    <div v-if="src" class="qr-form">
      <!-- 基金：来自定投计划，代码锁定 -->
      <div class="qr-field">
        <div class="qr-label">基金</div>
        <div class="qr-input row between">
          <span class="qr-val">{{ src.name || src.code }}</span>
          <span class="muted" style="font-size: 11px">{{ src.code }}</span>
        </div>
        <div class="qr-hint">
          来自定投计划「{{ src.comboName || src.name || src.code }}」，已锁定代码
        </div>
      </div>

      <!-- 申购金额 -->
      <div class="qr-field">
        <div class="qr-label">申购金额（元）</div>
        <el-input-number
          v-model="form.amount"
          :min="0"
          :precision="2"
          :step="100"
          :controls="false"
          style="width: 100%"
          placeholder="申购金额"
        />
        <div class="qr-quick">
          <span v-for="v in QUICK_AMOUNTS" :key="v" class="qr-chip" @click="pickAmount(v)">{{ v.toLocaleString() }}</span>
        </div>
        <div class="qr-hint">
          若本期实际未申购，金额填 0 即可保存（会记为「本期未申购」标记，不影响持仓与盈亏）；
          留空不填则不会保存。
        </div>
      </div>

      <!-- 申购类型：定投本期固定为申购 -->
      <div class="qr-field">
        <div class="qr-label">申购类型</div>
        <el-radio-group v-model="form.type" class="qr-seg">
          <el-radio-button value="buy">申购（买）</el-radio-button>
          <el-radio-button value="sell" disabled>赎回（卖）</el-radio-button>
        </el-radio-group>
        <div class="qr-hint">定投本期为申购；赎回请到基金详情页操作，不在此表单落库</div>
      </div>

      <!-- 费率：只读，跟随计划 -->
      <div class="qr-field">
        <div class="qr-label">费率（%）</div>
        <el-input :model-value="rate" disabled />
        <div class="qr-hint">跟随定投计划设置，本次不改动全局默认费率</div>
      </div>

      <!-- 日期 -->
      <div class="qr-field">
        <div class="qr-label">日期</div>
        <div class="row gap8">
          <el-date-picker
            v-model="form.date"
            type="date"
            value-format="YYYY-MM-DD"
            style="flex: 1"
            placeholder="选择日期"
          />
          <span class="muted" style="font-size: 12px; width: 40px">{{ weekdayText }}</span>
        </div>
        <div class="qr-hint">同一只基金 + 同一应投日已记过时会提示已存在，不重复落库</div>
      </div>

      <!-- 现金处理 -->
      <div class="qr-field" style="margin-bottom: 0">
        <div class="qr-label">现金处理</div>
        <el-radio-group v-model="form.noCash" class="qr-seg">
          <el-radio-button :value="true">不动现金</el-radio-button>
          <el-radio-button :value="false">扣券商现金</el-radio-button>
        </el-radio-group>
        <div class="qr-hint">与定投计划一致：仅在券商扣款时选「扣券商现金」</div>
      </div>

      <!-- 净值未公布提示 -->
      <div v-if="pending" class="qr-callout">
        ⚠ {{ form.date }} 的确认净值尚未公布，本次将按 <b>暂估净值</b> 记账并标记「待核对」。
        <b>净值公布后（T+2 确认日）会自动按真实净值核对</b>：自动改写份额与费用、清除「待核对」标记，不用你手动改。
      </div>
      <div v-else-if="navError" class="qr-callout">
        取净值失败：{{ navError }}。保存时会再试一次；若仍失败请检查网络后重试。
      </div>
      <div v-if="pending" class="qr-hint" style="margin-top: 8px">
        口径差异：<b>手动「记本期」</b>在净值未公布时按暂估记账并标「待核对」，T+2 确认后自动核对；<b>自动补记</b>不暂估，等净值公布后按真实净值记。
      </div>
    </div>

    <template #footer>
      <div class="row between" style="align-items: center">
        <span class="muted" style="font-size: 12px; flex: 1">
          <template v-if="skipMode">本期未申购（金额 0）</template>
          <template v-else>预计份额 ≈ {{ previewShares ? fmtNum(previewShares, 2) : '—' }}</template>
        </span>
        <el-button size="small" text @click="saveAsTemplate">存为模板</el-button>
        <el-button @click="visible = false">取消</el-button>
        <el-button type="primary" :loading="submitting" @click="submit">保存</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.qr-form {
  display: flex;
  flex-direction: column;
}
.qr-field {
  margin-bottom: 12px;
}
.qr-label {
  font-size: 12px;
  color: var(--text-2);
  margin-bottom: 5px;
}
.qr-input {
  background: #f7f8fa;
  border: 1px solid var(--border);
  border-radius: 9px;
  padding: 9px 11px;
  font-size: 14px;
}
.qr-val {
  color: var(--text);
}
.qr-hint {
  font-size: 11.5px;
  color: var(--text-2);
  margin-top: 6px;
  line-height: 1.55;
}
.qr-quick {
  display: flex;
  gap: 6px;
  margin-top: 7px;
  flex-wrap: wrap;
}
.qr-chip {
  font-size: 12px;
  padding: 5px 11px;
  border-radius: 20px;
  background: #f3f5f8;
  color: var(--text-2);
  cursor: pointer;
  user-select: none;
}
.qr-chip:hover {
  background: #e8f6f1;
  color: var(--primary-dark);
}
.qr-seg {
  display: flex;
}
.qr-seg :deep(.el-radio-button__inner) {
  border-radius: 8px !important;
  padding: 8px 14px;
}
.qr-callout {
  font-size: 12px;
  background: #fef6e7;
  color: #92400e;
  border-radius: 9px;
  padding: 8px 10px;
  line-height: 1.55;
}
</style>
