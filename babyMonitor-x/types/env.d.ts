/// <reference types="@dcloudio/types" />

interface ImportMetaEnv {
  /** 与旧版 vite/client 的 any 口径对齐：缺失时运行时为 undefined，调用方按空值兜底 */
  readonly VITE_API_BASE_URL: string;
  readonly VITE_WS_URL: string;
}

interface ImportMeta {
  readonly env?: ImportMetaEnv;
}
