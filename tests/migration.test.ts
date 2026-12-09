import { test } from "node:test";
import assert from "node:assert/strict";
import { runMigration, emptyRawTables, MIGRATION_SRC, type MigrationIO, type LegacyTables, type RawTables } from "../src/lib/migrationCore";
import { PER_DOC_TABLES, type WriteOp } from "../src/lib/syncCore";

function makeLegacy(n = 1500): LegacyTables {
  const sessions = Array.from({ length: n }, (_, i) => ({
    id: `RP-${(1_800_000_000_000 + i * 1000).toString(36).toUpperCase()}-AB${i}`,
    tanggal: `2026-${String(1 + (i % 12)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`,
    siswaId: "S" + (i % 40), siswaNama: "Siswa " + (i % 40), tutorId: "T" + (i % 7), tutorNama: "Tutor", programId: "P1", programNama: "Calistung",
    tarifSiswaSnapshot: 50000, honorTutorSnapshot: 30000 + (i % 3) * 1000, catatan: i % 5 ? undefined : "uji",
  }));
  const payments = Array.from({ length: 200 }, (_, i) => ({ id: "PAY-" + i, tanggal: "2026-03-01", siswaId: "S1", jumlah: 100000 + i, tutorId: undefined }));
  return JSON.parse(JSON.stringify({ sessions, payments, slips: [{ id: "SLIP-1", tanggal: "2026-04-01", tutorId: "T1", jumlah: 9000 }], attendanceReports: [{ id: "ATT-1", tanggal: "2026-04-01", fotoJurnal: "https://drive/x" }] }));
}

class FakeIO implements MigrationIO {
  newDocs: RawTables = emptyRawTables();
  status: any = null; backups: Record<string, unknown> = {}; batches = 0; failOnBatch = 0; logs: string[] = [];
  constructor(public legacy: LegacyTables) {}
  async readLegacy() { return JSON.parse(JSON.stringify(this.legacy)); }
  async readNew() { const r = emptyRawTables(); for (const t of PER_DOC_TABLES) this.newDocs[t].forEach((v, k) => r[t].set(k, JSON.parse(JSON.stringify(v)))); return r; }
  async writeBatch(ops: WriteOp[]) {
    this.batches++;
    if (this.failOnBatch && this.batches === this.failOnBatch) throw new Error("jaringan putus");
    assert.ok(ops.length <= 400);
    for (const op of ops) op.type === "set" ? this.newDocs[op.table].set(op.id, { ...op.data! }) : this.newDocs[op.table].delete(op.id);
  }
  async writeStatus(s: any) { this.status = s; }
  async deleteStatus() { this.status = null; }
  async saveBackup(name: string, c: unknown) { this.backups[name] = c; return name; }
  log(m: string) { this.logs.push(m); }
}
const total = (io: FakeIO) => PER_DOC_TABLES.reduce((a, t) => a + io.newDocs[t].size, 0);
const legacyTotal = (l: LegacyTables) => PER_DOC_TABLES.reduce((a, t) => a + (l[t]?.length || 0), 0);

test("dry-run tidak menulis apa pun", async () => {
  const io = new FakeIO(makeLegacy());
  const r = await runMigration(io, "dry-run");
  assert.ok(r.ok); assert.equal(total(io), 0); assert.equal(io.status, null);
  assert.equal(r.plan!.toWrite.length, legacyTotal(io.legacy));
});

test("execute: semua baris pindah, isi sama, ledger-sum sama, status selesai; data lama tidak berubah", async () => {
  const legacy = makeLegacy(); const before = JSON.stringify(legacy);
  const io = new FakeIO(legacy);
  const r = await runMigration(io, "execute");
  assert.ok(r.ok, r.message);
  assert.equal(total(io), legacyTotal(legacy));
  assert.equal(io.status.status, "completed");
  assert.equal(r.verify!.perTable.sessions.legacy, 1500);
  assert.equal(r.verify!.perTable.sessions.legacySum!.tarifSiswaSnapshot, r.verify!.perTable.sessions.newSum!.tarifSiswaSnapshot);
  assert.equal(JSON.stringify(io.legacy), before);
  assert.ok(Object.keys(io.backups).length >= 1);
});

test("menjalankan ulang aman: 0 tulisan baru, tidak ada duplikasi", async () => {
  const io = new FakeIO(makeLegacy());
  await runMigration(io, "execute");
  const n = total(io), b = io.batches;
  const r2 = await runMigration(io, "execute");
  assert.ok(r2.ok); assert.equal(r2.written, 0); assert.equal(io.batches, b); assert.equal(total(io), n);
});

test("gagal di tengah (jaringan putus) -> status TIDAK ditulis; jalankan ulang menuntaskan tanpa duplikat", async () => {
  const io = new FakeIO(makeLegacy()); io.failOnBatch = 2;
  await assert.rejects(runMigration(io, "execute"), /jaringan putus/);
  assert.equal(io.status, null); assert.ok(total(io) > 0 && total(io) < legacyTotal(io.legacy));
  io.failOnBatch = 0;
  const r = await runMigration(io, "execute");
  assert.ok(r.ok); assert.equal(total(io), legacyTotal(io.legacy)); assert.equal(io.status.status, "completed");
});

test("baris tanpa ID -> BERHENTI sebelum menulis apa pun", async () => {
  const legacy = makeLegacy(50); (legacy.sessions as any[]).push({ tanggal: "2026-01-01" });
  const io = new FakeIO(legacy);
  const r = await runMigration(io, "execute");
  assert.equal(r.ok, false); assert.equal(total(io), 0); assert.equal(io.status, null);
  assert.equal(r.plan!.blocking.length, 1);
});

test("ID ganda isi berbeda -> berhenti; ID ganda isi sama -> digabung dengan peringatan", async () => {
  const l1 = makeLegacy(10); (l1.sessions as any[]).push({ ...(l1.sessions as any[])[0], catatan: "BEDA" });
  assert.equal((await runMigration(new FakeIO(l1), "dry-run")).ok, false);
  const l2 = makeLegacy(10); (l2.sessions as any[]).push({ ...(l2.sessions as any[])[0] });
  const r2 = await runMigration(new FakeIO(l2), "execute");
  assert.ok(r2.ok); assert.equal(r2.plan!.warnings.length >= 1, true);
});

test("sesi kembar (tanggal+tutor+siswa+program sama) TIDAK dibuang, hanya diperingatkan", async () => {
  const l = makeLegacy(5); const s0 = (l.sessions as any[])[0];
  (l.sessions as any[]).push({ ...s0, id: "RP-LEGACY-DUP" });
  const io = new FakeIO(l); const r = await runMigration(io, "execute");
  assert.ok(r.ok); assert.ok(io.newDocs.sessions.has("RP-LEGACY-DUP"));
  assert.ok(r.plan!.warnings.some((w) => w.id === "RP-LEGACY-DUP"));
});

test("verify mendeteksi baris hilang / isi diubah dan menolak menandai selesai", async () => {
  const io = new FakeIO(makeLegacy(100));
  await runMigration(io, "execute");
  const victim = Array.from(io.newDocs.sessions.keys())[3];
  io.newDocs.sessions.get(victim)!.tarifSiswaSnapshot = 1;
  io.newDocs.sessions.delete(Array.from(io.newDocs.sessions.keys())[5]);
  const v = await runMigration(io, "verify");
  assert.equal(v.ok, false);
  assert.equal(v.verify!.perTable.sessions.missing, 1); assert.equal(v.verify!.perTable.sessions.differing, 1);
});

test("baris yang sudah diedit via app baru tidak ditimpa saat migrasi dijalankan ulang", async () => {
  const io = new FakeIO(makeLegacy(20));
  await runMigration(io, "execute");
  const id = Array.from(io.newDocs.sessions.keys())[0];
  const edited = { ...io.newDocs.sessions.get(id)!, tanggal: "2027-01-01" }; delete (edited as any)._src; delete (edited as any)._runId;
  io.newDocs.sessions.set(id, edited);
  const r = await runMigration(io, "execute");
  assert.ok(r.ok); assert.equal(io.newDocs.sessions.get(id)!.tanggal, "2027-01-01");
  assert.equal(r.verify!.perTable.sessions.editedAfterMigration, 1);
});

test("rollback: hapus hanya hasil migrasi, simpan baris edit/baru, data lama utuh, status dicabut", async () => {
  const io = new FakeIO(makeLegacy(20));
  await runMigration(io, "execute");
  const keep = Array.from(io.newDocs.sessions.keys())[0];
  io.newDocs.sessions.set(keep, { id: keep, tanggal: "2027-01-01" });            // diedit (tanpa _src)
  io.newDocs.sessions.set("RP-POST-CUTOVER", { id: "RP-POST-CUTOVER", tanggal: "2027-02-02" }); // dibuat setelah cutover
  const before = JSON.stringify(io.legacy);
  const r = await runMigration(io, "rollback");
  assert.ok(r.ok); assert.equal(io.status, null);
  assert.deepEqual(Array.from(io.newDocs.sessions.keys()).sort(), [keep, "RP-POST-CUTOVER"].sort());
  assert.equal(JSON.stringify(io.legacy), before);
  assert.ok(Object.keys(io.backups).some((k) => k.startsWith("new-collections-")));
});

test("skala: 60.000 sesi dimigrasikan & diverifikasi dalam waktu wajar", async () => {
  const io = new FakeIO(makeLegacy(60000));
  const t0 = Date.now(); const r = await runMigration(io, "execute"); const dt = Date.now() - t0;
  assert.ok(r.ok, r.message); assert.equal(io.newDocs.sessions.size, 60000);
  console.log(`   60.000 sesi: ${dt} ms, ${io.batches} batch`);
  assert.ok(dt < 20000);
});

test("ID kembar pada sesi BERBEDA (kasus nyata RP-32037): keduanya dipertahankan, ID kedua baru & deterministik", async () => {
  const l = makeLegacy(5);
  const a: any = { id: "RP-32037", tanggal: "2026-10-03", siswaId: "RBS150", siswaNama: "Aqiq", tutorId: "RBT02", programId: "PB-08", tarifSiswaSnapshot: 25000, honorTutorSnapshot: 15000 };
  const b: any = { id: "RP-32037", tanggal: "2026-09-17", siswaId: "RBS34", siswaNama: "Nadin", tutorId: "RBT15", programId: "PB-02", tarifSiswaSnapshot: 10000, honorTutorSnapshot: 7000 };
  (l.sessions as any[]).push(a, b);
  const io = new FakeIO(l);
  const r = await runMigration(io, "execute");
  assert.ok(r.ok, r.message);
  assert.equal(io.newDocs.sessions.size, 7);
  assert.equal(io.newDocs.sessions.get("RP-32037")!.siswaNama, "Aqiq");
  assert.equal(io.newDocs.sessions.get("RP-32037-RBS34")!.siswaNama, "Nadin");
  assert.equal(io.newDocs.sessions.get("RP-32037-RBS34")!._origId, "RP-32037");
  assert.equal(r.remaps!.length, 1);
  const sum = (m: Map<string, any>) => Array.from(m.values()).reduce((x, y) => x + y.tarifSiswaSnapshot, 0);
  assert.equal(sum(io.newDocs.sessions), (l.sessions as any[]).reduce((x, y) => x + y.tarifSiswaSnapshot, 0)); // total tarif tidak berubah
  const again = await runMigration(io, "execute");
  assert.ok(again.ok); assert.equal(again.written, 0); assert.equal(io.newDocs.sessions.size, 7);
});

test("ID kembar dengan tanggal+tutor+siswa+program SAMA tapi isi berbeda tetap menghentikan migrasi", async () => {
  const l = makeLegacy(3);
  const x: any = { id: "RP-1", tanggal: "2026-10-03", siswaId: "S", tutorId: "T", programId: "P", tarifSiswaSnapshot: 1 };
  (l.sessions as any[]).push(x, { ...x, tarifSiswaSnapshot: 2 });
  const r = await runMigration(new FakeIO(l), "dry-run");
  assert.equal(r.ok, false); assert.equal(r.plan!.blocking.length, 1);
});
