/* ================================================================== */
/*  HMS fetch 预载桩（经 node --import 注入 server 子进程）              */
/*                                                                     */
/*  作用：把子进程的 global fetch 换成华为 OAuth + Push API 的替身，使   */
/*  「哭声 → HMS 离线推送」分发链路的契约测试绝不触达真实华为接口。      */
/*  每次调用追加一行 JSON 到 $HMS_STUB_LOG，测试据此断言「发了/没发」。  */
/*  body 归一化：JSON 请求体解析成对象写入（测试按字段断言），表单/其他   */
/*  保持原始字符串。                                                    */
/*                                                                     */
/*  约定（测试专用占位值，非真实凭据）：消息 token 等于 PRUNE_TOKEN 时    */
/*  回 80300007（token 失效），否则回 80000000（受理成功）。              */
/* ================================================================== */

import { appendFileSync } from 'node:fs';

const LOG = process.env.HMS_STUB_LOG;
/* 探针：模块加载即写一行（带 pid），测试据此区分「--import 未生效」与「预载了
   但 fetch 覆盖未生效 / 预载进了错误进程」 */
appendFileSync(LOG, `${JSON.stringify({ url: '__STUB_LOADED__', pid: process.pid, body: null, auth: '' })}\n`);
const PRUNE_TOKEN = 'STUB-PRUNE-ME-TOKEN-000000000000';
const JSON_HEADERS = { 'content-type': 'application/json; charset=UTF-8' };

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

/** 请求体归一化：JSON 字符串 → 对象（便于测试按字段断言）；其余原样 */
function normalizeBody(init) {
  const raw = init.body;
  if (typeof raw !== 'string') return null;
  const isJson = String(init.headers?.['content-type'] ?? init.headers?.['Content-Type'] ?? '').includes('application/json');
  if (!isJson) return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const headers = init.headers || {};
  appendFileSync(LOG, `${JSON.stringify({
    url: u,
    body: normalizeBody(init),
    auth: headers.Authorization ?? '',
  })}\n`);

  if (u.startsWith('https://oauth-login.cloud.huawei.com/')) {
    return json(200, { access_token: 'stub-oauth-access-token', expires_in: 3600 });
  }
  if (u.includes('/messages:send')) {
    const body = normalizeBody(init);
    const token = body?.message?.token?.[0];
    if (token === PRUNE_TOKEN) {
      return json(200, { code: '80300007', msg: 'Request Ok', requestId: 'stub' });
    }
    return json(200, { code: '80000000', msg: 'Request Ok', requestId: 'stub' });
  }
  return json(500, { code: 'STUB_UNEXPECTED_URL' });
};
