import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { beforeEach, test } from 'node:test';
import { uniMock } from './helpers/uni';
import { CACHE_KEY } from '@/constants/cache';
import { downloadFirmwareLocal, ensureDeviceToken, probeDevice, pushFirmwareToDevice } from '@/utils/firmwarePush';

const DEVICE_IP = '192.168.1.50';
const DEVICE_TOKEN = 'device-token-for-test';
const SERVER_HTTP = 'http://monitor.example:3001';
const SERVER_WS = 'ws://monitor.example:3001/ws';

function sha256Hex(buf: ArrayBuffer): string {
  return createHash('sha256').update(new Uint8Array(buf)).digest('hex');
}

function makeImage(size: number): ArrayBuffer {
  const buf = new ArrayBuffer(size);
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < size; i++)
    bytes[i] = (i * 31 + 7) % 256;
  return buf;
}

beforeEach(() => {
  uniMock.reset();
  uniMock.seed(CACHE_KEY.DEVICE_TOKEN, DEVICE_TOKEN);
  uniMock.seed(CACHE_KEY.PAIRED_SERVER_URL, SERVER_WS);
});

/* ------------------------------ ensureDeviceToken ------------------------------ */

test('ensureDeviceToken：无缓存时向默认服务器请求并写缓存', async () => {
  uniMock.reset();
  uniMock.seed(CACHE_KEY.PAIRED_SERVER_URL, SERVER_WS);
  uniMock.seed(CACHE_KEY.FAMILY_OWNER, { token: 'family-token', name: 'owner' });
  let seenUrl = '';
  let seenHeader: Record<string, string> | undefined;
  uniMock.handleRequest((opt) => {
    seenUrl = opt.url;
    seenHeader = opt.header;
    opt.success?.({ statusCode: 200, data: { data: { token: 'fresh-device-token' } } });
  });

  assert.equal(await ensureDeviceToken(), 'fresh-device-token');
  assert.equal(seenUrl, `${SERVER_HTTP}/api/baby/device-token`);
  assert.equal(seenHeader?.['X-Family-Token'], 'family-token');
  assert.equal(uniMock.peek(CACHE_KEY.DEVICE_TOKEN), 'fresh-device-token');
});

test('ensureDeviceToken：默认服务器命中本机缓存时不再发请求', async () => {
  let requests = 0;
  uniMock.handleRequest(() => {
    requests++;
  });
  assert.equal(await ensureDeviceToken(), DEVICE_TOKEN);
  assert.equal(requests, 0);
});

test('ensureDeviceToken：force=true 忽略缓存强制重取并更新缓存', async () => {
  let requests = 0;
  uniMock.handleRequest((opt) => {
    requests++;
    assert.equal(opt.url, `${SERVER_HTTP}/api/baby/device-token`);
    opt.success?.({ statusCode: 200, data: { data: { token: 'rotated-device-token' } } });
  });

  assert.equal(await ensureDeviceToken(true), 'rotated-device-token');
  assert.equal(requests, 1);
  assert.equal(uniMock.peek(CACHE_KEY.DEVICE_TOKEN), 'rotated-device-token');
});

test('ensureDeviceToken：指定非默认服务器时忽略本机缓存且不污染默认缓存', async () => {
  const seenUrls: string[] = [];
  uniMock.handleRequest((opt) => {
    seenUrls.push(opt.url);
    opt.success?.({ statusCode: 200, data: { data: { token: 'new-server-token' } } });
  });

  // 传入 ws 地址：内部转成 REST 基址，且不把默认服务器的旧缓存当新服务器令牌返回
  const token = await ensureDeviceToken(false, 'ws://other.example:3001/ws');
  assert.equal(token, 'new-server-token');
  assert.deepEqual(seenUrls, ['http://other.example:3001/api/baby/device-token']);
  // 默认服务器缓存保持旧值，不被新服务器令牌覆盖
  assert.equal(uniMock.peek(CACHE_KEY.DEVICE_TOKEN), DEVICE_TOKEN);
  // 再取默认服务器令牌仍命中旧缓存，不再发请求
  assert.equal(await ensureDeviceToken(), DEVICE_TOKEN);
  assert.equal(seenUrls.length, 1);
});

test('ensureDeviceToken：指定非默认服务器请求失败返回空串而非本机旧缓存', async () => {
  uniMock.handleRequest((opt) => {
    opt.fail?.({ errMsg: 'request:fail timeout' });
  });

  assert.equal(await ensureDeviceToken(false, 'http://new.example:3001'), '');
  assert.equal(uniMock.peek(CACHE_KEY.DEVICE_TOKEN), DEVICE_TOKEN);
});

test('ensureDeviceToken：非默认服务器 force=true 不清掉默认服务器缓存', async () => {
  let requests = 0;
  uniMock.handleRequest((opt) => {
    requests++;
    assert.equal(opt.url, 'http://new.example:3001/api/baby/device-token');
    opt.success?.({ statusCode: 200, data: { data: { token: 'new-server-token' } } });
  });

  assert.equal(await ensureDeviceToken(true, 'http://new.example:3001'), 'new-server-token');
  assert.equal(requests, 1);
  assert.equal(uniMock.peek(CACHE_KEY.DEVICE_TOKEN), DEVICE_TOKEN);
});

/* ------------------------------ probeDevice ------------------------------ */

test('probeDevice：200 返回 ok，且带设备令牌访问 /ota/state', async () => {
  let seenUrl = '';
  let seenToken = '';
  uniMock.handleRequest((opt) => {
    seenUrl = opt.url;
    seenToken = opt.header?.['X-Device-Token'] ?? '';
    opt.success?.({ statusCode: 200, data: '{}' });
  });
  assert.equal(await probeDevice(DEVICE_IP, DEVICE_TOKEN), 'ok');
  assert.equal(seenUrl, `http://${DEVICE_IP}/ota/state`);
  assert.equal(seenToken, DEVICE_TOKEN);
});

test('probeDevice：401 → unauthorized，404 → no_endpoint（语义必须分开）', async () => {
  let statusCode = 401;
  uniMock.handleRequest((opt) => {
    opt.success?.({ statusCode, data: '' });
  });
  assert.equal(await probeDevice(DEVICE_IP, DEVICE_TOKEN), 'unauthorized');
  statusCode = 404;
  assert.equal(await probeDevice(DEVICE_IP, DEVICE_TOKEN), 'no_endpoint');
});

test('probeDevice：断网/请求失败 → unreachable', async () => {
  uniMock.handleRequest((opt) => {
    opt.fail?.({ errMsg: 'request:fail timeout' });
  });
  assert.equal(await probeDevice(DEVICE_IP, DEVICE_TOKEN), 'unreachable');
});

/* -------------------------- downloadFirmwareLocal ------------------------- */

test('downloadFirmwareLocal：64KB Range 分段下载、汇报进度并校验完整镜像', async () => {
  const image = makeImage(150_000);
  const manifest = { version: '1.2.3', size: image.byteLength, sha256: sha256Hex(image) };
  const ranges: string[] = [];
  uniMock.handleRequest((opt) => {
    assert.equal(opt.method, 'GET');
    assert.equal(opt.url, `${SERVER_HTTP}/api/ota/firmware.bin`);
    assert.equal(opt.responseType, 'arraybuffer');
    assert.equal(opt.header?.Authorization, `Bearer ${DEVICE_TOKEN}`);
    assert.equal(opt.header?.['Accept-Encoding'], 'identity');
    const range = opt.header?.Range ?? '';
    ranges.push(range);
    const m = /^bytes=(\d+)-(\d+)$/.exec(range);
    assert.ok(m, `unexpected Range header: ${range}`);
    const start = Number(m[1]);
    const end = Number(m[2]);
    opt.success?.({ statusCode: 206, data: image.slice(start, end + 1) });
  });

  const progress: string[] = [];
  const result = await downloadFirmwareLocal(manifest, (p) => {
    progress.push(`${p.phase}:${p.done}/${p.total}`);
  });

  assert.equal(result.byteLength, image.byteLength);
  assert.deepEqual(new Uint8Array(result), new Uint8Array(image));
  assert.deepEqual(ranges, ['bytes=0-65535', 'bytes=65536-131071', 'bytes=131072-149999']);
  assert.deepEqual(progress, [
    'download:65536/150000',
    'download:131072/150000',
    'download:150000/150000',
  ]);
});

test('downloadFirmwareLocal：首段完成后取消 → 抛 cancelled 且不再发下一段', async () => {
  const image = makeImage(200_000);
  const manifest = { version: '1.2.3', size: image.byteLength, sha256: sha256Hex(image) };
  let cancelled = false;
  let requests = 0;
  uniMock.handleRequest((opt) => {
    requests++;
    opt.success?.({ statusCode: 206, data: image.slice(0, 65536) });
    cancelled = true;
  });

  await assert.rejects(
    () => downloadFirmwareLocal(manifest, () => {}, () => cancelled),
    /cancelled/,
  );
  assert.equal(requests, 1);
});

/* -------------------------- pushFirmwareToDevice ------------------------- */

function installOtaMock(handlers?: {
  onChunk?: (chunkIndex: number, opt: { data?: unknown; header?: Record<string, string> }, ok: (data?: unknown) => void, fail: (msg: string) => void) => boolean;
  onBegin?: (opt: { header?: Record<string, string> }) => void;
}) {
  const state = { chunks: 0, aborts: 0, ends: 0 };
  uniMock.handleRequest((opt) => {
    if (opt.url.endsWith('/ota/begin')) {
      handlers?.onBegin?.(opt);
      opt.success?.({ statusCode: 200, data: { ok: true } });
      return;
    }
    if (opt.url.endsWith('/ota/chunk')) {
      const index = state.chunks++;
      const ok = (data: unknown = { ok: true }) => opt.success?.({ statusCode: 200, data });
      const fail = (msg: string) => opt.fail?.({ errMsg: msg });
      if (handlers?.onChunk?.(index, opt, ok, fail) === false)
        return;
      ok();
      return;
    }
    if (opt.url.endsWith('/ota/end')) {
      state.ends++;
      opt.success?.({ statusCode: 200, data: { ok: true } });
      return;
    }
    if (opt.url.endsWith('/ota/abort')) {
      state.aborts++;
      opt.success?.({ statusCode: 200, data: { ok: true } });
      return;
    }
    opt.fail?.({ errMsg: `unexpected url: ${opt.url}` });
  });
  return state;
}

test('pushFirmwareToDevice：32KB 分片顺序推送并完成校验', async () => {
  const image = makeImage(70_000);
  const manifest = { version: '1.2.3', size: image.byteLength, sha256: sha256Hex(image) };
  const chunkSizes: number[] = [];
  const chunkOffsets: string[] = [];
  let beginHeader: Record<string, string> | undefined;

  const state = installOtaMock({
    onBegin: (opt) => { beginHeader = opt.header; },
    onChunk: (_index, opt) => {
      chunkSizes.push((opt.data as ArrayBuffer).byteLength);
      chunkOffsets.push(opt.header?.['X-Chunk-Offset'] ?? '');
      assert.equal(opt.header?.['Content-Type'], 'application/octet-stream');
      assert.equal(opt.header?.['X-Device-Token'], DEVICE_TOKEN);
      return true;
    },
  });

  const progress: string[] = [];
  const result = await pushFirmwareToDevice(DEVICE_IP, manifest, image, (p) => {
    progress.push(p.phase);
  });

  assert.deepEqual(result, { ok: true });
  assert.equal(beginHeader?.['X-Fw-Version'], '1.2.3');
  assert.equal(beginHeader?.['X-Fw-Size'], String(image.byteLength));
  assert.equal(beginHeader?.['X-Fw-Sha256'], manifest.sha256);
  assert.deepEqual(chunkSizes, [32768, 32768, 4464]);
  assert.deepEqual(chunkOffsets, ['0', '32768', '65536']);
  assert.equal(state.ends, 1);
  assert.equal(state.aborts, 0);
  assert.deepEqual(progress, ['push', 'push', 'push', 'verify']);
});

test('pushFirmwareToDevice：中途取消自动补发 /ota/abort', async () => {
  const image = makeImage(100_000);
  const manifest = { version: '1.2.3', size: image.byteLength, sha256: sha256Hex(image) };
  let cancelled = false;

  const state = installOtaMock({
    onChunk: () => {
      cancelled = true; // 第一片成功后用户取消
      return true;
    },
  });

  const result = await pushFirmwareToDevice(DEVICE_IP, manifest, image, () => {}, () => cancelled);
  assert.deepEqual(result, { ok: false, error: 'cancelled' });
  assert.equal(state.chunks, 1);
  assert.equal(state.aborts, 1);
});

test('pushFirmwareToDevice：chunk 板侧失败自动补发 /ota/abort', async () => {
  const image = makeImage(70_000);
  const manifest = { version: '1.2.3', size: image.byteLength, sha256: sha256Hex(image) };
  let failedOnce = false;

  const state = installOtaMock({
    onChunk: (_index, _opt, ok, fail) => {
      if (!failedOnce) {
        failedOnce = true;
        ok({ ok: true });
        return false;
      }
      // 第二片板侧报错
      ok({ ok: false, err: 'flash_error' });
      return false;
    },
  });

  const result = await pushFirmwareToDevice(DEVICE_IP, manifest, image, () => {});
  assert.deepEqual(result, { ok: false, error: 'flash_error' });
  assert.equal(state.chunks, 2);
  assert.equal(state.aborts, 1);
});

test('pushFirmwareToDevice：chunk 网络失败自动补发 /ota/abort', async () => {
  const image = makeImage(70_000);
  const manifest = { version: '1.2.3', size: image.byteLength, sha256: sha256Hex(image) };
  let failedOnce = false;

  const state = installOtaMock({
    onChunk: (_index, _opt, ok, fail) => {
      if (!failedOnce) {
        failedOnce = true;
        ok({ ok: true });
        return false;
      }
      fail('request:fail timeout');
      return false;
    },
  });

  const result = await pushFirmwareToDevice(DEVICE_IP, manifest, image, () => {});
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /^chunk_net@32768:/);
  assert.equal(state.aborts, 1);
});
