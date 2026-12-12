"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ProductsTabs } from "@/components/admin/ProductsTabs";
import { toAdminUrl } from "@/lib/auth/admin-access";

type ImportJob = {
  id: string;
  type: string;
  status: string;
  fileName: string;
  productCount: number;
  addedCount: number;
  updatedCount: number;
  removedCount: number;
  unchangedCount: number;
  errorMessage: string;
  createdAt: string;
  completedAt: string | null;
};

function statusLabel(status: string) {
  const labels: Record<string, string> = {
    PENDING: "Bekliyor",
    RUNNING: "İşleniyor",
    COMPLETED: "Tamamlandı",
    FAILED: "Başarısız",
    PREVIEW: "Önizleme",
  };
  return labels[status] ?? "Durum bilinmiyor";
}

export default function ProductImportHistoryPage() {
  const [jobs, setJobs] = useState<ImportJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch(toAdminUrl("/api/product-library/import-jobs?limit=50"), { cache: "no-store" })
      .then(async (response) => {
        const body = await response.json() as { success?: boolean; data?: ImportJob[]; error?: string };
        if (!response.ok || !body.success) throw new Error(body.error || "Aktarım geçmişi alınamadı.");
        if (active) setJobs(body.data ?? []);
      })
      .catch((cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : "Aktarım geçmişi alınamadı.");
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  return (
    <main className="p-6">
      <ProductsTabs />
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-violet-700">Ürün yönetimi</p>
          <h1 className="mt-1 text-2xl font-semibold text-gray-900">İçe aktarım geçmişi</h1>
          <p className="mt-1 text-sm text-gray-600">Son 50 ürün aktarımının durumunu ve kayıt özetini görüntüleyin.</p>
        </div>
        <Link href={toAdminUrl("/admin/products/import")} className="rounded-lg bg-violet-700 px-4 py-2 text-sm font-medium text-white hover:bg-violet-800">
          Yeni aktarım
        </Link>
      </div>

      {error && <p role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</p>}
      <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
        <table className="w-full min-w-[760px] text-left text-sm">
          <thead className="bg-gray-50 text-xs uppercase tracking-wide text-gray-600">
            <tr>
              <th className="px-4 py-3">Dosya</th><th className="px-4 py-3">Tür</th><th className="px-4 py-3">Durum</th>
              <th className="px-4 py-3 text-right">Ürün</th><th className="px-4 py-3 text-right">Eklenen</th>
              <th className="px-4 py-3 text-right">Güncellenen</th><th className="px-4 py-3">Oluşturulma</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {loading && <tr><td colSpan={7} className="px-4 py-10 text-center text-gray-500">Yükleniyor…</td></tr>}
            {!loading && !error && jobs.map((job) => (
              <tr key={job.id}>
                <td className="max-w-[280px] truncate px-4 py-3 font-medium text-gray-900">{job.fileName || "Kaynak aktarımı"}</td>
                <td className="px-4 py-3 text-gray-700">{job.type}</td>
                <td className="px-4 py-3"><span className="rounded-full bg-gray-100 px-2.5 py-1 text-xs font-medium text-gray-700">{statusLabel(job.status)}</span></td>
                <td className="px-4 py-3 text-right tabular-nums">{job.productCount}</td>
                <td className="px-4 py-3 text-right tabular-nums">{job.addedCount}</td>
                <td className="px-4 py-3 text-right tabular-nums">{job.updatedCount}</td>
                <td className="px-4 py-3 text-gray-600">{new Date(job.createdAt).toLocaleString("tr-TR")}</td>
              </tr>
            ))}
            {!loading && !error && jobs.length === 0 && <tr><td colSpan={7} className="px-4 py-10 text-center text-gray-500">Henüz aktarım kaydı yok.</td></tr>}
          </tbody>
        </table>
      </div>
    </main>
  );
}
