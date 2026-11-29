/* ================================================================== */
/*  限流测试（方案-登录注册与手机白名单.md §3.6 / §6.1 第 3 条）            */
/*                                                                     */
/*  覆盖：登录/注册双层限流（「IP + 手机号」与按 IP）与 /family/join 的    */
/*        IP 限流，全部 429 RATE_LIMITED。小阈值（3/6）保证用例快速。      */
/*  注意：login 与 register 共用同一组限流实例（同一攻击者交替打两个端点    */
/*  不该拿到双倍配额），用例按手机号拆分各自计数。                          */
/* ================================================================== */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTH_SECRET,
  OWNER_PASSWORD,
  OWNER_PHONE,
  OWNER_PHONE_2,
  OWNER_SETUP_CODE,
  jsonPost,
  makeDataDir,
  randomPort,
  removeDataDir,
  startServer,
} from './helpers.mjs';

describe('认证与加入接口限流', () => {
  let server;
  let dataDir;

  before(async () => {
    dataDir = makeDataDir('babycry-ratelimit-');
    server = await startServer({
      port: randomPort(),
      dataDir,
      env: {
        OWNER_PHONE_WHITELIST: `${OWNER_PHONE},${OWNER_PHONE_2}`,
        OWNER_SETUP_CODE,
        AUTH_SECRET,
        OWNER_SETUP_CODE_ONETIME: 'false',
        AUTH_RATE_LIMIT_MAX: '3',
        AUTH_RATE_LIMIT_IP_MAX: '6',
      },
    });
  });

  after(() => {
    server.close();
    removeDataDir(dataDir);
  });

  it('登录：错误密码 ×3 → 403，第 4 次 → 429 RATE_LIMITED（IP+手机号层）', async () => {
    for (let i = 0; i < 3; i++) {
      const r = await jsonPost(server.base, '/api/auth/login', { phone: OWNER_PHONE, password: 'WrongPass0rd' });
      assert.equal(r.status, 403, `第 ${i + 1} 次应正常返回 403`);
      assert.equal(r.body.code, 'AUTH_FAILED');
    }
    const blocked = await jsonPost(server.base, '/api/auth/login', { phone: OWNER_PHONE, password: 'WrongPass0rd' });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.code, 'RATE_LIMITED');
    assert.ok(blocked.body.message);
  });

  it('注册：错误口令 ×3（另一手机号）→ 400，第 4 次 → 429（认证端点共用配额，按号计数）', async () => {
    for (let i = 0; i < 3; i++) {
      const r = await jsonPost(server.base, '/api/auth/register', {
        name: '测试员', phone: OWNER_PHONE_2, password: OWNER_PASSWORD, setupCode: 'wrong-code',
      });
      assert.equal(r.status, 400, `第 ${i + 1} 次应正常返回 400`);
      assert.equal(r.body.code, 'SETUP_CODE_INVALID');
    }
    const blocked = await jsonPost(server.base, '/api/auth/register', {
      name: '测试员', phone: OWNER_PHONE_2, password: OWNER_PASSWORD, setupCode: 'wrong-code',
    });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.code, 'RATE_LIMITED');
  });

  it('换手机号绕不过 IP 层：IP 总上限到达后任何认证请求都 429', async () => {
    // 前两个用例已把 IP 计数推到 6 = 上限；换一个「IP + 手机号」维度的全新号码也放不进去
    const r = await jsonPost(server.base, '/api/auth/login', { phone: '13600136000', password: 'WrongPass0rd' });
    assert.equal(r.status, 429);
    assert.equal(r.body.code, 'RATE_LIMITED');
  });

  it('/api/family/join：无效码 ×6 → 400，第 7 次 → 429（独立 IP 限流）', async () => {
    for (let i = 0; i < 6; i++) {
      const r = await jsonPost(server.base, '/api/family/join', { code: 'ZZZZZZ', name: '家人' });
      assert.equal(r.status, 400, `第 ${i + 1} 次应正常返回 400`);
      assert.equal(r.body.code, 'JOIN_CODE_EXPIRED');
    }
    const blocked = await jsonPost(server.base, '/api/family/join', { code: 'ZZZZZZ', name: '家人' });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.code, 'RATE_LIMITED');
    assert.ok(blocked.body.message);
  });

  it('限流响应恒为 JSON 错误信封（2xx ⟺ code:0 契约不受影响）', async () => {
    const r = await jsonPost(server.base, '/api/family/join', { code: 'ZZZZZZ', name: '家人' });
    assert.equal(r.status, 429);
    assert.match(r.contentType ?? '', /application\/json/);
    assert.notEqual(r.body.code, 0);
    assert.ok(r.body.message);
  });
});
