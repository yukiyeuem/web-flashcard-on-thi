/**
 * Shared Cloudflare D1 Auth, Session, and Cross-Device Sync Engine
 * Used by both Cloudflare Worker (worker.ts) and Cloudflare Pages Functions (functions/api/*)
 */

export interface CloudEnv {
  ASSETS?: { fetch: (request: Request) => Promise<Response> };
  DB?: {
    prepare: (query: string) => {
      bind: (...values: unknown[]) => {
        run: () => Promise<any>;
        first: <T = any>() => Promise<T | null>;
        all: <T = any>() => Promise<{ results: T[] }>;
      };
      run: () => Promise<any>;
    };
  };
  RESEND_API_KEY?: string;
  RESEND_FROM_EMAIL?: string;
  ADMIN_EMAIL?: string;
}

const SESSION_COOKIE_NAME = 'cf_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_OTP_ATTEMPTS = 5;
const MAX_SYNC_PAYLOAD_BYTES = 4 * 1024 * 1024; // 4 MB

function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders
    }
  });
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

async function sha256Hex(input: string): Promise<string> {
  const encoded = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return bytesToHex(new Uint8Array(digest));
}

function generateSecureToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function generateSecureOtpCode(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(100000 + (buf[0] % 900000));
}

function normalizeEmail(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

function parseCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

function extractSessionToken(request: Request): { token: string | null; viaCookie: boolean } {
  const authHeader = request.headers.get('Authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return { token, viaCookie: false };
  }
  const cookieToken = parseCookieValue(request.headers.get('Cookie'), SESSION_COOKIE_NAME);
  if (cookieToken) return { token: cookieToken, viaCookie: true };
  return { token: null, viaCookie: false };
}

function buildSessionCookie(request: Request, token: string, maxAgeSeconds: number): string {
  const url = new URL(request.url);
  const isHttps = url.protocol === 'https:';
  if (isHttps) {
    return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
  }
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

function verifyCsrfForCookieMutation(request: Request): boolean {
  // Custom header set by fetch requests cannot be forged by simple cross-site forms
  const customHeader = request.headers.get('X-Requested-With');
  if (customHeader === 'CertFlash') return true;

  const origin = request.headers.get('Origin');
  if (!origin) return false;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const expectedHost = (request.headers.get('X-Forwarded-Host') || request.headers.get('Host') || new URL(request.url).host).toLowerCase();
    return originHost === expectedHost;
  } catch {
    return false;
  }
}

function resolveUserIdForEmail(email: string, adminEmail: string): { userId: string; role: 'ADMIN' | 'USER'; name: string } {
  if (email === adminEmail) {
    return {
      userId: 'user-admin-huyhoang',
      role: 'ADMIN',
      name: 'Huy Hoàng (Lead Admin)'
    };
  }
  const safeSlug = email.replace(/[^a-z0-9]/g, '_').slice(0, 48);
  return {
    userId: `user-${safeSlug}`,
    role: 'USER',
    name: email.split('@')[0]
  };
}

let d1TablesEnsured = false;

/**
 * Automatically ensures required D1 tables exist (zero manual SQL migration needed)
 */
export async function ensureD1Tables(env: CloudEnv, force = false): Promise<void> {
  if (!env.DB) return;
  if (d1TablesEnsured && !force) return;

  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS otp_codes (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      code TEXT NOT NULL,
      purpose TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0
    )`
  ).run();

  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS user_sessions (
      token_hash TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'USER',
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      created_at INTEGER NOT NULL
    )`
  ).run();

  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS user_sync_state (
      email TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`
  ).run();

  d1TablesEnsured = true;
}

interface VerifiedSession {
  tokenHash: string;
  email: string;
  userId: string;
  role: 'ADMIN' | 'USER';
  viaCookie: boolean;
}

async function authenticateRequest(request: Request, env: CloudEnv): Promise<VerifiedSession | null> {
  if (!env.DB) return null;
  const { token, viaCookie } = extractSessionToken(request);
  if (!token) return null;

  await ensureD1Tables(env);
  const tokenHash = await sha256Hex(token);
  const now = Date.now();

  let row: { token_hash: string; email: string; user_id: string; role: string; expires_at: number } | null = null;
  try {
    row = await env.DB.prepare(
      `SELECT token_hash, email, user_id, role, expires_at, revoked_at
       FROM user_sessions
       WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?
       LIMIT 1`
    )
      .bind(tokenHash, now)
      .first<{ token_hash: string; email: string; user_id: string; role: string; expires_at: number }>();
  } catch (err: any) {
    if (String(err?.message || '').includes('no such table')) {
      await ensureD1Tables(env, true);
      row = await env.DB.prepare(
        `SELECT token_hash, email, user_id, role, expires_at, revoked_at
         FROM user_sessions
         WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?
         LIMIT 1`
      )
        .bind(tokenHash, now)
        .first<{ token_hash: string; email: string; user_id: string; role: string; expires_at: number }>();
    } else {
      throw err;
    }
  }

  if (!row) return null;

  return {
    tokenHash: row.token_hash,
    email: row.email,
    userId: row.user_id,
    role: row.role === 'ADMIN' ? 'ADMIN' : 'USER',
    viaCookie
  };
}

/**
 * POST /api/auth/otp/request
 */
export async function handleOtpRequest(request: Request, env: CloudEnv): Promise<Response> {
  try {
    const body: any = await request.json().catch(() => null);
    const email = normalizeEmail(body?.email);
    const purpose = body?.purpose === 'VERIFY_EMAIL' ? 'VERIFY_EMAIL' : 'LOGIN';

    if (!email || !isValidEmail(email)) {
      return jsonResponse({ error: 'Địa chỉ email không hợp lệ.' }, 400);
    }

    const now = Date.now();
    const expiresAt = now + OTP_TTL_MS;
    const serverManaged = Boolean(env.DB);

    // When D1 is bound, always generate OTP server-side (never trust client-chosen OTP)
    const code = serverManaged
      ? generateSecureOtpCode()
      : (typeof body?.code === 'string' && /^\d{6}$/.test(body.code.trim()) ? body.code.trim() : generateSecureOtpCode());

    if (env.DB) {
      await ensureD1Tables(env);
      await env.DB.prepare(
        `UPDATE otp_codes SET consumed_at = ? WHERE email = ? AND purpose = ? AND consumed_at IS NULL`
      )
        .bind(now, email, purpose)
        .run();

      await env.DB.prepare(
        `INSERT INTO otp_codes (id, email, code, purpose, expires_at, consumed_at, attempts)
         VALUES (?, ?, ?, ?, ?, NULL, 0)`
      )
        .bind(`otp-${now}-${generateSecureToken().slice(0, 8)}`, email, code, purpose, expiresAt)
        .run();
    }

    // Send OTP via Resend using strictly server-side RESEND_API_KEY
    let emailSent = false;
    let resendError: string | null = null;
    const apiKey = (env.RESEND_API_KEY || '').trim();

    if (apiKey) {
      try {
        const fromEmail = (env.RESEND_FROM_EMAIL || '').trim() || 'CertFlash <onboarding@resend.dev>';
        const subject =
          purpose === 'LOGIN'
            ? `[CertFlash] Mã OTP đăng nhập của bạn: ${code}`
            : `[CertFlash] Mã xác minh tài khoản của bạn: ${code}`;

        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            from: fromEmail,
            to: [email],
            subject,
            html: `
              <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 28px; background: #0f172a; color: #f8fafc; border-radius: 18px; border: 1px solid #334155;">
                <div style="text-align: center; margin-bottom: 24px;">
                  <h1 style="color: #38bdf8; margin: 0; font-size: 24px; font-weight: 800;">CertFlash</h1>
                  <p style="color: #94a3b8; font-size: 13px; margin: 4px 0 0 0;">Nền tảng Ôn Thi Chứng Chỉ Quốc Tế</p>
                </div>
                <div style="background: #1e293b; border-radius: 14px; padding: 24px; text-align: center; border: 1px solid #475569;">
                  <p style="margin: 0 0 12px 0; font-size: 14px; color: #cbd5e1;">
                    ${purpose === 'LOGIN' ? 'Mã OTP đăng nhập an toàn của bạn:' : 'Mã xác minh địa chỉ Gmail của bạn:'}
                  </p>
                  <div style="font-family: monospace; font-size: 36px; font-weight: 900; letter-spacing: 8px; color: #38bdf8; background: #0f172a; padding: 14px 20px; border-radius: 12px; display: inline-block; border: 1px dashed #38bdf8;">
                    ${code}
                  </div>
                  <p style="margin: 14px 0 0 0; font-size: 12px; color: #94a3b8;">
                    Mã xác thực có hiệu lực trong <strong>10 phút</strong>. Tuyệt đối không chia sẻ mã này cho người khác.
                  </p>
                </div>
                <p style="font-size: 11px; color: #64748b; text-align: center; margin-top: 24px;">
                  Nếu bạn không yêu cầu mã này, vui lòng bỏ qua email.
                </p>
              </div>
            `
          })
        });

        if (res.ok) {
          emailSent = true;
        } else {
          const errPayload = await res.json().catch(() => null);
          resendError = errPayload ? JSON.stringify(errPayload) : `Resend HTTP ${res.status}`;
        }
      } catch (e: any) {
        resendError = e?.message || 'Lỗi kết nối Resend API';
      }
    } else {
      resendError = 'Biến môi trường RESEND_API_KEY chưa được cấu hình trên Cloudflare.';
    }

    return jsonResponse({
      success: true,
      email,
      emailSent,
      serverManaged,
      errorDetail: !emailSent ? resendError : null,
      message: emailSent
        ? `Mã OTP đã được gửi thành công đến ${email} qua Resend.`
        : 'Chưa gửi được mail qua Resend. Vui lòng kiểm tra biến môi trường RESEND_API_KEY trên Cloudflare.'
    });
  } catch (err: any) {
    return jsonResponse({ error: err?.message || 'Lỗi xử lý yêu cầu OTP' }, 500);
  }
}

/**
 * POST /api/auth/otp/verify
 */
export async function handleOtpVerify(request: Request, env: CloudEnv): Promise<Response> {
  try {
    const body: any = await request.json().catch(() => null);
    const email = normalizeEmail(body?.email);
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    const purpose = body?.purpose === 'VERIFY_EMAIL' ? 'VERIFY_EMAIL' : 'LOGIN';

    if (!email || !isValidEmail(email) || !/^\d{6}$/.test(code)) {
      return jsonResponse({ error: 'Email và mã OTP 6 chữ số là bắt buộc.' }, 400);
    }

    const now = Date.now();

    if (env.DB) {
      await ensureD1Tables(env);

      // Look up newest unconsumed OTP for this email & purpose
      const latestOtp = await env.DB.prepare(
        `SELECT id, code, expires_at, attempts
         FROM otp_codes
         WHERE email = ? AND purpose = ? AND consumed_at IS NULL
         ORDER BY expires_at DESC
         LIMIT 1`
      )
        .bind(email, purpose)
        .first<{ id: string; code: string; expires_at: number; attempts: number }>();

      if (!latestOtp || latestOtp.expires_at <= now) {
        return jsonResponse(
          { error: 'Mã OTP không hợp lệ hoặc đã hết hạn. Vui lòng bấm "Gửi lại mã OTP mới".' },
          400
        );
      }

      if (latestOtp.attempts >= MAX_OTP_ATTEMPTS) {
        await env.DB.prepare(`UPDATE otp_codes SET consumed_at = ? WHERE id = ?`)
          .bind(now, latestOtp.id)
          .run();
        return jsonResponse(
          { error: 'Mã OTP đã bị khóa do nhập sai quá 5 lần! Vui lòng bấm "Gửi lại mã OTP mới".' },
          400
        );
      }

      if (latestOtp.code !== code) {
        const nextAttempts = latestOtp.attempts + 1;
        if (nextAttempts >= MAX_OTP_ATTEMPTS) {
          await env.DB.prepare(`UPDATE otp_codes SET attempts = ?, consumed_at = ? WHERE id = ?`)
            .bind(nextAttempts, now, latestOtp.id)
            .run();
          return jsonResponse(
            { error: 'Bạn đã nhập sai 5 lần! Mã OTP này đã bị hủy. Vui lòng bấm "Gửi lại mã OTP mới".' },
            400
          );
        }
        await env.DB.prepare(`UPDATE otp_codes SET attempts = ? WHERE id = ?`)
          .bind(nextAttempts, latestOtp.id)
          .run();
        return jsonResponse(
          { error: `Mã OTP không chính xác. Bạn còn ${MAX_OTP_ATTEMPTS - nextAttempts} lần thử.` },
          400
        );
      }

      // Consume valid OTP
      await env.DB.prepare(`UPDATE otp_codes SET consumed_at = ? WHERE id = ?`)
        .bind(now, latestOtp.id)
        .run();
    }

    const adminEmail = normalizeEmail(env.ADMIN_EMAIL || 'huyhoangpham387@gmail.com');
    const resolved = resolveUserIdForEmail(email, adminEmail);

    let sessionToken: string | undefined;
    const extraHeaders: Record<string, string> = {};

    if (env.DB && purpose === 'LOGIN') {
      sessionToken = generateSecureToken();
      const tokenHash = await sha256Hex(sessionToken);
      const sessionExpiresAt = now + SESSION_TTL_MS;

      await env.DB.prepare(
        `INSERT INTO user_sessions (token_hash, email, user_id, role, expires_at, revoked_at, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)`
      )
        .bind(tokenHash, email, resolved.userId, resolved.role, sessionExpiresAt, now)
        .run();

      extraHeaders['Set-Cookie'] = buildSessionCookie(request, sessionToken, Math.floor(SESSION_TTL_MS / 1000));
    }

    return jsonResponse(
      {
        success: true,
        cloudEnabled: Boolean(env.DB),
        sessionToken,
        user: {
          id: resolved.userId,
          email,
          name: resolved.name,
          role: resolved.role,
          status: 'ACTIVE',
          email_verified_at: now,
          last_login_at: now
        }
      },
      200,
      extraHeaders
    );
  } catch (err: any) {
    return jsonResponse({ error: err?.message || 'Lỗi xác thực OTP' }, 500);
  }
}

/**
 * GET /api/auth/session
 */
export async function handleGetSession(request: Request, env: CloudEnv): Promise<Response> {
  try {
    if (!env.DB) {
      return jsonResponse({ authenticated: false, cloudEnabled: false });
    }
    const session = await authenticateRequest(request, env);
    if (!session) {
      return jsonResponse({ authenticated: false, cloudEnabled: true });
    }

    const adminEmail = normalizeEmail(env.ADMIN_EMAIL || 'huyhoangpham387@gmail.com');
    const resolved = resolveUserIdForEmail(session.email, adminEmail);

    return jsonResponse({
      authenticated: true,
      cloudEnabled: true,
      user: {
        id: session.userId,
        email: session.email,
        name: resolved.name,
        role: session.role,
        status: 'ACTIVE'
      }
    });
  } catch (err: any) {
    return jsonResponse({ authenticated: false, cloudEnabled: Boolean(env.DB), error: err?.message }, 500);
  }
}

/**
 * POST /api/auth/logout
 */
export async function handleLogout(request: Request, env: CloudEnv): Promise<Response> {
  try {
    const session = await authenticateRequest(request, env);
    if (session && env.DB) {
      if (session.viaCookie && !verifyCsrfForCookieMutation(request)) {
        return jsonResponse({ error: 'Yêu cầu đăng xuất không hợp lệ.' }, 403);
      }
      await env.DB.prepare(`UPDATE user_sessions SET revoked_at = ? WHERE token_hash = ?`)
        .bind(Date.now(), session.tokenHash)
        .run();
    }

    return jsonResponse(
      { success: true },
      200,
      { 'Set-Cookie': buildSessionCookie(request, '', 0) }
    );
  } catch (err: any) {
    return jsonResponse({ error: err?.message || 'Lỗi đăng xuất' }, 500);
  }
}

/**
 * GET /api/sync - Pull authenticated user's synced dataset from Cloudflare D1
 */
export async function handleSyncGet(request: Request, env: CloudEnv): Promise<Response> {
  try {
    if (!env.DB) {
      return jsonResponse({ cloudEnabled: false, error: 'Cloudflare D1 binding (DB) chưa sẵn sàng.' }, 503);
    }

    const session = await authenticateRequest(request, env);
    if (!session) {
      return jsonResponse({ error: 'Chưa xác thực phiên đăng nhập đám mây.', code: 'UNAUTHENTICATED' }, 401);
    }

    const url = new URL(request.url);
    const sinceParam = url.searchParams.get('since');
    const since = sinceParam ? Number(sinceParam) : 0;

    // Lightweight fast-path for real-time background checks: skip reading payload_json if unchanged
    if (Number.isFinite(since) && since > 0) {
      const meta = await env.DB.prepare(
        `SELECT updated_at FROM user_sync_state WHERE email = ? LIMIT 1`
      )
        .bind(session.email)
        .first<{ updated_at: number }>();

      if (!meta) {
        return jsonResponse({
          success: true,
          cloudEnabled: true,
          unchanged: false,
          hasData: false,
          updatedAt: 0,
          data: null
        });
      }

      if (meta.updated_at <= since) {
        return jsonResponse({
          success: true,
          cloudEnabled: true,
          unchanged: true,
          hasData: true,
          updatedAt: meta.updated_at
        });
      }
    }

    const row = await env.DB.prepare(
      `SELECT payload_json, updated_at FROM user_sync_state WHERE email = ? LIMIT 1`
    )
      .bind(session.email)
      .first<{ payload_json: string; updated_at: number }>();

    if (!row) {
      return jsonResponse({
        success: true,
        cloudEnabled: true,
        unchanged: false,
        hasData: false,
        updatedAt: 0,
        data: null
      });
    }

    let parsedData: unknown = null;
    try {
      parsedData = JSON.parse(row.payload_json);
    } catch {
      parsedData = null;
    }

    return jsonResponse({
      success: true,
      cloudEnabled: true,
      unchanged: false,
      hasData: Boolean(parsedData),
      updatedAt: row.updated_at,
      data: parsedData
    });
  } catch (err: any) {
    return jsonResponse({ error: err?.message || 'Lỗi tải dữ liệu đồng bộ từ D1' }, 500);
  }
}

/**
 * POST /api/sync - Save authenticated user's dataset to Cloudflare D1
 */
export async function handleSyncPost(request: Request, env: CloudEnv): Promise<Response> {
  try {
    if (!env.DB) {
      return jsonResponse({ cloudEnabled: false, error: 'Cloudflare D1 binding (DB) chưa sẵn sàng.' }, 503);
    }

    const session = await authenticateRequest(request, env);
    if (!session) {
      return jsonResponse({ error: 'Chưa xác thực phiên đăng nhập đám mây.', code: 'UNAUTHENTICATED' }, 401);
    }

    if (session.viaCookie && !verifyCsrfForCookieMutation(request)) {
      return jsonResponse({ error: 'Yêu cầu đồng bộ không hợp lệ (Origin/Header mismatch).' }, 403);
    }

    const rawText = await request.text();
    if (rawText.length > MAX_SYNC_PAYLOAD_BYTES) {
      return jsonResponse({ error: 'Dung lượng dữ liệu đồng bộ vượt quá giới hạn 4MB.' }, 413);
    }

    let body: any;
    try {
      body = JSON.parse(rawText);
    } catch {
      return jsonResponse({ error: 'Dữ liệu đồng bộ không đúng định dạng JSON.' }, 400);
    }

    const data = body?.data;
    if (
      !data ||
      typeof data !== 'object' ||
      !Array.isArray(data.exams) ||
      !Array.isArray(data.topics) ||
      !Array.isArray(data.questions) ||
      !Array.isArray(data.progress) ||
      !Array.isArray(data.mockAttempts)
    ) {
      return jsonResponse({ error: 'Cấu trúc dữ liệu đồng bộ không hợp lệ.' }, 400);
    }

    // Enforce server-side ownership: bind every record strictly to session.userId
    const sanitized = {
      exams: data.exams.map((item: any) => ({ ...item, user_id: session.userId })),
      topics: data.topics.map((item: any) => ({ ...item, user_id: session.userId })),
      questions: data.questions.map((item: any) => ({ ...item, user_id: session.userId })),
      progress: data.progress.map((item: any) => ({ ...item, user_id: session.userId })),
      mockAttempts: data.mockAttempts.map((item: any) => ({ ...item, user_id: session.userId })),
      deletedIds: data.deletedIds && typeof data.deletedIds === 'object' ? data.deletedIds : { exams: {}, topics: {}, questions: {} }
    };

    const now = Date.now();
    const payloadJson = JSON.stringify(sanitized);

    await env.DB.prepare(
      `INSERT INTO user_sync_state (email, user_id, payload_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET
         user_id = excluded.user_id,
         payload_json = excluded.payload_json,
         updated_at = CASE
           WHEN excluded.updated_at > user_sync_state.updated_at THEN excluded.updated_at
           ELSE user_sync_state.updated_at + 1
         END`
    )
      .bind(session.email, session.userId, payloadJson, now)
      .run();

    const savedRow = await env.DB.prepare(
      `SELECT updated_at FROM user_sync_state WHERE email = ? LIMIT 1`
    )
      .bind(session.email)
      .first<{ updated_at: number }>();

    return jsonResponse({
      success: true,
      cloudEnabled: true,
      updatedAt: savedRow?.updated_at || now
    });
  } catch (err: any) {
    return jsonResponse({ error: err?.message || 'Lỗi lưu dữ liệu đồng bộ lên D1' }, 500);
  }
}
