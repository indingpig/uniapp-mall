import type { ApiResponse } from './type';
import { familyTokenHeader } from '@/utils/family';
import http from '@/utils/request';
import { resolveBuiltinApiBaseUrl } from '@/utils/server';
import { joinURL } from '@/utils/tools';

/* ------------------------------------------------------------------ */
/*  登录 / 注册 / 登出 API（方案-登录注册与手机白名单.md §3.4，v1.1.29）  */
/*                                                                     */
/*  POST /api/auth/register         { name, phone, password, setupCode } */
/*  POST /api/auth/login            { phone, password }                  */
/*  POST /api/auth/logout           （X-Family-Token，吊销当前设备会话）   */
/*  POST /api/auth/change-password  { oldPassword, newPassword }         */
/*                                  （X-Family-Token，v1.1.38 弹框 31）   */
/*  成功：{ code:0, data:{ token, name, role:'owner', hasDevice,          */
/*         phoneMasked? } }                                              */
/*  失败：HTTP 4xx/5xx + 业务码（api/type.ts：AUTH_FAILED /              */
/*  PHONE_REGISTERED / PHONE_NOT_ALLOWED / SETUP_CODE_INVALID /          */
/*  RATE_LIMITED / AUTH_UNAVAILABLE），客户端据此映射字段级错误；          */
/*  其余一律表单级红条展示                                               */
/* ------------------------------------------------------------------ */

export interface AuthSuccessData {
  /** 账号会话凭证（owner tokens 数组中的一条，多端共存互不踢） */
  token: string;
  /** 用户称呼（注册页填写 / 登录页回显用） */
  name: string;
  role: 'owner';
  /** 服务端已有设备在线或历史采样：多端登录的新手机据此直接进仪表盘或停在「去配对设备」 */
  hasDevice: boolean;
  /** 脱敏手机号 `138****8000`（前 3 后 4，v1.1.38 29 身份卡展示用；旧 server 缺失） */
  phoneMasked?: string;
}

/** 归一后的鉴权错误：code 可据此映射字段级错误，message 为用户可读文案 */
export interface AuthError {
  code?: string;
  message: string;
}

/**
 * 请求层对 HTTP 4xx/5xx 会把错误体挂在 err.data（见 createRequest.ts），
 * 这里把各种抛错形态归一成 { code, message }，页面不再各自摸错误结构。
 * message 为空或裸「HTTP 5xx」（未配对 server 时 dev 兜底/网关裸响应）则返回空串，
 * 由页面落到「网络异常」兜底文案，不把状态码直接怼给用户
 */
export function authErrorOf(err: unknown): AuthError {
  const data = (err as { data?: { code?: string; message?: string } } | undefined)?.data;
  const raw = (err instanceof Error ? err.message : '') || data?.message || '';
  const message = /^HTTP \d{3}$/.test(raw) ? '' : raw;
  return { code: data?.code, message };
}

function unwrap<T>(p: Promise<ApiResponse<T>>): Promise<T> {
  return p.then(res => res.data);
}

/**
 * 引导类接口统一走**内置正式服务器**（不经配对存储）：注册/登录发生在配对
 * 建立之前，PAIRED_SERVER_URL 可能是残留的旧局域网/失效地址。VITE_WS_URL
 * 为空时（H5 dev）返回相对路径走 vite 代理。
 */
function authUrl(path: string): string {
  const base = resolveBuiltinApiBaseUrl();
  return base ? joinURL(base, path) : path;
}

/** 白名单所有者注册（后台口令一次性开关由服务端 OWNER_SETUP_CODE_ONETIME 控制） */
export function registerAccount(name: string, phone: string, password: string, setupCode: string): Promise<AuthSuccessData> {
  return unwrap(http.request({
    url: authUrl('/api/auth/register'),
    method: 'POST',
    data: { name, phone, password, setupCode },
  }));
}

/** 手机号 + 密码登录（多端共存：签发新 token，不踢旧设备） */
export function loginByPassword(phone: string, password: string): Promise<AuthSuccessData> {
  return unwrap(http.request({
    url: authUrl('/api/auth/login'),
    method: 'POST',
    data: { phone, password },
  }));
}

/** 退出登录：仅吊销当前设备 token，其他已登录设备不受影响 */
export function logoutAccount(): Promise<null> {
  return unwrap(http.request({
    url: authUrl('/api/auth/logout'),
    method: 'POST',
    headers: familyTokenHeader(),
  }));
}

/**
 * 所有者改密码（设计规范 v1.1.38 弹框 31）。服务端成功后**保留当前设备会话、
 * 吊销其他全部设备**；旧密错误返回 403 + AUTH_FAILED（刻意不用 401，防止触发
 * 全局清身份），调用方据 authErrorOf(err).code === 'AUTH_FAILED' 就地标红旧密码框
 */
export function changePassword(oldPassword: string, newPassword: string): Promise<null> {
  return unwrap(http.request({
    url: authUrl('/api/auth/change-password'),
    method: 'POST',
    headers: familyTokenHeader(),
    data: { oldPassword, newPassword },
  }));
}
