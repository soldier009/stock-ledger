<script setup>
import { ref, onMounted, onBeforeUnmount, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessageBox } from 'element-plus'
import { registerSW } from 'virtual:pwa-register'
import { usePortfolioStore } from './stores/portfolio'
import { useSettingsStore } from './stores/settings'
import { debounce } from './utils/debounce'
import { runSipAutoRecord } from './services/sip'
import { reconcilePendingNavs } from './services/navReconcile'
import { APP_VERSION } from 'virtual:build-info'

const route = useRoute()
const router = useRouter()
const portfolio = usePortfolioStore()
const settings = useSettingsStore()
const online = ref(navigator.onLine)

let quoteTimer = null
let backupTimer = null

// PWA：检测到新版 Service Worker 下载完成后提示刷新，避免用户长期停留在旧缓存版本
registerSW({
  immediate: true,
  onRegisteredSW(_swUrl, registration) {
    // 首次安装（无旧版控制器接管）不需要提示
    if (!registration || !navigator.serviceWorker?.controller) return
    let prompted = false
    registration.addEventListener('updatefound', () => {
      const nw = registration.installing
      if (!nw) return
      nw.addEventListener('statechange', () => {
        if (prompted || nw.state !== 'installed') return
        prompted = true
        ElMessageBox.confirm(
          `已下载新版本 v${APP_VERSION}，刷新后立即生效。若正在同步/备份，请稍后再刷新。`,
          '发现新版本',
          { confirmButtonText: '立即刷新', cancelButtonText: '稍后', distinguishCancelAndClose: true }
        )
          .then(() => location.reload())
          .catch(() => {})
      })
    })
  }
})

const debouncedBackup = debounce(() => {
  if (settings.github.autoBackup) settings.backupNow(true)
}, 20000)

function startQuoteTimer() {
  clearInterval(quoteTimer)
  const minutes = Math.max(1, settings.refreshMinutes || 10)
  quoteTimer = setInterval(() => portfolio.refreshQuotes(true), minutes * 60 * 1000)
}

// 多端自动同步：距上次同步超过 2 分钟才执行，避免频繁请求
async function autoSync() {
  if (!settings.isGithubReady) return
  const last = settings.lastSyncAt ? new Date(settings.lastSyncAt).getTime() : 0
  if (Date.now() - last < 2 * 60 * 1000) return
  const action = await settings.sync(true)
  if (action === 'downloaded') {
    await portfolio.loadData()
    // 新设备下载云端账本后，日K缓存需要重新补全（本地缓存不带过去）
    portfolio.syncKlines()
    // 云端备份回滚了本地的交易，可能把「刚自动生成、lastRun 已推进」的定投期次一起回掉；
    // 清空 lastRun 让补记按创建日全量重算，以本地查重为准（幂等不双记），避免期次永久丢失
    await settings.resetSipRuns()
    // 云端可能带来了新的定投计划/更旧的 lastRun，下载后重跑补记（内部有查重，幂等）
    runSipAutoRecord().catch(() => {})
    // 云端账本里可能带了别的设备写的「确认中」场外交易，下载后一并核对
    reconcilePendingNavs().catch(() => {})
  }
}

function onFocus() {
  portfolio.refreshQuotes(true)
  autoSync()
  // 回到前台：净值可能已在前一晚公布，趁这次机会把「确认中」的场外交易核对掉
  reconcilePendingNavs().catch(() => {})
}

function onVisibility() {
  if (document.visibilityState === 'visible') {
    portfolio.refreshQuotes(true)
    autoSync()
    reconcilePendingNavs().catch(() => {})
  }
}

function onNetChange() {
  online.value = navigator.onLine
}

function goSettings() {
  router.push('/settings')
}

onMounted(async () => {
  await portfolio.init()
  // 定投自动补记：打开 app 时把到期未记的期次记上（内部查重幂等，失败静默下次重试）
  runSipAutoRecord().catch(() => {})
  // 场外「确认中」交易核对：净值公布后按确认净值重算份额与费用（失败静默下次重试）
  reconcilePendingNavs().catch(() => {})
  startQuoteTimer()
  autoSync()
  backupTimer = setInterval(() => {
    if (settings.github.autoBackup && settings.isGithubReady) settings.backupNow(true)
    autoSync()
  }, 6 * 3600 * 1000)
  window.addEventListener('focus', onFocus)
  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('online', onNetChange)
  window.addEventListener('offline', onNetChange)
})

onBeforeUnmount(() => {
  clearInterval(quoteTimer)
  clearInterval(backupTimer)
  window.removeEventListener('focus', onFocus)
  document.removeEventListener('visibilitychange', onVisibility)
  window.removeEventListener('online', onNetChange)
  window.removeEventListener('offline', onNetChange)
})

watch(() => settings.refreshMinutes, () => startQuoteTimer())

// 只在「条数」变化时备份会漏掉纯编辑（改金额/日期不改条数），因此再拼一个内容指纹
watch(
  () => [
    portfolio.trades.length,
    portfolio.cashFlows.length,
    portfolio.trades.map((t) => `${t.id}|${t.date}|${t.shares}|${t.price}|${t.amount}|${t.fee}|${t.tax}`).join(','),
    portfolio.cashFlows.map((c) => `${c.id}|${c.date}|${c.type}|${c.amount}|${c.note}|${c.broker}`).join(',')
  ],
  () => debouncedBackup()
)
</script>

<template>
  <div v-if="!portfolio.ready" class="splash">
    <div class="splash-logo">📊</div>
    <div class="muted">正在加载数据...</div>
    <div class="splash-ver">v{{ APP_VERSION }}</div>
  </div>
  <div v-else class="app" :class="{ 'has-offline-bar': !online, 'has-conflict-bar': settings.syncConflict && online }">
    <div v-if="!online" class="offline-bar">当前离线：行情刷新与云同步暂不可用</div>
    <div v-if="settings.syncConflict && online" class="conflict-bar" @click="goSettings">
      ⚠ 本地与云端在两边都有新改动，为避免误覆盖已暂停自动同步，点此选择方向
    </div>
    <div class="page-wrap">
      <router-view />
    </div>
    <nav class="tabbar">
      <!-- 底部 tab 切换用 replace：不往历史栈里堆条目，
           否则在浮层打开时触发系统返回手势会退到上一个 tab，而不是关闭浮层 -->
      <router-link to="/" replace class="tab" :class="{ active: route.path === '/' }">
        <el-icon :size="22"><Grid /></el-icon>
        <span>总览</span>
      </router-link>
      <router-link to="/assets" replace class="tab" :class="{ active: route.path === '/assets' }">
        <el-icon :size="22"><Box /></el-icon>
        <span>资产</span>
      </router-link>
      <router-link to="/analysis" replace class="tab" :class="{ active: route.path === '/analysis' }">
        <el-icon :size="22"><TrendCharts /></el-icon>
        <span>分析</span>
      </router-link>
      <router-link to="/ipo" replace class="tab" :class="{ active: route.path === '/ipo' }">
        <el-icon :size="22"><Calendar /></el-icon>
        <span>新股</span>
      </router-link>
      <router-link to="/settings" replace class="tab" :class="{ active: route.path === '/settings' }">
        <el-icon :size="22"><Setting /></el-icon>
        <span>设置</span>
      </router-link>
    </nav>
  </div>
</template>

<style scoped>
.offline-bar {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  z-index: 1000;
  background: #f59e0b;
  color: #fff;
  font-size: 12px;
  text-align: center;
  padding: calc(6px + env(safe-area-inset-top)) 10px 6px;
}
.conflict-bar {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  z-index: 1000;
  background: #b45309;
  color: #fff;
  font-size: 12px;
  text-align: center;
  cursor: pointer;
  padding: calc(6px + env(safe-area-inset-top)) 10px 6px;
}
.has-offline-bar .conflict-bar {
  top: calc(32px + env(safe-area-inset-top));
}
.splash-ver {
  margin-top: 10px;
  font-size: 11px;
  color: rgba(0, 0, 0, 0.3);
}
</style>
