import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { appModalState, resolveAppModal, showAppModal, showAppModalInput } from '@/utils/appModal';
import { appSheetState, resolveAppSheet, showAppSheet } from '@/utils/appSheet';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, '..');

// utils/family.ts 在模块初始化时读取 storage，需在动态导入前挂好 uni mock
const mockStore = new Map<string, unknown>();
(globalThis as unknown as { uni: unknown }).uni = {
  getStorageSync(key: string) {
    return mockStore.has(key) ? mockStore.get(key) : '';
  },
  setStorageSync(key: string, val: unknown) {
    mockStore.set(key, val);
  },
  removeStorageSync(key: string) {
    mockStore.delete(key);
  },
};

const { clearFamilyIdentity, saveFamilyOwner } = await import('@/utils/family');
const { clearHistoryCache, historyCacheSize, setHistoryCache } = await import('@/utils/historyCache');
const { clearPairingRecords } = await import('@/utils/storage');
const {
  consumeHistoryDrillDate,
  getActiveMainTab,
  navigateToMainTab,
  normalizePageRoute,
  onMainShellLoad,
  onMainShellShow,
  resetMainTab,
  switchMainTab,
  useMainTab,
} = await import('@/utils/mainTab');

test('appModal: 确认/取消/输入弹框与并发接管语义', async () => {
  const p1 = showAppModal({ title: '删除确认', content: '确认删除？', danger: true });
  assert.equal(appModalState.visible, true);
  assert.equal(appModalState.danger, true);
  assert.equal(appModalState.confirmText, '确定');
  resolveAppModal(true);
  assert.equal(await p1, true);
  assert.equal(appModalState.visible, false);

  // 并发打开按接管处理：前一个立即收口为 false
  const first = showAppModal({ title: '弹框 A' });
  const second = showAppModalInput({ title: '弹框 B', content: '小糯米', placeholderText: '请输入' });
  assert.equal(await first, false);
  assert.equal(appModalState.visible, true);
  assert.equal(appModalState.editable, true);

  resolveAppModal(true, '  小汤圆  ');
  const res = await second;
  assert.deepEqual(res, { ok: true, content: '  小汤圆  ' });
  assert.equal(appModalState.visible, false);

  // 无待收口弹框时幂等无副作用
  resolveAppModal(false);
});

test('appSheet: 选中/取消/数组隔离与并发接管语义', async () => {
  const src = ['复制', '保存'];
  const p1 = showAppSheet({ items: src });
  src.push('被外部篡改');
  assert.deepEqual(appSheetState.items, ['复制', '保存']);
  assert.equal(appSheetState.visible, true);

  // 并发打开接管旧弹层
  const p2 = showAppSheet({ items: ['选项 A'] });
  assert.equal(await p1, -1);
  resolveAppSheet(0);
  assert.equal(await p2, 0);
  assert.equal(appSheetState.visible, false);
});

test('mainTab: 路由归一化、未登录拦截、切 Tab 收口弹层与一次性下钻日期', async () => {
  mockStore.clear();
  clearFamilyIdentity();
  resetMainTab();

  assert.equal(normalizePageRoute('/pages/home/index'), 'pages/home/index');
  assert.equal(normalizePageRoute('pages/home/index'), 'pages/home/index');
  assert.equal(normalizePageRoute(undefined), '');

  // 未登录时不允许切到非 home Tab
  assert.equal(switchMainTab('settings'), false);
  assert.equal(getActiveMainTab(), 'home');

  // 登录后切 Tab：标记 visited、写入 drillDate 并自动收口全局弹框与动作条
  saveFamilyOwner({
    token: 't',
    name: '妈妈',
  });
  const modalP = showAppModal({ title: '测试收口' });
  const sheetP = showAppSheet({ items: ['测试'] });

  assert.equal(switchMainTab('history', { drillDate: '2026-12-21' }), true);
  assert.equal(await modalP, false);
  assert.equal(await sheetP, -1);

  const { activeTab, visited } = useMainTab();
  assert.equal(activeTab.value, 'history');
  assert.equal(visited.value.history, true);
  assert.equal(visited.value.stats, false);

  // 下钻日期一次性消费
  assert.equal(consumeHistoryDrillDate(), '2026-12-21');
  assert.equal(consumeHistoryDrillDate(), null);

  // 普通 onLoad 复位回 home 并清空其它 Tab 访问态
  onMainShellLoad();
  assert.equal(getActiveMainTab(), 'home');
  assert.equal(visited.value.history, false);
});

test('mainTab: 从二级页 navigateToMainTab 退栈时延迟到主壳 onShow 才切 Tab', () => {
  mockStore.clear();
  clearFamilyIdentity();
  resetMainTab();
  saveFamilyOwner({ token: 't', name: '爸爸' });
  switchMainTab('settings');
  assert.equal(getActiveMainTab(), 'settings');

  let backDelta = 0;
  const g = globalThis as unknown as {
    getCurrentPages?: () => { route: string }[];
    uni: Record<string, unknown>;
  };
  g.getCurrentPages = () => [
    { route: 'pages/home/index' },
    { route: 'pages/device-detail/index' },
    { route: 'pages/pairing/index' },
  ];
  g.uni.navigateBack = (opts: { delta?: number }) => {
    backDelta = opts.delta ?? 1;
  };

  navigateToMainTab('home');
  // 退栈中主壳仍在后台：不提前改 activeTab，只触发 navigateBack(delta=2)
  assert.equal(backDelta, 2);
  assert.equal(getActiveMainTab(), 'settings');

  // 主壳回到前台 onShow：消费暂存切回 home
  assert.equal(onMainShellShow(), true);
  assert.equal(getActiveMainTab(), 'home');
  // 再次 onShow 幂等无操作
  assert.equal(onMainShellShow(), false);
});

test('跨账号/换服：clearFamilyIdentity、resetMainTab、clearPairingRecords 均清空历史缓存', () => {
  const seed = (dayKey: number) => {
    setHistoryCache({
      dayKey,
      fetchedAt: 1,
      summary: {
        sleepMs: 0,
        cryCount: 0,
        monitoredMs: 0,
        offlineMs: 0,
        eventCount: 0,
        hasData: true,
      },
      rows: [],
    });
    assert.equal(historyCacheSize(), 1);
  };

  mockStore.clear();
  clearHistoryCache();
  saveFamilyOwner({ token: 't', name: '妈妈' });

  // 身份清除（登出 / 被移除 / 401 全局清身份）
  seed(1);
  clearFamilyIdentity();
  assert.equal(historyCacheSize(), 0);

  // 主壳复位（登出 / 切换账号）
  saveFamilyOwner({ token: 't2', name: '爸爸' });
  seed(2);
  resetMainTab();
  assert.equal(historyCacheSize(), 0);

  // 解除配对记录
  seed(3);
  clearPairingRecords();
  assert.equal(historyCacheSize(), 0);
});

test('Phase 3 公共组件均符合 easycom 目录结构且声明 styleIsolation: app', () => {
  const names = [
    'AppIcon',
    'AppButton',
    'AppSwitch',
    'AppField',
    'AppModal',
    'AppSheet',
    'CustomTabBar',
  ];
  for (const name of names) {
    const p = join(PROJECT_ROOT, 'components', name, `${name}.uvue`);
    assert.ok(existsSync(p), `缺少 easycom 公共组件：${p}`);
    const content = readFileSync(p, 'utf8');
    assert.match(
      content,
      /defineOptions\(\{\s*styleIsolation:\s*['"]app['"]/,
      `${name}.uvue 必须顶层声明 defineOptions({ styleIsolation: 'app' })`,
    );
  }
});
