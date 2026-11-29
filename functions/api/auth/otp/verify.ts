/**
 * Cloudflare Pages Function: POST /api/auth/otp/verify
 * Xác thực mã OTP trên Cloudflare D1 và khởi tạo phiên đăng nhập đồng bộ đám mây
 */

import { CloudEnv, handleOtpVerify } from '../../../../server-lib/d1Sync';

export async function onRequestPost(context: { request: Request; env: CloudEnv }) {
  return handleOtpVerify(context.request, context.env);
}
