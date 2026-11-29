/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef } from 'react';
import { Navbar } from './components/Navbar';
import { DashboardView } from './components/DashboardView';
import { QuestionManager } from './components/QuestionManager';
import { StudySessionView } from './components/StudySessionView';
import { MockExamRunner } from './components/MockExamRunner';
import { MockExamResult } from './components/MockExamResult';
import { AdminPanel } from './components/AdminPanel';
import { AuthModal } from './components/AuthModal';
import { ImportModal } from './components/ImportModal';
import { AccountSettingsModal } from './components/AccountSettingsModal';
import { Exam, MockAttempt, Question, Topic, User } from './types';
import { CloudSyncState, storage } from './utils/storage';
import { KeyRound, Sparkles, BookOpen, Plus, X, CloudUpload } from 'lucide-react';

export default function App() {
  const [currentUser, setCurrentUser] = useState<User | null>(() => storage.getCurrentUser());
  const [allUsers, setAllUsers] = useState<User[]>(() => storage.getUsers());
  const [exams, setExams] = useState<Exam[]>(() => currentUser ? storage.getExams(currentUser.id) : []);
  const [activeExam, setActiveExam] = useState<Exam | null>(() => exams[0] || null);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [questions, setQuestions] = useState<Question[]>([]);

  // Navigation state
  const [activeTab, setActiveTab] = useState<'dashboard' | 'questions' | 'study' | 'mock' | 'admin'>('dashboard');
  const [activeMockAttempt, setActiveMockAttempt] = useState<MockAttempt | null>(null);
  const [viewingResultAttempt, setViewingResultAttempt] = useState<MockAttempt | null>(null);

  // Modals state
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);
  const [authInitialEmail, setAuthInitialEmail] = useState<string | undefined>(undefined);
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [isAccountSettingsOpen, setIsAccountSettingsOpen] = useState(false);

  // Cloud sync state (Cloudflare D1 cross-device sync)
  const [cloudSyncState, setCloudSyncState] = useState<CloudSyncState>(() => storage.getCloudSyncState());
  const [dismissReauthBanner, setDismissReauthBanner] = useState(false);
  const lastAutoSyncRef = useRef<number>(0);

  // Create / Edit Certificate (Exam) Modal
  const [isExamModalOpen, setIsExamModalOpen] = useState(false);
  const [editingExam, setEditingExam] = useState<Exam | null>(null);
  const [examTitle, setExamTitle] = useState('');
  const [examCode, setExamCode] = useState('');
  const [examDesc, setExamDesc] = useState('');
  const [examColor, setExamColor] = useState('#3b82f6');
  const [examPassingScore, setExamPassingScore] = useState(70);
  const [examDuration, setExamDuration] = useState(60);

  // Reload data when active user or active exam changes
  const reloadData = (preferredExamId?: string) => {
    const updatedUser = storage.getCurrentUser();
    setCurrentUser(updatedUser);
    setAllUsers(storage.getUsers());

    if (updatedUser) {
      const userExams = storage.getExams(updatedUser.id);
      setExams(userExams);

      const targetId = (typeof preferredExamId === 'string' && preferredExamId) ? preferredExamId : activeExam?.id;
      const currentSelectedExam = targetId
        ? (userExams.find(e => e.id === targetId) || userExams[0] || null)
        : (userExams[0] || null);

      setActiveExam(currentSelectedExam);

      if (currentSelectedExam) {
        setTopics(storage.getTopics(currentSelectedExam.id, updatedUser.id));
        setQuestions(storage.getQuestionsByExam(currentSelectedExam.id, updatedUser.id));
      } else {
        setTopics([]);
        setQuestions([]);
      }

      // Check active mock attempt (ADD-10)
      const runningAttempt = storage.getActiveMockAttempt(updatedUser.id);
      setActiveMockAttempt(runningAttempt);
    } else {
      setExams([]);
      setActiveExam(null);
      setTopics([]);
      setQuestions([]);
      setActiveMockAttempt(null);
    }
  };

  const handleOpenCreateExam = () => {
    setEditingExam(null);
    setExamTitle('');
    setExamCode('');
    setExamDesc('');
    setExamColor('#3b82f6');
    setExamPassingScore(70);
    setExamDuration(60);
    setIsExamModalOpen(true);
  };

  const handleOpenEditExam = (exam: Exam) => {
    setEditingExam(exam);
    setExamTitle(exam.title);
    setExamCode(exam.code);
    setExamDesc(exam.description || '');
    setExamColor(exam.color || '#3b82f6');
    setExamPassingScore(exam.passing_score || 70);
    setExamDuration(exam.default_time_minutes || 60);
    setIsExamModalOpen(true);
  };

  const handleSaveExam = (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentUser || !examTitle.trim()) return;

    const trimmedTitle = examTitle.trim();
    const trimmedCode = examCode.trim() || trimmedTitle;

    const saved = storage.saveExam(
      {
        id: editingExam?.id || 'exam-' + Date.now(),
        user_id: currentUser.id,
        code: trimmedCode,
        title: trimmedTitle,
        description: examDesc.trim() || `Bộ đề ôn thi cho ${trimmedTitle}`,
        icon: editingExam?.icon || 'BookOpen',
        color: examColor,
        passing_score: Math.min(100, Math.max(1, Number(examPassingScore) || 70)),
        default_time_minutes: Math.max(5, Number(examDuration) || 60),
        is_preset: false,
        created_at: editingExam?.created_at || Date.now(),
        updated_at: Date.now()
      },
      currentUser.id
    );

    // Auto-create a matching default topic for newly created certificates
    if (!editingExam) {
      storage.saveTopic(
        {
          id: 'topic-' + Date.now(),
          exam_id: saved.id,
          user_id: currentUser.id,
          name: trimmedTitle,
          description: examDesc.trim(),
          color: examColor
        },
        currentUser.id
      );
    }

    setIsExamModalOpen(false);
    setEditingExam(null);
    reloadData(saved.id);
  };

  const handleDeleteExam = (exam: Exam) => {
    if (!currentUser) return;
    if (window.confirm(`Bạn có chắc muốn xóa chứng chỉ "${exam.title}" cùng toàn bộ chủ đề và câu hỏi bên trong?`)) {
      storage.deleteExam(exam.id, currentUser.id);
      const remaining = storage.getExams(currentUser.id);
      reloadData(remaining[0]?.id);
    }
  };

  useEffect(() => {
    return storage.subscribeCloudSync(setCloudSyncState);
  }, []);

  const runCloudSync = async (user: User, opts: { force?: boolean; promptReauth?: boolean } = {}) => {
    const now = Date.now();
    if (!opts.force && now - lastAutoSyncRef.current < 15000) return;
    lastAutoSyncRef.current = now;

    const result = await storage.syncWithCloud(user);
    if (result.changed) {
      reloadData();
    }
    if (opts.promptReauth && result.status === 'NEEDS_REAUTH') {
      setDismissReauthBanner(false);
      setAuthInitialEmail(user.email);
      setIsAuthModalOpen(true);
    }
  };

  useEffect(() => {
    reloadData();
    if (currentUser) {
      setDismissReauthBanner(false);
      runCloudSync(currentUser, { force: true, promptReauth: false });
    }
  }, [currentUser?.id]);

  // Automatically pull latest changes when switching between PC and Phone tabs
  useEffect(() => {
    if (!currentUser) return;
    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        runCloudSync(currentUser, { force: false, promptReauth: false });
      }
    };
    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    return () => {
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    };
  }, [currentUser?.id]);

  useEffect(() => {
    if (activeExam && currentUser) {
      setTopics(storage.getTopics(activeExam.id, currentUser.id));
      setQuestions(storage.getQuestionsByExam(activeExam.id, currentUser.id));
    }
  }, [activeExam?.id]);

  // Switch demo user
  const handleSwitchUser = (newUser: User) => {
    storage.setCurrentUser(newUser);
    setCurrentUser(newUser);
  };

  // Logout handler (BR-21)
  const handleLogout = () => {
    storage.logout();
    setCurrentUser(null);
    setActiveTab('dashboard');
    setActiveMockAttempt(null);
    setViewingResultAttempt(null);
  };

  // Finish mock attempt handler
  const handleFinishMockAttempt = (attempt: MockAttempt) => {
    setActiveMockAttempt(null);
    setViewingResultAttempt(attempt);
    reloadData();
  };

  // Retake mock exam
  const handleRetakeMock = () => {
    setViewingResultAttempt(null);
    setActiveTab('mock');
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col font-sans selection:bg-blue-500 selection:text-white">
      {/* Top Universal Navbar */}
      <Navbar
        currentUser={currentUser}
        activeExam={activeExam}
        exams={exams}
        topics={topics}
        onSelectExam={(exam) => {
          setActiveExam(exam);
          setViewingResultAttempt(null);
        }}
        onOpenCreateExam={handleOpenCreateExam}
        onEditExam={handleOpenEditExam}
        onDeleteExam={handleDeleteExam}
        activeTab={activeTab}
        onChangeTab={(tab) => {
          if (!currentUser && tab !== 'dashboard') {
            setIsAuthModalOpen(true);
            return;
          }
          setActiveTab(tab);
          setViewingResultAttempt(null);
        }}
        onOpenAuth={() => {
          setAuthInitialEmail(undefined);
          setIsAuthModalOpen(true);
        }}
        onOpenAccountSettings={() => setIsAccountSettingsOpen(true)}
        onSwitchUser={handleSwitchUser}
        onLogout={handleLogout}
        allUsers={allUsers}
        activeMockAttempt={activeMockAttempt}
        onResumeMock={() => {
          setActiveTab('mock');
          setViewingResultAttempt(null);
        }}
        onSyncNow={currentUser ? () => runCloudSync(currentUser, { force: true, promptReauth: true }) : undefined}
        isSyncing={cloudSyncState.status === 'SYNCING'}
      />

      {/* Main Content Area */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
        {/* One-time action prompt when an existing PC browser session needs OTP verification to upload local data to Cloudflare D1 */}
        {currentUser && cloudSyncState.status === 'NEEDS_REAUTH' && !dismissReauthBanner && (
          <div className="mb-6 p-4 rounded-2xl bg-blue-500/10 border border-blue-500/35 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-xl bg-blue-500/20 text-blue-300 flex items-center justify-center shrink-0 mt-0.5">
                <CloudUpload className="w-5 h-5" />
              </div>
              <div>
                <div className="text-sm font-bold text-white">
                  Kích hoạt đồng bộ dữ liệu giữa Máy tính & Điện thoại
                </div>
                <p className="text-xs text-slate-300 mt-0.5 leading-relaxed">
                  Xác thực lại OTP 1 lần trên thiết bị này để đẩy toàn bộ dữ liệu hiện có của tài khoản <span className="font-mono text-blue-300">{currentUser.email}</span> lên Cloudflare D1 và tự động đồng bộ sang các thiết bị khác.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setAuthInitialEmail(currentUser.email);
                  setIsAuthModalOpen(true);
                }}
                className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs transition cursor-pointer shadow-lg shadow-blue-600/25"
              >
                Xác thực OTP & Đồng bộ ngay
              </button>
              <button
                type="button"
                onClick={() => setDismissReauthBanner(true)}
                className="p-2 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800 transition cursor-pointer"
                aria-label="Đóng thông báo"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}

        {!currentUser ? (
          /* GUEST / LANDING VIEW REQUIRING LOGIN */
          <div className="py-10 sm:py-16 text-center max-w-3xl mx-auto space-y-8 animate-in fade-in">
            <div className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-blue-500/15 border border-blue-500/30 text-blue-400 text-xs font-bold shadow-sm">
              <Sparkles className="w-4 h-4 text-blue-400" />
              <span>CertFlash • Nền tảng Ôn Thi Flashcard & Thi Thử Chứng Chỉ</span>
            </div>

            <div className="space-y-4">
              <h1 className="text-3xl sm:text-5xl font-black text-white tracking-tight leading-tight">
                Hệ Thống Ôn Thi Chứng Chỉ <br />
                <span className="bg-gradient-to-r from-blue-400 via-indigo-400 to-purple-400 bg-clip-text text-transparent">
                  Khoa Học & Tự Động Hóa
                </span>
              </h1>
              <p className="text-sm sm:text-base text-slate-300 max-w-2xl mx-auto leading-relaxed">
                Vui lòng đăng nhập bằng địa chỉ Gmail của bạn để nhận mã OTP xác thực an toàn. Bạn có thể tự nạp đề thi dạng <strong>Word (.docx)</strong> hoặc <strong>PDF (.pdf)</strong>, ôn luyện thuật toán SM-2 và thi thử bấm giờ.
              </p>
            </div>

            <div className="flex flex-col sm:flex-row items-center justify-center gap-4 pt-2">
              <button
                onClick={() => setIsAuthModalOpen(true)}
                className="w-full sm:w-auto px-8 py-4 rounded-2xl bg-gradient-to-r from-blue-600 via-indigo-600 to-purple-600 hover:from-blue-500 hover:to-purple-500 text-white font-black text-sm shadow-xl shadow-blue-600/30 flex items-center justify-center gap-3 transition hover:scale-102 cursor-pointer"
              >
                <KeyRound className="w-5 h-5 text-blue-200" />
                <span>Đăng nhập ngay bằng Email OTP</span>
              </button>
            </div>

            {/* Feature Highlights Grid */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-6 text-left">
              <div className="p-5 rounded-3xl bg-slate-900 border border-slate-800 space-y-2.5">
                <div className="w-10 h-10 rounded-2xl bg-blue-500/20 text-blue-400 flex items-center justify-center font-bold text-lg">
                  📄
                </div>
                <div className="font-extrabold text-white text-sm">Upload Đề Word & PDF</div>
                <p className="text-xs text-slate-400 leading-relaxed">
                  Bóc tách tự động câu hỏi, các phương án A, B, C, D, E, F và đáp án kể cả các đề dump hàng trăm câu.
                </p>
              </div>

              <div className="p-5 rounded-3xl bg-slate-900 border border-slate-800 space-y-2.5">
                <div className="w-10 h-10 rounded-2xl bg-purple-500/20 text-purple-400 flex items-center justify-center font-bold text-lg">
                  🧠
                </div>
                <div className="font-extrabold text-white text-sm">Thuật Toán SM-2</div>
                <p className="text-xs text-slate-400 leading-relaxed">
                  Lặp ngắt quãng khoa học ghi nhớ dài hạn, tự động ưu tiên các câu hỏi hay trả lời sai hoặc đến hạn ôn.
                </p>
              </div>

              <div className="p-5 rounded-3xl bg-slate-900 border border-slate-800 space-y-2.5">
                <div className="w-10 h-10 rounded-2xl bg-emerald-500/20 text-emerald-400 flex items-center justify-center font-bold text-lg">
                  ⏱️
                </div>
                <div className="font-extrabold text-white text-sm">Thi Thử Bấm Giờ Tự Điền</div>
                <p className="text-xs text-slate-400 leading-relaxed">
                  Tùy ý nhập tổng số câu hỏi, điểm đạt và thời gian đếm ngược mô phỏng chuẩn phòng thi thực tế.
                </p>
              </div>
            </div>
          </div>
        ) : activeExam ? (
          <>
            {activeTab === 'dashboard' && (
              <DashboardView
                currentUser={currentUser}
                activeExam={activeExam}
                topics={topics}
                questions={questions}
                onStartStudy={(mode) => {
                  setActiveTab('study');
                }}
                onStartMock={() => {
                  setViewingResultAttempt(null);
                  setActiveTab('mock');
                }}
                onGoToQuestions={() => setActiveTab('questions')}
              />
            )}

            {activeTab === 'questions' && (
              <QuestionManager
                currentUser={currentUser}
                activeExam={activeExam}
                topics={topics}
                questions={questions}
                onRefreshData={reloadData}
                onOpenImport={() => setIsImportModalOpen(true)}
              />
            )}

            {activeTab === 'study' && (
              <StudySessionView
                currentUser={currentUser}
                activeExam={activeExam}
                topics={topics}
                questions={questions}
                onFinishSession={reloadData}
              />
            )}

            {activeTab === 'mock' && (
              viewingResultAttempt ? (
                <MockExamResult
                  attempt={viewingResultAttempt}
                  activeExam={activeExam}
                  onRetake={handleRetakeMock}
                  onBackToDashboard={() => setActiveTab('dashboard')}
                />
              ) : (
                <MockExamRunner
                  currentUser={currentUser}
                  activeExam={activeExam}
                  questions={questions}
                  onFinishAttempt={handleFinishMockAttempt}
                  onCancelAttempt={() => {
                    setActiveMockAttempt(null);
                    reloadData();
                  }}
                />
              )
            )}

            {activeTab === 'admin' && currentUser.role === 'ADMIN' && (
              <AdminPanel
                currentUser={currentUser}
                onRefreshData={reloadData}
              />
            )}
          </>
        ) : (
          <div className="text-center py-20 bg-slate-900 border border-slate-800 rounded-3xl p-8 space-y-5 max-w-2xl mx-auto">
            <div className="w-16 h-16 mx-auto rounded-2xl bg-blue-600/20 border border-blue-500/30 flex items-center justify-center">
              <BookOpen className="w-8 h-8 text-blue-400" />
            </div>
            <div>
              <h2 className="text-xl font-extrabold text-white">Chưa có chứng chỉ / chủ đề nào</h2>
              <p className="text-xs sm:text-sm text-slate-400 mt-2 max-w-md mx-auto leading-relaxed">
                Hãy tạo chứng chỉ hoặc chủ đề ôn tập đầu tiên của bạn (ví dụ: Oracle 1Z0-083, Tiếng Anh, Lập trình...) để bắt đầu thêm câu hỏi hoặc tải đề Word/PDF.
              </p>
            </div>
            <button
              type="button"
              onClick={handleOpenCreateExam}
              className="px-6 py-3.5 rounded-2xl bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white font-extrabold text-xs sm:text-sm inline-flex items-center gap-2 shadow-xl shadow-blue-600/25 transition cursor-pointer"
            >
              <Plus className="w-5 h-5" />
              <span>Tạo chứng chỉ / chủ đề đầu tiên</span>
            </button>
          </div>
        )}
      </main>

      {/* Footer */}
      <footer className="border-t border-slate-900 bg-slate-950/80 py-6 text-center text-xs text-slate-500">
        <div className="max-w-7xl mx-auto px-4 flex flex-col sm:flex-row items-center justify-between gap-2">
          <div>
            <strong>CertFlash</strong> • Nền tảng ôn thi chứng chỉ bằng Flashcard & SM-2 Spaced Repetition (BA v1.1)
          </div>
          <div className="text-[11px] text-slate-600">
            Hỗ trợ Oracle, AWS, Azure, Scrum, PMP • Bảo mật dữ liệu người dùng
          </div>
        </div>
      </footer>

      {/* Modals */}
      <AuthModal
        isOpen={isAuthModalOpen}
        initialEmail={authInitialEmail}
        onClose={() => {
          setIsAuthModalOpen(false);
          setAuthInitialEmail(undefined);
        }}
        onSuccess={(user) => {
          setDismissReauthBanner(true);
          setCurrentUser(user);
          reloadData();
        }}
      />

      {currentUser && (
        <AccountSettingsModal
          isOpen={isAccountSettingsOpen}
          onClose={() => setIsAccountSettingsOpen(false)}
          currentUser={currentUser}
          onUserDeleted={handleLogout}
        />
      )}

      {currentUser && activeExam && (
        <ImportModal
          isOpen={isImportModalOpen}
          onClose={() => setIsImportModalOpen(false)}
          activeExam={activeExam}
          topics={topics}
          currentUser={currentUser}
          onSuccess={() => reloadData(activeExam.id)}
        />
      )}

      {/* Modal: Create / Edit Certificate (Exam) */}
      {currentUser && isExamModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/85 backdrop-blur-sm animate-in fade-in">
          <div className="w-full max-w-lg bg-slate-900 border-2 border-slate-700 rounded-3xl p-6 sm:p-7 shadow-2xl">
            <div className="flex items-center justify-between pb-4 border-b border-slate-800 mb-5">
              <div>
                <h3 className="text-lg font-bold text-white">
                  {editingExam ? 'Chỉnh sửa chứng chỉ / chủ đề' : 'Tạo chứng chỉ / chủ đề mới'}
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Tên chứng chỉ sẽ hiển thị trực tiếp ở thanh chọn chứng chỉ phía trên.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsExamModalOpen(false)}
                className="p-1.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-white transition"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveExam} className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-slate-300 mb-1.5">
                  Tên chứng chỉ / Chủ đề ôn thi *
                </label>
                <input
                  type="text"
                  required
                  placeholder="Ví dụ: Oracle 1Z0-083, TOEIC 800+, An toàn thông tin..."
                  value={examTitle}
                  onChange={e => setExamTitle(e.target.value)}
                  className="w-full px-3.5 py-2.5 bg-slate-800 border border-slate-700 rounded-xl text-xs sm:text-sm text-white placeholder-slate-500 focus:outline-none focus:border-blue-500"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                    Mã viết tắt (tùy chọn)
                  </label>
                  <input
                    type="text"
                    placeholder="Mặc định dùng theo tên chứng chỉ"
                    value={examCode}
                    onChange={e => setExamCode(e.target.value)}
                    className="w-full px-3.5 py-2.5 bg-slate-800 border border-slate-700 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:border-blue-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                    Màu nhận diện
                  </label>
                  <input
                    type="color"
                    value={examColor}
                    onChange={e => setExamColor(e.target.value)}
                    className="w-full h-10 rounded-xl bg-slate-800 border border-slate-700 cursor-pointer px-1"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                  Mô tả ngắn (tùy chọn)
                </label>
                <textarea
                  rows={2}
                  placeholder="Ghi chú mục tiêu, phạm vi kiến thức..."
                  value={examDesc}
                  onChange={e => setExamDesc(e.target.value)}
                  className="w-full px-3.5 py-2.5 bg-slate-800 border border-slate-700 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:border-blue-500"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                    Điểm đỗ mặc định (%)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={examPassingScore}
                    onChange={e => setExamPassingScore(Number(e.target.value))}
                    className="w-full px-3.5 py-2.5 bg-slate-800 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-blue-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                    Thời gian thi (phút)
                  </label>
                  <input
                    type="number"
                    min={5}
                    max={360}
                    value={examDuration}
                    onChange={e => setExamDuration(Number(e.target.value))}
                    className="w-full px-3.5 py-2.5 bg-slate-800 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-blue-500"
                  />
                </div>
              </div>

              <div className="pt-4 border-t border-slate-800 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setIsExamModalOpen(false)}
                  className="px-4 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold rounded-xl cursor-pointer"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  className="px-6 py-2.5 bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold rounded-xl shadow-lg shadow-blue-600/25 cursor-pointer"
                >
                  {editingExam ? 'Lưu thay đổi' : 'Tạo chứng chỉ'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
