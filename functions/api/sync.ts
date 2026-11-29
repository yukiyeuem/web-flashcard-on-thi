/**
 * Cloudflare Pages Function: GET & POST /api/sync
 * Đồng bộ dữ liệu học tập (chứng chỉ, chủ đề, câu hỏi, tiến độ SM-2, bài thi thử) giữa máy tính và điện thoại qua Cloudflare D1
 */

import { CloudEnv, handleSyncGet, handleSyncPost } from '../../server-lib/d1Sync';

export async function onRequestGet(context: { request: Request; env: CloudEnv }) {
  return handleSyncGet(context.request, context.env);
}

export async function onRequestPost(context: { request: Request; env: CloudEnv }) {
  return handleSyncPost(context.request, context.env);
}
