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
const {
  consumeHistoryDrillDate,
  getActiveMainTab,
  normalizePageRoute,
  onMainShellLoad,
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
