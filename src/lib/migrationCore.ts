/* =========================================================
   migrationCore.ts -- MIGRASI rumahBelajar/{tabel} -> koleksi per-baris

   Prinsip keselamatan data:
   1. Dokumen LAMA tidak pernah diubah/dihapus oleh kode ini.
   2. Menulis dengan "buat-jika-belum-ada": menjalankan ulang tidak
      menimpa baris yang sudah ada (mis. sudah diedit lewat app baru)
      dan tidak membuat duplikat (ID dokumen = ID baris).
   3. Penanda `migrationStatus: completed` baru ditulis SETELAH
      verifikasi isi per baris lulus. Sebelum itu app baru tetap
      mode baca-saja dan tidak menulis ke cloud.
   4. Baris bermasalah (ID kosong/tidak valid/duplikat berbeda isi)
      => migrasi BERHENTI sebelum menulis apa pun.
   5. Rollback hanya menghapus dokumen hasil migrasi (`_src`),
      setelah semuanya dicadangkan ke berkas.
========================================================= */

import {
  PER_DOC_TABLES,
  validateDocId,
  stableStringify,
  cleanRow,
  stripSystemFields,
  chunkOps,
  type PerDocTable,
  type Row,
  type WriteOp,
} from "./syncCore";

export const MIGRATION_SRC = "migration";

export type LegacyTables = Partial<Record<PerDocTable, any[]>>;
export type RawTable = Map<string, Record<string, any>>; // dokumen baru apa adanya (termasuk _src)
export type RawTables = Record<PerDocTable, RawTable>;

export interface Problem {
  table: PerDocTable;
  id: string;
  reason: string;
}

export interface MigrationPlan {
  toWrite: WriteOp[];
  alreadyPresent: number;
  blocking: Problem[];
  warnings: Problem[];
  legacyCounts: Record<string, number>;
}

export function emptyRawTables(): RawTables {
  const t = {} as RawTables;
  for (const name of PER_DOC_TABLES) t[name] = new Map();
  return t;
}

export interface Remap {
  table: PerDocTable;
  originalId: string;
  newId: string;
  reason: string;
}

/** ID kembar pada `sessions` yang ternyata SESI BERBEDA (kombinasi
 *  tanggal+tutor+siswa+program berbeda) diberi ID baru yang deterministik
 *  untuk baris ke-2 dst. Baris pertama tetap memakai ID asli. Bila
 *  kombinasinya sama tetapi isi berbeda, TIDAK diubah (akan menghentikan
 *  migrasi, karena bisa jadi itu satu sesi yang diedit). */
export function normalizeLegacy(legacy: LegacyTables): { legacy: LegacyTables; remaps: Remap[] } {
  const remaps: Remap[] = [];
  const out: LegacyTables = { ...legacy };
  const rows = legacy.sessions;
  if (!Array.isArray(rows)) return { legacy: out, remaps };

  const bizKey = (r: any) => [r.tanggal, r.tutorId, r.siswaId, r.programId].join("|");
  const usedIds = new Set<string>(rows.filter((r) => r && typeof r.id === "string").map((r) => r.id));
  const first = new Map<string, any>();
  const result: any[] = [];

  for (const r of rows) {
    if (!r || typeof r !== "object" || typeof r.id !== "string" || r.id.trim() === "") { result.push(r); continue; }
    const f = first.get(r.id);
    if (!f) { first.set(r.id, r); result.push(r); continue; }

    const sameContent = stableStringify(cleanRow(f)) === stableStringify(cleanRow(r));
    if (sameContent || bizKey(f) === bizKey(r)) { result.push(r); continue; } // ditangani planMigration

    let candidate = `${r.id}-${r.siswaId || "X"}`;
    let n = 2;
    while (usedIds.has(candidate) || validateDocId(candidate)) candidate = `${r.id}-${r.siswaId || "X"}-${n++}`;
    usedIds.add(candidate);
    remaps.push({
      table: "sessions",
      originalId: r.id,
      newId: candidate,
      reason: `ID sama dengan sesi lain yang berbeda (${f.tanggal} ${f.siswaNama} vs ${r.tanggal} ${r.siswaNama})`,
    });
    result.push({ ...r, id: candidate });
  }

  out.sessions = result;
  return { legacy: out, remaps };
}

/* ---------------------------------------------------------
   PERENCANAAN
--------------------------------------------------------- */
export function planMigration(
  legacy: LegacyTables,
  existing: RawTables,
  runId: string,
  origIds: Map<string, string> = new Map()
): MigrationPlan {
  const toWrite: WriteOp[] = [];
  const blocking: Problem[] = [];
  const warnings: Problem[] = [];
  const legacyCounts: Record<string, number> = {};
  let alreadyPresent = 0;

  for (const table of PER_DOC_TABLES) {
    const rows = legacy[table] || [];
    legacyCounts[table] = rows.length;
    const seen = new Map<string, string>();
    const byId = new Map<string, any>();

    for (const raw of rows) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        blocking.push({ table, id: "?", reason: "Baris bukan objek" });
        continue;
      }
      const problem = validateDocId(raw.id);
      if (problem) {
        blocking.push({ table, id: String(raw.id ?? ""), reason: problem });
        continue;
      }

      const row = cleanRow(raw) as Row;
      const fingerprint = stableStringify(row);
      const prev = seen.get(row.id);

      if (prev !== undefined) {
        if (prev === fingerprint) {
          warnings.push({ table, id: row.id, reason: "ID ganda dengan isi identik (digabung)" });
        } else {
          blocking.push({ table, id: row.id, reason: "ID ganda dengan isi BERBEDA; perlu keputusan manual" });
        }
        continue;
      }
      seen.set(row.id, fingerprint);
      byId.set(row.id, row);

      if (existing[table].has(row.id)) {
        alreadyPresent++;
        continue;
      }

      toWrite.push({
        type: "set",
        table,
        id: row.id,
        data: {
          ...row,
          _src: MIGRATION_SRC,
          _runId: runId,
          ...(origIds.has(`${table}|${row.id}`) ? { _origId: origIds.get(`${table}|${row.id}`) } : {}),
        },
      });
    }

    if (table === "sessions") {
      const biz = new Map<string, string>();
      for (const row of seen.keys()) {
        const r = byId.get(row);
        const key = [r.tanggal, r.tutorId, r.siswaId, r.programId].join("|");
        if (biz.has(key)) {
          warnings.push({
            table,
            id: row,
            reason: `Kombinasi tanggal+tutor+siswa+program sama dengan sesi ${biz.get(key)} (tetap dimigrasikan; ledger memakai yang pertama)`,
          });
        } else biz.set(key, row);
      }
    }
  }

  return { toWrite, alreadyPresent, blocking, warnings, legacyCounts };
}

/* ---------------------------------------------------------
   VERIFIKASI ISI (bukan hanya jumlah)
--------------------------------------------------------- */
export interface VerifyReport {
  ok: boolean;
  perTable: Record<
    string,
    {
      legacy: number;
      missing: number;
      differing: number;
      editedAfterMigration: number;
      extraNewRows: number;
      legacySum?: Record<string, number>;
      newSum?: Record<string, number>;
    }
  >;
  problems: Problem[];
}

const SUM_FIELDS: Partial<Record<PerDocTable, string[]>> = {
  sessions: ["tarifSiswaSnapshot", "honorTutorSnapshot"],
  payments: ["jumlah"],
  slips: ["jumlah"],
  otherIncomes: ["jumlah"],
  expenses: ["jumlah"],
};

function sums(rows: Array<Record<string, any>>, fields: string[]) {
  const out: Record<string, number> = {};
  for (const f of fields) out[f] = rows.reduce((a, r) => a + (Number(r[f]) || 0), 0);
  return out;
}

export function verifyMigration(legacy: LegacyTables, after: RawTables): VerifyReport {
  const problems: Problem[] = [];
  const perTable: VerifyReport["perTable"] = {};

  for (const table of PER_DOC_TABLES) {
    const unique = new Map<string, Row>();
    for (const r of legacy[table] || []) if (r && typeof r.id === "string") unique.set(r.id, cleanRow(r) as Row);

    let missing = 0;
    let differing = 0;
    let edited = 0;

    for (const [id, row] of unique) {
      const got = after[table].get(id);
      if (!got) {
        missing++;
        problems.push({ table, id, reason: "Tidak ada di koleksi baru" });
        continue;
      }
      if (got._src !== MIGRATION_SRC) {
        edited++; // sudah diedit lewat app baru; sah berbeda
        continue;
      }
      if (stableStringify(stripSystemFields(got)) !== stableStringify(row)) {
        differing++;
        problems.push({ table, id, reason: "Isi berbeda dari data lama" });
      }
    }

    const extra = Array.from(after[table].keys()).filter((id) => !unique.has(id)).length;
    const fields = SUM_FIELDS[table];
    const entry: VerifyReport["perTable"][string] = {
      legacy: unique.size,
      missing,
      differing,
      editedAfterMigration: edited,
      extraNewRows: extra,
    };

    if (fields && edited === 0 && extra === 0) {
      entry.legacySum = sums(Array.from(unique.values()), fields);
      entry.newSum = sums(
        Array.from(unique.keys()).map((id) => stripSystemFields(after[table].get(id) || {})),
        fields
      );
      for (const f of fields) {
        if (entry.legacySum[f] !== entry.newSum[f]) {
          problems.push({ table, id: "-", reason: `Total ${f} tidak sama (${entry.legacySum[f]} vs ${entry.newSum[f]})` });
        }
      }
    }
    perTable[table] = entry;
  }

  return { ok: problems.length === 0, perTable, problems };
}

/* ---------------------------------------------------------
   ORKESTRASI (I/O disuntikkan -> bisa diuji dengan data palsu)
--------------------------------------------------------- */
export interface MigrationIO {
  readLegacy(): Promise<LegacyTables>;
  readNew(): Promise<RawTables>;
  /** Tulis batch atomik; harus dikonfirmasi server sebelum resolve. */
  writeBatch(ops: WriteOp[]): Promise<void>;
  writeStatus(status: Record<string, any>): Promise<void>;
  deleteStatus(): Promise<void>;
  saveBackup(name: string, content: unknown): Promise<string>;
  log(msg: string): void;
}

export interface MigrationResult {
  mode: string;
  ok: boolean;
  written: number;
  plan?: MigrationPlan;
  verify?: VerifyReport;
  backupFile?: string;
  remaps?: Remap[];
  message: string;
}

export async function runMigration(
  io: MigrationIO,
  mode: "dry-run" | "execute" | "verify" | "rollback",
  now = () => new Date()
): Promise<MigrationResult> {
  const runId = "mig-" + now().toISOString().replace(/[:.]/g, "-");
  const rawLegacy = await io.readLegacy();
  const backupFile = await io.saveBackup(`legacy-${runId}`, rawLegacy);
  const norm = normalizeLegacy(rawLegacy);
  const legacy = norm.legacy;
  const remaps = norm.remaps;
  const origIds = new Map(remaps.map((r) => [`${r.table}|${r.newId}`, r.originalId]));
  if (remaps.length) io.log(`${remaps.length} sesi ber-ID kembar diberi ID baru (lihat laporan).`);
  io.log(`Cadangan data lama disimpan: ${backupFile}`);

  const existing = await io.readNew();

  if (mode === "rollback") {
    const newBackup = await io.saveBackup(`new-collections-${runId}`, {
      tables: Object.fromEntries(
        PER_DOC_TABLES.map((t) => [t, Array.from(existing[t].entries())])
      ),
    });
    io.log(`Cadangan koleksi baru: ${newBackup}`);

    let deleted = 0;
    const ops: WriteOp[] = [];
    for (const t of PER_DOC_TABLES) {
      for (const [id, d] of existing[t]) {
        if (d._src === MIGRATION_SRC) ops.push({ type: "delete", table: t, id });
      }
    }
    for (const chunk of chunkOps(ops, 400)) {
      await io.writeBatch(chunk);
      deleted += chunk.length;
    }
    await io.deleteStatus();
    return {
      mode,
      ok: true,
      written: 0,
      backupFile,
      message: `Rollback: ${deleted} dokumen hasil migrasi dihapus. Data lama tidak disentuh. Baris yang dibuat/diedit setelah migrasi tetap ada & sudah dicadangkan di ${newBackup}.`,
    };
  }

  if (mode === "verify") {
    const verify = verifyMigration(legacy, existing);
    return { mode, ok: verify.ok, written: 0, verify, backupFile, remaps, message: verify.ok ? "Verifikasi lulus." : "Verifikasi GAGAL." };
  }

  const plan = planMigration(legacy, existing, runId, origIds);

  if (plan.blocking.length > 0) {
    return {
      mode,
      ok: false,
      written: 0,
      plan,
      backupFile,
      remaps,
      message: `BERHENTI: ${plan.blocking.length} baris bermasalah. Tidak ada yang ditulis.`,
    };
  }

  if (mode === "dry-run") {
    return {
      mode,
      ok: true,
      written: 0,
      plan,
      backupFile,
      remaps,
      message: `Dry-run: ${plan.toWrite.length} dokumen akan dibuat, ${plan.alreadyPresent} sudah ada.`,
    };
  }

  let written = 0;
  for (const chunk of chunkOps(plan.toWrite, 400)) {
    await io.writeBatch(chunk);
    written += chunk.length;
    io.log(`Ditulis ${written}/${plan.toWrite.length}`);
  }

  const after = await io.readNew();
  const verify = verifyMigration(legacy, after);

  if (!verify.ok) {
    return {
      mode,
      ok: false,
      written,
      plan,
      verify,
      backupFile,
      remaps,
      message: "Verifikasi GAGAL. Penanda 'selesai' TIDAK ditulis; app tetap mode baca-saja. Data lama utuh.",
    };
  }

  await io.writeStatus({
    status: "completed",
    runId,
    at: now().toISOString(),
    counts: plan.legacyCounts,
    remappedSessionIds: remaps.map((r) => `${r.originalId}->${r.newId}`),
  });

  return {
    mode,
    ok: true,
    written,
    plan,
    verify,
    backupFile,
    remaps,
    message: `Migrasi selesai & terverifikasi. ${written} dokumen ditulis, ${plan.alreadyPresent} sudah ada.`,
  };
}
