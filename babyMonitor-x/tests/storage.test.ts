import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { uniMock } from './helpers/uni';
import { CACHE_KEY } from '@/constants/cache';
import { getFamilyMember, getFamilyOwner, getFamilyRole } from '@/utils/family';
import { hasLocalPairing, readStorageObject, storage } from '@/utils/storage';

beforeEach(() => {
  uniMock.reset();
});

test('storage.get：未命中键（真机返回空串）归一为 null', () => {
  assert.equal(storage.get<string>('missing-key'), null);
});

test('storage.get：空串值归一为 null，非空值原样返回', () => {
  uniMock.seed('empty', '');
  uniMock.seed('value', 'ok');
  assert.equal(storage.get<string>('empty'), null);
  assert.equal(storage.get<string>('value'), 'ok');
});

test('readStorageObject：兼容普通对象、旧版 JSON 字符串与损坏数据优雅降级', () => {
  uniMock.seed('obj', { a: 1 });
  uniMock.seed('json', '{"a":2}');
  uniMock.seed('bad', '{broken');
  uniMock.seed('arr', '[1,2]');
  assert.deepEqual(readStorageObject('obj'), { a: 1 });
  assert.deepEqual(readStorageObject('json'), { a: 2 });
  assert.equal(readStorageObject('bad'), null);
  assert.equal(readStorageObject('arr'), null);
});

test('覆盖升级兼容：旧版 JSON 字符串形态的身份与配对缓存平滑保留，损坏记录优雅降级未登录', () => {
  uniMock.seed(CACHE_KEY.FAMILY_OWNER, JSON.stringify({ token: 'tok-owner', name: '爸爸', phoneMasked: '138****8000' }));
  uniMock.seed(CACHE_KEY.PAIRED_DEVICE, JSON.stringify({ name: 'BabyMonitor-0001' }));
  assert.deepEqual(getFamilyOwner(), { token: 'tok-owner', name: '爸爸', phoneMasked: '138****8000' });
  assert.equal(getFamilyRole(), 'owner');
  assert.equal(hasLocalPairing(), true);

  uniMock.seed(CACHE_KEY.FAMILY_OWNER, '{corrupted');
  uniMock.seed(CACHE_KEY.FAMILY_MEMBER, { name: '缺token' });
  uniMock.seed(CACHE_KEY.PAIRED_DEVICE, 'corrupted');
  assert.equal(getFamilyOwner(), null);
  assert.equal(getFamilyMember(), null);
  assert.equal(getFamilyRole(), 'none');
  assert.equal(hasLocalPairing(), false);
});
