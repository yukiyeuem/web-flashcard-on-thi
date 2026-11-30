/**
 * Central Storage and Domain Service with BA v1.1 Rules & Data Isolation
 */

import {
  AuditLog,
  CloudSyncStatus,
  DuplicateStrategy,
  Exam,
  IntermediateQuestion,
  MockAttempt,
  OtpCode,
  OtpPurpose,
  Question,
  QuestionProgress,
  StudySession,
  Topic,
  User
} from '../types';
import { calculateSM2 } from './sm2';
import { SEED_AUDIT_LOGS, SEED_USERS } from '../data/seedData';

const STORAGE_KEYS = {
  USERS: 'certflash_users_v1',
  CURRENT_USER: 'certflash_current_user_v1',
  EXAMS: 'certflash_exams_v1',
  TOPICS: 'certflash_topics_v1',
  QUESTIONS: 'certflash_questions_v1',
  PROGRESS: 'certflash_progress_v1',
  STUDY_SESSIONS: 'certflash_study_sessions_v1',
  MOCK_ATTEMPTS: 'certflash_mock_attempts_v1',
  AUDIT_LOGS: 'certflash_audit_logs_v1',
  OTP_CODES: 'certflash_otp_codes_v1',
  DELETED_IDS: 'certflash_deleted_ids_v1'
};

interface DeletedIdsMap {
  exams: Record<string, number>;
  topics: Record<string, number>;
  questions: Record<string, number>;
}

interface CloudSyncPayload {
  exams: Exam[];
  topics: Topic[];
  questions: Question[];
  progress: QuestionProgress[];
  mockAttempts: MockAttempt[];
  deletedIds?: DeletedIdsMap;
}

export interface CloudSyncState {
  status: CloudSyncStatus;
  lastSyncedAt: number | null;
  error?: string | null;
}

// Keep bearer session token strictly in JS memory (never localStorage/sessionStorage).
// Persistent reloads rely on the server-issued HttpOnly cf_session cookie.
let memorySessionToken: string | null = null;

class StorageService {
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private syncInFlight = false;
  private pushInFlight = false;
  private hasPendingLocalPush = false;
  private localMutationSeq = 0;
  private lastRemoteUpdatedAt = 0;
  private syncListeners = new Set<(state: CloudSyncState) => void>();
  private cloudState: CloudSyncState = { status: 'IDLE', lastSyncedAt: null, error: null };
  private realtimeInterval: ReturnType<typeof setInterval> | null = null;
  private realtimeCleanup: (() => void) | null = null;
  private realtimeUserId: string | null = null;
  private realtimeOnUpdate: (() => void) | null = null;
  private broadcastChannel: BroadcastChannel | null = null;

  constructor() {
    this.init();
  }

  public getCloudSyncState(): CloudSyncState {
    return this.cloudState;
  }

  public subscribeCloudSync(listener: (state: CloudSyncState) => void): () => void {
    this.syncListeners.add(listener);
    listener(this.cloudState);
    return () => {
      this.syncListeners.delete(listener);
    };
  }

  private emitCloudState(next: Partial<CloudSyncState>) {
    this.cloudState = { ...this.cloudState, ...next };
    this.syncListeners.forEach(fn => fn(this.cloudState));
  }

  private buildApiHeaders(includeJson = true): Record<string, string> {
    const headers: Record<string, string> = {
      'X-Requested-With': 'CertFlash'
    };
    if (includeJson) {
      headers['Content-Type'] = 'application/json';
    }
    if (memorySessionToken) {
      headers['Authorization'] = `Bearer ${memorySessionToken}`;
    }
    return headers;
  }

  private getDeletedIdsMap(userId: string): DeletedIdsMap {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.DELETED_IDS);
      const all: Record<string, DeletedIdsMap> = raw ? JSON.parse(raw) : {};
      const entry = all[userId];
      return {
        exams: entry?.exams && typeof entry.exams === 'object' ? { ...entry.exams } : {},
        topics: entry?.topics && typeof entry.topics === 'object' ? { ...entry.topics } : {},
        questions: entry?.questions && typeof entry.questions === 'object' ? { ...entry.questions } : {}
      };
    } catch {
      return { exams: {}, topics: {}, questions: {} };
    }
  }

  private saveDeletedIdsMap(userId: string, map: DeletedIdsMap) {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.DELETED_IDS);
      const all: Record<string, DeletedIdsMap> = raw ? JSON.parse(raw) : {};
      all[userId] = map;
      localStorage.setItem(STORAGE_KEYS.DELETED_IDS, JSON.stringify(all));
    } catch {
      // Ignore storage quota errors for tombstones
    }
  }

  private markDeleted(userId: string, kind: keyof DeletedIdsMap, ids: string[], timestamp = Date.now()) {
    if (!ids.length) return;
    const map = this.getDeletedIdsMap(userId);
    ids.forEach(id => {
      map[kind][id] = Math.max(map[kind][id] || 0, timestamp);
    });
    this.saveDeletedIdsMap(userId, map);
  }

  private clearDeleted(userId: string, kind: keyof DeletedIdsMap, id: string) {
    const map = this.getDeletedIdsMap(userId);
    if (map[kind][id]) {
      delete map[kind][id];
      this.saveDeletedIdsMap(userId, map);
    }
  }

  private getUserCloudPayload(userId: string): CloudSyncPayload {
    const allTopics: Topic[] = JSON.parse(localStorage.getItem(STORAGE_KEYS.TOPICS) || '[]');
    return {
      exams: this.getExams(userId),
      topics: allTopics.filter(t => t.user_id === userId),
      questions: this.getQuestionsByExam('', userId),
      progress: this.getProgressList(userId),
      mockAttempts: this.getMockAttempts(userId),
      deletedIds: this.getDeletedIdsMap(userId)
    };
  }

  private replaceUserCollections(userId: string, payload: CloudSyncPayload) {
    const otherExams = (JSON.parse(localStorage.getItem(STORAGE_KEYS.EXAMS) || '[]') as Exam[]).filter(
      e => e.user_id !== userId
    );
    localStorage.setItem(STORAGE_KEYS.EXAMS, JSON.stringify([...otherExams, ...payload.exams]));

    const otherTopics = (JSON.parse(localStorage.getItem(STORAGE_KEYS.TOPICS) || '[]') as Topic[]).filter(
      t => t.user_id !== userId
    );
    localStorage.setItem(STORAGE_KEYS.TOPICS, JSON.stringify([...otherTopics, ...payload.topics]));

    const otherQuestions = (JSON.parse(localStorage.getItem(STORAGE_KEYS.QUESTIONS) || '[]') as Question[]).filter(
      q => q.user_id !== userId
    );
    localStorage.setItem(STORAGE_KEYS.QUESTIONS, JSON.stringify([...otherQuestions, ...payload.questions]));

    const otherProgress = (JSON.parse(localStorage.getItem(STORAGE_KEYS.PROGRESS) || '[]') as QuestionProgress[]).filter(
      p => p.user_id !== userId
    );
    localStorage.setItem(STORAGE_KEYS.PROGRESS, JSON.stringify([...otherProgress, ...payload.progress]));

    const otherAttempts = (JSON.parse(localStorage.getItem(STORAGE_KEYS.MOCK_ATTEMPTS) || '[]') as MockAttempt[]).filter(
      a => a.user_id !== userId
    );
    localStorage.setItem(STORAGE_KEYS.MOCK_ATTEMPTS, JSON.stringify([...otherAttempts, ...payload.mockAttempts]));

    if (payload.deletedIds) {
      this.saveDeletedIdsMap(userId, payload.deletedIds);
    }
  }

  private mergeDeletedIds(localMap: DeletedIdsMap, remoteMap?: DeletedIdsMap): DeletedIdsMap {
    const merged: DeletedIdsMap = {
      exams: { ...localMap.exams },
      topics: { ...localMap.topics },
      questions: { ...localMap.questions }
    };
    if (!remoteMap) return merged;

    (['exams', 'topics', 'questions'] as const).forEach(kind => {
      const src = remoteMap[kind];
      if (!src || typeof src !== 'object') return;
      Object.entries(src).forEach(([id, ts]) => {
        if (typeof ts === 'number') {
          merged[kind][id] = Math.max(merged[kind][id] || 0, ts);
        }
      });
    });

    return merged;
  }

  private mergePayloads(userId: string, local: CloudSyncPayload, remote: CloudSyncPayload | null): CloudSyncPayload {
    if (!remote) {
      return {
        exams: local.exams.map(e => ({ ...e, user_id: userId })),
        topics: local.topics.map(t => ({ ...t, user_id: userId })),
        questions: local.questions.map(q => ({ ...q, user_id: userId })),
        progress: local.progress.map(p => ({ ...p, user_id: userId })),
        mockAttempts: local.mockAttempts.map(a => ({ ...a, user_id: userId })),
        deletedIds: local.deletedIds || this.getDeletedIdsMap(userId)
      };
    }

    const deletedIds = this.mergeDeletedIds(
      local.deletedIds || { exams: {}, topics: {}, questions: {} },
      remote.deletedIds
    );

    // 1. Merge Exams by ID & updated_at
    const examMap = new Map<string, Exam>();
    [...remote.exams, ...local.exams].forEach(item => {
      if (!item?.id) return;
      const normalized: Exam = { ...item, user_id: userId };
      const deletedAt = deletedIds.exams[normalized.id] || 0;
      const itemTs = normalized.updated_at || normalized.created_at || 0;
      if (deletedAt > itemTs) return;

      const prev = examMap.get(normalized.id);
      if (!prev || itemTs >= (prev.updated_at || prev.created_at || 0)) {
        examMap.set(normalized.id, normalized);
      }
    });
    const exams = Array.from(examMap.values());
    const validExamIds = new Set(exams.map(e => e.id));

    // 2. Merge Topics by ID & updated_at
    const topicMap = new Map<string, Topic>();
    [...remote.topics, ...local.topics].forEach(item => {
      if (!item?.id) return;
      const normalized: Topic = { ...item, user_id: userId };
      const deletedAt = Math.max(deletedIds.topics[normalized.id] || 0, deletedIds.exams[normalized.exam_id] || 0);
      const itemTs = normalized.updated_at || 0;
      if (deletedAt > itemTs) return;
      if (!validExamIds.has(normalized.exam_id)) return;

      const prev = topicMap.get(normalized.id);
      if (!prev || itemTs >= (prev.updated_at || 0)) {
        topicMap.set(normalized.id, normalized);
      }
    });
    const topics = Array.from(topicMap.values());

    // 3. Merge Questions by ID & updated_at / version
    const questionMap = new Map<string, Question>();
    [...remote.questions, ...local.questions].forEach(item => {
      if (!item?.id) return;
      const normalized: Question = { ...item, user_id: userId };
      const deletedAt = Math.max(deletedIds.questions[normalized.id] || 0, deletedIds.exams[normalized.exam_id] || 0);
      const itemTs = normalized.updated_at || normalized.created_at || 0;
      if (deletedAt > itemTs) return;
      if (!validExamIds.has(normalized.exam_id)) return;

      const prev = questionMap.get(normalized.id);
      if (
        !prev ||
        itemTs > (prev.updated_at || prev.created_at || 0) ||
        (itemTs === (prev.updated_at || prev.created_at || 0) && (normalized.version || 0) >= (prev.version || 0))
      ) {
        questionMap.set(normalized.id, normalized);
      }
    });
    const questions = Array.from(questionMap.values());

    // 4. Merge SM-2 QuestionProgress by question_id & last_reviewed_at
    const progressMap = new Map<string, QuestionProgress>();
    [...remote.progress, ...local.progress].forEach(item => {
      if (!item?.question_id) return;
      const normalized: QuestionProgress = { ...item, user_id: userId };
      if (deletedIds.exams[normalized.exam_id] || deletedIds.questions[normalized.question_id]) return;

      const prev = progressMap.get(normalized.question_id);
      if (!prev || (normalized.last_reviewed_at || 0) >= (prev.last_reviewed_at || 0)) {
        progressMap.set(normalized.question_id, normalized);
      }
    });
    const progress = Array.from(progressMap.values());

    // 5. Merge MockAttempts by ID & version / submitted_at
    const attemptMap = new Map<string, MockAttempt>();
    [...remote.mockAttempts, ...local.mockAttempts].forEach(item => {
      if (!item?.id) return;
      const normalized: MockAttempt = { ...item, user_id: userId };
      const prev = attemptMap.get(normalized.id);
      if (!prev) {
        attemptMap.set(normalized.id, normalized);
        return;
      }
      const prevScore = (prev.submitted_at || 0) + (prev.version || 0);
      const nextScore = (normalized.submitted_at || 0) + (normalized.version || 0);
      if (
        (normalized.status !== 'IN_PROGRESS' && prev.status === 'IN_PROGRESS') ||
        nextScore >= prevScore
      ) {
        attemptMap.set(normalized.id, normalized);
      }
    });
    const mockAttempts = Array.from(attemptMap.values()).sort((a, b) => (b.started_at || 0) - (a.started_at || 0));

    return { exams, topics, questions, progress, mockAttempts, deletedIds };
  }

  private notifyLocalTabs(userId: string) {
    try {
      this.broadcastChannel?.postMessage({ type: 'DATA_UPDATED', userId, ts: Date.now() });
    } catch {
      // Ignore BroadcastChannel errors
    }
  }

  public scheduleCloudPush(userId: string) {
    const current = this.getCurrentUser();
    if (!current || current.id !== userId) return;

    this.localMutationSeq += 1;
    this.hasPendingLocalPush = true;
    this.notifyLocalTabs(userId);

    if (this.cloudState.status === 'NEEDS_REAUTH') return;

    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
    }
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      this.pushToCloud(userId).catch(() => {});
    }, 200);
  }

  public flushPendingPush(userId: string, keepalive = false) {
    if (!this.hasPendingLocalPush) return;
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.pushToCloud(userId, keepalive).catch(() => {});
  }

  public async pushToCloud(userId: string, keepalive = false): Promise<boolean> {
    const current = this.getCurrentUser();
    if (!current || current.id !== userId) return false;
    if (this.pushInFlight && !keepalive) {
      this.hasPendingLocalPush = true;
      return false;
    }

    const seqAtStart = this.localMutationSeq;
    const payload = this.getUserCloudPayload(userId);
    this.pushInFlight = true;

    try {
      this.emitCloudState({ status: 'SYNCING', error: null });
      const res = await fetch('/api/sync', {
        method: 'POST',
        credentials: 'include',
        keepalive,
        headers: this.buildApiHeaders(true),
        body: JSON.stringify({ data: payload })
      });

      if (res.status === 401) {
        this.emitCloudState({ status: 'NEEDS_REAUTH', error: null });
        return false;
      }
      if (!res.ok) {
        this.hasPendingLocalPush = true;
        this.emitCloudState({ status: 'OFFLINE', error: `Sync HTTP ${res.status}` });
        return false;
      }

      const body: any = await res.json().catch(() => ({}));
      const serverUpdatedAt = Number(body.updatedAt) || Date.now();
      this.lastRemoteUpdatedAt = Math.max(this.lastRemoteUpdatedAt, serverUpdatedAt);

      if (this.localMutationSeq === seqAtStart) {
        this.hasPendingLocalPush = false;
      }

      this.emitCloudState({
        status: 'SYNCED',
        lastSyncedAt: serverUpdatedAt,
        error: null
      });

      // If another edit happened while this push was in-flight, push again immediately
      if (this.localMutationSeq > seqAtStart) {
        this.scheduleCloudPush(userId);
      }
      return true;
    } catch {
      this.hasPendingLocalPush = true;
      this.emitCloudState({ status: 'OFFLINE', error: 'Không thể kết nối máy chủ đồng bộ.' });
      return false;
    } finally {
      this.pushInFlight = false;
    }
  }

  /**
   * Pull cloud snapshot from Cloudflare D1, merge safely without data loss,
   * and push merged changes back to D1 if local had newer/unpushed data.
   */
  public async syncWithCloud(
    user: User,
    options: { incremental?: boolean; silent?: boolean } = {}
  ): Promise<{ status: CloudSyncStatus; changed: boolean }> {
    if (!user?.id) return { status: 'IDLE', changed: false };
    if (this.syncInFlight || this.pushInFlight) {
      return { status: this.cloudState.status, changed: false };
    }

    // If local has queued edits waiting to upload, flush them first instead of polling
    if (this.hasPendingLocalPush && options.incremental) {
      await this.pushToCloud(user.id);
      return { status: this.cloudState.status, changed: false };
    }

    this.syncInFlight = true;
    if (!options.silent) {
      this.emitCloudState({ status: 'SYNCING', error: null });
    }

    try {
      const useSince = Boolean(options.incremental && this.lastRemoteUpdatedAt > 0 && !this.hasPendingLocalPush);
      const endpoint = useSince ? `/api/sync?since=${encodeURIComponent(String(this.lastRemoteUpdatedAt))}` : '/api/sync';

      const res = await fetch(endpoint, {
        method: 'GET',
        credentials: 'include',
        headers: this.buildApiHeaders(false)
      });

      if (res.status === 401) {
        this.emitCloudState({ status: 'NEEDS_REAUTH', error: null });
        return { status: 'NEEDS_REAUTH', changed: false };
      }

      if (res.status === 404 || res.status === 503 || !res.ok) {
        this.emitCloudState({ status: 'OFFLINE', error: null });
        return { status: 'OFFLINE', changed: false };
      }

      const body: any = await res.json().catch(() => null);
      if (!body || !body.cloudEnabled) {
        this.emitCloudState({ status: 'OFFLINE', error: null });
        return { status: 'OFFLINE', changed: false };
      }

      // Fast-path: nothing changed on Cloudflare D1 since our last sync
      if (body.unchanged) {
        const remoteTs = Number(body.updatedAt) || this.lastRemoteUpdatedAt;
        this.lastRemoteUpdatedAt = Math.max(this.lastRemoteUpdatedAt, remoteTs);
        if (this.cloudState.status !== 'SYNCED') {
          this.emitCloudState({ status: 'SYNCED', lastSyncedAt: remoteTs, error: null });
        }
        return { status: 'SYNCED', changed: false };
      }

      const remoteData: CloudSyncPayload | null = body.hasData && body.data ? body.data : null;
      const localBefore = this.getUserCloudPayload(user.id);
      const localJsonBefore = JSON.stringify(localBefore);
      const remoteJson = remoteData ? JSON.stringify(remoteData) : '';

      const merged = this.mergePayloads(user.id, localBefore, remoteData);
      const mergedJson = JSON.stringify(merged);
      const localChanged = mergedJson !== localJsonBefore;

      if (localChanged) {
        this.replaceUserCollections(user.id, merged);
        this.notifyLocalTabs(user.id);
      }

      const localHasAnyData =
        merged.exams.length > 0 ||
        merged.topics.length > 0 ||
        merged.questions.length > 0 ||
        merged.progress.length > 0 ||
        merged.mockAttempts.length > 0;

      // Push merged snapshot up to D1 if cloud was empty (with local data) or merged differs from remote
      const shouldPushToCloud =
        (!remoteData && localHasAnyData) || (remoteData !== null && mergedJson !== remoteJson);

      if (shouldPushToCloud) {
        const pushRes = await fetch('/api/sync', {
          method: 'POST',
          credentials: 'include',
          headers: this.buildApiHeaders(true),
          body: JSON.stringify({ data: merged })
        });
        if (pushRes.ok) {
          const pushBody: any = await pushRes.json().catch(() => ({}));
          const updatedAt = Number(pushBody.updatedAt) || Date.now();
          this.lastRemoteUpdatedAt = Math.max(this.lastRemoteUpdatedAt, updatedAt);
          this.hasPendingLocalPush = false;
          this.emitCloudState({
            status: 'SYNCED',
            lastSyncedAt: updatedAt,
            error: null
          });
          return { status: 'SYNCED', changed: localChanged };
        }
      }

      const remoteUpdatedAt = Number(body.updatedAt) || Date.now();
      this.lastRemoteUpdatedAt = Math.max(this.lastRemoteUpdatedAt, remoteUpdatedAt);
      this.emitCloudState({
        status: 'SYNCED',
        lastSyncedAt: remoteUpdatedAt,
        error: null
      });
      return { status: 'SYNCED', changed: localChanged };
    } catch {
      this.emitCloudState({ status: 'OFFLINE', error: null });
      return { status: 'OFFLINE', changed: false };
    } finally {
      this.syncInFlight = false;
    }
  }

  /**
   * Starts fully automatic real-time two-way sync across PC, Phone, and browser tabs.
   * - Initial full merge immediately on start
   * - Lightweight 3-second incremental D1 checks while tab is visible & online
   * - Instant sync on network reconnect, tab focus, and same-browser tab edits
   * - Automatic keepalive upload flush on tab hide / close
   */
  public startRealtimeSync(user: User, onDataUpdated: () => void) {
    this.stopRealtimeSync();
    if (!user?.id) return;

    this.realtimeUserId = user.id;
    this.realtimeOnUpdate = onDataUpdated;

    const runSync = async (incremental: boolean) => {
      if (this.realtimeUserId !== user.id) return;
      if (incremental && this.cloudState.status === 'NEEDS_REAUTH') return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      if (incremental && typeof document !== 'undefined' && document.visibilityState !== 'visible') return;

      const result = await this.syncWithCloud(user, { incremental, silent: incremental });
      if (result.changed && this.realtimeUserId === user.id) {
        this.realtimeOnUpdate?.();
      }
    };

    // 1. Immediate initial two-way sync
    runSync(false).catch(() => {});

    // 2. Real-time background incremental check every 3s while active
    this.realtimeInterval = setInterval(() => {
      runSync(true).catch(() => {});
    }, 3000);

    // 3. Same-device multi-tab instant sync via BroadcastChannel + storage events
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        this.broadcastChannel = new BroadcastChannel('certflash_realtime_sync');
        this.broadcastChannel.onmessage = (event) => {
          if (event?.data?.type === 'DATA_UPDATED' && event.data.userId === user.id) {
            this.realtimeOnUpdate?.();
          }
        };
      } catch {
        this.broadcastChannel = null;
      }
    }

    const handleStorageEvent = (e: StorageEvent) => {
      if (!e.key) return;
      if (
        e.key === STORAGE_KEYS.EXAMS ||
        e.key === STORAGE_KEYS.TOPICS ||
        e.key === STORAGE_KEYS.QUESTIONS ||
        e.key === STORAGE_KEYS.PROGRESS ||
        e.key === STORAGE_KEYS.MOCK_ATTEMPTS
      ) {
        this.realtimeOnUpdate?.();
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        this.flushPendingPush(user.id, true);
      } else if (document.visibilityState === 'visible') {
        runSync(true).catch(() => {});
      }
    };

    const handleFocus = () => {
      runSync(true).catch(() => {});
    };

    const handleOnline = () => {
      if (this.hasPendingLocalPush) {
        this.pushToCloud(user.id)
          .then(() => runSync(false))
          .catch(() => {});
      } else {
        runSync(false).catch(() => {});
      }
    };

    const handlePageHide = () => {
      this.flushPendingPush(user.id, true);
    };

    window.addEventListener('storage', handleStorageEvent);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('online', handleOnline);
    window.addEventListener('pagehide', handlePageHide);

    this.realtimeCleanup = () => {
      window.removeEventListener('storage', handleStorageEvent);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('pagehide', handlePageHide);
    };
  }

  public stopRealtimeSync() {
    if (this.realtimeInterval) {
      clearInterval(this.realtimeInterval);
      this.realtimeInterval = null;
    }
    if (this.realtimeCleanup) {
      this.realtimeCleanup();
      this.realtimeCleanup = null;
    }
    if (this.broadcastChannel) {
      try {
        this.broadcastChannel.close();
      } catch {
        // Ignore
      }
      this.broadcastChannel = null;
    }
    this.realtimeUserId = null;
    this.realtimeOnUpdate = null;
  }

  private init() {
    if (!localStorage.getItem(STORAGE_KEYS.USERS)) {
      localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify(SEED_USERS));
    } else {
      // Ensure huyhoangpham387@gmail.com is registered as Lead Admin in existing storage
      try {
        let existingUsers: User[] = JSON.parse(localStorage.getItem(STORAGE_KEYS.USERS) || '[]');
        // Purge old demo accounts
        const trialEmails = ['admin@certflash.io', 'user@certflash.io', 'phuong.thao@techmail.vn', 'chua.xac.thuc@gmail.com'];
        existingUsers = existingUsers.filter(u => !trialEmails.includes(u.email.toLowerCase()));

        const adminIndex = existingUsers.findIndex(u => u.email.toLowerCase() === 'huyhoangpham387@gmail.com');
        if (adminIndex === -1) {
          existingUsers.unshift({
            id: 'user-admin-huyhoang',
            email: 'huyhoangpham387@gmail.com',
            name: 'Huy Hoàng (Lead Admin)',
            role: 'ADMIN',
            status: 'ACTIVE',
            email_verified_at: 1700000000000,
            created_at: 1700000000000,
            last_login_at: Date.now()
          });
        } else {
          existingUsers[adminIndex].role = 'ADMIN';
          existingUsers[adminIndex].status = 'ACTIVE';
        }
        localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify(existingUsers));
      } catch (e) {
        console.error('Error synchronizing admin account', e);
      }
    }

    // Do not auto-login any user. Default state is guest mode requiring login.

    // Initialize empty collections for clean zero-sample setup
    if (!localStorage.getItem(STORAGE_KEYS.EXAMS)) {
      localStorage.setItem(STORAGE_KEYS.EXAMS, JSON.stringify([]));
    }
    if (!localStorage.getItem(STORAGE_KEYS.TOPICS)) {
      localStorage.setItem(STORAGE_KEYS.TOPICS, JSON.stringify([]));
    }
    if (!localStorage.getItem(STORAGE_KEYS.QUESTIONS)) {
      localStorage.setItem(STORAGE_KEYS.QUESTIONS, JSON.stringify([]));
    }
    if (!localStorage.getItem(STORAGE_KEYS.AUDIT_LOGS)) {
      localStorage.setItem(STORAGE_KEYS.AUDIT_LOGS, JSON.stringify(SEED_AUDIT_LOGS));
    }
    if (!localStorage.getItem(STORAGE_KEYS.OTP_CODES)) {
      localStorage.setItem(STORAGE_KEYS.OTP_CODES, JSON.stringify([]));
    }

    // Safely purge old mock preset exams/topics/questions while preserving & migrating any user-created topics/questions
    this.migrateAwayFromPresetData();
  }

  private migrateAwayFromPresetData() {
    try {
      const PRESET_EXAM_IDS = new Set(['exam-aws-saa', 'exam-az-104', 'exam-psm-1']);
      const PRESET_TOPIC_PREFIXES = ['topic-aws-', 'topic-az-', 'topic-psm-'];

      const exams: Exam[] = JSON.parse(localStorage.getItem(STORAGE_KEYS.EXAMS) || '[]');
      const topics: Topic[] = JSON.parse(localStorage.getItem(STORAGE_KEYS.TOPICS) || '[]');
      const questions: Question[] = JSON.parse(localStorage.getItem(STORAGE_KEYS.QUESTIONS) || '[]');

      const hasPresetExam = exams.some(e => e.is_preset || PRESET_EXAM_IDS.has(e.id));
      const hasPresetQuestion = questions.some(q => q.source === 'PRESET');
      const hasPresetTopic = topics.some(t => PRESET_TOPIC_PREFIXES.some(p => t.id.startsWith(p)));

      if (!hasPresetExam && !hasPresetQuestion && !hasPresetTopic) {
        return;
      }

      const isPresetTopic = (t: Topic) => PRESET_TOPIC_PREFIXES.some(p => t.id.startsWith(p));
      const isPresetExam = (e: Exam) => Boolean(e.is_preset) || PRESET_EXAM_IDS.has(e.id);

      // Keep only user-created (non-preset) topics and questions
      const cleanTopics = topics.filter(t => !isPresetTopic(t));
      const cleanQuestions = questions.filter(q => q.source !== 'PRESET');
      const cleanExams = exams.filter(e => !isPresetExam(e));

      const now = Date.now();
      const migratedExamByTopicId = new Map<string, string>();
      const fallbackExamByUserId = new Map<string, string>();

      // If the user created custom topics under a preset exam (e.g. exam-aws-saa),
      // promote each custom topic into a real Certificate/Exam with that exact topic name!
      cleanTopics.forEach((topic, idx) => {
        if (PRESET_EXAM_IDS.has(topic.exam_id) || !cleanExams.some(e => e.id === topic.exam_id)) {
          const ownerId = topic.user_id || 'user-admin-huyhoang';
          const newExamId = 'exam-migrated-' + topic.id;
          if (!cleanExams.some(e => e.id === newExamId)) {
            cleanExams.push({
              id: newExamId,
              user_id: ownerId,
              code: topic.name.trim(),
              title: topic.name.trim(),
              description: topic.description || `Bộ câu hỏi ôn tập cho chủ đề ${topic.name.trim()}`,
              icon: 'BookOpen',
              color: topic.color || '#3b82f6',
              passing_score: 70,
              default_time_minutes: 60,
              is_preset: false,
              created_at: now + idx,
              updated_at: now + idx
            });
          }
          migratedExamByTopicId.set(topic.id, newExamId);
          topic.exam_id = newExamId;
          topic.user_id = ownerId;
        }
      });

      // Re-link any user-created questions that pointed to a removed preset exam
      cleanQuestions.forEach(q => {
        // Strip removed preset topic IDs from question.topics
        q.topics = (q.topics || []).filter(tid => !PRESET_TOPIC_PREFIXES.some(p => tid.startsWith(p)));

        if (PRESET_EXAM_IDS.has(q.exam_id) || !cleanExams.some(e => e.id === q.exam_id)) {
          const matchedTopicId = q.topics.find(tid => migratedExamByTopicId.has(tid));
          if (matchedTopicId) {
            q.exam_id = migratedExamByTopicId.get(matchedTopicId)!;
          } else {
            const ownerId = q.user_id || 'user-admin-huyhoang';
            let fallbackId = fallbackExamByUserId.get(ownerId);
            if (!fallbackId) {
              const existingOwnerExam = cleanExams.find(e => e.user_id === ownerId);
              if (existingOwnerExam) {
                fallbackId = existingOwnerExam.id;
              } else {
                fallbackId = 'exam-custom-' + now;
                cleanExams.push({
                  id: fallbackId,
                  user_id: ownerId,
                  code: 'Bộ đề của tôi',
                  title: 'Bộ đề của tôi',
                  description: 'Bộ câu hỏi bạn đã tạo và tải lên.',
                  icon: 'BookOpen',
                  color: '#3b82f6',
                  passing_score: 70,
                  default_time_minutes: 60,
                  is_preset: false,
                  created_at: now,
                  updated_at: now
                });
              }
              fallbackExamByUserId.set(ownerId, fallbackId);
            }
            q.exam_id = fallbackId;
          }
        }
      });

      localStorage.setItem(STORAGE_KEYS.EXAMS, JSON.stringify(cleanExams));
      localStorage.setItem(STORAGE_KEYS.TOPICS, JSON.stringify(cleanTopics));
      localStorage.setItem(STORAGE_KEYS.QUESTIONS, JSON.stringify(cleanQuestions));
    } catch (e) {
      console.error('Error migrating preset data', e);
    }
  }

  // --- Auth & User Management ---

  public getUsers(): User[] {
    const raw = localStorage.getItem(STORAGE_KEYS.USERS);
    return raw ? JSON.parse(raw) : [];
  }

  private saveUsers(users: User[]) {
    localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify(users));
  }

  public getCurrentUser(): User | null {
    const raw = localStorage.getItem(STORAGE_KEYS.CURRENT_USER);
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  public upsertUser(incoming: User): User {
    const users = this.getUsers();
    const normEmail = incoming.email.trim().toLowerCase();
    const idx = users.findIndex(u => u.email.toLowerCase() === normEmail);
    const merged: User =
      idx >= 0
        ? {
            ...users[idx],
            ...incoming,
            email: normEmail,
            created_at: users[idx].created_at || incoming.created_at || Date.now()
          }
        : {
            ...incoming,
            email: normEmail,
            created_at: incoming.created_at || Date.now()
          };

    if (idx >= 0) {
      users[idx] = merged;
    } else {
      users.push(merged);
    }
    this.saveUsers(users);
    return merged;
  }

  public setCurrentUser(user: User) {
    localStorage.setItem(STORAGE_KEYS.CURRENT_USER, JSON.stringify(user));
  }

  public logout() {
    this.stopRealtimeSync();
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.hasPendingLocalPush = false;
    this.lastRemoteUpdatedAt = 0;
    const headers = this.buildApiHeaders(false);
    memorySessionToken = null;
    localStorage.removeItem(STORAGE_KEYS.CURRENT_USER);
    this.emitCloudState({ status: 'IDLE', lastSyncedAt: null, error: null });

    fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'include',
      headers
    }).catch(() => {});
  }

  /**
   * BR-20: Only verified email accounts show in admin pending queue
   */
  public getPendingUsersForAdmin(adminUser: User): User[] {
    if (adminUser.role !== 'ADMIN') {
      throw new Error('FORBIDDEN: Chỉ có quản trị viên mới được xem danh sách duyệt.');
    }
    const users = this.getUsers();
    return users.filter(u => u.status === 'PENDING' && u.email_verified_at !== null);
  }

  public getAllUsersForAdmin(adminUser: User): User[] {
    if (adminUser.role !== 'ADMIN') {
      throw new Error('FORBIDDEN');
    }
    return this.getUsers();
  }

  /**
   * Request OTP for Email Verification or Login (BR-21, BR-22)
   */
  /**
   * Request OTP for Email Verification or Login (BR-21, BR-22)
   */
  public requestOtp(email: string, purpose: OtpPurpose): { code: string; expires_at: number } {
    const normalizedEmail = email.trim().toLowerCase();
    const otpsRaw = localStorage.getItem(STORAGE_KEYS.OTP_CODES);
    const otps: OtpCode[] = otpsRaw ? JSON.parse(otpsRaw) : [];
    const now = Date.now();

    // 1. Invalidate ALL previous unconsumed OTPs for this email and purpose to prevent collisions
    otps.forEach(o => {
      if (o.email === normalizedEmail && o.purpose === purpose && o.consumed_at === null) {
        o.consumed_at = now;
      }
    });

    // 2. Clean old expired records older than 24h
    const cleanOtps = otps.filter(o => o.expires_at > now - 24 * 60 * 60 * 1000);

    // 3. Generate secure 6 digit code
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const expires_at = now + 10 * 60 * 1000; // 10 minutes

    const newOtp: OtpCode = {
      id: 'otp-' + Date.now(),
      email: normalizedEmail,
      code,
      purpose,
      expires_at,
      consumed_at: null,
      attempts: 0
    };

    cleanOtps.push(newOtp);
    localStorage.setItem(STORAGE_KEYS.OTP_CODES, JSON.stringify(cleanOtps));

    return { code, expires_at };
  }

  /**
   * Request OTP with Cloudflare D1 & Resend integration (Strict - Server-side API key only)
   */
  public async requestOtpWithResend(
    email: string,
    purpose: OtpPurpose
  ): Promise<{ emailSent: boolean; message: string; errorDetail?: string; serverManaged?: boolean }> {
    const normalizedEmail = email.trim().toLowerCase();
    const local = this.requestOtp(normalizedEmail, purpose);
    let emailSent = false;
    let message = '';
    let errorDetail: string | undefined = undefined;
    let serverManaged = false;

    try {
      const res = await fetch('/api/auth/otp/request', {
        method: 'POST',
        credentials: 'include',
        headers: this.buildApiHeaders(true),
        body: JSON.stringify({
          email: normalizedEmail,
          purpose,
          code: local.code
        })
      });

      if (res.ok) {
        const data: any = await res.json();
        emailSent = !!data.emailSent;
        serverManaged = !!data.serverManaged;
        errorDetail = data.errorDetail;
        message = data.message || '';
      } else {
        const data: any = await res.json().catch(() => ({}));
        errorDetail = data.error || 'Máy chủ không thể gửi OTP lúc này.';
      }
    } catch (e: any) {
      errorDetail = e.message || 'Lỗi kết nối máy chủ gửi OTP';
    }

    return {
      emailSent,
      serverManaged,
      errorDetail,
      message: message || (emailSent
        ? `Đã gửi mã OTP đến ${normalizedEmail} qua Resend.`
        : `Chưa gửi được mail qua Resend.`)
    };
  }

  /**
   * Verify OTP with Cloudflare D1 server (establishes HttpOnly session cookie + in-memory token)
   */
  public async verifyOtpWithServer(
    email: string,
    code: string,
    purpose: OtpPurpose
  ): Promise<{ user: User; cloudEnabled: boolean }> {
    const normalizedEmail = email.trim().toLowerCase();
    const trimmedCode = code.trim();

    let res: Response | null = null;
    try {
      res = await fetch('/api/auth/otp/verify', {
        method: 'POST',
        credentials: 'include',
        headers: this.buildApiHeaders(true),
        body: JSON.stringify({
          email: normalizedEmail,
          code: trimmedCode,
          purpose
        })
      });
    } catch {
      res = null;
    }

    // If backend endpoint is reachable, treat it as the authoritative verifier
    if (res && res.status !== 404) {
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Mã OTP không hợp lệ hoặc đã hết hạn.');
      }

      if (typeof data.sessionToken === 'string' && data.sessionToken.length > 0) {
        memorySessionToken = data.sessionToken;
      }

      const now = Date.now();
      const serverUser: User = {
        id: data.user?.id || (normalizedEmail === 'huyhoangpham387@gmail.com' ? 'user-admin-huyhoang' : `user-${normalizedEmail.replace(/[^a-z0-9]/g, '_').slice(0, 48)}`),
        email: normalizedEmail,
        name: data.user?.name || normalizedEmail.split('@')[0],
        role: data.user?.role === 'ADMIN' ? 'ADMIN' : 'USER',
        status: data.user?.status || 'ACTIVE',
        email_verified_at: data.user?.email_verified_at || now,
        created_at: now,
        last_login_at: now
      };

      const savedUser = this.upsertUser(serverUser);
      if (purpose === 'LOGIN') {
        this.setCurrentUser(savedUser);
      }
      return { user: savedUser, cloudEnabled: Boolean(data.cloudEnabled) };
    }

    // Local preview fallback (only when /api/auth/otp/verify is absent)
    this.verifyOtp(normalizedEmail, trimmedCode, purpose);
    const existing = this.getUsers().find(u => u.email.toLowerCase() === normalizedEmail);
    if (!existing) {
      throw new Error('Không tìm thấy tài khoản tương ứng.');
    }
    existing.last_login_at = Date.now();
    const saved = this.upsertUser(existing);
    if (purpose === 'LOGIN') {
      this.setCurrentUser(saved);
    }
    return { user: saved, cloudEnabled: false };
  }

  /**
   * Verify OTP with Purpose Check, sorted newest first, with attempt recovery (BR-21)
   */
  public verifyOtp(email: string, code: string, expectedPurpose: OtpPurpose): boolean {
    const normalizedEmail = email.trim().toLowerCase();
    const otpsRaw = localStorage.getItem(STORAGE_KEYS.OTP_CODES);
    const otps: OtpCode[] = otpsRaw ? JSON.parse(otpsRaw) : [];
    const now = Date.now();

    // Find all valid active OTPs for this email, sorted newest first
    const activeOtps = otps.filter(
      o => o.email === normalizedEmail &&
           o.purpose === expectedPurpose &&
           o.consumed_at === null
    ).sort((a, b) => b.expires_at - a.expires_at);

    const targetOtp = activeOtps[0];

    if (!targetOtp || targetOtp.expires_at <= now) {
      throw new Error('Mã OTP không hợp lệ hoặc đã hết hạn. Vui lòng bấm "Gửi lại OTP mới" để nhận mã mới.');
    }

    if (targetOtp.attempts >= 5) {
      targetOtp.consumed_at = now; // Invalidate permanently
      localStorage.setItem(STORAGE_KEYS.OTP_CODES, JSON.stringify(otps));
      throw new Error('Mã OTP đã bị khóa do nhập sai quá 5 lần! Vui lòng bấm "Gửi lại OTP mới" để nhận mã mới.');
    }

    if (targetOtp.code !== code.trim()) {
      targetOtp.attempts += 1;
      if (targetOtp.attempts >= 5) {
        targetOtp.consumed_at = now; // Invalidate permanently upon 5th failure
        localStorage.setItem(STORAGE_KEYS.OTP_CODES, JSON.stringify(otps));
        throw new Error('Bạn đã nhập sai 5 lần! Mã OTP này đã bị hủy. Vui lòng bấm "Gửi lại OTP mới".');
      }
      localStorage.setItem(STORAGE_KEYS.OTP_CODES, JSON.stringify(otps));
      throw new Error(`Mã OTP không chính xác. Bạn còn ${5 - targetOtp.attempts} lần thử.`);
    }

    // Success: Consume OTP
    targetOtp.consumed_at = now;
    localStorage.setItem(STORAGE_KEYS.OTP_CODES, JSON.stringify(otps));
    return true;
  }


  /**
   * Guest Registration with email verification flow (ADD-01, BR-23, BR-24)
   */
  public registerUser(name: string, email: string): { user: User; otpCode: string } {
    const normalizedEmail = email.trim().toLowerCase();
    const users = this.getUsers();

    const existing = users.find(u => u.email.toLowerCase() === normalizedEmail);
    if (existing) {
      if (existing.status === 'BLOCKED') {
        throw new Error('Tài khoản này đã bị khóa khỏi hệ thống.');
      }
      if (existing.status === 'ACTIVE' || existing.status === 'PENDING') {
        throw new Error('Email này đã được đăng ký. Vui lòng chuyển sang tab Đăng Nhập.');
      }
    }

    const newUser: User = {
      id: existing ? existing.id : 'user-' + Date.now(),
      email: normalizedEmail,
      name: name.trim(),
      role: 'USER',
      status: 'PENDING_VERIFICATION',
      email_verified_at: null,
      created_at: Date.now()
    };

    const updatedUsers = existing ? users.map(u => u.id === existing.id ? newUser : u) : [...users, newUser];
    this.saveUsers(updatedUsers);

    // Generate VERIFY_EMAIL OTP
    const { code } = this.requestOtp(normalizedEmail, 'VERIFY_EMAIL');
    return { user: newUser, otpCode: code };
  }

  /**
   * Complete email verification: moves to PENDING for admin approval (BR-20)
   */
  public async completeEmailVerification(email: string, code: string): Promise<User> {
    await this.verifyOtpWithServer(email, code, 'VERIFY_EMAIL');
    const users = this.getUsers();
    const normalizedEmail = email.trim().toLowerCase();
    const userIndex = users.findIndex(u => u.email.toLowerCase() === normalizedEmail);
    if (userIndex === -1) {
      throw new Error('Không tìm thấy tài khoản tương ứng.');
    }

    users[userIndex].email_verified_at = Date.now();
    users[userIndex].status = 'PENDING'; // Ready for Admin review
    this.saveUsers(users);

    return users[userIndex];
  }

  /**
   * Admin approves user (ADD-02, BR-20)
   */
  public adminApproveUser(adminUser: User, targetUserId: string) {
    if (adminUser.role !== 'ADMIN') throw new Error('FORBIDDEN');
    const users = this.getUsers();
    const target = users.find(u => u.id === targetUserId);
    if (!target) throw new Error('Người dùng không tồn tại.');
    if (!target.email_verified_at) throw new Error('Không thể duyệt người dùng chưa xác minh email.');

    target.status = 'ACTIVE';
    this.saveUsers(users);

    // Audit log
    this.addAuditLog(adminUser, 'APPROVE_USER', target.id, target.email, 'Duyệt tài khoản người dùng.');
  }

  public adminRejectUser(adminUser: User, targetUserId: string, reason: string) {
    if (adminUser.role !== 'ADMIN') throw new Error('FORBIDDEN');
    const users = this.getUsers();
    const target = users.find(u => u.id === targetUserId);
    if (!target) throw new Error('Người dùng không tồn tại.');

    target.status = 'REJECTED';
    this.saveUsers(users);

    this.addAuditLog(adminUser, 'REJECT_USER', target.id, target.email, `Từ chối duyệt: ${reason}`);
  }

  public adminToggleBlockUser(adminUser: User, targetUserId: string, block: boolean) {
    if (adminUser.role !== 'ADMIN') throw new Error('FORBIDDEN');
    const users = this.getUsers();
    const target = users.find(u => u.id === targetUserId);
    if (!target) throw new Error('Người dùng không tồn tại.');
    if (target.id === adminUser.id) throw new Error('Không thể tự khóa tài khoản của chính mình.');

    target.status = block ? 'BLOCKED' : 'ACTIVE';
    this.saveUsers(users);

    this.addAuditLog(
      adminUser,
      block ? 'BLOCK_USER' : 'UNBLOCK_USER',
      target.id,
      target.email,
      block ? 'Khóa quyền truy cập' : 'Mở khóa tài khoản'
    );
  }

  // --- Audit Logs (ADD-02) ---

  public getAuditLogs(adminUser: User): AuditLog[] {
    if (adminUser.role !== 'ADMIN') throw new Error('FORBIDDEN');
    const raw = localStorage.getItem(STORAGE_KEYS.AUDIT_LOGS);
    return raw ? JSON.parse(raw) : [];
  }

  public addAuditLog(
    actor: User,
    action: AuditLog['action'],
    targetId: string,
    targetEmail: string,
    details: string
  ) {
    const logs = this.getAuditLogs(actor);
    const newLog: AuditLog = {
      id: 'audit-' + Date.now(),
      actor_id: actor.id,
      actor_email: actor.email,
      action,
      target_id: targetId,
      target_email: targetEmail,
      details,
      timestamp: Date.now()
    };
    logs.unshift(newLog);
    localStorage.setItem(STORAGE_KEYS.AUDIT_LOGS, JSON.stringify(logs.slice(0, 200)));
  }

  // --- Exams & Topics (ADD-03, BR-26, BR-27) ---

  public getExams(userId: string): Exam[] {
    const raw = localStorage.getItem(STORAGE_KEYS.EXAMS);
    const all: Exam[] = raw ? JSON.parse(raw) : [];
    return all.filter(e => e.user_id === userId);
  }

  public saveExam(exam: Exam, userId: string): Exam {
    const raw = localStorage.getItem(STORAGE_KEYS.EXAMS);
    const all: Exam[] = raw ? JSON.parse(raw) : [];
    const index = all.findIndex(e => e.id === exam.id && e.user_id === userId);

    const now = Date.now();
    const updated: Exam = {
      ...exam,
      user_id: userId,
      is_preset: false,
      updated_at: now
    };

    if (index >= 0) {
      all[index] = updated;
    } else {
      updated.id = updated.id || 'exam-' + Date.now();
      updated.created_at = now;
      all.push(updated);
    }

    localStorage.setItem(STORAGE_KEYS.EXAMS, JSON.stringify(all));
    this.clearDeleted(userId, 'exams', updated.id);
    this.scheduleCloudPush(userId);
    return updated;
  }

  public deleteExam(examId: string, userId: string): void {
    const now = Date.now();
    const allExams: Exam[] = JSON.parse(localStorage.getItem(STORAGE_KEYS.EXAMS) || '[]');
    localStorage.setItem(
      STORAGE_KEYS.EXAMS,
      JSON.stringify(allExams.filter(e => !(e.id === examId && e.user_id === userId)))
    );

    const allTopics: Topic[] = JSON.parse(localStorage.getItem(STORAGE_KEYS.TOPICS) || '[]');
    const removedTopicIds = allTopics.filter(t => t.exam_id === examId && t.user_id === userId).map(t => t.id);
    localStorage.setItem(
      STORAGE_KEYS.TOPICS,
      JSON.stringify(allTopics.filter(t => !(t.exam_id === examId && t.user_id === userId)))
    );

    const allQuestions: Question[] = JSON.parse(localStorage.getItem(STORAGE_KEYS.QUESTIONS) || '[]');
    const removedQuestionIds = allQuestions.filter(q => q.exam_id === examId && q.user_id === userId).map(q => q.id);
    localStorage.setItem(
      STORAGE_KEYS.QUESTIONS,
      JSON.stringify(allQuestions.filter(q => !(q.exam_id === examId && q.user_id === userId)))
    );

    const allProgress: QuestionProgress[] = JSON.parse(localStorage.getItem(STORAGE_KEYS.PROGRESS) || '[]');
    localStorage.setItem(
      STORAGE_KEYS.PROGRESS,
      JSON.stringify(allProgress.filter(p => !(p.exam_id === examId && p.user_id === userId)))
    );

    this.markDeleted(userId, 'exams', [examId], now);
    this.markDeleted(userId, 'topics', removedTopicIds, now);
    this.markDeleted(userId, 'questions', removedQuestionIds, now);
    this.scheduleCloudPush(userId);
  }

  public getTopics(examId: string, userId: string): Topic[] {
    const raw = localStorage.getItem(STORAGE_KEYS.TOPICS);
    const all: Topic[] = raw ? JSON.parse(raw) : [];
    return all.filter(t => t.exam_id === examId && t.user_id === userId);
  }

  public saveTopic(topic: Topic, userId: string): Topic {
    const raw = localStorage.getItem(STORAGE_KEYS.TOPICS);
    const all: Topic[] = raw ? JSON.parse(raw) : [];
    const index = all.findIndex(t => t.id === topic.id && t.user_id === userId);

    const updated: Topic = {
      ...topic,
      user_id: userId,
      id: topic.id || 'topic-' + Date.now(),
      updated_at: Date.now()
    };

    if (index >= 0) {
      all[index] = updated;
    } else {
      all.push(updated);
    }

    localStorage.setItem(STORAGE_KEYS.TOPICS, JSON.stringify(all));
    this.clearDeleted(userId, 'topics', updated.id);
    this.scheduleCloudPush(userId);
    return updated;
  }

  /**
   * Delete Topic with BR-36 Impact notice
   */
  public deleteTopic(topicId: string, userId: string): { affectedQuestions: number } {
    const now = Date.now();
    const topicsRaw = localStorage.getItem(STORAGE_KEYS.TOPICS);
    const topics: Topic[] = topicsRaw ? JSON.parse(topicsRaw) : [];
    const filteredTopics = topics.filter(t => !(t.id === topicId && t.user_id === userId));
    localStorage.setItem(STORAGE_KEYS.TOPICS, JSON.stringify(filteredTopics));

    // Update affected questions (BR-34, BR-35: remove topic from question)
    let affected = 0;
    const allQuestionsRaw = localStorage.getItem(STORAGE_KEYS.QUESTIONS);
    const allQuestions: Question[] = allQuestionsRaw ? JSON.parse(allQuestionsRaw) : [];

    allQuestions.forEach(q => {
      if (q.user_id === userId && q.topics.includes(topicId)) {
        q.topics = q.topics.filter(tid => tid !== topicId);
        q.updated_at = now;
        affected++;
      }
    });

    localStorage.setItem(STORAGE_KEYS.QUESTIONS, JSON.stringify(allQuestions));
    this.markDeleted(userId, 'topics', [topicId], now);
    this.scheduleCloudPush(userId);
    return { affectedQuestions: affected };
  }

  // --- Questions (ADD-03, ADD-04, BR-26, BR-32) ---

  public getQuestionsByExam(examId: string, userId: string): Question[] {
    const raw = localStorage.getItem(STORAGE_KEYS.QUESTIONS);
    const all: Question[] = raw ? JSON.parse(raw) : [];
    return all.filter(q => {
      if (q.user_id !== userId) return false;
      return examId ? q.exam_id === examId : true;
    });
  }

  /**
   * BR-32: Total Question count deduplicated per exam
   */
  public getExamQuestionStats(examId: string, userId: string) {
    const questions = this.getQuestionsByExam(examId, userId);
    const uniqueIds = new Set(questions.map(q => q.id));
    return {
      totalQuestions: uniqueIds.size,
      singleCount: questions.filter(q => q.type === 'SINGLE').length,
      multiCount: questions.filter(q => q.type === 'MULTI').length,
      trueFalseCount: questions.filter(q => q.type === 'TRUE_FALSE').length,
      flashcardCount: questions.filter(q => q.type === 'FLASHCARD').length
    };
  }

  /**
   * Question validation (ADD-04)
   */
  public validateQuestion(q: Partial<Question>): string[] {
    const errors: string[] = [];
    if (!q.content || q.content.trim().length === 0) {
      errors.push('Nội dung câu hỏi / Mặt trước Flashcard không được để trống.');
    }

    if (q.type === 'FLASHCARD') {
      if (!q.answer_content || q.answer_content.trim().length === 0) {
        errors.push('Mặt sau Flashcard (answer_content) là bắt buộc và không được để trống (ADD-04).');
      }
    } else if (q.type === 'TRUE_FALSE') {
      if (!q.options || q.options.length !== 2) {
        errors.push('Câu hỏi Đúng / Sai (True/False) phải có đúng 2 lựa chọn True và False.');
      }
      if (!q.correct || q.correct.length !== 1) {
        errors.push('Câu hỏi Đúng / Sai (True/False) phải chọn đúng 1 đáp án (True hoặc False).');
      }
    } else {
      // SINGLE or MULTI
      if (!q.options || q.options.length < 2) {
        errors.push('Câu hỏi trắc nghiệm phải có ít nhất 2 đáp án lựa chọn.');
      }
      if (!q.correct || q.correct.length === 0) {
        errors.push('Phải chọn ít nhất một đáp án đúng.');
      }
      if (q.type === 'SINGLE' && q.correct && q.correct.length > 1) {
        errors.push('Câu hỏi SINGLE chỉ được phép có đúng 1 đáp án chính xác.');
      }
    }

    return errors;
  }

  public saveQuestion(question: Question, userId: string): Question {
    const errors = this.validateQuestion(question);
    if (errors.length > 0) {
      throw new Error(`Lỗi dữ liệu: ${errors.join(', ')}`);
    }

    const raw = localStorage.getItem(STORAGE_KEYS.QUESTIONS);
    const all: Question[] = raw ? JSON.parse(raw) : [];
    const index = all.findIndex(q => q.id === question.id);

    const now = Date.now();
    const updated: Question = {
      ...question,
      user_id: userId,
      version: (question.version || 0) + 1,
      updated_at: now
    };

    if (index >= 0) {
      all[index] = updated;
    } else {
      updated.id = updated.id || 'q-' + Date.now();
      updated.created_at = now;
      all.push(updated);
    }

    localStorage.setItem(STORAGE_KEYS.QUESTIONS, JSON.stringify(all));
    this.clearDeleted(userId, 'questions', updated.id);
    this.scheduleCloudPush(userId);
    return updated;
  }

  public deleteQuestion(questionId: string, userId: string) {
    const raw = localStorage.getItem(STORAGE_KEYS.QUESTIONS);
    const all: Question[] = raw ? JSON.parse(raw) : [];
    const filtered = all.filter(q => !(q.id === questionId && (q.user_id === userId || q.source === 'PRESET')));
    localStorage.setItem(STORAGE_KEYS.QUESTIONS, JSON.stringify(filtered));
    this.markDeleted(userId, 'questions', [questionId]);
    this.scheduleCloudPush(userId);
  }

  /**
   * Delete all questions belonging to an exam (Clean slate for custom dumps)
   */
  public clearExamQuestions(examId: string, userId: string): number {
    const raw = localStorage.getItem(STORAGE_KEYS.QUESTIONS);
    const all: Question[] = raw ? JSON.parse(raw) : [];
    const removedIds = all.filter(q => q.exam_id === examId && q.user_id === userId).map(q => q.id);
    const filtered = all.filter(q => !(q.exam_id === examId && q.user_id === userId));
    localStorage.setItem(STORAGE_KEYS.QUESTIONS, JSON.stringify(filtered));
    this.markDeleted(userId, 'questions', removedIds);
    this.scheduleCloudPush(userId);
    return removedIds.length;
  }

  /**
   * Purge all sample mock data for zero-sample clean start
   */
  public clearAllMockExams(userId: string): void {
    localStorage.setItem(STORAGE_KEYS.EXAMS, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.TOPICS, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.QUESTIONS, JSON.stringify([]));
  }

  // --- Spaced Repetition (SM-2) & Progress ---

  public getProgressList(userId: string, examId?: string): QuestionProgress[] {
    const raw = localStorage.getItem(STORAGE_KEYS.PROGRESS);
    const all: QuestionProgress[] = raw ? JSON.parse(raw) : [];
    return all.filter(p => p.user_id === userId && (examId ? p.exam_id === examId : true));
  }

  public getQuestionProgress(userId: string, questionId: string): QuestionProgress | undefined {
    const list = this.getProgressList(userId);
    return list.find(p => p.question_id === questionId);
  }

  public recordReview(
    userId: string,
    questionId: string,
    examId: string,
    rating: 'AGAIN' | 'HARD' | 'GOOD' | 'EASY',
    isCorrect: boolean,
    elapsedMs: number
  ): QuestionProgress {
    const raw = localStorage.getItem(STORAGE_KEYS.PROGRESS);
    const all: QuestionProgress[] = raw ? JSON.parse(raw) : [];
    const current = all.find(p => p.user_id === userId && p.question_id === questionId);

    const sm2 = calculateSM2(current, rating);

    const updated: QuestionProgress = {
      user_id: userId,
      question_id: questionId,
      exam_id: examId,
      reps: sm2.reps,
      interval_days: sm2.interval_days,
      ease: sm2.ease,
      lapses: sm2.lapses,
      due_at: sm2.due_at,
      last_reviewed_at: Date.now(),
      status: sm2.status,
      history: [
        ...(current?.history || []),
        {
          rating,
          is_correct: isCorrect,
          elapsed_ms: elapsedMs,
          timestamp: Date.now()
        }
      ]
    };

    const index = all.findIndex(p => p.user_id === userId && p.question_id === questionId);
    if (index >= 0) {
      all[index] = updated;
    } else {
      all.push(updated);
    }

    localStorage.setItem(STORAGE_KEYS.PROGRESS, JSON.stringify(all));
    this.scheduleCloudPush(userId);
    return updated;
  }

  // --- Mock Exam System (ADD-10, ADD-11, ADD-12) ---

  public getMockAttempts(userId: string): MockAttempt[] {
    const raw = localStorage.getItem(STORAGE_KEYS.MOCK_ATTEMPTS);
    const all: MockAttempt[] = raw ? JSON.parse(raw) : [];
    return all.filter(a => a.user_id === userId);
  }

  public getActiveMockAttempt(userId: string): MockAttempt | null {
    const attempts = this.getMockAttempts(userId);
    return attempts.find(a => a.status === 'IN_PROGRESS') || null;
  }

  /**
   * ADD-10: Max 1 IN_PROGRESS mock exam per user account.
   */
  public startMockExam(
    userId: string,
    exam: Exam,
    questions: Question[],
    durationMinutes: number,
    customPassingScore?: number
  ): MockAttempt {
    const active = this.getActiveMockAttempt(userId);
    if (active) {
      throw new Error('MOCK_EXAM_IN_PROGRESS: Bạn đang có một bài thi thử chưa nộp. Hãy hoàn thành hoặc hủy bài thi trước khi bắt đầu bài mới.');
    }

    const now = Date.now();
    const deadline_at = now + durationMinutes * 60 * 1000;

    const items = questions.map(q => ({
      question_id: q.id,
      snapshot: q, // Snapshot of question at start
      selected_answers: [],
      is_flagged: false,
      version: 1
    }));

    const passing = (typeof customPassingScore === 'number' && customPassingScore > 0)
      ? customPassingScore
      : exam.passing_score;

    const newAttempt: MockAttempt = {
      id: 'mock-' + Date.now(),
      user_id: userId,
      exam_id: exam.id,
      status: 'IN_PROGRESS',
      started_at: now,
      deadline_at,
      duration_minutes: durationMinutes,
      passing_score: passing,
      total_questions: items.length,
      version: 1,
      items
    };

    const all = JSON.parse(localStorage.getItem(STORAGE_KEYS.MOCK_ATTEMPTS) || '[]') as MockAttempt[];
    all.unshift(newAttempt);
    localStorage.setItem(STORAGE_KEYS.MOCK_ATTEMPTS, JSON.stringify(all));
    this.scheduleCloudPush(userId);

    return newAttempt;
  }

  /**
   * ADD-11: Optimistic Concurrency Control for answer autosave.
   */
  public updateAttemptItem(
    userId: string,
    attemptId: string,
    questionId: string,
    selectedAnswers: string[],
    isFlagged: boolean,
    expectedVersion: number
  ): { success: boolean; currentVersion: number; deadlineReached?: boolean } {
    const all = JSON.parse(localStorage.getItem(STORAGE_KEYS.MOCK_ATTEMPTS) || '[]') as MockAttempt[];
    const attempt = all.find(a => a.id === attemptId && a.user_id === userId);

    if (!attempt) throw new Error('Không tìm thấy bài thi.');
    if (attempt.status !== 'IN_PROGRESS') {
      return { success: false, currentVersion: 0, deadlineReached: true };
    }

    // ADD-12: Check server deadline
    const now = Date.now();
    if (now > attempt.deadline_at + 15000) { // 15s grace period
      return { success: false, currentVersion: 0, deadlineReached: true };
    }

    const item = attempt.items.find(i => i.question_id === questionId);
    if (!item) throw new Error('Không tìm thấy câu hỏi trong bài thi.');

    // Optimistic Concurrency check
    if (item.version !== expectedVersion) {
      throw new Error(`CONCURRENT_UPDATE: Dữ liệu câu hỏi đã được sửa trên thiết bị khác (Phiên bản máy: ${expectedVersion}, Phiên bản hệ thống: ${item.version}).`);
    }

    item.selected_answers = selectedAnswers;
    item.is_flagged = isFlagged;
    item.version += 1;
    attempt.version += 1;

    localStorage.setItem(STORAGE_KEYS.MOCK_ATTEMPTS, JSON.stringify(all));
    this.scheduleCloudPush(userId);
    return { success: true, currentVersion: item.version };
  }

  /**
   * Submit and Grade Mock Exam (ADD-12 Idempotent)
   */
  public submitMockExam(userId: string, attemptId: string): MockAttempt {
    const all = JSON.parse(localStorage.getItem(STORAGE_KEYS.MOCK_ATTEMPTS) || '[]') as MockAttempt[];
    const attempt = all.find(a => a.id === attemptId && a.user_id === userId);

    if (!attempt) throw new Error('Không tìm thấy bài thi.');
    if (attempt.status === 'COMPLETED') {
      return attempt; // Idempotent return
    }

    let correctCount = 0;
    const topicsMap: Record<string, { total: number; correct: number; name: string }> = {};

    attempt.items.forEach(item => {
      const snap = item.snapshot;
      let isCorrect = false;

      const isMulti = snap.type === 'MULTI' || (snap.correct && snap.correct.length > 1);
      if (isMulti) {
        const expectedSet = new Set(snap.correct || []);
        const chosenSet = new Set(item.selected_answers);
        isCorrect = expectedSet.size > 0 && expectedSet.size === chosenSet.size && [...expectedSet].every(k => chosenSet.has(k));
      } else if (snap.type === 'SINGLE' || snap.type === 'TRUE_FALSE') {
        const expected = snap.correct?.[0];
        isCorrect = item.selected_answers.length === 1 && item.selected_answers[0] === expected;
      } else {
        // Flashcard in mock mode
        isCorrect = item.selected_answers.length > 0;
      }

      item.is_correct = isCorrect;
      if (isCorrect) correctCount++;

      // Tally topics
      snap.topics.forEach(tid => {
        if (!topicsMap[tid]) {
          topicsMap[tid] = { total: 0, correct: 0, name: tid };
        }
        topicsMap[tid].total += 1;
        if (isCorrect) topicsMap[tid].correct += 1;
      });
    });

    const scorePercentage = Math.round((correctCount / Math.max(1, attempt.total_questions)) * 100);
    const isPassed = scorePercentage >= attempt.passing_score;

    attempt.status = 'COMPLETED';
    attempt.submitted_at = Date.now();
    attempt.correct_count = correctCount;
    attempt.score_percentage = scorePercentage;
    attempt.is_passed = isPassed;

    // Load topic names
    const examTopics = this.getTopics(attempt.exam_id, userId);
    attempt.topic_breakdown = Object.entries(topicsMap).map(([tid, val]) => {
      const found = examTopics.find(t => t.id === tid);
      return {
        topic_id: tid,
        topic_name: found ? found.name : 'Chung / Kiến thức cốt lõi',
        total: val.total,
        correct: val.correct,
        percentage: Math.round((val.correct / Math.max(1, val.total)) * 100)
      };
    });

    localStorage.setItem(STORAGE_KEYS.MOCK_ATTEMPTS, JSON.stringify(all));
    this.scheduleCloudPush(userId);
    return attempt;
  }

  public abandonMockExam(userId: string, attemptId: string) {
    const all = JSON.parse(localStorage.getItem(STORAGE_KEYS.MOCK_ATTEMPTS) || '[]') as MockAttempt[];
    const attempt = all.find(a => a.id === attemptId && a.user_id === userId);
    if (attempt) {
      attempt.status = 'ABANDONED';
      localStorage.setItem(STORAGE_KEYS.MOCK_ATTEMPTS, JSON.stringify(all));
      this.scheduleCloudPush(userId);
    }
  }

  // --- Import / Export (ADD-13, ADD-16) ---

  public commitImportedQuestions(
    examId: string,
    userId: string,
    questions: IntermediateQuestion[],
    strategy: DuplicateStrategy
  ): { added: number; updated: number; skipped: number } {
    const existing = this.getQuestionsByExam(examId, userId);
    let added = 0;
    let updated = 0;
    let skipped = 0;

    questions.forEach(q => {
      // Find duplicate based on trimmed content
      const normContent = q.content.trim().toLowerCase();
      const match = existing.find(e => e.content.trim().toLowerCase() === normContent);

      if (match) {
        if (strategy === 'SKIP') {
          skipped++;
          return;
        } else if (strategy === 'UPDATE_EXISTING') {
          this.saveQuestion({
            ...match,
            type: q.type,
            content: q.content,
            options: q.options,
            correct: q.correct,
            answer_content: q.answer_content,
            explanation: q.explanation,
            topics: q.topics.length ? q.topics : match.topics,
            difficulty: q.difficulty,
            updated_at: Date.now()
          }, userId);
          updated++;
          return;
        }
      }

      // Add new
      this.saveQuestion({
        id: 'q-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
        exam_id: examId,
        user_id: userId,
        type: q.type,
        content: q.content,
        options: q.options || [],
        correct: q.correct || [],
        answer_content: q.answer_content || null,
        explanation: q.explanation || '',
        topics: q.topics || [],
        difficulty: q.difficulty || 2,
        source: 'DOCX',
        version: 1,
        created_at: Date.now(),
        updated_at: Date.now()
      }, userId);
      added++;
    });

    return { added, updated, skipped };
  }

  /**
   * Export all user data (ADD-16)
   */
  public exportUserData(userId: string) {
    const exams = this.getExams(userId);
    const questions = this.getQuestionsByExam('', userId);
    const progress = this.getProgressList(userId);
    const attempts = this.getMockAttempts(userId);

    return {
      exported_at: new Date().toISOString(),
      user_id: userId,
      exams,
      questions,
      progress,
      mock_attempts: attempts
    };
  }

  /**
   * Delete account and user data (ADD-16)
   */
  public deleteUserAccount(adminOrUser: User, targetUserId: string) {
    const users = this.getUsers().filter(u => u.id !== targetUserId);
    this.saveUsers(users);

    // Clean user exams, questions, progress
    const allExams = (JSON.parse(localStorage.getItem(STORAGE_KEYS.EXAMS) || '[]') as Exam[]).filter(e => e.user_id !== targetUserId);
    localStorage.setItem(STORAGE_KEYS.EXAMS, JSON.stringify(allExams));

    const allQuestions = (JSON.parse(localStorage.getItem(STORAGE_KEYS.QUESTIONS) || '[]') as Question[]).filter(q => q.user_id !== targetUserId);
    localStorage.setItem(STORAGE_KEYS.QUESTIONS, JSON.stringify(allQuestions));

    const allProgress = (JSON.parse(localStorage.getItem(STORAGE_KEYS.PROGRESS) || '[]') as QuestionProgress[]).filter(p => p.user_id !== targetUserId);
    localStorage.setItem(STORAGE_KEYS.PROGRESS, JSON.stringify(allProgress));

    const allAttempts = (JSON.parse(localStorage.getItem(STORAGE_KEYS.MOCK_ATTEMPTS) || '[]') as MockAttempt[]).filter(a => a.user_id !== targetUserId);
    localStorage.setItem(STORAGE_KEYS.MOCK_ATTEMPTS, JSON.stringify(allAttempts));
  }
}

export const storage = new StorageService();
