// S1: student tab aliases and the "berkabar izin" WhatsApp link builder.
// Pure helpers so they can be unit-tested without rendering the dashboard.
//
// The old twin tabs Tugas (assignments) and Materi (materials) both showed
// the same SIMAK bridge card; they are now one "Belajar" tab. Any old tab
// id or ?tab= value for them resolves to Belajar, so no link dies.
export type StudentTab = 'dashboard' | 'belajar' | 'presensi' | 'schedule' | 'behavior';

const TAB_ALIASES: Record<string, StudentTab> = {
  dashboard: 'dashboard',
  beranda: 'dashboard',
  belajar: 'belajar',
  assignments: 'belajar',
  tugas: 'belajar',
  materials: 'belajar',
  materi: 'belajar',
  presensi: 'presensi',
  kehadiran: 'presensi',
  schedule: 'schedule',
  jadwal: 'schedule',
  behavior: 'behavior',
  sikap: 'behavior',
};

export function resolveStudentTab(value: string | null | undefined): StudentTab {
  if (!value) return 'dashboard';
  return TAB_ALIASES[value.trim().toLowerCase()] || 'dashboard';
}

// Builds the wa.me link for a leave (izin/sakit) message to the homeroom
// teacher. Returns null when no number is stored, so the UI can explain
// honestly instead of linking nowhere. The text is a polite template the
// student edits in WhatsApp before sending; nothing is sent automatically.
export function buildLeaveWhatsappUrl(input: {
  phone: string | null | undefined;
  studentName: string;
  className: string;
  homeroomName?: string | null;
}): string | null {
  const digits = (input.phone || '').replace(/\D/g, '');
  if (!/^62\d{8,13}$/.test(digits)) return null;
  const greeting = input.homeroomName ? `Assalamu'alaikum, ${input.homeroomName}.` : "Assalamu'alaikum, Bapak/Ibu Wali Kelas.";
  const text = [
    greeting,
    `Saya ${input.studentName} dari kelas ${input.className}.`,
    'Saya izin tidak masuk sekolah hari ini karena (tulis alasan di sini).',
    'Perkiraan saya kembali masuk pada (tulis tanggal di sini).',
    'Terima kasih atas pengertiannya.',
  ].join('\n');
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
}
