import { drizzle } from 'drizzle-orm/bun-sqlite';
import { Database } from 'bun:sqlite';
import * as schema from './schema';

const sqlite = new Database(process.env.DATABASE_URL || 'sqlite.db');

// Runtime uses bun:sqlite, while drizzle-kit currently loads better-sqlite3.
// Keep the initial schema here so a fresh production volume can start without
// running a CLI migration that Bun cannot load.
sqlite.run(`
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'student',
    identifier TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    gender TEXT NOT NULL DEFAULT 'L',
    status TEXT NOT NULL DEFAULT 'Aktif',
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS student_login_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    pathway TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS ruas_link_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ruas_username TEXT NOT NULL,
    display_name TEXT,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS classes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    academic_year TEXT NOT NULL,
    homeroom_teacher_id INTEGER REFERENCES users(id),
    status TEXT NOT NULL DEFAULT 'Aktif',
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS user_roles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    role TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
    UNIQUE(user_id, role)
  );

  CREATE TABLE IF NOT EXISTS attendance (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    date TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'harian',
    subject TEXT,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );




  CREATE TABLE IF NOT EXISTS announcements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    class_id INTEGER REFERENCES classes(id),
    scope TEXT,
    type TEXT NOT NULL DEFAULT 'INFO',
    text TEXT NOT NULL,
    valid_from TEXT,
    valid_until TEXT,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS teaching_announcements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    class_id INTEGER NOT NULL REFERENCES classes(id),
    teacher_id INTEGER NOT NULL REFERENCES users(id),
    subject_id INTEGER NOT NULL REFERENCES subjects(id),
    type TEXT NOT NULL DEFAULT 'INFO',
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS agenda (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    class_id INTEGER REFERENCES classes(id),
    date TEXT NOT NULL,
    title TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'Kegiatan',
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS quotes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL,
    author TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS page_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS gallery_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    class_id INTEGER REFERENCES classes(id),
    title TEXT NOT NULL,
    image_url TEXT NOT NULL,
    description TEXT,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS grades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    subject TEXT NOT NULL DEFAULT 'Matematika',
    type TEXT NOT NULL,
    name TEXT NOT NULL,
    score INTEGER NOT NULL,
    semester TEXT,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS subjects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS teaching_assignments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    teacher_id INTEGER NOT NULL REFERENCES users(id),
    class_id INTEGER NOT NULL REFERENCES classes(id),
    subject_id INTEGER NOT NULL REFERENCES subjects(id),
    academic_year TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
    UNIQUE(teacher_id, class_id, subject_id, academic_year)
  );

  CREATE TABLE IF NOT EXISTS class_officers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    class_id INTEGER REFERENCES classes(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    role TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS schedules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    class_id INTEGER REFERENCES classes(id),
    teacher_id INTEGER REFERENCES users(id),
    day TEXT NOT NULL,
    subject TEXT NOT NULL,
    time_start TEXT NOT NULL,
    time_end TEXT NOT NULL,
    teacher_name TEXT,
    color TEXT NOT NULL DEFAULT 'blue',
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS schedule_change_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    schedule_id INTEGER NOT NULL REFERENCES schedules(id),
    teacher_id INTEGER NOT NULL REFERENCES users(id),
    class_id INTEGER NOT NULL REFERENCES classes(id),
    subject TEXT NOT NULL,
    requested_day TEXT NOT NULL,
    requested_time_start TEXT NOT NULL,
    requested_time_end TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    review_note TEXT,
    reviewed_by INTEGER REFERENCES users(id),
    reviewed_at INTEGER,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS teaching_journals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    teacher_id INTEGER NOT NULL REFERENCES users(id),
    class_id INTEGER NOT NULL REFERENCES classes(id),
    subject_id INTEGER NOT NULL REFERENCES subjects(id),
    schedule_id INTEGER REFERENCES schedules(id),
    date TEXT NOT NULL,
    time_start TEXT,
    time_end TEXT,
    material_covered TEXT NOT NULL,
    classroom_events TEXT,
    next_plan TEXT,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
    updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS attendance_reminder_exceptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    schedule_id INTEGER NOT NULL REFERENCES schedules(id),
    teacher_id INTEGER NOT NULL REFERENCES users(id),
    date TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
    UNIQUE(schedule_id, date)
  );

  CREATE TABLE IF NOT EXISTS behavior_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL REFERENCES users(id),
    type TEXT NOT NULL DEFAULT 'positif',
    points INTEGER NOT NULL,
    category TEXT NOT NULL,
    description TEXT NOT NULL,
    date TEXT NOT NULL,
    subject TEXT,
    recorded_by INTEGER REFERENCES users(id),
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS achievements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL REFERENCES users(id),
    title TEXT NOT NULL,
    level TEXT NOT NULL,
    rank TEXT NOT NULL,
    date TEXT NOT NULL,
    description TEXT,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS student_cases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL REFERENCES users(id),
    class_id INTEGER NOT NULL REFERENCES classes(id),
    title TEXT NOT NULL,
    category TEXT NOT NULL,
    priority TEXT NOT NULL DEFAULT 'sedang',
    status TEXT NOT NULL DEFAULT 'terbuka',
    summary TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'ringkasan',
    owner_id INTEGER NOT NULL REFERENCES users(id),
    due_date TEXT,
    created_by INTEGER NOT NULL REFERENCES users(id),
    closed_at INTEGER,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
    updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS case_updates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    case_id INTEGER NOT NULL REFERENCES student_cases(id),
    author_id INTEGER NOT NULL REFERENCES users(id),
    note TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'ringkasan',
    next_follow_up_date TEXT,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS student_activity_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL REFERENCES users(id),
    class_id INTEGER REFERENCES classes(id),
    academic_year TEXT,
    started_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
    last_seen_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
    ended_at INTEGER,
    end_reason TEXT,
    active_seconds INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS student_activity_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL REFERENCES student_activity_sessions(id),
    student_id INTEGER NOT NULL REFERENCES users(id),
    action TEXT NOT NULL,
    page TEXT,
    resource_type TEXT,
    resource_id TEXT,
    resource_title TEXT,
    metadata TEXT,
    occurred_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS student_learning_profiles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL REFERENCES users(id),
    subject TEXT NOT NULL,
    topic TEXT NOT NULL,
    concept_level INTEGER NOT NULL DEFAULT 1,
    reasoning_level INTEGER NOT NULL DEFAULT 1,
    literacy_level INTEGER NOT NULL DEFAULT 1,
    independence_level INTEGER NOT NULL DEFAULT 1,
    strengths TEXT,
    support_needs TEXT,
    updated_by INTEGER NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
    updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
    UNIQUE(student_id, subject, topic)
  );

  CREATE TABLE IF NOT EXISTS student_learning_observations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL REFERENCES users(id),
    class_id INTEGER NOT NULL REFERENCES classes(id),
    subject TEXT NOT NULL,
    topic TEXT NOT NULL,
    category TEXT NOT NULL,
    note TEXT NOT NULL,
    date TEXT NOT NULL,
    recorded_by INTEGER NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS student_learning_checkpoints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL REFERENCES users(id),
    class_id INTEGER NOT NULL REFERENCES classes(id),
    subject TEXT NOT NULL,
    topic TEXT NOT NULL,
    date TEXT NOT NULL,
    recall_level INTEGER NOT NULL DEFAULT 1,
    reasoning_level INTEGER NOT NULL DEFAULT 1,
    transfer_level INTEGER NOT NULL DEFAULT 1,
    reflection TEXT,
    recorded_by INTEGER NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS student_learning_interventions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    class_id INTEGER NOT NULL REFERENCES classes(id),
    subject TEXT NOT NULL,
    topic TEXT NOT NULL,
    title TEXT NOT NULL,
    goal TEXT NOT NULL,
    strategy TEXT NOT NULL,
    scheduled_date TEXT,
    status TEXT NOT NULL DEFAULT 'rencana',
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
    updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS student_learning_intervention_members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    intervention_id INTEGER NOT NULL REFERENCES student_learning_interventions(id),
    student_id INTEGER NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
    UNIQUE(intervention_id, student_id)
  );

  CREATE TABLE IF NOT EXISTS student_learning_intervention_evaluations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    intervention_id INTEGER NOT NULL REFERENCES student_learning_interventions(id),
    student_id INTEGER NOT NULL REFERENCES users(id),
    date TEXT NOT NULL,
    baseline_concept_level INTEGER NOT NULL,
    baseline_reasoning_level INTEGER NOT NULL,
    baseline_literacy_level INTEGER NOT NULL,
    baseline_independence_level INTEGER NOT NULL,
    final_concept_level INTEGER NOT NULL,
    final_reasoning_level INTEGER NOT NULL,
    final_literacy_level INTEGER NOT NULL,
    final_independence_level INTEGER NOT NULL,
    note TEXT,
    recorded_by INTEGER NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
    UNIQUE(intervention_id, student_id)
  );
`);

function addColumnIfMissing(table: string, column: string, definition: string) {
  const columns = sqlite.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((item) => item.name === column)) {
    sqlite.run(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
  }
}

// X1: legacy bank (assignments / assignment_classes / submissions) raw
// access. The tables may or may not exist depending on whether the
// explicit retire action has run, so every access checks first.
export const LEGACY_BANK_TABLES = ['assignments', 'assignment_classes', 'submissions'] as const;
export type LegacyBankTable = typeof LEGACY_BANK_TABLES[number];

export function legacyBankTableExists(table: LegacyBankTable): boolean {
  const row = sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { name: string } | null;
  return Boolean(row);
}

export function legacyBankCounts(): Record<LegacyBankTable, number | null> {
  const counts = {} as Record<LegacyBankTable, number | null>;
  for (const table of LEGACY_BANK_TABLES) {
    counts[table] = legacyBankTableExists(table)
      ? (sqlite.query(`SELECT COUNT(*) AS total FROM ${table}`).get() as { total: number }).total
      : null;
  }
  return counts;
}

// Full archive rows for the export file. Timestamps stay as stored
// (unix seconds); file columns keep their storage references so the
// archive still points at the PDFs in object storage after retirement.
export function readLegacyBankArchive() {
  const assignments = legacyBankTableExists('assignments')
    ? sqlite.query('SELECT * FROM assignments ORDER BY id').all() as Array<Record<string, unknown>>
    : [];
  const assignmentClasses = legacyBankTableExists('assignment_classes')
    ? sqlite.query(`SELECT ac.id, ac.assignment_id, ac.class_id, c.name AS class_name, c.academic_year AS class_academic_year, ac.created_at
        FROM assignment_classes ac LEFT JOIN classes c ON c.id = ac.class_id ORDER BY ac.id`).all() as Array<Record<string, unknown>>
    : [];
  const submissions = legacyBankTableExists('submissions')
    ? sqlite.query(`SELECT s.*, u.name AS student_name, u.identifier AS student_identifier, u.class_id AS student_class_id, c.name AS student_class_name
        FROM submissions s LEFT JOIN users u ON u.id = s.user_id LEFT JOIN classes c ON c.id = u.class_id ORDER BY s.id`).all() as Array<Record<string, unknown>>
    : [];
  return { assignments, assignmentClasses, submissions };
}

// Explicit retirement only: drops whichever bank tables still exist, in
// foreign-key-safe order, inside one transaction. Never called at
// startup or by any migration.
export function dropLegacyBankTables(): LegacyBankTable[] {
  const dropped: LegacyBankTable[] = [];
  sqlite.run('BEGIN');
  try {
    for (const table of ['submissions', 'assignment_classes', 'assignments'] as const) {
      if (legacyBankTableExists(table)) {
        sqlite.run(`DROP TABLE ${table}`);
        dropped.push(table);
      }
    }
    sqlite.run('COMMIT');
  } catch (error) {
    sqlite.run('ROLLBACK');
    throw error;
  }
  return dropped;
}

addColumnIfMissing('users', 'class_id', 'class_id INTEGER REFERENCES classes(id)');
addColumnIfMissing('users', 'ruas_username', 'ruas_username TEXT');
addColumnIfMissing('users', 'last_local_login_at', 'last_local_login_at TEXT');
addColumnIfMissing('users', 'status_reason', 'status_reason TEXT');
addColumnIfMissing('users', 'status_effective_date', 'status_effective_date TEXT');
addColumnIfMissing('users', 'student_phone', 'student_phone TEXT');
addColumnIfMissing('users', 'parent_phone', 'parent_phone TEXT');
addColumnIfMissing('student_login_events', 'link_method', 'link_method TEXT');
addColumnIfMissing('announcements', 'valid_until', 'valid_until TEXT');
// P1: public content gains an owning class + validity window. Additive
// only; legacy rows keep class_id/scope NULL ("belum ber-kelas") and are
// withheld from public pages until a manager assigns them explicitly.
addColumnIfMissing('announcements', 'class_id', 'class_id INTEGER REFERENCES classes(id)');
addColumnIfMissing('announcements', 'scope', 'scope TEXT');
addColumnIfMissing('announcements', 'valid_from', 'valid_from TEXT');
addColumnIfMissing('agenda', 'class_id', 'class_id INTEGER REFERENCES classes(id)');
addColumnIfMissing('gallery_items', 'class_id', 'class_id INTEGER REFERENCES classes(id)');
addColumnIfMissing('class_officers', 'class_id', 'class_id INTEGER REFERENCES classes(id)');
addColumnIfMissing('behavior_records', 'subject', 'subject TEXT');
addColumnIfMissing('behavior_records', 'recorded_by', 'recorded_by INTEGER REFERENCES users(id)');
addColumnIfMissing('attendance', 'subject', 'subject TEXT');
addColumnIfMissing('schedules', 'class_id', 'class_id INTEGER REFERENCES classes(id)');
addColumnIfMissing('schedules', 'teacher_id', 'teacher_id INTEGER REFERENCES users(id)');
// X1: nilai ber-semester. Additive only; legacy rows keep semester NULL
// ("belum ber-semester") until a manager assigns them explicitly.
addColumnIfMissing('grades', 'semester', 'semester TEXT');
// X1: the legacy material/assignment bank tables are no longer created at
// startup. Existing databases keep them until the explicit archive ->
// retire action drops them; a fresh database starts already retired, and
// a retired database never gets empty bank tables recreated. Column
// top-ups therefore only run while the tables still exist.
if (legacyBankTableExists('submissions')) {
  addColumnIfMissing('submissions', 'original_name', 'original_name TEXT');
  addColumnIfMissing('submissions', 'mime_type', 'mime_type TEXT');
  addColumnIfMissing('submissions', 'size_bytes', 'size_bytes INTEGER');
}
if (legacyBankTableExists('assignments')) {
  addColumnIfMissing('assignments', 'status', "status TEXT NOT NULL DEFAULT 'published'");
  addColumnIfMissing('assignments', 'file_original_name', 'file_original_name TEXT');
  addColumnIfMissing('assignments', 'file_mime_type', 'file_mime_type TEXT');
  addColumnIfMissing('assignments', 'file_size_bytes', 'file_size_bytes INTEGER');
  addColumnIfMissing('assignments', 'published_at', 'published_at INTEGER');
}

// W4: contact notes for the homeroom contact queue (additive table).
sqlite.run(`
  CREATE TABLE IF NOT EXISTS student_contact_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL REFERENCES users(id),
    class_id INTEGER NOT NULL REFERENCES classes(id),
    contact_date TEXT NOT NULL,
    target TEXT NOT NULL,
    channel TEXT NOT NULL DEFAULT 'wa',
    summary TEXT NOT NULL,
    agreement TEXT,
    follow_up_date TEXT,
    trigger_stage INTEGER,
    trigger_last_alfa_date TEXT,
    recorded_by INTEGER NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS student_development_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL REFERENCES users(id),
    class_id INTEGER NOT NULL REFERENCES classes(id),
    kind TEXT NOT NULL DEFAULT 'catatan',
    date TEXT NOT NULL,
    body TEXT NOT NULL,
    follow_up TEXT,
    follow_up_date TEXT,
    recorded_by INTEGER NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
  );
`);

// Link legacy schedules to a teacher account when the old free-text name is
// an exact match and that teacher is assigned to the same class and subject.
sqlite.run(`
  UPDATE schedules
  SET teacher_id = (
    SELECT u.id
    FROM users u
    INNER JOIN teaching_assignments ta ON ta.teacher_id = u.id AND ta.class_id = schedules.class_id
    INNER JOIN subjects s ON s.id = ta.subject_id AND s.name = schedules.subject
    WHERE lower(trim(u.name)) = lower(trim(schedules.teacher_name))
    LIMIT 1
  )
  WHERE teacher_id IS NULL AND teacher_name IS NOT NULL AND trim(teacher_name) <> ''
`);

// Older installations created `assignments` before material types existed and
// required a due date for every item. Rebuild only that legacy table so both
// assignments and downloadable materials can be saved without losing rows.
const assignmentColumns = legacyBankTableExists('assignments')
  ? sqlite.query("PRAGMA table_info('assignments')").all() as Array<{ name: string; notnull: number }>
  : [];
const assignmentHasType = assignmentColumns.some((column) => column.name === 'type');
const legacyDueDate = assignmentColumns.find((column) => column.name === 'due_date')?.notnull === 1;
if (assignmentColumns.length && (!assignmentHasType || legacyDueDate)) {
  sqlite.run('PRAGMA foreign_keys = OFF');
  sqlite.run('BEGIN');
  try {
    sqlite.run(`
      CREATE TABLE assignments_migrated (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        description TEXT,
        type TEXT NOT NULL DEFAULT 'tugas',
        status TEXT NOT NULL DEFAULT 'published',
        file_path TEXT,
        file_original_name TEXT,
        file_mime_type TEXT,
        file_size_bytes INTEGER,
        due_date INTEGER,
        published_at INTEGER,
        created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
      )
    `);
    sqlite.run(`
      INSERT INTO assignments_migrated (id, title, description, type, status, file_path, file_original_name, file_mime_type, file_size_bytes, due_date, published_at, created_at)
      SELECT id, title, description, ${assignmentHasType ? 'type' : "'tugas'"}, 'published', file_path, NULL, NULL, NULL, due_date, NULL, created_at
      FROM assignments
    `);
    sqlite.run('DROP TABLE assignments');
    sqlite.run('ALTER TABLE assignments_migrated RENAME TO assignments');
    sqlite.run('COMMIT');
  } catch (error) {
    sqlite.run('ROLLBACK');
    throw error;
  } finally {
    sqlite.run('PRAGMA foreign_keys = ON');
  }
}

const configuredClassName = (sqlite.query("SELECT value FROM page_settings WHERE key = 'class_name' LIMIT 1").get() as { value?: string } | null)?.value || 'X TKJ A';
const configuredAcademicYear = (sqlite.query("SELECT value FROM page_settings WHERE key = 'academic_year' LIMIT 1").get() as { value?: string } | null)?.value || '2026-2027';
let initialClass = sqlite.query('SELECT id FROM classes ORDER BY id LIMIT 1').get() as { id: number } | null;
if (!initialClass) {
  sqlite.query('INSERT INTO classes (name, academic_year) VALUES (?, ?)').run(configuredClassName, configuredAcademicYear);
  initialClass = sqlite.query('SELECT id FROM classes ORDER BY id LIMIT 1').get() as { id: number } | null;
}
if (initialClass) {
  sqlite.query("UPDATE users SET class_id = ? WHERE role = 'student' AND class_id IS NULL").run(initialClass.id);
  sqlite.query('UPDATE schedules SET class_id = ? WHERE class_id IS NULL').run(initialClass.id);
  if (legacyBankTableExists('assignments') && legacyBankTableExists('assignment_classes')) sqlite.query(`
    INSERT OR IGNORE INTO assignment_classes (assignment_id, class_id)
    SELECT assignments.id, ?
    FROM assignments
    WHERE NOT EXISTS (
      SELECT 1 FROM assignment_classes
      WHERE assignment_classes.assignment_id = assignments.id
    )
  `).run(initialClass.id);
}
export const db = drizzle(sqlite, { schema });
