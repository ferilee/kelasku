import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Bell, CalendarDays, CheckSquare, MessageSquare, RefreshCw, X } from 'lucide-react';

// W4 Hari Ini wali + antrean hubungi (tangga SOP). One screen answering:
// who is absent today, who needs contacting, and which follow-ups fall due.
// All numbers come from GET /api/homeroom/today; contact notes are written
// through POST /api/students/:id/contact-notes. No message is ever sent
// automatically — the WA button only opens a prefilled wa.me link when a
// number is actually stored for the student/parent.

interface QueueItem {
  studentId: string;
  studentName: string;
  stage: number;
  stageLabel: string;
  reason: string;
  latestAlfaDate: string;
  alfaLast14: number;
  currentStreak: number;
  studentPhone: string | null;
  parentPhone: string | null;
  lastContact: {
    contactDate: string; target: string; channel: string; summary: string;
    agreement: string | null; followUpDate: string | null;
  } | null;
}

interface HomeroomTodayData {
  date: string;
  dayName: string;
  class: { id: string; name: string; academicYear: string };
  attendanceToday: {
    state: 'belum_dicatat' | 'sebagian' | 'lengkap';
    totalActive: number; recorded: number; hadir: number;
    alfa: { id: string; name: string }[];
    sakit: { id: string; name: string }[];
    izin: { id: string; name: string }[];
    belumDitandai: { id: string; name: string }[];
  };
  queue: QueueItem[];
  contacted: QueueItem[];
  queueDefinitions: string[];
  dueCases: { id: string; studentId: string; studentName: string; title: string; priority: string; status: string; dueDate: string; overdue: boolean }[];
  dueContactFollowUps: { id: string; studentId: string; studentName: string; contactDate: string; target: string; agreement: string | null; followUpDate: string; overdue: boolean }[];
  schedulesToday: { id: string; subject: string; timeStart: string; timeEnd: string; teacherName: string }[];
  agendaToday: { id: string; date: string; title: string; type: string }[];
}

const stageTone = (stage: number) =>
  stage >= 3 ? 'bg-rose-100 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300'
    : stage === 2 ? 'bg-amber-100 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300'
      : stage === 1 ? 'bg-blue-100 text-blue-700 dark:bg-blue-950/40 dark:text-blue-300'
        : 'bg-violet-100 text-violet-700 dark:bg-violet-950/40 dark:text-violet-300';

const formatDate = (value: string) =>
  new Date(`${value}T12:00:00`).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });

export default function HomeroomToday({ classId, onOpenAttendance, onOpenRecap, onOpenCases, notify }: {
  classId: string;
  onOpenAttendance: () => void;
  onOpenRecap: (studentName: string) => void;
  onOpenCases: () => void;
  notify: (message: string, kind?: 'success' | 'error') => void;
}) {
  const [data, setData] = useState<HomeroomTodayData | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [contactFor, setContactFor] = useState<QueueItem | null>(null);
  const [form, setForm] = useState({ target: 'murid', channel: 'wa', summary: '', agreement: '', followUpDate: '' });
  const [isSaving, setIsSaving] = useState(false);

  const load = useCallback(async () => {
    if (!classId) return;
    setIsLoading(true);
    try {
      const response = await fetch(`/api/homeroom/today?classId=${encodeURIComponent(classId)}`);
      if (response.ok) setData(await response.json());
      else setData(null);
    } catch {
      setData(null);
    } finally {
      setIsLoading(false);
    }
  }, [classId]);

  useEffect(() => { load(); }, [load]);

  const openContact = (item: QueueItem) => {
    setForm({
      target: item.stage >= 3 ? 'bk' : item.stage === 2 ? 'orang_tua' : 'murid',
      channel: 'wa', summary: '', agreement: '', followUpDate: '',
    });
    setContactFor(item);
  };

  const saveContact = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!contactFor || !form.summary.trim()) return;
    setIsSaving(true);
    try {
      const response = await fetch(`/api/students/${contactFor.studentId}/contact-notes`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          target: form.target, channel: form.channel, summary: form.summary.trim(),
          agreement: form.agreement.trim() || null, followUpDate: form.followUpDate || null,
          triggerStage: contactFor.stage, triggerLastAlfaDate: contactFor.latestAlfaDate,
        }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) return notify(result?.error || 'Gagal mencatat kontak.', 'error');
      notify(`Kontak ${contactFor.studentName} tercatat. Pemicu yang sama reda sampai alfa berikutnya atau tenggatnya tiba.`, 'success');
      setContactFor(null);
      await load();
    } finally {
      setIsSaving(false);
    }
  };

  const waLink = (item: QueueItem) => {
    const phone = item.stage === 1 ? (item.studentPhone || item.parentPhone) : (item.parentPhone || item.studentPhone);
    if (!phone) return null;
    const toParent = phone === item.parentPhone && item.stage !== 1;
    const text = toParent
      ? `Assalamu'alaikum, Bapak/Ibu. Saya wali kelas ${item.studentName}. Saya ingin menyampaikan bahwa ${item.studentName} tercatat tidak masuk tanpa keterangan dan kami ingin membantu mencari kendalanya. Berkenankah Bapak/Ibu berdiskusi sebentar dengan saya? Terima kasih sebelumnya.`
      : `Assalamu'alaikum, ${item.studentName}. Saya wali kelasmu. Hari ini kamu belum masuk dan saya belum menerima kabar. Kamu sehat? Ada kendala berangkat? Tolong kabari saya hari ini ya.`;
    return `https://wa.me/${phone}?text=${encodeURIComponent(text)}`;
  };

  const queueRow = (item: QueueItem, quieted: boolean) => {
    const link = waLink(item);
    return (
      <article key={item.studentId} className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-800">
        <div className="flex flex-wrap items-center gap-2">
          <b className="text-sm text-slate-800 dark:text-slate-100">{item.studentName}</b>
          <span className={`rounded-full px-2.5 py-1 text-[11px] font-bold ${stageTone(item.stage)}`}>{item.stageLabel}</span>
          {quieted && <span className="rounded-full bg-emerald-100 px-2.5 py-1 text-[11px] font-bold text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">Sudah dihubungi</span>}
        </div>
        <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300">{item.reason}</p>
        {item.lastContact && (
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Kontak terakhir {formatDate(item.lastContact.contactDate)} ({item.lastContact.target.replace('_', ' ')}, {item.lastContact.channel.replace('_', ' ')}): {item.lastContact.summary}
            {item.lastContact.agreement ? ` Kesepakatan: ${item.lastContact.agreement}.` : ''}
            {item.lastContact.followUpDate ? ` Tenggat cek ${formatDate(item.lastContact.followUpDate)}.` : ''}
          </p>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" onClick={() => openContact(item)} className="rounded-lg bg-blue-600 px-3 py-2 text-xs font-bold text-white hover:bg-blue-700">Catat kontak</button>
          {link && <a href={link} target="_blank" rel="noreferrer" className="rounded-lg bg-emerald-600 px-3 py-2 text-xs font-bold text-white hover:bg-emerald-700">Buka WhatsApp</a>}
          <button type="button" onClick={() => onOpenRecap(item.studentName)} className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-bold text-slate-600 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700">Rekap pola alfa</button>
        </div>
      </article>
    );
  };

  if (isLoading) {
    return <section className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-400 shadow-sm dark:border-slate-700 dark:bg-slate-800">Memuat Hari Ini wali kelas…</section>;
  }
  if (!data) {
    return (
      <section className="rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-sm dark:border-slate-700 dark:bg-slate-800">
        <p className="text-sm font-semibold text-slate-500 dark:text-slate-400">Hari Ini wali kelas belum bisa dimuat.</p>
        <button type="button" onClick={load} className="mt-3 inline-flex items-center gap-2 rounded-lg bg-blue-600 px-3 py-2 text-xs font-bold text-white hover:bg-blue-700"><RefreshCw className="h-4 w-4" /> Muat ulang</button>
      </section>
    );
  }

  const att = data.attendanceToday;
  const names = (list: { name: string }[]) => list.map((item) => item.name).join(', ');

  return (
    <div className="space-y-6">
      <section className="rounded-2xl border border-blue-100 bg-blue-50/60 p-5 shadow-sm dark:border-blue-900/50 dark:bg-blue-950/20">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <p className="text-xs font-bold uppercase tracking-wider text-blue-700 dark:text-blue-300">Hari Ini · Wali Kelas</p>
            <h3 className="mt-1 text-xl font-black text-slate-800 dark:text-slate-100">{data.dayName}, {formatDate(data.date)} — {data.class.name}</h3>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
              {att.state === 'belum_dicatat'
                ? 'Presensi hari ini belum dicatat sama sekali.'
                : att.state === 'sebagian'
                  ? `Presensi hari ini baru sebagian ditandai (${att.recorded}/${att.totalActive} siswa).`
                  : `Presensi hari ini lengkap (${att.recorded}/${att.totalActive} siswa).`}
              {' '}{data.queue.length} siswa perlu dihubungi · {data.dueCases.length + data.dueContactFollowUps.length} tindak lanjut jatuh tempo.
            </p>
          </div>
          <button type="button" onClick={onOpenAttendance} className="inline-flex shrink-0 items-center gap-2 rounded-lg bg-cyan-600 px-3 py-2 text-xs font-bold text-white hover:bg-cyan-700"><CheckSquare className="h-4 w-4" /> Isi presensi</button>
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-xl bg-white p-3 dark:bg-slate-800">
            <p className="text-xs font-bold uppercase tracking-wide text-rose-600 dark:text-rose-300">Alfa hari ini ({att.alfa.length})</p>
            <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300">{att.alfa.length ? names(att.alfa) : att.state === 'belum_dicatat' ? 'Belum diketahui — presensi belum dicatat.' : 'Tidak ada.'}</p>
          </div>
          <div className="rounded-xl bg-white p-3 dark:bg-slate-800">
            <p className="text-xs font-bold uppercase tracking-wide text-amber-600 dark:text-amber-300">Sakit ({att.sakit.length}) · Izin ({att.izin.length})</p>
            <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300">{[...att.sakit, ...att.izin].length ? names([...att.sakit, ...att.izin]) : 'Tidak ada.'}</p>
          </div>
          <div className="rounded-xl bg-white p-3 dark:bg-slate-800">
            <p className="text-xs font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">Belum ditandai ({att.belumDitandai.length})</p>
            <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300">{att.belumDitandai.length ? names(att.belumDitandai.slice(0, 6)) + (att.belumDitandai.length > 6 ? `, dan ${att.belumDitandai.length - 6} lainnya` : '') : 'Semua sudah ditandai.'}</p>
          </div>
          <div className="rounded-xl bg-white p-3 dark:bg-slate-800">
            <p className="text-xs font-bold uppercase tracking-wide text-violet-600 dark:text-violet-300">Jadwal & agenda hari ini</p>
            <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              {data.schedulesToday.length ? data.schedulesToday.map((item) => `${item.timeStart} ${item.subject}`).join(' · ') : 'Tidak ada jadwal kelas hari ini.'}
              {data.agendaToday.length ? ` Agenda: ${data.agendaToday.map((item) => item.title).join(', ')}.` : ''}
            </p>
          </div>
        </div>
      </section>

      <section className="rounded-2xl border border-amber-200 bg-amber-50/60 p-5 shadow-sm dark:border-amber-900/50 dark:bg-amber-950/20">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-amber-700 dark:text-amber-300"><Bell className="h-4 w-4" /> Antrean hubungi</p>
            <h3 className="mt-1 text-xl font-black text-slate-800 dark:text-slate-100">Siapa perlu dihubungi</h3>
          </div>
          <span className="rounded-full bg-amber-200 px-3 py-1.5 text-xs font-black text-amber-800 dark:bg-amber-900/60 dark:text-amber-200">{data.queue.length} menunggu</span>
        </div>
        <div className="mt-4 space-y-3">
          {data.queue.length ? data.queue.map((item) => queueRow(item, false))
            : <div className="rounded-xl border border-dashed border-emerald-200 bg-emerald-50/60 p-6 text-center text-sm font-semibold text-emerald-700 dark:border-emerald-900/50 dark:bg-emerald-950/20 dark:text-emerald-300">Tidak ada siswa yang perlu dihubungi saat ini.</div>}
        </div>
        {data.contacted.length > 0 && (
          <div className="mt-5 space-y-3 border-t border-amber-200 pt-4 dark:border-amber-900/50">
            <p className="text-xs font-bold uppercase tracking-wide text-emerald-700 dark:text-emerald-300">Sudah dihubungi — pemicu reda</p>
            {data.contacted.map((item) => queueRow(item, true))}
          </div>
        )}
        <details className="mt-4 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
          <summary className="cursor-pointer font-bold">Kenapa siswa masuk antrean ini?</summary>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            {data.queueDefinitions.map((line) => <li key={line}>{line}</li>)}
          </ul>
        </details>
      </section>

      {(data.dueCases.length > 0 || data.dueContactFollowUps.length > 0) && (
        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-800">
          <p className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400"><CalendarDays className="h-4 w-4" /> Tindak lanjut jatuh tempo</p>
          <div className="mt-4 space-y-3">
            {data.dueCases.map((item) => (
              <article key={`case-${item.id}`} className="flex flex-col gap-2 rounded-xl border border-slate-200 p-4 dark:border-slate-700 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="text-sm font-bold text-slate-800 dark:text-slate-100">{item.studentName} — {item.title}</p>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">Kasus pembinaan · prioritas {item.priority} · tenggat {formatDate(item.dueDate)}{item.overdue ? ' · lewat tenggat' : ' · hari ini'}</p>
                </div>
                <button type="button" onClick={onOpenCases} className="shrink-0 rounded-lg bg-violet-600 px-3 py-2 text-xs font-bold text-white hover:bg-violet-700">Buka kasus</button>
              </article>
            ))}
            {data.dueContactFollowUps.map((item) => (
              <article key={`contact-${item.id}`} className="rounded-xl border border-slate-200 p-4 dark:border-slate-700">
                <p className="text-sm font-bold text-slate-800 dark:text-slate-100">{item.studentName} — cek kesepakatan kontak</p>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                  Kontak {formatDate(item.contactDate)} dengan {item.target.replace('_', ' ')} · tenggat cek {formatDate(item.followUpDate)}{item.overdue ? ' · lewat tenggat' : ' · hari ini'}
                  {item.agreement ? ` · Kesepakatan: ${item.agreement}` : ''}
                </p>
              </article>
            ))}
          </div>
        </section>
      )}

      {contactFor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4" role="dialog" aria-modal="true" aria-label={`Catat kontak ${contactFor.studentName}`}>
          <form onSubmit={saveContact} className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-6 shadow-xl dark:bg-slate-800">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-blue-600 dark:text-blue-300"><MessageSquare className="h-4 w-4" /> Catat kontak</p>
                <h3 className="mt-1 text-lg font-black text-slate-800 dark:text-slate-100">{contactFor.studentName}</h3>
                <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">{contactFor.reason}</p>
              </div>
              <button type="button" onClick={() => setContactFor(null)} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700" aria-label="Tutup"><X className="h-5 w-5" /></button>
            </div>
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <label className="text-xs font-semibold text-slate-500 dark:text-slate-400">Dihubungi
                <select value={form.target} onChange={(event) => setForm({ ...form, target: event.target.value })} className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-700 outline-none dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100">
                  <option value="murid">Murid</option>
                  <option value="orang_tua">Orang tua</option>
                  <option value="bk">BK / kesiswaan</option>
                </select>
              </label>
              <label className="text-xs font-semibold text-slate-500 dark:text-slate-400">Jalur
                <select value={form.channel} onChange={(event) => setForm({ ...form, channel: event.target.value })} className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-700 outline-none dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100">
                  <option value="wa">WhatsApp</option>
                  <option value="telepon">Telepon</option>
                  <option value="tatap_muka">Tatap muka</option>
                  <option value="lainnya">Lainnya</option>
                </select>
              </label>
            </div>
            <label className="mt-3 block text-xs font-semibold text-slate-500 dark:text-slate-400">Ringkasan hasil
              <textarea value={form.summary} onChange={(event) => setForm({ ...form, summary: event.target.value })} rows={3} maxLength={2000} required placeholder="Contoh: Orang tua menyampaikan kendala transportasi; murid berangkat dengan ojek mulai besok." className="mt-1 w-full resize-none rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-normal text-slate-700 outline-none focus:ring-2 focus:ring-blue-500 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100" />
            </label>
            <label className="mt-3 block text-xs font-semibold text-slate-500 dark:text-slate-400">Kesepakatan (opsional)
              <input value={form.agreement} onChange={(event) => setForm({ ...form, agreement: event.target.value })} maxLength={1000} placeholder="Contoh: hadir penuh dua minggu; berkabar sebelum jam masuk bila berhalangan" className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-normal text-slate-700 outline-none focus:ring-2 focus:ring-blue-500 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100" />
            </label>
            <label className="mt-3 block text-xs font-semibold text-slate-500 dark:text-slate-400">Tenggat cek berikutnya (opsional)
              <input type="date" value={form.followUpDate} onChange={(event) => setForm({ ...form, followUpDate: event.target.value })} className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-normal text-slate-700 outline-none dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100" />
            </label>
            <p className="mt-3 flex gap-2 text-xs leading-relaxed text-slate-500 dark:text-slate-400"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" /> Sesudah tercatat, pemicu yang sama reda sampai ada alfa baru atau tenggat ceknya tiba.</p>
            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <button type="button" onClick={() => setContactFor(null)} className="rounded-lg border border-slate-200 px-4 py-2 text-xs font-bold text-slate-600 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700">Batal</button>
              <button type="submit" disabled={isSaving || !form.summary.trim()} className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-bold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50">{isSaving ? 'Menyimpan…' : 'Simpan catatan kontak'}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
