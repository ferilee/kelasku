import { useCallback, useEffect, useMemo, useState } from 'react';
import { Activity, Plus, Search } from 'lucide-react';

// W5: satu Perkembangan per siswa. Linimasa ini menggabungkan data lama
// Perkembangan Belajar (profil/observasi/checkpoint), intervensi terstruktur
// (+ evaluasinya), Aktivitas Belajar, dan catatan kontak W4 — semuanya
// dibaca apa adanya dari tabel asalnya — dengan catatan baru dari formulir
// gabungan sederhana di bawah. Tidak ada formulir berlapis lagi.

export interface DevelopmentStudent {
  id: string | number;
  name: string;
  identifier?: string;
  status?: string;
}

interface TimelineItem {
  id: string;
  kind: string;
  kindLabel: string;
  date: string;
  title: string;
  body: string;
  meta: string | null;
  followUp: string | null;
  followUpDate: string | null;
  recordedByName: string | null;
}

const KIND_TONES: Record<string, string> = {
  catatan: 'bg-violet-100 text-violet-700 dark:bg-violet-950/40 dark:text-violet-300',
  observasi: 'bg-cyan-100 text-cyan-700 dark:bg-cyan-950/40 dark:text-cyan-300',
  intervensi: 'bg-amber-100 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300',
  tindak_lanjut: 'bg-orange-100 text-orange-700 dark:bg-orange-950/40 dark:text-orange-300',
  profil: 'bg-blue-100 text-blue-700 dark:bg-blue-950/40 dark:text-blue-300',
  checkpoint: 'bg-teal-100 text-teal-700 dark:bg-teal-950/40 dark:text-teal-300',
  evaluasi: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300',
  aktivitas: 'bg-slate-100 text-slate-600 dark:bg-slate-700 dark:text-slate-300',
  kontak: 'bg-rose-100 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300',
};

const NOTE_KINDS = [
  ['catatan', 'Catatan Perkembangan'],
  ['observasi', 'Observasi Belajar'],
  ['intervensi', 'Rencana Intervensi'],
  ['tindak_lanjut', 'Tindak Lanjut'],
] as const;

const todayJakarta = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

const formatDate = (value: string) => {
  const date = new Date(`${value}T12:00:00`);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' });
};

export default function StudentDevelopment({ classId, students, notify }: {
  classId: string | number | null;
  students: DevelopmentStudent[];
  notify: (message: string, tone?: 'success' | 'error' | 'info') => void;
}) {
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string>('');
  const [items, setItems] = useState<TimelineItem[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [kindFilter, setKindFilter] = useState<string>('semua');
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [form, setForm] = useState({ kind: 'catatan', date: todayJakarta(), body: '', followUp: '', followUpDate: '' });
  const [isSaving, setIsSaving] = useState(false);

  const visibleStudents = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    return students.filter((student) => !keyword || student.name.toLowerCase().includes(keyword));
  }, [students, search]);

  // Pilihan bawaan: siswa aktif pertama; reset bila kelas berganti dan
  // siswa terpilih tidak lagi ada di daftar.
  useEffect(() => {
    if (selectedId && students.some((student) => String(student.id) === selectedId)) return;
    const first = students.find((student) => student.status === 'Aktif') || students[0];
    setSelectedId(first ? String(first.id) : '');
  }, [students, selectedId]);

  const fetchTimeline = useCallback(async (studentId: string) => {
    if (!studentId) { setItems([]); setCounts({}); return; }
    setIsLoading(true);
    setLoadError('');
    try {
      const response = await fetch(`/api/students/${studentId}/development-timeline`);
      const result = await response.json().catch(() => null);
      if (!response.ok) throw new Error(result?.error || 'Gagal memuat perkembangan siswa.');
      setItems(Array.isArray(result?.items) ? result.items : []);
      setCounts(result?.counts || {});
    } catch (error) {
      setItems([]);
      setCounts({});
      setLoadError(error instanceof Error ? error.message : 'Gagal memuat perkembangan siswa.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => { void fetchTimeline(selectedId); }, [selectedId, classId, fetchTimeline]);

  const selectedStudent = students.find((student) => String(student.id) === selectedId);
  const filteredItems = kindFilter === 'semua' ? items : items.filter((item) => item.kind === kindFilter);
  const kindOptions = useMemo(() => {
    const labels = new Map<string, string>();
    for (const item of items) labels.set(item.kind, item.kindLabel);
    return [...labels.entries()];
  }, [items]);

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selectedId || isSaving) return;
    if (!form.body.trim()) { notify('Isi catatan belum ditulis.', 'error'); return; }
    setIsSaving(true);
    try {
      const response = await fetch(`/api/students/${selectedId}/development-notes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: form.kind,
          date: form.date,
          body: form.body.trim(),
          followUp: form.followUp.trim() || null,
          followUpDate: form.followUpDate || null,
        }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) throw new Error(result?.error || 'Gagal menyimpan catatan perkembangan.');
      notify('Catatan perkembangan tersimpan.', 'success');
      setForm({ kind: 'catatan', date: todayJakarta(), body: '', followUp: '', followUpDate: '' });
      setKindFilter('semua');
      await fetchTimeline(selectedId);
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Gagal menyimpan catatan perkembangan.', 'error');
    } finally {
      setIsSaving(false);
    }
  };

  const inputClass = 'w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-700 outline-none focus:border-violet-300 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100';

  return (
    <div className="mx-auto max-w-6xl space-y-6 pb-12 animate-in fade-in slide-in-from-bottom-4 duration-500">
      <section className="rounded-2xl border border-violet-100 bg-gradient-to-br from-violet-600 to-indigo-700 p-6 text-white shadow-lg dark:border-violet-900">
        <p className="text-xs font-bold uppercase tracking-wider text-violet-100">Satu Perkembangan per Siswa</p>
        <h3 className="mt-1 text-2xl font-black">Perkembangan</h3>
        <p className="mt-2 max-w-2xl text-sm text-violet-50">
          Profil dan observasi belajar, intervensi, aktivitas belajar, dan catatan kontak kini terbaca dalam satu
          linimasa per siswa. Catatan baru cukup lewat satu formulir sederhana di bawah.
        </p>
      </section>

      <div className="grid gap-6 lg:grid-cols-[300px_minmax(0,1fr)]">
        <section className="h-fit rounded-2xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-700 dark:bg-slate-800">
          <label className="relative block">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden="true" />
            <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Cari siswa…" aria-label="Cari siswa" className={`${inputClass} pl-9`} />
          </label>
          <div className="mt-3 max-h-[32rem] space-y-1 overflow-y-auto" role="listbox" aria-label="Pilih siswa">
            {visibleStudents.map((student) => {
              const isActive = String(student.id) === selectedId;
              return (
                <button
                  key={student.id}
                  type="button"
                  role="option"
                  aria-selected={isActive}
                  onClick={() => setSelectedId(String(student.id))}
                  className={`w-full rounded-xl px-3 py-2.5 text-left transition ${isActive ? 'bg-violet-50 text-violet-800 ring-1 ring-violet-200 dark:bg-violet-950/30 dark:text-violet-200 dark:ring-violet-800' : 'text-slate-600 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-700/50'}`}
                >
                  <span className="block truncate text-sm font-bold">{student.name}</span>
                  <span className="block truncate text-[11px] text-slate-400">
                    {student.identifier || ''}{student.status && student.status !== 'Aktif' ? ` · ${student.status}` : ''}
                  </span>
                </button>
              );
            })}
            {!visibleStudents.length && <p className="px-3 py-6 text-center text-sm text-slate-400">Tidak ada siswa yang cocok.</p>}
          </div>
        </section>

        <div className="min-w-0 space-y-6">
          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-800">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h4 className="truncate text-lg font-black text-slate-800 dark:text-slate-100">{selectedStudent?.name || 'Pilih siswa'}</h4>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  {items.length} catatan dalam linimasa, terbaru lebih dulu.
                </p>
              </div>
              <span className="inline-flex items-center gap-1.5 rounded-full bg-violet-100 px-3 py-1.5 text-xs font-bold text-violet-700 dark:bg-violet-950/40 dark:text-violet-300">
                <Activity className="h-3.5 w-3.5" aria-hidden="true" /> Linimasa gabungan
              </span>
            </div>
            {kindOptions.length > 1 && (
              <div className="mt-4 flex flex-wrap gap-2" role="tablist" aria-label="Saring jenis catatan">
                <button type="button" role="tab" aria-selected={kindFilter === 'semua'} onClick={() => setKindFilter('semua')} className={`rounded-full px-3 py-1.5 text-[11px] font-bold transition ${kindFilter === 'semua' ? 'bg-violet-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-700/60 dark:text-slate-300'}`}>
                  Semua ({items.length})
                </button>
                {kindOptions.map(([kind, label]) => (
                  <button key={kind} type="button" role="tab" aria-selected={kindFilter === kind} onClick={() => setKindFilter(kind)} className={`rounded-full px-3 py-1.5 text-[11px] font-bold transition ${kindFilter === kind ? 'bg-violet-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-700/60 dark:text-slate-300'}`}>
                    {label} ({counts[kind] || 0})
                  </button>
                ))}
              </div>
            )}

            {isLoading ? (
              <p className="py-10 text-center text-sm text-slate-400">Memuat linimasa perkembangan…</p>
            ) : loadError ? (
              <p className="mt-4 rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm font-semibold text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/20 dark:text-rose-300">{loadError}</p>
            ) : filteredItems.length ? (
              <ol className="mt-5 space-y-3">
                {filteredItems.map((item) => (
                  <li key={item.id} className="rounded-xl border border-slate-200 p-4 dark:border-slate-700">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`rounded-full px-2.5 py-1 text-[10px] font-black uppercase tracking-wide ${KIND_TONES[item.kind] || KIND_TONES.catatan}`}>{item.kindLabel}</span>
                      <span className="text-xs font-semibold text-slate-400">{formatDate(item.date)}</span>
                      {item.recordedByName && <span className="text-xs text-slate-400">· {item.recordedByName}</span>}
                    </div>
                    <p className="mt-2 text-sm font-bold text-slate-800 dark:text-slate-100">{item.title}</p>
                    <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed text-slate-600 dark:text-slate-300">{item.body}</p>
                    {item.meta && <p className="mt-2 text-xs font-semibold text-slate-500 dark:text-slate-400">{item.meta}</p>}
                    {(item.followUp || item.followUpDate) && (
                      <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950/20 dark:text-amber-200">
                        {item.followUp ? <>Tindak lanjut: {item.followUp}</> : 'Tindak lanjut terjadwal'}
                        {item.followUpDate ? <> · cek {formatDate(item.followUpDate)}</> : null}
                      </p>
                    )}
                  </li>
                ))}
              </ol>
            ) : (
              <p className="mt-4 rounded-xl border border-dashed border-slate-200 p-8 text-center text-sm text-slate-400 dark:border-slate-700">
                Belum ada catatan perkembangan untuk siswa ini. Tulis catatan pertama lewat formulir di bawah.
              </p>
            )}
          </section>

          <section className="rounded-2xl border border-violet-100 bg-white p-5 shadow-sm dark:border-violet-900/50 dark:bg-slate-800">
            <h4 className="text-base font-black text-slate-800 dark:text-slate-100">Tambah catatan</h4>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Satu formulir untuk semua jenis catatan{selectedStudent ? <> bagi <b>{selectedStudent.name}</b></> : ''}.
              Kontak murid/orang tua dari antrean alpha tetap dicatat di Hari Ini agar pemicunya reda.
            </p>
            <form onSubmit={handleSave} className="mt-4 grid gap-3 sm:grid-cols-2">
              <label className="text-xs font-bold text-slate-500 dark:text-slate-400">
                Jenis
                <select value={form.kind} onChange={(event) => setForm((current) => ({ ...current, kind: event.target.value }))} className={`${inputClass} mt-1`}>
                  {NOTE_KINDS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
              <label className="text-xs font-bold text-slate-500 dark:text-slate-400">
                Tanggal
                <input type="date" value={form.date} onChange={(event) => setForm((current) => ({ ...current, date: event.target.value }))} className={`${inputClass} mt-1`} />
              </label>
              <label className="text-xs font-bold text-slate-500 dark:text-slate-400 sm:col-span-2">
                Isi catatan
                <textarea value={form.body} onChange={(event) => setForm((current) => ({ ...current, body: event.target.value }))} rows={3} placeholder="Apa yang terlihat, berubah, atau disepakati?" className={`${inputClass} mt-1`} />
              </label>
              <label className="text-xs font-bold text-slate-500 dark:text-slate-400">
                Tindak lanjut (bila ada)
                <input value={form.followUp} onChange={(event) => setForm((current) => ({ ...current, followUp: event.target.value }))} placeholder="Mis. cek tugas remedial" className={`${inputClass} mt-1`} />
              </label>
              <label className="text-xs font-bold text-slate-500 dark:text-slate-400">
                Tenggat cek (bila ada)
                <input type="date" value={form.followUpDate} onChange={(event) => setForm((current) => ({ ...current, followUpDate: event.target.value }))} className={`${inputClass} mt-1`} />
              </label>
              <div className="sm:col-span-2">
                <button type="submit" disabled={!selectedId || isSaving} className="inline-flex items-center gap-2 rounded-xl bg-violet-600 px-4 py-2.5 text-xs font-bold text-white transition hover:bg-violet-700 disabled:cursor-not-allowed disabled:opacity-50">
                  <Plus className="h-4 w-4" aria-hidden="true" /> {isSaving ? 'Menyimpan…' : 'Simpan catatan'}
                </button>
              </div>
            </form>
          </section>
        </div>
      </div>
    </div>
  );
}
