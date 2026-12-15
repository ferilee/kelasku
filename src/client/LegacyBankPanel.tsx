import { useCallback, useEffect, useState } from 'react';
import { Archive, Download, Trash2 } from 'lucide-react';

// X1: pensiun bank materi/tugas lama. Materi/tugas sudah pindah ke SIMAK,
// so this admin-only panel archives the old bank first (JSON download,
// recorded server-side with the row counts it covered) and only then
// offers the explicit, typed-confirmation retirement that drops the
// tables. Once retired it simply reports that state.
type LegacyBankStatus = {
  retired: boolean;
  counts: { assignments: number | null; assignment_classes: number | null; submissions: number | null };
  archiveExportedAt: string | null;
  archiveCurrent: boolean;
  retiredAt: string | null;
};

const LegacyBankPanel = () => {
  const [status, setStatus] = useState<LegacyBankStatus | null>(null);
  const [message, setMessage] = useState('');
  const [archiveSaved, setArchiveSaved] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/legacy-bank/status');
      if (response.ok) setStatus(await response.json());
    } catch {
      // Panel stays silent when the status cannot be read.
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  if (!status) return null;

  const exportArchive = async () => {
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/legacy-bank/archive');
      if (!response.ok) {
        setMessage((await response.json().catch(() => ({}))).error || 'Arsip gagal diekspor.');
        return;
      }
      const blob = await response.blob();
      const disposition = response.headers.get('Content-Disposition') || '';
      const filename = /filename="([^"]+)"/.exec(disposition)?.[1] || 'arsip-bank-lama-webkelas.json';
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.click();
      URL.revokeObjectURL(url);
      setMessage('Arsip terunduh. Simpan berkasnya di tempat aman, lalu tegaskan di bawah sebelum memensiunkan.');
      await load();
    } catch {
      setMessage('Arsip gagal diekspor.');
    } finally {
      setBusy(false);
    }
  };

  const retire = async () => {
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/legacy-bank/retire', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archiveSaved, confirmText }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setMessage(data.error || 'Pensiun bank lama gagal.');
        return;
      }
      setArchiveSaved(false);
      setConfirmText('');
      setMessage('Bank materi/tugas lama sudah dipensiunkan permanen. Materi dan tugas berlanjut di SIMAK.');
      await load();
    } catch {
      setMessage('Pensiun bank lama gagal.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-2xl border border-amber-200 bg-amber-50/60 p-6 shadow-sm dark:border-amber-900/50 dark:bg-amber-950/20">
      <div className="flex items-start gap-3">
        <span className="rounded-lg bg-amber-100 p-2 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300"><Archive className="h-5 w-5" /></span>
        <div>
          <h4 className="font-bold text-slate-800 dark:text-slate-100">Bank Materi/Tugas Lama</h4>
          <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
            Materi dan tugas sudah dikelola di SIMAK. Bank lama di WebKelas diarsipkan dulu sebagai berkas JSON,
            baru dipensiunkan permanen. Tidak ada yang terhapus otomatis.
          </p>
        </div>
      </div>
      {status.retired ? (
        <p className="mt-4 rounded-xl bg-white/70 px-4 py-3 text-sm font-semibold text-emerald-700 dark:bg-slate-900/40 dark:text-emerald-300">
          Sudah dipensiunkan{status.retiredAt ? ` pada ${new Date(status.retiredAt).toLocaleString('id-ID')}` : ''}. Tabel bank lama tidak ada lagi di database.
        </p>
      ) : (
        <div className="mt-4 space-y-4">
          <div className="grid gap-2 text-sm sm:grid-cols-3">
            <div className="rounded-xl bg-white/70 px-4 py-3 dark:bg-slate-900/40"><p className="text-xs text-slate-400">Materi/tugas lama</p><p className="mt-1 font-black text-slate-800 dark:text-slate-100">{status.counts.assignments ?? 0}</p></div>
            <div className="rounded-xl bg-white/70 px-4 py-3 dark:bg-slate-900/40"><p className="text-xs text-slate-400">Penetapan kelas</p><p className="mt-1 font-black text-slate-800 dark:text-slate-100">{status.counts.assignment_classes ?? 0}</p></div>
            <div className="rounded-xl bg-white/70 px-4 py-3 dark:bg-slate-900/40"><p className="text-xs text-slate-400">Pengumpulan siswa</p><p className="mt-1 font-black text-slate-800 dark:text-slate-100">{status.counts.submissions ?? 0}</p></div>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {status.archiveExportedAt
              ? status.archiveCurrent
                ? `Arsip terakhir diekspor ${new Date(status.archiveExportedAt).toLocaleString('id-ID')} dan masih cocok dengan data saat ini.`
                : `Arsip terakhir diekspor ${new Date(status.archiveExportedAt).toLocaleString('id-ID')}, tetapi data sudah berubah — ekspor ulang sebelum memensiunkan.`
              : 'Arsip belum pernah diekspor. Ekspor dan simpan berkasnya dulu.'}
          </p>
          <button type="button" onClick={exportArchive} disabled={busy} className="flex items-center gap-2 rounded-lg bg-amber-600 px-4 py-2 text-xs font-bold text-white transition hover:bg-amber-700 disabled:opacity-50">
            <Download className="h-4 w-4" /> Ekspor arsip bank lama (JSON)
          </button>
          <div className="space-y-3 rounded-xl border border-rose-200 bg-white/70 p-4 dark:border-rose-900/50 dark:bg-slate-900/40">
            <p className="text-xs font-bold text-rose-700 dark:text-rose-300">Pensiun permanen — tabel bank lama dan seluruh isinya dihapus dari database.</p>
            <label className="flex items-start gap-2 text-xs text-slate-600 dark:text-slate-300">
              <input type="checkbox" checked={archiveSaved} onChange={(event) => setArchiveSaved(event.target.checked)} className="mt-0.5" />
              Berkas arsip JSON sudah saya simpan di tempat aman.
            </label>
            <input
              value={confirmText}
              onChange={(event) => setConfirmText(event.target.value)}
              placeholder="Ketik PENSIUNKAN untuk mengonfirmasi"
              aria-label="Ketik PENSIUNKAN untuk mengonfirmasi pensiun bank lama"
              className="w-full rounded-lg border border-slate-300 bg-transparent px-3 py-2 text-sm text-slate-800 outline-none dark:border-slate-600 dark:text-slate-100"
            />
            <button
              type="button"
              onClick={retire}
              disabled={busy || !archiveSaved || confirmText !== 'PENSIUNKAN' || !status.archiveCurrent}
              className="flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-xs font-bold text-white transition hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Trash2 className="h-4 w-4" /> Pensiunkan bank lama permanen
            </button>
            {!status.archiveCurrent && <p className="text-[11px] text-slate-400">Tombol pensiun aktif sesudah arsip diekspor dan masih cocok dengan data saat ini.</p>}
          </div>
        </div>
      )}
      {message && <p className="mt-4 text-xs font-semibold text-slate-600 dark:text-slate-300">{message}</p>}
    </section>
  );
};

export default LegacyBankPanel;
