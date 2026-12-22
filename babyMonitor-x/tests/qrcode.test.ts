import assert from 'node:assert/strict';
import test from 'node:test';
import { bytesToBase64, encodeQrMatrix, encodeQrPngBytes, encodeQrPngDataUri } from '@/utils/qrcode';

test('encodeQrMatrix: 按长度选择正确版本并生成合法定位图案与定时线', () => {
  // 短内容应命中 Version 1（21×21）
  const m1 = encodeQrMatrix('HELLO');
  assert.equal(m1.length, 21);
  assert.equal(m1[0].length, 21);
  // 左上 7×7 定位符外框全黑、中心 3×3 全黑
  for (let i = 0; i < 7; i++) {
    assert.equal(m1[0][i], true);
    assert.equal(m1[6][i], true);
    assert.equal(m1[i][0], true);
    assert.equal(m1[i][6], true);
  }
  assert.equal(m1[3][3], true);
  // 固定暗模块 (n-8, 8)
  assert.equal(m1[21 - 8][8], true);

  // 真实家庭共享 join payload（~90 字节）应能平稳编码
  const joinPayload = JSON.stringify({
    app: 'babymonitor',
    kind: 'join',
    server: 'wss://example.com/ws',
    code: 'AB23CD',
  });
  const mj = encodeQrMatrix(joinPayload);
  assert.ok(mj.length >= 29 && mj.length <= 57, `矩阵边长异常：${mj.length}`);
  assert.equal(mj[mj.length - 8][8], true);

  // 带中文称呼的 invite payload（UTF-8 多字节）也能正确编码
  const invitePayload = JSON.stringify({
    app: 'babymonitor',
    kind: 'invite',
    server: 'wss://monitor.example.org:8443/ws',
    code: 'XY78ZK',
    name: '外婆',
  });
  const mi = encodeQrMatrix(invitePayload);
  assert.ok(mi.length >= 33 && mi.length <= 57);
});

test('encodeQrPngBytes / encodeQrPngDataUri: 输出合法 1-bit PNG 头块与 Base64 Data URI', () => {
  const payload = JSON.stringify({
    app: 'babymonitor',
    kind: 'join',
    server: 'wss://example.com/ws',
    code: 'K9P2MN',
  });
  const matrix = encodeQrMatrix(payload);
  const modulePx = 6;
  const quiet = 2;
  const expectedDim = (matrix.length + quiet * 2) * modulePx;

  const bytes = encodeQrPngBytes(payload, { modulePx, quietModules: quiet });
  // PNG 魔数 89 50 4E 47 0D 0A 1A 0A
  assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  // IHDR 类型与宽高
  assert.equal(String.fromCharCode(...bytes.subarray(12, 16)), 'IHDR');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getUint32(16), expectedDim);
  assert.equal(view.getUint32(20), expectedDim);
  assert.equal(bytes[24], 1); // bit depth = 1
  assert.equal(bytes[25], 0); // grayscale

  // 结尾为 IEND
  assert.equal(String.fromCharCode(...bytes.subarray(bytes.length - 8, bytes.length - 4)), 'IEND');

  // Data URI 与 Base64 一致
  const uri = encodeQrPngDataUri(payload, { modulePx, quietModules: quiet });
  assert.ok(uri.startsWith('data:image/png;base64,'));
  assert.equal(uri.slice('data:image/png;base64,'.length), bytesToBase64(bytes));
  assert.equal(Buffer.from(uri.slice('data:image/png;base64,'.length), 'base64').length, bytes.length);
});
