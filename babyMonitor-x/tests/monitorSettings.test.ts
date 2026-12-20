import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { CACHE_KEY } from '@/constants/cache';
import { DEFAULT_MONITOR_SETTINGS, loadMonitorSettings, persistMonitorSettings } from '@/utils/monitorSettings';
import { uniMock } from './helpers/uni';

beforeEach(() => {
  uniMock.reset();
});

test('loadMonitorSettings：无本地记录返回默认值', () => {
  const settings = loadMonitorSettings();
  assert.deepEqual(settings, DEFAULT_MONITOR_SETTINGS);
  assert.notEqual(settings, DEFAULT_MONITOR_SETTINGS);
});

test('loadMonitorSettings：旧记录缺新键时补默认值', () => {
  uniMock.seed(CACHE_KEY.MONITOR_SETTINGS, { cryAlert: false, sensitivity: '高' });
  const settings = loadMonitorSettings();
  assert.equal(settings.cryAlert, false);
  assert.equal(settings.sensitivity, '高');
  assert.equal(settings.pushNotify, DEFAULT_MONITOR_SETTINGS.pushNotify);
  assert.equal(settings.offlinePushEnabled, DEFAULT_MONITOR_SETTINGS.offlinePushEnabled);
  assert.equal(settings.keepAlive, DEFAULT_MONITOR_SETTINGS.keepAlive);
});

test('loadMonitorSettings：损坏数据（非对象）回默认值', () => {
  for (const bad of ['broken', 42, true, null]) {
    uniMock.seed(CACHE_KEY.MONITOR_SETTINGS, bad);
    assert.deepEqual(loadMonitorSettings(), DEFAULT_MONITOR_SETTINGS);
  }
});

test('loadMonitorSettings：读取抛错时回默认值', () => {
  uniMock.failGet(new Error('storage broken'));
  assert.deepEqual(loadMonitorSettings(), DEFAULT_MONITOR_SETTINGS);
});

test('persistMonitorSettings：写入独立副本，失败不抛出', () => {
  const settings = { ...DEFAULT_MONITOR_SETTINGS, cryAlert: false };
  persistMonitorSettings(settings);
  assert.deepEqual(uniMock.peek(CACHE_KEY.MONITOR_SETTINGS), settings);
  assert.notEqual(uniMock.peek(CACHE_KEY.MONITOR_SETTINGS), settings);

  uniMock.failSet(new Error('storage full'));
  assert.doesNotThrow(() => persistMonitorSettings(settings));
});
