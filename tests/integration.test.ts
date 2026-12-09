import { test } from "node:test";
import assert from "node:assert/strict";
import {
  generateCleanDatabase, addSessionTransaction, addPaymentTransaction, deleteSessionTransaction,
  updateSessionDetails, recalculateAllLedgers, ensureDatabaseDefaults, getStudentBalance, getTutorHonorBalance,
  getKasLembagaBalance, type Database,
} from "../src/lib/db";
import { planWrites, emptyRemoteTables, tableToArray, PER_DOC_TABLES, MASTER_TABLES, stripSystemFields, type Row } from "../src/lib/syncCore";

// Waktu dikendalikan agar ID (berisi Date.now) naik 1 detik per aksi, seperti pemakaian nyata.
let clock = 1_800_000_000_000;
const realNow = Date.now; Date.now = () => (clock += 1000);

function seed(): Database {
  let db = generateCleanDatabase();
  db.programs = [{ id: "P1", nama: "Calistung", jenjang: "SD", mapel: "Dasar", durasi: 60, tarifSiswa: 50000, honorTutor: 30000 }] as any;
  db.students = Array.from({ length: 12 }, (_, i) => ({ id: "S" + i, nama: "Siswa " + i, programId: "P1" })) as any;
  db.tutors = Array.from({ length: 4 }, (_, i) => ({ id: "T" + i, nama: "Tutor " + i, idLogin: "t" + i })) as any;
  return db;
}
const dateOf = (i: number) => `${2026 + Math.floor(i / 336)}-${String(1 + (Math.floor(i / 28) % 12)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`;
function fill(db: Database, n: number): Database {
  for (let i = 0; i < n; i++) {
    db = addSessionTransaction(db, { tanggal: dateOf(i), siswaId: "S" + (i % 12), tutorId: "T" + (i % 4), programId: "P1" });
    if (i % 10 === 0) db = addPaymentTransaction(db, { tanggal: "2026-06-01", siswaId: "S" + (i % 12), jumlah: 100000 + i, metode: i % 20 === 0 ? "tutor" : "admin", tutorId: i % 20 === 0 ? "T1" : undefined });
  }
  return db;
}

function viaCloud(db: Database, fromRemote = emptyRemoteTables()) {
  const plan = planWrites(fromRemote, db as any);
  for (const op of plan.ops) {
    if (op.type === "set") fromRemote[op.table].set(op.id, { ...op.data! });
    else fromRemote[op.table].delete(op.id);
  }
  const partial: any = {};
  for (const k of MASTER_TABLES) partial[k] = (db as any)[k];
  for (const t of PER_DOC_TABLES) partial[t] = tableToArray(new Map(Array.from(fromRemote[t]).map(([k, v]) => [k, { ...stripSystemFields(v), id: k } as Row])));
  return { rebuilt: recalculateAllLedgers(ensureDatabaseDefaults(partial)), remote: fromRemote, plan };
}

test("ledger (siswa/tutor/kas) murni turunan: dibuang lalu dibangun ulang = identik", () => {
  const db = fill(seed(), 120);
  const stripped = { ...db, studentLedger: [], tutorLedger: [], kas: [] };
  assert.deepEqual({ ...recalculateAllLedgers(stripped), lastUpdated: "" }, { ...db, lastUpdated: "" }); // lastUpdated memang diperbarui saat recalc
  assert.ok(db.studentLedger.length > 100 && db.tutorLedger.length > 100);
});

test("pecah per-dokumen lalu rakit ulang = Database identik (isi, urutan, saldo, relasi)", () => {
  const db = fill(seed(), 300);
  const { rebuilt } = viaCloud(db);
  for (const t of [...PER_DOC_TABLES, "studentLedger", "tutorLedger", "kas"] as const)
    assert.deepEqual(JSON.parse(JSON.stringify((rebuilt as any)[t])), JSON.parse(JSON.stringify((db as any)[t])), `tabel ${t} berbeda`);
  for (let i = 0; i < 12; i++) assert.equal(getStudentBalance(rebuilt, "S" + i), getStudentBalance(db, "S" + i));
  for (let i = 0; i < 4; i++) assert.equal(getTutorHonorBalance(rebuilt, "T" + i), getTutorHonorBalance(db, "T" + i));
  assert.equal(getKasLembagaBalance(rebuilt), getKasLembagaBalance(db));
  assert.deepEqual(rebuilt.sessions.slice(0, 4).map((s) => s.id), db.sessions.slice(0, 4).map((s) => s.id)); // "Aktivitas Terbaru"
});

test("tambah, edit, hapus sesi lewat fungsi asli => tepat 1 dokumen berubah per aksi", () => {
  let db = fill(seed(), 50);
  let { remote } = viaCloud(db);
  const step = (next: Database) => { const r = viaCloud(next, remote); remote = r.remote; db = next; return r; };

  let r = step(addSessionTransaction(db, { tanggal: "2030-12-30", siswaId: "S1", tutorId: "T2", programId: "P1" }));
  assert.deepEqual(r.plan.ops.map((o) => o.type), ["set"]);

  const id = db.sessions[0].id;
  r = step(updateSessionDetails(db, id, { siswaId: "S1", programId: "P1", tanggal: "2030-12-29", context: "siswa" }));
  assert.equal(r.plan.ops.length, 1); assert.equal(r.plan.ops[0].id, id);

  r = step(deleteSessionTransaction(db, id));
  assert.deepEqual(r.plan.ops.map((o) => `${o.type}:${o.id}`), [`delete:${id}`]);
  assert.equal(remote.sessions.size, 50);
});

test("100 sesi berurutan: tiap simpan hanya 1 dokumen (bukan menulis ulang seluruh tabel)", () => {
  let db = seed(); let { remote } = viaCloud(db); let maxOps = 0;
  for (let i = 0; i < 100; i++) {
    db = addSessionTransaction(db, { tanggal: dateOf(1000 + i), siswaId: "S" + (i % 12), tutorId: "T" + (i % 4), programId: "P1" });
    const r = viaCloud(db, remote); remote = r.remote; maxOps = Math.max(maxOps, r.plan.ops.length);
  }
  assert.equal(maxOps, 1); assert.equal(remote.sessions.size, 100);
});

test("bukti penyebab: estimasi ukuran dokumen lama 'sessions' vs batas 1 MiB, dan ukuran per baris baru", () => {
  // Estimasi ukuran sesuai aturan Firestore: nama field (utf8+1) + nilai (string utf8+1, angka 8, boolean 1, null 1)
  const sz = (v: any): number => v === null || v === undefined ? 1 : typeof v === "string" ? new TextEncoder().encode(v).length + 1 : typeof v === "number" ? 8 : typeof v === "boolean" ? 1 : Array.isArray(v) ? v.reduce((a, x) => a + sz(x), 0) : Object.entries(v).reduce((a, [k, x]) => a + new TextEncoder().encode(k).length + 1 + sz(x), 0);
  const db = fill(seed(), 40);
  const perSession = Math.round(db.sessions.reduce((a, s) => a + sz(s), 0) / db.sessions.length);
  const perLedger = Math.round(db.studentLedger.reduce((a, s) => a + sz(s), 0) / db.studentLedger.length);
  const LIMIT = 1_048_576;
  console.log(`   ±${perSession} B/sesi -> dokumen 'sessions' penuh di ±${Math.floor(LIMIT / perSession)} sesi; ±${perLedger} B/baris ledger siswa -> ±${Math.floor(LIMIT / perLedger)} baris`);
  assert.ok(perSession < 1000 && perSession > 100);
});

Date.now = realNow;
