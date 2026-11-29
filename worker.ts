/**
 * Cloudflare Worker with Static Assets & API Routes
 * Handles Resend OTP delivery, Cloudflare D1 sessions & cross-device data sync, and static assets
 */

import {
  CloudEnv,
  handleGetSession,
  handleLogout,
  handleOtpRequest,
  handleOtpVerify,
  handleSyncGet,
  handleSyncPost
} from './server-lib/d1Sync';

export default {
  async fetch(request: Request, env: CloudEnv): Promise<Response> {
    const url = new URL(request.url);

    // 1. Auth & OTP API routes
    if (url.pathname === '/api/auth/otp/request' && request.method === 'POST') {
      return handleOtpRequest(request, env);
    }

    if (url.pathname === '/api/auth/otp/verify' && request.method === 'POST') {
      return handleOtpVerify(request, env);
    }

    if (url.pathname === '/api/auth/session' && request.method === 'GET') {
      return handleGetSession(request, env);
    }

    if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
      return handleLogout(request, env);
    }

    // 2. Cross-Device D1 Sync routes
    if (url.pathname === '/api/sync' && request.method === 'GET') {
      return handleSyncGet(request, env);
    }

    if (url.pathname === '/api/sync' && request.method === 'POST') {
      return handleSyncPost(request, env);
    }

    // 3. Static SPA assets (Vite dist)
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('Not Found', { status: 404 });
  }
};
