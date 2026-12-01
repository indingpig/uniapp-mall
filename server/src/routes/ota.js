/* ================================================================== */
/*  OTA 固件下载路由（方案-OTA远程固件升级施工计划.md 阶段 1）            */
/*                                                                     */
/*  GET /api/ota/firmware.bin —— 仅供 ESP32 拉取固件镜像：                */
/*   - 鉴权只认 DEVICE_TOKEN（Bearer / X-Api-Key），不走 familyGuard，    */
/*     家人 token 与匿名一律 401                                          */
/*   - 响应头强制 octet-stream + 显式 Content-Length + no-store：         */
/*     Content-Length 是设备端「下载字节数 == 预期 size」校验的前提，      */
/*     no-store 防 CF/Caddy 缓存旧镜像                                    */
/*   - fs.createReadStream 流式下发，不整读进内存（镜像 ~2MB）            */
/*   - 每个 chunk 向 otaStore 回报进度（状态机内部节流广播给 App）        */
/* ================================================================== */

import { Router } from 'express';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { extractDeviceTokenFromRequest, verifyDeviceToken } from '../services/auth.js';
import { ApiError } from '../services/errors.js';
import { FIRMWARE_DIR, getManifest, updateDownloadProgress, markRebooting, markDownloadAborted } from '../services/otaStore.js';

/** 下载在途标志：单设备系统，同时只允许一条固件下载流（防并发下载污染进度） */
let downloadInFlight = false;

export function createOtaRoutes() {
  const router = Router();

  router.get('/firmware.bin', (req, res) => {
    // 设备令牌鉴权：与 WS 握手同一把 DEVICE_TOKEN、同一套提取逻辑
    if (!verifyDeviceToken(extractDeviceTokenFromRequest(req))) {
      throw new ApiError(401, '设备令牌无效或缺失', 'UNAUTHORIZED');
    }
    const manifest = getManifest();
    if (!manifest) {
      throw new ApiError(404, '暂无可用固件', 'NO_FIRMWARE');
    }

    // 上一条下载流还在途中（设备不会并发拉两次，出现即异常）→ 409 防重入。
    // 注意不能用 otaStore.isBusy() 判断：trigger 后状态机就是 triggered，
    // 本请求正是它等待的那次下载，自己拦自己
    if (downloadInFlight) {
      throw new ApiError(409, '固件下载正在进行中', 'OTA_IN_PROGRESS');
    }
    downloadInFlight = true;

    // manifest.file 已过单层文件名校验（无穿越字符），join 后即安全
    const filePath = join(FIRMWARE_DIR, manifest.file);
    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(manifest.size),
      'Cache-Control': 'no-store',
    });

    let sent = 0;
    let completed = false;
    const stream = createReadStream(filePath);

    stream.on('data', (chunk) => {
      sent += chunk.length;
      updateDownloadProgress(sent, manifest.size);
    });

    stream.on('end', () => {
      completed = true;
      if (sent === manifest.size) {
        markRebooting();   // 流完整发出 → 状态机进 rebooting（App 看到 100% → 重启中）
      }
    });

    // 客户端中途断开（设备侧失败自恢复路径）或读流错误 → 立即收敛 failed，
    // 不等 15s 看门狗；设备重连后会经 otaStatus 补报真实原因
    const settle = () => {
      if (completed) return;
      completed = true;
      markDownloadAborted();
    };
    stream.on('error', settle);
    res.on('close', settle);
    const release = () => {
      downloadInFlight = false;
    };
    stream.on('close', release);
    res.on('finish', release);

    stream.pipe(res);
  });

  return router;
}
