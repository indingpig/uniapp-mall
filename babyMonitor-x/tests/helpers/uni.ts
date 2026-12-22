/**
 * Node 单测用的最小 uni 存储 mock。
 * 需要在被测模块之前导入（模块求值顺序按 import 声明顺序），
 * 因为部分模块（如 utils/family.ts）在顶层就会读取本地存储。
 */
const store = new Map<string, unknown>();
let getError: Error | null = null;
let setError: Error | null = null;

interface RequestOptions {
  url: string;
  method?: string;
  data?: unknown;
  header?: Record<string, string>;
  timeout?: number;
  responseType?: string;
  success?: (res: { statusCode: number; data?: unknown }) => void;
  fail?: (err: { errMsg: string }) => void;
  complete?: () => void;
}

type RequestHandler = (options: RequestOptions) => void;
let requestHandler: RequestHandler | null = null;

export const uniMock = {
  reset() {
    store.clear();
    getError = null;
    setError = null;
    requestHandler = null;
  },
  failGet(err: Error | null) {
    getError = err;
  },
  failSet(err: Error | null) {
    setError = err;
  },
  seed(key: string, value: unknown) {
    store.set(key, value);
  },
  peek(key: string) {
    return store.get(key);
  },
  /** 注入 uni.request 的响应逻辑（测试内按 url/header 决定 success/fail） */
  handleRequest(handler: RequestHandler) {
    requestHandler = handler;
  },
};

(globalThis as unknown as { uni: unknown }).uni = {
  getStorageSync(key: string) {
    if (getError)
      throw getError;
    /* 对齐真机语义：未命中的键返回空串 ''（不是 undefined） */
    return store.has(key) ? store.get(key) : '';
  },
  setStorageSync(key: string, value: unknown) {
    if (setError)
      throw setError;
    store.set(key, value);
  },
  removeStorageSync(key: string) {
    store.delete(key);
  },
  clearStorageSync() {
    store.clear();
  },
  showToast() {},
  reLaunch() {},
  request(options: RequestOptions) {
    if (requestHandler) {
      requestHandler(options);
      return;
    }
    options.fail?.({ errMsg: 'request:fail mock handler not configured' });
  },
};
