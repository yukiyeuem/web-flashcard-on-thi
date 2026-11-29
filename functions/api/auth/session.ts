/**
 * Cloudflare Pages Function: GET /api/auth/session
 * Kiểm tra phiên đăng nhập đám mây hiện tại trên Cloudflare D1
 */

import { CloudEnv, handleGetSession } from '../../../server-lib/d1Sync';

export async function onRequestGet(context: { request: Request; env: CloudEnv }) {
  return handleGetSession(context.request, context.env);
}
