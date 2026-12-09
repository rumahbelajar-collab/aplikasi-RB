/* =========================================================
   syncCore.ts -- LOGIKA SINKRONISASI MURNI (tanpa Firebase)

   Semua fungsi di sini tidak menyentuh jaringan maupun
   Firebase SDK, sehingga bisa diuji otomatis (lihat folder
   tests/). firebaseSync.ts hanya "menyambungkan" fungsi-fungsi
   ini ke Firestore.

   MODEL DATA CLOUD
   - Tabel yang terus bertambah (sessions, payments, ...) disimpan
     SATU DOKUMEN PER BARIS di koleksi bernama sama:
         sessions/{idSesi}, payments/{idPembayaran}, ...
   - Tabel kecil & terbatas (programs, students, tutors) tetap
     di koleksi lama `rumahBelajar` (dokumen berisi { payload: [...] }).
   - Ledger (studentLedger, tutorLedger, kas) TIDAK disimpan:
     recalculateAllLedgers() selalu membangunnya ulang dari data
     di atas, jadi menyimpannya hanya membuang ruang & kuota.
========================================================= */

export const PER_DOC_TABLES = [
  "sessions",
  "attendanceReports",
  "payments",
  "slips",
  "otherIncomes",
  "expenses",
  "schedules",
  "raports",
] as const;

export type PerDocTable = (typeof PER_DOC_TABLES)[number];

export const MASTER_TABLES = ["programs", "students", "tutors"] as const;
export type MasterTable = (typeof MASTER_TABLES)[number];

export const DERIVED_TABLES = ["studentLedger", "tutorLedger", "kas"] as const;

export type Row = { id: string; [key: string]: any };
export type TableMap = Map<string, Row>;
export type RemoteTables = Record<PerDocTable, TableMap>;

export interface WriteOp {
  type: "set" | "delete";
  table: PerDocTable;
  id: string;
  data?: Row;
}

export interface InvalidRow {
  table: PerDocTable;
  id: string;
  reason: string;
}

/* =========================================================
   UTIL DASAR
========================================================= */

/** JSON dengan kunci terurut, supaya perbandingan isi tidak
 *  terpengaruh urutan properti. `undefined` diabaikan seperti JSON. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }

  if (Array.isArray(value)) {
    return "[" + value.map((v) => stableStringify(v)).join(",") + "]";
  }

  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();

  return (
    "{" +
    keys.map((k) => JSON.stringify(k) + ":" + stableStringify(obj[k])).join(",") +
    "}"
  );
}

/** Hapus `undefined` (Firestore menolaknya) & lepaskan referensi objek. */
export function cleanRow<T>(row: T): T {
  return JSON.parse(JSON.stringify(row));
}

/** Aturan ID dokumen Firestore: tidak kosong, tanpa "/", bukan "."/"..",
 *  bukan pola __xxx__, maksimum 1500 byte. */
export function validateDocId(id: unknown): string | null {
  if (typeof id !== "string" || id.trim() === "") {
    return "ID kosong atau bukan teks";
  }
  if (id.includes("/")) return 'ID mengandung karakter "/"';
  if (id === "." || id === "..") return "ID tidak boleh . atau ..";
  if (/^__.*__$/.test(id)) return "ID tidak boleh berpola __xxx__";
  if (new TextEncoder().encode(id).length > 1500) return "ID lebih dari 1500 byte";
  return null;
}

/** Field berawalan "_" dipakai untuk metadata sistem (migrasi dll),
 *  tidak boleh bocor ke UI. */
export function stripSystemFields<T extends Record<string, any>>(data: T): T {
  const out: Record<string, any> = {};
  for (const key of Object.keys(data)) {
    if (!key.startsWith("_")) out[key] = data[key];
  }
  return out as T;
}

export function emptyRemoteTables(): RemoteTables {
  const t = {} as RemoteTables;
  for (const name of PER_DOC_TABLES) t[name] = new Map();
  return t;
}

export function cloneRemoteTables(src: RemoteTables): RemoteTables {
  const t = {} as RemoteTables;
  for (const name of PER_DOC_TABLES) t[name] = new Map(src[name]);
  return t;
}

/* =========================================================
   URUTAN TAMPILAN (menjaga perilaku lama: data terbaru di depan)

   Kode lama memakai `unshift`, dan UI mengandalkannya
   (mis. "Aktivitas Terbaru" = sessions.slice(0, 4)). Dokumen
   Firestore tidak punya urutan, jadi urutan dibangun ulang dari
   waktu pembuatan yang tertanam di ID: PREFIX-<Date.now base36>-ACAK.
   ID lama yang tidak berpola itu diurutkan di belakang menurut
   tanggal terbaru.
========================================================= */

const ID_TIME_PATTERN = /^[A-Za-z]+-([0-9A-Za-z]{7,9})-[0-9A-Za-z]+$/;

export function creationTimeFromId(id: string): number {
  const m = ID_TIME_PATTERN.exec(String(id || ""));
  if (!m) return 0;
  const ms = parseInt(m[1], 36);
  // Hanya terima epoch-ms yang masuk akal (2001 - 2096)
  return Number.isFinite(ms) && ms > 1e12 && ms < 4e12 ? ms : 0;
}

export function compareNewestFirst(a: Row, b: Row): number {
  const ta = creationTimeFromId(a.id);
  const tb = creationTimeFromId(b.id);
  if (ta !== tb) return tb - ta;

  const da = String(a.tanggal || "");
  const db = String(b.tanggal || "");
  if (da !== db) return db.localeCompare(da);

  return String(b.id).localeCompare(String(a.id));
}

export function tableToArray(map: TableMap): Row[] {
  return Array.from(map.values()).sort(compareNewestFirst);
}

/* =========================================================
   DIFF: apa yang harus ditulis ke Firestore?

   Membandingkan data lokal terbaru dengan keadaan cloud yang
   terakhir diketahui. HANYA baris yang berubah/baru/dihapus yang
   menghasilkan operasi. Baris milik perangkat lain yang tidak
   ada di data lokal TIDAK dianggap terhapus kecuali memang pernah
   ada di baseline (lihat planWrites: baseline = keadaan cloud).
========================================================= */

export interface WritePlan {
  ops: WriteOp[];
  invalid: InvalidRow[];
  stats: Record<PerDocTable, { set: number; delete: number }>;
}

export function planWrites(
  remote: RemoteTables,
  local: Partial<Record<PerDocTable, Row[]>>
): WritePlan {
  const ops: WriteOp[] = [];
  const invalid: InvalidRow[] = [];
  const stats = {} as WritePlan["stats"];

  for (const table of PER_DOC_TABLES) {
    stats[table] = { set: 0, delete: 0 };

    const remoteMap = remote[table];
    const localMap = new Map<string, Row>();

    for (const raw of local[table] || []) {
      const problem = validateDocId(raw?.id);
      if (problem) {
        invalid.push({ table, id: String(raw?.id ?? ""), reason: problem });
        continue;
      }
      // ID duplikat dalam array lokal: yang terakhir menang (sama dengan deduplicateById di db.ts)
      localMap.set(raw.id, cleanRow(raw));
    }

    for (const [id, row] of localMap) {
      const before = remoteMap.get(id);
      if (!before || stableStringify(before) !== stableStringify(row)) {
        ops.push({ type: "set", table, id, data: row });
        stats[table].set++;
      }
    }

    for (const id of remoteMap.keys()) {
      if (!localMap.has(id)) {
        ops.push({ type: "delete", table, id });
        stats[table].delete++;
      }
    }
  }

  return { ops, invalid, stats };
}

/** Pengaman: tolak penghapusan massal yang kemungkinan besar
 *  bukan niat pengguna (mis. data lokal kosong karena cache hilang). */
export function findMassDeletes(
  plan: WritePlan,
  remote: RemoteTables,
  limits = { maxAbsolute: 50, maxRatio: 0.3 }
): Array<{ table: PerDocTable; deletes: number; total: number }> {
  const bad: Array<{ table: PerDocTable; deletes: number; total: number }> = [];

  for (const table of PER_DOC_TABLES) {
    const deletes = plan.stats[table].delete;
    const total = remote[table].size;

    if (
      deletes > limits.maxAbsolute &&
      total > 0 &&
      deletes / total > limits.maxRatio
    ) {
      bad.push({ table, deletes, total });
    }
  }

  return bad;
}

export function chunkOps<T>(ops: T[], size = 400): T[][] {
  // Batas Firestore: 500 operasi per batch. 400 memberi ruang aman.
  const out: T[][] = [];
  for (let i = 0; i < ops.length; i += size) out.push(ops.slice(i, i + size));
  return out;
}

/* =========================================================
   MERGE 3 ARAH
   Dipakai ketika data dari cloud masuk (listener) PADAHAL ada
   perubahan lokal yang belum sempat terkirim. Tanpa ini, data
   cloud yang masuk akan menimpa perubahan lokal terbaru.

   base   = keadaan cloud SEBELUM data baru masuk
   local  = data lokal terbaru (berisi perubahan yang belum terkirim)
   remote = keadaan cloud TERBARU
========================================================= */

export function threeWayMergeRows(
  base: TableMap,
  local: Row[],
  remote: TableMap
): Row[] {
  const result = new Map<string, Row>(remote);
  const localMap = new Map<string, Row>();

  for (const row of local || []) {
    if (row && typeof row.id === "string") localMap.set(row.id, cleanRow(row));
  }

  // Tambah/ubah lokal -> menang atas versi cloud
  for (const [id, row] of localMap) {
    const before = base.get(id);
    if (!before || stableStringify(before) !== stableStringify(row)) {
      result.set(id, row);
    }
  }

  // Hapus lokal (ada di baseline, hilang dari lokal) -> ikut terhapus
  for (const id of base.keys()) {
    if (!localMap.has(id)) result.delete(id);
  }

  return tableToArray(result);
}

/** Merge 3 arah untuk tabel master (programs/students/tutors) yang
 *  urutannya dipertahankan seperti array lokal. */
export function mergeKeepOrder(base: Row[], local: Row[], remote: Row[]): Row[] {
  const baseMap = new Map(base.map((r) => [r.id, r]));
  const remoteMap = new Map(remote.map((r) => [r.id, r]));
  const out: Row[] = [];
  const used = new Set<string>();

  for (const row of local) {
    if (!row || typeof row.id !== "string") continue;
    const b = baseMap.get(row.id);
    const changedLocally = !b || stableStringify(b) !== stableStringify(row);

    if (changedLocally) {
      out.push(cleanRow(row));
      used.add(row.id);
    } else if (remoteMap.has(row.id)) {
      out.push(remoteMap.get(row.id)!);
      used.add(row.id);
    }
    // tidak berubah lokal & sudah dihapus di cloud -> ikut terhapus
  }

  for (const row of remote) {
    if (!used.has(row.id) && !baseMap.has(row.id)) out.push(row); // ditambah perangkat lain
  }
  return out;
}

/* =========================================================
   KLASIFIKASI ERROR FIRESTORE (untuk pesan & log yang informatif)
========================================================= */

export type SyncErrorKind =
  | "too-large"
  | "quota"
  | "permission"
  | "network"
  | "timeout"
  | "invalid-data"
  | "unknown";

export interface ClassifiedError {
  kind: SyncErrorKind;
  code: string;
  message: string;
  detail: string;
}

export function classifyFirestoreError(error: any): ClassifiedError {
  const code = String(error?.code || "").replace(/^firestore\//, "");
  const raw = String(error?.message || error || "");
  const lower = raw.toLowerCase();

  if (error?.name === "SyncTimeoutError" || code === "deadline-exceeded") {
    return {
      kind: "timeout",
      code: code || "timeout",
      message: "Koneksi lambat atau terputus. Perubahan menunggu terkirim.",
      detail: raw,
    };
  }

  if (
    lower.includes("exceeds the maximum allowed size") ||
    lower.includes("maximum size") ||
    lower.includes("too large")
  ) {
    return {
      kind: "too-large",
      code: code || "invalid-argument",
      message: "Dokumen Firestore melebihi batas ukuran 1 MiB.",
      detail: raw,
    };
  }

  if (code === "resource-exhausted" || lower.includes("quota")) {
    return {
      kind: "quota",
      code: code || "resource-exhausted",
      message: "Kuota Firestore harian habis atau terlalu banyak permintaan.",
      detail: raw,
    };
  }

  if (code === "permission-denied" || code === "unauthenticated") {
    return {
      kind: "permission",
      code,
      message:
        "Ditolak oleh Firestore Security Rules / belum login anonim. Periksa rules.",
      detail: raw,
    };
  }

  if (code === "unavailable" || code === "cancelled") {
    return {
      kind: "network",
      code,
      message: "Tidak dapat terhubung ke Firestore. Periksa koneksi internet.",
      detail: raw,
    };
  }

  if (code === "invalid-argument" || lower.includes("unsupported field value")) {
    return {
      kind: "invalid-data",
      code: code || "invalid-argument",
      message: "Data berisi nilai yang tidak diterima Firestore.",
      detail: raw,
    };
  }

  return {
    kind: "unknown",
    code: code || "unknown",
    message: "Gagal menyimpan ke Firebase.",
    detail: raw,
  };
}

/* =========================================================
   EKSEKUSI TULIS BERTAHAP (dengan timeout)

   - Operasi dipecah per ≤400 menjadi batch atomik.
   - Firestore SDK menahan penulisan saat offline: promise commit
     TIDAK selesai sampai server menjawab. Karena itu ada timeout:
     bila lewat, hasilnya "pending" (BELUM terbukti tersimpan di
     server), bukan "berhasil".
   - Ditolak server (rules, ukuran, kuota) => "failed" dengan jenis
     error yang jelas.
========================================================= */

export interface Committer {
  /** Menulis satu batch atomik. Resolve = server mengonfirmasi. */
  commit(ops: WriteOp[]): Promise<void>;
}

export class SyncTimeoutError extends Error {
  constructor(ms: number) {
    super(`Tidak ada konfirmasi server dalam ${ms} ms`);
    this.name = "SyncTimeoutError";
  }
}

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new SyncTimeoutError(ms)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

export interface CommitResult {
  status: "confirmed" | "pending" | "failed";
  totalOps: number;
  confirmedOps: number;
  error?: ClassifiedError;
  /** Promise yang tetap berjalan untuk batch yang belum terkonfirmasi. */
  settleLater: Promise<void>;
}

export async function commitInChunks(
  ops: WriteOp[],
  committer: Committer,
  options: { chunkSize?: number; timeoutMs?: number; log?: (...a: any[]) => void } = {}
): Promise<CommitResult> {
  const chunkSize = options.chunkSize ?? 400;
  const timeoutMs = options.timeoutMs ?? 15000;
  const log = options.log ?? (() => {});

  const chunks = chunkOps(ops, chunkSize);
  let confirmedOps = 0;
  let pending = false;
  const later: Promise<void>[] = [];

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const commitPromise = committer.commit(chunk);

    try {
      await withTimeout(commitPromise, timeoutMs);
      confirmedOps += chunk.length;
    } catch (error: any) {
      const classified = classifyFirestoreError(error);

      if (classified.kind === "timeout" || classified.kind === "network") {
        // Belum terkonfirmasi; SDK masih menahannya dalam antrean.
        pending = true;
        log(`[Sync] Batch ${i + 1}/${chunks.length} menunggu konfirmasi:`, classified);
        later.push(commitPromise.then(() => undefined, () => undefined));
        continue;
      }

      // Ditolak server: hentikan, jangan kirim batch berikutnya.
      log(`[Sync] Batch ${i + 1}/${chunks.length} DITOLAK:`, classified);
      return {
        status: "failed",
        totalOps: ops.length,
        confirmedOps,
        error: classified,
        settleLater: Promise.resolve(),
      };
    }
  }

  return {
    status: pending ? "pending" : "confirmed",
    totalOps: ops.length,
    confirmedOps,
    settleLater: Promise.all(later).then(() => undefined),
  };
}
