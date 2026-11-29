/**
 * 业务码：0 = 成功；字符串 = 失败原因（契约见《方案-接口状态码与业务码设计.md》§1.4）。
 * 客户端按「要做的事」分支：UNAUTHORIZED → 清身份引导重新登录/扫码加入；
 * 登录/注册的字段级错误码见下方 2026-11-29 白名单方案增量；其余展示 message。
 * DEVICE_OFFLINE 仅出现在 WS 错误帧（type:'error' 的 code 字段），不在 HTTP 响应里
 */
export type ApiErrorCode = 'BAD_REQUEST'
  | 'JOIN_CODE_EXPIRED'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL'
  | 'DEVICE_OFFLINE'
  /**
   * 手机号或密码不正确（HTTP 403）。刻意不走 401/UNAUTHORIZED——
   * 全局 401 收敛会清家庭身份并 reLaunch 首页，登录表单需要的是字段级报错而非被踢回
   */
  | 'AUTH_FAILED'
  /** 手机号已注册（HTTP 409，注册页标在手机号字段） */
  | 'PHONE_REGISTERED'
  /** 手机号未在所有者白名单内（HTTP 403，登录/注册页标在手机号字段） */
  | 'PHONE_NOT_ALLOWED'
  /** 后台口令不正确（HTTP 400，注册页标在后台口令字段） */
  | 'SETUP_CODE_INVALID'
  /** 触发限流（HTTP 429，表单级红条 / toast） */
  | 'RATE_LIMITED'
  /** 登录服务未配置（HTTP 503，表单级红条） */
  | 'AUTH_UNAVAILABLE';

/** 通用业务响应结构。不变量：2xx 当且仅当 code === 0（请求层已强制） */
export interface ApiResponse<T = unknown> {
  code: 0 | ApiErrorCode;
  message: string;
  data: T;
}

/** 业务错误 */
export interface ResponseError {
  code: ApiErrorCode;
  message: string;
  data?: unknown;
}
