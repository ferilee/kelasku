import { sqliteTable, text, integer, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const users = sqliteTable('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  role: text('role', { enum: ['admin', 'teacher', 'counselor', 'student'] }).notNull().default('student'),
  identifier: text('identifier').notNull().unique(), // email for admin, NIS for student
  passwordHash: text('password_hash').notNull(),
  // The student's RUAS username, recorded by the homeroom teacher. This is
  // the only mapping key between a RUAS account and this row: RUAS knows
  // students by username alone (its participant identity_key IS the
  // username), and the RUAS username pattern (nama_jurusan) cannot be
  // derived from the NIS. Null = not yet linked to a RUAS account.
  ruasUsername: text('ruas_username'),
  // ISO timestamp of the student's most recent successful sign-in through
  // the legacy local-password fallback during the transition window.
  // Feeds the homeroom watchlist; RUAS sign-ins never touch it.
  lastLocalLoginAt: text('last_local_login_at'),
  gender: text('gender', { enum: ['L', 'P'] }).notNull().default('L'),
  status: text('status', { enum: ['Aktif', 'Nonaktif'] }).notNull().default('Aktif'),
  // W1 status siswa bermakna: why a student became Nonaktif and from which
  // date (YYYY-MM-DD) they stopped being a student of the class. The
  // effective date is the FIRST day they are no longer a student, so
  // attendance on/after it must not exist or be counted. Both stay null
  // for Aktif students; reactivating clears them.
  statusReason: text('status_reason', { enum: ['mengundurkan_diri', 'pindah', 'lulus', 'lainnya'] }),
  statusEffectiveDate: text('status_effective_date'),
  // W4: optional WhatsApp numbers recorded by the homeroom teacher, used
  // only to build a wa.me link from the contact queue. Null = not recorded,
  // and no link is shown. Never derived from the NIS/identifier.
  studentPhone: text('student_phone'),
  parentPhone: text('parent_phone'),
  classId: integer('class_id'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

// One row per successful student sign-in, recording only which pathway was
// used ('ruas' or 'local-fallback'). Passwords are never recorded anywhere.
// linkMethod is set only on the first RUAS sign-in that linked the account
// automatically: 'auto-name' (unique display-name match) or 'auto-pattern'
// (unique nama_jurusan username-pattern match). Ordinary mapped sign-ins
// and wali-entered links leave it null.
export const studentLoginEvents = sqliteTable('student_login_events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').notNull().references(() => users.id),
  pathway: text('pathway', { enum: ['ruas', 'local-fallback'] }).notNull(),
  linkMethod: text('link_method'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

// One row per RUAS sign-in whose credentials RUAS verified but that could
// not be linked to any local student row (no match, or an ambiguous one).
// Only the verified username and the RUAS display name are kept — never a
// password — so the homeroom teacher can link the account with one click
// from the watchlist instead of retyping usernames.
export const ruasLinkAttempts = sqliteTable('ruas_link_attempts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  ruasUsername: text('ruas_username').notNull(),
  displayName: text('display_name'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const classes = sqliteTable('classes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  academicYear: text('academic_year').notNull(),
  homeroomTeacherId: integer('homeroom_teacher_id'),
  status: text('status', { enum: ['Aktif', 'Nonaktif'] }).notNull().default('Aktif'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const userRoles = sqliteTable('user_roles', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').notNull().references(() => users.id),
  role: text('role', { enum: ['admin', 'homeroom', 'teacher', 'counselor'] }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const teachingAssignments = sqliteTable('teaching_assignments', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  teacherId: integer('teacher_id').notNull().references(() => users.id),
  classId: integer('class_id').notNull().references(() => classes.id),
  subjectId: integer('subject_id').notNull().references(() => subjects.id),
  academicYear: text('academic_year').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const attendance = sqliteTable('attendance', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').notNull().references(() => users.id),
  date: text('date').notNull(), // YYYY-MM-DD
  type: text('type').notNull().default('harian'), // harian, dhuha, dzuhur
  subject: text('subject'), // required for type: mapel
  status: text('status').notNull(), // Hadir, Sakit, Izin, Alfa, Berjamaah, Munfarid, Berhalangan
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const assignments = sqliteTable('assignments', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  description: text('description'),
  type: text('type').notNull().default('tugas'), // 'tugas' or 'materi'
  status: text('status', { enum: ['draft', 'published', 'archived'] }).notNull().default('published'),
  filePath: text('file_path'),
  fileOriginalName: text('file_original_name'),
  fileMimeType: text('file_mime_type'),
  fileSizeBytes: integer('file_size_bytes'),
  dueDate: integer('due_date', { mode: 'timestamp' }),
  publishedAt: integer('published_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const assignmentClasses = sqliteTable('assignment_classes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  assignmentId: integer('assignment_id').notNull().references(() => assignments.id),
  classId: integer('class_id').notNull().references(() => classes.id),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const submissions = sqliteTable('submissions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  assignmentId: integer('assignment_id').notNull().references(() => assignments.id),
  userId: integer('user_id').notNull().references(() => users.id),
  filePath: text('file_path').notNull(),
  originalName: text('original_name'),
  mimeType: text('mime_type'),
  sizeBytes: integer('size_bytes'),
  grade: integer('grade'),
  submittedAt: integer('submitted_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const announcements = sqliteTable('announcements', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  // P1: explicit audience. 'sekolah' shows on every class page (classId
  // null); 'kelas' shows only on its class. Legacy rows have scope and
  // classId null = not yet assigned, hidden publicly until a manager
  // assigns them, never silently attributed to a class.
  classId: integer('class_id').references(() => classes.id),
  scope: text('scope', { enum: ['sekolah', 'kelas'] }),
  type: text('type', { enum: ['PENTING', 'INFO', 'SELAMAT'] }).notNull().default('INFO'),
  text: text('text').notNull(),
  // Optional first/last day (YYYY-MM-DD) shown publicly, inclusive.
  // Null means unbounded on that side.
  validFrom: text('valid_from'),
  validUntil: text('valid_until'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const teachingAnnouncements = sqliteTable('teaching_announcements', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  classId: integer('class_id').notNull().references(() => classes.id),
  teacherId: integer('teacher_id').notNull().references(() => users.id),
  subjectId: integer('subject_id').notNull().references(() => subjects.id),
  type: text('type', { enum: ['PENTING', 'INFO', 'SELAMAT'] }).notNull().default('INFO'),
  text: text('text').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const agenda = sqliteTable('agenda', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  // P1: owning class; null = legacy row not yet assigned (management only).
  classId: integer('class_id').references(() => classes.id),
  date: text('date').notNull(), // ISO YYYY-MM-DD for new rows; legacy free text e.g. "15 Okt"
  title: text('title').notNull(),
  type: text('type').notNull().default('Kegiatan'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const quotes = sqliteTable('quotes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  text: text('text').notNull(),
  author: text('author').notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const pageSettings = sqliteTable('page_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const galleryItems = sqliteTable('gallery_items', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  classId: integer('class_id').references(() => classes.id),
  title: text('title').notNull(),
  imageUrl: text('image_url').notNull(),
  description: text('description'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const grades = sqliteTable('grades', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').notNull().references(() => users.id),
  subject: text('subject').notNull().default('Matematika'),
  type: text('type').notNull(), // 'Tugas', 'Ulangan', 'PTS', 'PAS'
  name: text('name').notNull(), // e.g. 'Tugas 1', 'Ulangan Harian 1'
  score: integer('score').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const subjects = sqliteTable('subjects', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull().unique(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const classOfficers = sqliteTable('class_officers', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  classId: integer('class_id').references(() => classes.id),
  userId: integer('user_id').notNull().references(() => users.id),
  role: text('role').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const schedules = sqliteTable('schedules', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  classId: integer('class_id').notNull().references(() => classes.id),
  teacherId: integer('teacher_id').references(() => users.id),
  day: text('day').notNull(), // 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'
  subject: text('subject').notNull(),
  timeStart: text('time_start').notNull(), // e.g. "07:00"
  timeEnd: text('time_end').notNull(), // e.g. "08:30"
  teacherName: text('teacher_name'), // e.g. "Feri Dwi Hermawan, S.Pd."
  color: text('color').notNull().default('blue'), // e.g. "blue", "emerald", "amber", "rose", "indigo", "violet"
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const scheduleChangeRequests = sqliteTable('schedule_change_requests', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  scheduleId: integer('schedule_id').notNull().references(() => schedules.id),
  teacherId: integer('teacher_id').notNull().references(() => users.id),
  classId: integer('class_id').notNull().references(() => classes.id),
  subject: text('subject').notNull(),
  requestedDay: text('requested_day').notNull(),
  requestedTimeStart: text('requested_time_start').notNull(),
  requestedTimeEnd: text('requested_time_end').notNull(),
  reason: text('reason').notNull(),
  status: text('status', { enum: ['pending', 'approved', 'rejected'] }).notNull().default('pending'),
  reviewNote: text('review_note'),
  reviewedBy: integer('reviewed_by').references(() => users.id),
  reviewedAt: integer('reviewed_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const teachingJournals = sqliteTable('teaching_journals', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  teacherId: integer('teacher_id').notNull().references(() => users.id),
  classId: integer('class_id').notNull().references(() => classes.id),
  subjectId: integer('subject_id').notNull().references(() => subjects.id),
  scheduleId: integer('schedule_id').references(() => schedules.id),
  date: text('date').notNull(),
  timeStart: text('time_start'),
  timeEnd: text('time_end'),
  materialCovered: text('material_covered').notNull(),
  classroomEvents: text('classroom_events'),
  nextPlan: text('next_plan'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const attendanceReminderExceptions = sqliteTable('attendance_reminder_exceptions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  scheduleId: integer('schedule_id').notNull().references(() => schedules.id),
  teacherId: integer('teacher_id').notNull().references(() => users.id),
  date: text('date').notNull(), // YYYY-MM-DD
  reason: text('reason').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const behaviorRecords = sqliteTable('behavior_records', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  studentId: integer('student_id').notNull().references(() => users.id),
  type: text('type', { enum: ['positif', 'negatif'] }).notNull().default('positif'),
  points: integer('points').notNull(),
  category: text('category').notNull(), // e.g. 'Kedisiplinan', 'Kerapian', 'Sopan Santun', 'Tanggung Jawab', 'Prestasi'
  description: text('description').notNull(),
  date: text('date').notNull(), // YYYY-MM-DD
  subject: text('subject'),
  recordedBy: integer('recorded_by').references(() => users.id),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const achievements = sqliteTable('achievements', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  studentId: integer('student_id').notNull().references(() => users.id),
  title: text('title').notNull(), // e.g. 'Juara 1 Lomba Cerdas Cermat'
  level: text('level').notNull(), // e.g. 'Kabupaten', 'Provinsi', 'Nasional'
  rank: text('rank').notNull(), // e.g. 'Juara 1', 'Juara 2', 'Juara 3'
  date: text('date').notNull(), // YYYY-MM-DD
  description: text('description'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const studentCases = sqliteTable('student_cases', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  studentId: integer('student_id').notNull().references(() => users.id),
  classId: integer('class_id').notNull().references(() => classes.id),
  title: text('title').notNull(),
  category: text('category').notNull(),
  priority: text('priority', { enum: ['rendah', 'sedang', 'tinggi', 'mendesak'] }).notNull().default('sedang'),
  status: text('status', { enum: ['terbuka', 'ditangani', 'selesai'] }).notNull().default('terbuka'),
  summary: text('summary').notNull(),
  visibility: text('visibility', { enum: ['ringkasan', 'sensitif'] }).notNull().default('ringkasan'),
  ownerId: integer('owner_id').notNull().references(() => users.id),
  dueDate: text('due_date'),
  createdBy: integer('created_by').notNull().references(() => users.id),
  closedAt: integer('closed_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const caseUpdates = sqliteTable('case_updates', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  caseId: integer('case_id').notNull().references(() => studentCases.id),
  authorId: integer('author_id').notNull().references(() => users.id),
  note: text('note').notNull(),
  visibility: text('visibility', { enum: ['ringkasan', 'sensitif'] }).notNull().default('ringkasan'),
  nextFollowUpDate: text('next_follow_up_date'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const studentActivitySessions = sqliteTable('student_activity_sessions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  studentId: integer('student_id').notNull().references(() => users.id),
  classId: integer('class_id').references(() => classes.id),
  academicYear: text('academic_year'),
  startedAt: integer('started_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
  lastSeenAt: integer('last_seen_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
  endedAt: integer('ended_at', { mode: 'timestamp' }),
  endReason: text('end_reason'),
  activeSeconds: integer('active_seconds').notNull().default(0),
});

export const studentActivityLogs = sqliteTable('student_activity_logs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  sessionId: integer('session_id').notNull().references(() => studentActivitySessions.id),
  studentId: integer('student_id').notNull().references(() => users.id),
  action: text('action', { enum: ['login', 'logout', 'page_view', 'material_opened', 'material_downloaded', 'assignment_opened', 'assignment_submitted'] }).notNull(),
  page: text('page'),
  resourceType: text('resource_type'),
  resourceId: text('resource_id'),
  resourceTitle: text('resource_title'),
  metadata: text('metadata'),
  occurredAt: integer('occurred_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const studentLearningProfiles = sqliteTable('student_learning_profiles', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  studentId: integer('student_id').notNull().references(() => users.id),
  subject: text('subject').notNull(),
  topic: text('topic').notNull(),
  conceptLevel: integer('concept_level').notNull().default(1),
  reasoningLevel: integer('reasoning_level').notNull().default(1),
  literacyLevel: integer('literacy_level').notNull().default(1),
  independenceLevel: integer('independence_level').notNull().default(1),
  strengths: text('strengths'),
  supportNeeds: text('support_needs'),
  updatedBy: integer('updated_by').notNull().references(() => users.id),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
}, (table) => ({
  studentSubjectTopicUnique: uniqueIndex('student_learning_profiles_student_subject_topic').on(table.studentId, table.subject, table.topic),
}));

export const studentLearningObservations = sqliteTable('student_learning_observations', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  studentId: integer('student_id').notNull().references(() => users.id),
  classId: integer('class_id').notNull().references(() => classes.id),
  subject: text('subject').notNull(),
  topic: text('topic').notNull(),
  category: text('category').notNull(),
  note: text('note').notNull(),
  date: text('date').notNull(),
  recordedBy: integer('recorded_by').notNull().references(() => users.id),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});


export const studentLearningCheckpoints = sqliteTable('student_learning_checkpoints', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  studentId: integer('student_id').notNull().references(() => users.id),
  classId: integer('class_id').notNull().references(() => classes.id),
  subject: text('subject').notNull(),
  topic: text('topic').notNull(),
  date: text('date').notNull(),
  recallLevel: integer('recall_level').notNull().default(1),
  reasoningLevel: integer('reasoning_level').notNull().default(1),
  transferLevel: integer('transfer_level').notNull().default(1),
  reflection: text('reflection'),
  recordedBy: integer('recorded_by').notNull().references(() => users.id),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const studentLearningInterventions = sqliteTable('student_learning_interventions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  classId: integer('class_id').notNull().references(() => classes.id),
  subject: text('subject').notNull(),
  topic: text('topic').notNull(),
  title: text('title').notNull(),
  goal: text('goal').notNull(),
  strategy: text('strategy').notNull(),
  scheduledDate: text('scheduled_date'),
  status: text('status').notNull().default('rencana'),
  createdBy: integer('created_by').notNull().references(() => users.id),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

export const studentLearningInterventionMembers = sqliteTable('student_learning_intervention_members', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  interventionId: integer('intervention_id').notNull().references(() => studentLearningInterventions.id),
  studentId: integer('student_id').notNull().references(() => users.id),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
}, (table) => ({
  interventionStudentUnique: uniqueIndex('student_learning_intervention_member_unique').on(table.interventionId, table.studentId),
}));

export const studentLearningInterventionEvaluations = sqliteTable('student_learning_intervention_evaluations', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  interventionId: integer('intervention_id').notNull().references(() => studentLearningInterventions.id),
  studentId: integer('student_id').notNull().references(() => users.id),
  date: text('date').notNull(),
  baselineConceptLevel: integer('baseline_concept_level').notNull(),
  baselineReasoningLevel: integer('baseline_reasoning_level').notNull(),
  baselineLiteracyLevel: integer('baseline_literacy_level').notNull(),
  baselineIndependenceLevel: integer('baseline_independence_level').notNull(),
  finalConceptLevel: integer('final_concept_level').notNull(),
  finalReasoningLevel: integer('final_reasoning_level').notNull(),
  finalLiteracyLevel: integer('final_literacy_level').notNull(),
  finalIndependenceLevel: integer('final_independence_level').notNull(),
  note: text('note'),
  recordedBy: integer('recorded_by').notNull().references(() => users.id),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
}, (table) => ({
  interventionStudentUnique: uniqueIndex('student_learning_intervention_evaluation_unique').on(table.interventionId, table.studentId),
}));

// W4: light contact notes from the homeroom "antrean hubungi" (SOP ladder).
// One row per contact with the student, a parent, or BK/kesiswaan. The
// trigger fields remember which alpha signal the contact answered, so the
// same signal can quiet down until a new Alfa or the follow-up date passes.
export const studentContactNotes = sqliteTable('student_contact_notes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  studentId: integer('student_id').notNull().references(() => users.id),
  classId: integer('class_id').notNull().references(() => classes.id),
  contactDate: text('contact_date').notNull(), // YYYY-MM-DD
  target: text('target', { enum: ['murid', 'orang_tua', 'bk'] }).notNull(),
  channel: text('channel', { enum: ['wa', 'telepon', 'tatap_muka', 'lainnya'] }).notNull().default('wa'),
  summary: text('summary').notNull(),
  agreement: text('agreement'),
  followUpDate: text('follow_up_date'), // YYYY-MM-DD
  triggerStage: integer('trigger_stage'), // 0 pantau tren, 1, 2, 3
  triggerLastAlfaDate: text('trigger_last_alfa_date'),
  recordedBy: integer('recorded_by').notNull().references(() => users.id),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});

// W5: satu Perkembangan per siswa. Catatan baru dari formulir gabungan
// tinggal di tabel aditif ini; data lama Perkembangan Belajar, intervensi,
// Aktivitas Belajar, dan catatan kontak W4 tetap di tabel asalnya dan hanya
// dibaca untuk linimasa gabungan — tidak diubah, tidak dipindah.
export const studentDevelopmentNotes = sqliteTable('student_development_notes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  studentId: integer('student_id').notNull().references(() => users.id),
  classId: integer('class_id').notNull().references(() => classes.id),
  kind: text('kind', { enum: ['catatan', 'observasi', 'intervensi', 'tindak_lanjut'] }).notNull().default('catatan'),
  date: text('date').notNull(), // YYYY-MM-DD
  body: text('body').notNull(),
  followUp: text('follow_up'),
  followUpDate: text('follow_up_date'), // YYYY-MM-DD
  recordedBy: integer('recorded_by').notNull().references(() => users.id),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
});
