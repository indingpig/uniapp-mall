/**
 * WAV 文件保存（平台差异逻辑）
 *
 * 旧版 App 端依赖 5+ Runtime 的 Android 桥直写与文件系统 API（EMUI 上 Blob
 * 整块写会静默 0 字节，需分片与回读校验）；新工程统一
 * 把字节写入沉入 uts-wavrec.saveWavBase64 原生直写（Android 外部私有目录
 * Android/data/<pkg>/files/BabyCry），JS 侧只传 base64；iOS 空桩返回空串。
 * WEB 端保留浏览器下载。采集长录音优先走 uts-wavrec 原生流式录制，不经过本文件。
 */

// #ifdef APP
import { saveWavBase64 } from '@/uni_modules/uts-wavrec';
// #endif

export interface SaveWavCallbacks {
  /** 保存成功，where 为可读的位置描述 */
  onSaved: (where: string) => void;
  /** 保存失败或写文件异常 */
  onError: (msg: string) => void;
}

/** WEB 端下载所需的 DOM 最小类型（不打开全局 DOM lib，避免 App 侧误用 Web API） */
interface DownloadAnchor {
  href: string;
  download: string;
  click: () => void;
  remove: () => void;
}
interface WebDownloadGlobals {
  Blob: new (parts: unknown[], options?: { type?: string }) => unknown;
  URL: {
    createObjectURL: (blob: unknown) => string;
    revokeObjectURL: (url: string) => void;
  };
  document: {
    createElement: (tag: string) => DownloadAnchor;
    body: { appendChild: (node: DownloadAnchor) => void };
  };
}

function browserDownload(wav: ArrayBuffer, name: string): void {
  // #ifdef WEB
  const g = globalThis as unknown as WebDownloadGlobals;
  const blob = new g.Blob([wav], { type: 'audio/wav' });
  const a = g.document.createElement('a');
  a.href = g.URL.createObjectURL(blob);
  a.download = name;
  g.document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => g.URL.revokeObjectURL(a.href), 5000);
  // #endif
}

export function saveWavFile(wav: ArrayBuffer, name: string, cb: SaveWavCallbacks): void {
  // #ifdef APP
  try {
    const base64 = uni.arrayBufferToBase64(wav);
    const where = saveWavBase64(name, base64);
    if (where.length > 0) {
      cb.onSaved(where);
    }
    else {
      cb.onError('保存 WAV 失败（原生写入返回空）');
    }
  }
  catch (e) {
    cb.onError(`保存 WAV 失败: ${String(e)}`);
  }
  // #endif
  // #ifdef WEB
  try {
    browserDownload(wav, name);
    cb.onSaved('浏览器下载目录');
  }
  catch (e) {
    cb.onError(`保存 WAV 失败: ${String(e)}`);
  }
  // #endif
}
