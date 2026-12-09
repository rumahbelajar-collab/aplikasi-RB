import {
  doc,
  collection,
  getDocsFromServer,
  onSnapshot,
  setDoc,
  writeBatch,
  query,
  where,
  orderBy,
  limit as qLimit,
  startAfter,
  getDocs,
  type Unsubscribe,
  type QueryDocumentSnapshot,
} from "firebase/firestore";

import type { Database } from "./db";
import { ensureDatabaseDefaults, recalculateAllLedgers } from "./db";

import {
  getFirestoreDb,
  ensureAnonymousAuth,
  isPersistentCacheEnabled,
} from "./firebaseConfig";

import {
  PER_DOC_TABLES,
  MASTER_TABLES,
  emptyRemoteTables,
  cloneRemoteTables,
  tableToArray,
  stripSystemFields,
  planWrites,
  findMassDeletes,
  threeWayMergeRows,
  mergeKeepOrder,
  commitInChunks,
  classifyFirestoreError,
  stableStringify,
  cleanRow,
  type PerDocTable,
  type MasterTable,
  type RemoteTables,
  type Row,
  type WriteOp,
  type Committer,
} from "./syncCore";

/* =========================================================
   MODUL SINKRONISASI FIREBASE (Firestore - satu dokumen per baris)

   Struktur cloud:
     sessions/{id}, attendanceReports/{id}, payments/{id}, slips/{id},
     otherIncomes/{id}, expenses/{id}, schedules/{id}, raports/{id}
        -> satu baris = satu dokumen (tidak ada batas 1 MiB gabungan)
     rumahBelajar/{programs|students|tutors}  -> { payload: [...] } (tetap)
     rumahBelajar/migrationStatus             -> penanda migrasi selesai
   Ledger (studentLedger/tutorLedger/kas) tidak disimpan; dibangun
   ulang oleh recalculateAllLedgers() dari data di atas.

   Dokumen LAMA (rumahBelajar/sessions, /payments, dst.) TIDAK
   pernah diubah atau dihapus oleh modul ini -- itu cadangan/rollback.
========================================================= */

const LOCAL_STORAGE_KEY = "rumah_belajar_db_v2";
const LEGACY_COLLECTION = "rumahBelajar";
const MIGRATION_DOC_ID = "migrationStatus";
const CACHE_CONFIRMED_KEY = "rumah_belajar_cache_confirmed_v3";
const UNSYNCED_BACKUP_KEY = "rumah_belajar_unsynced_backup_v1";
const COMMIT_TIMEOUT_MS = 15000;
const MASTER_WARN_BYTES = 800 * 1024;

export interface SyncState {
  status: "idle" | "syncing" | "success" | "error";
  lastSynced: string | null;
  errorMessage: string | null;
}

export interface PushResult {
  success: boolean;
  db?: Database;
  /** true = belum terbukti tersimpan di server, tapi antre di perangkat. */
  pending?: boolean;
  message?: string;
}

let syncState: SyncState = { status: "idle", lastSynced: null, errorMessage: null };
const syncListeners = new Set<(state: SyncState) => void>();

function setSyncState(next: Partial<SyncState>) {
  syncState = { ...syncState, ...next };
  syncListeners.forEach((l) => {
    try {
      l({ ...syncState });
    } catch {
      /* listener tidak boleh menghentikan sinkronisasi */
    }
  });
}

export function subscribeToSyncState(listener: (state: SyncState) => void): () => void {
  syncListeners.add(listener);
  listener({ ...syncState });
  return () => {
    syncListeners.delete(listener);
  };
}

export function isEmptyDatabase(database: any): boolean {
  if (!database) return true;
  return [...MASTER_TABLES, ...PER_DOC_TABLES].every((key) => {
    const value = database[key];
    if (Array.isArray(value)) return value.length === 0;
    return value === null || value === undefined;
  });
}

/* =========================================================
   CACHE LOKAL (localStorage)
========================================================= */

function saveLocalCache(database: Database): void {
  try {
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(database));
  } catch (error) {
    console.warn("[Firebase] Gagal menyimpan cache lokal (mungkin penuh):", error);
  }
}

function readLocalCache(): Database | null {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
    if (!raw) return null;
    return ensureDatabaseDefaults(JSON.parse(raw));
  } catch (error) {
    console.warn("[Firebase] Cache lokal rusak:", error);
    return null;
  }
}

/* =========================================================
   STATE CLOUD YANG DIKETAHUI (baseline untuk diff)
========================================================= */

interface CloudState {
  tables: RemoteTables;
  master: Record<MasterTable, Row[] | null>;
  migrated: boolean;
}

let remote: CloudState | null = null; // keadaan cloud terbaru yang diketahui (null = belum siap)
// Keadaan cloud yang terakhir DITAMPILKAN ke UI. Penghapusan hanya dikirim untuk baris yang
// ada di sini; baris baru dari perangkat lain (belum dilihat UI) tidak ikut terhapus.
let uiBaseline: CloudState | null = null;

function cloneState(s: CloudState): CloudState {
  return { tables: cloneRemoteTables(s.tables), master: { ...s.master }, migrated: s.migrated };
}
let legacyTablesRaw: Partial<Record<PerDocTable, Row[]>> = {};

function emptyMaster(): Record<MasterTable, Row[] | null> {
  return { programs: null, students: null, tutors: null };
}

function buildDatabase(state: CloudState): Database {
  const partial: Record<string, any> = {};

  for (const key of MASTER_TABLES) partial[key] = state.master[key] || [];

  for (const table of PER_DOC_TABLES) {
    partial[table] = state.migrated
      ? tableToArray(state.tables[table])
      : legacyTablesRaw[table] || [];
  }

  return recalculateAllLedgers(ensureDatabaseDefaults(partial));
}

function localArrays(db: Database): Partial<Record<PerDocTable, Row[]>> {
  const out: Partial<Record<PerDocTable, Row[]>> = {};
  for (const t of PER_DOC_TABLES) out[t] = ((db as any)[t] || []) as Row[];
  return out;
}

/* =========================================================
   PEMBACAAN PENUH DARI SERVER (pull)
========================================================= */

async function readAllFromServer(): Promise<CloudState> {
  await ensureAnonymousAuth();
  const fs = getFirestoreDb();

  const legacySnap = await getDocsFromServer(collection(fs, LEGACY_COLLECTION));

  const master = emptyMaster();
  const legacyRaw: Partial<Record<PerDocTable, Row[]>> = {};
  let migrated = false;

  legacySnap.forEach((d) => {
    const data: any = d.data();
    if (d.id === MIGRATION_DOC_ID) {
      migrated = data?.payload?.status === "completed";
      return;
    }
    if (!data || !("payload" in data) || !Array.isArray(data.payload)) return;
    if ((MASTER_TABLES as readonly string[]).includes(d.id)) {
      master[d.id as MasterTable] = data.payload;
    } else if ((PER_DOC_TABLES as readonly string[]).includes(d.id)) {
      legacyRaw[d.id as PerDocTable] = data.payload;
    }
  });

  const tables = emptyRemoteTables();

  if (migrated) {
    await Promise.all(
      PER_DOC_TABLES.map(async (table) => {
        const snap = await getDocsFromServer(collection(fs, table));
        snap.forEach((d) => {
          tables[table].set(d.id, { ...stripSystemFields(d.data()), id: d.id } as Row);
        });
      })
    );
  }

  legacyTablesRaw = legacyRaw;
  return { tables, master, migrated };
}

function markCacheConfirmed() {
  try {
    localStorage.setItem(CACHE_CONFIRMED_KEY, "1");
  } catch {
    /* ignore */
  }
}

function isCacheTrusted(): boolean {
  try {
    return isPersistentCacheEnabled() && localStorage.getItem(CACHE_CONFIRMED_KEY) === "1";
  } catch {
    return false;
  }
}

export async function readCloudDatabase(): Promise<{
  db: Database | null;
  updatedAt: string | null;
}> {
  try {
    const state = await readAllFromServer();
    remote = state;
    uiBaseline = cloneState(state);
    markCacheConfirmed();

    const empty =
      !state.migrated &&
      Object.values(state.master).every((v) => v === null) &&
      Object.keys(legacyTablesRaw).length === 0;
    if (empty) return { db: null, updatedAt: null };

    const database = buildDatabase(state);
    saveLocalCache(database);
    return { db: database, updatedAt: database.lastUpdated || null };
  } catch (error) {
    const c = classifyFirestoreError(error);
    console.error("[Firebase] Gagal membaca database:", c.kind, c.code, c.detail);
    return { db: null, updatedAt: null };
  }
}

export async function pullFromGoogleSheets(): Promise<Database | null> {
  setSyncState({ status: "syncing" });

  const cloud = await readCloudDatabase();

  if (cloud.db) {
    setSyncState({
      status: "success",
      lastSynced: new Date().toISOString(),
      errorMessage: remote && !remote.migrated
        ? "Mode baca-saja: migrasi database belum dijalankan (lihat MIGRASI_FIRESTORE.md)."
        : null,
    });
    return cloud.db;
  }

  const cached = readLocalCache();
  if (cached) {
    setSyncState({
      status: "error",
      errorMessage: "Server tidak dapat diakses. Menampilkan cache sementara.",
    });
    return recalculateAllLedgers(cached);
  }

  setSyncState({ status: "error", errorMessage: "Database Firebase tidak dapat diakses." });
  return null;
}

/* =========================================================
   PUSH (hanya baris yang berubah)
========================================================= */

class FirestoreCommitter implements Committer {
  async commit(ops: WriteOp[]): Promise<void> {
    const fs = getFirestoreDb();
    const batch = writeBatch(fs);
    for (const op of ops) {
      const ref = doc(fs, op.table, op.id);
      if (op.type === "set") batch.set(ref, op.data as Row);
      else batch.delete(ref);
    }
    await batch.commit();
  }
}

let pendingLocal: Database | null = null; // perubahan lokal yang belum selesai dikirim
let pushChain: Promise<unknown> = Promise.resolve();

function applyOpsToBaseline(state: CloudState, ops: WriteOp[]) {
  for (const op of ops) {
    if (op.type === "set") state.tables[op.table].set(op.id, op.data as Row);
    else state.tables[op.table].delete(op.id);
  }
}

async function writeMasterIfChanged(
  state: CloudState,
  normalized: Database
): Promise<{ ok: boolean; message?: string; pending?: boolean }> {
  const fs = getFirestoreDb();

  for (const key of MASTER_TABLES) {
    const next = cleanRow((normalized as any)[key] || []) as Row[];
    const known = state.master[key];

    if (known && stableStringify(known) === stableStringify(next)) continue;

    const bytes = new TextEncoder().encode(JSON.stringify(next)).length;
    if (bytes > MASTER_WARN_BYTES) {
      console.error(
        `[Firebase] Tabel master "${key}" sudah ${Math.round(bytes / 1024)} KB (batas dokumen 1024 KB). ` +
          `Pindahkan ke satu-dokumen-per-baris sebelum penuh.`
      );
    }

    try {
      await Promise.race([
        setDoc(doc(fs, LEGACY_COLLECTION, key), { payload: next }),
        new Promise((_, rej) => {
          const e: any = new Error("timeout");
          e.name = "SyncTimeoutError";
          setTimeout(() => rej(e), COMMIT_TIMEOUT_MS);
        }),
      ]);
      state.master[key] = next;
    } catch (error: any) {
      const c = classifyFirestoreError(error);
      console.error(`[Firebase] Simpan "${key}" gagal:`, c.kind, c.code, c.detail);
      if (c.kind === "timeout" || c.kind === "network") {
        state.master[key] = next; // antre di SDK
        return { ok: false, pending: true, message: c.message };
      }
      return { ok: false, message: c.message };
    }
  }
  return { ok: true };
}

async function performPush(localDb: Database): Promise<PushResult> {
  setSyncState({ status: "syncing" });

  try {
    await ensureAnonymousAuth();

    const normalized = ensureDatabaseDefaults(localDb);

    // Baseline harus siap: tanpa itu kita tidak tahu apa yang berubah
    // dan bisa menimpa data terbaru dengan data lama.
    if (!remote) {
      try {
        remote = await readAllFromServer();
        markCacheConfirmed();
      } catch (error) {
        const c = classifyFirestoreError(error);
        console.error("[Firebase] Baseline belum bisa dibaca:", c.kind, c.code, c.detail);
        saveUnsyncedBackup(normalized);
        setSyncState({ status: "error", errorMessage: "Menunggu koneksi untuk sinkron pertama." });
        return { success: false, pending: true, message: c.message };
      }
    }

    const state = remote;

    if (!state.migrated) {
      const message =
        "Migrasi database belum dijalankan. Penyimpanan ke cloud ditahan agar data tidak terpecah (lihat MIGRASI_FIRESTORE.md).";
      console.error("[Firebase]", message);
      saveUnsyncedBackup(normalized);
      setSyncState({ status: "error", errorMessage: message });
      return { success: false, message };
    }

    if (!uiBaseline) {
      const message = "Belum sinkron pertama kali; perubahan ditahan agar tidak menimpa data terbaru.";
      console.error("[Firebase]", message);
      saveUnsyncedBackup(normalized);
      setSyncState({ status: "error", errorMessage: message });
      return { success: false, pending: true, message };
    }

    // Merge 3 arah: hanya perubahan yang dibuat perangkat ini (relatif terhadap yang
    // pernah dilihatnya) yang dikirim. Data baru dari perangkat lain dipertahankan.
    const mergedObj: Record<string, any> = { ...normalized };
    for (const t of PER_DOC_TABLES) {
      mergedObj[t] = threeWayMergeRows(
        uiBaseline.tables[t],
        ((normalized as any)[t] || []) as Row[],
        state.tables[t]
      );
    }
    for (const k of MASTER_TABLES) {
      const remoteRows = state.master[k];
      const baseRows = uiBaseline.master[k];
      mergedObj[k] =
        remoteRows && baseRows && stableStringify(remoteRows) !== stableStringify(baseRows)
          ? mergeKeepOrder(baseRows, ((normalized as any)[k] || []) as Row[], remoteRows)
          : (normalized as any)[k] || [];
    }
    const mergedDb = ensureDatabaseDefaults(mergedObj);

    const plan = planWrites(state.tables, localArrays(mergedDb));

    if (plan.invalid.length > 0) {
      console.error(
        `[Firebase] ${plan.invalid.length} baris dilewati karena ID tidak valid:`,
        plan.invalid.slice(0, 10)
      );
    }

    const mass = findMassDeletes(plan, state.tables);
    if (mass.length > 0) {
      const message =
        "Penghapusan massal ditolak untuk melindungi data: " +
        mass.map((m) => `${m.table} (${m.deletes}/${m.total})`).join(", ");
      console.error("[Firebase]", message);
      setSyncState({ status: "error", errorMessage: message });
      return { success: false, message };
    }

    console.info(
      "[Firebase] Rencana tulis:",
      plan.ops.length,
      "operasi",
      Object.fromEntries(
        PER_DOC_TABLES.filter((t) => plan.stats[t].set || plan.stats[t].delete).map((t) => [
          t,
          plan.stats[t],
        ])
      )
    );

    const result = await commitInChunks(plan.ops, new FirestoreCommitter(), {
      timeoutMs: COMMIT_TIMEOUT_MS,
      log: console.warn,
    });

    if (result.status === "failed") {
      const e = result.error!;
      console.error("[Firebase] Push gagal:", e.kind, e.code, e.detail);
      setSyncState({ status: "error", errorMessage: e.message });
      // Sinkronkan ulang baseline agar UI menampilkan keadaan cloud yang sebenarnya.
      remote = null;
      saveUnsyncedBackup(normalized);
      return { success: false, message: e.message };
    }

    // Baseline mengikuti operasi yang sudah diserahkan ke SDK (antre / terkonfirmasi).
    applyOpsToBaseline(state, plan.ops);

    result.settleLater.then(() => {
      if (result.status === "pending") setSyncState({ status: "success", errorMessage: null });
    });

    const master = await writeMasterIfChanged(state, mergedDb);

    if (!master.ok && !master.pending) {
      setSyncState({ status: "error", errorMessage: master.message || "Gagal menyimpan." });
      saveUnsyncedBackup(normalized);
      return { success: false, message: master.message };
    }

    const finalDb = recalculateAllLedgers(mergedDb);
    uiBaseline = cloneState(state);
    saveLocalCache(finalDb);

    if (result.status === "pending" || master.pending || plan.invalid.length > 0) {
      const message =
        plan.invalid.length > 0
          ? `${plan.invalid.length} data dilewati karena ID tidak valid (lihat konsol).`
          : "Menunggu koneksi: perubahan tersimpan di perangkat dan akan dikirim otomatis.";
      setSyncState({ status: "error", errorMessage: message });
      return { success: false, pending: plan.invalid.length === 0, db: finalDb, message };
    }

    clearUnsyncedBackup();
    setSyncState({
      status: "success",
      lastSynced: new Date().toISOString(),
      errorMessage: null,
    });
    return { success: true, db: finalDb };
  } catch (error: any) {
    const c = classifyFirestoreError(error);
    console.error("[Firebase] Push gagal:", c.kind, c.code, c.detail, error);
    setSyncState({ status: "error", errorMessage: c.message });
    return { success: false, message: c.message };
  }
}

function saveUnsyncedBackup(db: Database) {
  try {
    localStorage.setItem(UNSYNCED_BACKUP_KEY, JSON.stringify({ at: new Date().toISOString(), db }));
  } catch {
    /* penyimpanan lokal penuh: abaikan, jangan menghentikan alur */
  }
}
function clearUnsyncedBackup() {
  try {
    localStorage.removeItem(UNSYNCED_BACKUP_KEY);
  } catch {
    /* ignore */
  }
}

let pushTimer: ReturnType<typeof window.setTimeout> | null = null;
let pendingPushResolvers: Array<(result: PushResult) => void> = [];

export function pushToGoogleSheets(localDb: Database, force = false): Promise<PushResult> {
  const snapshot = ensureDatabaseDefaults(localDb);
  pendingLocal = snapshot;

  return new Promise((resolve) => {
    pendingPushResolvers.push(resolve);

    if (pushTimer) {
      window.clearTimeout(pushTimer);
      pushTimer = null;
    }

    const execute = () => {
      pushTimer = null;
      const resolvers = pendingPushResolvers;
      pendingPushResolvers = [];

      // Serialisasi: satu push pada satu waktu, selalu memakai data lokal TERBARU.
      pushChain = pushChain.then(async () => {
        const latest = pendingLocal || snapshot;
        const result = await performPush(latest);
        if (pendingLocal === latest) pendingLocal = null;
        resolvers.forEach((r) => {
          try {
            r(result);
          } catch {
            /* ignore */
          }
        });
      });
    };

    if (force) execute();
    else pushTimer = window.setTimeout(execute, 500) as unknown as ReturnType<typeof window.setTimeout>;
  });
}

/* =========================================================
   REALTIME: satu listener per koleksi, perubahan inkremental
========================================================= */

export function subscribeToDatabaseChanges(callback: (db: Database) => void): () => void {
  let stopped = false;
  const unsubs: Unsubscribe[] = [];

  const live: CloudState = {
    tables: emptyRemoteTables(),
    master: emptyMaster(),
    migrated: false,
  };
  const gotFirst = new Set<string>();
  const serverConfirmed = new Set<string>();
  let perDocStarted = false;
  let emitTimer: number | null = null;

  const requiredKeys = () =>
    live.migrated ? [LEGACY_COLLECTION, ...PER_DOC_TABLES] : [LEGACY_COLLECTION];

  const ready = () => {
    const keys = requiredKeys();
    if (!keys.every((k) => gotFirst.has(k))) return false;
    // Baseline hanya dipercaya bila sudah dikonfirmasi server, atau cache persisten
    // yang sebelumnya pernah dikonfirmasi server.
    return keys.every((k) => serverConfirmed.has(k)) || isCacheTrusted();
  };

  const emit = () => {
    emitTimer = null;
    if (stopped || !ready()) return;

    const previous = remote;
    const next: CloudState = {
      tables: cloneRemoteTables(live.tables),
      master: { ...live.master },
      migrated: live.migrated,
    };

    let finalDb = buildDatabase(next);

    // Ada perubahan lokal yang belum terkirim? Pertahankan di atas data cloud baru.
    if (pendingLocal && previous && previous.migrated && next.migrated) {
      const merged: Record<string, any> = { ...pendingLocal };
      for (const t of PER_DOC_TABLES) {
        merged[t] = threeWayMergeRows(previous.tables[t], (pendingLocal as any)[t] || [], next.tables[t]);
      }
      finalDb = recalculateAllLedgers(ensureDatabaseDefaults(merged));
    }

    remote = next;
    uiBaseline = cloneState(next);
    if (pendingLocal) pendingLocal = finalDb;
    if (serverConfirmed.size >= requiredKeys().length) markCacheConfirmed();

    saveLocalCache(finalDb);
    setSyncState({
      status: "success",
      lastSynced: new Date().toISOString(),
      errorMessage: next.migrated
        ? null
        : "Mode baca-saja: migrasi database belum dijalankan (lihat MIGRASI_FIRESTORE.md).",
    });
    callback(finalDb);
  };

  const scheduleEmit = () => {
    if (emitTimer !== null) return;
    emitTimer = window.setTimeout(emit, 30);
  };

  const onError = (name: string) => (error: any) => {
    const c = classifyFirestoreError(error);
    console.error(`[Firebase] Listener "${name}" gagal:`, c.kind, c.code, c.detail);
    setSyncState({ status: "error", errorMessage: c.message });
  };

  const startPerDocListeners = () => {
    if (perDocStarted || stopped) return;
    perDocStarted = true;
    const fs = getFirestoreDb();

    for (const table of PER_DOC_TABLES) {
      const unsub = onSnapshot(
        collection(fs, table),
        (snap) => {
          snap.docChanges().forEach((change) => {
            const id = change.doc.id;
            if (change.type === "removed") live.tables[table].delete(id);
            else
              live.tables[table].set(id, {
                ...stripSystemFields(change.doc.data()),
                id,
              } as Row);
          });
          gotFirst.add(table);
          if (!snap.metadata.fromCache) serverConfirmed.add(table);
          scheduleEmit();
        },
        onError(table)
      );
      unsubs.push(unsub);
    }
  };

  ensureAnonymousAuth()
    .then(() => {
      if (stopped) return;
      const fs = getFirestoreDb();

      const unsub = onSnapshot(
        collection(fs, LEGACY_COLLECTION),
        (snap) => {
          snap.docChanges().forEach((change) => {
            const id = change.doc.id;
            const data: any = change.doc.data();
            if (id === MIGRATION_DOC_ID) {
              live.migrated =
                change.type !== "removed" && data?.payload?.status === "completed";
              return;
            }
            if (change.type === "removed" || !Array.isArray(data?.payload)) return;
            if ((MASTER_TABLES as readonly string[]).includes(id)) {
              live.master[id as MasterTable] = data.payload;
            } else if ((PER_DOC_TABLES as readonly string[]).includes(id)) {
              legacyTablesRaw = { ...legacyTablesRaw, [id]: data.payload };
            }
          });

          gotFirst.add(LEGACY_COLLECTION);
          if (!snap.metadata.fromCache) serverConfirmed.add(LEGACY_COLLECTION);
          if (live.migrated) startPerDocListeners();
          scheduleEmit();
        },
        onError(LEGACY_COLLECTION)
      );
      unsubs.push(unsub);
    })
    .catch((error) => {
      const c = classifyFirestoreError(error);
      console.error("[Firebase] Gagal masuk (auth anonim):", c.kind, c.code, c.detail);
      setSyncState({ status: "error", errorMessage: "Gagal terhubung ke Firebase." });
    });

  return () => {
    stopped = true;
    if (emitTimer !== null) window.clearTimeout(emitTimer);
    unsubs.forEach((u) => u());
  };
}

/* =========================================================
   QUERY RIWAYAT SESI (tanggal + pagination)
   Disiapkan untuk pemuatan bertahap. Memakai field `tanggal`
   (format YYYY-MM-DD) sehingga hari/bulan/rentang bisa di-query
   langsung di server. Satu field -> tidak perlu composite index.
========================================================= */

export interface SessionPage {
  rows: Row[];
  cursor: QueryDocumentSnapshot | null;
  done: boolean;
}

export async function fetchSessionsByDateRange(
  startDate: string, // "YYYY-MM-DD" (inklusif)
  endDate: string, // "YYYY-MM-DD" (inklusif)
  options: { pageSize?: number; cursor?: QueryDocumentSnapshot | null } = {}
): Promise<SessionPage> {
  await ensureAnonymousAuth();
  const fs = getFirestoreDb();
  const pageSize = options.pageSize ?? 100;

  const constraints: any[] = [
    where("tanggal", ">=", startDate),
    where("tanggal", "<=", endDate),
    orderBy("tanggal", "desc"),
  ];
  if (options.cursor) constraints.push(startAfter(options.cursor));
  constraints.push(qLimit(pageSize));

  const snap = await getDocs(query(collection(fs, "sessions"), ...constraints));
  const rows = snap.docs.map((d) => ({ ...stripSystemFields(d.data()), id: d.id }) as Row);

  return {
    rows,
    cursor: snap.docs.length ? snap.docs[snap.docs.length - 1] : null,
    done: snap.docs.length < pageSize,
  };
}

export function monthRange(year: number, month1to12: number): [string, string] {
  const mm = String(month1to12).padStart(2, "0");
  return [`${year}-${mm}-01`, `${year}-${mm}-31`];
}

/* =========================================================
   FORCE REFRESH & CACHE
========================================================= */

export async function forceRefreshFromGoogleSheets(): Promise<Database | null> {
  return pullFromGoogleSheets();
}

export function clearGoogleSheetsCache(): void {
  try {
    localStorage.removeItem(LOCAL_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}
