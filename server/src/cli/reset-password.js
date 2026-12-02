/* ================================================================== */
/*  运维命令：重置所有者密码（方案-登录注册与手机白名单.md §1.2 决策 5）    */
/*                                                                     */
/*  用法：node src/cli/reset-password.js <手机号>                        */
/*  行为：生成 12 位随机密码打印一次（仅显示这一次），更新哈希并清空该      */
/*        owner 全部会话 token —— 所有已登录设备被踢下线。                */
/*  红线：本命令只在服务器本地由管理员执行；不得把打印的密码写进任何文件。  */
/* ================================================================== */

import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { hashPassword, isWhitelistedPhone, isValidPhone, normalizePhone, phoneKey } from '../services/accounts.js';
import { familyStore } from '../services/familyStore.js';

/** 12 位随机密码（字母 + 数字，满足 validatePassword 规则） */
function genPassword() {
  // 去掉易混淆的 I/l/O/0/1
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(12);
  let out = '';
  for (const b of bytes) {
    out += alphabet[b % alphabet.length];
  }
  // 兜底保证「含字母和数字」
  if (!/[a-zA-Z]/.test(out)) {
    out = `a${out.slice(1)}`;
  }
  if (!/\d/.test(out)) {
    out = `${out.slice(0, 11)}7`;
  }
  return out;
}

const phone = normalizePhone(process.argv[2]);
if (!isValidPhone(phone)) {
  console.error('用法: node src/cli/reset-password.js <手机号>');
  console.error('手机号需为 1 开头的 11 位数字（空格/横线会自动忽略）');
  process.exit(1);
}
if (!isWhitelistedPhone(phone)) {
  console.error('❌ 该手机号不在所有者白名单内（OWNER_PHONE_WHITELIST），无法重置');
  process.exit(1);
}

const owner = familyStore.getOwnerByKey(phoneKey(phone));
if (!owner) {
  console.error('❌ 该手机号尚未注册所有者账号，无需重置（直接注册即可）');
  process.exit(1);
}

const password = genPassword();
familyStore.resetOwnerPassword(phoneKey(phone), hashPassword(password));

console.log('✅ 密码已重置，该所有者的全部已登录会话已吊销。');
console.log('');
console.log(`    新密码：${password}`);
console.log('');
console.log('⚠️ 此密码仅显示这一次，请立即通过安全渠道告知所有者；不要截图入库。');
