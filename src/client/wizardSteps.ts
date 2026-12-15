// Definisi shell Wizard Hibrida WebKelas (Tahap 1).
//
// Berkas ini hanya memuat metadata langkah/subpanel dan fungsi murni untuk:
// - memetakan keadaan navigasi lama (tab + substate) ke posisi wizard,
// - membaca parameter URL kanonik `step`/`sub`/`utility` menjadi keadaan
//   navigasi awal.
//
// State lama (activeTab dan kawan-kawan) tetap menjadi adapter internal di
// Dashboard.tsx; tidak ada logika panel yang tinggal di sini. Indikator
// langkah pada Tahap 1 bersifat navigasi (aktif/terkunjungi) — status
// kelengkapan dari data adalah pekerjaan Tahap 2 dan sengaja tidak
// didefinisikan di berkas ini.

export type WizardMode = 'homeroom' | 'teaching';

export interface WizardNavState {
  tab: string;
  workspaceView: 'overview' | 'schedule' | 'journal' | 'reminders';
  studentView: 'roster' | 'progress' | 'followup';
  settingsView: 'overview' | 'teaching' | 'landing' | 'gallery' | 'officers' | 'profile';
  academicSubTab: 'grades' | 'schedule';
  behaviorSubTab: 'sikap' | 'prestasi';
  monitoringSubTab: 'cases' | 'activity';
  reportCategory: 'attendance' | 'grades' | 'behavior';
  teachingReportCategory: 'grades' | 'behavior' | 'attendance';
}

export type WizardNavPatch = Partial<WizardNavState>;

// Gerbang visibilitas subpanel, dievaluasi di Dashboard terhadap peran/mode:
// - always: selalu tampil pada shell mode pemiliknya
// - admin: hanya peran admin
// - staff: peran yang boleh melihat profil belajar (admin/guru/BK)
// - staffNotTeacher: staff selain guru pengajar (Kasus Pembinaan)
// - manageStudents: pengelola siswa (admin) — gerbang Panel Pantauan RUAS
// - teachingOnly: hanya saat Mode Pengajar aktif
export type WizardSubGate = 'always' | 'admin' | 'staff' | 'staffNotTeacher' | 'manageStudents' | 'teachingOnly';

export interface WizardSub {
  id: string;
  label: string;
  target: WizardNavPatch;
  anchor?: string;
  gate: WizardSubGate;
  // Kelompok chip opsional (perampingan navigasi): sub yang berurutan dan
  // berbagi nama kelompok yang sama dirender sebagai satu chip kelompok
  // dengan baris anggota lapis kedua. Target state tidak berubah.
  group?: string;
}

export interface WizardStep {
  id: string;
  label: string;
  description: string;
  subs: WizardSub[];
}

export const KNOWN_TABS = [
  'workspace',
  'dashboard',
  'students',
  'perkembangan',
  'attendance',
  'reports',
  'monitoring',
  'academic',
  'teaching-attendance',
  'teaching-reports',
  'behavior',
  'settings',
] as const;

// W5: menu Mode Perwalian yang datar dan ramping — tujuh tujuan kerja,
// bukan stepper lima langkah. Setiap fitur lama tetap punya rumah:
// Hari Ini (Beranda/Ringkasan/Pengingat), Presensi (+ rekap pola alfa),
// Siswa (daftar, Pantauan RUAS, Sikap, Prestasi), Perkembangan (satu
// linimasa gabungan + Kasus Pembinaan), Kelas (jadwal dan konten publik),
// Laporan (nilai rapor dan laporan), lalu Pengaturan Sistem sebagai
// utilitas di luar menu utama.
export const HOMEROOM_STEPS: WizardStep[] = [
  {
    id: 'hari-ini',
    label: 'Hari Ini',
    description: 'Kondisi kelas dan pekerjaan berikutnya',
    subs: [
      { id: 'beranda', label: 'Hari Ini', target: { tab: 'workspace', workspaceView: 'overview' }, gate: 'always' },
      { id: 'ringkasan', label: 'Ringkasan Kelas', target: { tab: 'dashboard' }, gate: 'always' },
      { id: 'pengingat', label: 'Pengingat', target: { tab: 'workspace', workspaceView: 'reminders' }, gate: 'always' },
    ],
  },
  {
    id: 'presensi',
    label: 'Presensi',
    description: 'Presensi harian, ibadah, dan rekap pola alfa',
    subs: [
      { id: 'presensi', label: 'Presensi', target: { tab: 'attendance' }, gate: 'admin' },
      { id: 'rekap-pola', label: 'Rekap Pola Alfa', target: { tab: 'reports', reportCategory: 'attendance' }, gate: 'admin' },
    ],
  },
  {
    id: 'siswa',
    label: 'Siswa',
    description: 'Data siswa, akun RUAS, sikap, dan prestasi',
    subs: [
      { id: 'daftar', label: 'Daftar Siswa', target: { tab: 'students', studentView: 'roster' }, gate: 'always' },
      { id: 'pantauan-ruas', label: 'Pantauan RUAS', target: { tab: 'students', studentView: 'roster' }, anchor: 'pantauan-login-ruas', gate: 'manageStudents' },
      { id: 'sikap', label: 'Sikap', target: { tab: 'behavior', behaviorSubTab: 'sikap' }, gate: 'admin' },
      { id: 'prestasi', label: 'Prestasi', target: { tab: 'behavior', behaviorSubTab: 'prestasi' }, gate: 'admin' },
    ],
  },
  {
    id: 'perkembangan',
    label: 'Perkembangan',
    description: 'Satu linimasa perkembangan per siswa dan kasus pembinaan',
    subs: [
      { id: 'perkembangan', label: 'Perkembangan', target: { tab: 'perkembangan' }, gate: 'staff' },
      { id: 'kasus', label: 'Kasus Pembinaan', target: { tab: 'monitoring', monitoringSubTab: 'cases' }, gate: 'staffNotTeacher' },
    ],
  },
  {
    id: 'kelas',
    label: 'Kelas',
    description: 'Jadwal, pengumuman, dan konten halaman publik',
    subs: [
      { id: 'jadwal', label: 'Jadwal & Kalender Kelas', target: { tab: 'academic', academicSubTab: 'schedule' }, gate: 'admin' },
      { id: 'pengumuman', label: 'Pengumuman', target: { tab: 'settings', settingsView: 'landing' }, anchor: 'settings-announcements', gate: 'admin' },
      { id: 'agenda', label: 'Agenda', target: { tab: 'settings', settingsView: 'landing' }, anchor: 'settings-agenda', gate: 'admin' },
      { id: 'pengurus', label: 'Pengurus Kelas', target: { tab: 'settings', settingsView: 'officers' }, gate: 'admin' },
      { id: 'galeri', label: 'Galeri', target: { tab: 'settings', settingsView: 'gallery' }, gate: 'admin' },
      { id: 'profil', label: 'Profil Kelas', target: { tab: 'settings', settingsView: 'profile' }, gate: 'admin' },
      { id: 'konten', label: 'Konten Utama', target: { tab: 'settings', settingsView: 'landing' }, anchor: 'settings-hero', gate: 'admin' },
      { id: 'pengaturan', label: 'Aksi Cepat', target: { tab: 'settings', settingsView: 'overview' }, gate: 'admin' },
    ],
  },
  {
    id: 'laporan',
    label: 'Laporan',
    description: 'Rekap nilai rapor dan laporan kelas',
    subs: [
      { id: 'rekap-rapor', label: 'Rekap Nilai Rapor', target: { tab: 'academic', academicSubTab: 'grades' }, gate: 'always' },
      { id: 'laporan-presensi', label: 'Laporan Presensi', target: { tab: 'reports', reportCategory: 'attendance' }, gate: 'admin' },
      { id: 'laporan-nilai', label: 'Laporan Nilai', target: { tab: 'reports', reportCategory: 'grades' }, gate: 'admin' },
      { id: 'laporan-sikap', label: 'Laporan Sikap', target: { tab: 'reports', reportCategory: 'behavior' }, gate: 'admin' },
    ],
  },
];

export const TEACHING_STEPS: WizardStep[] = [
  {
    id: 'konteks',
    label: 'Konteks & Jadwal',
    description: 'Kelas, mata pelajaran, dan jadwal mengajar',
    subs: [
      { id: 'beranda', label: 'Beranda', target: { tab: 'workspace', workspaceView: 'overview' }, gate: 'always' },
      { id: 'jadwal', label: 'Jadwal Mengajar', target: { tab: 'workspace', workspaceView: 'schedule' }, gate: 'always' },
      { id: 'jadwal-kelas', label: 'Jadwal & Kalender Kelas', target: { tab: 'academic', academicSubTab: 'schedule' }, gate: 'always' },
      { id: 'ringkasan', label: 'Ringkasan Kelas', target: { tab: 'dashboard' }, gate: 'always' },
      { id: 'pengingat', label: 'Pengingat', target: { tab: 'workspace', workspaceView: 'reminders' }, gate: 'always' },
    ],
  },
  {
    id: 'kelas',
    label: 'Kelas Berlangsung',
    description: 'Jembatan SIMAK, presensi, dan pendampingan kelas',
    subs: [
      { id: 'simak', label: 'Jembatan SIMAK', target: { tab: 'academic', academicSubTab: 'grades' }, gate: 'always' },
      { id: 'siswa', label: 'Daftar Siswa', target: { tab: 'students', studentView: 'roster' }, gate: 'always', group: 'Siswa & Pendampingan' },
      { id: 'perkembangan', label: 'Perkembangan Belajar', target: { tab: 'students', studentView: 'progress' }, gate: 'staff', group: 'Siswa & Pendampingan' },
      { id: 'tindak-lanjut', label: 'Tindak Lanjut', target: { tab: 'students', studentView: 'followup' }, gate: 'staff', group: 'Siswa & Pendampingan' },
      { id: 'aktivitas', label: 'Aktivitas Belajar', target: { tab: 'monitoring', monitoringSubTab: 'activity' }, gate: 'staff', group: 'Siswa & Pendampingan' },
      { id: 'presensi-mapel', label: 'Presensi Mapel', target: { tab: 'teaching-attendance' }, gate: 'always' },
      { id: 'sikap', label: 'Penilaian Sikap', target: { tab: 'behavior', behaviorSubTab: 'sikap' }, gate: 'always' },
    ],
  },
  {
    id: 'dokumentasi',
    label: 'Dokumentasi & Laporan',
    description: 'Jurnal mengajar dan laporan pembelajaran',
    subs: [
      { id: 'jurnal', label: 'Jurnal Mengajar', target: { tab: 'workspace', workspaceView: 'journal' }, gate: 'always' },
      { id: 'laporan-simak', label: 'Nilai Proses di SIMAK', target: { tab: 'teaching-reports', teachingReportCategory: 'grades' }, gate: 'always' },
      { id: 'laporan-sikap', label: 'Laporan Sikap', target: { tab: 'teaching-reports', teachingReportCategory: 'behavior' }, gate: 'always' },
      { id: 'laporan-presensi', label: 'Rekap Presensi', target: { tab: 'teaching-reports', teachingReportCategory: 'attendance' }, gate: 'always' },
    ],
  },
];

// Utilitas Pengaturan Sistem berada di luar stepper karena mengelola data
// lintas kelas (Master Kelas, Guru & BK, Penugasan Mengajar).
export const UTILITY_STEP: WizardStep = {
  id: 'sistem',
  label: 'Pengaturan Sistem',
  description: 'Master kelas, akun guru & BK, dan penugasan mengajar',
  subs: [
    { id: 'kelas-guru', label: 'Kelas & Guru', target: { tab: 'settings', settingsView: 'teaching' }, gate: 'admin' },
    { id: 'pengaturan', label: 'Pengaturan Kelas', target: { tab: 'settings', settingsView: 'overview' }, gate: 'teachingOnly' },
  ],
};

export function wizardStepsForMode(mode: WizardMode): WizardStep[] {
  return mode === 'teaching' ? TEACHING_STEPS : HOMEROOM_STEPS;
}

export function findWizardSub(step: WizardStep | undefined, subId: string | null | undefined): WizardSub | undefined {
  if (!step || !subId) return undefined;
  return step.subs.find((sub) => sub.id === subId);
}

export function findWizardStep(mode: WizardMode, stepId: string): WizardStep | undefined {
  if (stepId === UTILITY_STEP.id) return UTILITY_STEP;
  return wizardStepsForMode(mode).find((step) => step.id === stepId);
}

export interface WizardPosition {
  area: 'wizard' | 'utility';
  stepId: string;
  subId: string | null;
}

// Menurunkan posisi wizard dari keadaan navigasi lama. Fungsi ini murni
// presentasi: ia tidak mengubah state dan tidak menilai kelengkapan data.
export function deriveWizardPosition(mode: WizardMode, nav: WizardNavState): WizardPosition {
  if (nav.tab === 'settings' && nav.settingsView === 'teaching') {
    return { area: 'utility', stepId: 'sistem', subId: 'kelas-guru' };
  }
  if (mode === 'teaching') {
    switch (nav.tab) {
      case 'workspace':
        if (nav.workspaceView === 'schedule') return { area: 'wizard', stepId: 'konteks', subId: 'jadwal' };
        if (nav.workspaceView === 'journal') return { area: 'wizard', stepId: 'dokumentasi', subId: 'jurnal' };
        if (nav.workspaceView === 'reminders') return { area: 'wizard', stepId: 'konteks', subId: 'pengingat' };
        return { area: 'wizard', stepId: 'konteks', subId: 'beranda' };
      case 'dashboard':
        return { area: 'wizard', stepId: 'konteks', subId: 'ringkasan' };
      case 'students':
        if (nav.studentView === 'progress') return { area: 'wizard', stepId: 'kelas', subId: 'perkembangan' };
        if (nav.studentView === 'followup') return { area: 'wizard', stepId: 'kelas', subId: 'tindak-lanjut' };
        return { area: 'wizard', stepId: 'kelas', subId: 'siswa' };
      case 'teaching-attendance':
        return { area: 'wizard', stepId: 'kelas', subId: 'presensi-mapel' };
      case 'behavior':
        return { area: 'wizard', stepId: 'kelas', subId: 'sikap' };
      case 'monitoring':
        return nav.monitoringSubTab === 'activity'
          ? { area: 'wizard', stepId: 'kelas', subId: 'aktivitas' }
          : { area: 'wizard', stepId: 'kelas', subId: null };
      case 'academic':
        return nav.academicSubTab === 'schedule'
          ? { area: 'wizard', stepId: 'konteks', subId: 'jadwal-kelas' }
          : { area: 'wizard', stepId: 'kelas', subId: 'simak' };
      case 'teaching-reports':
        if (nav.teachingReportCategory === 'behavior') return { area: 'wizard', stepId: 'dokumentasi', subId: 'laporan-sikap' };
        if (nav.teachingReportCategory === 'attendance') return { area: 'wizard', stepId: 'dokumentasi', subId: 'laporan-presensi' };
        return { area: 'wizard', stepId: 'dokumentasi', subId: 'laporan-simak' };
      case 'settings':
        return { area: 'utility', stepId: 'sistem', subId: 'pengaturan' };
      default:
        return { area: 'wizard', stepId: 'konteks', subId: null };
    }
  }
  switch (nav.tab) {
    case 'workspace':
      if (nav.workspaceView === 'reminders') return { area: 'wizard', stepId: 'hari-ini', subId: 'pengingat' };
      if (nav.workspaceView === 'schedule') return { area: 'wizard', stepId: 'kelas', subId: 'jadwal' };
      // Tampilan jurnal pada Mode Perwalian adalah pantauan dari Hari Ini;
      // pekerjaan jurnalnya sendiri berada pada shell Pengajar.
      return { area: 'wizard', stepId: 'hari-ini', subId: 'beranda' };
    case 'dashboard':
      return { area: 'wizard', stepId: 'hari-ini', subId: 'ringkasan' };
    case 'students':
      // Pintu lama Perkembangan Belajar/Tindak Lanjut kini membuka satu
      // Perkembangan; Dashboard mengalihkan tabnya, posisi menu mengikuti.
      if (nav.studentView === 'progress' || nav.studentView === 'followup') return { area: 'wizard', stepId: 'perkembangan', subId: 'perkembangan' };
      return { area: 'wizard', stepId: 'siswa', subId: 'daftar' };
    case 'perkembangan':
      return { area: 'wizard', stepId: 'perkembangan', subId: 'perkembangan' };
    case 'attendance':
      return { area: 'wizard', stepId: 'presensi', subId: 'presensi' };
    case 'monitoring':
      // Aktivitas Belajar lama kini terbaca di linimasa Perkembangan.
      return nav.monitoringSubTab === 'activity'
        ? { area: 'wizard', stepId: 'perkembangan', subId: 'perkembangan' }
        : { area: 'wizard', stepId: 'perkembangan', subId: 'kasus' };
    case 'behavior':
      return nav.behaviorSubTab === 'prestasi'
        ? { area: 'wizard', stepId: 'siswa', subId: 'prestasi' }
        : { area: 'wizard', stepId: 'siswa', subId: 'sikap' };
    case 'academic':
      return nav.academicSubTab === 'schedule'
        ? { area: 'wizard', stepId: 'kelas', subId: 'jadwal' }
        : { area: 'wizard', stepId: 'laporan', subId: 'rekap-rapor' };
    case 'reports':
      if (nav.reportCategory === 'grades') return { area: 'wizard', stepId: 'laporan', subId: 'laporan-nilai' };
      if (nav.reportCategory === 'behavior') return { area: 'wizard', stepId: 'laporan', subId: 'laporan-sikap' };
      return { area: 'wizard', stepId: 'laporan', subId: 'laporan-presensi' };
    case 'settings':
      if (nav.settingsView === 'profile') return { area: 'wizard', stepId: 'kelas', subId: 'profil' };
      if (nav.settingsView === 'gallery') return { area: 'wizard', stepId: 'kelas', subId: 'galeri' };
      if (nav.settingsView === 'officers') return { area: 'wizard', stepId: 'kelas', subId: 'pengurus' };
      if (nav.settingsView === 'landing') return { area: 'wizard', stepId: 'kelas', subId: 'konten' };
      return { area: 'wizard', stepId: 'kelas', subId: 'pengaturan' };
    default:
      return { area: 'wizard', stepId: 'hari-ini', subId: null };
  }
}

// Membaca parameter kanonik `step`/`sub`/`utility` dari query string.
// Mengembalikan null bila tidak ada parameter kanonik yang sah, agar
// pemanggil jatuh kembali ke alias lama (tab/view/studentView).
export function parseWizardLocation(search: string): { mode?: WizardMode; nav: WizardNavPatch; stepId?: string; subId?: string } | null {
  const params = new URLSearchParams(search);
  const utility = params.get('utility');
  const stepId = params.get('step');
  const subId = params.get('sub');
  if (utility === UTILITY_STEP.id) {
    const sub = findWizardSub(UTILITY_STEP, subId) ?? UTILITY_STEP.subs[0];
    return { nav: { ...sub.target }, stepId: UTILITY_STEP.id, subId: sub.id };
  }
  if (!stepId) return null;
  // Alias posisi lama: sub jadwal-kelas semula milik langkah kelas (Mode
  // Pengajar) sebelum pindah ke konteks pada perampingan navigasi. URL
  // tersimpan step=kelas&sub=jadwal-kelas diterjemahkan ke posisi barunya
  // agar tidak ada tautan lama yang mati.
  if (stepId === 'kelas' && subId === 'jadwal-kelas') {
    const konteks = TEACHING_STEPS.find((item) => item.id === 'konteks');
    const sub = findWizardSub(konteks, 'jadwal-kelas');
    if (konteks && sub) return { mode: 'teaching', nav: { ...sub.target }, stepId: konteks.id, subId: sub.id };
  }
  // Alias posisi Mode Perwalian lama (stepper lima langkah sebelum W5):
  // URL tersimpan diterjemahkan ke menu datar baru agar tidak ada tautan
  // lama yang mati. Sub yang tidak disebut mempertahankan id-nya.
  const homeroomAlias: Record<string, Record<string, [string, string]>> = {
    ringkasan: { beranda: ['hari-ini', 'beranda'], ringkasan: ['hari-ini', 'ringkasan'], pengingat: ['hari-ini', 'pengingat'] },
    perkembangan: {
      presensi: ['presensi', 'presensi'],
      perkembangan: ['perkembangan', 'perkembangan'],
      'tindak-lanjut': ['perkembangan', 'perkembangan'],
      aktivitas: ['perkembangan', 'perkembangan'],
      kasus: ['perkembangan', 'kasus'],
      sikap: ['siswa', 'sikap'],
      prestasi: ['siswa', 'prestasi'],
    },
    nilai: { 'rekap-rapor': ['laporan', 'rekap-rapor'], 'laporan-presensi': ['laporan', 'laporan-presensi'], 'laporan-nilai': ['laporan', 'laporan-nilai'], 'laporan-sikap': ['laporan', 'laporan-sikap'] },
    publik: { pengaturan: ['kelas', 'pengaturan'], profil: ['kelas', 'profil'], jadwal: ['kelas', 'jadwal'], pengumuman: ['kelas', 'pengumuman'], konten: ['kelas', 'konten'], agenda: ['kelas', 'agenda'], pengurus: ['kelas', 'pengurus'], galeri: ['kelas', 'galeri'] },
  };
  const aliasTarget = homeroomAlias[stepId]?.[subId || ''];
  if (aliasTarget) {
    const step = HOMEROOM_STEPS.find((item) => item.id === aliasTarget[0]);
    const sub = findWizardSub(step, aliasTarget[1]);
    if (step && sub) return { mode: 'homeroom', nav: { ...sub.target }, stepId: step.id, subId: sub.id };
  }
  const modes: WizardMode[] = ['homeroom', 'teaching'];
  for (const mode of modes) {
    const step = wizardStepsForMode(mode).find((item) => item.id === stepId);
    if (step) {
      const sub = findWizardSub(step, subId) ?? step.subs[0];
      return { mode, nav: { ...sub.target }, stepId: step.id, subId: sub.id };
    }
  }
  return null;
}

export function readWizardUrlNav(): { mode?: WizardMode; nav: WizardNavPatch; stepId?: string; subId?: string } | null {
  if (typeof window === 'undefined') return null;
  return parseWizardLocation(window.location.search);
}
