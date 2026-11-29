/**
 * Cloudflare Pages Function: POST /api/auth/logout
 * Thu hồi phiên đăng nhập đám mây trên Cloudflare D1 và xóa cookie phiên
 */

import { CloudEnv, handleLogout } from '../../../server-lib/d1Sync';

export async function onRequestPost(context: { request: Request; env: CloudEnv }) {
  return handleLogout(context.request, context.env);
}
