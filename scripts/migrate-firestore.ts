/* =========================================================
   scripts/migrate-firestore.ts

   Pakai:
     npx tsx scripts/migrate-firestore.ts dry-run    (default, TIDAK menulis)
     npx tsx scripts/migrate-firestore.ts execute    (tulis + verifikasi + tandai selesai)
     npx tsx scripts/migrate-firestore.ts verify     (bandingkan ulang isi)
     npx tsx scripts/migrate-firestore.ts rollback   (hapus HASIL migrasi saja)

   Dokumen lama (rumahBelajar/sessions dst.) TIDAK PERNAH dihapus/diubah.
   Cadangan JSON selalu ditulis ke folder backups/ sebelum apa pun.
========================================================= */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  collection,
  doc,
  getDocsFromServer,
  setDoc,
  deleteDoc,
  writeBatch,
} from "firebase/firestore";
import { getFirestoreDb, ensureAnonymousAuth } from "../src/lib/firebaseConfig";
import { PER_DOC_TABLES, type WriteOp } from "../src/lib/syncCore";
import {
  runMigration,
  emptyRawTables,
  type MigrationIO,
  type LegacyTables,
} from "../src/lib/migrationCore";

const mode = (process.argv[2] || "dry-run") as "dry-run" | "execute" | "verify" | "rollback";
if (!["dry-run", "execute", "verify", "rollback"].includes(mode)) {
  console.error("Mode tidak dikenal:", mode);
  process.exit(2);
}

const io: MigrationIO = {
  async readLegacy() {
    await ensureAnonymousAuth();
    const snap = await getDocsFromServer(collection(getFirestoreDb(), "rumahBelajar"));
    const out: LegacyTables = {};
    snap.forEach((d) => {
      const data: any = d.data();
      if ((PER_DOC_TABLES as readonly string[]).includes(d.id)) {
        if (!Array.isArray(data?.payload)) {
          throw new Error(`Dokumen lama "${d.id}" tidak berisi payload array; dihentikan.`);
        }
        (out as any)[d.id] = data.payload;
      }
    });
    return out;
  },
  async readNew() {
    const fsdb = getFirestoreDb();
    const raw = emptyRawTables();
    for (const t of PER_DOC_TABLES) {
      const snap = await getDocsFromServer(collection(fsdb, t));
      snap.forEach((d) => raw[t].set(d.id, { ...d.data(), id: d.id }));
    }
    return raw;
  },
  async writeBatch(ops: WriteOp[]) {
    const fsdb = getFirestoreDb();
    const b = writeBatch(fsdb);
    for (const op of ops) {
      const ref = doc(fsdb, op.table, op.id);
      if (op.type === "set") b.set(ref, op.data!);
      else b.delete(ref);
    }
    await b.commit();
  },
  async writeStatus(status) {
    await setDoc(doc(getFirestoreDb(), "rumahBelajar", "migrationStatus"), { payload: status });
  },
  async deleteStatus() {
    await deleteDoc(doc(getFirestoreDb(), "rumahBelajar", "migrationStatus"));
  },
  async saveBackup(name, content) {
    fs.mkdirSync("backups", { recursive: true });
    const file = path.join("backups", `${name}.json`);
    const text = JSON.stringify(content);
    fs.writeFileSync(file, text);
    const sha = crypto.createHash("sha256").update(text).digest("hex");
    fs.writeFileSync(file + ".sha256", sha + "\n");
    return `${file} (sha256 ${sha.slice(0, 12)}…)`;
  },
  log: (m) => console.log("[migrasi]", m),
};

runMigration(io, mode)
  .then((r) => {
    const reportFile = path.join("backups", `report-${mode}-${Date.now()}.json`);
    fs.mkdirSync("backups", { recursive: true });
    fs.writeFileSync(reportFile, JSON.stringify(r, null, 2));
    console.log("\n=== HASIL:", r.ok ? "OK" : "GAGAL", "===");
    console.log(r.message);
    if (r.plan) {
      console.log("Jumlah data lama:", r.plan.legacyCounts);
      console.log("Peringatan:", r.plan.warnings.length, "| Bermasalah:", r.plan.blocking.length);
      r.plan.blocking.slice(0, 20).forEach((p) => console.log("  ✗", p.table, p.id, p.reason));
    }
    if (r.remaps?.length) {
      console.log("\nSesi ber-ID kembar yang diberi ID baru (kedua sesi tetap dipertahankan):");
      r.remaps.forEach((m) => console.log("  ", m.originalId, "->", m.newId, "|", m.reason));
    }
    if (r.verify) console.log("Verifikasi:", JSON.stringify(r.verify.perTable, null, 2));
    console.log("Laporan lengkap:", reportFile);
    process.exit(r.ok ? 0 : 1);
  })
  .catch((e) => {
    console.error("[migrasi] ERROR:", e?.code || "", e?.message || e);
    process.exit(1);
  });
