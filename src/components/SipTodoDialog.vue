<script setup>
/**
 * 「定投待办」批量确认弹窗（样图屏 3）
 *
 * 把「每月记 N 笔」变成「每月确认 N 条」：勾选后一次性落库，不用反复填表。
 *
 * 冻结口径：
 * - 待办项来自 sipTodoList()：每个期次源最多 1 条（取最新一期漏记），漏记多期时 badge 显示总数；
 * - 「净值待确认」按 resolveConfirmNav(code, date) 逐条判定：净值未公布 → 暂估记账并标「待核对」，
 *   T+2 由 navReconcile 自动核对（与手动记本期同一口径，自动补记则不暂估）；
 * - 逐条调用 recordSipPeriod()：同基金 + 同应投日已记过 → 该条跳过并提示，不重复落库；
 * - 落库带溯源（sip_plan_id / sip_combo_id）与期次号（sip_period）。
 */
import { computed, reactive, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import dayjs from 'dayjs'
import { useSettingsStore } from '../stores/settings'
import { usePortfolioStore } from '../stores/portfolio'
import { resolveConfirmNav } from '../services/fund'
import { sipTodoList, sipRecordSource, recordSipPeriod } from '../services/sip'
import { fmtMoney } from '../utils/format'

const visible = defineModel({ type: Boolean, default: false })
const props = defineProps({
  // 参考日期（YYYY-MM-DD），默认今天
  today: { type: String, default: '' }
})
const emit = defineEmits(['saved'])

const settings = useSettingsStore()
const portfolio = usePortfolioStore()

const submitting = ref(false)
// 勾选中的条目 key 集合
const selected = ref([])
// 每条待办的净值确认状态：{ [key]: { pending, nav, date } }
const navMap = reactive({})

const today = computed(() => props.today || dayjs().format('YYYY-MM-DD'))

/** 条目唯一 key：sourceId + comboId（组合成员同基金可能出现在不同组合里） */
function keyOf(item) {
  return `${item.sourceId}::${item.comboId || ''}`
}

/** 待办清单：依赖 portfolio.trades，记录成功后会自动减少 */
const items = computed(() => sipTodoList(settings, portfolio, today.value))

const totalAmount = computed(() => items.value.reduce((s, i) => s + (Number(i.amount) || 0), 0))
const selectedItems = computed(() => items.value.filter((i) => selected.value.includes(keyOf(i))))
const selectedAmount = computed(() =>
  selectedItems.value.reduce((s, i) => s + (Number(i.amount) || 0), 0)
)

function isChecked(item) {
  return selected.value.includes(keyOf(item))
}

function setChecked(item, v) {
  const k = keyOf(item)
  if (v) {
    if (!selected.value.includes(k)) selected.value = [...selected.value, k]
  } else {
    selected.value = selected.value.filter((x) => x !== k)
  }
}

function toggleAll() {
  selected.value = selected.value.length === items.value.length ? [] : items.value.map(keyOf)
}

/** 打开时逐条判定净值是否已公布，用于「待确认」badge */
async function loadNavStates() {
  for (const item of items.value) {
    const k = keyOf(item)
    if (navMap[k]) continue
    try {
      const r = await resolveConfirmNav(item.code, item.date)
      navMap[k] = { pending: !!r.pending, nav: Number(r.nav) || 0, date: r.date }
    } catch (e) {
      // 取不到净值：按「待确认」处理（保存时会再试一次）
      navMap[k] = { pending: true, nav: 0, date: '', error: (e && e.message) || '取净值失败' }
    }
  }
}

watch(
  () => visible.value,
  (v) => {
    if (!v) return
    selected.value = items.value.map(keyOf)
    for (const k of Object.keys(navMap)) delete navMap[k]
    loadNavStates()
  }
)

/** 批量落库：逐条记录，失败的单独提示，不影响其它条目 */
async function submit() {
  if (!selectedItems.value.length) {
    ElMessage.warning('请先选择要记录的期次')
    return
  }
  submitting.value = true
  let ok = 0
  let skipped = 0
  let failed = 0
  const failures = []
  for (const item of selectedItems.value) {
    const src = sipRecordSource(settings, portfolio, item.sourceId, item.comboId, today.value)
    if (!src) {
      failed++
      failures.push(`${item.name}：找不到对应计划`)
      continue
    }
    try {
      const r = await recordSipPeriod(src, {
        date: item.date,
        amount: item.amount,
        rate: item.rate === null ? undefined : item.rate,
        noCash: item.noCash,
        period: item.period
      })
      if (!r.ok) {
        if (r.code === 'exists') skipped++
        else {
          failed++
          failures.push(`${item.name}：${r.message}`)
        }
        continue
      }
      ok++
    } catch (e) {
      failed++
      failures.push(`${item.name}：${(e && e.message) || e}`)
    }
  }
  submitting.value = false
  const parts = []
  if (ok) parts.push(`已记录 ${ok} 期`)
  if (skipped) parts.push(`${skipped} 期已存在、跳过`)
  if (failed) parts.push(`${failed} 期失败`)
  if (failed) {
    ElMessage.error(`${parts.join(' · ')}\n${failures.slice(0, 3).join('\n')}`)
  } else {
    ElMessage.success(parts.join(' · '))
  }
  if (ok) {
    visible.value = false
    emit('saved')
  }
}
</script>

<template>
  <el-dialog
    v-model="visible"
    title="定投待办"
    width="92%"
    :show-close="false"
    :close-on-click-modal="false"
  >
    <div v-if="items.length" class="td">
      <div class="td-summary">
        共 {{ items.length }} 期待处理 · 合计 {{ fmtMoney(totalAmount, 0) }}
      </div>

      <div v-for="item in items" :key="keyOf(item)" class="td-item">
        <el-checkbox
          :model-value="isChecked(item)"
          class="td-check"
          @change="(v) => setChecked(item, v)"
        />
        <div class="td-body">
          <div class="td-name">
            {{ item.name }}
            <span v-if="item.comboName" class="td-combo">{{ item.comboName }}</span>
          </div>
          <div class="td-meta">
            第 {{ item.period }} 期 · {{ item.date.slice(5) }} · {{ fmtMoney(item.amount, 0) }} ·
            {{ navMap[keyOf(item)]?.pending ? '净值待确认' : '净值已确认' }}
          </div>
        </div>
        <span v-if="navMap[keyOf(item)]?.pending" class="td-badge">待确认</span>
        <span v-else-if="item.pendingCount > 1" class="td-badge td-badge-muted">
          漏 {{ item.pendingCount }} 期
        </span>
      </div>

      <!-- 口径预览 -->
      <div class="card td-preview">
        <div class="td-preview-title">口径预览</div>
        <div class="td-preview-row">
          <span class="muted">申购方式</span><span>按金额</span>
        </div>
        <div class="td-preview-row">
          <span class="muted">费率</span><span>跟随各计划设置</span>
        </div>
        <div class="td-preview-row">
          <span class="muted">现金</span><span>不动券商现金</span>
        </div>
        <div class="td-preview-row">
          <span class="muted">份额确认</span><span>按 T+2 确认净值折算</span>
        </div>
        <div class="td-hint">
          落库时会记录实付金额，详情页可原样回填；份额按确认净值折算后截断 2 位。
          净值尚未公布的期次先按暂估记账并标「待核对」，T+2 确认后自动核对。
        </div>
      </div>
    </div>

    <div v-else class="td-empty muted">暂无待记录的定投期次</div>

    <template #footer>
      <div class="row between" style="align-items: center">
        <span class="muted" style="font-size: 12px; flex: 1">
          已选 {{ selectedItems.length }} 期 · {{ fmtMoney(selectedAmount, 0) }}
        </span>
        <el-button size="small" text @click="toggleAll">
          {{ selected.length === items.length && items.length ? '全不选' : '全选' }}
        </el-button>
        <el-button @click="visible = false">取消</el-button>
        <el-button
          type="primary"
          :loading="submitting"
          :disabled="!selectedItems.length"
          @click="submit"
        >
          确认并记录
        </el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.td {
  display: flex;
  flex-direction: column;
}
.td-summary {
  font-size: 12px;
  color: var(--text-2);
  padding-bottom: 8px;
}
.td-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  margin-bottom: 8px;
  background: #f7f8fa;
  border: 1px solid var(--border);
  border-radius: 9px;
}
.td-check {
  flex-shrink: 0;
}
.td-body {
  flex: 1;
  min-width: 0;
}
.td-name {
  font-size: 13px;
  color: var(--text);
  font-weight: 600;
}
.td-combo {
  font-size: 10.5px;
  color: var(--primary-dark);
  background: #e8f6f1;
  border-radius: 5px;
  padding: 2px 6px;
  margin-left: 6px;
  font-weight: 600;
}
.td-meta {
  font-size: 11.5px;
  color: var(--text-2);
  margin-top: 3px;
}
.td-badge {
  font-size: 10.5px;
  color: #92400e;
  background: #fef6e7;
  border-radius: 5px;
  padding: 2px 6px;
  font-weight: 600;
  flex-shrink: 0;
}
.td-badge-muted {
  color: var(--text-2);
  background: #f3f5f8;
}
.td-preview {
  margin-top: 12px;
  padding: 12px;
  box-shadow: none;
}
.td-preview-title {
  font-size: 13px;
  font-weight: 600;
  margin-bottom: 8px;
}
.td-preview-row {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  padding: 3px 0;
}
.td-hint {
  font-size: 11.5px;
  color: var(--text-2);
  margin-top: 8px;
  line-height: 1.55;
}
.td-empty {
  font-size: 12.5px;
  padding: 24px 0;
  text-align: center;
}
</style>
