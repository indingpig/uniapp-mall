import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { uniMock } from './helpers/uni';
import {
  avatarInitial,
  buildJoinQrPayload,
  extractJoinCode,
  familyErrorMessage,
  formatJoinedAt,
  maskPhone,
  parseJoinQr,
  toApiBase,
} from '@/utils/family';
import { CACHE_KEY } from '@/constants/cache';
import { resolveApiBaseUrl } from '@/utils/server';

beforeEach(() => {
  uniMock.reset();
});

test('parseJoinQr：解析合法 join / invite payload（码转大写）', () => {
  const join = buildJoinQrPayload({
    kind: 'join',
    server: 'ws://monitor.example/ws',
    code: 'abc234',
    name: '妈妈',
  });
  assert.deepEqual(parseJoinQr(join), {
    kind: 'join',
    server: 'ws://monitor.example/ws',
    code: 'ABC234',
    name: '妈妈',
  });

  const invite = JSON.stringify({
    app: 'babymonitor',
    kind: 'invite',
    server: 'wss://monitor.example/ws',
    code: 'xyz789',
  });
  assert.deepEqual(parseJoinQr(invite), {
    kind: 'invite',
    server: 'wss://monitor.example/ws',
    code: 'XYZ789',
    name: undefined,
  });
});

test('parseJoinQr：旧版纯地址码识别为 legacy', () => {
  assert.deepEqual(parseJoinQr('ws://monitor.example/ws'), { kind: 'legacy' });
  assert.deepEqual(parseJoinQr('wss://monitor.example/ws'), { kind: 'legacy' });
});

test('parseJoinQr：非法内容返回 invalid', () => {
  assert.deepEqual(parseJoinQr('not-json'), { kind: 'invalid' });
  assert.deepEqual(parseJoinQr('{}'), { kind: 'invalid' });
  // server 不是 ws(s)://
  assert.deepEqual(parseJoinQr(JSON.stringify({
    app: 'babymonitor',
    kind: 'join',
    server: 'http://monitor.example/ws',
    code: 'ABC234',
  })), { kind: 'invalid' });
  // code 为空
  assert.deepEqual(parseJoinQr(JSON.stringify({
    app: 'babymonitor',
    kind: 'join',
    server: 'ws://monitor.example/ws',
    code: '',
  })), { kind: 'invalid' });
});

test('extractJoinCode：带标签优先，其次首个独立 6 位码', () => {
  assert.equal(extractJoinCode('分享码：AB23CD'), 'AB23CD');
  assert.equal(extractJoinCode('邀请码: ab23cd'), 'AB23CD');
  assert.equal(extractJoinCode('快来一起看宝宝 AB23CD'), 'AB23CD');
  assert.equal(extractJoinCode('没有加入码'), '');
  assert.equal(extractJoinCode('ABC'), '');
});

test('maskPhone：手机号脱敏与非法输入', () => {
  assert.equal(maskPhone('13800138000'), '138****8000');
  assert.equal(maskPhone('138-0013-8000'), '138****8000');
  assert.equal(maskPhone('12345'), '');
  assert.equal(maskPhone(''), '');
});

test('toApiBase：ws(s) 地址转 REST 同源基址', () => {
  assert.equal(toApiBase('wss://monitor.example/ws'), 'https://monitor.example');
  assert.equal(toApiBase('ws://monitor.example:3001/ws/'), 'http://monitor.example:3001');
  assert.equal(toApiBase('ws://monitor.example:3001'), 'http://monitor.example:3001');
});

test('resolveApiBaseUrl：已配对地址优先于环境变量', () => {
  uniMock.seed(CACHE_KEY.PAIRED_SERVER_URL, 'ws://monitor.example:3001/ws');
  assert.equal(resolveApiBaseUrl(), 'http://monitor.example:3001');
});

test('avatarInitial / formatJoinedAt / familyErrorMessage', () => {
  assert.equal(avatarInitial('  宝宝'), '宝');
  assert.equal(avatarInitial('alice'), 'A');
  assert.equal(avatarInitial(''), '家');

  const now = Date.now();
  assert.equal(formatJoinedAt(now), '今天加入');
  assert.equal(formatJoinedAt(now - 86_400_000), '1 天前加入');
  assert.equal(formatJoinedAt(now - 2 * 86_400_000), '2 天前加入');

  assert.equal(familyErrorMessage(new Error('服务端文案')), '服务端文案');
  assert.equal(familyErrorMessage({}), '网络异常，请稍后再试');
});
