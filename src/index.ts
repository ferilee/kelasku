import { Hono } from 'hono';
import { serveStatic } from 'hono/bun';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { db } from './server/db';
import { announcements, teachingAnnouncements, agenda, quotes, users, attendance, grades, subjects, classOfficers, assignments, assignmentClasses, submissions, schedules, attendanceReminderExceptions, scheduleChangeRequests, teachingJournals, behaviorRecords, achievements, pageSettings, galleryItems, classes, teachingAssignments, userRoles, studentCases, caseUpdates, studentActivitySessions, studentActivityLogs, studentLearningProfiles, studentLearningObservations, studentLearningCheckpoints, studentLearningInterventions, studentLearningInterventionMembers, studentLearningInterventionEvaluations, studentLoginEvents, ruasLinkAttempts, studentContactNotes, studentDevelopmentNotes } from './server/db/schema';
import { eq, and, like, isNull, isNotNull, inArray, lt, lte, gte, ne, desc } from 'drizzle-orm';
import { deleteObject, getStorageErrorCode, isRustFsReference, MAX_ASSIGNMENT_FILE_SIZE, MAX_SUBMISSION_FILE_SIZE, readObject, storageErrorResponse, uploadPdf } from './server/storage';

const app = new Hono();

type AuthUser = { id: number; name: string; role: 'admin' | 'teacher' | 'counselor' | 'student'; roles: Array<'admin' | 'homeroom' | 'teacher' | 'counselor'> };
type ActivityAction = 'login' | 'logout' | 'page_view' | 'material_opened' | 'material_downloaded' | 'assignment_opened' | 'assignment_submitted';
type ActivitySession = { user: AuthUser; expiresAt: number; activitySessionId?: number };
const activeSessions = new Map<string, ActivitySession>();
const ACTIVITY_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const ACTIVITY_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
const CLIENT_ACTIVITY_ACTIONS = new Set<ActivityAction>(['page_view', 'material_opened', 'material_downloaded', 'assignment_opened', 'assignment_submitted']);
const JAKARTA_TIME_ZONE = 'Asia/Jakarta';
const REMINDER_GRACE_MS = 15 * 60 * 1000;
const REMINDER_LOOKBACK_DAYS = 7;
const DAY_NAMES = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const TEACHING_DAYS = new Set(['Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat']);

const DEFAULT_OFFICER_DUTIES = [
  { key: 'ketua', label: 'Ketua Kelas', description: 'Memimpin koordinasi kegiatan kelas.\nMenyampaikan informasi dari wali kelas kepada teman-teman.\nMenjaga ketertiban dan menjadi teladan bagi kelas.' },
  { key: 'wakil', label: 'Wakil Ketua Kelas', description: 'Mendampingi ketua kelas dalam menjalankan tugas.\nMenggantikan ketua kelas saat berhalangan.\nMembantu menjaga koordinasi dan ketertiban kelas.' },
  { key: 'sekretaris', label: 'Sekretaris', description: 'Mencatat hasil rapat dan administrasi kelas.\nMembantu pencatatan kehadiran serta informasi kelas.\nMenyimpan dokumen penting kelas dengan rapi.' },
  { key: 'bendahara', label: 'Bendahara', description: 'Mencatat pemasukan dan pengeluaran kas kelas.\nMenyampaikan laporan kas secara terbuka dan berkala.\nMenjaga bukti transaksi serta saldo kas kelas.' },
];

function parseOfficerDuties(value?: string) {
  if (!value) return DEFAULT_OFFICER_DUTIES;
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return DEFAULT_OFFICER_DUTIES;
    return DEFAULT_OFFICER_DUTIES.map((defaultDuty) => {
      const saved = parsed.find((item: unknown) => typeof item === 'object' && item !== null && (item as { key?: unknown }).key === defaultDuty.key) as { description?: unknown } | undefined;
      return { ...defaultDuty, description: typeof saved?.description === 'string' && saved.description.trim() ? saved.description.trim() : defaultDuty.description };
    });
  } catch {
    return DEFAULT_OFFICER_DUTIES;
  }
}

// --- P1: public content identity (class + validity) ---------------------
// Announcements carry an explicit audience: scope 'sekolah' (classId null)
// shows on every class page; scope 'kelas' shows only on its own class.
// Legacy rows (scope and classId both null) are "belum ber-kelas": withheld
// from every public/student surface, visible in management so the homeroom
// teacher can assign or delete them. Nothing is auto-attributed or deleted.
const SEED_ANNOUNCEMENT_TEXTS = new Set([
  'Batas pengumpulan Tugas Akhir Fisika adalah hari Jumat, pukul 23:59 WIB.',
  'Jadwal Olahraga besok, jangan lupa membawa baju ganti dan air minum.',
  'Kepada Tim Futsal Kelas atas raihan Juara 1 Antar Kelas!',
]);
const SEED_AGENDA_KEYS = new Set(['15 Okt|Ujian Tengah Semester', '20 Okt|Tugas Praktikum']);
const isSeedAnnouncement = (item: { text: string }) => SEED_ANNOUNCEMENT_TEXTS.has(item.text.trim());
const isSeedAgenda = (item: { date: string; title: string }) => SEED_AGENDA_KEYS.has(`${item.date.trim()}|${item.title.trim()}`);

type AnnouncementRow = { classId: number | null; scope: string | null; validFrom: string | null; validUntil: string | null };
function announcementAudience(item: AnnouncementRow): 'sekolah' | 'kelas' | 'belum_ditetapkan' {
  if (item.scope === 'sekolah') return 'sekolah';
  if (item.classId) return 'kelas';
  return 'belum_ditetapkan';
}
function announcementVisibleOn(item: AnnouncementRow, classId: number | null, today: string): boolean {
  const audience = announcementAudience(item);
  if (audience === 'belum_ditetapkan') return false;
  if (audience === 'kelas' && item.classId !== classId) return false;
  if (item.validFrom && isValidDateString(item.validFrom) && item.validFrom > today) return false;
  if (item.validUntil && isValidDateString(item.validUntil) && item.validUntil < today) return false;
  return true;
}
// Management view for one class: school-wide, this class's, and unassigned
// legacy rows (so they can be assigned/deleted); never another class's.
function announcementForManagement(item: AnnouncementRow, classId: number): boolean {
  const audience = announcementAudience(item);
  return audience === 'sekolah' || audience === 'belum_ditetapkan' || item.classId === classId;
}

const AGENDA_MONTHS: Record<string, number> = {
  jan: 1, januari: 1, feb: 2, februari: 2, mar: 3, maret: 3, apr: 4, april: 4,
  mei: 5, jun: 6, juni: 6, jul: 7, juli: 7, agu: 8, ags: 8, agustus: 8,
  sep: 9, september: 9, okt: 10, oktober: 10, nov: 11, november: 11, des: 12, desember: 12,
};
// Resolve an agenda date only when it can be pinned down: ISO as stored, or
// legacy "15 Des" / "15 Desember 2026" (year defaults to today's year).
// Anything else ("kapan-kapan", ranges) returns null and is never shown as
// a dated public agenda.
function agendaResolvedDate(raw: string, today: string): string | null {
  const value = (raw || '').trim();
  if (isValidDateString(value)) return value;
  const match = (value as string).match(/^(\d{1,2})\s+([A-Za-z]+)(?:\s+(\d{4}))?$/);
  if (!match) return null;
  const month = AGENDA_MONTHS[match[2].toLowerCase()];
  if (!month) return null;
  const year = match[3] ? Number(match[3]) : Number(today.slice(0, 4));
  const resolved = `${year}-${String(month).padStart(2, '0')}-${String(Number(match[1])).padStart(2, '0')}`;
  return isValidDateString(resolved) ? resolved : null;
}
function agendaForClassOn(rows: Array<{ id: number; classId: number | null; date: string; title: string; type: string }>, classId: number | null, today: string) {
  if (!classId) return [];
  return rows
    .filter((item) => item.classId === classId && agendaResolvedDate(item.date, today) === today)
    .map((item) => ({ id: item.id.toString(), date: item.date, title: item.title, type: item.type }));
}

function getAuthenticatedUser(c: { req: { raw: Request } }): AuthUser | null {
  const token = getCookie(c as any, 'webkelas_session');
  if (!token) return null;
  const session = activeSessions.get(token);
  if (!session || session.expiresAt < Date.now()) {
    if (session) activeSessions.delete(token);
    return null;
  }
  return session.user;
}

async function closeStaleActivitySessions() {
  const cutoff = Date.now() - ACTIVITY_IDLE_TIMEOUT_MS;
  const openSessions = await db.select({ id: studentActivitySessions.id, lastSeenAt: studentActivitySessions.lastSeenAt })
    .from(studentActivitySessions)
    .where(isNull(studentActivitySessions.endedAt));
  for (const session of openSessions) {
    if (session.lastSeenAt.getTime() < cutoff) {
      await db.update(studentActivitySessions).set({ endedAt: session.lastSeenAt, endReason: 'idle' }).where(eq(studentActivitySessions.id, session.id));
    }
  }
}

async function purgeOldActivity() {
  const cutoff = new Date(Date.now() - ACTIVITY_RETENTION_MS);
  const oldSessions = await db.select({ id: studentActivitySessions.id }).from(studentActivitySessions).where(lt(studentActivitySessions.startedAt, cutoff));
  const sessionIds = oldSessions.map((session) => session.id);
  if (sessionIds.length) await db.delete(studentActivityLogs).where(inArray(studentActivityLogs.sessionId, sessionIds));
  if (sessionIds.length) await db.delete(studentActivitySessions).where(inArray(studentActivitySessions.id, sessionIds));
}

async function getActivitySession(sessionId: number, studentId: number) {
  const rows = await db.select().from(studentActivitySessions).where(and(
    eq(studentActivitySessions.id, sessionId),
    eq(studentActivitySessions.studentId, studentId),
  )).limit(1);
  return rows[0] || null;
}

async function touchActivitySession(sessionId: number, studentId: number) {
  const session = await getActivitySession(sessionId, studentId);
  if (!session || session.endedAt) return { active: false, session: null };
  const now = new Date();
  const elapsed = now.getTime() - session.lastSeenAt.getTime();
  if (elapsed > ACTIVITY_IDLE_TIMEOUT_MS) {
    await db.update(studentActivitySessions).set({ endedAt: session.lastSeenAt, endReason: 'idle' }).where(eq(studentActivitySessions.id, session.id));
    return { active: false, session };
  }
  const addedSeconds = Math.max(0, Math.floor(elapsed / 1000));
  await db.update(studentActivitySessions).set({ lastSeenAt: now, activeSeconds: session.activeSeconds + addedSeconds }).where(eq(studentActivitySessions.id, session.id));
  return { active: true, session: { ...session, lastSeenAt: now, activeSeconds: session.activeSeconds + addedSeconds } };
}

async function finishActivitySession(sessionId: number, studentId: number, reason: string) {
  const session = await getActivitySession(sessionId, studentId);
  if (!session || session.endedAt) return session;
  const now = new Date();
  const elapsed = now.getTime() - session.lastSeenAt.getTime();
  const isWithinActiveWindow = elapsed <= ACTIVITY_IDLE_TIMEOUT_MS;
  const addedSeconds = isWithinActiveWindow ? Math.max(0, Math.floor(elapsed / 1000)) : 0;
  const endedAt = isWithinActiveWindow ? now : session.lastSeenAt;
  await db.update(studentActivitySessions).set({
    lastSeenAt: isWithinActiveWindow ? now : session.lastSeenAt,
    endedAt,
    endReason: isWithinActiveWindow ? reason : 'idle',
    activeSeconds: session.activeSeconds + addedSeconds,
  }).where(eq(studentActivitySessions.id, session.id));
  return { ...session, lastSeenAt: endedAt, endedAt, activeSeconds: session.activeSeconds + addedSeconds };
}

async function recordActivityEvent(sessionId: number, studentId: number, action: ActivityAction, details: { page?: string; resourceType?: string; resourceId?: string; resourceTitle?: string; metadata?: Record<string, unknown> } = {}) {
  await db.insert(studentActivityLogs).values({
    sessionId,
    studentId,
    action,
    page: details.page,
    resourceType: details.resourceType,
    resourceId: details.resourceId,
    resourceTitle: details.resourceTitle,
    metadata: details.metadata ? JSON.stringify(details.metadata) : null,
  });
}

// --- Student sign-in through RUAS accounts --------------------------------
// Students sign in with the same credentials as RUAS/SIMAK: this server
// forwards the typed username + password to RUAS's own sign-in endpoint
// (the exact pattern SIMAK's ruas-auth adapter uses in production), maps
// the confirmed RUAS username to a local student row through
// users.ruas_username, and then issues the ordinary WebKelas session.
// The RUAS password is never stored, hashed, or logged by WebKelas.
//
// During a dated transition window (STUDENT_LOCAL_FALLBACK_UNTIL) the old
// local passwords keep working as a fallback; every successful fallback
// sign-in is recorded so the homeroom teacher can watch who still depends
// on it. Setting WEBKELAS_RUAS_LOGIN=off restores the pre-change local
// behaviour completely (rollback switch; no data is removed).
const RUAS_LOGIN_ENABLED = (process.env.WEBKELAS_RUAS_LOGIN || 'on').trim().toLowerCase() !== 'off';
const RUAS_AUTH_ENDPOINT = (process.env.RUAS_AUTH_ENDPOINT || 'https://ruas.smkpasirian-lmj.sch.id/api/auth').trim();
const RUAS_PROFILE_ENDPOINT = (process.env.RUAS_PROFILE_ENDPOINT || RUAS_AUTH_ENDPOINT.replace(/\/auth\/?$/, '/profile')).trim();
const STUDENT_FALLBACK_UNTIL = (process.env.STUDENT_LOCAL_FALLBACK_UNTIL || '').trim();

class RuasAuthUnavailable extends Error {}

type RuasAuthResult = { token: string; role: string | null; mustChangePassword: boolean };

// Mirrors SIMAK's authenticateWithEndpoint: 400/401/403 from RUAS means the
// credentials are wrong (null); any other status, a network failure, a
// broken body, or a success without a usable token means RUAS cannot vouch
// for the attempt right now and the caller must answer 503 instead of
// guessing. The 5-second timeout matches SIMAK's.
async function authenticateAgainstRuas(username: string, password: string): Promise<RuasAuthResult | null> {
  let response: Response;
  try {
    response = await fetch(RUAS_AUTH_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new RuasAuthUnavailable('RUAS sign-in endpoint unreachable');
  }
  if (response.status === 400 || response.status === 401 || response.status === 403) return null;
  if (!response.ok) throw new RuasAuthUnavailable(`RUAS sign-in endpoint answered ${response.status}`);
  let data: any;
  try {
    data = await response.json();
  } catch {
    throw new RuasAuthUnavailable('RUAS sign-in endpoint returned an unreadable body');
  }
  const token = typeof data?.token === 'string' ? data.token.trim() : '';
  if (!token) throw new RuasAuthUnavailable('RUAS sign-in success without a token');
  return {
    token,
    role: typeof data?.role === 'string' ? data.role : null,
    mustChangePassword: data?.must_change_password === true,
  };
}

// RUAS sign-in responses carry no display name, so — again like SIMAK — the
// name is fetched from the profile endpoint with the fresh token. This is a
// soft step: any failure returns null and never blocks a sign-in. WebKelas
// keeps its own row's name as authoritative for report cards; the profile
// call exists to prove the issued token end-to-end, exactly as SIMAK does.
async function fetchRuasProfileName(token: string): Promise<string | null> {
  try {
    const response = await fetch(RUAS_PROFILE_ENDPOINT, {
      headers: { Accept: 'application/json', 'x-auth-token': token },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return null;
    const data: any = await response.json().catch(() => null);
    const name = typeof data?.display_name === 'string' ? data.display_name : typeof data?.name === 'string' ? data.name : null;
    return name && name.trim() ? name.trim() : null;
  } catch {
    return null;
  }
}

// --- Automatic first-sign-in linking --------------------------------------
// A student whose RUAS credentials RUAS itself has just verified should not
// be locked out merely because the homeroom teacher has not typed their
// RUAS username into WebKelas yet. When no student row carries the typed
// username, the account is linked automatically — but only on a UNIQUE
// match, so a wrong link is never guessed:
//   (a) name match: the RUAS profile display name, normalized, equals
//       exactly one unlinked student's normalized name; or, failing that,
//   (b) pattern match: the typed username equals the expected
//       `namadepan_jurusan` username of exactly one unlinked student.
// Anything else stays unlinked, the attempt is recorded in
// ruas_link_attempts, and the watchlist offers the teacher a one-click
// link. Every automatic link is recorded on its login event (linkMethod)
// so the watchlist can show — and the teacher can audit — what was linked.
function normalizePersonName(value: string | null | undefined): string {
  return (value || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const GRADE_LEVEL_TOKENS = new Set(['x', 'xi', 'xii']);

// Majors are learned from the class names this school actually uses (e.g.
// "X TKJ A" contributes "tkj"): alphabetic tokens of length >= 2 that are
// not grade-level tokens.
function knownMajorTokens(classNames: Array<string | null | undefined>): Set<string> {
  const majors = new Set<string>();
  for (const className of classNames) {
    for (const token of (className || '').toLowerCase().split(/\s+/)) {
      const letters = token.replace(/[^a-z]/g, '');
      if (letters.length >= 2 && !GRADE_LEVEL_TOKENS.has(letters)) majors.add(letters);
    }
  }
  return majors;
}

// Derives the expected RUAS username for a student from the established
// `namadepan_jurusan` pattern. The major comes from the student's own class
// name: a token recognized as a major, or — failing recognition — the
// class name's second token when it is purely alphabetic.
function deriveExpectedRuasUsername(studentName: string, className: string | null | undefined, knownMajors: Set<string>): string | null {
  const firstName = normalizePersonName(studentName).split(' ')[0] || '';
  if (!firstName) return null;
  const rawTokens = (className || '').toLowerCase().split(/\s+/).filter(Boolean);
  const letterTokens = rawTokens.map((token) => token.replace(/[^a-z]/g, '')).filter(Boolean);
  let major = letterTokens.find((token) => knownMajors.has(token)) || null;
  if (!major) {
    const second = rawTokens[1] ? rawTokens[1].replace(/[^a-z]/g, '') : '';
    if (second && !GRADE_LEVEL_TOKENS.has(second)) major = second;
  }
  if (!major) return null;
  return `${firstName}_${major}`;
}

type RuasAutoLink = { student: any; method: 'auto-name' | 'auto-pattern' };

async function tryAutoLinkRuasStudent(ruasUsername: string, displayName: string | null): Promise<RuasAutoLink | null> {
  const activeStudents = await db.select().from(users).where(and(eq(users.role, 'student'), eq(users.status, 'Aktif')));
  const pool = activeStudents.filter((student) => !student.ruasUsername || !student.ruasUsername.trim());
  if (!pool.length) return null;
  const link = async (candidate: (typeof pool)[number], method: RuasAutoLink['method']): Promise<RuasAutoLink> => {
    await db.update(users).set({ ruasUsername }).where(eq(users.id, candidate.id));
    return { student: { ...candidate, ruasUsername }, method };
  };

  const normalizedDisplayName = normalizePersonName(displayName);
  if (normalizedDisplayName) {
    const nameMatches = pool.filter((student) => normalizePersonName(student.name) === normalizedDisplayName);
    if (nameMatches.length === 1) return link(nameMatches[0], 'auto-name');
  }

  const classRows = await db.select({ id: classes.id, name: classes.name }).from(classes);
  const classNameById = new Map(classRows.map((item) => [item.id, item.name]));
  const knownMajors = knownMajorTokens(classRows.map((item) => item.name));
  const typed = ruasUsername.toLowerCase();
  const patternMatches = pool.filter((student) => deriveExpectedRuasUsername(
    student.name,
    student.classId ? classNameById.get(student.classId) || null : null,
    knownMajors,
  ) === typed);
  if (patternMatches.length === 1) return link(patternMatches[0], 'auto-pattern');
  return null;
}

// Records a verified-but-unlinked RUAS sign-in for the watchlist. Only the
// username and display name are kept — never the password.
async function recordRuasLinkAttempt(ruasUsername: string, displayName: string | null): Promise<void> {
  try {
    await db.insert(ruasLinkAttempts).values({ ruasUsername, displayName: displayName || null });
  } catch (error) {
    console.error('Gagal mencatat percobaan tautan RUAS:', error);
  }
}

function jakartaTodayString(): string {
  // en-CA renders ISO dates (YYYY-MM-DD); the timezone is pinned to Jakarta
  // so the fallback deadline follows the school's clock, not the host's.
  return new Intl.DateTimeFormat('en-CA', { timeZone: JAKARTA_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

// The fallback window is open only when a well-formed date is configured
// and Jakarta's today has not passed it. An empty/invalid value closes the
// window, so local student passwords die unless a date is deliberately set.
// --- W1: status siswa bermakna -------------------------------------------
// A Nonaktif student carries a reason and an effective date: the FIRST day
// they are no longer a student of the class. Attendance on/after that date
// must not be recorded or counted; history before it stays valid and keeps
// showing in recaps covering that period. A Nonaktif student WITHOUT an
// effective date (legacy rows deactivated before W1) is treated as inactive
// from today (Jakarta) onward, so their recorded history is never silently
// rewritten, but they no longer appear in today's attendance or counts.
const STUDENT_STATUS_REASONS = new Set(['mengundurkan_diri', 'pindah', 'lulus', 'lainnya']);

type StudentStatusFields = { status: string; statusReason?: string | null; statusEffectiveDate?: string | null };

function isValidDateString(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

function studentActiveOn(student: StudentStatusFields, date: string): boolean {
  if (student.status === 'Aktif') return true;
  const effective = student.statusEffectiveDate;
  if (effective && isValidDateString(effective)) return date < effective;
  return date < jakartaTodayString();
}

// True when the student was a class member on at least one day of the
// given month (YYYY-MM), so monthly recaps keep showing their history for
// months before they left and drop them from later months entirely.
function studentActiveInMonth(student: StudentStatusFields, month: string): boolean {
  if (student.status === 'Aktif') return true;
  const effective = student.statusEffectiveDate;
  if (effective && isValidDateString(effective)) return effective > `${month}-01`;
  return month < jakartaTodayString().slice(0, 7);
}

// W3: same membership rule for an arbitrary recap range — the student is
// included when they were a class member on at least one day of the range,
// so pre-effective history still recaps and later ranges drop them.
function studentActiveInRange(student: StudentStatusFields, from: string, to: string): boolean {
  if (student.status === 'Aktif') return true;
  const effective = student.statusEffectiveDate;
  if (effective && isValidDateString(effective)) return effective > from;
  return from < jakartaTodayString() && to >= from;
}

// Validates the status payload shared by create/update/deactivate.
// Returns the columns to store, or an error message. Aktif always clears
// reason + effective date; Nonaktif requires a known reason when one is
// supplied and a real calendar date when an effective date is supplied.
function resolveStudentStatusFields(body: any): { status: 'Aktif' | 'Nonaktif'; statusReason: 'mengundurkan_diri' | 'pindah' | 'lulus' | 'lainnya' | null; statusEffectiveDate: string | null } | { error: string } {
  const status = body?.status === 'Nonaktif' ? 'Nonaktif' : body?.status === 'Aktif' || body?.status === undefined ? 'Aktif' : null;
  if (!status) return { error: 'Status siswa tidak valid.' };
  if (status === 'Aktif') return { status, statusReason: null, statusEffectiveDate: null };
  const reasonRaw = body?.statusReason ?? body?.reason;
  const reason = typeof reasonRaw === 'string' && reasonRaw.trim() ? reasonRaw.trim() : null;
  if (reason !== null && !STUDENT_STATUS_REASONS.has(reason)) return { error: 'Alasan status siswa tidak valid.' };
  const effectiveRaw = body?.statusEffectiveDate ?? body?.effectiveDate;
  const effective = typeof effectiveRaw === 'string' && effectiveRaw.trim() ? effectiveRaw.trim() : null;
  if (effective !== null && !isValidDateString(effective)) return { error: 'Tanggal efektif status harus tanggal yang valid (YYYY-MM-DD).' };
  return { status, statusReason: reason as 'mengundurkan_diri' | 'pindah' | 'lulus' | 'lainnya' | null, statusEffectiveDate: effective };
}


// --- W4: Hari Ini wali + antrean hubungi (tangga SOP) ---------------------
// Queue definitions (also shown in the UI so the teacher knows why a
// student is queued):
// - Recorded day = a date with at least one daily (harian) attendance row
//   in the class. Windows count recorded days, not calendar days, so
//   weekends/holidays/unrecorded days never inflate or deflate a signal.
// - Stage 1: Alfa today and it is the first Alfa in the last 30 recorded
//   days -> contact the student today.
// - Stage 2: 2 Alfa within the last 14 recorded days -> contact parents.
// - Stage 3: 3+ Alfa within the last 14 recorded days, or a current run
//   of 3+ consecutive recorded days Alfa -> involve BK/kesiswaan.
// - Watch (stage 0): Alfa this calendar month already exceeds last month
//   (minimum 2) and the latest Alfa is within the last 14 recorded days.
// Worship attendance (dhuha/dzuhur/jumat) never triggers the queue, and
// students no longer class members today (W1) never enter it.
// Quieting rule: a contact note dated on/after the latest Alfa quiets the
// same signal until a new Alfa appears or its follow-up date arrives;
// quieted students stay visible in a separate "sudah dihubungi" list.
const CONTACT_TARGETS = new Set(['murid', 'orang_tua', 'bk']);
const CONTACT_CHANNELS = new Set(['wa', 'telepon', 'tatap_muka', 'lainnya']);

function normalizePhone(value: unknown): string | null | 'invalid' {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') return 'invalid';
  let digits = value.replace(/[^\d]/g, '');
  if (!digits) return value.trim() ? 'invalid' : null;
  if (digits.startsWith('62')) digits = digits;
  else if (digits.startsWith('0')) digits = `62${digits.slice(1)}`;
  else if (digits.startsWith('8')) digits = `62${digits}`;
  if (!/^62\d{8,13}$/.test(digits)) return 'invalid';
  return digits;
}

type QueueStudent = StudentStatusFields & { id: number; name: string; classId: number | null; studentPhone?: string | null; parentPhone?: string | null };
type QueueAttendanceRow = { userId: number; date: string; type: string; status: string };
type QueueContactRow = { id: number; studentId: number; contactDate: string; target: string; channel: string; summary: string; agreement: string | null; followUpDate: string | null; triggerStage: number | null; triggerLastAlfaDate: string | null; createdAt: Date };

function buildAlphaQueue(students: QueueStudent[], rows: QueueAttendanceRow[], contacts: QueueContactRow[], today: string) {
  const dailyRows = rows.filter((row) => row.type === 'harian' && row.date <= today);
  const studentById = new Map(students.map((student) => [student.id, student]));
  const recordedDays = [...new Set(dailyRows
    .filter((row) => { const student = studentById.get(row.userId); return student && studentActiveOn(student, row.date); })
    .map((row) => row.date))].sort();
  const last14 = new Set(recordedDays.slice(-14));
  const last30 = new Set(recordedDays.slice(-30));
  const thisMonth = today.slice(0, 7);
  const prevMonthDate = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1));
  const prevMonth = prevMonthDate.toISOString().slice(0, 7);
  const queue: any[] = [];
  const contacted: any[] = [];
  for (const student of students) {
    if (!studentActiveOn(student, today)) continue;
    const own = dailyRows.filter((row) => row.userId === student.id && studentActiveOn(student, row.date));
    const alfaDates = own.filter((row) => row.status === 'Alfa').map((row) => row.date).sort();
    if (!alfaDates.length) continue;
    const latestAlfa = alfaDates[alfaDates.length - 1];
    const count14 = alfaDates.filter((date) => last14.has(date)).length;
    const count30 = alfaDates.filter((date) => last30.has(date)).length;
    const alfaSet = new Set(alfaDates);
    let streak = 0;
    for (let i = recordedDays.length - 1; i >= 0; i--) {
      const day = recordedDays[i];
      if (!studentActiveOn(student, day)) continue;
      if (alfaSet.has(day)) streak++;
      else break;
    }
    const alfaThisMonth = alfaDates.filter((date) => date.startsWith(thisMonth)).length;
    const alfaPrevMonth = alfaDates.filter((date) => date.startsWith(prevMonth)).length;
    const trend = alfaThisMonth >= 2 && alfaThisMonth > alfaPrevMonth && last14.has(latestAlfa);
    let stage: number | null = null;
    let reason = '';
    if (count14 >= 3 || streak >= 3) {
      stage = 3;
      reason = streak >= 3
        ? `Alfa ${streak} hari tercatat berurutan (terakhir ${latestAlfa}); ${count14} alfa dalam 14 hari tercatat terakhir. Libatkan BK/kesiswaan.`
        : `${count14} alfa dalam 14 hari tercatat terakhir (terakhir ${latestAlfa}). Libatkan BK/kesiswaan.`;
    } else if (count14 === 2) {
      stage = 2;
      reason = `2 alfa dalam 14 hari tercatat terakhir (${alfaDates.filter((date) => last14.has(date)).join(', ')}). Hubungi orang tua.`;
    } else if (latestAlfa === today && count30 === 1) {
      stage = 1;
      reason = `Alfa pertama dalam 30 hari tercatat terakhir, hari ini (${today}). Hubungi murid hari ini juga.`;
    } else if (trend) {
      stage = 0;
      reason = `Tren naik: ${alfaThisMonth} alfa bulan ini, melebihi bulan lalu (${alfaPrevMonth}); alfa terakhir ${latestAlfa}. Pantau dan hubungi bila berlanjut.`;
    }
    if (stage === null) continue;
    if (trend && stage > 0) reason += ` Tren naik: ${alfaThisMonth} alfa bulan ini vs ${alfaPrevMonth} bulan lalu.`;
    const ownContacts = contacts.filter((note) => note.studentId === student.id)
      .sort((a, b) => b.contactDate.localeCompare(a.contactDate) || b.id - a.id);
    const lastContact = ownContacts[0] || null;
    const item = {
      studentId: student.id.toString(), studentName: student.name, classId: student.classId?.toString() ?? null,
      stage, stageLabel: stage === 3 ? 'Tahap 3 · BK/kesiswaan' : stage === 2 ? 'Tahap 2 · Orang tua' : stage === 1 ? 'Tahap 1 · Murid' : 'Pantau · Tren naik',
      reason, latestAlfaDate: latestAlfa, alfaLast14: count14, alfaLast30: count30, currentStreak: streak,
      alfaThisMonth, alfaPrevMonth, trend,
      studentPhone: student.studentPhone ?? null, parentPhone: student.parentPhone ?? null,
      lastContact: lastContact ? {
        id: lastContact.id.toString(), contactDate: lastContact.contactDate, target: lastContact.target,
        channel: lastContact.channel, summary: lastContact.summary, agreement: lastContact.agreement,
        followUpDate: lastContact.followUpDate,
      } : null,
    };
    const quieted = lastContact && lastContact.contactDate >= latestAlfa
      && (!lastContact.followUpDate || lastContact.followUpDate > today);
    if (quieted) contacted.push(item);
    else {
      if (lastContact && lastContact.contactDate >= latestAlfa && lastContact.followUpDate && lastContact.followUpDate <= today) {
        item.reason += ` Tenggat tindak lanjut kontak terakhir (${lastContact.followUpDate}) sudah tiba.`;
      }
      queue.push(item);
    }
  }
  const sortQueue = (a: any, b: any) => b.stage - a.stage || b.latestAlfaDate.localeCompare(a.latestAlfaDate) || a.studentName.localeCompare(b.studentName, 'id');
  return { queue: queue.sort(sortQueue), contacted: contacted.sort(sortQueue), recordedDays };
}

function serializeContactNote(note: typeof studentContactNotes.$inferSelect) {
  return {
    id: note.id.toString(), studentId: note.studentId.toString(), classId: note.classId.toString(),
    contactDate: note.contactDate, target: note.target, channel: note.channel, summary: note.summary,
    agreement: note.agreement, followUpDate: note.followUpDate, triggerStage: note.triggerStage,
    triggerLastAlfaDate: note.triggerLastAlfaDate, recordedBy: note.recordedBy.toString(),
    createdAt: note.createdAt instanceof Date ? note.createdAt.toISOString() : note.createdAt,
  };
}

function studentFallbackWindowOpen(): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(STUDENT_FALLBACK_UNTIL)) return false;
  return jakartaTodayString() <= STUDENT_FALLBACK_UNTIL;
}

// Failed-attempt limit for the student pathways only (SIMAK's numbers:
// 5 failures per 15 minutes per IP + username, in memory). Teacher/admin
// sign-ins are never limited, and successful attempts are not counted.
const STUDENT_LOGIN_MAX_FAILURES = 5;
const STUDENT_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const studentLoginFailures = new Map<string, { count: number; windowStartedAt: number }>();

function studentLoginFailureKey(ip: string, identifier: string) {
  return `${ip}|${identifier.toLowerCase()}`;
}

function isStudentLoginRateLimited(ip: string, identifier: string): boolean {
  const key = studentLoginFailureKey(ip, identifier);
  const entry = studentLoginFailures.get(key);
  if (!entry) return false;
  if (Date.now() - entry.windowStartedAt > STUDENT_LOGIN_WINDOW_MS) {
    studentLoginFailures.delete(key);
    return false;
  }
  return entry.count >= STUDENT_LOGIN_MAX_FAILURES;
}

function recordStudentLoginFailure(ip: string, identifier: string) {
  const key = studentLoginFailureKey(ip, identifier);
  const now = Date.now();
  const entry = studentLoginFailures.get(key);
  if (!entry || now - entry.windowStartedAt > STUDENT_LOGIN_WINDOW_MS) {
    studentLoginFailures.set(key, { count: 1, windowStartedAt: now });
  } else {
    entry.count += 1;
  }
}

function clientIpAddress(c: { req: { header: (name: string) => string | undefined } }): string {
  const forwarded = c.req.header('x-forwarded-for');
  const first = forwarded ? forwarded.split(',')[0].trim() : '';
  return first || c.req.header('x-real-ip') || 'unknown';
}

type UserRow = typeof users.$inferSelect;

// The pre-change local password check, kept byte-for-byte in behaviour
// (Bun hash when the stored value is a hash, legacy plaintext comparison
// otherwise, with the automatic upgrade to a Bun hash on success). Used by
// teacher/admin sign-in, the dated student fallback, and the rollback mode.
async function verifyLocalPassword(user: UserRow, password: string): Promise<boolean> {
  const storedPassword = user.passwordHash;
  const validPassword = storedPassword.startsWith('$')
    ? await Bun.password.verify(password, storedPassword)
    : storedPassword === password;
  if (validPassword && !storedPassword.startsWith('$')) {
    await db.update(users).set({ passwordHash: await Bun.password.hash(password) }).where(eq(users.id, user.id));
  }
  return validPassword;
}

// Issues the ordinary WebKelas session for an authenticated row — the same
// cookie, lifetime, and student activity bookkeeping as before this change.
async function issueSession(c: any, user: UserRow): Promise<AuthUser> {
  const token = crypto.randomUUID();
  const roleRows = await db.select({ role: userRoles.role }).from(userRoles).where(eq(userRoles.userId, user.id));
  const roles = [...new Set([
    ...roleRows.map((item) => item.role as AuthUser['roles'][number]),
    ...(user.role === 'counselor' ? ['counselor' as const] : []),
  ])];
  const sessionUser: AuthUser = { id: user.id, name: user.name, role: user.role as AuthUser['role'], roles };
  let activitySessionId: number | undefined;
  if (user.role === 'student') {
    const classRow = user.classId ? await db.select({ academicYear: classes.academicYear }).from(classes).where(eq(classes.id, user.classId)).limit(1) : [];
    const insertedSession = await db.insert(studentActivitySessions).values({
      studentId: user.id,
      classId: user.classId ?? null,
      academicYear: classRow[0]?.academicYear ?? null,
    }).returning({ id: studentActivitySessions.id });
    activitySessionId = insertedSession[0]?.id;
    if (activitySessionId) await recordActivityEvent(activitySessionId, user.id, 'login', { page: 'login' });
  }
  activeSessions.set(token, { user: sessionUser, expiresAt: Date.now() + 1000 * 60 * 60 * 12, activitySessionId });
  setCookie(c, 'webkelas_session', token, { httpOnly: true, sameSite: 'Lax', secure: process.env.NODE_ENV === 'production', path: '/', maxAge: 60 * 60 * 12 });
  return sessionUser;
}

async function recordLocalFallbackLogin(userId: number) {
  await db.update(users).set({ lastLocalLoginAt: new Date().toISOString() }).where(eq(users.id, userId));
  await db.insert(studentLoginEvents).values({ userId, pathway: 'local-fallback' });
}

async function accessibleClassIds(user: AuthUser) {
  if (user.roles.includes('admin')) return null;
  if (user.roles.includes('counselor') || user.role === 'counselor') {
    const rows = await db.select({ id: classes.id }).from(classes).where(eq(classes.status, 'Aktif'));
    return rows.map((item) => item.id);
  }
  if (user.role === 'student') {
    const student = await db.select({ classId: users.classId }).from(users).where(eq(users.id, user.id)).limit(1);
    return student[0]?.classId ? [student[0].classId] : [];
  }
  const [assignmentsForTeacher, homeroomClasses] = await Promise.all([
    db.select({ classId: teachingAssignments.classId }).from(teachingAssignments).where(eq(teachingAssignments.teacherId, user.id)),
    db.select({ id: classes.id }).from(classes).where(eq(classes.homeroomTeacherId, user.id)),
  ]);
  return [...new Set([...assignmentsForTeacher.map((item) => item.classId), ...homeroomClasses.map((item) => item.id)])];
}

const canManageClass = (user: AuthUser) => user.roles.includes('admin') || user.roles.includes('homeroom');
const canManageStudentCases = (user: AuthUser) => canManageClass(user) || user.roles.includes('counselor') || user.role === 'counselor';

async function mayAccessClass(user: AuthUser | null, classId: number) {
  if (!user) return true;
  const ids = await accessibleClassIds(user);
  return ids === null || ids.includes(classId);
}

function parseTargetClassIds(value: unknown) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => Number(item)).filter((item) => Number.isInteger(item) && item > 0))];
}

async function getAssignmentTargetMap(assignmentIds: number[]) {
  const targetMap = new Map<number, Array<{ id: number; name: string; academicYear: string }>>();
  if (!assignmentIds.length) return targetMap;
  const rows = await db.select({
    assignmentId: assignmentClasses.assignmentId,
    id: classes.id,
    name: classes.name,
    academicYear: classes.academicYear,
  }).from(assignmentClasses).innerJoin(classes, eq(assignmentClasses.classId, classes.id)).where(inArray(assignmentClasses.assignmentId, assignmentIds));
  for (const row of rows) {
    const current = targetMap.get(row.assignmentId) || [];
    current.push({ id: row.id, name: row.name, academicYear: row.academicYear });
    targetMap.set(row.assignmentId, current);
  }
  return targetMap;
}

async function serializeAssignments(items: typeof assignments.$inferSelect[]) {
  const targetMap = await getAssignmentTargetMap(items.map((item) => item.id));
  return items.map((item) => {
    const targetClasses = targetMap.get(item.id) || [];
    return {
      ...item,
      targetClassIds: targetClasses.map((target) => target.id),
      targetClasses,
      fileName: assignmentFileName(item),
      fileDownloadUrl: assignmentDownloadUrl(item.id, item.filePath),
    };
  });
}

async function canManageAssignmentTargets(user: AuthUser, targetClassIds: number[]) {
  if (!targetClassIds.length) return false;
  const existingClasses = await db.select({ id: classes.id }).from(classes).where(inArray(classes.id, targetClassIds));
  if (existingClasses.length !== targetClassIds.length) return false;
  return (await Promise.all(targetClassIds.map((classId) => mayAccessClass(user, classId)))).every(Boolean);
}

function submissionDownloadUrl(submissionId: number | null | undefined, filePath: string | null | undefined) {
  if (!submissionId || !filePath || filePath === 'N/A') return null;
  if (isRustFsReference(filePath)) return `/api/submissions/${submissionId}/download`;
  return /^https?:\/\//i.test(filePath) ? filePath : null;
}

function submissionFileName(submission: { originalName?: string | null; filePath?: string | null } | null | undefined) {
  if (!submission?.filePath || submission.filePath === 'N/A') return null;
  if (submission.originalName) return submission.originalName;
  return submission.filePath.split('/').pop() || 'File tugas';
}

function assignmentFileName(assignment: { fileOriginalName?: string | null; filePath?: string | null } | null | undefined) {
  if (!assignment?.filePath) return null;
  return assignment.fileOriginalName || assignment.filePath.split('/').pop() || 'File pendukung';
}

function assignmentDownloadUrl(assignmentId: number | null | undefined, filePath: string | null | undefined) {
  if (!assignmentId || !filePath) return null;
  if (isRustFsReference(filePath)) return `/api/assignments/${assignmentId}/file`;
  return /^https?:\/\//i.test(filePath) ? filePath : null;
}

function storageFailure(c: any, error: unknown) {
  const code = getStorageErrorCode(error);
  return code ? c.json(storageErrorResponse(code), code === 'STORAGE_FORBIDDEN' ? 403 : 503) : null;
}

async function readPdfUpload(value: FormDataEntryValue | null, label: string) {
  if (!(value instanceof File)) throw new Error(`Pilih file PDF ${label}.`);
  if (value.size <= 0 || value.size > MAX_ASSIGNMENT_FILE_SIZE) throw new Error('Ukuran PDF harus lebih dari 0 dan maksimal 10 MB.');
  const originalName = value.name.trim().replace(/[\\/\r\n]/g, '_') || 'materi.pdf';
  if (!originalName.toLowerCase().endsWith('.pdf')) throw new Error('File pendukung harus berformat PDF.');
  if (value.type && !['application/pdf', 'application/octet-stream'].includes(value.type)) throw new Error('Tipe file yang diizinkan hanya PDF.');
  const signature = new TextDecoder().decode(new Uint8Array(await value.slice(0, 4).arrayBuffer()));
  if (signature !== '%PDF') throw new Error('Isi file tidak dikenali sebagai PDF.');
  return { file: value, originalName };
}

async function mayTeachSubject(user: AuthUser, classId: number, subject: string) {
  if (canManageClass(user)) return true;
  if (!user.roles.includes('teacher')) return false;
  const subjectRow = await db.select({ id: subjects.id }).from(subjects).where(eq(subjects.name, subject)).limit(1);
  if (!subjectRow[0]) return false;
  const assignment = await db.select({ id: teachingAssignments.id }).from(teachingAssignments).where(and(
    eq(teachingAssignments.teacherId, user.id),
    eq(teachingAssignments.classId, classId),
    eq(teachingAssignments.subjectId, subjectRow[0].id),
  )).limit(1);
  return Boolean(assignment[0]);
}

function normalizeTeacherName(value: string | null | undefined) {
  return (value || '')
    .split(',')[0]
    .replace(/^(bpk|bapak|ibu|dr)\.?\s+/i, '')
    .toLocaleLowerCase('id-ID')
    .replace(/[^a-z0-9]+/g, '');
}

let scheduleSyncPromise: Promise<void> | null = null;

async function syncLegacyScheduleTeacherIds() {
  if (scheduleSyncPromise) return scheduleSyncPromise;
  scheduleSyncPromise = (async () => {
    const [scheduleRows, teacherRows, assignmentRows, subjectRows] = await Promise.all([
      db.select({ id: schedules.id, classId: schedules.classId, subject: schedules.subject, teacherId: schedules.teacherId, teacherName: schedules.teacherName }).from(schedules),
      db.select({ id: users.id, name: users.name }).from(users).where(eq(users.role, 'teacher')),
      db.select({ teacherId: teachingAssignments.teacherId, classId: teachingAssignments.classId, subjectId: teachingAssignments.subjectId }).from(teachingAssignments),
      db.select({ id: subjects.id, name: subjects.name }).from(subjects),
    ]);
    const subjectIdsByName = new Map(subjectRows.map((subject) => [subject.name.trim().toLocaleLowerCase('id-ID'), subject.id]));
    const assignmentKeys = new Set(assignmentRows.map((assignment) => `${assignment.teacherId}|${assignment.classId}|${assignment.subjectId}`));
    for (const schedule of scheduleRows) {
      if (!schedule.classId || !schedule.teacherName) continue;
      const subjectId = subjectIdsByName.get(schedule.subject.trim().toLocaleLowerCase('id-ID'));
      if (!subjectId) continue;
      const matches = teacherRows.filter((teacher) => normalizeTeacherName(teacher.name) === normalizeTeacherName(schedule.teacherName) && assignmentKeys.has(`${teacher.id}|${schedule.classId}|${subjectId}`));
      if (matches.length === 1 && schedule.teacherId !== matches[0].id) {
        await db.update(schedules).set({ teacherId: matches[0].id }).where(eq(schedules.id, schedule.id));
      }
    }
  })().catch((error) => {
    console.error('Gagal menyinkronkan relasi guru pada jadwal lama:', error);
  }).finally(() => {
    scheduleSyncPromise = null;
  });
  return scheduleSyncPromise;
}

function jakartaDateParts(value = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: JAKARTA_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(value);
  const part = (type: string) => parts.find((item) => item.type === type)?.value || '';
  return { year: part('year'), month: part('month'), day: part('day') };
}

function jakartaDateString(value = new Date()) {
  const parts = jakartaDateParts(value);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function addCalendarDays(dateString: string, amount: number) {
  const date = new Date(`${dateString}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

function dayNameForDate(dateString: string) {
  return DAY_NAMES[new Date(`${dateString}T12:00:00Z`).getUTCDay()];
}

function scheduleEndTimestamp(dateString: string, time: string) {
  if (!/^\d{2}:\d{2}$/.test(time)) return Number.NaN;
  const [hour, minute] = time.split(':').map(Number);
  if (hour > 23 || minute > 59) return Number.NaN;
  return new Date(`${dateString}T${time}:00+07:00`).getTime() + REMINDER_GRACE_MS;
}

type AttendanceReminder = {
  id: string;
  scheduleId: string;
  scheduleIds: string[];
  classId: string;
  className: string;
  subject: string;
  date: string;
  day: string;
  timeStart: string;
  timeEnd: string;
  dueAt: string;
  studentCount: number;
  recordedCount: number;
  status: 'missing' | 'incomplete';
};

async function buildAttendanceReminders(user: AuthUser, requestedClassId?: number) {
  await syncLegacyScheduleTeacherIds();
  const [assignmentRows, scheduleRows, classRows, studentRows, attendanceRows] = await Promise.all([
    db.select({ classId: teachingAssignments.classId, subjectId: teachingAssignments.subjectId })
      .from(teachingAssignments).where(eq(teachingAssignments.teacherId, user.id)),
    db.select().from(schedules).where(eq(schedules.teacherId, user.id)),
    db.select().from(classes),
    db.select({ id: users.id, classId: users.classId, status: users.status })
      .from(users).where(eq(users.role, 'student')),
    db.select({ userId: attendance.userId, date: attendance.date, subject: attendance.subject })
      .from(attendance).where(eq(attendance.type, 'mapel')),
  ]);
  const assignedKeys = new Set(assignmentRows.map((row) => `${row.classId}|${row.subjectId}`));
  const classMap = new Map(classRows.map((row) => [row.id, row]));
  const subjectRows = await db.select({ id: subjects.id, name: subjects.name }).from(subjects);
  const subjectMap = new Map(subjectRows.map((row) => [row.name, row]));
  const activeStudentsByClass = new Map<number, Set<number>>();
  for (const student of studentRows) {
    if (student.status !== 'Aktif' || student.classId === null) continue;
    const ids = activeStudentsByClass.get(student.classId) || new Set<number>();
    ids.add(student.id);
    activeStudentsByClass.set(student.classId, ids);
  }
  const dates = Array.from({ length: REMINDER_LOOKBACK_DAYS + 1 }, (_, index) => addCalendarDays(jakartaDateString(), -index));
  const scheduleIds = scheduleRows.map((row) => row.id);
  const exceptionRows = scheduleIds.length
    ? await db.select().from(attendanceReminderExceptions).where(inArray(attendanceReminderExceptions.scheduleId, scheduleIds))
    : [];
  const exceptionKeys = new Set(exceptionRows.map((row) => `${row.scheduleId}|${row.date}`));
  const now = Date.now();
  const groups = new Map<string, { date: string; classId: number; subject: string; schedules: typeof scheduleRows; endMs: number }>();

  for (const date of dates) {
    const day = dayNameForDate(date);
    for (const schedule of scheduleRows) {
      if (requestedClassId && schedule.classId !== requestedClassId) continue;
      if (!TEACHING_DAYS.has(schedule.day) || schedule.day !== day || !classMap.get(schedule.classId)?.status || classMap.get(schedule.classId)?.status !== 'Aktif') continue;
      const subject = subjectMap.get(schedule.subject);
      if (!subject || !assignedKeys.has(`${schedule.classId}|${subject.id}`)) continue;
      const endMs = scheduleEndTimestamp(date, schedule.timeEnd);
      if (!Number.isFinite(endMs) || endMs > now) continue;
      const key = `${schedule.classId}|${schedule.subject}|${date}`;
      const current = groups.get(key);
      if (current) {
        current.schedules.push(schedule);
        current.endMs = Math.max(current.endMs, endMs);
      } else {
        groups.set(key, { date, classId: schedule.classId, subject: schedule.subject, schedules: [schedule], endMs });
      }
    }
  }

  const reminders: AttendanceReminder[] = [];
  for (const group of groups.values()) {
    const activeStudentIds = activeStudentsByClass.get(group.classId) || new Set<number>();
    if (!activeStudentIds.size || group.schedules.some((schedule) => exceptionKeys.has(`${schedule.id}|${group.date}`))) continue;
    const recordedStudentIds = new Set(attendanceRows
      .filter((record) => record.date === group.date && record.subject === group.subject && activeStudentIds.has(record.userId))
      .map((record) => record.userId));
    if (recordedStudentIds.size >= activeStudentIds.size) continue;
    const latestSchedule = [...group.schedules].sort((a, b) => b.timeEnd.localeCompare(a.timeEnd))[0];
    const earliestSchedule = [...group.schedules].sort((a, b) => a.timeStart.localeCompare(b.timeStart))[0];
    reminders.push({
      id: `${group.classId}|${group.subject}|${group.date}`,
      scheduleId: latestSchedule.id.toString(),
      scheduleIds: group.schedules.map((schedule) => schedule.id.toString()),
      classId: group.classId.toString(),
      className: classMap.get(group.classId)?.name || 'Kelas',
      subject: group.subject,
      date: group.date,
      day: dayNameForDate(group.date),
      timeStart: earliestSchedule.timeStart,
      timeEnd: latestSchedule.timeEnd,
      dueAt: new Date(group.endMs).toISOString(),
      studentCount: activeStudentIds.size,
      recordedCount: recordedStudentIds.size,
      status: recordedStudentIds.size ? 'incomplete' : 'missing',
    });
  }
  return reminders.sort((first, second) => second.date.localeCompare(first.date) || first.timeEnd.localeCompare(second.timeEnd) || first.className.localeCompare(second.className, 'id'));
}

function timeToMinutes(value: string) {
  if (!/^\d{2}:\d{2}$/.test(value)) return Number.NaN;
  const [hour, minute] = value.split(':').map(Number);
  if (hour > 23 || minute > 59) return Number.NaN;
  return hour * 60 + minute;
}

function schedulesOverlap(firstStart: string, firstEnd: string, secondStart: string, secondEnd: string) {
  const startA = timeToMinutes(firstStart), endA = timeToMinutes(firstEnd);
  const startB = timeToMinutes(secondStart), endB = timeToMinutes(secondEnd);
  return Number.isFinite(startA) && Number.isFinite(endA) && Number.isFinite(startB) && Number.isFinite(endB)
    && startA < endA && startB < endB && startA < endB && startB < endA;
}

// Helper to seed data if database is empty
async function seedIfNeeded() {
  try {
    const existingUsers = await db.select().from(users);
    if (existingUsers.length === 0) {
      await db.insert(users).values([
        {
          name: 'Bpk. Ferilee',
          role: 'admin',
          identifier: 'Ferilee',
          passwordHash: 'F3r!-lee',
          gender: 'L',
          status: 'Aktif',
        },
        {
          name: 'Ahmad Fauzi',
          role: 'student',
          identifier: '10029381',
          passwordHash: '123456',
          gender: 'L',
          status: 'Aktif',
        },
        {
          name: 'Citra Kirana',
          role: 'student',
          identifier: '10029382',
          passwordHash: '123456',
          gender: 'P',
          status: 'Aktif',
        },
        {
          name: 'Budi Santoso',
          role: 'student',
          identifier: '10029383',
          passwordHash: '123456',
          gender: 'L',
          status: 'Aktif',
        },
        {
          name: 'Dewi Lestari',
          role: 'student',
          identifier: '10029384',
          passwordHash: '123456',
          gender: 'P',
          status: 'Aktif',
        },
      ]);
    }

    // P1: announcement/agenda examples are no longer seeded. They used to
    // reappear on the public page forever (and would return after cleanup
    // whenever the tables emptied). Existing copies in older databases are
    // recognised exactly (SEED_* above) and removed only through the
    // explicit cleanup action in management.

    const existingQuotes = await db.select().from(quotes);
    if (existingQuotes.length === 0) {
      await db.insert(quotes).values([
        {
          text: "Pendidikan adalah senjata paling mematikan di dunia, karena dengan pendidikan, Anda dapat mengubah dunia.",
          author: "Nelson Mandela"
        }
      ]);
    }
    const existingSchedules = await db.select().from(schedules);
    const defaultClass = await db.select({ id: classes.id }).from(classes).orderBy(classes.id).limit(1);
    if (existingSchedules.length === 0 && defaultClass[0]) {
      await db.insert(schedules).values([
        { day: 'Senin', subject: 'Upacara & Wali Kelas', timeStart: '07:00', timeEnd: '08:30', teacherName: 'Feri Dwi Hermawan, S.Pd.', color: 'blue' },
        { day: 'Senin', subject: 'Matematika', timeStart: '08:30', timeEnd: '10:00', teacherName: 'Budi Santoso, M.Pd.', color: 'indigo' },
        { day: 'Senin', subject: 'Bahasa Indonesia', timeStart: '10:15', timeEnd: '12:00', teacherName: 'Siti Aminah, S.Pd.', color: 'emerald' },
        { day: 'Selasa', subject: 'Fisika', timeStart: '07:30', timeEnd: '09:30', teacherName: 'Ahmad Fauzi, S.Si.', color: 'amber' },
        { day: 'Selasa', subject: 'Kimia', timeStart: '09:45', timeEnd: '11:45', teacherName: 'Dewi Lestari, S.Pd.', color: 'rose' },
        { day: 'Rabu', subject: 'Pemrograman Web', timeStart: '07:30', timeEnd: '09:30', teacherName: 'Feri Dwi Hermawan, S.Pd.', color: 'violet' },
        { day: 'Rabu', subject: 'Pemrograman Mobile', timeStart: '09:45', timeEnd: '11:45', teacherName: 'Feri Dwi Hermawan, S.Pd.', color: 'indigo' },
        { day: 'Kamis', subject: 'Bahasa Inggris', timeStart: '07:30', timeEnd: '09:30', teacherName: 'Joni, M.Hum.', color: 'blue' },
        { day: 'Kamis', subject: 'PAI / Keagamaan', timeStart: '09:45', timeEnd: '11:45', teacherName: 'Syukur, S.Ag.', color: 'emerald' },
        { day: 'Jumat', subject: 'Olahraga', timeStart: '07:30', timeEnd: '09:00', teacherName: 'Anto, S.Pd.', color: 'rose' },
        { day: 'Jumat', subject: 'Sejarah Indonesia', timeStart: '09:00', timeEnd: '10:30', teacherName: 'Retno, S.Pd.', color: 'amber' },
      ].map((schedule) => ({ ...schedule, classId: defaultClass[0].id })));
    }

    const existingBehavior = await db.select().from(behaviorRecords);
    if (existingBehavior.length === 0) {
      await db.insert(behaviorRecords).values([
        { studentId: 2, type: 'positif', points: 10, category: 'Sopan Santun', description: 'Membantu guru merapikan ruang kelas setelah selesai jam pelajaran.', date: '2026-07-20' },
        { studentId: 2, type: 'negatif', points: 5, category: 'Kedisiplinan', description: 'Terlambat masuk kelas selama 15 menit tanpa alasan.', date: '2026-07-21' },
        { studentId: 3, type: 'positif', points: 15, category: 'Tanggung Jawab', description: 'Menyelesaikan tugas kelompok sebagai ketua kelompok dengan sangat baik.', date: '2026-07-19' },
      ]);
    }

    const existingAchievements = await db.select().from(achievements);
    if (existingAchievements.length === 0) {
      await db.insert(achievements).values([
        { studentId: 2, title: 'Juara 2 Lomba Matematika Tingkat Kota', level: 'Kabupaten', rank: 'Juara 2', date: '2026-07-15', description: 'Memenangkan medali perak dalam olimpiade matematika tingkat kota.' },
        { studentId: 3, title: 'Juara 1 Lomba Pidato Bahasa Inggris', level: 'Provinsi', rank: 'Juara 1', date: '2026-07-10', description: 'Memperoleh predikat pidato terbaik tingkat provinsi.' },
      ]);
    }

    const existingSubjects = await db.select().from(subjects);
    if (existingSubjects.length === 0) {
      await db.insert(subjects).values([
        { name: 'Matematika' }, { name: 'Bahasa Indonesia' }, { name: 'IPA' },
        { name: 'IPS' }, { name: 'Bahasa Inggris' }, { name: 'PABP' }, { name: 'PPKn' },
      ]);
    }

    const existingOfficers = await db.select().from(classOfficers);
    if (existingOfficers.length === 0) {
      await db.insert(classOfficers).values([
        { userId: 2, role: 'Ketua Kelas' },
        { userId: 3, role: 'Wakil Ketua' },
        { userId: 4, role: 'Sekretaris' },
        { userId: 5, role: 'Bendahara' },
      ]);
    }

    const primaryClass = await db.select().from(classes).orderBy(classes.id).limit(1);
    if (primaryClass[0]) {
      await db.update(users)
        .set({ classId: primaryClass[0].id })
        .where(and(eq(users.role, 'student'), isNull(users.classId)));
    }

    const allAccounts = await db.select({ id: users.id, role: users.role }).from(users);
    for (const account of allAccounts) {
      if (account.role === 'admin') {
        await db.insert(userRoles).values({ userId: account.id, role: 'admin' }).onConflictDoNothing();
        await db.insert(userRoles).values({ userId: account.id, role: 'homeroom' }).onConflictDoNothing();
      }
      if (account.role === 'teacher') {
        await db.insert(userRoles).values({ userId: account.id, role: 'teacher' }).onConflictDoNothing();
      }
      if (account.role === 'counselor') {
        await db.insert(userRoles).values({ userId: account.id, role: 'counselor' }).onConflictDoNothing();
      }
    }
    if (primaryClass[0]) {
      const admin = allAccounts.find((account) => account.role === 'admin');
      if (admin) await db.update(classes).set({ homeroomTeacherId: admin.id }).where(and(eq(classes.id, primaryClass[0].id), isNull(classes.homeroomTeacherId)));
    }

    await syncLegacyScheduleTeacherIds();

  } catch (err) {
    console.error("Database seeding error:", err);
  }
}

// Run seeding
seedIfNeeded();

// API Routes
app.get('/api/hello', (c) => {
  return c.json({ message: 'Hello from WebKelas API' });
});

// Public liveness probe for Docker and the reverse proxy. It deliberately does
// not expose application data or require an authenticated session.
app.get('/api/health', (c) => c.json({ status: 'ok' }));

app.post('/api/auth/login', async (c) => {
  try {
    const body = await c.req.json();
    const identifier = typeof body.identifier === 'string' ? body.identifier.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!identifier || !password) return c.json({ error: 'Username atau password salah.' }, 401);

    const accountRows = await db.select().from(users).where(and(eq(users.identifier, identifier), eq(users.status, 'Aktif'))).limit(1);
    const localAccount = accountRows[0] || null;

    // An attempt belongs to the student pathways only when the RUAS
    // feature is on and the typed identifier is not a known staff account.
    // Staff rows (admin/teacher/counselor) and the rollback mode always
    // take the original local path below, completely unchanged.
    const studentFlow = RUAS_LOGIN_ENABLED && (!localAccount || localAccount.role === 'student');

    if (!studentFlow) {
      if (!localAccount) return c.json({ error: 'Username atau password salah.' }, 401);
      if (!(await verifyLocalPassword(localAccount, password))) return c.json({ error: 'Username atau password salah.' }, 401);
      const sessionUser = await issueSession(c, localAccount);
      return c.json({ user: sessionUser });
    }

    // --- Student pathways (RUAS primary, dated local fallback) ---
    const ip = clientIpAddress(c);
    if (isStudentLoginRateLimited(ip, identifier)) {
      return c.json({ error: 'Terlalu banyak percobaan login. Coba lagi nanti.' }, 429);
    }
    const digitsOnly = /^\d+$/.test(identifier);

    if (digitsOnly) {
      // A digits-only identifier can only be a local NIS. Inside the
      // transition window it is verified against the old local password;
      // after the window it is refused without any verification at all,
      // so students are pointed at their RUAS account instead.
      if (!localAccount) {
        recordStudentLoginFailure(ip, identifier);
        return c.json({ error: 'Username atau password salah.' }, 401);
      }
      if (!studentFallbackWindowOpen()) {
        return c.json({ error: 'Masa penggunaan NIS dan kata sandi lama WebKelas telah berakhir. Masuklah dengan username dan kata sandi akun RUAS Anda.' }, 401);
      }
      if (!(await verifyLocalPassword(localAccount, password))) {
        recordStudentLoginFailure(ip, identifier);
        return c.json({ error: 'Username atau password salah.' }, 401);
      }
      await recordLocalFallbackLogin(localAccount.id);
      const sessionUser = await issueSession(c, localAccount);
      return c.json({ user: sessionUser, loginPathway: 'local-fallback' });
    }

    // Non-digit identifiers are verified against RUAS itself.
    let ruasResult: RuasAuthResult | null;
    try {
      ruasResult = await authenticateAgainstRuas(identifier, password);
    } catch (error) {
      if (error instanceof RuasAuthUnavailable) {
        return c.json({ error: 'Layanan masuk RUAS sedang tidak dapat dihubungi. Coba lagi beberapa saat lagi; bila berlanjut, sampaikan ke wali kelas.' }, 503);
      }
      throw error;
    }
    if (!ruasResult) {
      recordStudentLoginFailure(ip, identifier);
      return c.json({ error: 'Username atau password salah.' }, 401);
    }
    if (ruasResult.role !== 'participant') {
      return c.json({ error: 'Akun ini adalah akun guru/staf RUAS. Dashboard siswa hanya untuk akun murid; guru masuk dengan akun WebKelas seperti biasa.' }, 403);
    }
    if (ruasResult.mustChangePassword) {
      // Dead end by design: WebKelas cannot prove whether the password the
      // student just typed is the old or the new one, so the RUAS-side
      // change has to happen first (same wall as re-typing it here).
      return c.json({ error: 'Kata sandi akun RUAS Anda wajib diganti terlebih dahulu. Ganti di RUAS, lalu masuk lagi ke sini.' }, 403);
    }
    const mappedRows = await db.select().from(users).where(and(
      eq(users.ruasUsername, identifier),
      eq(users.role, 'student'),
      eq(users.status, 'Aktif'),
    )).limit(1);
    const mappedStudent = mappedRows[0] || null;
    if (!mappedStudent) {
      // RUAS has verified these credentials, so before refusing, try to
      // link the account to its student row automatically (unique name or
      // username-pattern match only — see tryAutoLinkRuasStudent).
      const ruasDisplayName = await fetchRuasProfileName(ruasResult.token);
      const autoLinked = await tryAutoLinkRuasStudent(identifier, ruasDisplayName);
      if (autoLinked) {
        await db.insert(studentLoginEvents).values({ userId: autoLinked.student.id, pathway: 'ruas', linkMethod: autoLinked.method });
        const sessionUser = await issueSession(c, autoLinked.student);
        return c.json({ user: sessionUser, loginPathway: 'ruas' });
      }
      // Transition kindness: before refusing, give the same typed
      // identifier one chance through the legacy local path while the
      // window is open. The usual case here is a student whose NIS row
      // carries the same identifier they typed.
      if (studentFallbackWindowOpen() && localAccount && (await verifyLocalPassword(localAccount, password))) {
        await recordLocalFallbackLogin(localAccount.id);
        const sessionUser = await issueSession(c, localAccount);
        return c.json({ user: sessionUser, loginPathway: 'local-fallback' });
      }
      // Verified at RUAS but not linkable: record the attempt so the
      // homeroom teacher can link it with one click from the watchlist.
      await recordRuasLinkAttempt(identifier, ruasDisplayName);
      return c.json({ error: 'Akun RUAS Anda belum terhubung ke data siswa WebKelas. Sampaikan ke wali kelas Anda agar username RUAS Anda dicatat, lalu coba masuk lagi.' }, 403);
    }
    await fetchRuasProfileName(ruasResult.token);
    await db.insert(studentLoginEvents).values({ userId: mappedStudent.id, pathway: 'ruas' });
    const sessionUser = await issueSession(c, mappedStudent);
    return c.json({ user: sessionUser, loginPathway: 'ruas' });
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.get('/api/auth/me', (c) => {
  const user = getAuthenticatedUser(c);
  if (!user) return c.json({ error: 'Sesi tidak ditemukan.' }, 401);
  return c.json({ user });
});

app.put('/api/auth/password', async (c) => {
  try {
    const authenticatedUser = getAuthenticatedUser(c);
    if (!authenticatedUser) return c.json({ error: 'Silakan masuk terlebih dahulu.' }, 401);
    if (authenticatedUser.role === 'student') {
      // Student passwords belong to RUAS now; the local change form must
      // not keep accepting changes that nothing would honour.
      return c.json({ error: 'Kata sandi akun siswa dikelola di RUAS. Ubah kata sandi Anda di RUAS; perubahan itu berlaku juga untuk masuk ke WebKelas.' }, 403);
    }
    const body = await c.req.json();
    const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
    if (!currentPassword || newPassword.length < 6 || newPassword.length > 128) {
      return c.json({ error: 'Password baru harus terdiri dari 6–128 karakter.' }, 400);
    }
    if (currentPassword === newPassword) return c.json({ error: 'Password baru harus berbeda dari password saat ini.' }, 400);
    const account = await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, authenticatedUser.id)).limit(1);
    if (!account[0]) return c.json({ error: 'Akun tidak ditemukan.' }, 404);
    const validPassword = account[0].passwordHash.startsWith('$')
      ? await Bun.password.verify(currentPassword, account[0].passwordHash)
      : currentPassword === account[0].passwordHash;
    if (!validPassword) return c.json({ error: 'Password saat ini tidak sesuai.' }, 401);
    await db.update(users).set({ passwordHash: await Bun.password.hash(newPassword) }).where(eq(users.id, authenticatedUser.id));
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

app.post('/api/auth/logout', async (c) => {
  const token = getCookie(c, 'webkelas_session');
  const session = token ? activeSessions.get(token) : undefined;
  if (session?.activitySessionId && session.user.role === 'student') {
    const finished = await finishActivitySession(session.activitySessionId, session.user.id, 'logout');
    if (finished) await recordActivityEvent(session.activitySessionId, session.user.id, 'logout', { page: 'logout' });
  }
  if (token) activeSessions.delete(token);
  deleteCookie(c, 'webkelas_session', { path: '/' });
  return c.json({ success: true });
});

app.use('/api/*', async (c, next) => {
  if (c.req.method === 'GET' && c.req.path === '/api/class-data') return next();
  const user = getAuthenticatedUser(c);
  if (!user) return c.json({ error: 'Silakan masuk terlebih dahulu.' }, 401);
  const teacherWritePath = (c.req.method === 'POST' && (c.req.path === '/api/grades' || c.req.path === '/api/behavior' || c.req.path === '/api/attendance' || c.req.path === '/api/assignments' || c.req.path === '/api/teaching-announcements' || c.req.path === '/api/schedule-change-requests' || c.req.path === '/api/teaching-journals' || c.req.path === '/api/student-learning-interventions' || /^\/api\/student-learning-interventions\/\d+\/evaluations$/.test(c.req.path) || /^\/api\/attendance-reminders\/\d+\/skip$/.test(c.req.path) || /^\/api\/student-learning-profiles\/\d+\/(observations|checkpoints)$/.test(c.req.path))) || (c.req.method === 'PUT' && (c.req.path.startsWith('/api/assignments/') || c.req.path.startsWith('/api/teaching-journals/') || /^\/api\/student-learning-profiles\/\d+$/.test(c.req.path) || /^\/api\/student-learning-interventions\/\d+$/.test(c.req.path))) || (c.req.method === 'PATCH' && (c.req.path.startsWith('/api/schedule-change-requests/') || /^\/api\/student-learning-interventions\/\d+$/.test(c.req.path))) || (c.req.method === 'DELETE' && (c.req.path.startsWith('/api/behavior/') || c.req.path.startsWith('/api/teaching-announcements/') || c.req.path.startsWith('/api/assignments/') || c.req.path.startsWith('/api/teaching-journals/') || /^\/api\/attendance-reminders\/\d+\/skip$/.test(c.req.path) || /^\/api\/student-learning-(observations|checkpoints|interventions)\/\d+$/.test(c.req.path)));
  const studentWritePath = (c.req.method === 'POST' && (c.req.path === '/api/activity/heartbeat' || c.req.path === '/api/activity/events' || /^\/api\/student\/\d+\/submissions$/.test(c.req.path)));
  if (!canManageClass(user) && user.roles.includes('teacher') && c.req.method !== 'GET' && !teacherWritePath && !studentWritePath) {
    return c.json({ error: 'Fitur ini hanya dapat dikelola wali kelas.' }, 403);
  }
  if (user.role === 'student' && c.req.method !== 'GET' && !studentWritePath) return c.json({ error: 'Siswa tidak memiliki akses untuk mengubah data ini.' }, 403);
  return next();
});

app.post('/api/activity/heartbeat', async (c) => {
  const token = getCookie(c as any, 'webkelas_session');
  const authSession = token ? activeSessions.get(token) : undefined;
  if (!authSession || authSession.user.role !== 'student' || !authSession.activitySessionId) {
    return c.json({ active: false });
  }
  const result = await touchActivitySession(authSession.activitySessionId, authSession.user.id);
  return c.json({ active: result.active, lastSeenAt: result.session?.lastSeenAt?.toISOString() || null });
});

app.post('/api/activity/events', async (c) => {
  const token = getCookie(c as any, 'webkelas_session');
  const authSession = token ? activeSessions.get(token) : undefined;
  if (!authSession || authSession.user.role !== 'student' || !authSession.activitySessionId) {
    return c.json({ error: 'Sesi aktivitas siswa tidak ditemukan.' }, 401);
  }
  const body = await c.req.json().catch(() => ({}));
  const action = typeof body.action === 'string' ? body.action as ActivityAction : null;
  if (!action || !CLIENT_ACTIVITY_ACTIONS.has(action)) return c.json({ error: 'Jenis aktivitas tidak valid.' }, 400);
  const session = await touchActivitySession(authSession.activitySessionId, authSession.user.id);
  if (!session.active) return c.json({ error: 'Sesi aktivitas telah berakhir.' }, 409);
  await recordActivityEvent(authSession.activitySessionId, authSession.user.id, action, {
    page: typeof body.page === 'string' ? body.page.slice(0, 100) : undefined,
    resourceType: typeof body.resourceType === 'string' ? body.resourceType.slice(0, 50) : undefined,
    resourceId: typeof body.resourceId === 'string' ? body.resourceId.slice(0, 100) : undefined,
    resourceTitle: typeof body.resourceTitle === 'string' ? body.resourceTitle.slice(0, 200) : undefined,
  });
  return c.json({ success: true });
});

type ActivityReportQuery = { classId?: number; studentId?: number; from?: string; to?: string; action?: ActivityAction };

function parseReportDate(value: string | undefined, endOfDay = false) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T${endOfDay ? '23:59:59.999' : '00:00:00'}`);
  return Number.isNaN(date.getTime()) ? null : date;
}

async function buildStudentActivityReport(user: AuthUser, query: ActivityReportQuery) {
  await closeStaleActivitySessions();
  await purgeOldActivity();
  if (query.classId && !(await mayAccessClass(user, query.classId))) return null;

  const permittedClassIds = await accessibleClassIds(user);
  const allStudents = await db.select({ id: users.id, name: users.name, identifier: users.identifier, classId: users.classId, status: users.status })
    .from(users)
    .where(eq(users.role, 'student'));
  const visibleStudents = allStudents.filter((student) => (
    (permittedClassIds === null || (student.classId !== null && permittedClassIds.includes(student.classId))) &&
    (!query.classId || student.classId === query.classId) &&
    (!query.studentId || student.id === query.studentId)
  ));
  if (query.studentId && !visibleStudents.some((student) => student.id === query.studentId)) return null;
  const studentIds = visibleStudents.map((student) => student.id);
  const classRows = await db.select({ id: classes.id, name: classes.name, academicYear: classes.academicYear }).from(classes);
  const allAssignments = await db.select().from(assignments);
  const assignmentTargetMap = await getAssignmentTargetMap(allAssignments.map((item) => item.id));
  const submissionRows = studentIds.length ? await db.select().from(submissions).where(inArray(submissions.userId, studentIds)) : [];
  if (!studentIds.length) {
    return { generatedAt: new Date().toISOString(), from: query.from || null, to: query.to || null, summary: { onlineCount: 0, activeStudentCount: 0, totalActiveSeconds: 0, sessionCount: 0, activityCount: 0 }, students: [], sessions: [], activities: [] };
  }

  const [sessionRows, activityRows] = await Promise.all([
    db.select().from(studentActivitySessions).where(inArray(studentActivitySessions.studentId, studentIds)),
    db.select().from(studentActivityLogs).where(inArray(studentActivityLogs.studentId, studentIds)),
  ]);
  const fromDate = parseReportDate(query.from) || new Date(new Date().setHours(0, 0, 0, 0));
  const toDate = parseReportDate(query.to, true) || new Date();
  const sessions = sessionRows.filter((session) => {
    const endedAt = session.endedAt || new Date();
    return session.startedAt <= toDate && endedAt >= fromDate;
  });
  const activities = activityRows.filter((activity) => activity.occurredAt >= fromDate && activity.occurredAt <= toDate && (!query.action || activity.action === query.action));
  const visibleSessionIds = new Set(sessions.map((session) => session.id));
  const filteredActivities = activities.filter((activity) => visibleSessionIds.has(activity.sessionId));
  const studentMap = new Map(visibleStudents.map((student) => [student.id, student]));
  const classMap = new Map(classRows.map((classRow) => [classRow.id, classRow]));
  const now = Date.now();
  const students = visibleStudents.map((student) => {
    const studentSessions = sessions.filter((session) => session.studentId === student.id);
    const studentActivities = filteredActivities.filter((activity) => activity.studentId === student.id).sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime() || b.id - a.id);
    const latestSession = [...studentSessions].sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime())[0];
    const latestActivity = studentActivities[0];
    return {
      id: student.id.toString(), name: student.name, identifier: student.identifier, status: student.status,
      classId: student.classId?.toString() || null, className: student.classId ? classMap.get(student.classId)?.name || 'Kelas' : 'Belum berkelas',
      online: studentSessions.some((session) => !session.endedAt && now - session.lastSeenAt.getTime() <= ACTIVITY_IDLE_TIMEOUT_MS),
      lastActiveAt: latestSession?.lastSeenAt?.toISOString() || null,
      totalActiveSeconds: studentSessions.reduce((total, session) => total + session.activeSeconds, 0),
      sessionCount: studentSessions.length, activityCount: studentActivities.length,
      latestActivity: latestActivity ? { action: latestActivity.action, occurredAt: latestActivity.occurredAt.toISOString(), page: latestActivity.page, resourceTitle: latestActivity.resourceTitle } : null,
      assignmentStats: (() => {
        const classAssignments = allAssignments.filter((item) => item.status === 'published' && item.type === 'tugas' && (assignmentTargetMap.get(item.id) || []).some((target) => target.id === student.classId));
        const studentSubmissions = submissionRows.filter((submission) => submission.userId === student.id && submission.filePath !== 'N/A');
        const submittedIds = new Set(studentSubmissions.map((submission) => submission.assignmentId));
        const openedIds = new Set(studentActivities.filter((activity) => activity.action === 'assignment_opened' && activity.resourceId).map((activity) => Number(activity.resourceId)));
        const overdueCount = classAssignments.filter((item) => Boolean(item.dueDate && item.dueDate.getTime() < now && !submittedIds.has(item.id))).length;
        const openedPendingCount = classAssignments.filter((item) => openedIds.has(item.id) && !submittedIds.has(item.id)).length;
        const pendingCount = classAssignments.filter((item) => !submittedIds.has(item.id)).length;
        const lateCount = studentSubmissions.filter((submission) => {
          const assignment = allAssignments.find((item) => item.id === submission.assignmentId);
          return Boolean(assignment?.dueDate && submission.submittedAt.getTime() > assignment.dueDate.getTime());
        }).length;
        const attention = overdueCount > 0 ? 'overdue' : openedPendingCount > 0 ? 'opened_pending' : pendingCount > 0 ? 'not_started' : 'none';
        return { total: classAssignments.length, pendingCount, overdueCount, lateCount, attention };
      })(),
    };
  });
  return {
    generatedAt: new Date().toISOString(), from: fromDate.toISOString(), to: toDate.toISOString(),
    summary: {
      onlineCount: students.filter((student) => student.online).length,
      activeStudentCount: students.filter((student) => student.activityCount > 0 || student.online).length,
      totalActiveSeconds: students.reduce((total, student) => total + student.totalActiveSeconds, 0),
      sessionCount: sessions.length, activityCount: filteredActivities.length,
    },
    students: students.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name, 'id')),
    sessions: sessions.map((session) => ({
      id: session.id.toString(), studentId: session.studentId.toString(), studentName: studentMap.get(session.studentId)?.name || 'Siswa',
      className: session.classId ? classMap.get(session.classId)?.name || 'Kelas' : 'Belum berkelas', startedAt: session.startedAt.toISOString(), lastSeenAt: session.lastSeenAt.toISOString(), endedAt: session.endedAt?.toISOString() || null, endReason: session.endReason, activeSeconds: session.activeSeconds,
    })).sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
    activities: filteredActivities.map((activity) => ({
      id: activity.id.toString(), sessionId: activity.sessionId.toString(), studentId: activity.studentId.toString(), studentName: studentMap.get(activity.studentId)?.name || 'Siswa', action: activity.action, page: activity.page, resourceType: activity.resourceType, resourceId: activity.resourceId, resourceTitle: activity.resourceTitle, occurredAt: activity.occurredAt.toISOString(),
    })).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)),
  };
}

app.get('/api/student-activity', async (c) => {
  const user = getAuthenticatedUser(c);
  if (!user || user.role === 'student') return c.json({ error: 'Anda tidak memiliki akses ke laporan aktivitas siswa.' }, 403);
  const classId = Number(c.req.query('classId'));
  const studentId = Number(c.req.query('studentId'));
  const action = c.req.query('action');
  const report = await buildStudentActivityReport(user, {
    classId: Number.isInteger(classId) && classId > 0 ? classId : undefined,
    studentId: Number.isInteger(studentId) && studentId > 0 ? studentId : undefined,
    from: c.req.query('from'), to: c.req.query('to'), action: CLIENT_ACTIVITY_ACTIONS.has(action as ActivityAction) ? action as ActivityAction : undefined,
  });
  if (!report) return c.json({ error: 'Anda tidak memiliki akses ke data aktivitas ini.' }, 403);
  return c.json(report);
});

app.get('/api/student-activity/:studentId', async (c) => {
  const user = getAuthenticatedUser(c);
  if (!user || user.role === 'student') return c.json({ error: 'Anda tidak memiliki akses ke laporan aktivitas siswa.' }, 403);
  const studentId = Number(c.req.param('studentId'));
  if (!Number.isInteger(studentId) || studentId <= 0) return c.json({ error: 'Siswa tidak valid.' }, 400);
  const report = await buildStudentActivityReport(user, { studentId, from: c.req.query('from'), to: c.req.query('to'), action: c.req.query('action') as ActivityAction || undefined });
  if (!report) return c.json({ error: 'Anda tidak memiliki akses ke siswa ini.' }, 403);
  return c.json(report);
});

app.get('/api/my-workspace', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    if (!user) return c.json({ error: 'Silakan masuk terlebih dahulu.' }, 401);
    await syncLegacyScheduleTeacherIds();
    const [homeroomClasses, assignmentsForTeacher, teachingScheduleRows, classRows, subjectRows, studentRows, gradeRows] = await Promise.all([
      db.select().from(classes).where(eq(classes.homeroomTeacherId, user.id)).orderBy(classes.name),
      db.select().from(teachingAssignments).where(eq(teachingAssignments.teacherId, user.id)).orderBy(teachingAssignments.id),
      db.select().from(schedules).where(eq(schedules.teacherId, user.id)),
      db.select().from(classes), db.select().from(subjects),
      db.select({ id: users.id, classId: users.classId, status: users.status }).from(users).where(eq(users.role, 'student')),
      db.select().from(grades),
    ]);
    const subjectGroups = Array.from(new Map(assignmentsForTeacher.map((assignment) => [assignment.subjectId, assignment])).values()).map((firstAssignment) => {
      const subject = subjectRows.find((item) => item.id === firstAssignment.subjectId);
      const classAssignments = assignmentsForTeacher.filter((item) => item.subjectId === firstAssignment.subjectId);
      return {
        subjectId: firstAssignment.subjectId.toString(), subjectName: subject?.name || 'Mata pelajaran',
        classes: classAssignments.map((assignment) => {
          const classItem = classRows.find((item) => item.id === assignment.classId);
          const studentIds = studentRows.filter((student) => student.classId === assignment.classId && student.status === 'Aktif').map((student) => student.id);
          return {
            assignmentId: assignment.id.toString(), classId: assignment.classId.toString(), className: classItem?.name || 'Kelas', academicYear: assignment.academicYear,
            studentCount: studentIds.length,
            gradeCount: gradeRows.filter((grade) => grade.subject === subject?.name && studentIds.includes(grade.userId)).length,
          };
        }),
      };
    });
    return c.json({
      user: { id: user.id.toString(), name: user.name, roles: user.roles },
      homeroomClasses: homeroomClasses.map((item) => ({ id: item.id.toString(), name: item.name, academicYear: item.academicYear })),
      subjectGroups,
      teachingSchedule: teachingScheduleRows
        .filter((item) => TEACHING_DAYS.has(item.day) && classRows.find((classItem) => classItem.id === item.classId)?.status === 'Aktif')
        .map((item) => ({
          id: item.id.toString(), classId: item.classId.toString(), className: classRows.find((classItem) => classItem.id === item.classId)?.name || 'Kelas',
          day: item.day, subject: item.subject, timeStart: item.timeStart, timeEnd: item.timeEnd,
        }))
        .sort((first, second) => `${['Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat'].indexOf(first.day)}-${first.timeStart}`.localeCompare(`${['Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat'].indexOf(second.day)}-${second.timeStart}`)),
    });
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.get('/api/classes', async (c) => {
  try {
    const classRows = await db.select().from(classes).orderBy(classes.academicYear, classes.name);
    const studentRows = await db.select({ classId: users.classId, status: users.status }).from(users).where(eq(users.role, 'student'));
    return c.json(classRows.map((item) => ({
      id: item.id.toString(), name: item.name, academicYear: item.academicYear, status: item.status,
      homeroomTeacherId: item.homeroomTeacherId?.toString() || null,
      studentCount: studentRows.filter((student) => student.classId === item.id && student.status === 'Aktif').length,
    })));
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.post('/api/classes', async (c) => {
  try {
    const body = await c.req.json();
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const academicYear = typeof body.academicYear === 'string' ? body.academicYear.trim() : '';
    if (!name || !academicYear || name.length > 100 || academicYear.length > 30) return c.json({ error: 'Nama kelas dan tahun ajaran wajib diisi.' }, 400);
    const inserted = await db.insert(classes).values({ name, academicYear, status: body.status === 'Nonaktif' ? 'Nonaktif' : 'Aktif' }).returning();
    return c.json({ id: inserted[0].id.toString() }, 201);
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.put('/api/classes/:id', async (c) => {
  try {
    const id = Number(c.req.param('id'));
    const body = await c.req.json();
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const academicYear = typeof body.academicYear === 'string' ? body.academicYear.trim() : '';
    if (!Number.isInteger(id) || !name || !academicYear) return c.json({ error: 'Data kelas tidak valid.' }, 400);
    const result = await db.update(classes).set({ name, academicYear, status: body.status === 'Nonaktif' ? 'Nonaktif' : 'Aktif' }).where(eq(classes.id, id)).returning();
    if (!result.length) return c.json({ error: 'Kelas tidak ditemukan.' }, 404);
    return c.json({ success: true });
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.delete('/api/classes/:id', async (c) => {
  try {
    const id = Number(c.req.param('id'));
    const assignedStudents = await db.select({ id: users.id }).from(users).where(and(eq(users.role, 'student'), eq(users.classId, id))).limit(1);
    const assignedTeachers = await db.select({ id: teachingAssignments.id }).from(teachingAssignments).where(eq(teachingAssignments.classId, id)).limit(1);
    if (assignedStudents.length || assignedTeachers.length) return c.json({ error: 'Kelas masih memiliki siswa atau penugasan mengajar. Nonaktifkan kelas atau pindahkan datanya terlebih dahulu.' }, 409);
    await db.delete(classes).where(eq(classes.id, id));
    return c.json({ success: true });
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.get('/api/teachers', async (c) => {
  try {
    const list = (await db.select().from(users).orderBy(users.name)).filter((account) => account.role !== 'student');
    return c.json(list.map((teacher) => ({ id: teacher.id.toString(), name: teacher.name, identifier: teacher.identifier, status: teacher.status, primaryRole: teacher.role })));
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.post('/api/teachers', async (c) => {
  try {
    const body = await c.req.json();
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const identifier = typeof body.identifier === 'string' ? body.identifier.trim() : '';
    const accountRole = body.accountRole === 'counselor' ? 'counselor' : 'teacher';
    if (!name || !identifier) return c.json({ error: 'Nama dan identitas akun wajib diisi.' }, 400);
    const inserted = await db.insert(users).values({ name, role: accountRole, identifier, passwordHash: await Bun.password.hash('123456'), gender: body.gender === 'P' ? 'P' : 'L', status: 'Aktif' }).returning();
    await db.insert(userRoles).values({ userId: inserted[0].id, role: accountRole }).onConflictDoNothing();
    return c.json({ id: inserted[0].id.toString() }, 201);
  } catch (err: any) { return c.json({ error: 'Identitas guru sudah digunakan atau data tidak valid.' }, 400); }
});

app.delete('/api/teachers/:id', async (c) => {
  try {
    const id = Number(c.req.param('id'));
    const linked = await db.select({ id: teachingAssignments.id }).from(teachingAssignments).where(eq(teachingAssignments.teacherId, id)).limit(1);
    if (linked.length) return c.json({ error: 'Guru masih memiliki penugasan mengajar.' }, 409);
    await db.delete(users).where(and(eq(users.id, id), inArray(users.role, ['teacher', 'counselor'])));
    return c.json({ success: true });
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.get('/api/teaching-assignments', async (c) => {
  try {
    const [items, classRows, teacherRows, subjectRows] = await Promise.all([
      db.select().from(teachingAssignments).orderBy(teachingAssignments.id), db.select().from(classes),
      db.select().from(users), db.select().from(subjects),
    ]);
    return c.json(items.map((item) => ({
      id: item.id.toString(), teacherId: item.teacherId.toString(), classId: item.classId.toString(), subjectId: item.subjectId.toString(), academicYear: item.academicYear,
      teacherName: teacherRows.find((teacher) => teacher.id === item.teacherId)?.name || 'Guru tidak ditemukan',
      className: classRows.find((classItem) => classItem.id === item.classId)?.name || 'Kelas tidak ditemukan',
      subjectName: subjectRows.find((subject) => subject.id === item.subjectId)?.name || 'Mapel tidak ditemukan',
    })));
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.post('/api/teaching-assignments', async (c) => {
  try {
    const body = await c.req.json();
    const teacherId = Number(body.teacherId), classId = Number(body.classId), subjectId = Number(body.subjectId);
    const academicYear = typeof body.academicYear === 'string' ? body.academicYear.trim() : '';
    if (![teacherId, classId, subjectId].every(Number.isInteger) || !academicYear) return c.json({ error: 'Data penugasan tidak valid.' }, 400);
    const [teacher, classItem, subject] = await Promise.all([
      db.select({ id: users.id, role: users.role }).from(users).where(eq(users.id, teacherId)).limit(1),
      db.select({ id: classes.id }).from(classes).where(eq(classes.id, classId)).limit(1),
      db.select({ id: subjects.id }).from(subjects).where(eq(subjects.id, subjectId)).limit(1),
    ]);
    if (!teacher.length || teacher[0].role === 'student' || !classItem.length || !subject.length) return c.json({ error: 'Guru, kelas, atau mata pelajaran tidak ditemukan.' }, 400);
    await db.insert(userRoles).values({ userId: teacherId, role: 'teacher' }).onConflictDoNothing();
    const inserted = await db.insert(teachingAssignments).values({ teacherId, classId, subjectId, academicYear }).returning();
    return c.json({ id: inserted[0].id.toString() }, 201);
  } catch (err: any) { return c.json({ error: 'Penugasan sudah ada atau data tidak valid.' }, 400); }
});

app.delete('/api/teaching-assignments/:id', async (c) => {
  try { await db.delete(teachingAssignments).where(eq(teachingAssignments.id, Number(c.req.param('id')))); return c.json({ success: true }); }
  catch (err: any) { return c.json({ error: err.message }, 500); }
});

const ANNOUNCEMENT_TYPES = ['PENTING', 'INFO', 'SELAMAT'] as const;

app.post('/api/teaching-announcements', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    if (!user || user.role === 'student' || !user.roles.includes('teacher')) return c.json({ error: 'Hanya guru pengajar yang dapat membuat informasi.' }, 403);
    const body = await c.req.json();
    const classId = Number(body.classId);
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    const type = ANNOUNCEMENT_TYPES.includes(body.type as typeof ANNOUNCEMENT_TYPES[number]) ? body.type as typeof ANNOUNCEMENT_TYPES[number] : 'INFO';
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!Number.isInteger(classId) || !subject || !text || text.length > 500) return c.json({ error: 'Kelas, mata pelajaran, dan isi informasi wajib diisi.' }, 400);
    if (!(await mayTeachSubject(user, classId, subject))) return c.json({ error: 'Anda tidak memiliki penugasan pada kelas dan mata pelajaran ini.' }, 403);
    const subjectRow = await db.select({ id: subjects.id }).from(subjects).where(eq(subjects.name, subject)).limit(1);
    if (!subjectRow[0]) return c.json({ error: 'Mata pelajaran tidak ditemukan.' }, 400);
    const inserted = await db.insert(teachingAnnouncements).values({ classId, teacherId: user.id, subjectId: subjectRow[0].id, type, text }).returning();
    return c.json({ id: inserted[0].id.toString() }, 201);
  } catch (err: any) { return c.json({ error: 'Informasi gagal disimpan.' }, 400); }
});

app.delete('/api/teaching-announcements/:id', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const id = Number(c.req.param('id'));
    if (!user || !Number.isInteger(id)) return c.json({ error: 'Informasi tidak ditemukan.' }, 404);
    const item = (await db.select({ teacherId: teachingAnnouncements.teacherId }).from(teachingAnnouncements).where(eq(teachingAnnouncements.id, id)).limit(1))[0];
    if (!item) return c.json({ error: 'Informasi tidak ditemukan.' }, 404);
    if (item.teacherId !== user.id && !canManageClass(user)) return c.json({ error: 'Anda tidak dapat menghapus informasi ini.' }, 403);
    await db.delete(teachingAnnouncements).where(eq(teachingAnnouncements.id, id));
    return c.json({ success: true });
  } catch (err: any) { return c.json({ error: 'Informasi gagal dihapus.' }, 500); }
});

function isValidJournalDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function normalizeJournalTime(value: unknown) {
  if (value === undefined || value === null || value === '') return null;
  return typeof value === 'string' ? value.trim() : null;
}

function validJournalTimeRange(timeStart: string | null, timeEnd: string | null) {
  if (!timeStart && !timeEnd) return true;
  if (!timeStart || !timeEnd) return false;
  const start = timeToMinutes(timeStart), end = timeToMinutes(timeEnd);
  return Number.isFinite(start) && Number.isFinite(end) && start < end;
}

async function serializeTeachingJournals(user: AuthUser, query: { classId?: number; subject?: string; from?: string; to?: string } = {}) {
  const [journalRows, classRows, subjectRows, teacherRows, scheduleRows] = await Promise.all([
    db.select().from(teachingJournals), db.select().from(classes), db.select().from(subjects), db.select().from(users), db.select().from(schedules),
  ]);
  const permittedClassIds = await accessibleClassIds(user);
  const visibleRows = journalRows.filter((item) => {
    if (user.roles.includes('teacher') && !canManageClass(user) && item.teacherId !== user.id) return false;
    if (permittedClassIds !== null && !permittedClassIds.includes(item.classId)) return false;
    if (query.classId && item.classId !== query.classId) return false;
    if (query.subject && subjectRows.find((subject) => subject.id === item.subjectId)?.name !== query.subject) return false;
    if (query.from && item.date < query.from) return false;
    if (query.to && item.date > query.to) return false;
    return true;
  }).sort((first, second) => second.date.localeCompare(first.date) || second.id - first.id);
  return visibleRows.map((item) => {
    const subject = subjectRows.find((row) => row.id === item.subjectId);
    const schedule = item.scheduleId ? scheduleRows.find((row) => row.id === item.scheduleId) : null;
    return {
      id: item.id.toString(), teacherId: item.teacherId.toString(), teacherName: teacherRows.find((row) => row.id === item.teacherId)?.name || 'Guru',
      classId: item.classId.toString(), className: classRows.find((row) => row.id === item.classId)?.name || 'Kelas',
      subjectId: item.subjectId.toString(), subject: subject?.name || 'Mata pelajaran', scheduleId: item.scheduleId?.toString() || null,
      date: item.date, day: dayNameForDate(item.date), timeStart: item.timeStart, timeEnd: item.timeEnd,
      schedule: schedule ? { day: schedule.day, timeStart: schedule.timeStart, timeEnd: schedule.timeEnd } : null,
      materialCovered: item.materialCovered, classroomEvents: item.classroomEvents || '', nextPlan: item.nextPlan || '',
      createdAt: item.createdAt.toISOString(), updatedAt: item.updatedAt.toISOString(),
    };
  });
}

app.get('/api/teaching-journals', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    if (!user || user.role === 'student') return c.json({ error: 'Anda tidak memiliki akses ke jurnal mengajar.' }, 403);
    const classId = Number(c.req.query('classId'));
    return c.json(await serializeTeachingJournals(user, {
      classId: Number.isInteger(classId) && classId > 0 ? classId : undefined,
      subject: c.req.query('subject') || undefined, from: c.req.query('from') || undefined, to: c.req.query('to') || undefined,
    }));
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.post('/api/teaching-journals', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    if (!user || (!user.roles.includes('teacher') && !canManageClass(user))) return c.json({ error: 'Hanya guru pengajar yang dapat membuat jurnal.' }, 403);
    const body = await c.req.json();
    const classId = Number(body.classId);
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    const date = typeof body.date === 'string' ? body.date.trim() : '';
    const materialCovered = typeof body.materialCovered === 'string' ? body.materialCovered.trim() : '';
    const classroomEvents = typeof body.classroomEvents === 'string' ? body.classroomEvents.trim() : '';
    const nextPlan = typeof body.nextPlan === 'string' ? body.nextPlan.trim() : '';
    const scheduleIdValue = body.scheduleId === undefined || body.scheduleId === null || body.scheduleId === '' ? null : Number(body.scheduleId);
    if (!Number.isInteger(classId) || classId <= 0 || !subject || !isValidJournalDate(date)) return c.json({ error: 'Kelas, mata pelajaran, dan tanggal jurnal wajib diisi dengan benar.' }, 400);
    if (materialCovered.length < 3 || materialCovered.length > 3000) return c.json({ error: 'Materi yang diajarkan wajib diisi (3–3000 karakter).' }, 400);
    if (classroomEvents.length > 3000 || nextPlan.length > 3000) return c.json({ error: 'Catatan jurnal maksimal 3000 karakter per bagian.' }, 400);
    if (scheduleIdValue !== null && (!Number.isInteger(scheduleIdValue) || scheduleIdValue <= 0)) return c.json({ error: 'Jadwal mengajar tidak valid.' }, 400);
    if (!(await mayTeachSubject(user, classId, subject))) return c.json({ error: 'Anda tidak memiliki penugasan pada kelas dan mata pelajaran ini.' }, 403);
    const subjectRow = await db.select({ id: subjects.id }).from(subjects).where(eq(subjects.name, subject)).limit(1);
    if (!subjectRow[0]) return c.json({ error: 'Mata pelajaran tidak ditemukan.' }, 400);
    const schedule = scheduleIdValue === null ? null : (await db.select().from(schedules).where(eq(schedules.id, scheduleIdValue)).limit(1))[0];
    if (scheduleIdValue !== null && (!schedule || schedule.classId !== classId || schedule.subject !== subject || (user.roles.includes('teacher') && !canManageClass(user) && schedule.teacherId !== user.id))) return c.json({ error: 'Jadwal tidak sesuai dengan penugasan Anda.' }, 403);
    const timeStart = normalizeJournalTime(body.timeStart) || schedule?.timeStart || null;
    const timeEnd = normalizeJournalTime(body.timeEnd) || schedule?.timeEnd || null;
    if (!validJournalTimeRange(timeStart, timeEnd)) return c.json({ error: 'Rentang jam mengajar tidak valid.' }, 400);
    const existingRows = await db.select({ id: teachingJournals.id, scheduleId: teachingJournals.scheduleId }).from(teachingJournals).where(and(eq(teachingJournals.teacherId, user.id), eq(teachingJournals.classId, classId), eq(teachingJournals.subjectId, subjectRow[0].id), eq(teachingJournals.date, date)));
    if (existingRows.some((item) => item.scheduleId === scheduleIdValue)) return c.json({ error: 'Jurnal untuk sesi ini pada tanggal tersebut sudah ada.' }, 409);
    const inserted = await db.insert(teachingJournals).values({ teacherId: user.id, classId, subjectId: subjectRow[0].id, scheduleId: scheduleIdValue, date, timeStart, timeEnd, materialCovered, classroomEvents: classroomEvents || null, nextPlan: nextPlan || null }).returning({ id: teachingJournals.id });
    return c.json({ id: inserted[0].id.toString() }, 201);
  } catch (err: any) { return c.json({ error: err.message }, 400); }
});

app.put('/api/teaching-journals/:id', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const id = Number(c.req.param('id'));
    if (!user || user.role === 'student' || !Number.isInteger(id)) return c.json({ error: 'Jurnal tidak ditemukan.' }, 404);
    const journal = (await db.select().from(teachingJournals).where(eq(teachingJournals.id, id)).limit(1))[0];
    if (!journal) return c.json({ error: 'Jurnal tidak ditemukan.' }, 404);
    if (journal.teacherId !== user.id && !canManageClass(user)) return c.json({ error: 'Anda tidak dapat mengubah jurnal ini.' }, 403);
    const body = await c.req.json();
    const date = typeof body.date === 'string' ? body.date.trim() : journal.date;
    const timeStart = normalizeJournalTime(body.timeStart) ?? journal.timeStart;
    const timeEnd = normalizeJournalTime(body.timeEnd) ?? journal.timeEnd;
    const materialCovered = typeof body.materialCovered === 'string' ? body.materialCovered.trim() : journal.materialCovered;
    const classroomEvents = typeof body.classroomEvents === 'string' ? body.classroomEvents.trim() : journal.classroomEvents || '';
    const nextPlan = typeof body.nextPlan === 'string' ? body.nextPlan.trim() : journal.nextPlan || '';
    if (!isValidJournalDate(date) || !validJournalTimeRange(timeStart, timeEnd)) return c.json({ error: 'Tanggal atau jam jurnal tidak valid.' }, 400);
    if (materialCovered.length < 3 || materialCovered.length > 3000 || classroomEvents.length > 3000 || nextPlan.length > 3000) return c.json({ error: 'Isi jurnal tidak valid atau terlalu panjang.' }, 400);
    await db.update(teachingJournals).set({ date, timeStart, timeEnd, materialCovered, classroomEvents: classroomEvents || null, nextPlan: nextPlan || null, updatedAt: new Date() }).where(eq(teachingJournals.id, id));
    return c.json({ success: true });
  } catch (err: any) { return c.json({ error: err.message }, 400); }
});

app.delete('/api/teaching-journals/:id', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const id = Number(c.req.param('id'));
    if (!user || !Number.isInteger(id)) return c.json({ error: 'Jurnal tidak ditemukan.' }, 404);
    const journal = (await db.select({ teacherId: teachingJournals.teacherId }).from(teachingJournals).where(eq(teachingJournals.id, id)).limit(1))[0];
    if (!journal) return c.json({ error: 'Jurnal tidak ditemukan.' }, 404);
    if (journal.teacherId !== user.id && !canManageClass(user)) return c.json({ error: 'Anda tidak dapat menghapus jurnal ini.' }, 403);
    await db.delete(teachingJournals).where(eq(teachingJournals.id, id));
    return c.json({ success: true });
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

// Get unified class data
app.get('/api/class-data', async (c) => {
  try {
    const requestedClassId = Number(c.req.query('classId'));
    const authenticatedUser = getAuthenticatedUser(c);
    const permittedClassIds = authenticatedUser ? await accessibleClassIds(authenticatedUser) : null;
    const allClasses = (await db.select().from(classes).orderBy(classes.academicYear, classes.name))
      .filter((item) => permittedClassIds === null || permittedClassIds.includes(item.id));
    if (authenticatedUser && Number.isInteger(requestedClassId) && !allClasses.some((item) => item.id === requestedClassId)) {
      return c.json({ error: 'Anda tidak memiliki akses ke kelas ini.' }, 403);
    }
    const currentClass = (Number.isInteger(requestedClassId) && allClasses.find((item) => item.id === requestedClassId)) || allClasses[0];
    if (!currentClass) return c.json({ error: 'Belum ada kelas yang tersedia.' }, 404);
    // Run the independent queries concurrently. This handler previously
    // awaited ~17 queries one after another (including three separate
    // pageSettings lookups), so any per-query cost on the host multiplied
    // by the number of round-trips before the response could be sent.
    const [
      allAnnouncements,
      allAgenda,
      allStudents,
      classTeachingAnnouncements,
      currentQuote,
      allSchedules,
      allOfficers,
      allGalleryItems,
      pageSettingsRows,
      dailyAttendance,
      allGrades,
    ] = await Promise.all([
      db.select().from(announcements),
      db.select().from(agenda),
      db.select().from(users).where(and(eq(users.role, 'student'), eq(users.classId, currentClass.id))),
      db.select().from(teachingAnnouncements).where(eq(teachingAnnouncements.classId, currentClass.id)),
      db.select().from(quotes).limit(1),
      db.select().from(schedules).where(eq(schedules.classId, currentClass.id)),
      db.select().from(classOfficers),
      db.select().from(galleryItems).orderBy(galleryItems.createdAt),
      db.select().from(pageSettings).where(inArray(pageSettings.key, ['hero_image', 'homeroom_teacher_photo', 'officer_duties', `homeroom_whatsapp_number:${currentClass.id}`])),
      db.select().from(attendance).where(eq(attendance.type, 'harian')),
      db.select().from(grades),
    ]);
    const classStudentIds = new Set(allStudents.map((student) => student.id));
    const classStudentIdList = [...classStudentIds];
    const announcementTeacherIds = [...new Set(classTeachingAnnouncements.map((item) => item.teacherId))];
    const announcementSubjectIds = [...new Set(classTeachingAnnouncements.map((item) => item.subjectId))];
    // Dependent lookups also run concurrently; behavior records and
    // achievements are filtered by this class's student ids in SQL instead
    // of loading both full tables and filtering in memory.
    const [announcementTeachers, announcementSubjects, behaviorRows, allAchievements] = await Promise.all([
      announcementTeacherIds.length ? db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, announcementTeacherIds)) : Promise.resolve([]),
      announcementSubjectIds.length ? db.select({ id: subjects.id, name: subjects.name }).from(subjects).where(inArray(subjects.id, announcementSubjectIds)) : Promise.resolve([]),
      classStudentIdList.length ? db.select().from(behaviorRecords).where(inArray(behaviorRecords.studentId, classStudentIdList)) : Promise.resolve([]),
      classStudentIdList.length ? db.select().from(achievements).where(inArray(achievements.studentId, classStudentIdList)) : Promise.resolve([]),
    ]);
    let allBehavior = behaviorRows;
    if (authenticatedUser?.roles.includes('teacher') && !canManageClass(authenticatedUser)) {
      const assignmentsForTeacher = await db.select({ subjectId: teachingAssignments.subjectId }).from(teachingAssignments).where(and(eq(teachingAssignments.teacherId, authenticatedUser.id), eq(teachingAssignments.classId, currentClass.id)));
      const allowedSubjectIds = assignmentsForTeacher.map((item) => item.subjectId);
      const allowedSubjects = allowedSubjectIds.length ? await db.select({ name: subjects.name }).from(subjects).where(inArray(subjects.id, allowedSubjectIds)) : [];
      const allowedNames = new Set(allowedSubjects.map((item) => item.name));
      allBehavior = allBehavior.filter((record) => record.subject && allowedNames.has(record.subject));
    }
    const heroImageSetting = pageSettingsRows.find((row) => row.key === 'hero_image');
    const homeroomPhotoSetting = pageSettingsRows.find((row) => row.key === 'homeroom_teacher_photo');
    const officerDutiesSetting = pageSettingsRows.find((row) => row.key === 'officer_duties');

    const quoteVal = currentQuote[0] || {
      text: "Pendidikan adalah senjata paling mematikan di dunia, karena dengan pendidikan, Anda dapat mengubah dunia.",
      author: "Nelson Mandela"
    };

    const studentList = allStudents.map(s => ({
      id: s.id.toString(),
      nisn: s.identifier,
      ruasUsername: s.ruasUsername ?? null,
      name: s.name,
      gender: s.gender as 'L' | 'P',
      status: s.status as 'Aktif' | 'Nonaktif',
      statusReason: s.statusReason ?? null,
      statusEffectiveDate: s.statusEffectiveDate ?? null,
      // W4: WA numbers are contact data for the homeroom queue; only class
      // managers receive them, never anonymous or ordinary teacher views.
      studentPhone: authenticatedUser && canManageClass(authenticatedUser) ? s.studentPhone ?? null : null,
      parentPhone: authenticatedUser && canManageClass(authenticatedUser) ? s.parentPhone ?? null : null,
      classId: s.classId?.toString() || null,
      className: currentClass.name,
      academicYear: currentClass.academicYear,
    }));

    const activeStudentIds = new Set(allStudents.filter((student) => student.status === 'Aktif').map((student) => student.id));
    const activeDailyAttendance = dailyAttendance.filter((record) => activeStudentIds.has(record.userId));
    const activeGrades = allGrades.filter((grade) => activeStudentIds.has(grade.userId));
    const attendanceAverage = activeDailyAttendance.length
      ? (activeDailyAttendance.filter((record) => record.status === 'Hadir').length / activeDailyAttendance.length) * 100
      : null;
    const gradeAverage = activeGrades.length
      ? activeGrades.reduce((total, grade) => total + grade.score, 0) / activeGrades.length
      : null;
    const studentGrades = new Map<number, { total: number; count: number }>();
    for (const grade of activeGrades) {
      const current = studentGrades.get(grade.userId) || { total: 0, count: 0 };
      studentGrades.set(grade.userId, { total: current.total + grade.score, count: current.count + 1 });
    }
    const academicLeaderboard = Array.from(studentGrades.entries())
      .map(([studentId, summary]) => ({
        studentId: studentId.toString(),
        name: allStudents.find((student) => student.id === studentId)?.name || 'Siswa tidak ditemukan',
        average: Number((summary.total / summary.count).toFixed(1)),
      }))
      .sort((first, second) => second.average - first.average || first.name.localeCompare(second.name, 'id'))
      .slice(0, 3);
    const monthLabels = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Ags', 'Sep', 'Okt', 'Nov', 'Des'];
    const now = new Date();
    const gradeTrend = Array.from({ length: 6 }, (_, index) => {
      const date = new Date(now.getFullYear(), now.getMonth() - (5 - index), 1);
      const monthlyGrades = activeGrades.filter((grade) => grade.createdAt.getFullYear() === date.getFullYear() && grade.createdAt.getMonth() === date.getMonth());
      return {
        month: monthLabels[date.getMonth()],
        average: monthlyGrades.length ? Number((monthlyGrades.reduce((total, grade) => total + grade.score, 0) / monthlyGrades.length).toFixed(1)) : null,
      };
    });

    // P1: public content is scoped to this class (+ school-wide
    // announcements) and its validity window. Managers additionally see
    // unassigned legacy rows of this management view so they can assign
    // or clean them; anonymous/student/teacher views never do.
    const today = jakartaTodayString();
    const isManager = !!(authenticatedUser && canManageClass(authenticatedUser));
    const visibleAnnouncements = allAnnouncements.filter((item) => isManager
      ? announcementForManagement(item, currentClass.id)
      : announcementVisibleOn(item, currentClass.id, today));
    const visibleAgenda = allAgenda.filter((item) => {
      if (isManager) return item.classId === currentClass.id || item.classId === null;
      if (item.classId !== currentClass.id) return false;
      const resolved = agendaResolvedDate(item.date, today);
      return !!resolved && resolved >= today;
    });
    const visibleGallery = allGalleryItems.filter((item) => isManager
      ? item.classId === currentClass.id || item.classId === null
      : item.classId === currentClass.id);
    // Officers: classId column for new rows; legacy rows take the class of
    // the student holding the role, so they stay on their own class page.
    const officerClassId = (officer: typeof allOfficers[number]) =>
      officer.classId ?? (classStudentIds.has(officer.userId) ? currentClass.id : null);
    const visibleOfficers = allOfficers.filter((officer) => officerClassId(officer) === currentClass.id);

    const stats = {
      attendance: attendanceAverage === null ? '—' : `${attendanceAverage.toFixed(1)}%`,
      averageGrade: gradeAverage === null ? '—' : gradeAverage.toFixed(1),
      totalStudents: activeStudentIds.size.toString()
    };

    return c.json({
      announcements: visibleAnnouncements
        .map(a => ({
          id: a.id.toString(), type: a.type, text: a.text,
          date: a.validUntil ?? null, validFrom: a.validFrom ?? null, validUntil: a.validUntil ?? null,
          scope: announcementAudience(a), classId: a.classId?.toString() ?? null,
          isSeed: isManager && isSeedAnnouncement(a),
        })),
      teachingAnnouncements: authenticatedUser ? classTeachingAnnouncements.map((item) => ({
        id: item.id.toString(), type: item.type, text: item.text, teacherId: item.teacherId.toString(),
        teacherName: announcementTeachers.find((teacher) => teacher.id === item.teacherId)?.name || 'Guru Pengajar',
        subjectId: item.subjectId.toString(), subjectName: announcementSubjects.find((subject) => subject.id === item.subjectId)?.name || 'Mata Pelajaran',
        createdAt: item.createdAt.toISOString(),
      })) : [],
      agenda: visibleAgenda.map(g => ({
        id: g.id.toString(), date: g.date, title: g.title, type: g.type,
        classId: g.classId?.toString() ?? null,
        resolvedDate: agendaResolvedDate(g.date, today),
        isSeed: isManager && isSeedAgenda(g),
      })),
      schedules: allSchedules.filter((schedule) => TEACHING_DAYS.has(schedule.day)).map(s => ({
        id: s.id.toString(),
        teacherId: s.teacherId?.toString() || null,
        day: s.day,
        subject: s.subject,
        timeStart: s.timeStart,
        timeEnd: s.timeEnd,
        teacherName: s.teacherName || '',
        color: s.color
      })),
      students: authenticatedUser ? studentList : [],
      behaviorRecords: authenticatedUser ? allBehavior.map(b => ({
        id: b.id.toString(),
        studentId: b.studentId.toString(),
        type: b.type,
        points: b.points,
        category: b.category,
        description: b.description,
        date: b.date,
        subject: b.subject || undefined
      })) : [],
      achievements: allAchievements.map(ac => ({
        id: ac.id.toString(),
        studentId: ac.studentId.toString(),
        title: ac.title,
        level: ac.level,
        rank: ac.rank,
        date: ac.date,
        description: ac.description || ''
      })),
      officers: visibleOfficers.map(officer => ({
        id: officer.id.toString(),
        userId: officer.userId.toString(),
        classId: officerClassId(officer)?.toString() ?? null,
        role: officer.role,
        name: allStudents.find(student => student.id === officer.userId)?.name || 'Siswa tidak ditemukan',
      })),
      academicLeaderboard,
      galleryItems: visibleGallery.map((item) => ({ id: item.id.toString(), title: item.title, imageUrl: item.imageUrl, description: item.description || '', classId: item.classId?.toString() ?? null })),
      gradeTrend,
      heroImage: heroImageSetting?.value || '/hero-default.svg',
      homeroomTeacherPhoto: homeroomPhotoSetting?.value || '/wali-kelas-placeholder.svg',
      officerDuties: parseOfficerDuties(officerDutiesSetting?.value),
      // S1: the homeroom WhatsApp number is contact data; class-data only
      // reveals it to class managers (for the settings form). Students get
      // it from their own attendance-history endpoint, never anonymously.
      homeroomWhatsapp: authenticatedUser && canManageClass(authenticatedUser)
        ? pageSettingsRows.find((row) => row.key === `homeroom_whatsapp_number:${currentClass.id}`)?.value || ''
        : '',
      classId: currentClass.id.toString(),
      className: currentClass.name,
      academicYear: currentClass.academicYear,
      classes: allClasses.map((item) => ({ id: item.id.toString(), name: item.name, academicYear: item.academicYear, status: item.status })),
      quote: { text: quoteVal.text, author: quoteVal.author },
      stats
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

app.post('/api/gallery', async (c) => {
  try {
    const body = await c.req.json();
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const imageUrl = typeof body.imageUrl === 'string' ? body.imageUrl.trim() : '';
    const description = typeof body.description === 'string' ? body.description.trim() : '';
    if (!title || !imageUrl || title.length > 120 || imageUrl.length > 2048 || (!imageUrl.startsWith('/') && !/^https?:\/\//i.test(imageUrl))) {
      return c.json({ error: 'Judul dan URL gambar yang valid wajib diisi.' }, 400);
    }
    const classId = Number(body.classId);
    if (!Number.isInteger(classId) || classId <= 0) return c.json({ error: 'Kelas galeri wajib dipilih.' }, 400);
    const classRow = await db.select({ id: classes.id }).from(classes).where(eq(classes.id, classId)).limit(1);
    if (!classRow.length) return c.json({ error: 'Kelas galeri tidak ditemukan.' }, 400);
    const inserted = await db.insert(galleryItems).values({ classId, title, imageUrl, description: description || null }).returning();
    return c.json({ id: inserted[0].id.toString() }, 201);
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

// P1: assign (or unassign) a gallery item's class — the explicit step that
// makes a legacy unassigned photo public on exactly one class page.
app.put('/api/gallery/:id', async (c) => {
  try {
    const id = Number(c.req.param('id'));
    const body = await c.req.json().catch(() => ({}));
    if (!Number.isInteger(id)) return c.json({ error: 'ID galeri tidak valid.' }, 400);
    const classId = body.classId === null || body.classId === '' || body.classId === undefined ? null : Number(body.classId);
    if (classId !== null && (!Number.isInteger(classId) || classId <= 0)) return c.json({ error: 'Kelas galeri tidak valid.' }, 400);
    if (classId !== null) {
      const classRow = await db.select({ id: classes.id }).from(classes).where(eq(classes.id, classId)).limit(1);
      if (!classRow.length) return c.json({ error: 'Kelas galeri tidak ditemukan.' }, 400);
    }
    const existing = await db.select({ id: galleryItems.id }).from(galleryItems).where(eq(galleryItems.id, id)).limit(1);
    if (!existing.length) return c.json({ error: 'Foto galeri tidak ditemukan.' }, 404);
    await db.update(galleryItems).set({ classId }).where(eq(galleryItems.id, id));
    return c.json({ success: true, classId: classId?.toString() ?? null });
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.delete('/api/gallery/:id', async (c) => {
  try {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id)) return c.json({ error: 'ID galeri tidak valid.' }, 400);
    await db.delete(galleryItems).where(eq(galleryItems.id, id));
    return c.json({ success: true });
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.put('/api/page-settings/class-profile', async (c) => {
  try {
    const body = await c.req.json();
    const className = typeof body.className === 'string' ? body.className.trim() : '';
    const academicYear = typeof body.academicYear === 'string' ? body.academicYear.trim() : '';
    const classId = Number(body.classId);
    if (!className || !academicYear || className.length > 100 || academicYear.length > 30) {
      return c.json({ error: 'Nama kelas dan tahun ajaran wajib diisi.' }, 400);
    }

    if (!Number.isInteger(classId)) return c.json({ error: 'Kelas aktif tidak valid.' }, 400);
    // S1: optional homeroom WhatsApp number for the student "berkabar izin"
    // button, stored per class in page_settings. Absent field = leave as
    // is; empty string clears it (button then explains it is not set).
    const whatsappProvided = body.homeroomWhatsapp !== undefined;
    const homeroomWhatsapp = whatsappProvided ? normalizePhone(body.homeroomWhatsapp) : null;
    if (homeroomWhatsapp === 'invalid') return c.json({ error: 'Nomor WhatsApp wali kelas tidak valid.' }, 400);
    const updated = await db.update(classes).set({ name: className, academicYear }).where(eq(classes.id, classId)).returning();
    if (!updated.length) return c.json({ error: 'Kelas tidak ditemukan.' }, 404);
    if (whatsappProvided) {
      const key = `homeroom_whatsapp_number:${classId}`;
      const existing = await db.select().from(pageSettings).where(eq(pageSettings.key, key)).limit(1);
      if (homeroomWhatsapp) {
        if (existing.length) await db.update(pageSettings).set({ value: homeroomWhatsapp, updatedAt: new Date() }).where(eq(pageSettings.key, key));
        else await db.insert(pageSettings).values({ key, value: homeroomWhatsapp });
      } else if (existing.length) {
        await db.delete(pageSettings).where(eq(pageSettings.key, key));
      }
    }
    return c.json({ success: true, className, academicYear, homeroomWhatsapp: homeroomWhatsapp || '' });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

app.post('/api/class-officers', async (c) => {
  try {
    const body = await c.req.json();
    const userId = Number(body.userId);
    const role = typeof body.role === 'string' ? body.role.trim() : '';
    if (!Number.isInteger(userId) || !role || role.length > 80) {
      return c.json({ error: 'Data pengurus tidak valid.' }, 400);
    }

    const student = await db.select().from(users).where(and(eq(users.id, userId), eq(users.role, 'student'), eq(users.status, 'Aktif'))).limit(1);
    if (!student.length || !student[0].classId) return c.json({ error: 'Siswa aktif tidak ditemukan.' }, 400);
    // P1: the officer belongs to the student's class; an explicit classId
    // must agree, so a role can never be planted on another class's page.
    const classId = student[0].classId;
    if (body.classId !== undefined && body.classId !== null && Number(body.classId) !== classId) {
      return c.json({ error: 'Pengurus harus berasal dari kelas yang sama.' }, 400);
    }

    const sameRole = await db.select().from(classOfficers).where(eq(classOfficers.role, role));
    let existingRole = null as typeof sameRole[number] | null;
    for (const officer of sameRole) {
      if (officer.classId === classId) { existingRole = officer; break; }
      if (officer.classId === null) {
        const holder = await db.select({ classId: users.classId }).from(users).where(eq(users.id, officer.userId)).limit(1);
        if (holder[0]?.classId === classId) { existingRole = officer; break; }
      }
    }
    if (existingRole) {
      await db.update(classOfficers).set({ userId, classId }).where(eq(classOfficers.id, existingRole.id));
      return c.json({ success: true, id: existingRole.id.toString(), action: 'updated' });
    }

    const inserted = await db.insert(classOfficers).values({ classId, userId, role }).returning({ id: classOfficers.id });
    return c.json({ success: true, id: inserted[0].id.toString(), action: 'created' });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

app.delete('/api/class-officers/:id', async (c) => {
  try {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id)) return c.json({ error: 'ID pengurus tidak valid.' }, 400);
    await db.delete(classOfficers).where(eq(classOfficers.id, id));
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

app.put('/api/page-settings/hero-image', async (c) => {
  try {
    const { imageUrl } = await c.req.json();
    const value = typeof imageUrl === 'string' ? imageUrl.trim() : '';
    if (!value || value.length > 2048 || (!value.startsWith('/') && !/^https?:\/\//i.test(value))) {
      return c.json({ error: 'Gunakan URL gambar https:// atau path internal yang diawali /.' }, 400);
    }
    const existing = await db.select().from(pageSettings).where(eq(pageSettings.key, 'hero_image')).limit(1);
    if (existing.length) {
      await db.update(pageSettings).set({ value, updatedAt: new Date() }).where(eq(pageSettings.key, 'hero_image'));
    } else {
      await db.insert(pageSettings).values({ key: 'hero_image', value });
    }
    return c.json({ success: true, heroImage: value });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

app.delete('/api/page-settings/hero-image', async (c) => {
  try {
    await db.delete(pageSettings).where(eq(pageSettings.key, 'hero_image'));
    return c.json({ success: true, heroImage: '/hero-default.svg' });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

app.put('/api/page-settings/homeroom-teacher-photo', async (c) => {
  try {
    const { imageUrl } = await c.req.json();
    const value = typeof imageUrl === 'string' ? imageUrl.trim() : '';
    if (!value || value.length > 2048 || (!value.startsWith('/') && !/^https?:\/\//i.test(value))) {
      return c.json({ error: 'Gunakan URL gambar https:// atau path internal yang diawali /.' }, 400);
    }
    const existing = await db.select().from(pageSettings).where(eq(pageSettings.key, 'homeroom_teacher_photo')).limit(1);
    if (existing.length) {
      await db.update(pageSettings).set({ value, updatedAt: new Date() }).where(eq(pageSettings.key, 'homeroom_teacher_photo'));
    } else {
      await db.insert(pageSettings).values({ key: 'homeroom_teacher_photo', value });
    }
    return c.json({ success: true, homeroomTeacherPhoto: value });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

app.delete('/api/page-settings/homeroom-teacher-photo', async (c) => {
  try {
    await db.delete(pageSettings).where(eq(pageSettings.key, 'homeroom_teacher_photo'));
    return c.json({ success: true, homeroomTeacherPhoto: '/wali-kelas-placeholder.svg' });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

app.put('/api/page-settings/officer-duties', async (c) => {
  try {
    const body = await c.req.json();
    if (!Array.isArray(body.duties)) return c.json({ error: 'Daftar tugas pengurus tidak valid.' }, 400);
    const duties = DEFAULT_OFFICER_DUTIES.map((defaultDuty) => {
      const submitted = body.duties.find((item: unknown) => typeof item === 'object' && item !== null && (item as { key?: unknown }).key === defaultDuty.key) as { description?: unknown } | undefined;
      const description = typeof submitted?.description === 'string' ? submitted.description.trim() : '';
      if (!description || description.length > 1500) throw new Error(`Tugas ${defaultDuty.label} wajib diisi (maksimal 1500 karakter).`);
      return { ...defaultDuty, description };
    });
    const value = JSON.stringify(duties);
    const existing = await db.select().from(pageSettings).where(eq(pageSettings.key, 'officer_duties')).limit(1);
    if (existing.length) await db.update(pageSettings).set({ value, updatedAt: new Date() }).where(eq(pageSettings.key, 'officer_duties'));
    else await db.insert(pageSettings).values({ key: 'officer_duties', value });
    return c.json({ success: true, duties });
  } catch (err: any) {
    return c.json({ error: err.message }, 400);
  }
});

// Update current quote
app.post('/api/quote', async (c) => {
  try {
    const body = await c.req.json();
    const existing = await db.select().from(quotes).limit(1);
    if (existing.length > 0) {
      await db.update(quotes).set({ text: body.text, author: body.author, updatedAt: new Date() }).where(eq(quotes.id, existing[0].id));
    } else {
      await db.insert(quotes).values({ text: body.text, author: body.author });
    }
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Announcement "valid until" dates are plain YYYY-MM-DD strings naming the
// last day the announcement may be shown publicly (inclusive).
function isValidAnnouncementDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}


const ANNOUNCEMENT_DATE_ERROR = 'Tanggal berlaku pengumuman tidak sah. Pilih tanggal kalender yang valid.';

// Add a new announcement. Audience is explicit: scope 'sekolah' shows on
// every class page; scope 'kelas' (default) only on the chosen class.
app.post('/api/announcements', async (c) => {
  try {
    const body = await c.req.json();
    const type = typeof body.type === 'string' ? body.type : 'INFO';
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    const scope = body.scope === 'sekolah' ? 'sekolah' : 'kelas';
    const classId = scope === 'sekolah' ? null : Number(body.classId);
    const validFrom = body.validFrom ?? null;
    const validUntil = body.validUntil ?? body.date ?? null;
    if (!['PENTING', 'INFO', 'SELAMAT'].includes(type) || !text || text.length > 500) {
      return c.json({ error: 'Isi pengumuman wajib diisi (maksimal 500 karakter).' }, 400);
    }
    if (scope === 'kelas' && (!Number.isInteger(classId) || (classId as number) <= 0)) {
      return c.json({ error: 'Kelas tujuan pengumuman wajib dipilih.' }, 400);
    }
    if (scope === 'kelas') {
      const classRow = await db.select({ id: classes.id }).from(classes).where(eq(classes.id, classId as number)).limit(1);
      if (!classRow.length) return c.json({ error: 'Kelas tujuan pengumuman tidak ditemukan.' }, 400);
    }
    for (const value of [validFrom, validUntil]) {
      if (value !== null && value !== '' && !isValidAnnouncementDate(value)) {
        return c.json({ error: ANNOUNCEMENT_DATE_ERROR }, 400);
      }
    }
    if (validFrom && validUntil && validFrom > validUntil) {
      return c.json({ error: 'Tanggal mulai berlaku tidak boleh sesudah tanggal berlaku terakhir.' }, 400);
    }
    const result = await db.insert(announcements).values({
      classId, scope, type: type as 'PENTING' | 'INFO' | 'SELAMAT', text,
      validFrom: validFrom || null, validUntil: validUntil || null,
    }).returning();
    return c.json({ success: true, id: result[0]?.id?.toString() });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Update an announcement's audience and/or validity window. Fields absent
// from the body keep their stored value; classId null with scope 'kelas'
// returns a legacy row to "belum ber-kelas" (hidden publicly).
app.put('/api/announcements/:id', async (c) => {
  try {
    const id = parseInt(c.req.param('id'));
    const body = await c.req.json().catch(() => ({}));
    const existing = (await db.select().from(announcements).where(eq(announcements.id, id)).limit(1))[0];
    if (!existing) return c.json({ error: 'Pengumuman tidak ditemukan.' }, 404);
    const scope = body.scope === undefined ? existing.scope : (body.scope === 'sekolah' ? 'sekolah' : body.scope === 'kelas' ? 'kelas' : null);
    if (body.scope !== undefined && scope === null) return c.json({ error: 'Tujuan pengumuman tidak valid.' }, 400);
    let classId = existing.classId;
    if (scope === 'sekolah') classId = null;
    else if (body.classId !== undefined) {
      classId = body.classId === null || body.classId === '' ? null : Number(body.classId);
      if (classId !== null && (!Number.isInteger(classId) || classId <= 0)) return c.json({ error: 'Kelas tujuan pengumuman tidak valid.' }, 400);
      if (classId !== null) {
        const classRow = await db.select({ id: classes.id }).from(classes).where(eq(classes.id, classId)).limit(1);
        if (!classRow.length) return c.json({ error: 'Kelas tujuan pengumuman tidak ditemukan.' }, 400);
      }
    }
    const validFrom = body.validFrom === undefined ? existing.validFrom : (body.validFrom || null);
    const validUntil = (body.validUntil === undefined && body.date === undefined)
      ? existing.validUntil : ((body.validUntil ?? body.date) || null);
    for (const value of [validFrom, validUntil]) {
      if (value !== null && !isValidAnnouncementDate(value)) return c.json({ error: ANNOUNCEMENT_DATE_ERROR }, 400);
    }
    if (validFrom && validUntil && validFrom > validUntil) {
      return c.json({ error: 'Tanggal mulai berlaku tidak boleh sesudah tanggal berlaku terakhir.' }, 400);
    }
    await db.update(announcements).set({ scope, classId, validFrom, validUntil }).where(eq(announcements.id, id));
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Delete an announcement
app.delete('/api/announcements/:id', async (c) => {
  try {
    const id = parseInt(c.req.param('id'));
    await db.delete(announcements).where(eq(announcements.id, id));
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Add a new agenda item. New agenda dates are ISO (YYYY-MM-DD) from a date
// picker and always belong to a chosen class.
app.post('/api/agenda', async (c) => {
  try {
    const body = await c.req.json();
    const date = typeof body.date === 'string' ? body.date.trim() : '';
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const type = typeof body.type === 'string' && body.type.trim() ? body.type.trim() : 'Kegiatan';
    const classId = Number(body.classId);
    if (!isValidDateString(date)) return c.json({ error: 'Tanggal agenda harus dipilih dari kalender (format YYYY-MM-DD).' }, 400);
    if (!title || title.length > 200 || type.length > 50) return c.json({ error: 'Judul agenda wajib diisi (maksimal 200 karakter).' }, 400);
    if (!Number.isInteger(classId) || classId <= 0) return c.json({ error: 'Kelas agenda wajib dipilih.' }, 400);
    const classRow = await db.select({ id: classes.id }).from(classes).where(eq(classes.id, classId)).limit(1);
    if (!classRow.length) return c.json({ error: 'Kelas agenda tidak ditemukan.' }, 400);
    const result = await db.insert(agenda).values({ classId, date, title, type }).returning();
    return c.json({ success: true, id: result[0]?.id?.toString() });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Assign a legacy agenda row to a class (or back to unassigned), and/or
// replace its free-text date with an ISO date.
app.put('/api/agenda/:id', async (c) => {
  try {
    const id = parseInt(c.req.param('id'));
    const body = await c.req.json().catch(() => ({}));
    const existing = (await db.select().from(agenda).where(eq(agenda.id, id)).limit(1))[0];
    if (!existing) return c.json({ error: 'Agenda tidak ditemukan.' }, 404);
    let classId = existing.classId;
    if (body.classId !== undefined) {
      classId = body.classId === null || body.classId === '' ? null : Number(body.classId);
      if (classId !== null && (!Number.isInteger(classId) || classId <= 0)) return c.json({ error: 'Kelas agenda tidak valid.' }, 400);
      if (classId !== null) {
        const classRow = await db.select({ id: classes.id }).from(classes).where(eq(classes.id, classId)).limit(1);
        if (!classRow.length) return c.json({ error: 'Kelas agenda tidak ditemukan.' }, 400);
      }
    }
    let date = existing.date;
    if (body.date !== undefined) {
      if (!isValidDateString(body.date)) return c.json({ error: 'Tanggal agenda harus format YYYY-MM-DD.' }, 400);
      date = body.date;
    }
    await db.update(agenda).set({ classId, date }).where(eq(agenda.id, id));
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Delete an agenda item
app.delete('/api/agenda/:id', async (c) => {
  try {
    const id = parseInt(c.req.param('id'));
    await db.delete(agenda).where(eq(agenda.id, id));
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// P1 seed cleanup: explicit manager action deleting ONLY the exact legacy
// example announcements/agenda recognised above. Nothing else is touched,
// and seeding no longer recreates them.
app.post('/api/public-content/cleanup-seed', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    if (!user || !canManageClass(user)) return c.json({ error: 'Pembersihan data contoh hanya untuk wali kelas/admin.' }, 403);
    const seedAnnouncements = (await db.select().from(announcements)).filter(isSeedAnnouncement);
    const seedAgenda = (await db.select().from(agenda)).filter(isSeedAgenda);
    for (const item of seedAnnouncements) await db.delete(announcements).where(eq(announcements.id, item.id));
    for (const item of seedAgenda) await db.delete(agenda).where(eq(agenda.id, item.id));
    return c.json({ success: true, deletedAnnouncements: seedAnnouncements.length, deletedAgenda: seedAgenda.length });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Transition watchlist for the RUAS student sign-in: which active students
// are not linked to a RUAS account yet, which ones still sign in through
// the legacy local-password fallback, which verified RUAS accounts are
// waiting for a one-click link, and which students were linked
// automatically. Read-only; homeroom/admin only.
app.get('/api/students/ruas-watchlist', async (c) => {
  try {
    const authenticatedUser = getAuthenticatedUser(c);
    if (!authenticatedUser || !canManageClass(authenticatedUser)) {
      return c.json({ error: 'Daftar pantauan hanya tersedia untuk wali kelas/admin.' }, 403);
    }
    const requestedClassId = Number(c.req.query('classId'));
    const classFilter = Number.isInteger(requestedClassId) && requestedClassId > 0 ? requestedClassId : null;
    const permittedClassIds = await accessibleClassIds(authenticatedUser);
    if (classFilter && permittedClassIds !== null && !permittedClassIds.includes(classFilter)) {
      return c.json({ error: 'Anda tidak memiliki akses ke kelas ini.' }, 403);
    }
    const emptyWatchlist = {
      ruasLoginEnabled: RUAS_LOGIN_ENABLED,
      fallbackUntil: STUDENT_FALLBACK_UNTIL || null,
      fallbackActive: studentFallbackWindowOpen(),
      unmapped: [] as any[],
      localFallbackUsers: [] as any[],
      attempts: [] as any[],
      autoLinked: [] as any[],
    };
    const conditions = [eq(users.role, 'student'), eq(users.status, 'Aktif')];
    if (classFilter) {
      conditions.push(eq(users.classId, classFilter));
    } else if (permittedClassIds !== null) {
      if (!permittedClassIds.length) return c.json(emptyWatchlist);
      conditions.push(inArray(users.classId, permittedClassIds));
    }
    const students = await db.select({
      id: users.id,
      name: users.name,
      nisn: users.identifier,
      ruasUsername: users.ruasUsername,
      lastLocalLoginAt: users.lastLocalLoginAt,
      classId: users.classId,
    }).from(users).where(and(...conditions));
    const classRows = await db.select({ id: classes.id, name: classes.name }).from(classes);
    const classNameById = new Map(classRows.map((item) => [item.id, item.name]));
    const baseShape = (student: (typeof students)[number]) => ({
      id: student.id.toString(),
      name: student.name,
      nisn: student.nisn,
      classId: student.classId?.toString() || null,
      className: student.classId ? classNameById.get(student.classId) || null : null,
    });
    const unmapped = students
      .filter((student) => !student.ruasUsername || !student.ruasUsername.trim())
      .map(baseShape)
      .sort((a, b) => a.name.localeCompare(b.name, 'id'));
    const localFallbackUsers = students
      .filter((student) => !!student.lastLocalLoginAt)
      .map((student) => ({ ...baseShape(student), lastLocalLoginAt: student.lastLocalLoginAt }))
      .sort((a, b) => String(b.lastLocalLoginAt).localeCompare(String(a.lastLocalLoginAt)));

    // Verified-but-unlinked RUAS sign-ins, grouped per username so the
    // teacher links each account once. Attempts are not class-scoped (a
    // failed link attempt carries no class), so they are listed for every
    // managing teacher; a username drops off as soon as it is linked to
    // any student at all.
    const linkedUsernames = new Set(
      (await db.select({ ruasUsername: users.ruasUsername }).from(users).where(eq(users.role, 'student')))
        .map((row) => (row.ruasUsername || '').trim())
        .filter(Boolean),
    );
    const attemptRows = await db.select().from(ruasLinkAttempts).orderBy(desc(ruasLinkAttempts.id));
    const attemptByUsername = new Map<string, { ruasUsername: string; displayName: string | null; attemptCount: number; lastAttemptAt: string }>();
    for (const attempt of attemptRows) {
      if (linkedUsernames.has(attempt.ruasUsername)) continue;
      const at = attempt.createdAt instanceof Date ? attempt.createdAt.toISOString() : String(attempt.createdAt);
      const existing = attemptByUsername.get(attempt.ruasUsername);
      if (!existing) {
        attemptByUsername.set(attempt.ruasUsername, {
          ruasUsername: attempt.ruasUsername,
          displayName: attempt.displayName || null,
          attemptCount: 1,
          lastAttemptAt: at,
        });
      } else {
        existing.attemptCount += 1;
        if (!existing.displayName && attempt.displayName) existing.displayName = attempt.displayName;
      }
    }
    const attempts = [...attemptByUsername.values()].sort((a, b) => b.lastAttemptAt.localeCompare(a.lastAttemptAt));

    // Students whose RUAS account linked itself on their first sign-in,
    // newest link first, so the teacher can audit the automatic matches.
    let autoLinked: any[] = [];
    const scopedStudentIds = students.map((student) => student.id);
    if (scopedStudentIds.length) {
      const linkEvents = await db.select().from(studentLoginEvents)
        .where(and(inArray(studentLoginEvents.userId, scopedStudentIds), isNotNull(studentLoginEvents.linkMethod)))
        .orderBy(desc(studentLoginEvents.id));
      const latestLinkByStudent = new Map<number, (typeof linkEvents)[number]>();
      for (const event of linkEvents) {
        if (!latestLinkByStudent.has(event.userId)) latestLinkByStudent.set(event.userId, event);
      }
      const studentById = new Map(students.map((student) => [student.id, student]));
      autoLinked = [...latestLinkByStudent.values()]
        .map((event) => {
          const student = studentById.get(event.userId);
          if (!student) return null;
          return {
            ...baseShape(student),
            ruasUsername: student.ruasUsername,
            linkMethod: event.linkMethod,
            linkedAt: event.createdAt instanceof Date ? event.createdAt.toISOString() : String(event.createdAt),
          };
        })
        .filter((item): item is NonNullable<typeof item> => Boolean(item))
        .sort((a, b) => String(b.linkedAt).localeCompare(String(a.linkedAt)));
    }
    return c.json({ ...emptyWatchlist, unmapped, localFallbackUsers, attempts, autoLinked });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Normalizes a typed RUAS username for storage and rejects one that is
// already recorded for a different student (the mapping must stay 1:1).
async function resolveRuasUsernameForSave(rawValue: unknown, excludeUserId?: number): Promise<{ value: string | null } | { error: string }> {
  const value = typeof rawValue === 'string' ? rawValue.trim() : '';
  if (!value) return { value: null };
  const clash = await db.select({ id: users.id }).from(users).where(and(
    eq(users.ruasUsername, value),
    eq(users.role, 'student'),
    ...(excludeUserId ? [ne(users.id, excludeUserId)] : []),
  )).limit(1);
  if (clash.length) return { error: `Username RUAS "${value}" sudah tercatat untuk siswa lain.` };
  return { value };
}

// Add a new student
app.post('/api/students', async (c) => {
  try {
    const body = await c.req.json();
    const classId = Number(body.classId);
    const classItem = await db.select({ id: classes.id }).from(classes).where(eq(classes.id, classId)).limit(1);
    if (!Number.isInteger(classId) || !classItem.length) return c.json({ error: 'Kelas tujuan tidak valid.' }, 400);
    const ruasUsername = await resolveRuasUsernameForSave(body.ruasUsername);
    if ('error' in ruasUsername) return c.json({ error: ruasUsername.error }, 409);
    const statusFields = resolveStudentStatusFields(body);
    if ('error' in statusFields) return c.json({ error: statusFields.error }, 400);
    const studentPhone = normalizePhone(body.studentPhone);
    const parentPhone = normalizePhone(body.parentPhone);
    if (studentPhone === 'invalid' || parentPhone === 'invalid') return c.json({ error: 'Nomor WhatsApp tidak valid.' }, 400);
    await db.insert(users).values({
      name: body.name,
      role: 'student',
      identifier: body.nisn || ('10' + Math.floor(Math.random() * 1000000)),
      passwordHash: '123456',
      gender: body.gender || 'L',
      status: statusFields.status,
      statusReason: statusFields.statusReason,
      statusEffectiveDate: statusFields.statusEffectiveDate,
      studentPhone,
      parentPhone,
      classId,
      ruasUsername: ruasUsername.value,
    });
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Keep student history intact by marking a student as inactive instead of
// deleting it. The body may carry the reason and the effective date (the
// first day the student is no longer a class member); without them the
// student is simply Nonaktif from today onward. Attendance rows are never
// touched here — removing post-effective rows is a separate explicit
// action below, run by the teacher after a backup.
app.delete('/api/students/:id', async (c) => {
  try {
    const id = parseInt(c.req.param('id'));
    const body = await c.req.json().catch(() => ({}));
    const statusFields = resolveStudentStatusFields({ ...body, status: 'Nonaktif' });
    if ('error' in statusFields) return c.json({ error: statusFields.error }, 400);
    const result = await db.update(users)
      .set({ status: 'Nonaktif', statusReason: statusFields.statusReason, statusEffectiveDate: statusFields.statusEffectiveDate })
      .where(and(eq(users.id, id), eq(users.role, 'student')))
      .returning({ id: users.id });

    if (result.length === 0) {
      return c.json({ error: 'Siswa tidak ditemukan' }, 404);
    }

    return c.json({ success: true, status: 'Nonaktif', statusReason: statusFields.statusReason, statusEffectiveDate: statusFields.statusEffectiveDate });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Explicit cleanup of attendance rows recorded on/after a Nonaktif
// student's effective date (the fake Alfa rows a teacher was forced to
// record before W1). Never runs automatically: the teacher first reads
// the count, backs up, then confirms. Rows before the effective date are
// history and are never touched.
async function loadInactiveStudentForCleanup(c: any) {
  const user = getAuthenticatedUser(c);
  const id = parseInt(c.req.param('id'));
  if (!user || !canManageClass(user) || !Number.isInteger(id)) return { error: 'Anda tidak memiliki akses ke tindakan ini.', status: 403 as const };
  const student = (await db.select().from(users).where(and(eq(users.id, id), eq(users.role, 'student'))).limit(1))[0];
  if (!student) return { error: 'Siswa tidak ditemukan.', status: 404 as const };
  if (student.classId && !(await mayAccessClass(user, student.classId))) return { error: 'Anda tidak memiliki akses ke kelas siswa ini.', status: 403 as const };
  if (student.status === 'Aktif') return { error: 'Siswa masih Aktif; presensi tidak dapat dihapus dengan tindakan ini.', status: 409 as const };
  if (!student.statusEffectiveDate || !isValidDateString(student.statusEffectiveDate)) {
    return { error: 'Tanggal efektif status siswa belum ditetapkan. Tetapkan dulu lewat data siswa.', status: 409 as const };
  }
  return { student, effectiveDate: student.statusEffectiveDate };
}

app.get('/api/students/:id/attendance-after-effective', async (c) => {
  try {
    const loaded = await loadInactiveStudentForCleanup(c);
    if ('error' in loaded) return c.json({ error: loaded.error }, loaded.status);
    const rows = await db.select({ id: attendance.id }).from(attendance)
      .where(and(eq(attendance.userId, loaded.student.id), gte(attendance.date, loaded.effectiveDate)));
    return c.json({ studentId: loaded.student.id.toString(), name: loaded.student.name, statusReason: loaded.student.statusReason, statusEffectiveDate: loaded.effectiveDate, count: rows.length });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

app.post('/api/students/:id/delete-attendance-after-effective', async (c) => {
  try {
    const loaded = await loadInactiveStudentForCleanup(c);
    if ('error' in loaded) return c.json({ error: loaded.error }, loaded.status);
    const deleted = await db.delete(attendance)
      .where(and(eq(attendance.userId, loaded.student.id), gte(attendance.date, loaded.effectiveDate)))
      .returning({ id: attendance.id });
    return c.json({ success: true, studentId: loaded.student.id.toString(), statusEffectiveDate: loaded.effectiveDate, deleted: deleted.length });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Permanently delete a student only when no academic or class history exists.
app.delete('/api/students/:id/permanent', async (c) => {
  try {
    const id = parseInt(c.req.param('id'));
    const student = await db.select().from(users).where(and(eq(users.id, id), eq(users.role, 'student'))).limit(1);
    if (!student.length) return c.json({ error: 'Siswa tidak ditemukan.' }, 404);

    const [officer, attendanceRecord, grade, behavior, achievement, submission] = await Promise.all([
      db.select({ id: classOfficers.id }).from(classOfficers).where(eq(classOfficers.userId, id)).limit(1),
      db.select({ id: attendance.id }).from(attendance).where(eq(attendance.userId, id)).limit(1),
      db.select({ id: grades.id }).from(grades).where(eq(grades.userId, id)).limit(1),
      db.select({ id: behaviorRecords.id }).from(behaviorRecords).where(eq(behaviorRecords.studentId, id)).limit(1),
      db.select({ id: achievements.id }).from(achievements).where(eq(achievements.studentId, id)).limit(1),
      db.select({ id: submissions.id }).from(submissions).where(eq(submissions.userId, id)).limit(1),
    ]);

    const relatedData = [
      officer.length && 'jabatan pengurus', attendanceRecord.length && 'presensi', grade.length && 'nilai',
      behavior.length && 'catatan sikap', achievement.length && 'prestasi', submission.length && 'pengumpulan tugas',
    ].filter(Boolean);
    if (relatedData.length) {
      return c.json({ error: `Siswa masih memiliki ${relatedData.join(', ')}. Gunakan status Nonaktif untuk menjaga riwayat.` }, 409);
    }

    await db.delete(users).where(eq(users.id, id));
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Update a student
app.put('/api/students/:id', async (c) => {
  try {
    const id = parseInt(c.req.param('id'));
    const body = await c.req.json();
    const classId = Number(body.classId);
    const classItem = Number.isInteger(classId) && classId > 0
      ? await db.select({ id: classes.id }).from(classes).where(eq(classes.id, classId)).limit(1)
      : [];
    if (!classItem.length) return c.json({ error: 'Kelas siswa tidak valid.' }, 400);
    const ruasUsername = await resolveRuasUsernameForSave(body.ruasUsername, id);
    if ('error' in ruasUsername) return c.json({ error: ruasUsername.error }, 409);
    // Reactivating clears reason + effective date; attendance history is
    // left exactly as recorded either way.
    const statusFields = resolveStudentStatusFields(body);
    if ('error' in statusFields) return c.json({ error: statusFields.error }, 400);
    const studentPhone = normalizePhone(body.studentPhone);
    const parentPhone = normalizePhone(body.parentPhone);
    if (studentPhone === 'invalid' || parentPhone === 'invalid') return c.json({ error: 'Nomor WhatsApp tidak valid.' }, 400);
    await db.update(users).set({
      name: body.name,
      identifier: body.nisn,
      gender: body.gender,
      status: statusFields.status,
      statusReason: statusFields.statusReason,
      statusEffectiveDate: statusFields.statusEffectiveDate,
      studentPhone,
      parentPhone,
      classId,
      ruasUsername: ruasUsername.value,
    }).where(eq(users.id, id));
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Student profile is always resolved from the authenticated account. It is
// the single source for the student's class label and personal development data.
app.get('/api/student/profile', async (c) => {
  try {
    const authenticatedUser = getAuthenticatedUser(c);
    if (!authenticatedUser || authenticatedUser.role !== 'student') {
      return c.json({ error: 'Fitur ini hanya tersedia untuk akun siswa.' }, 403);
    }
    const student = (await db.select().from(users).where(and(eq(users.id, authenticatedUser.id), eq(users.role, 'student'))).limit(1))[0];
    if (!student) return c.json({ error: 'Data siswa tidak ditemukan.' }, 404);
    const classRow = student.classId
      ? (await db.select({ id: classes.id, name: classes.name, academicYear: classes.academicYear }).from(classes).where(eq(classes.id, student.classId)).limit(1))[0]
      : null;
    const [studentBehavior, studentAchievements] = await Promise.all([
      db.select().from(behaviorRecords).where(eq(behaviorRecords.studentId, student.id)),
      db.select().from(achievements).where(eq(achievements.studentId, student.id)),
    ]);
    return c.json({
      id: student.id,
      name: student.name,
      identifier: student.identifier,
      gender: student.gender,
      status: student.status,
      classId: student.classId?.toString() || null,
      className: classRow?.name || 'Belum berkelas',
      academicYear: classRow?.academicYear || null,
      behaviorRecords: studentBehavior.map((record) => ({
        id: record.id.toString(), studentId: record.studentId.toString(), type: record.type,
        points: record.points, category: record.category, description: record.description,
        date: record.date, subject: record.subject || undefined,
      })),
      achievements: studentAchievements.map((achievement) => ({
        id: achievement.id.toString(), studentId: achievement.studentId.toString(), title: achievement.title,
        level: achievement.level, rank: achievement.rank, date: achievement.date, description: achievement.description || '',
      })),
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Get attendance records
app.get('/api/attendance', async (c) => {
  try {
    const date = c.req.query('date');
    const type = c.req.query('type');
    const classId = Number(c.req.query('classId'));
    const subject = c.req.query('subject');
    if (!date || !type) {
      return c.json({ error: 'Missing date or type' }, 400);
    }
    if (!Number.isInteger(classId)) return c.json({ error: 'Missing classId' }, 400);
    const authenticatedUser = getAuthenticatedUser(c);
    if (authenticatedUser && !(await mayAccessClass(authenticatedUser, classId))) return c.json({ error: 'Anda tidak memiliki akses ke kelas ini.' }, 403);
    if (type === 'mapel' && (!subject || !authenticatedUser || !(await mayTeachSubject(authenticatedUser, classId, subject)))) return c.json({ error: 'Mata pelajaran ini tidak ada dalam penugasan Anda.' }, 403);
    const classStudents = await db.select({ id: users.id, gender: users.gender, status: users.status, statusReason: users.statusReason, statusEffectiveDate: users.statusEffectiveDate }).from(users).where(and(eq(users.role, 'student'), eq(users.classId, classId)));
    // W1: a student who had already left by this date is not part of the
    // attendance list for it (history before the effective date still is).
    const studentIds = classStudents.filter((student) => studentActiveOn(student, date)).map((student) => student.id);
    const records = studentIds.length ? await db.select().from(attendance).where(
      and(eq(attendance.date, date), eq(attendance.type, type), ...(type === 'mapel' ? [eq(attendance.subject, subject!)] : []), inArray(attendance.userId, studentIds))
    ) : [];
    return c.json(records.map(r => ({
      id: r.id.toString(),
      studentId: r.userId.toString(),
      status: r.status
    })));
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Save or update attendance records (bulk)
app.post('/api/attendance', async (c) => {
  try {
    const body = await c.req.json();
    const { date, type, records } = body;
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    const classId = Number(body.classId);
    const validTypes = new Set(['harian', 'dhuha', 'dzuhur', 'jumat', 'mapel']);
    const validStatuses = type === 'harian' || type === 'mapel'
      ? new Set(['Hadir', 'Sakit', 'Izin', 'Alfa'])
      : type === 'jumat'
        ? new Set(['Sholat', 'Alfa'])
        : new Set(['Sholat', 'Berhalangan', 'Alfa']);
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !validTypes.has(type) || !Array.isArray(records) || !Number.isInteger(classId) || classId <= 0) {
      return c.json({ error: 'Invalid payload' }, 400);
    }
    if (type === 'mapel' && !subject) return c.json({ error: 'Mata pelajaran wajib dipilih.' }, 400);
    if (records.some((record: any) => !record || !Number.isInteger(Number(record.studentId)) || Number(record.studentId) <= 0 || typeof record.status !== 'string' || !validStatuses.has(record.status))) {
      return c.json({ error: 'Data status presensi tidak valid.' }, 400);
    }
    const authenticatedUser = getAuthenticatedUser(c);
    if (!authenticatedUser || authenticatedUser.role === 'student') return c.json({ error: 'Silakan masuk sebagai guru.' }, 401);
    if (!(await mayAccessClass(authenticatedUser, classId))) return c.json({ error: 'Anda tidak memiliki akses ke kelas ini.' }, 403);
    if (!canManageClass(authenticatedUser)) {
      if (type !== 'mapel' || !subject || !(await mayTeachSubject(authenticatedUser, classId, subject))) return c.json({ error: 'Presensi hanya dapat dicatat untuk mata pelajaran yang Anda ampu.' }, 403);
    }
    
    const classStudents = await db.select({ id: users.id, gender: users.gender, status: users.status, statusReason: users.statusReason, statusEffectiveDate: users.statusEffectiveDate }).from(users).where(and(eq(users.role, 'student'), eq(users.classId, classId)));
    const studentIds = classStudents.map((student) => student.id);
    if (records.some((record: any) => !studentIds.includes(Number(record.studentId)))) return c.json({ error: 'Siswa harus berasal dari kelas aktif.' }, 400);
    // W1: only students who were class members on this date may be
    // recorded. The delete-then-insert below is scoped to exactly those
    // students, so saving a day can never silently wipe (or recreate)
    // rows belonging to a student who had already left.
    const eligibleStudents = classStudents.filter((student) => studentActiveOn(student, date));
    const eligibleIds = eligibleStudents.map((student) => student.id);
    if (records.some((record: any) => !eligibleIds.includes(Number(record.studentId)))) {
      return c.json({ error: 'Ada siswa yang sudah tidak aktif pada tanggal presensi ini dan tidak dapat dicatat.' }, 400);
    }
    if (type === 'jumat') {
      const maleStudentIds = new Set(eligibleStudents.filter((student) => student.gender === 'L').map((student) => student.id));
      if (records.some((record: any) => !maleStudentIds.has(Number(record.studentId)))) return c.json({ error: 'Presensi Sholat Jumat hanya untuk siswa laki-laki.' }, 400);
    }

    // W2 (presensi jujur): only the students explicitly submitted are
    // rewritten. Students left unmarked keep whatever row they already
    // had (or none) — saving a partial day must never delete other
    // students' rows or fabricate Hadir/Sholat rows for the unmarked.
    const submittedIds = records.map((record: any) => Number(record.studentId));
    if (new Set(submittedIds).size !== submittedIds.length) {
      return c.json({ error: 'Ada siswa yang tercatat ganda dalam satu penyimpanan presensi.' }, 400);
    }
    if (submittedIds.length) await db.delete(attendance).where(and(eq(attendance.date, date), eq(attendance.type, type), ...(type === 'mapel' ? [eq(attendance.subject, subject)] : []), inArray(attendance.userId, submittedIds)));

    // Insert new ones after all validation has passed.
    if (records.length > 0) {
      await db.insert(attendance).values(
        records.map((r: any) => ({
          userId: parseInt(r.studentId),
          date,
          type,
          subject: type === 'mapel' ? subject : null,
          status: r.status
        }))
      );
    }
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

app.get('/api/attendance-reminders', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    if (!user || !user.roles.includes('teacher')) {
      return c.json({ error: 'Pengingat ini hanya tersedia untuk guru pengajar.' }, 403);
    }
    const classIdValue = c.req.query('classId');
    const classId = classIdValue ? Number(classIdValue) : undefined;
    if (classIdValue && (!Number.isInteger(classId) || classId! <= 0)) return c.json({ error: 'Kelas tidak valid.' }, 400);
    const reminders = await buildAttendanceReminders(user, classId);
    return c.json({ generatedAt: new Date().toISOString(), reminders });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

app.post('/api/attendance-reminders/:scheduleId/skip', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const scheduleId = Number(c.req.param('scheduleId'));
    const body = await c.req.json().catch(() => ({}));
    const date = typeof body.date === 'string' ? body.date : '';
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!user || user.role === 'student' || !user.roles.includes('teacher')) return c.json({ error: 'Hanya guru pengajar yang dapat menandai jadwal.' }, 403);
    if (!Number.isInteger(scheduleId) || scheduleId <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return c.json({ error: 'Jadwal dan tanggal tidak valid.' }, 400);
    if (reason.length < 3 || reason.length > 200) return c.json({ error: 'Alasan wajib diisi (3–200 karakter).' }, 400);
    const schedule = await db.select().from(schedules).where(eq(schedules.id, scheduleId)).limit(1);
    if (!schedule[0] || schedule[0].teacherId !== user.id) return c.json({ error: 'Jadwal ini bukan bagian dari penugasan Anda.' }, 403);
    const existing = await db.select({ id: attendanceReminderExceptions.id }).from(attendanceReminderExceptions).where(and(
      eq(attendanceReminderExceptions.scheduleId, scheduleId), eq(attendanceReminderExceptions.date, date),
    )).limit(1);
    if (existing[0]) {
      await db.update(attendanceReminderExceptions).set({ reason, createdAt: new Date() }).where(eq(attendanceReminderExceptions.id, existing[0].id));
    } else {
      await db.insert(attendanceReminderExceptions).values({ scheduleId, teacherId: user.id, date, reason });
    }
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

app.delete('/api/attendance-reminders/:scheduleId/skip', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const scheduleId = Number(c.req.param('scheduleId'));
    const date = c.req.query('date') || '';
    if (!user || user.role === 'student' || !user.roles.includes('teacher')) return c.json({ error: 'Hanya guru pengajar yang dapat membatalkan penandaan.' }, 403);
    if (!Number.isInteger(scheduleId) || scheduleId <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return c.json({ error: 'Jadwal dan tanggal tidak valid.' }, 400);
    const schedule = await db.select({ teacherId: schedules.teacherId }).from(schedules).where(eq(schedules.id, scheduleId)).limit(1);
    if (!schedule[0] || schedule[0].teacherId !== user.id) return c.json({ error: 'Jadwal ini bukan bagian dari penugasan Anda.' }, 403);
    await db.delete(attendanceReminderExceptions).where(and(
      eq(attendanceReminderExceptions.scheduleId, scheduleId), eq(attendanceReminderExceptions.date, date),
    ));
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Attendance recap for the currently signed-in student.  The student id is
// intentionally taken from the session, never from a query parameter, so a
// student cannot inspect another student's attendance history.
app.get('/api/student/attendance-summary', async (c) => {
  try {
    const authenticatedUser = getAuthenticatedUser(c);
    if (!authenticatedUser || authenticatedUser.role !== 'student') {
      return c.json({ error: 'Fitur ini hanya tersedia untuk akun siswa.' }, 403);
    }

    const student = await db.select({ gender: users.gender, classId: users.classId }).from(users).where(eq(users.id, authenticatedUser.id)).limit(1);
    if (!student[0]) return c.json({ error: 'Data siswa tidak ditemukan.' }, 404);

    const dateParts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date());
    const part = (type: string) => dateParts.find((item) => item.type === type)?.value || '';
    const today = `${part('year')}-${part('month')}-${part('day')}`;
    const todayDayName = new Intl.DateTimeFormat('id-ID', { timeZone: JAKARTA_TIME_ZONE, weekday: 'long' }).format(new Date());
    const todayDate = new Date(`${today}T12:00:00+07:00`);
    const daysSinceMonday = (todayDate.getUTCDay() + 6) % 7;
    const weekStartDate = new Date(todayDate);
    weekStartDate.setUTCDate(todayDate.getUTCDate() - daysSinceMonday);
    const weekStart = weekStartDate.toISOString().slice(0, 10);

    const records = await db.select().from(attendance).where(eq(attendance.userId, authenticatedUser.id));
    const subjectSchedules = student[0].classId
      ? await db.select({ subject: schedules.subject, timeStart: schedules.timeStart, timeEnd: schedules.timeEnd })
        .from(schedules)
        .where(and(eq(schedules.classId, student[0].classId), eq(schedules.day, todayDayName)))
        .orderBy(schedules.timeStart)
      : [];
    const todaySubjectRecords = records
      .filter((record) => record.type === 'mapel' && record.date === today && record.subject)
      .sort((first, second) => second.createdAt.getTime() - first.createdAt.getTime());
    const subjectAttendanceMap = new Map<string, { subject: string; status: string | null; timeStart: string | null; timeEnd: string | null }>();
    for (const schedule of subjectSchedules) {
      if (!subjectAttendanceMap.has(schedule.subject)) {
        subjectAttendanceMap.set(schedule.subject, {
          subject: schedule.subject,
          status: todaySubjectRecords.find((record) => record.subject === schedule.subject)?.status || null,
          timeStart: schedule.timeStart,
          timeEnd: schedule.timeEnd,
        });
      }
    }
    for (const record of todaySubjectRecords) {
      if (record.subject && !subjectAttendanceMap.has(record.subject)) {
        subjectAttendanceMap.set(record.subject, { subject: record.subject, status: record.status, timeStart: null, timeEnd: null });
      }
    }
    const createDailyCounts = () => ({ Hadir: 0, Sakit: 0, Izin: 0, Alfa: 0, total: 0 });
    const countDailyAttendance = (source: typeof records) => source.reduce((totals, record) => {
      if (record.type !== 'harian') return totals;
      if (record.status in totals && record.status !== 'total') totals[record.status as 'Hadir' | 'Sakit' | 'Izin' | 'Alfa']++;
      totals.total++;
      return totals;
    }, createDailyCounts());
    const todayRecord = (type: string) => records.find((record) => record.date === today && record.type === type)?.status || null;

    return c.json({
      today,
      gender: student[0].gender,
      subjectAttendance: Array.from(subjectAttendanceMap.values()),
      todayStatus: {
        harian: todayRecord('harian'),
        dhuha: todayRecord('dhuha'),
        dzuhur: todayRecord('dzuhur'),
        jumat: student[0].gender === 'L' ? todayRecord('jumat') : null,
      },
      daily: countDailyAttendance(records.filter((record) => record.date === today)),
      weekly: countDailyAttendance(records.filter((record) => record.date >= weekStart && record.date <= today)),
      monthly: countDailyAttendance(records.filter((record) => record.date.startsWith(today.slice(0, 7)))),
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// S1: the signed-in student's own attendance history. Always resolved
// from the authenticated account; an explicit studentId that is not the
// caller is refused so a student can never read a classmate's record.
// Daily (harian) absence dates/totals are the headline; worship
// (dhuha/dzuhur/jumat) is reported in its own separate bucket and never
// mixed into Alfa. Records on/after a Nonaktif effective date (W1) are
// not shown as absence. "Semester ini" follows the Indonesian school
// calendar: ganjil starts 1 July, genap starts 1 January.
app.get('/api/student/attendance-history', async (c) => {
  try {
    const authenticatedUser = getAuthenticatedUser(c);
    if (!authenticatedUser || authenticatedUser.role !== 'student') {
      return c.json({ error: 'Fitur ini hanya tersedia untuk akun siswa.' }, 403);
    }
    const requestedStudentId = c.req.query('studentId');
    if (requestedStudentId !== undefined && Number(requestedStudentId) !== authenticatedUser.id) {
      return c.json({ error: 'Kamu hanya dapat melihat riwayat kehadiranmu sendiri.' }, 403);
    }
    const student = (await db.select().from(users).where(and(eq(users.id, authenticatedUser.id), eq(users.role, 'student'))).limit(1))[0];
    if (!student) return c.json({ error: 'Data siswa tidak ditemukan.' }, 404);
    const classRow = student.classId
      ? (await db.select().from(classes).where(eq(classes.id, student.classId)).limit(1))[0]
      : null;
    const homeroom = classRow?.homeroomTeacherId
      ? (await db.select({ name: users.name }).from(users).where(eq(users.id, classRow.homeroomTeacherId)).limit(1))[0]
      : null;
    const whatsappSetting = student.classId
      ? (await db.select().from(pageSettings).where(eq(pageSettings.key, `homeroom_whatsapp_number:${student.classId}`)).limit(1))[0]
      : null;
    const homeroomWhatsapp = normalizePhone(whatsappSetting?.value || null);

    const today = jakartaTodayString();
    const monthStart = `${today.slice(0, 7)}-01`;
    const monthNumber = Number(today.slice(5, 7));
    const semesterStart = monthNumber >= 7 ? `${today.slice(0, 4)}-07-01` : `${today.slice(0, 4)}-01-01`;

    const records = (await db.select().from(attendance).where(eq(attendance.userId, student.id)))
      .filter((record) => record.date <= today && studentActiveOn(student, record.date))
      .sort((first, second) => second.date.localeCompare(first.date));

    const summarize = (from: string) => {
      const daily = records.filter((record) => record.type === 'harian' && record.date >= from);
      const totals = { Hadir: 0, Sakit: 0, Izin: 0, Alfa: 0, total: daily.length };
      for (const record of daily) {
        if (record.status === 'Hadir' || record.status === 'Sakit' || record.status === 'Izin' || record.status === 'Alfa') totals[record.status]++;
      }
      return {
        from,
        totals,
        attendancePercent: totals.total ? Math.round((totals.Hadir / totals.total) * 100) : null,
        absences: daily
          .filter((record) => record.status === 'Sakit' || record.status === 'Izin' || record.status === 'Alfa')
          .map((record) => ({ date: record.date, status: record.status })),
        lastAlfaDate: daily.find((record) => record.status === 'Alfa')?.date || null,
      };
    };

    const worship = (['dhuha', 'dzuhur', 'jumat'] as const).map((type) => {
      const rows = records.filter((record) => record.type === type && record.date >= semesterStart);
      return {
        type,
        Sholat: rows.filter((record) => record.status === 'Sholat' || record.status === 'Berjamaah' || record.status === 'Munfarid').length,
        Berhalangan: rows.filter((record) => record.status === 'Berhalangan').length,
        Alfa: rows.filter((record) => record.status === 'Alfa').length,
        total: rows.length,
      };
    });

    return c.json({
      today,
      studentName: student.name,
      className: classRow?.name || 'Belum berkelas',
      homeroomName: homeroom?.name || null,
      homeroomWhatsapp: homeroomWhatsapp && homeroomWhatsapp !== 'invalid' ? homeroomWhatsapp : null,
      month: summarize(monthStart),
      semester: summarize(semesterStart),
      worship,
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});


// S2: beranda siswa "hari ini apa". Always resolved from the signed-in
// student account; an explicit studentId/classId that is not the caller's
// own is refused. Schedules/agenda/announcements are used as stored:
// agenda free-text dates only count as "today" when they can be pinned to
// today (ISO date, or "15 Des" day+month as in W4) — anything else stays
// in its original place (tab Jadwal) and is never invented as today's.
// P1 announcements respect audience + validity window; teaching announcements have no
// expiry field, so only the last 14 days are shown as still relevant.
// Worship stays separate from daily attendance.
app.get('/api/student/today', async (c) => {
  try {
    const authenticatedUser = getAuthenticatedUser(c);
    if (!authenticatedUser || authenticatedUser.role !== 'student') {
      return c.json({ error: 'Fitur ini hanya tersedia untuk akun siswa.' }, 403);
    }
    const requestedStudentId = c.req.query('studentId');
    if (requestedStudentId !== undefined && Number(requestedStudentId) !== authenticatedUser.id) {
      return c.json({ error: 'Kamu hanya dapat melihat berandamu sendiri.' }, 403);
    }
    const student = (await db.select().from(users).where(and(eq(users.id, authenticatedUser.id), eq(users.role, 'student'))).limit(1))[0];
    if (!student) return c.json({ error: 'Data siswa tidak ditemukan.' }, 404);
    const requestedClassId = c.req.query('classId');
    if (requestedClassId !== undefined && Number(requestedClassId) !== student.classId) {
      return c.json({ error: 'Kamu hanya dapat melihat data kelasmu sendiri.' }, 403);
    }
    const classRow = student.classId
      ? (await db.select().from(classes).where(eq(classes.id, student.classId)).limit(1))[0]
      : null;
    const homeroom = classRow?.homeroomTeacherId
      ? (await db.select({ name: users.name }).from(users).where(eq(users.id, classRow.homeroomTeacherId)).limit(1))[0]
      : null;
    const whatsappSetting = student.classId
      ? (await db.select().from(pageSettings).where(eq(pageSettings.key, `homeroom_whatsapp_number:${student.classId}`)).limit(1))[0]
      : null;
    const homeroomWhatsapp = normalizePhone(whatsappSetting?.value || null);

    const today = jakartaTodayString();
    const dayName = DAY_NAMES[new Date(`${today}T12:00:00Z`).getUTCDay()];
    const dateLabel = new Intl.DateTimeFormat('id-ID', { timeZone: JAKARTA_TIME_ZONE, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date());
    const timeParts = new Intl.DateTimeFormat('en-GB', { timeZone: JAKARTA_TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
    const nowMinutes = (Number(timeParts.find((part) => part.type === 'hour')?.value || '0') % 24) * 60
      + Number(timeParts.find((part) => part.type === 'minute')?.value || '0');
    const toMinutes = (value: string) => {
      const match = /^(\d{1,2}):(\d{2})$/.exec((value || '').trim());
      return match ? Number(match[1]) * 60 + Number(match[2]) : null;
    };

    const scheduleRows = student.classId
      ? (await db.select().from(schedules).where(and(eq(schedules.classId, student.classId), eq(schedules.day, dayName))))
        .sort((a, b) => a.timeStart.localeCompare(b.timeStart))
      : [];
    let nextMarked = false;
    const schedulesToday = scheduleRows.map((item) => {
      const start = toMinutes(item.timeStart);
      const end = toMinutes(item.timeEnd);
      let state: 'selesai' | 'berlangsung' | 'berikutnya' | 'nanti' = 'nanti';
      if (start !== null && end !== null && start <= nowMinutes && nowMinutes < end) state = 'berlangsung';
      else if (end !== null && nowMinutes >= end) state = 'selesai';
      else if (!nextMarked && start !== null && start > nowMinutes) { state = 'berikutnya'; nextMarked = true; }
      return { id: item.id.toString(), subject: item.subject, timeStart: item.timeStart, timeEnd: item.timeEnd, teacherName: item.teacherName || '', color: item.color, state };
    });

    // P1: only this class's agenda, and only announcements whose audience
    // is school-wide or this class within their validity window. Legacy
    // unassigned rows never reach the student home.
    const agendaRows = await db.select().from(agenda);
    const agendaToday = agendaForClassOn(agendaRows, student.classId, today);

    const globalAnnouncements = (await db.select().from(announcements))
      .filter((item) => announcementVisibleOn(item, student.classId, today))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id)
      .slice(0, 5)
      .map((item) => ({ id: `pengumuman-${item.id}`, source: (announcementAudience(item) === 'sekolah' ? 'sekolah' : 'kelas') as 'sekolah' | 'kelas', type: item.type, text: item.text, validUntil: item.validUntil, teacherName: null as string | null, subjectName: null as string | null }));
    const fourteenDaysAgo = Date.now() - 14 * 24 * 60 * 60 * 1000;
    const teachingRows = student.classId
      ? (await db.select().from(teachingAnnouncements).where(eq(teachingAnnouncements.classId, student.classId)))
        .filter((item) => item.createdAt.getTime() >= fourteenDaysAgo)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id)
        .slice(0, 5)
      : [];
    const teacherNames = new Map<number, string>();
    const subjectNames = new Map<number, string>();
    for (const item of teachingRows) {
      if (!teacherNames.has(item.teacherId)) {
        const row = (await db.select({ name: users.name }).from(users).where(eq(users.id, item.teacherId)).limit(1))[0];
        teacherNames.set(item.teacherId, row?.name || 'Guru Pengajar');
      }
      if (!subjectNames.has(item.subjectId)) {
        const row = (await db.select({ name: subjects.name }).from(subjects).where(eq(subjects.id, item.subjectId)).limit(1))[0];
        subjectNames.set(item.subjectId, row?.name || 'Mata Pelajaran');
      }
    }
    const classAnnouncements = teachingRows.map((item) => ({
      id: `kelas-${item.id}`, source: 'kelas' as const, type: item.type, text: item.text,
      validUntil: null as string | null,
      teacherName: teacherNames.get(item.teacherId) || 'Guru Pengajar',
      subjectName: subjectNames.get(item.subjectId) || 'Mata Pelajaran',
    }));

    const records = (await db.select().from(attendance).where(eq(attendance.userId, student.id)))
      .filter((record) => record.date <= today && studentActiveOn(student, record.date));
    const todayRecord = (type: string) => records.find((record) => record.date === today && record.type === type)?.status || null;
    const monthStart = `${today.slice(0, 7)}-01`;
    const monthDaily = records.filter((record) => record.type === 'harian' && record.date >= monthStart);
    const monthTotals = { Hadir: 0, Sakit: 0, Izin: 0, Alfa: 0, total: monthDaily.length };
    for (const record of monthDaily) {
      if (record.status === 'Hadir' || record.status === 'Sakit' || record.status === 'Izin' || record.status === 'Alfa') monthTotals[record.status]++;
    }

    return c.json({
      today, dayName, dateLabel,
      isWeekend: dayName === 'Minggu',
      studentName: student.name,
      className: classRow?.name || 'Belum berkelas',
      homeroomName: homeroom?.name || null,
      homeroomWhatsapp: homeroomWhatsapp && homeroomWhatsapp !== 'invalid' ? homeroomWhatsapp : null,
      schedulesToday,
      agendaToday,
      announcements: [...classAnnouncements, ...globalAnnouncements],
      todayStatus: {
        harian: todayRecord('harian'),
        worship: { dhuha: todayRecord('dhuha'), dzuhur: todayRecord('dzuhur'), jumat: student.gender === 'L' ? todayRecord('jumat') : null },
      },
      month: {
        from: monthStart, totals: monthTotals,
        attendancePercent: monthTotals.total ? Math.round((monthTotals.Hadir / monthTotals.total) * 100) : null,
      },
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

app.get('/api/teaching-attendance/summary', async (c) => {
  try {
    const month = c.req.query('month');
    const subject = c.req.query('subject');
    const classId = Number(c.req.query('classId'));
    const authenticatedUser = getAuthenticatedUser(c);
    if (!month || !subject || !Number.isInteger(classId)) return c.json({ error: 'Missing month, subject, or classId' }, 400);
    if (!authenticatedUser || !(await mayTeachSubject(authenticatedUser, classId, subject))) return c.json({ error: 'Anda tidak memiliki akses ke laporan ini.' }, 403);
    const allStudents = await db.select().from(users).where(and(eq(users.role, 'student'), eq(users.classId, classId)));
    // W1: keep students who were class members during this month (their
    // pre-effective history still shows), drop those who had already left.
    const studentsList = allStudents.filter((student) => studentActiveInMonth(student, month));
    const studentById = new Map(allStudents.map((student) => [student.id, student]));
    const studentIds = studentsList.map((student) => student.id);
    const records = (studentIds.length ? await db.select().from(attendance).where(and(
      eq(attendance.type, 'mapel'), eq(attendance.subject, subject), like(attendance.date, `${month}-%`), inArray(attendance.userId, studentIds),
    )) : []).filter((record) => studentActiveOn(studentById.get(record.userId)!, record.date));
    return c.json(studentsList.map((student) => {
      const studentRecords = records.filter((record) => record.userId === student.id);
      const totals = { Hadir: 0, Sakit: 0, Izin: 0, Alfa: 0 };
      studentRecords.forEach((record) => { if (record.status in totals) totals[record.status as keyof typeof totals]++; });
      const attendanceByDate = studentRecords.reduce<Record<string, string>>((byDate, record) => {
        byDate[record.date] = record.status;
        return byDate;
      }, {});
      return { studentId: student.id.toString(), name: student.name, gender: student.gender, attendanceByDate, ...totals };
    }));
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

// Get attendance summary for one month (?month=YYYY-MM, legacy array shape)
// or for a free range (?from=YYYY-MM-DD&to=YYYY-MM-DD, W3 object shape with
// per-student alfa pattern). W3 definitions:
// - "Hari tercatat" = a date in the range with at least one recorded
//   presensi harian row in the class. Days without any record (weekends,
//   holidays, days never filled in — the W2 "belum dicatat" state) count
//   neither as Hadir nor as Alfa and never enter any denominator.
// - Persen hadir per student = Hadir / that student's own recorded harian
//   days in the range (null when they have none).
// - Alpha berurutan terpanjang counts consecutive CLASS recorded days on
//   which the student was Alfa, while they were still a class member.
//   Weekends/holidays/unrecorded days are skipped and do not break the
//   run; a recorded day with another status — or with no row for this
//   student (partially marked day) — breaks it.
// - Pola hari counts Alfa per weekday Senin–Sabtu. Ibadah (dhuha/dzuhur/
//   jumat) keeps its own buckets and never enters the harian pattern.
app.get('/api/attendance/summary', async (c) => {
  try {
    const month = c.req.query('month'); // Expecting 'YYYY-MM'
    const fromParam = c.req.query('from');
    const toParam = c.req.query('to');
    const classId = Number(c.req.query('classId'));
    if (!Number.isInteger(classId)) {
      return c.json({ error: 'Missing classId' }, 400);
    }
    const rangeMode = Boolean(fromParam || toParam);
    let from = '';
    let to = '';
    if (rangeMode) {
      if (!isValidDateString(fromParam) || !isValidDateString(toParam)) {
        return c.json({ error: 'Rentang tanggal harus valid (YYYY-MM-DD).' }, 400);
      }
      from = fromParam;
      to = toParam;
      if (from > to) return c.json({ error: 'Tanggal awal rentang tidak boleh sesudah tanggal akhir.' }, 400);
      const spanDays = Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000) + 1;
      if (spanDays > 366) return c.json({ error: 'Rentang rekap maksimal 366 hari.' }, 400);
    } else {
      if (!month || !/^\d{4}-\d{2}$/.test(month)) {
        return c.json({ error: 'Missing month parameter' }, 400);
      }
      const [year, monthNumber] = month.split('-').map(Number);
      from = `${month}-01`;
      to = `${month}-${String(new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()).padStart(2, '0')}`;
    }

    // Fetch all students; W1 keeps those who were class members during
    // the period so pre-effective history still recaps, and drops those
    // who had already left before the period began.
    const allStudents = await db.select().from(users).where(and(eq(users.role, 'student'), eq(users.classId, classId)));
    const studentsList = rangeMode
      ? allStudents.filter((student) => studentActiveInRange(student, from, to))
      : allStudents.filter((student) => studentActiveInMonth(student, month!));
    const studentById = new Map(allStudents.map((student) => [student.id, student]));

    // Fetch attendance records in the period, counting only rows from
    // days the student was still a class member.
    const studentIds = studentsList.map((student) => student.id);
    const records = (studentIds.length ? await db.select().from(attendance).where(and(
      gte(attendance.date, from), lte(attendance.date, to), inArray(attendance.userId, studentIds),
    )) : []).filter((record) => studentActiveOn(studentById.get(record.userId)!, record.date));

    // Class recorded days: dates with at least one presensi harian row.
    const recordedDates = [...new Set(records.filter((r) => r.type === 'harian').map((r) => r.date))].sort();
    const monthsInRange: string[] = [];
    for (let cursor = from.slice(0, 7); cursor <= to.slice(0, 7);) {
      monthsInRange.push(cursor);
      const [y, m] = cursor.split('-').map(Number);
      const next = new Date(Date.UTC(y, m, 1));
      cursor = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}`;
    }
    const WEEKDAY_KEYS = ['Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'] as const;

    const summary = studentsList.map(s => {
      const studentRecords = records.filter(r => r.userId === s.id);

      const harian = { Hadir: 0, Sakit: 0, Izin: 0, Alfa: 0, total: 0 };
      const dhuha = { Berjamaah: 0, Munfarid: 0, Berhalangan: 0, Alfa: 0, total: 0 };
      const dzuhur = { Berjamaah: 0, Munfarid: 0, Berhalangan: 0, Alfa: 0, total: 0 };
      const jumat = { Berjamaah: 0, Munfarid: 0, Berhalangan: 0, Alfa: 0, total: 0 };

      studentRecords.forEach(r => {
        if (r.type === 'harian') {
          if (r.status === 'Hadir') harian.Hadir++;
          else if (r.status === 'Sakit') harian.Sakit++;
          else if (r.status === 'Izin') harian.Izin++;
          else if (r.status === 'Alfa') harian.Alfa++;
          harian.total++;
        } else if (r.type === 'dhuha') {
          if (r.status === 'Berjamaah' || r.status === 'Sholat') dhuha.Berjamaah++;
          else if (r.status === 'Munfarid') dhuha.Munfarid++;
          else if (r.status === 'Berhalangan') dhuha.Berhalangan++;
          else if (r.status === 'Alfa') dhuha.Alfa++;
          dhuha.total++;
        } else if (r.type === 'dzuhur') {
          if (r.status === 'Berjamaah' || r.status === 'Sholat') dzuhur.Berjamaah++;
          else if (r.status === 'Munfarid') dzuhur.Munfarid++;
          else if (r.status === 'Berhalangan') dzuhur.Berhalangan++;
          else if (r.status === 'Alfa') dzuhur.Alfa++;
          dzuhur.total++;
        } else if (r.type === 'jumat') {
          if (r.status === 'Berjamaah' || r.status === 'Sholat') jumat.Berjamaah++;
          else if (r.status === 'Munfarid') jumat.Munfarid++;
          else if (r.status === 'Berhalangan') jumat.Berhalangan++;
          else if (r.status === 'Alfa') jumat.Alfa++;
          jumat.total++;
        }
      });

      // W3 alfa pattern from presensi harian only, deduplicated per date.
      const harianByDate = new Map<string, string>();
      studentRecords.filter((r) => r.type === 'harian').forEach((r) => harianByDate.set(r.date, r.status));
      const alfaDates = [...harianByDate.entries()].filter(([, status]) => status === 'Alfa').map(([date]) => date).sort();
      let longestAlfaStreak = 0;
      let currentStreak = 0;
      recordedDates.forEach((date) => {
        if (!studentActiveOn(s, date)) { currentStreak = 0; return; }
        if (harianByDate.get(date) === 'Alfa') {
          currentStreak++;
          longestAlfaStreak = Math.max(longestAlfaStreak, currentStreak);
        } else {
          currentStreak = 0;
        }
      });
      const alfaByWeekday: Record<string, number> = Object.fromEntries(WEEKDAY_KEYS.map((day) => [day, 0]));
      alfaDates.forEach((date) => {
        const weekday = new Date(`${date}T12:00:00Z`).getUTCDay(); // 0 Minggu … 6 Sabtu
        if (weekday >= 1 && weekday <= 6) alfaByWeekday[WEEKDAY_KEYS[weekday - 1]]++;
      });
      const monthlyTrend = monthsInRange.map((trendMonth) => ({
        month: trendMonth,
        alfa: alfaDates.filter((date) => date.startsWith(`${trendMonth}-`)).length,
        recordedDays: [...harianByDate.keys()].filter((date) => date.startsWith(`${trendMonth}-`)).length,
      }));

      return {
        studentId: s.id.toString(),
        name: s.name,
        gender: s.gender,
        status: s.status,
        statusReason: s.statusReason,
        statusEffectiveDate: s.statusEffectiveDate,
        attendanceByDate: studentRecords.reduce<Record<string, Record<string, string>>>((byDate, record) => {
          byDate[record.date] ??= {};
          byDate[record.date][record.type] = record.status;
          return byDate;
        }, {}),
        harian,
        dhuha,
        dzuhur,
        jumat,
        polaAlfa: {
          recordedDays: harian.total,
          attendancePercent: harian.total > 0 ? Math.round((harian.Hadir / harian.total) * 1000) / 10 : null,
          alfaDates,
          lastAlfaDate: alfaDates.length ? alfaDates[alfaDates.length - 1] : null,
          longestAlfaStreak,
          alfaByWeekday,
          monthlyTrend,
        },
      };
    });

    if (!rangeMode) return c.json(summary);
    summary.sort((a, b) => b.harian.Alfa - a.harian.Alfa || a.name.localeCompare(b.name, 'id'));
    return c.json({
      from,
      to,
      recordedDays: recordedDates.length,
      recordedDates,
      totalStudents: allStudents.filter((student) => student.status === 'Aktif').length,
      students: summary,
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Get aggregated stats for dashboard (harian/mingguan/bulanan)
app.get('/api/attendance/stats', async (c) => {
  try {
    const classId = Number(c.req.query('classId'));
    if (!Number.isInteger(classId)) return c.json({ error: 'Missing classId' }, 400);
    const todayStr = new Date().toISOString().split('T')[0];
    
    // Get start of week (7 days ago)
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    const sevenDaysAgoStr = sevenDaysAgo.toISOString().split('T')[0];
    
    // Get start of month
    const currentMonthPrefix = todayStr.slice(0, 8); // e.g. '2026-07-'
    
    // Fetch all attendance records
    const classStudents = await db.select({ id: users.id, status: users.status, statusReason: users.statusReason, statusEffectiveDate: users.statusEffectiveDate }).from(users).where(and(eq(users.role, 'student'), eq(users.classId, classId)));
    const studentById = new Map(classStudents.map((student) => [student.id, student]));
    const studentIds = classStudents.map((student) => student.id);
    // W1: rows on/after a student's effective date never count.
    const allRecords = (studentIds.length ? await db.select().from(attendance).where(inArray(attendance.userId, studentIds)) : [])
      .filter((record) => studentActiveOn(studentById.get(record.userId)!, record.date));
    
    const createEmptyStats = () => ({
      harian: { Hadir: 0, Sakit: 0, Izin: 0, Alfa: 0, total: 0 },
      dhuha: { Berjamaah: 0, Munfarid: 0, Berhalangan: 0, Alfa: 0, total: 0 },
      dzuhur: { Berjamaah: 0, Munfarid: 0, Berhalangan: 0, Alfa: 0, total: 0 },
      jumat: { Berjamaah: 0, Munfarid: 0, Berhalangan: 0, Alfa: 0, total: 0 }
    });

    const daily = createEmptyStats();
    const weekly = createEmptyStats();
    const monthly = createEmptyStats();

    const processRecord = (r: any, target: any) => {
      const t = r.type as 'harian' | 'dhuha' | 'dzuhur' | 'jumat';
      if (!target[t]) return;
      
      const s = r.status;
      if (t === 'harian') {
        if (s === 'Hadir') target.harian.Hadir++;
        else if (s === 'Sakit') target.harian.Sakit++;
        else if (s === 'Izin') target.harian.Izin++;
        else if (s === 'Alfa') target.harian.Alfa++;
        target.harian.total++;
      } else {
        if (s === 'Berjamaah' || s === 'Sholat') target[t].Berjamaah++;
        else if (s === 'Munfarid') target[t].Munfarid++;
        else if (s === 'Berhalangan') target[t].Berhalangan++;
        else if (s === 'Alfa') target[t].Alfa++;
        target[t].total++;
      }
    };

    allRecords.forEach(r => {
      // Daily
      if (r.date === todayStr) {
        processRecord(r, daily);
      }
      // Weekly
      if (r.date >= sevenDaysAgoStr && r.date <= todayStr) {
        processRecord(r, weekly);
      }
      // Monthly
      if (r.date.startsWith(currentMonthPrefix)) {
        processRecord(r, monthly);
      }
    });
    
    return c.json({ daily, weekly, monthly });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Personal names in this recap are limited to the homeroom/admin view. It is
// intended as a concise monthly follow-up aid, not a public ranking.
app.get('/api/class-insights', async (c) => {
  try {
    const classId = Number(c.req.query('classId'));
    const month = c.req.query('month') || new Date().toISOString().slice(0, 7);
    const authenticatedUser = getAuthenticatedUser(c);
    if (!Number.isInteger(classId) || !/^\d{4}-\d{2}$/.test(month)) return c.json({ error: 'Kelas atau periode tidak valid.' }, 400);
    if (!authenticatedUser || !canManageClass(authenticatedUser) || !(await mayAccessClass(authenticatedUser, classId))) {
      return c.json({ error: 'Anda tidak memiliki akses ke ringkasan tindak lanjut kelas ini.' }, 403);
    }

    const allStudents = await db.select({ id: users.id, name: users.name, status: users.status, statusReason: users.statusReason, statusEffectiveDate: users.statusEffectiveDate }).from(users).where(and(eq(users.role, 'student'), eq(users.classId, classId)));
    const studentsList = allStudents.filter((student) => studentActiveInMonth(student, month));
    const studentById = new Map(allStudents.map((student) => [student.id, student]));
    const studentIds = studentsList.map((student) => student.id);
    const [rawAttendanceRecords, behaviorRows] = studentIds.length ? await Promise.all([
      db.select().from(attendance).where(and(like(attendance.date, `${month}-%`), inArray(attendance.userId, studentIds))),
      db.select().from(behaviorRecords).where(and(like(behaviorRecords.date, `${month}-%`), inArray(behaviorRecords.studentId, studentIds))),
    ]) : [[], []];

    const attendanceRecords = rawAttendanceRecords.filter((record) => studentActiveOn(studentById.get(record.userId)!, record.date));
    const metrics = studentsList.map((student) => {
      const records = attendanceRecords.filter((record) => record.userId === student.id);
      const daily = records.filter((record) => record.type === 'harian');
      const positivePoints = behaviorRows.filter((record) => record.studentId === student.id && record.type === 'positif').reduce((total, record) => total + record.points, 0);
      return {
        studentId: student.id.toString(), name: student.name,
        dailyAlfa: daily.filter((record) => record.status === 'Alfa').length,
        prayerAlfa: records.filter((record) => ['dhuha', 'dzuhur', 'jumat'].includes(record.type) && record.status === 'Alfa').length,
        dailyRecords: daily.length,
        attendanceRate: daily.length ? Math.round((daily.filter((record) => record.status === 'Hadir').length / daily.length) * 100) : 0,
        positivePoints,
      };
    });
    const highest = (items: typeof metrics, value: (item: (typeof metrics)[number]) => number, minimum = 1) => {
      const sorted = [...items].sort((first, second) => value(second) - value(first) || first.name.localeCompare(second.name, 'id'));
      return sorted.length && value(sorted[0]) >= minimum ? sorted[0] : null;
    };
    const mostDiligentCandidates = metrics.filter((item) => item.dailyRecords >= 10);

    return c.json({
      month,
      followUp: {
        dailyAlfa: highest(metrics, (item) => item.dailyAlfa),
        prayerAlfa: highest(metrics, (item) => item.prayerAlfa),
      },
      appreciation: {
        mostDiligent: highest(mostDiligentCandidates, (item) => item.attendanceRate),
        mostActive: highest(metrics, (item) => item.positivePoints),
      },
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

const CASE_CATEGORIES = ['akademik', 'presensi', 'sikap', 'sosial-emosional', 'kesehatan', 'keluarga-lingkungan', 'lainnya'] as const;
const CASE_PRIORITIES = ['rendah', 'sedang', 'tinggi', 'mendesak'] as const;
const CASE_STATUSES = ['terbuka', 'ditangani', 'selesai'] as const;
const CASE_VISIBILITIES = ['ringkasan', 'sensitif'] as const;

const LEARNING_OBSERVATION_CATEGORIES = ['pemahaman konsep', 'strategi pemecahan masalah', 'literasi soal', 'kemandirian', 'partisipasi', 'kolaborasi', 'lainnya'] as const;

const canManageLearningProfiles = (user: AuthUser) =>
  user.role !== 'student' && (canManageClass(user) || user.roles.includes('teacher') || user.roles.includes('counselor') || user.role === 'counselor');

async function getAccessibleLearningStudent(user: AuthUser, studentId: number) {
  const student = (await db.select({ id: users.id, name: users.name, identifier: users.identifier, classId: users.classId, status: users.status }).from(users).where(and(eq(users.id, studentId), eq(users.role, 'student'))).limit(1))[0];
  if (!student || !student.classId || !(await mayAccessClass(user, student.classId))) return null;
  const classItem = (await db.select({ id: classes.id, name: classes.name, academicYear: classes.academicYear }).from(classes).where(eq(classes.id, student.classId)).limit(1))[0];
  return { student, classItem };
}

function learningLevel(value: unknown) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 4 ? parsed : null;
}

async function serializeLearningProfile(item: typeof studentLearningProfiles.$inferSelect) {
  const updater = (await db.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, item.updatedBy)).limit(1))[0];
  return {
    id: item.id.toString(), studentId: item.studentId.toString(), subject: item.subject, topic: item.topic,
    conceptLevel: item.conceptLevel, reasoningLevel: item.reasoningLevel, literacyLevel: item.literacyLevel, independenceLevel: item.independenceLevel,
    strengths: item.strengths || '', supportNeeds: item.supportNeeds || '', updatedBy: updater ? { id: updater.id.toString(), name: updater.name } : null,
    createdAt: formatCaseDate(item.createdAt), updatedAt: formatCaseDate(item.updatedAt),
  };
}

function serializeLearningCheckpoint(item: typeof studentLearningCheckpoints.$inferSelect, recorderRows: Array<{ id: number; name: string }>) {
  const recorder = recorderRows.find((candidate) => candidate.id === item.recordedBy);
  return {
    id: item.id.toString(), studentId: item.studentId.toString(), classId: item.classId.toString(), subject: item.subject, topic: item.topic, date: item.date,
    recallLevel: item.recallLevel, reasoningLevel: item.reasoningLevel, transferLevel: item.transferLevel, reflection: item.reflection || '',
    recordedBy: recorder ? { id: recorder.id.toString(), name: recorder.name } : null, createdAt: formatCaseDate(item.createdAt),
  };
}

app.get('/api/student-learning-profiles/:studentId', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const studentId = Number(c.req.param('studentId'));
    if (!user || !canManageLearningProfiles(user) || !Number.isInteger(studentId) || studentId <= 0) return c.json({ error: 'Anda tidak memiliki akses ke profil belajar ini.' }, 403);
    const context = await getAccessibleLearningStudent(user, studentId);
    if (!context) return c.json({ error: 'Siswa tidak ditemukan atau tidak termasuk kelas yang dapat Anda akses.' }, 404);
    const [profileRows, observationRows, checkpointRows, recorderRows] = await Promise.all([
      db.select().from(studentLearningProfiles).where(eq(studentLearningProfiles.studentId, studentId)),
      db.select().from(studentLearningObservations).where(eq(studentLearningObservations.studentId, studentId)),
      db.select().from(studentLearningCheckpoints).where(eq(studentLearningCheckpoints.studentId, studentId)),
      db.select({ id: users.id, name: users.name }).from(users),
    ]);
    return c.json({
      student: { id: context.student.id.toString(), name: context.student.name, identifier: context.student.identifier, status: context.student.status, classId: context.student.classId?.toString() || '', className: context.classItem?.name || 'Kelas', academicYear: context.classItem?.academicYear || '' },
      profiles: await Promise.all(profileRows.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime()).map(serializeLearningProfile)),
      observations: observationRows.sort((a, b) => `${b.date}-${b.id}`.localeCompare(`${a.date}-${a.id}`)).map((item) => ({
        id: item.id.toString(), studentId: item.studentId.toString(), classId: item.classId.toString(), subject: item.subject, topic: item.topic, category: item.category, note: item.note, date: item.date,
        recordedBy: recorderRows.find((recorder) => recorder.id === item.recordedBy) ? { id: item.recordedBy.toString(), name: recorderRows.find((recorder) => recorder.id === item.recordedBy)!.name } : null,
        createdAt: formatCaseDate(item.createdAt),
      })),
      checkpoints: checkpointRows.sort((a, b) => `${b.date}-${b.id}`.localeCompare(`${a.date}-${a.id}`)).map((item) => serializeLearningCheckpoint(item, recorderRows)),
    });
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.put('/api/student-learning-profiles/:studentId', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const studentId = Number(c.req.param('studentId'));
    if (!user || !canManageLearningProfiles(user) || !Number.isInteger(studentId) || studentId <= 0) return c.json({ error: 'Anda tidak memiliki akses untuk mengubah profil belajar.' }, 403);
    const context = await getAccessibleLearningStudent(user, studentId);
    if (!context) return c.json({ error: 'Siswa tidak ditemukan atau tidak termasuk kelas yang dapat Anda akses.' }, 404);
    const body = await c.req.json().catch(() => ({}));
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
    const conceptLevel = learningLevel(body.conceptLevel);
    const reasoningLevel = learningLevel(body.reasoningLevel);
    const literacyLevel = learningLevel(body.literacyLevel);
    const independenceLevel = learningLevel(body.independenceLevel);
    const strengths = typeof body.strengths === 'string' ? body.strengths.trim() : '';
    const supportNeeds = typeof body.supportNeeds === 'string' ? body.supportNeeds.trim() : '';
    if (!subject || subject.length > 80 || !topic || topic.length > 120 || conceptLevel === null || reasoningLevel === null || literacyLevel === null || independenceLevel === null || strengths.length > 1000 || supportNeeds.length > 1000) return c.json({ error: 'Data profil belajar belum lengkap atau tidak valid.' }, 400);
    const existing = (await db.select().from(studentLearningProfiles).where(and(eq(studentLearningProfiles.studentId, studentId), eq(studentLearningProfiles.subject, subject), eq(studentLearningProfiles.topic, topic))).limit(1))[0];
    if (existing) {
      await db.update(studentLearningProfiles).set({ conceptLevel, reasoningLevel, literacyLevel, independenceLevel, strengths: strengths || null, supportNeeds: supportNeeds || null, updatedBy: user.id, updatedAt: new Date() }).where(eq(studentLearningProfiles.id, existing.id));
    } else {
      await db.insert(studentLearningProfiles).values({ studentId, subject, topic, conceptLevel, reasoningLevel, literacyLevel, independenceLevel, strengths: strengths || null, supportNeeds: supportNeeds || null, updatedBy: user.id });
    }
    const saved = (await db.select().from(studentLearningProfiles).where(and(eq(studentLearningProfiles.studentId, studentId), eq(studentLearningProfiles.subject, subject), eq(studentLearningProfiles.topic, topic))).limit(1))[0];
    return c.json(await serializeLearningProfile(saved));
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.post('/api/student-learning-profiles/:studentId/observations', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const studentId = Number(c.req.param('studentId'));
    if (!user || !canManageLearningProfiles(user) || !Number.isInteger(studentId) || studentId <= 0) return c.json({ error: 'Anda tidak memiliki akses untuk menambah observasi.' }, 403);
    const context = await getAccessibleLearningStudent(user, studentId);
    if (!context || !context.student.classId) return c.json({ error: 'Siswa tidak ditemukan atau tidak termasuk kelas yang dapat Anda akses.' }, 404);
    const body = await c.req.json().catch(() => ({}));
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
    const category = typeof body.category === 'string' ? body.category : '';
    const note = typeof body.note === 'string' ? body.note.trim() : '';
    const date = typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : jakartaDateString();
    if (!subject || subject.length > 80 || !topic || topic.length > 120 || !LEARNING_OBSERVATION_CATEGORIES.includes(category as typeof LEARNING_OBSERVATION_CATEGORIES[number]) || !note || note.length > 1000) return c.json({ error: 'Data observasi belum lengkap atau tidak valid.' }, 400);
    const inserted = await db.insert(studentLearningObservations).values({ studentId, classId: context.student.classId, subject, topic, category, note, date, recordedBy: user.id }).returning();
    return c.json({ id: inserted[0].id.toString(), studentId: studentId.toString(), classId: context.student.classId.toString(), subject, topic, category, note, date, recordedBy: { id: user.id.toString(), name: user.name }, createdAt: formatCaseDate(inserted[0].createdAt) }, 201);
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.post('/api/student-learning-profiles/:studentId/checkpoints', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const studentId = Number(c.req.param('studentId'));
    if (!user || !canManageLearningProfiles(user) || !Number.isInteger(studentId) || studentId <= 0) return c.json({ error: 'Anda tidak memiliki akses untuk menambah checkpoint.' }, 403);
    const context = await getAccessibleLearningStudent(user, studentId);
    if (!context || !context.student.classId) return c.json({ error: 'Siswa tidak ditemukan atau tidak termasuk kelas yang dapat Anda akses.' }, 404);
    const body = await c.req.json().catch(() => ({}));
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
    const date = typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : jakartaDateString();
    const recallLevel = learningLevel(body.recallLevel);
    const reasoningLevel = learningLevel(body.reasoningLevel);
    const transferLevel = learningLevel(body.transferLevel);
    const reflection = typeof body.reflection === 'string' ? body.reflection.trim() : '';
    if (!subject || subject.length > 80 || !topic || topic.length > 120 || recallLevel === null || reasoningLevel === null || transferLevel === null || reflection.length > 1000) return c.json({ error: 'Data checkpoint belum lengkap atau tidak valid.' }, 400);
    const inserted = await db.insert(studentLearningCheckpoints).values({ studentId, classId: context.student.classId, subject, topic, date, recallLevel, reasoningLevel, transferLevel, reflection: reflection || null, recordedBy: user.id }).returning();
    return c.json(serializeLearningCheckpoint(inserted[0], [{ id: user.id, name: user.name }]), 201);
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.delete('/api/student-learning-observations/:id', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const id = Number(c.req.param('id'));
    if (!user || !canManageLearningProfiles(user) || !Number.isInteger(id) || id <= 0) return c.json({ error: 'Anda tidak memiliki akses untuk menghapus observasi.' }, 403);
    const observation = (await db.select().from(studentLearningObservations).where(eq(studentLearningObservations.id, id)).limit(1))[0];
    if (!observation || !(await mayAccessClass(user, observation.classId))) return c.json({ error: 'Observasi tidak ditemukan.' }, 404);
    await db.delete(studentLearningObservations).where(eq(studentLearningObservations.id, id));
    return c.json({ success: true });
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.delete('/api/student-learning-checkpoints/:id', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const id = Number(c.req.param('id'));
    if (!user || !canManageLearningProfiles(user) || !Number.isInteger(id) || id <= 0) return c.json({ error: 'Anda tidak memiliki akses untuk menghapus checkpoint.' }, 403);
    const checkpoint = (await db.select().from(studentLearningCheckpoints).where(eq(studentLearningCheckpoints.id, id)).limit(1))[0];
    if (!checkpoint || !(await mayAccessClass(user, checkpoint.classId))) return c.json({ error: 'Checkpoint tidak ditemukan.' }, 404);
    await db.delete(studentLearningCheckpoints).where(eq(studentLearningCheckpoints.id, id));
    return c.json({ success: true });
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.get('/api/student-learning-summary', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const classId = Number(c.req.query('classId'));
    const subject = typeof c.req.query('subject') === 'string' ? c.req.query('subject')!.trim() : '';
    const topic = typeof c.req.query('topic') === 'string' ? c.req.query('topic')!.trim() : '';
    if (!user || !canManageLearningProfiles(user) || !Number.isInteger(classId) || classId <= 0) return c.json({ error: 'Kelas atau akses profil belajar tidak valid.' }, 400);
    if (!(await mayAccessClass(user, classId))) return c.json({ error: 'Anda tidak memiliki akses ke kelas ini.' }, 403);
    const [classItem, studentRows] = await Promise.all([
      db.select({ id: classes.id, name: classes.name, academicYear: classes.academicYear }).from(classes).where(eq(classes.id, classId)).limit(1),
      db.select({ id: users.id, name: users.name, identifier: users.identifier, status: users.status }).from(users).where(and(eq(users.role, 'student'), eq(users.classId, classId), eq(users.status, 'Aktif'))).orderBy(users.name),
    ]);
    if (!classItem[0]) return c.json({ error: 'Kelas tidak ditemukan.' }, 404);
    const studentIds = studentRows.map((student) => student.id);
    const [profileRows, checkpointRows] = studentIds.length ? await Promise.all([
      db.select().from(studentLearningProfiles).where(inArray(studentLearningProfiles.studentId, studentIds)),
      db.select().from(studentLearningCheckpoints).where(inArray(studentLearningCheckpoints.studentId, studentIds)),
    ]) : [[], []];
    const profileMatches = (studentId: number) => profileRows.filter((item) => item.studentId === studentId && (!subject || item.subject === subject) && (!topic || item.topic === topic)).sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    const checkpointMatches = (studentId: number) => checkpointRows.filter((item) => item.studentId === studentId && (!subject || item.subject === subject) && (!topic || item.topic === topic)).sort((a, b) => `${b.date}-${b.id}`.localeCompare(`${a.date}-${a.id}`));
    return c.json({
      class: { id: classItem[0].id.toString(), name: classItem[0].name, academicYear: classItem[0].academicYear }, subject, topic,
      students: studentRows.map((student) => {
        const profile = profileMatches(student.id)[0];
        const checkpoint = checkpointMatches(student.id)[0];
        return {
          id: student.id.toString(), name: student.name, identifier: student.identifier, status: student.status,
          profile: profile ? { id: profile.id.toString(), subject: profile.subject, topic: profile.topic, conceptLevel: profile.conceptLevel, reasoningLevel: profile.reasoningLevel, literacyLevel: profile.literacyLevel, independenceLevel: profile.independenceLevel, updatedAt: formatCaseDate(profile.updatedAt) } : null,
          checkpoint: checkpoint ? serializeLearningCheckpoint(checkpoint, []) : null,
        };
      }),
    });
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

const LEARNING_INTERVENTION_STATUSES = ['rencana', 'berjalan', 'selesai'] as const;

function serializeLearningInterventionEvaluation(item: typeof studentLearningInterventionEvaluations.$inferSelect, studentRows: Array<{ id: number; name: string; identifier: string }>) {
  const student = studentRows.find((candidate) => candidate.id === item.studentId);
  const baselineAverage = (item.baselineConceptLevel + item.baselineReasoningLevel + item.baselineLiteracyLevel + item.baselineIndependenceLevel) / 4;
  const finalAverage = (item.finalConceptLevel + item.finalReasoningLevel + item.finalLiteracyLevel + item.finalIndependenceLevel) / 4;
  const delta = Math.round((finalAverage - baselineAverage) * 10) / 10;
  return {
    id: item.id.toString(), studentId: item.studentId.toString(), studentName: student?.name || 'Siswa', identifier: student?.identifier || '', date: item.date,
    baseline: { conceptLevel: item.baselineConceptLevel, reasoningLevel: item.baselineReasoningLevel, literacyLevel: item.baselineLiteracyLevel, independenceLevel: item.baselineIndependenceLevel },
    final: { conceptLevel: item.finalConceptLevel, reasoningLevel: item.finalReasoningLevel, literacyLevel: item.finalLiteracyLevel, independenceLevel: item.finalIndependenceLevel },
    averageDelta: delta, outcome: delta > 0 ? 'meningkat' : delta < 0 ? 'menurun' : 'stabil', note: item.note || '', recordedBy: item.recordedBy.toString(), createdAt: formatCaseDate(item.createdAt),
  };
}

async function serializeLearningIntervention(item: typeof studentLearningInterventions.$inferSelect, memberRows: Array<typeof studentLearningInterventionMembers.$inferSelect>, studentRows: Array<{ id: number; name: string; identifier: string }>, creatorRows: Array<{ id: number; name: string }>, evaluationRows: Array<typeof studentLearningInterventionEvaluations.$inferSelect> = []) {
  const creator = creatorRows.find((candidate) => candidate.id === item.createdBy);
  return {
    id: item.id.toString(), classId: item.classId.toString(), subject: item.subject, topic: item.topic, title: item.title, goal: item.goal, strategy: item.strategy,
    scheduledDate: item.scheduledDate, status: item.status, createdBy: creator ? { id: creator.id.toString(), name: creator.name } : null,
    createdAt: formatCaseDate(item.createdAt), updatedAt: formatCaseDate(item.updatedAt),
    members: memberRows.filter((member) => member.interventionId === item.id).map((member) => {
      const student = studentRows.find((candidate) => candidate.id === member.studentId);
      return { id: member.studentId.toString(), name: student?.name || 'Siswa', identifier: student?.identifier || '' };
    }),
    evaluations: evaluationRows.filter((evaluation) => evaluation.interventionId === item.id).map((evaluation) => serializeLearningInterventionEvaluation(evaluation, studentRows)),
  };
}

app.get('/api/student-learning-interventions', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const classId = Number(c.req.query('classId'));
    const subject = typeof c.req.query('subject') === 'string' ? c.req.query('subject')!.trim() : '';
    const topic = typeof c.req.query('topic') === 'string' ? c.req.query('topic')!.trim() : '';
    if (!user || !canManageLearningProfiles(user) || !Number.isInteger(classId) || classId <= 0) return c.json({ error: 'Kelas atau akses intervensi tidak valid.' }, 400);
    if (!(await mayAccessClass(user, classId))) return c.json({ error: 'Anda tidak memiliki akses ke kelas ini.' }, 403);
    const interventions = (await db.select().from(studentLearningInterventions).where(and(eq(studentLearningInterventions.classId, classId), ...(subject ? [eq(studentLearningInterventions.subject, subject)] : []), ...(topic ? [eq(studentLearningInterventions.topic, topic)] : [])))).sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    const memberRows = interventions.length ? await db.select().from(studentLearningInterventionMembers).where(inArray(studentLearningInterventionMembers.interventionId, interventions.map((item) => item.id))) : [];
    const evaluationRows = interventions.length ? await db.select().from(studentLearningInterventionEvaluations).where(inArray(studentLearningInterventionEvaluations.interventionId, interventions.map((item) => item.id))) : [];
    const studentRows = await db.select({ id: users.id, name: users.name, identifier: users.identifier }).from(users).where(and(eq(users.role, 'student'), eq(users.classId, classId)));
    const creatorRows = await db.select({ id: users.id, name: users.name }).from(users);
    return c.json(await Promise.all(interventions.map((item) => serializeLearningIntervention(item, memberRows, studentRows, creatorRows, evaluationRows))));
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.post('/api/student-learning-interventions', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    if (!user || !canManageLearningProfiles(user)) return c.json({ error: 'Anda tidak memiliki akses membuat kelompok intervensi.' }, 403);
    const body = await c.req.json().catch(() => ({}));
    const classId = Number(body.classId);
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const goal = typeof body.goal === 'string' ? body.goal.trim() : '';
    const strategy = typeof body.strategy === 'string' ? body.strategy.trim() : '';
    const scheduledDate = typeof body.scheduledDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.scheduledDate) ? body.scheduledDate : null;
    const status = typeof body.status === 'string' ? body.status : 'rencana';
    const parsedStudentIds = Array.isArray(body.studentIds) ? body.studentIds.map((item: unknown) => Number(item)).filter((item: number): item is number => Number.isInteger(item) && item > 0) : [];
    const studentIds: number[] = [...new Set<number>(parsedStudentIds)];
    if (!Number.isInteger(classId) || classId <= 0 || !(await mayAccessClass(user, classId))) return c.json({ error: 'Kelas tidak valid atau tidak dapat diakses.' }, 403);
    if (!subject || subject.length > 80 || !topic || topic.length > 120 || !title || title.length > 160 || !goal || goal.length > 1000 || !strategy || strategy.length > 1000 || !LEARNING_INTERVENTION_STATUSES.includes(status as typeof LEARNING_INTERVENTION_STATUSES[number]) || !studentIds.length) return c.json({ error: 'Data kelompok intervensi belum lengkap atau tidak valid.' }, 400);
    const validStudents = await db.select({ id: users.id, name: users.name, identifier: users.identifier }).from(users).where(and(eq(users.role, 'student'), eq(users.classId, classId), inArray(users.id, studentIds)));
    if (validStudents.length !== studentIds.length) return c.json({ error: 'Semua anggota kelompok harus berasal dari kelas yang dipilih.' }, 400);
    const inserted = await db.insert(studentLearningInterventions).values({ classId, subject, topic, title, goal, strategy, scheduledDate, status, createdBy: user.id }).returning();
    await db.insert(studentLearningInterventionMembers).values(studentIds.map((studentId) => ({ interventionId: inserted[0].id, studentId })));
    const creatorRows = [{ id: user.id, name: user.name }];
    return c.json(await serializeLearningIntervention(inserted[0], studentIds.map((studentId) => ({ id: 0, interventionId: inserted[0].id, studentId, createdAt: new Date() })), validStudents, creatorRows, []), 201);
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.patch('/api/student-learning-interventions/:id', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const id = Number(c.req.param('id'));
    if (!user || !canManageLearningProfiles(user) || !Number.isInteger(id) || id <= 0) return c.json({ error: 'Anda tidak memiliki akses mengubah intervensi.' }, 403);
    const intervention = (await db.select().from(studentLearningInterventions).where(eq(studentLearningInterventions.id, id)).limit(1))[0];
    if (!intervention || !(await mayAccessClass(user, intervention.classId))) return c.json({ error: 'Kelompok intervensi tidak ditemukan.' }, 404);
    const body = await c.req.json().catch(() => ({}));
    const status = typeof body.status === 'string' ? body.status : '';
    if (!LEARNING_INTERVENTION_STATUSES.includes(status as typeof LEARNING_INTERVENTION_STATUSES[number])) return c.json({ error: 'Status intervensi tidak valid.' }, 400);
    await db.update(studentLearningInterventions).set({ status, updatedAt: new Date() }).where(eq(studentLearningInterventions.id, id));
    return c.json({ success: true });
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.delete('/api/student-learning-interventions/:id', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const id = Number(c.req.param('id'));
    if (!user || !canManageLearningProfiles(user) || !Number.isInteger(id) || id <= 0) return c.json({ error: 'Anda tidak memiliki akses menghapus intervensi.' }, 403);
    const intervention = (await db.select().from(studentLearningInterventions).where(eq(studentLearningInterventions.id, id)).limit(1))[0];
    if (!intervention || !(await mayAccessClass(user, intervention.classId))) return c.json({ error: 'Kelompok intervensi tidak ditemukan.' }, 404);
    await db.delete(studentLearningInterventionEvaluations).where(eq(studentLearningInterventionEvaluations.interventionId, id));
    await db.delete(studentLearningInterventionMembers).where(eq(studentLearningInterventionMembers.interventionId, id));
    await db.delete(studentLearningInterventions).where(eq(studentLearningInterventions.id, id));
    return c.json({ success: true });
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.post('/api/student-learning-interventions/:id/evaluations', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const interventionId = Number(c.req.param('id'));
    if (!user || !canManageLearningProfiles(user) || !Number.isInteger(interventionId) || interventionId <= 0) return c.json({ error: 'Anda tidak memiliki akses menilai intervensi.' }, 403);
    const intervention = (await db.select().from(studentLearningInterventions).where(eq(studentLearningInterventions.id, interventionId)).limit(1))[0];
    if (!intervention || !(await mayAccessClass(user, intervention.classId))) return c.json({ error: 'Kelompok intervensi tidak ditemukan.' }, 404);
    const body = await c.req.json().catch(() => ({}));
    const studentId = Number(body.studentId);
    const date = typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : jakartaDateString();
    const levels = ['baselineConceptLevel', 'baselineReasoningLevel', 'baselineLiteracyLevel', 'baselineIndependenceLevel', 'finalConceptLevel', 'finalReasoningLevel', 'finalLiteracyLevel', 'finalIndependenceLevel'].map((field) => learningLevel(body[field]));
    const note = typeof body.note === 'string' ? body.note.trim() : '';
    const member = (await db.select().from(studentLearningInterventionMembers).where(and(eq(studentLearningInterventionMembers.interventionId, interventionId), eq(studentLearningInterventionMembers.studentId, studentId))).limit(1))[0];
    if (!member || levels.some((level) => level === null) || note.length > 1000) return c.json({ error: 'Data evaluasi belum lengkap atau siswa bukan anggota kelompok.' }, 400);
    const values = { interventionId, studentId, date, baselineConceptLevel: levels[0]!, baselineReasoningLevel: levels[1]!, baselineLiteracyLevel: levels[2]!, baselineIndependenceLevel: levels[3]!, finalConceptLevel: levels[4]!, finalReasoningLevel: levels[5]!, finalLiteracyLevel: levels[6]!, finalIndependenceLevel: levels[7]!, note: note || null, recordedBy: user.id };
    const existing = (await db.select().from(studentLearningInterventionEvaluations).where(and(eq(studentLearningInterventionEvaluations.interventionId, interventionId), eq(studentLearningInterventionEvaluations.studentId, studentId))).limit(1))[0];
    const saved = existing
      ? (await db.update(studentLearningInterventionEvaluations).set(values).where(eq(studentLearningInterventionEvaluations.id, existing.id)).returning())[0]
      : (await db.insert(studentLearningInterventionEvaluations).values(values).returning())[0];
    const studentRows = await db.select({ id: users.id, name: users.name, identifier: users.identifier }).from(users).where(eq(users.id, studentId));
    return c.json({ evaluation: serializeLearningInterventionEvaluation(saved, studentRows) }, existing ? 200 : 201);
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.get('/api/student-learning-intervention-reminders', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    if (!user || !canManageLearningProfiles(user)) return c.json({ error: 'Anda tidak memiliki akses ke pengingat intervensi.' }, 403);
    const classIds = await accessibleClassIds(user);
    const allInterventions = await db.select().from(studentLearningInterventions).where(classIds === null ? undefined : classIds.length ? inArray(studentLearningInterventions.classId, classIds) : eq(studentLearningInterventions.classId, -1));
    const today = jakartaDateString();
    const reminders = allInterventions.filter((item) => item.status !== 'selesai' && item.scheduledDate && item.scheduledDate <= today).map((item) => ({
      id: item.id.toString(), interventionId: item.id.toString(), classId: item.classId.toString(), title: item.title, subject: item.subject, topic: item.topic, scheduledDate: item.scheduledDate!, status: item.status,
      overdue: item.scheduledDate! < today, message: item.scheduledDate! < today ? 'Rencana intervensi melewati tanggal.' : 'Rencana intervensi perlu ditindaklanjuti hari ini.',
    })).sort((a, b) => a.scheduledDate.localeCompare(b.scheduledDate));
    return c.json({ generatedAt: new Date().toISOString(), reminders });
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

const canViewSensitiveCase = (user: AuthUser, item: { visibility: string; ownerId: number }) =>
  user.roles.includes('admin') || user.roles.includes('counselor') || user.role === 'counselor' || item.ownerId === user.id;

const formatCaseDate = (value: Date | null | undefined) => value instanceof Date ? value.toISOString() : value || null;

async function serializeStudentCase(item: typeof studentCases.$inferSelect) {
  const [student, classItem, owner, creator] = await Promise.all([
    db.select({ id: users.id, name: users.name, identifier: users.identifier }).from(users).where(eq(users.id, item.studentId)).limit(1),
    db.select({ id: classes.id, name: classes.name, academicYear: classes.academicYear }).from(classes).where(eq(classes.id, item.classId)).limit(1),
    db.select({ id: users.id, name: users.name, role: users.role }).from(users).where(eq(users.id, item.ownerId)).limit(1),
    db.select({ id: users.id, name: users.name, role: users.role }).from(users).where(eq(users.id, item.createdBy)).limit(1),
  ]);
  return {
    id: item.id.toString(), studentId: item.studentId.toString(), classId: item.classId.toString(),
    title: item.title, category: item.category, priority: item.priority, status: item.status,
    summary: item.summary, visibility: item.visibility, ownerId: item.ownerId.toString(),
    dueDate: item.dueDate, closedAt: formatCaseDate(item.closedAt), createdAt: formatCaseDate(item.createdAt), updatedAt: formatCaseDate(item.updatedAt),
    student: student[0] ? { id: student[0].id.toString(), name: student[0].name, identifier: student[0].identifier } : null,
    class: classItem[0] ? { id: classItem[0].id.toString(), name: classItem[0].name, academicYear: classItem[0].academicYear } : null,
    owner: owner[0] ? { id: owner[0].id.toString(), name: owner[0].name, role: owner[0].role } : null,
    createdBy: creator[0] ? { id: creator[0].id.toString(), name: creator[0].name, role: creator[0].role } : null,
  };
}

app.get('/api/student-cases', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    if (!user || !canManageStudentCases(user)) return c.json({ error: 'Anda tidak memiliki akses ke pemantauan siswa.' }, 403);
    const requestedClassId = c.req.query('classId');
    const status = c.req.query('status');
    const priority = c.req.query('priority');
    const accessibleIds = await accessibleClassIds(user);
    const requestedId = requestedClassId ? Number(requestedClassId) : null;
    if (requestedId !== null && (!Number.isInteger(requestedId) || !(await mayAccessClass(user, requestedId)))) return c.json({ error: 'Anda tidak memiliki akses ke kelas ini.' }, 403);
    const rows = await db.select().from(studentCases);
    const visible = rows.filter((item) =>
      (requestedId === null || item.classId === requestedId) &&
      (accessibleIds === null || accessibleIds.includes(item.classId)) &&
      (!status || item.status === status) &&
      (!priority || item.priority === priority) &&
      (item.visibility !== 'sensitif' || canViewSensitiveCase(user, item))
    );
    const serialized = await Promise.all(visible.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime()).map(serializeStudentCase));
    return c.json(serialized);
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.get('/api/student-cases/:id', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const id = Number(c.req.param('id'));
    if (!user || !canManageStudentCases(user) || !Number.isInteger(id)) return c.json({ error: 'Anda tidak memiliki akses ke kasus ini.' }, 403);
    const item = (await db.select().from(studentCases).where(eq(studentCases.id, id)).limit(1))[0];
    if (!item || !(await mayAccessClass(user, item.classId)) || (item.visibility === 'sensitif' && !canViewSensitiveCase(user, item))) return c.json({ error: 'Kasus tidak ditemukan.' }, 404);
    const updates = await db.select().from(caseUpdates).where(eq(caseUpdates.caseId, id));
    const visibleUpdates = updates
      .filter((update) => update.visibility !== 'sensitif' || canViewSensitiveCase(user, item))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const authors = await db.select({ id: users.id, name: users.name, role: users.role }).from(users);
    return c.json({
      ...(await serializeStudentCase(item)),
      updates: visibleUpdates.map((update) => ({
        id: update.id.toString(), note: update.note, visibility: update.visibility,
        nextFollowUpDate: update.nextFollowUpDate, createdAt: formatCaseDate(update.createdAt),
        author: authors.find((author) => author.id === update.authorId) ? {
          id: update.authorId.toString(), name: authors.find((author) => author.id === update.authorId)!.name,
        } : null,
      })),
    });
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.post('/api/student-cases', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    if (!user || !canManageStudentCases(user)) return c.json({ error: 'Anda tidak memiliki akses ke pemantauan siswa.' }, 403);
    const body = await c.req.json();
    const studentId = Number(body.studentId);
    const classId = Number(body.classId);
    const ownerId = body.ownerId ? Number(body.ownerId) : user.id;
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
    const category = typeof body.category === 'string' ? body.category : '';
    const priority = typeof body.priority === 'string' ? body.priority : 'sedang';
    const visibility = typeof body.visibility === 'string' ? body.visibility : 'ringkasan';
    const dueDate = typeof body.dueDate === 'string' && body.dueDate ? body.dueDate : null;
    if (!Number.isInteger(studentId) || !Number.isInteger(classId) || !Number.isInteger(ownerId) || !title || !summary || !CASE_CATEGORIES.includes(category as typeof CASE_CATEGORIES[number]) || !CASE_PRIORITIES.includes(priority as typeof CASE_PRIORITIES[number]) || !CASE_VISIBILITIES.includes(visibility as typeof CASE_VISIBILITIES[number]) || (dueDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(dueDate))) return c.json({ error: 'Data kasus belum lengkap atau tidak valid.' }, 400);
    if (!(await mayAccessClass(user, classId))) return c.json({ error: 'Anda tidak memiliki akses ke kelas ini.' }, 403);
    const student = (await db.select({ id: users.id, classId: users.classId }).from(users).where(and(eq(users.id, studentId), eq(users.role, 'student'), eq(users.status, 'Aktif'))).limit(1))[0];
    if (!student || student.classId !== classId) return c.json({ error: 'Siswa tidak sesuai dengan kelas yang dipilih.' }, 400);
    const owner = (await db.select({ id: users.id, role: users.role }).from(users).where(eq(users.id, ownerId)).limit(1))[0];
    if (!owner || owner.role === 'student') return c.json({ error: 'Penanggung jawab tidak valid.' }, 400);
    const inserted = await db.insert(studentCases).values({ studentId, classId, title, category, priority: priority as typeof CASE_PRIORITIES[number], status: 'terbuka', summary, visibility: visibility as typeof CASE_VISIBILITIES[number], ownerId, dueDate, createdBy: user.id, updatedAt: new Date() }).returning();
    return c.json(await serializeStudentCase(inserted[0]), 201);
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.patch('/api/student-cases/:id', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const id = Number(c.req.param('id'));
    if (!user || !canManageStudentCases(user) || !Number.isInteger(id)) return c.json({ error: 'Anda tidak memiliki akses ke kasus ini.' }, 403);
    const current = (await db.select().from(studentCases).where(eq(studentCases.id, id)).limit(1))[0];
    if (!current || !(await mayAccessClass(user, current.classId))) return c.json({ error: 'Kasus tidak ditemukan.' }, 404);
    const body = await c.req.json();
    const updates: Partial<typeof studentCases.$inferInsert> = { updatedAt: new Date() };
    if (typeof body.status === 'string' && CASE_STATUSES.includes(body.status as typeof CASE_STATUSES[number])) { updates.status = body.status as typeof CASE_STATUSES[number]; updates.closedAt = body.status === 'selesai' ? new Date() : null; }
    if (typeof body.priority === 'string' && CASE_PRIORITIES.includes(body.priority as typeof CASE_PRIORITIES[number])) updates.priority = body.priority as typeof CASE_PRIORITIES[number];
    if (typeof body.visibility === 'string' && CASE_VISIBILITIES.includes(body.visibility as typeof CASE_VISIBILITIES[number])) updates.visibility = body.visibility as typeof CASE_VISIBILITIES[number];
    if (typeof body.dueDate === 'string' || body.dueDate === null) updates.dueDate = body.dueDate || null;
    if (body.ownerId !== undefined) {
      const ownerId = Number(body.ownerId);
      const owner = (await db.select({ id: users.id, role: users.role }).from(users).where(eq(users.id, ownerId)).limit(1))[0];
      if (!owner || owner.role === 'student') return c.json({ error: 'Penanggung jawab tidak valid.' }, 400);
      updates.ownerId = ownerId;
    }
    const updated = (await db.update(studentCases).set(updates).where(eq(studentCases.id, id)).returning())[0];
    return c.json(await serializeStudentCase(updated));
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.post('/api/student-cases/:id/updates', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const id = Number(c.req.param('id'));
    if (!user || !canManageStudentCases(user) || !Number.isInteger(id)) return c.json({ error: 'Anda tidak memiliki akses ke kasus ini.' }, 403);
    const item = (await db.select().from(studentCases).where(eq(studentCases.id, id)).limit(1))[0];
    if (!item || !(await mayAccessClass(user, item.classId))) return c.json({ error: 'Kasus tidak ditemukan.' }, 404);
    const body = await c.req.json();
    const note = typeof body.note === 'string' ? body.note.trim() : '';
    const visibility = body.visibility === 'sensitif' ? 'sensitif' : 'ringkasan';
    const nextFollowUpDate = typeof body.nextFollowUpDate === 'string' && body.nextFollowUpDate ? body.nextFollowUpDate : null;
    if (!note || note.length > 5000 || (nextFollowUpDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(nextFollowUpDate))) return c.json({ error: 'Catatan tindak lanjut tidak valid.' }, 400);
    const inserted = await db.insert(caseUpdates).values({ caseId: id, authorId: user.id, note, visibility, nextFollowUpDate }).returning();
    await db.update(studentCases).set({ updatedAt: new Date(), dueDate: nextFollowUpDate || item.dueDate }).where(eq(studentCases.id, id));
    return c.json({ id: inserted[0].id.toString(), success: true }, 201);
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.get('/api/student-case-warnings', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    if (!user || !canManageStudentCases(user)) return c.json({ error: 'Anda tidak memiliki akses ke pemantauan siswa.' }, 403);
    const requestedClassId = c.req.query('classId');
    const classId = requestedClassId ? Number(requestedClassId) : null;
    const accessibleIds = await accessibleClassIds(user);
    if (classId !== null && (!Number.isInteger(classId) || !(await mayAccessClass(user, classId)))) return c.json({ error: 'Anda tidak memiliki akses ke kelas ini.' }, 403);
    const today = jakartaDateString();
    const students = await db.select().from(users).where(eq(users.role, 'student'));
    const scopedStudents = students.filter((student) => (classId === null || student.classId === classId) && student.classId !== null && (accessibleIds === null || accessibleIds.includes(student.classId)));
    const studentIds = scopedStudents.map((student) => student.id);
    if (!studentIds.length) return c.json([]);
    const month = today.slice(0, 7);
    const [attendanceRows, gradeRows, behaviorRows, contactRows] = await Promise.all([
      db.select().from(attendance).where(and(eq(attendance.type, 'harian'), inArray(attendance.userId, studentIds))),
      db.select().from(grades).where(inArray(grades.userId, studentIds)),
      db.select().from(behaviorRecords).where(and(like(behaviorRecords.date, `${month}-%`), inArray(behaviorRecords.studentId, studentIds))),
      db.select().from(studentContactNotes).where(inArray(studentContactNotes.studentId, studentIds)),
    ]);
    const warnings: Array<{ id: string; studentId: string; studentName: string; classId: string; kind: string; priority: string; reason: string; value: number }> = [];
    // W4: Alfa warnings follow the SOP ladder (same queue as Hari Ini
    // wali), replacing the old ">=3 Alfa this month" threshold. The dead
    // assignment bank is no longer read for warnings (its retirement is
    // X1); grade/behaviour warnings keep their existing thresholds.
    const byClass = new Map<number, typeof scopedStudents>();
    for (const student of scopedStudents) {
      const list = byClass.get(student.classId!) || [];
      list.push(student);
      byClass.set(student.classId!, list);
    }
    for (const [queueClassId, classStudents] of byClass) {
      const ids = new Set(classStudents.map((student) => student.id));
      const { queue } = buildAlphaQueue(
        classStudents,
        attendanceRows.filter((row) => ids.has(row.userId)),
        contactRows.filter((note) => ids.has(note.studentId)),
        today,
      );
      for (const item of queue) {
        warnings.push({
          id: `alfa-sop-${item.studentId}`, studentId: item.studentId, studentName: item.studentName,
          classId: String(queueClassId), kind: 'presensi',
          priority: item.stage >= 2 ? 'tinggi' : 'sedang',
          reason: `${item.stageLabel}: ${item.reason}`, value: item.alfaLast14,
        });
      }
    }
    for (const student of scopedStudents) {
      if (!studentActiveOn(student, today)) continue;
      const studentGrades = gradeRows.filter((grade) => grade.userId === student.id);
      const averageGrade = studentGrades.length ? Math.round(studentGrades.reduce((total, grade) => total + grade.score, 0) / studentGrades.length) : 100;
      const negativeBehavior = behaviorRows.filter((record) => record.studentId === student.id && record.type === 'negatif').length;
      if (studentGrades.length >= 2 && averageGrade < 75) warnings.push({ id: `grade-${student.id}`, studentId: student.id.toString(), studentName: student.name, classId: student.classId!.toString(), kind: 'akademik', priority: 'sedang', reason: `Nilai rata-rata ${averageGrade} dari ${studentGrades.length} penilaian.`, value: averageGrade });
      if (negativeBehavior >= 3) warnings.push({ id: `behavior-${student.id}`, studentId: student.id.toString(), studentName: student.name, classId: student.classId!.toString(), kind: 'sikap', priority: 'sedang', reason: `${negativeBehavior} catatan perilaku negatif bulan berjalan.`, value: negativeBehavior });
    }
    return c.json(warnings);
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

// --- W4: Hari Ini wali + antrean hubungi -----------------------------------
// One screen answering: who is absent today, who needs contacting (SOP
// ladder), and which follow-ups fall due. Read-only; contact notes are
// written through the endpoint below. Case summaries are never included
// here — only title/student/due date, honouring existing visibility.
app.get('/api/homeroom/today', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    if (!user || !canManageStudentCases(user)) return c.json({ error: 'Anda tidak memiliki akses ke Hari Ini wali kelas.' }, 403);
    const classId = Number(c.req.query('classId'));
    if (!Number.isInteger(classId) || classId <= 0) return c.json({ error: 'classId wajib diisi.' }, 400);
    if (!(await mayAccessClass(user, classId))) return c.json({ error: 'Anda tidak memiliki akses ke kelas ini.' }, 403);
    const dateParam = c.req.query('date');
    const today = dateParam && isValidDateString(dateParam) ? dateParam : jakartaDateString();
    const classRow = (await db.select().from(classes).where(eq(classes.id, classId)).limit(1))[0];
    if (!classRow) return c.json({ error: 'Kelas tidak ditemukan.' }, 404);
    const students = await db.select().from(users).where(and(eq(users.role, 'student'), eq(users.classId, classId)));
    const studentIds = students.map((student) => student.id);
    const [attendanceRows, contactRows, caseRows, scheduleRows, agendaRows] = await Promise.all([
      studentIds.length ? db.select().from(attendance).where(and(eq(attendance.type, 'harian'), inArray(attendance.userId, studentIds))) : Promise.resolve([]),
      studentIds.length ? db.select().from(studentContactNotes).where(inArray(studentContactNotes.studentId, studentIds)) : Promise.resolve([]),
      db.select().from(studentCases).where(eq(studentCases.classId, classId)),
      db.select().from(schedules).where(eq(schedules.classId, classId)),
      db.select().from(agenda),
    ]);
    const activeToday = students.filter((student) => studentActiveOn(student, today));
    const todayRows = new Map(attendanceRows.filter((row) => row.date === today).map((row) => [row.userId, row.status]));
    const byStatus = (status: string) => activeToday.filter((student) => todayRows.get(student.id) === status)
      .map((student) => ({ id: student.id.toString(), name: student.name }));
    const belumDitandai = activeToday.filter((student) => !todayRows.has(student.id))
      .map((student) => ({ id: student.id.toString(), name: student.name }));
    const recordedToday = activeToday.length - belumDitandai.length;
    const { queue, contacted } = buildAlphaQueue(students, attendanceRows, contactRows, today);
    const studentName = (id: number) => students.find((student) => student.id === id)?.name || 'Siswa tidak ditemukan';
    const dueCases = caseRows
      .filter((item) => item.status !== 'selesai' && item.dueDate && item.dueDate <= today
        && (item.visibility !== 'sensitif' || canViewSensitiveCase(user, item)))
      .sort((a, b) => (a.dueDate || '').localeCompare(b.dueDate || ''))
      .map((item) => ({
        id: item.id.toString(), studentId: item.studentId.toString(), studentName: studentName(item.studentId),
        title: item.title, priority: item.priority, status: item.status, dueDate: item.dueDate,
        overdue: (item.dueDate || '') < today,
      }));
    const latestContactByStudent = new Map<number, typeof contactRows[number]>();
    for (const note of [...contactRows].sort((a, b) => a.contactDate.localeCompare(b.contactDate) || a.id - b.id)) {
      latestContactByStudent.set(note.studentId, note);
    }
    const dueContactFollowUps = [...latestContactByStudent.values()]
      .filter((note) => note.followUpDate && note.followUpDate <= today)
      .sort((a, b) => (a.followUpDate || '').localeCompare(b.followUpDate || ''))
      .map((note) => ({
        id: note.id.toString(), studentId: note.studentId.toString(), studentName: studentName(note.studentId),
        contactDate: note.contactDate, target: note.target, agreement: note.agreement,
        followUpDate: note.followUpDate, overdue: (note.followUpDate || '') < today,
      }));
    const dayName = DAY_NAMES[new Date(`${today}T12:00:00Z`).getUTCDay()];
    // P1: Hari Ini shows only this class's agenda for today.
    const agendaToday = agendaForClassOn(agendaRows, classId, today);
    return c.json({
      date: today, dayName,
      class: { id: classRow.id.toString(), name: classRow.name, academicYear: classRow.academicYear },
      attendanceToday: {
        state: recordedToday === 0 ? 'belum_dicatat' : belumDitandai.length ? 'sebagian' : 'lengkap',
        totalActive: activeToday.length, recorded: recordedToday,
        hadir: byStatus('Hadir').length, alfa: byStatus('Alfa'), sakit: byStatus('Sakit'), izin: byStatus('Izin'),
        belumDitandai,
      },
      queue, contacted,
      queueDefinitions: [
        'Tahap 1: alfa hari ini dan alfa pertama dalam 30 hari tercatat terakhir — hubungi murid hari ini juga.',
        'Tahap 2: 2 alfa dalam 14 hari tercatat terakhir — hubungi orang tua.',
        'Tahap 3: 3 alfa atau lebih dalam 14 hari tercatat terakhir, atau alfa 3 hari tercatat berurutan — libatkan BK/kesiswaan.',
        'Pantau: alfa bulan ini sudah melebihi bulan lalu (minimal 2). Hari tercatat = hari yang presensi hariannya sudah diisi; presensi ibadah tidak memicu antrean.',
        'Sesudah kontak dicatat, pemicu yang sama reda sampai ada alfa baru atau tenggat tindak lanjutnya tiba.',
      ],
      dueCases, dueContactFollowUps,
      schedulesToday: scheduleRows.filter((item) => item.day === dayName)
        .sort((a, b) => a.timeStart.localeCompare(b.timeStart))
        .map((item) => ({ id: item.id.toString(), subject: item.subject, timeStart: item.timeStart, timeEnd: item.timeEnd, teacherName: item.teacherName || '' })),
      agendaToday,
    });
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.get('/api/students/:id/contact-notes', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const id = Number(c.req.param('id'));
    if (!user || !canManageStudentCases(user) || !Number.isInteger(id)) return c.json({ error: 'Anda tidak memiliki akses ke catatan kontak siswa ini.' }, 403);
    const student = (await db.select().from(users).where(and(eq(users.id, id), eq(users.role, 'student'))).limit(1))[0];
    if (!student || !student.classId || !(await mayAccessClass(user, student.classId))) return c.json({ error: 'Siswa tidak ditemukan.' }, 404);
    const notes = await db.select().from(studentContactNotes).where(eq(studentContactNotes.studentId, id));
    return c.json(notes.sort((a, b) => b.contactDate.localeCompare(a.contactDate) || b.id - a.id).map(serializeContactNote));
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.post('/api/students/:id/contact-notes', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const id = Number(c.req.param('id'));
    if (!user || !canManageStudentCases(user) || !Number.isInteger(id)) return c.json({ error: 'Anda tidak memiliki akses mencatat kontak siswa ini.' }, 403);
    const student = (await db.select().from(users).where(and(eq(users.id, id), eq(users.role, 'student'))).limit(1))[0];
    if (!student || !student.classId || !(await mayAccessClass(user, student.classId))) return c.json({ error: 'Siswa tidak ditemukan.' }, 404);
    const body = await c.req.json().catch(() => ({}));
    const contactDate = typeof body.contactDate === 'string' && body.contactDate ? body.contactDate : jakartaDateString();
    const target = typeof body.target === 'string' ? body.target : '';
    const channel = typeof body.channel === 'string' && body.channel ? body.channel : 'wa';
    const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
    const agreement = typeof body.agreement === 'string' && body.agreement.trim() ? body.agreement.trim() : null;
    const followUpDate = typeof body.followUpDate === 'string' && body.followUpDate ? body.followUpDate : null;
    const triggerStage = body.triggerStage === null || body.triggerStage === undefined ? null : Number(body.triggerStage);
    const triggerLastAlfaDate = typeof body.triggerLastAlfaDate === 'string' && body.triggerLastAlfaDate ? body.triggerLastAlfaDate : null;
    if (!isValidDateString(contactDate) || !CONTACT_TARGETS.has(target) || !CONTACT_CHANNELS.has(channel)
      || !summary || summary.length > 2000 || (agreement !== null && agreement.length > 1000)
      || (followUpDate !== null && !isValidDateString(followUpDate))
      || (triggerStage !== null && ![0, 1, 2, 3].includes(triggerStage))
      || (triggerLastAlfaDate !== null && !isValidDateString(triggerLastAlfaDate))) {
      return c.json({ error: 'Data catatan kontak belum lengkap atau tidak valid.' }, 400);
    }
    const inserted = await db.insert(studentContactNotes).values({
      studentId: id, classId: student.classId, contactDate,
      target: target as 'murid' | 'orang_tua' | 'bk',
      channel: channel as 'wa' | 'telepon' | 'tatap_muka' | 'lainnya',
      summary, agreement, followUpDate, triggerStage, triggerLastAlfaDate, recordedBy: user.id,
    }).returning();
    return c.json(serializeContactNote(inserted[0]), 201);
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});


// --- W5: satu Perkembangan per siswa -------------------------------------
// Linimasa gabungan membaca data lama apa adanya dari tabel asalnya
// (profil/observasi/checkpoint Perkembangan Belajar, intervensi +
// evaluasinya, sesi Aktivitas Belajar, catatan kontak W4) dan catatan baru
// dari formulir gabungan (student_development_notes). Tidak ada data lama
// yang diubah, dipindah, atau dihapus oleh jalur ini.
const DEVELOPMENT_NOTE_KINDS = new Set(['catatan', 'observasi', 'intervensi', 'tindak_lanjut']);
const DEVELOPMENT_KIND_LABELS: Record<string, string> = {
  catatan: 'Catatan Perkembangan',
  observasi: 'Observasi Belajar',
  intervensi: 'Rencana Intervensi',
  tindak_lanjut: 'Tindak Lanjut',
  profil: 'Profil Belajar',
  checkpoint: 'Checkpoint Belajar',
  evaluasi: 'Evaluasi Intervensi',
  aktivitas: 'Aktivitas Belajar',
  kontak: 'Catatan Kontak',
};

type DevelopmentTimelineItem = {
  id: string;
  kind: string;
  kindLabel: string;
  date: string; // YYYY-MM-DD
  title: string;
  body: string;
  meta: string | null;
  followUp: string | null;
  followUpDate: string | null;
  recordedByName: string | null;
  sortKey: string;
};

const jakartaDateOf = (value: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: JAKARTA_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(value);

app.get('/api/students/:id/development-timeline', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const id = Number(c.req.param('id'));
    if (!user || !canManageLearningProfiles(user) || !Number.isInteger(id) || id <= 0) return c.json({ error: 'Anda tidak memiliki akses ke perkembangan siswa ini.' }, 403);
    const context = await getAccessibleLearningStudent(user, id);
    if (!context) return c.json({ error: 'Siswa tidak ditemukan atau tidak termasuk kelas yang dapat Anda akses.' }, 404);

    const [noteRows, profileRows, observationRows, checkpointRows, memberRows, evaluationRows, sessionRows, logRows, contactRows, recorderRows] = await Promise.all([
      db.select().from(studentDevelopmentNotes).where(eq(studentDevelopmentNotes.studentId, id)),
      db.select().from(studentLearningProfiles).where(eq(studentLearningProfiles.studentId, id)),
      db.select().from(studentLearningObservations).where(eq(studentLearningObservations.studentId, id)),
      db.select().from(studentLearningCheckpoints).where(eq(studentLearningCheckpoints.studentId, id)),
      db.select().from(studentLearningInterventionMembers).where(eq(studentLearningInterventionMembers.studentId, id)),
      db.select().from(studentLearningInterventionEvaluations).where(eq(studentLearningInterventionEvaluations.studentId, id)),
      db.select().from(studentActivitySessions).where(eq(studentActivitySessions.studentId, id)),
      db.select({ id: studentActivityLogs.id, sessionId: studentActivityLogs.sessionId, action: studentActivityLogs.action, resourceTitle: studentActivityLogs.resourceTitle, occurredAt: studentActivityLogs.occurredAt }).from(studentActivityLogs).where(eq(studentActivityLogs.studentId, id)),
      db.select().from(studentContactNotes).where(eq(studentContactNotes.studentId, id)),
      db.select({ id: users.id, name: users.name }).from(users),
    ]);
    const interventionIds = [...new Set([...memberRows.map((row) => row.interventionId), ...evaluationRows.map((row) => row.interventionId)])];
    const interventionRows = interventionIds.length
      ? await db.select().from(studentLearningInterventions).where(inArray(studentLearningInterventions.id, interventionIds))
      : [];
    const interventionById = new Map(interventionRows.map((row) => [row.id, row]));
    const recorderName = (recorderId: number | null | undefined) => recorderId ? recorderRows.find((row) => row.id === recorderId)?.name || null : null;
    const items: DevelopmentTimelineItem[] = [];
    const push = (item: Omit<DevelopmentTimelineItem, 'kindLabel'>) => items.push({ ...item, kindLabel: DEVELOPMENT_KIND_LABELS[item.kind] || item.kind });

    for (const note of noteRows) {
      push({
        id: `note-${note.id}`, kind: note.kind, date: note.date,
        title: DEVELOPMENT_KIND_LABELS[note.kind] || 'Catatan Perkembangan', body: note.body,
        meta: null, followUp: note.followUp, followUpDate: note.followUpDate,
        recordedByName: recorderName(note.recordedBy), sortKey: `${note.date}T${note.createdAt.toISOString()}`,
      });
    }
    for (const profile of profileRows) {
      const date = jakartaDateOf(profile.updatedAt);
      push({
        id: `profile-${profile.id}`, kind: 'profil', date,
        title: `${profile.subject} · ${profile.topic}`,
        body: [profile.strengths ? `Kekuatan: ${profile.strengths}` : '', profile.supportNeeds ? `Kebutuhan dukungan: ${profile.supportNeeds}` : ''].filter(Boolean).join('\n') || 'Profil belajar tercatat.',
        meta: `Konsep ${profile.conceptLevel}/4 · Penalaran ${profile.reasoningLevel}/4 · Literasi ${profile.literacyLevel}/4 · Mandiri ${profile.independenceLevel}/4`,
        followUp: null, followUpDate: null, recordedByName: recorderName(profile.updatedBy),
        sortKey: `${date}T${profile.updatedAt.toISOString()}`,
      });
    }
    for (const observation of observationRows) {
      push({
        id: `observation-${observation.id}`, kind: 'observasi', date: observation.date,
        title: `${observation.subject} · ${observation.topic}`, body: observation.note,
        meta: observation.category, followUp: null, followUpDate: null,
        recordedByName: recorderName(observation.recordedBy), sortKey: `${observation.date}T${observation.createdAt.toISOString()}`,
      });
    }
    for (const checkpoint of checkpointRows) {
      push({
        id: `checkpoint-${checkpoint.id}`, kind: 'checkpoint', date: checkpoint.date,
        title: `${checkpoint.subject} · ${checkpoint.topic}`, body: checkpoint.reflection || 'Checkpoint belajar tercatat.',
        meta: `Ingatan ${checkpoint.recallLevel}/4 · Penalaran ${checkpoint.reasoningLevel}/4 · Transfer ${checkpoint.transferLevel}/4`,
        followUp: null, followUpDate: null, recordedByName: recorderName(checkpoint.recordedBy),
        sortKey: `${checkpoint.date}T${checkpoint.createdAt.toISOString()}`,
      });
    }
    for (const member of memberRows) {
      const intervention = interventionById.get(member.interventionId);
      if (!intervention) continue;
      const date = intervention.scheduledDate || jakartaDateOf(intervention.createdAt);
      push({
        id: `intervention-${intervention.id}`, kind: 'intervensi', date,
        title: intervention.title,
        body: `Tujuan: ${intervention.goal}\nStrategi: ${intervention.strategy}`,
        meta: `${intervention.subject} · ${intervention.topic} · status ${intervention.status}`,
        followUp: null, followUpDate: intervention.scheduledDate,
        recordedByName: recorderName(intervention.createdBy), sortKey: `${date}T${intervention.createdAt.toISOString()}`,
      });
    }
    for (const evaluation of evaluationRows) {
      const intervention = interventionById.get(evaluation.interventionId);
      const baseline = (evaluation.baselineConceptLevel + evaluation.baselineReasoningLevel + evaluation.baselineLiteracyLevel + evaluation.baselineIndependenceLevel) / 4;
      const final = (evaluation.finalConceptLevel + evaluation.finalReasoningLevel + evaluation.finalLiteracyLevel + evaluation.finalIndependenceLevel) / 4;
      const delta = Math.round((final - baseline) * 10) / 10;
      push({
        id: `evaluation-${evaluation.id}`, kind: 'evaluasi', date: evaluation.date,
        title: intervention ? intervention.title : 'Evaluasi intervensi',
        body: evaluation.note || 'Evaluasi intervensi tercatat.',
        meta: `Rata-rata ${baseline.toFixed(1)}/4 → ${final.toFixed(1)}/4 (${delta > 0 ? '+' : ''}${delta})`,
        followUp: null, followUpDate: null, recordedByName: recorderName(evaluation.recordedBy),
        sortKey: `${evaluation.date}T${evaluation.createdAt.toISOString()}`,
      });
    }
    // Aktivitas Belajar diringkas per sesi (maksimal 60 sesi terakhir) agar
    // linimasa tetap terbaca; rincian per tindakan tetap ada di laporan
    // aktivitas lama untuk Mode Pengajar.
    const logsBySession = new Map<number, typeof logRows>();
    for (const log of logRows) {
      const list = logsBySession.get(log.sessionId) || [];
      list.push(log);
      logsBySession.set(log.sessionId, list);
    }
    const recentSessions = [...sessionRows].sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime()).slice(0, 60);
    for (const session of recentSessions) {
      const date = jakartaDateOf(session.startedAt);
      const logs = logsBySession.get(session.id) || [];
      const titles = [...new Set(logs.map((log) => log.resourceTitle).filter(Boolean))].slice(0, 3);
      const minutes = Math.round(session.activeSeconds / 60);
      push({
        id: `activity-${session.id}`, kind: 'aktivitas', date,
        title: 'Sesi aktivitas belajar',
        body: titles.length ? `Membuka: ${titles.join(' · ')}` : 'Sesi akses portal belajar.',
        meta: `${logs.length} tindakan · aktif ±${minutes} menit`,
        followUp: null, followUpDate: null, recordedByName: null,
        sortKey: `${date}T${session.startedAt.toISOString()}`,
      });
    }
    const contactTargetLabels: Record<string, string> = { murid: 'murid', orang_tua: 'orang tua', bk: 'BK/kesiswaan' };
    const contactChannelLabels: Record<string, string> = { wa: 'WhatsApp', telepon: 'telepon', tatap_muka: 'tatap muka', lainnya: 'lainnya' };
    for (const contact of contactRows) {
      push({
        id: `contact-${contact.id}`, kind: 'kontak', date: contact.contactDate,
        title: `Kontak ${contactTargetLabels[contact.target] || contact.target} via ${contactChannelLabels[contact.channel] || contact.channel}`,
        body: contact.summary, meta: null, followUp: contact.agreement, followUpDate: contact.followUpDate,
        recordedByName: recorderName(contact.recordedBy), sortKey: `${contact.contactDate}T${contact.createdAt.toISOString()}`,
      });
    }

    items.sort((a, b) => b.sortKey.localeCompare(a.sortKey) || b.id.localeCompare(a.id));
    const counts: Record<string, number> = {};
    for (const item of items) counts[item.kind] = (counts[item.kind] || 0) + 1;
    return c.json({
      student: { id: context.student.id.toString(), name: context.student.name, identifier: context.student.identifier, status: context.student.status, classId: context.student.classId?.toString() || '', className: context.classItem?.name || 'Kelas' },
      counts,
      items: items.map(({ sortKey, ...item }) => item),
    });
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.post('/api/students/:id/development-notes', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    const id = Number(c.req.param('id'));
    if (!user || !canManageLearningProfiles(user) || !Number.isInteger(id) || id <= 0) return c.json({ error: 'Anda tidak memiliki akses mencatat perkembangan siswa ini.' }, 403);
    const context = await getAccessibleLearningStudent(user, id);
    if (!context || !context.student.classId) return c.json({ error: 'Siswa tidak ditemukan atau tidak termasuk kelas yang dapat Anda akses.' }, 404);
    const body = await c.req.json().catch(() => ({}));
    const kind = typeof body.kind === 'string' && body.kind ? body.kind : 'catatan';
    const date = typeof body.date === 'string' && body.date ? body.date : jakartaDateString();
    const noteBody = typeof body.body === 'string' ? body.body.trim() : '';
    const followUp = typeof body.followUp === 'string' && body.followUp.trim() ? body.followUp.trim() : null;
    const followUpDate = typeof body.followUpDate === 'string' && body.followUpDate ? body.followUpDate : null;
    if (!DEVELOPMENT_NOTE_KINDS.has(kind) || !isValidDateString(date) || !noteBody || noteBody.length > 2000
      || (followUp !== null && followUp.length > 1000)
      || (followUpDate !== null && !isValidDateString(followUpDate))) {
      return c.json({ error: 'Data catatan perkembangan belum lengkap atau tidak valid.' }, 400);
    }
    const inserted = await db.insert(studentDevelopmentNotes).values({
      studentId: id, classId: context.student.classId,
      kind: kind as 'catatan' | 'observasi' | 'intervensi' | 'tindak_lanjut',
      date, body: noteBody, followUp, followUpDate, recordedBy: user.id,
    }).returning();
    const note = inserted[0];
    return c.json({
      id: `note-${note.id}`, kind: note.kind, kindLabel: DEVELOPMENT_KIND_LABELS[note.kind] || note.kind,
      date: note.date, title: DEVELOPMENT_KIND_LABELS[note.kind] || 'Catatan Perkembangan', body: note.body,
      meta: null, followUp: note.followUp, followUpDate: note.followUpDate, recordedByName: user.name,
    }, 201);
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

// GET all grades
app.get('/api/subjects', async (c) => {
  try {
    return c.json(await db.select().from(subjects).orderBy(subjects.name));
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

app.post('/api/subjects', async (c) => {
  try {
    const name = String((await c.req.json()).name || '').trim();
    if (!name) return c.json({ error: 'Nama mata pelajaran wajib diisi' }, 400);
    const inserted = await db.insert(subjects).values({ name }).returning();
    return c.json(inserted[0], 201);
  } catch (err: any) {
    return c.json({ error: 'Mata pelajaran sudah ada atau data tidak valid' }, 400);
  }
});

app.put('/api/subjects/:id', async (c) => {
  try {
    const id = Number(c.req.param('id'));
    const name = String((await c.req.json()).name || '').trim();
    const existing = await db.select().from(subjects).where(eq(subjects.id, id)).limit(1);
    if (!existing[0] || !name) return c.json({ error: 'Mata pelajaran tidak ditemukan atau nama tidak valid' }, 400);
    await db.update(subjects).set({ name }).where(eq(subjects.id, id));
    await db.update(grades).set({ subject: name }).where(eq(grades.subject, existing[0].name));
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: 'Nama mata pelajaran sudah digunakan' }, 400);
  }
});

app.delete('/api/subjects/:id', async (c) => {
  try {
    const id = Number(c.req.param('id'));
    const existing = await db.select().from(subjects).where(eq(subjects.id, id)).limit(1);
    if (!existing[0]) return c.json({ error: 'Mata pelajaran tidak ditemukan' }, 404);
    const relatedGrades = await db.select().from(grades).where(eq(grades.subject, existing[0].name)).limit(1);
    if (relatedGrades.length) return c.json({ error: 'Hapus seluruh penilaian mata pelajaran ini terlebih dahulu' }, 409);
    await db.delete(subjects).where(eq(subjects.id, id));
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

app.get('/api/grades', async (c) => {
  try {
    const classId = Number(c.req.query('classId'));
    if (!Number.isInteger(classId)) return c.json({ error: 'Missing classId' }, 400);
    const authenticatedUser = getAuthenticatedUser(c);
    if (authenticatedUser && !(await mayAccessClass(authenticatedUser, classId))) return c.json({ error: 'Anda tidak memiliki akses ke kelas ini.' }, 403);
    const classStudents = await db.select({ id: users.id }).from(users).where(and(eq(users.role, 'student'), eq(users.classId, classId)));
    const studentIds = classStudents.map((student) => student.id);
    let list = studentIds.length ? await db.select().from(grades).where(inArray(grades.userId, studentIds)) : [];
    if (authenticatedUser?.roles.includes('teacher') && !canManageClass(authenticatedUser)) {
      const assignmentsForTeacher = await db.select({ subjectId: teachingAssignments.subjectId }).from(teachingAssignments).where(and(eq(teachingAssignments.teacherId, authenticatedUser.id), eq(teachingAssignments.classId, classId)));
      const allowedSubjectIds = assignmentsForTeacher.map((item) => item.subjectId);
      const allowedSubjects = allowedSubjectIds.length ? await db.select({ name: subjects.name }).from(subjects).where(inArray(subjects.id, allowedSubjectIds)) : [];
      const allowedNames = new Set(allowedSubjects.map((item) => item.name));
      list = list.filter((item) => allowedNames.has(item.subject));
    }
    return c.json(list);
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// POST save / bulk upsert grades
app.post('/api/grades', async (c) => {
  try {
    const body = await c.req.json();
    const { subject, type, name, scores } = body;
    const classId = Number(body.classId);
    if (!subject || !type || !name || !Array.isArray(scores) || !Number.isInteger(classId)) {
      return c.json({ error: 'Invalid payload parameters' }, 400);
    }
    const authenticatedUser = getAuthenticatedUser(c);
    if (!authenticatedUser || authenticatedUser.role === 'student') return c.json({ error: 'Silakan masuk sebagai guru.' }, 401);
    if (!(await mayAccessClass(authenticatedUser, classId))) return c.json({ error: 'Anda tidak memiliki akses ke kelas ini.' }, 403);
    if (authenticatedUser.roles.includes('teacher') && !canManageClass(authenticatedUser)) {
      const subjectRow = await db.select({ id: subjects.id }).from(subjects).where(eq(subjects.name, subject)).limit(1);
      const permitted = subjectRow[0] && await db.select({ id: teachingAssignments.id }).from(teachingAssignments).where(and(eq(teachingAssignments.teacherId, authenticatedUser.id), eq(teachingAssignments.classId, classId), eq(teachingAssignments.subjectId, subjectRow[0].id))).limit(1);
      if (!permitted?.length) return c.json({ error: 'Mata pelajaran ini tidak ada dalam penugasan Anda.' }, 403);
    }

    const classStudents = await db.select({ id: users.id }).from(users).where(and(eq(users.role, 'student'), eq(users.classId, classId)));
    const studentIds = classStudents.map((student) => student.id);
    if (scores.some((item: any) => !studentIds.includes(Number(item.userId)))) return c.json({ error: 'Siswa harus berasal dari kelas aktif.' }, 400);
    for (const item of scores) {
      const existing = await db.select().from(grades).where(
        and(
          eq(grades.userId, item.userId),
          eq(grades.subject, subject),
          eq(grades.type, type),
          eq(grades.name, name)
        )
      ).limit(1);

      if (existing.length > 0) {
        await db.update(grades).set({ score: item.score }).where(eq(grades.id, existing[0].id));
      } else {
        await db.insert(grades).values({
          userId: item.userId,
          subject,
          type,
          name,
          score: item.score
        });
      }
    }

    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// DELETE an entire assessment column
app.delete('/api/grades/assessment', async (c) => {
  try {
    const subject = c.req.query('subject');
    const type = c.req.query('type');
    const name = c.req.query('name');
    const classId = Number(c.req.query('classId'));
    if (!subject || !type || !name || !Number.isInteger(classId)) {
      return c.json({ error: 'Missing subject, type, or name parameters' }, 400);
    }

    const classStudents = await db.select({ id: users.id }).from(users).where(and(eq(users.role, 'student'), eq(users.classId, classId)));
    const studentIds = classStudents.map((student) => student.id);
    if (studentIds.length) await db.delete(grades).where(
      and(
        eq(grades.subject, subject),
        eq(grades.type, type),
        eq(grades.name, name),
        inArray(grades.userId, studentIds)
      )
    );

    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// GET all assignments/materials
app.get('/api/assignments', async (c) => {
  try {
    const authenticatedUser = getAuthenticatedUser(c);
    if (!authenticatedUser) return c.json({ error: 'Silakan masuk terlebih dahulu.' }, 401);
    const permittedClassIds = await accessibleClassIds(authenticatedUser);
    const list = await db.select().from(assignments);
    const targetMap = await getAssignmentTargetMap(list.map((item) => item.id));
    const visibleItems = list.filter((item) => {
      const targets = targetMap.get(item.id) || [];
      return (authenticatedUser.role !== 'student' || item.status === 'published') && (permittedClassIds === null || targets.some((target) => permittedClassIds.includes(target.id)));
    });
    return c.json(visibleItems.map((item) => ({
      ...item,
      targetClassIds: (targetMap.get(item.id) || []).map((target) => target.id),
      targetClasses: targetMap.get(item.id) || [],
      fileName: assignmentFileName(item),
      fileDownloadUrl: assignmentDownloadUrl(item.id, item.filePath),
    })));
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// POST create assignment/material
app.post('/api/assignments', async (c) => {
  try {
    const authenticatedUser = getAuthenticatedUser(c);
    if (!authenticatedUser || !(authenticatedUser.roles.includes('teacher') || canManageClass(authenticatedUser))) {
      return c.json({ error: 'Anda tidak memiliki hak untuk membagikan materi atau tugas.' }, 403);
    }
    const body = await c.req.json();
    const { title, description, type, filePath, dueDate } = body;
    const status: 'draft' | 'published' | 'archived' = ['draft', 'published', 'archived'].includes(body.status) ? body.status : 'published';
    const targetClassIds = parseTargetClassIds(body.targetClassIds);
    if (typeof title !== 'string' || !title.trim() || !['tugas', 'materi'].includes(type)) return c.json({ error: 'Judul dan tipe materi/tugas wajib diisi.' }, 400);
    if (!await canManageAssignmentTargets(authenticatedUser, targetClassIds)) return c.json({ error: 'Pilih kelas tujuan yang berada dalam kewenangan Anda.' }, 403);
    
    const inserted = await db.insert(assignments).values({
      title: title.trim(),
      description: typeof description === 'string' ? description.trim() || null : null,
      type,
      status,
      filePath: typeof filePath === 'string' ? filePath.trim() || null : null,
      dueDate: type === 'tugas' && dueDate ? new Date(dueDate) : null,
      publishedAt: status === 'published' ? new Date() : null,
    }).returning();
    if (!inserted[0]) return c.json({ error: 'Materi atau tugas gagal dibuat.' }, 500);
    await db.insert(assignmentClasses).values(targetClassIds.map((classId) => ({ assignmentId: inserted[0].id, classId })));
    return c.json((await serializeAssignments(inserted))[0]);
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// PUT update assignment/material and its target classes
app.put('/api/assignments/:id', async (c) => {
  try {
    const id = Number(c.req.param('id'));
    const authenticatedUser = getAuthenticatedUser(c);
    if (!authenticatedUser || !(authenticatedUser.roles.includes('teacher') || canManageClass(authenticatedUser))) return c.json({ error: 'Anda tidak memiliki hak untuk mengubah materi atau tugas.' }, 403);
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: 'ID materi atau tugas tidak valid.' }, 400);
    const existing = await db.select().from(assignments).where(eq(assignments.id, id)).limit(1);
    if (!existing[0]) return c.json({ error: 'Materi atau tugas tidak ditemukan.' }, 404);
    const currentTargetRows = await db.select({ classId: assignmentClasses.classId }).from(assignmentClasses).where(eq(assignmentClasses.assignmentId, id));
    if (!currentTargetRows.length || !await canManageAssignmentTargets(authenticatedUser, currentTargetRows.map((row) => row.classId))) return c.json({ error: 'Anda tidak memiliki akses ke kelas tujuan item ini.' }, 403);
    const body = await c.req.json();
    const targetClassIds = parseTargetClassIds(body.targetClassIds);
    const status: 'draft' | 'published' | 'archived' = ['draft', 'published', 'archived'].includes(body.status) ? body.status : (existing[0].status as 'draft' | 'published' | 'archived');
    if (typeof body.title !== 'string' || !body.title.trim() || !['tugas', 'materi'].includes(body.type)) return c.json({ error: 'Judul dan tipe materi/tugas wajib diisi.' }, 400);
    if (!await canManageAssignmentTargets(authenticatedUser, targetClassIds)) return c.json({ error: 'Pilih kelas tujuan yang berada dalam kewenangan Anda.' }, 403);
    await db.update(assignments).set({
      title: body.title.trim(),
      description: typeof body.description === 'string' ? body.description.trim() || null : null,
      type: body.type,
      status,
      filePath: typeof body.filePath === 'string' ? body.filePath.trim() || null : null,
      dueDate: body.type === 'tugas' && body.dueDate ? new Date(body.dueDate) : null,
      publishedAt: status === 'published' ? (existing[0].publishedAt || new Date()) : null,
    }).where(eq(assignments.id, id));
    await db.delete(assignmentClasses).where(eq(assignmentClasses.assignmentId, id));
    await db.insert(assignmentClasses).values(targetClassIds.map((classId) => ({ assignmentId: id, classId })));
    const updated = await db.select().from(assignments).where(eq(assignments.id, id)).limit(1);
    return c.json((await serializeAssignments(updated))[0]);
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Upload a PDF supporting file for an assignment/material.
app.post('/api/assignments/:id/file', async (c) => {
  let uploadedReference: string | null = null;
  try {
    const id = Number(c.req.param('id'));
    const authenticatedUser = getAuthenticatedUser(c);
    if (!authenticatedUser || !(authenticatedUser.roles.includes('teacher') || canManageClass(authenticatedUser))) return c.json({ error: 'Anda tidak memiliki hak untuk mengunggah file materi.' }, 403);
    const existing = await db.select().from(assignments).where(eq(assignments.id, id)).limit(1);
    if (!existing[0]) return c.json({ error: 'Materi atau tugas tidak ditemukan.' }, 404);
    const targetRows = await db.select({ classId: assignmentClasses.classId }).from(assignmentClasses).where(eq(assignmentClasses.assignmentId, id));
    if (!targetRows.length || !(await canManageAssignmentTargets(authenticatedUser, targetRows.map((row) => row.classId)))) return c.json({ error: 'Anda tidak memiliki akses ke kelas tujuan item ini.' }, 403);
    const { file, originalName } = await readPdfUpload((await c.req.raw.formData()).get('file'), 'pendukung');
    const key = `assignments/${new Date().getFullYear()}/${id}/${crypto.randomUUID()}.pdf`;
    uploadedReference = await uploadPdf(key, file, originalName);
    await db.update(assignments).set({ filePath: uploadedReference, fileOriginalName: originalName, fileMimeType: 'application/pdf', fileSizeBytes: file.size }).where(eq(assignments.id, id));
    if (existing[0].filePath && isRustFsReference(existing[0].filePath)) await deleteObject(existing[0].filePath).catch((error) => console.error('Error deleting replaced assignment file:', error));
    uploadedReference = null;
    const updated = await db.select().from(assignments).where(eq(assignments.id, id)).limit(1);
    return c.json((await serializeAssignments(updated))[0]);
  } catch (error: any) {
    if (uploadedReference) await deleteObject(uploadedReference).catch((cleanupError) => console.error('Error cleaning assignment upload:', cleanupError));
    const storageResponse = storageFailure(c, error);
    if (storageResponse) return storageResponse;
    return c.json({ error: error.message || 'File materi gagal diunggah.' }, 400);
  }
});

// Download an authorized assignment/material file.
app.get('/api/assignments/:id/file', async (c) => {
  try {
    const id = Number(c.req.param('id'));
    const authenticatedUser = getAuthenticatedUser(c);
    if (!authenticatedUser || !Number.isInteger(id) || id <= 0) return c.json({ error: 'File materi tidak ditemukan.' }, 404);
    const assignment = await db.select().from(assignments).where(eq(assignments.id, id)).limit(1);
    if (!assignment[0] || !assignment[0].filePath) return c.json({ error: 'File materi tidak ditemukan.' }, 404);
    if (authenticatedUser.role === 'student' && assignment[0].status !== 'published') return c.json({ error: 'File materi tidak ditemukan.' }, 404);
    const targetRows = await db.select({ classId: assignmentClasses.classId }).from(assignmentClasses).where(eq(assignmentClasses.assignmentId, id));
    if (!targetRows.length || !(await Promise.all(targetRows.map((row) => mayAccessClass(authenticatedUser, row.classId)))).some(Boolean)) return c.json({ error: 'Anda tidak memiliki akses ke file ini.' }, 403);
    if (!isRustFsReference(assignment[0].filePath)) return /^https?:\/\//i.test(assignment[0].filePath) ? c.redirect(assignment[0].filePath) : c.json({ error: 'File materi tidak tersedia.' }, 404);
    const object = await readObject(assignment[0].filePath);
    const body = new Uint8Array(object.body.byteLength);
    body.set(object.body);
    return new Response(body.buffer, { headers: { 'Content-Type': object.contentType, 'Content-Disposition': `inline; filename="${(assignment[0].fileOriginalName || 'materi.pdf').replace(/["\\\r\n]/g, '_')}"`, 'Cache-Control': 'private, no-store' } });
  } catch (error: any) {
    const storageResponse = storageFailure(c, error);
    if (storageResponse) return storageResponse;
    console.error('Error downloading assignment file:', error);
    return c.json({ error: 'File materi tidak dapat diambil.' }, 404);
  }
});

// DELETE assignment/material
app.delete('/api/assignments/:id', async (c) => {
  try {
    const id = Number(c.req.param('id'));
    const authenticatedUser = getAuthenticatedUser(c);
    if (!authenticatedUser || !(authenticatedUser.roles.includes('teacher') || canManageClass(authenticatedUser))) return c.json({ error: 'Anda tidak memiliki hak untuk menghapus materi atau tugas.' }, 403);
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: 'ID materi atau tugas tidak valid.' }, 400);
    const targetRows = await db.select({ classId: assignmentClasses.classId }).from(assignmentClasses).where(eq(assignmentClasses.assignmentId, id));
    if (!targetRows.length || !await canManageAssignmentTargets(authenticatedUser, targetRows.map((row) => row.classId))) return c.json({ error: 'Anda tidak memiliki akses ke kelas tujuan item ini.' }, 403);
    const assignment = await db.select({ filePath: assignments.filePath }).from(assignments).where(eq(assignments.id, id)).limit(1);
    // Delete associated submissions first
    await db.delete(submissions).where(eq(submissions.assignmentId, id));
    await db.delete(assignmentClasses).where(eq(assignmentClasses.assignmentId, id));
    // Delete assignment
    await db.delete(assignments).where(eq(assignments.id, id));
    if (assignment[0]?.filePath && isRustFsReference(assignment[0].filePath)) await deleteObject(assignment[0].filePath).catch((error) => console.error('Error deleting assignment file:', error));
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// GET submissions for an assignment
app.get('/api/assignments/:id/submissions', async (c) => {
  try {
    const id = parseInt(c.req.param('id'));
    const classId = Number(c.req.query('classId'));
    const authenticatedUser = getAuthenticatedUser(c);
    if (!Number.isInteger(classId) || classId <= 0) return c.json({ error: 'Kelas wajib dipilih.' }, 400);
    if (!authenticatedUser || !(await mayAccessClass(authenticatedUser, classId))) return c.json({ error: 'Anda tidak memiliki akses ke kelas ini.' }, 403);
    const target = await db.select({ id: assignmentClasses.id }).from(assignmentClasses).where(and(
      eq(assignmentClasses.assignmentId, id),
      eq(assignmentClasses.classId, classId),
    )).limit(1);
    if (!target[0]) return c.json({ error: 'Tugas tidak ditujukan ke kelas ini.' }, 403);
    const assignment = await db.select({ dueDate: assignments.dueDate }).from(assignments).where(eq(assignments.id, id)).limit(1);

    const allStudents = await db.select().from(users).where(and(eq(users.role, 'student'), eq(users.classId, classId)));
    const allSubmissions = await db.select().from(submissions).where(eq(submissions.assignmentId, id));
    
    const result = allStudents.map(student => {
      const sub = allSubmissions.find(s => s.userId === student.id);
      return {
        studentId: student.id,
        studentName: student.name,
        studentNisn: student.identifier,
        hasSubmitted: !!sub && sub.filePath !== 'N/A',
        submissionId: sub?.id ?? null,
        filePath: sub?.filePath ?? null,
        downloadUrl: submissionDownloadUrl(sub?.id, sub?.filePath),
        originalName: submissionFileName(sub),
        grade: sub?.grade ?? null,
        submittedAt: sub?.submittedAt ?? null,
        late: Boolean(sub?.submittedAt && assignment[0]?.dueDate && sub.submittedAt.getTime() > assignment[0].dueDate.getTime()),
      };
    });
    
    return c.json(result);
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Download a submission through an authorized WebKelas session
app.get('/api/submissions/:id/download', async (c) => {
  try {
    const id = Number(c.req.param('id'));
    const authenticatedUser = getAuthenticatedUser(c);
    if (!authenticatedUser || !Number.isInteger(id) || id <= 0) return c.json({ error: 'File pengumpulan tidak ditemukan.' }, 404);
    const submission = await db.select().from(submissions).where(eq(submissions.id, id)).limit(1);
    if (!submission[0]) return c.json({ error: 'File pengumpulan tidak ditemukan.' }, 404);
    if (authenticatedUser.role === 'student') {
      if (submission[0].userId !== authenticatedUser.id) return c.json({ error: 'Anda tidak memiliki akses ke file ini.' }, 403);
    } else {
      const targetRows = await db.select({ classId: assignmentClasses.classId }).from(assignmentClasses).where(eq(assignmentClasses.assignmentId, submission[0].assignmentId));
      if (!targetRows.length || !(await Promise.all(targetRows.map((row) => mayAccessClass(authenticatedUser, row.classId)))).some(Boolean)) return c.json({ error: 'Anda tidak memiliki akses ke file ini.' }, 403);
    }
    if (!isRustFsReference(submission[0].filePath)) {
      if (/^https?:\/\//i.test(submission[0].filePath)) return c.redirect(submission[0].filePath);
      return c.json({ error: 'File pengumpulan tidak tersedia.' }, 404);
    }
    const object = await readObject(submission[0].filePath);
    const responseBody = new Uint8Array(object.body.byteLength);
    responseBody.set(object.body);
    return new Response(responseBody.buffer, { headers: {
      'Content-Type': object.contentType,
      'Content-Disposition': `attachment; filename="${(submission[0].originalName || 'tugas.pdf').replace(/["\\\r\n]/g, '_')}"`,
      'Cache-Control': 'private, no-store',
    } });
  } catch (err: any) {
    console.error('Error downloading submission:', err);
    return c.json({ error: 'File pengumpulan tidak dapat diambil.' }, 404);
  }
});

// POST grade a student's assignment submission
app.post('/api/assignments/:assignmentId/student/:studentId/grade', async (c) => {
  try {
    const assignmentId = parseInt(c.req.param('assignmentId'));
    const studentId = parseInt(c.req.param('studentId'));
    const authenticatedUser = getAuthenticatedUser(c);
    const student = await db.select({ classId: users.classId }).from(users).where(eq(users.id, studentId)).limit(1);
    const target = student[0]?.classId ? await db.select({ id: assignmentClasses.id }).from(assignmentClasses).where(and(
      eq(assignmentClasses.assignmentId, assignmentId),
      eq(assignmentClasses.classId, student[0].classId),
    )).limit(1) : [];
    if (!authenticatedUser || !student[0]?.classId || !target[0] || !(await mayAccessClass(authenticatedUser, student[0].classId))) return c.json({ error: 'Anda tidak memiliki akses untuk menilai siswa ini.' }, 403);
    const body = await c.req.json();
    const { grade } = body;
    
    const existing = await db.select().from(submissions).where(
      and(
        eq(submissions.assignmentId, assignmentId),
        eq(submissions.userId, studentId)
      )
    ).limit(1);
    
    if (existing.length > 0) {
      await db.update(submissions).set({ grade }).where(eq(submissions.id, existing[0].id));
    } else {
      await db.insert(submissions).values({
        assignmentId,
        userId: studentId,
        filePath: 'N/A',
        grade
      });
    }
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// GET assignments & submission status for a student
app.get('/api/student/:studentId/assignments', async (c) => {
  try {
    const studentId = parseInt(c.req.param('studentId'));
    const authenticatedUser = getAuthenticatedUser(c);
    if (!authenticatedUser || authenticatedUser.role !== 'student' || authenticatedUser.id !== studentId) return c.json({ error: 'Anda tidak memiliki akses ke data siswa ini.' }, 403);
    const student = await db.select({ classId: users.classId }).from(users).where(eq(users.id, studentId)).limit(1);
    if (!student[0]?.classId) return c.json({ error: 'Kelas siswa belum ditentukan.' }, 403);
    const allAssignments = await db.select().from(assignments);
    const targetMap = await getAssignmentTargetMap(allAssignments.map((item) => item.id));
    const studentSubmissions = await db.select().from(submissions).where(eq(submissions.userId, studentId));
    const visibleAssignments = allAssignments.filter((item) => item.status === 'published' && (targetMap.get(item.id) || []).some((target) => target.id === student[0].classId));
    const result = visibleAssignments.map(item => {
      const sub = studentSubmissions.find(s => s.assignmentId === item.id);
      return {
        ...item,
        targetClassIds: (targetMap.get(item.id) || []).map((target) => target.id),
        targetClasses: targetMap.get(item.id) || [],
        fileName: assignmentFileName(item),
        fileDownloadUrl: assignmentDownloadUrl(item.id, item.filePath),
        submission: sub ? {
          id: sub.id,
          filePath: sub.filePath,
          downloadUrl: submissionDownloadUrl(sub.id, sub.filePath),
          originalName: submissionFileName(sub),
          grade: sub.grade,
          submittedAt: sub.submittedAt
        } : null
      };
    });
    
    return c.json(result);
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// POST submit assignment by a student
app.post('/api/student/:studentId/submissions', async (c) => {
  let uploadedReference: string | null = null;
  try {
    const studentId = parseInt(c.req.param('studentId'));
    const authenticatedUser = getAuthenticatedUser(c);
    if (!authenticatedUser || authenticatedUser.role !== 'student' || authenticatedUser.id !== studentId) return c.json({ error: 'Anda tidak memiliki akses untuk mengumpulkan tugas ini.' }, 403);
    const formData = await c.req.raw.formData();
    const assignmentId = Number(formData.get('assignmentId'));
    const uploadedFile = formData.get('file');
    if (!Number.isInteger(assignmentId) || assignmentId <= 0 || !(uploadedFile instanceof File)) return c.json({ error: 'Pilih file PDF untuk dikumpulkan.' }, 400);
    if (uploadedFile.size <= 0 || uploadedFile.size > MAX_SUBMISSION_FILE_SIZE) return c.json({ error: 'Ukuran PDF harus lebih dari 0 dan maksimal 10 MB.' }, 400);
    const originalName = uploadedFile.name.trim().replace(/[\\/\r\n]/g, '_') || 'tugas.pdf';
    if (!originalName.toLowerCase().endsWith('.pdf')) return c.json({ error: 'File tugas harus berformat PDF.' }, 400);
    if (uploadedFile.type && !['application/pdf', 'application/octet-stream'].includes(uploadedFile.type)) return c.json({ error: 'Tipe file yang diizinkan hanya PDF.' }, 400);
    const signature = new TextDecoder().decode(new Uint8Array(await uploadedFile.slice(0, 4).arrayBuffer()));
    if (signature !== '%PDF') return c.json({ error: 'Isi file tidak dikenali sebagai PDF.' }, 400);

    const student = await db.select({ classId: users.classId }).from(users).where(eq(users.id, studentId)).limit(1);
    const assignment = await db.select({ title: assignments.title, type: assignments.type, status: assignments.status }).from(assignments).where(eq(assignments.id, assignmentId)).limit(1);
    if (!assignment[0] || assignment[0].type !== 'tugas' || assignment[0].status !== 'published') return c.json({ error: 'Tugas tidak ditemukan.' }, 404);
    if (!student[0]?.classId) return c.json({ error: 'Kelas siswa belum ditentukan.' }, 403);
    const target = student[0]?.classId ? await db.select({ id: assignmentClasses.id }).from(assignmentClasses).where(and(
      eq(assignmentClasses.assignmentId, assignmentId),
      eq(assignmentClasses.classId, student[0].classId),
    )).limit(1) : [];
    if (!target[0]) return c.json({ error: 'Tugas tidak ditujukan ke kelas siswa ini.' }, 403);

    const key = `submissions/${new Date().getFullYear()}/${student[0].classId}/${assignmentId}/${studentId}/${crypto.randomUUID()}.pdf`;
    uploadedReference = await uploadPdf(key, uploadedFile, originalName);
    const existing = await db.select().from(submissions).where(
      and(
        eq(submissions.assignmentId, assignmentId),
        eq(submissions.userId, studentId)
      )
    ).limit(1);
    
    if (existing.length > 0) {
      await db.update(submissions).set({ 
        filePath: uploadedReference,
        originalName,
        mimeType: 'application/pdf',
        sizeBytes: uploadedFile.size,
        submittedAt: new Date()
      }).where(eq(submissions.id, existing[0].id));
    } else {
      await db.insert(submissions).values({
        assignmentId,
        userId: studentId,
        filePath: uploadedReference,
        originalName,
        mimeType: 'application/pdf',
        sizeBytes: uploadedFile.size,
        submittedAt: new Date()
      });
    }
    if (existing[0]?.filePath && isRustFsReference(existing[0].filePath)) {
      await deleteObject(existing[0].filePath).catch((error) => console.error('Error deleting replaced submission:', error));
    }
    uploadedReference = null;

    const token = getCookie(c as any, 'webkelas_session');
    const authSession = token ? activeSessions.get(token) : undefined;
    if (authSession?.activitySessionId) {
      const activitySession = await touchActivitySession(authSession.activitySessionId, studentId);
      if (activitySession.active) await recordActivityEvent(authSession.activitySessionId, studentId, 'assignment_submitted', { page: 'assignments', resourceType: 'assignment', resourceId: assignmentId.toString(), resourceTitle: assignment[0].title });
    }
    
    return c.json({ success: true });
  } catch (err: any) {
    if (uploadedReference) await deleteObject(uploadedReference).catch((cleanupError) => console.error('Error cleaning failed submission upload:', cleanupError));
    const storageResponse = storageFailure(c, err);
    if (storageResponse) return storageResponse;
    return c.json({ error: err.message }, 500);
  }
});

app.get('/api/schedule-change-requests', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    if (!user || (!user.roles.includes('teacher') && !canManageClass(user))) return c.json({ error: 'Anda tidak memiliki akses ke permintaan perubahan jadwal.' }, 403);
    const [requestRows, scheduleRows, classRows, teacherRows, reviewerRows] = await Promise.all([
      db.select().from(scheduleChangeRequests).orderBy(scheduleChangeRequests.createdAt),
      db.select().from(schedules), db.select().from(classes), db.select().from(users), db.select().from(users),
    ]);
    const visibleRows = user.roles.includes('teacher') && !canManageClass(user)
      ? requestRows.filter((item) => item.teacherId === user.id)
      : requestRows;
    return c.json(visibleRows.map((item) => ({
      id: item.id.toString(), scheduleId: item.scheduleId.toString(), teacherId: item.teacherId.toString(),
      teacherName: teacherRows.find((teacher) => teacher.id === item.teacherId)?.name || 'Guru',
      classId: item.classId.toString(), className: classRows.find((classItem) => classItem.id === item.classId)?.name || 'Kelas', subject: item.subject,
      current: (() => { const schedule = scheduleRows.find((row) => row.id === item.scheduleId); return schedule ? { day: schedule.day, timeStart: schedule.timeStart, timeEnd: schedule.timeEnd } : null; })(),
      requested: { day: item.requestedDay, timeStart: item.requestedTimeStart, timeEnd: item.requestedTimeEnd },
      reason: item.reason, status: item.status, reviewNote: item.reviewNote || null,
      reviewerName: reviewerRows.find((reviewer) => reviewer.id === item.reviewedBy)?.name || null,
      createdAt: item.createdAt.toISOString(), reviewedAt: item.reviewedAt?.toISOString() || null,
    })));
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.post('/api/schedule-change-requests', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    if (!user || !user.roles.includes('teacher')) return c.json({ error: 'Hanya guru pengajar yang dapat mengajukan perubahan jadwal.' }, 403);
    const body = await c.req.json();
    const scheduleId = Number(body.scheduleId);
    const requestedDay = typeof body.day === 'string' ? body.day.trim() : '';
    const requestedTimeStart = typeof body.timeStart === 'string' ? body.timeStart.trim() : '';
    const requestedTimeEnd = typeof body.timeEnd === 'string' ? body.timeEnd.trim() : '';
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!Number.isInteger(scheduleId) || scheduleId <= 0 || !TEACHING_DAYS.has(requestedDay) || !Number.isFinite(timeToMinutes(requestedTimeStart)) || !Number.isFinite(timeToMinutes(requestedTimeEnd)) || timeToMinutes(requestedTimeStart) >= timeToMinutes(requestedTimeEnd)) return c.json({ error: 'Jadwal, hari, dan jam usulan tidak valid.' }, 400);
    if (reason.length < 3 || reason.length > 500) return c.json({ error: 'Alasan wajib diisi (3–500 karakter).' }, 400);
    const schedule = await db.select().from(schedules).where(eq(schedules.id, scheduleId)).limit(1);
    if (!schedule[0] || schedule[0].teacherId !== user.id) return c.json({ error: 'Jadwal ini bukan bagian dari penugasan Anda.' }, 403);
    const pending = await db.select({ id: scheduleChangeRequests.id }).from(scheduleChangeRequests).where(and(eq(scheduleChangeRequests.scheduleId, scheduleId), eq(scheduleChangeRequests.status, 'pending'))).limit(1);
    if (pending[0]) return c.json({ error: 'Masih ada pengajuan perubahan yang menunggu persetujuan.' }, 409);
    const conflicts = await db.select().from(schedules).where(eq(schedules.day, requestedDay));
    if (conflicts.some((item) => item.id !== scheduleId && (item.classId === schedule[0].classId || item.teacherId === user.id) && schedulesOverlap(requestedTimeStart, requestedTimeEnd, item.timeStart, item.timeEnd))) return c.json({ error: 'Usulan jadwal bertabrakan dengan jadwal lain.' }, 409);
    const inserted = await db.insert(scheduleChangeRequests).values({ scheduleId, teacherId: user.id, classId: schedule[0].classId, subject: schedule[0].subject, requestedDay, requestedTimeStart, requestedTimeEnd, reason }).returning({ id: scheduleChangeRequests.id });
    return c.json({ id: inserted[0].id.toString() }, 201);
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

app.patch('/api/schedule-change-requests/:id', async (c) => {
  try {
    const user = getAuthenticatedUser(c);
    if (!user || !canManageClass(user)) return c.json({ error: 'Hanya admin atau wali kelas yang dapat meninjau pengajuan.' }, 403);
    const id = Number(c.req.param('id'));
    const body = await c.req.json();
    const status = body.status === 'approved' || body.status === 'rejected' ? body.status : '';
    const reviewNote = typeof body.reviewNote === 'string' ? body.reviewNote.trim().slice(0, 500) : '';
    if (!Number.isInteger(id) || !status) return c.json({ error: 'Status peninjauan tidak valid.' }, 400);
    const request = await db.select().from(scheduleChangeRequests).where(eq(scheduleChangeRequests.id, id)).limit(1);
    if (!request[0]) return c.json({ error: 'Pengajuan tidak ditemukan.' }, 404);
    if (request[0].status !== 'pending') return c.json({ error: 'Pengajuan ini sudah ditinjau.' }, 409);
    const reviewedAt = new Date();
    if (status === 'approved') {
      const schedule = await db.select().from(schedules).where(eq(schedules.id, request[0].scheduleId)).limit(1);
      if (!schedule[0]) return c.json({ error: 'Jadwal asal sudah tidak tersedia.' }, 409);
      const conflicts = await db.select().from(schedules).where(eq(schedules.day, request[0].requestedDay));
      if (conflicts.some((item) => item.id !== schedule[0].id && (item.classId === schedule[0].classId || item.teacherId === schedule[0].teacherId) && schedulesOverlap(request[0].requestedTimeStart, request[0].requestedTimeEnd, item.timeStart, item.timeEnd))) return c.json({ error: 'Perubahan ditolak karena jadwal bertabrakan.' }, 409);
      await db.update(schedules).set({ day: request[0].requestedDay, timeStart: request[0].requestedTimeStart, timeEnd: request[0].requestedTimeEnd }).where(eq(schedules.id, schedule[0].id));
    }
    await db.update(scheduleChangeRequests).set({ status, reviewNote: reviewNote || null, reviewedBy: user.id, reviewedAt }).where(eq(scheduleChangeRequests.id, id));
    return c.json({ success: true });
  } catch (err: any) { return c.json({ error: err.message }, 500); }
});

// GET all schedules
app.get('/api/schedules', async (c) => {
  try {
    const classId = Number(c.req.query('classId'));
    const authenticatedUser = getAuthenticatedUser(c);
    if (!Number.isInteger(classId) || classId <= 0) return c.json({ error: 'Kelas wajib dipilih.' }, 400);
    if (!authenticatedUser || !(await mayAccessClass(authenticatedUser, classId))) return c.json({ error: 'Anda tidak memiliki akses ke kelas ini.' }, 403);
    const list = await db.select().from(schedules).where(eq(schedules.classId, classId));
    return c.json(list.filter((item) => TEACHING_DAYS.has(item.day)));
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// POST create/update schedule
app.post('/api/schedules', async (c) => {
  try {
    const body = await c.req.json();
    const { id, classId, day, subject, timeStart, timeEnd, color } = body;
    const normalizedClassId = Number(classId);
    const normalizedTeacherId = Number(body.teacherId);
    const authenticatedUser = getAuthenticatedUser(c);
    if (!Number.isInteger(normalizedClassId) || normalizedClassId <= 0 || !Number.isInteger(normalizedTeacherId) || normalizedTeacherId <= 0 || !TEACHING_DAYS.has(day) || !subject || !/^\d{2}:\d{2}$/.test(timeStart) || !/^\d{2}:\d{2}$/.test(timeEnd)) {
      return c.json({ error: 'Kelas, guru, mata pelajaran, dan jam yang valid wajib diisi.' }, 400);
    }
    if (!authenticatedUser || !(await mayAccessClass(authenticatedUser, normalizedClassId))) return c.json({ error: 'Anda tidak memiliki akses ke kelas ini.' }, 403);
    const [teacher, classItem, subjectRow] = await Promise.all([
      db.select({ id: users.id, name: users.name }).from(users).where(and(eq(users.id, normalizedTeacherId), eq(users.role, 'teacher'), eq(users.status, 'Aktif'))).limit(1),
      db.select({ id: classes.id, academicYear: classes.academicYear }).from(classes).where(eq(classes.id, normalizedClassId)).limit(1),
      db.select({ id: subjects.id }).from(subjects).where(eq(subjects.name, subject.trim())).limit(1),
    ]);
    if (!teacher[0] || !classItem[0] || !subjectRow[0]) return c.json({ error: 'Guru, kelas, atau mata pelajaran tidak ditemukan.' }, 400);
    const teachingAssignment = await db.select({ id: teachingAssignments.id }).from(teachingAssignments).where(and(
      eq(teachingAssignments.teacherId, normalizedTeacherId), eq(teachingAssignments.classId, normalizedClassId), eq(teachingAssignments.subjectId, subjectRow[0].id), eq(teachingAssignments.academicYear, classItem[0].academicYear),
    )).limit(1);
    if (!teachingAssignment[0]) return c.json({ error: 'Guru belum memiliki penugasan pada kelas dan mata pelajaran ini.' }, 400);

    if (id) {
      // Update
      await db.update(schedules).set({
        teacherId: normalizedTeacherId,
        day,
        subject: subject.trim(),
        timeStart,
        timeEnd,
        teacherName: teacher[0].name,
        color: color || 'blue'
      }).where(and(eq(schedules.id, id), eq(schedules.classId, normalizedClassId)));
      return c.json({ success: true, id });
    } else {
      // Insert
      const inserted = await db.insert(schedules).values({
        classId: normalizedClassId,
        teacherId: normalizedTeacherId,
        day,
        subject: subject.trim(),
        timeStart,
        timeEnd,
        teacherName: teacher[0].name,
        color: color || 'blue'
      }).returning();
      return c.json({ success: true, item: inserted[0] });
    }
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// DELETE schedule
app.delete('/api/schedules/:id', async (c) => {
  try {
    const id = parseInt(c.req.param('id'));
    const classId = Number(c.req.query('classId'));
    const authenticatedUser = getAuthenticatedUser(c);
    if (!Number.isInteger(classId) || classId <= 0) return c.json({ error: 'Kelas wajib dipilih.' }, 400);
    if (!authenticatedUser || !(await mayAccessClass(authenticatedUser, classId))) return c.json({ error: 'Anda tidak memiliki akses ke kelas ini.' }, 403);
    await db.delete(schedules).where(and(eq(schedules.id, id), eq(schedules.classId, classId)));
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// POST behavior record
app.post('/api/behavior', async (c) => {
  try {
    const body = await c.req.json();
    const { studentId, type, points, category, description, date } = body;
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    if (!studentId || !type || !points || !category || !description || !date) {
      return c.json({ error: 'Missing required fields' }, 400);
    }
    const user = getAuthenticatedUser(c);
    const student = await db.select({ classId: users.classId }).from(users).where(and(eq(users.id, Number(studentId)), eq(users.role, 'student'))).limit(1);
    if (!student[0] || !student[0].classId) return c.json({ error: 'Siswa tidak ditemukan.' }, 404);
    if (!(await mayAccessClass(user, student[0].classId))) return c.json({ error: 'Anda tidak memiliki akses ke siswa ini.' }, 403);
    if (user?.roles.includes('teacher') && !canManageClass(user)) {
      const subjectRow = await db.select({ id: subjects.id }).from(subjects).where(eq(subjects.name, subject)).limit(1);
      const assignment = subjectRow[0] && await db.select({ id: teachingAssignments.id }).from(teachingAssignments).where(and(eq(teachingAssignments.teacherId, user.id), eq(teachingAssignments.classId, student[0].classId), eq(teachingAssignments.subjectId, subjectRow[0].id))).limit(1);
      if (!assignment?.length) return c.json({ error: 'Mata pelajaran ini tidak ada dalam penugasan Anda.' }, 403);
    }
    const inserted = await db.insert(behaviorRecords).values({
      studentId: parseInt(studentId),
      type,
      points: parseInt(points),
      category,
      description,
      date,
      subject: subject || null,
      recordedBy: user?.id || null,
    }).returning();
    return c.json({ 
      success: true, 
      item: { 
        ...inserted[0], 
        id: inserted[0].id.toString(), 
        studentId: inserted[0].studentId.toString() 
      } 
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// DELETE behavior record
app.delete('/api/behavior/:id', async (c) => {
  try {
    const id = parseInt(c.req.param('id'));
    const user = getAuthenticatedUser(c);
    const record = await db.select().from(behaviorRecords).where(eq(behaviorRecords.id, id)).limit(1);
    if (!record[0]) return c.json({ error: 'Catatan sikap tidak ditemukan.' }, 404);
    const student = await db.select({ classId: users.classId }).from(users).where(eq(users.id, record[0].studentId)).limit(1);
    if (!student[0]?.classId || !(await mayAccessClass(user, student[0].classId))) return c.json({ error: 'Anda tidak memiliki akses ke catatan ini.' }, 403);
    if (user?.roles.includes('teacher') && !canManageClass(user)) {
      const subjectRow = record[0].subject ? await db.select({ id: subjects.id }).from(subjects).where(eq(subjects.name, record[0].subject)).limit(1) : [];
      const assignment = subjectRow[0] && await db.select({ id: teachingAssignments.id }).from(teachingAssignments).where(and(eq(teachingAssignments.teacherId, user.id), eq(teachingAssignments.classId, student[0].classId), eq(teachingAssignments.subjectId, subjectRow[0].id))).limit(1);
      if (!assignment?.length) return c.json({ error: 'Catatan ini bukan bagian dari mata pelajaran Anda.' }, 403);
    }
    await db.delete(behaviorRecords).where(eq(behaviorRecords.id, id));
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// POST achievement
app.post('/api/achievements', async (c) => {
  try {
    const body = await c.req.json();
    const { studentId, title, level, rank, date, description } = body;
    if (!studentId || !title || !level || !rank || !date) {
      return c.json({ error: 'Missing required fields' }, 400);
    }
    const inserted = await db.insert(achievements).values({
      studentId: parseInt(studentId),
      title,
      level,
      rank,
      date,
      description: description || null
    }).returning();
    return c.json({ 
      success: true, 
      item: { 
        ...inserted[0], 
        id: inserted[0].id.toString(), 
        studentId: inserted[0].studentId.toString(), 
        description: inserted[0].description || '' 
      } 
    });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// DELETE achievement
app.delete('/api/achievements/:id', async (c) => {
  try {
    const id = parseInt(c.req.param('id'));
    await db.delete(achievements).where(eq(achievements.id, id));
    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Vite emits content-hashed file names under /assets/, so a new deploy
// produces new URLs and these files can be cached aggressively. Without
// this they were served with only a short default max-age, so repeat
// visits re-downloaded the ~678 KB JS bundle instead of reusing it.
app.use('/assets/*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'public, max-age=31536000, immutable');
});
app.use('/*', serveStatic({ root: './dist' }));
app.get('*', async (c) => c.html(await Bun.file('./dist/index.html').text()));

export default {
  port: process.env.PORT || 3000,
  fetch: app.fetch,
};
