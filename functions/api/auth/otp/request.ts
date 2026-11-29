/**
 * Cloudflare Pages Function: POST /api/auth/otp/request
 * Gửi mã OTP xác thực qua Resend API và lưu vào Cloudflare D1
 */

import { CloudEnv, handleOtpRequest } from '../../../../server-lib/d1Sync';

export async function onRequestPost(context: { request: Request; env: CloudEnv }) {
  return handleOtpRequest(context.request, context.env);
}
