import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseWifiQr } from '@/utils/wifi';

test('parseWifiQr：标准 WPA 二维码', () => {
  assert.deepEqual(
    parseWifiQr('WIFI:T:WPA;S:MyHome;P:secret123;H:false;;'),
    { ssid: 'MyHome', password: 'secret123' },
  );
});

test('parseWifiQr：反斜杠转义（\\; \\: \\\\）', () => {
  assert.deepEqual(
    parseWifiQr('WIFI:S:Cafe\\;Net;P:p\\:ss\\\\1;;'),
    { ssid: 'Cafe;Net', password: 'p:ss\\1' },
  );
});

test('parseWifiQr：开放网络无密码 / 前缀大小写不敏感', () => {
  assert.deepEqual(
    parseWifiQr('wifi:T:nopass;S:OpenNet;;'),
    { ssid: 'OpenNet', password: '' },
  );
});

test('parseWifiQr：末尾省略分号也能解析', () => {
  assert.deepEqual(
    parseWifiQr('WIFI:S:NoSemi;P:123'),
    { ssid: 'NoSemi', password: '123' },
  );
});

test('parseWifiQr：非 WiFi 码 / 缺少 SSID 返回 null', () => {
  assert.equal(parseWifiQr(''), null);
  assert.equal(parseWifiQr('https://example.com'), null);
  assert.equal(parseWifiQr('WIFI:T:WPA;P:123;;'), null);
});
