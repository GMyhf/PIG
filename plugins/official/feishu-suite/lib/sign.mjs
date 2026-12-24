import crypto from 'node:crypto';

/**
 * 飞书自定义群机器人签名算法：
 * stringToSign = `${timestamp}\n${secret}`
 * 以 stringToSign 作为 HMAC-SHA256 的 key，对空字符串做 HMAC 后 base64 编码。
 * 注意：飞书自定义机器人协议中 timestamp 参数官方兼容 string 或 number，
 * 本插件统一以 String(ts)（秒级字符串）发送，与测试模拟服务器保持一致。
 */
export function computeFeishuSign(secret, timestampSec) {
  const stringToSign = `${timestampSec}\n${secret}`;
  return crypto.createHmac('sha256', stringToSign).update('').digest('base64');
}
