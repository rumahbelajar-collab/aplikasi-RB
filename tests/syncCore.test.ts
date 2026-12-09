import { test } from "node:test";
import assert from "node:assert/strict";
import {
  planWrites, findMassDeletes, chunkOps, emptyRemoteTables, threeWayMergeRows, mergeKeepOrder,
  tableToArray, compareNewestFirst, commitInChunks, classifyFirestoreError, validateDocId,
  type Committer, type WriteOp, type Row, type RemoteTables,
} from "../src/lib/syncCore";

const S = (id: string, tanggal = "2026-12-01", extra: any = {}): Row => ({ id, tanggal, siswaId: "S1", tutorId: "T1", programId: "P1", ...extra });
const remoteWith = (rows: Row[]): RemoteTables => { const r = emptyRemoteTables(); rows.forEach((x) => r.sessions.set(x.id, x)); return r; };

test("planWrites: tanpa perubahan = 0 operasi", () => {
  const rows = [S("RP-1"), S("RP-2")];
  assert.equal(planWrites(remoteWith(rows), { sessions: rows }).ops.length, 0);
});

test("planWrites: tambah/ubah/hapus menghasilkan tepat 1 operasi masing-masing", () => {
  const remote = remoteWith([S("RP-1"), S("RP-2"), S("RP-3")]);
  const local = [S("RP-1"), S("RP-2", "2026-12-02"), S("RP-4")];
  const { ops } = planWrites(remote, { sessions: local });
  const key = ops.map((o) => `${o.type}:${o.id}`).sort();
  assert.deepEqual(key, ["delete:RP-3", "set:RP-2", "set:RP-4"]);
});

test("planWrites: field undefined dibuang, urutan properti tidak dianggap perubahan", () => {
  const r2 = emptyRemoteTables(); r2.payments.set("PAY-1", { id: "PAY-1", jumlah: 5, a: 1 });
  const p2 = planWrites(r2, { payments: [{ a: 1, jumlah: 5, id: "PAY-1", tutorId: undefined } as any] });
  assert.equal(p2.ops.length, 0);
});

test("planWrites: ID tidak valid dilewati & dilaporkan, tidak menggagalkan baris lain", () => {
  const p = planWrites(emptyRemoteTables(), { sessions: [S("ok-1"), S("a/b"), { tanggal: "x" } as any, S("__x__")] });
  assert.equal(p.ops.length, 1);
  assert.equal(p.invalid.length, 3);
  assert.equal(validateDocId(".."), "ID tidak boleh . atau ..");
});

test("pengaman hapus massal menolak data lokal kosong, tapi mengizinkan hapus 1 sesi", () => {
  const rows = Array.from({ length: 200 }, (_, i) => S("RP-" + i));
  const remote = remoteWith(rows);
  assert.equal(findMassDeletes(planWrites(remote, { sessions: [] }), remote).length, 1);
  assert.equal(findMassDeletes(planWrites(remote, { sessions: rows.slice(1) }), remote).length, 0);
});

test("chunkOps memecah 1000 jadi 400/400/200 (batas Firestore 500)", () => {
  assert.deepEqual(chunkOps(Array.from({ length: 1000 }, (_, i) => i)).map((c) => c.length), [400, 400, 200]);
});

test("urutan: terbaru dibuat di depan (meniru unshift), ID lama tanpa waktu di belakang", () => {
  const t = (ms: number) => `RP-${ms.toString(36).toUpperCase()}-ABCD1234`;
  const base = 1_800_000_000_000;
  const map = new Map<string, Row>();
  [S(t(base)), S(t(base + 5000)), S("RP-001", "2030-01-01"), S(t(base + 9000))].forEach((r) => map.set(r.id, r));
  const ids = tableToArray(map).map((r) => r.id);
  assert.deepEqual(ids, [t(base + 9000), t(base + 5000), t(base), "RP-001"]);
  assert.ok(compareNewestFirst(S("RP-001", "2026-02-01"), S("RP-002", "2026-01-01")) < 0);
});

test("3 arah: sesi baru dari perangkat lain TIDAK terhapus oleh perangkat yang datanya basi", () => {
  const base = remoteWith([S("RP-1")]).sessions;
  const remoteNow = remoteWith([S("RP-1"), S("RP-X-from-B")]).sessions;
  const staleLocal = [S("RP-1"), S("RP-NEW-from-A")];
  const merged = threeWayMergeRows(base, staleLocal, remoteNow).map((r) => r.id).sort();
  assert.deepEqual(merged, ["RP-1", "RP-NEW-from-A", "RP-X-from-B"]);
});

test("3 arah: hapus lokal diterapkan, edit lokal menang, edit remote pada baris lain tetap", () => {
  const base = remoteWith([S("1"), S("2"), S("3")]).sessions;
  const remoteNow = remoteWith([S("1"), S("2"), S("3", "2026-12-09")]).sessions;
  const local = [S("1", "2026-12-05"), S("3")]; // edit 1, hapus 2
  const m = new Map(threeWayMergeRows(base, local, remoteNow).map((r) => [r.id, r]));
  assert.equal(m.has("2"), false);
  assert.equal(m.get("1")!.tanggal, "2026-12-05");
  assert.equal(m.get("3")!.tanggal, "2026-12-09");
});

test("mergeKeepOrder mempertahankan urutan lokal & menambah baris remote baru", () => {
  const base = [S("a"), S("b")];
  const out = mergeKeepOrder(base, [S("b"), S("a", "2026-01-02")], [S("a"), S("b"), S("c")]);
  assert.deepEqual(out.map((r) => r.id), ["b", "a", "c"]);
});

/* ---- commitInChunks ---- */
const ops = (n: number): WriteOp[] => Array.from({ length: n }, (_, i) => ({ type: "set", table: "sessions", id: "R" + i, data: S("R" + i) }));

test("commit: semua batch terkonfirmasi", async () => {
  const calls: number[] = [];
  const c: Committer = { commit: async (o) => { calls.push(o.length); } };
  const r = await commitInChunks(ops(900), c);
  assert.equal(r.status, "confirmed");
  assert.deepEqual(calls, [400, 400, 100]);
});

test("commit: batch ke-2 ditolak server -> berhenti, tidak mengirim batch ke-3, error jelas", async () => {
  let n = 0;
  const c: Committer = { commit: async () => { n++; if (n === 2) { const e: any = new Error("Missing or insufficient permissions."); e.code = "permission-denied"; throw e; } } };
  const r = await commitInChunks(ops(900), c);
  assert.equal(r.status, "failed");
  assert.equal(r.confirmedOps, 400);
  assert.equal(n, 2);
  assert.equal(r.error!.kind, "permission");
});

test("commit: tanpa jawaban server (offline) -> 'pending', BUKAN berhasil", async () => {
  const c: Committer = { commit: () => new Promise(() => {}) };
  const r = await commitInChunks(ops(10), c, { timeoutMs: 20 });
  assert.equal(r.status, "pending");
  assert.equal(r.confirmedOps, 0);
});

test("klasifikasi error: dokumen terlalu besar, kuota, jaringan", () => {
  assert.equal(classifyFirestoreError({ code: "invalid-argument", message: "Document ... exceeds the maximum allowed size of 1,048,576 bytes" }).kind, "too-large");
  assert.equal(classifyFirestoreError({ code: "resource-exhausted", message: "Quota exceeded." }).kind, "quota");
  assert.equal(classifyFirestoreError({ code: "unavailable", message: "x" }).kind, "network");
});

/* ---- simulasi beberapa perangkat terhadap 'Firestore' palsu ---- */
class FakeStore {
  tables = emptyRemoteTables();
  writes = 0;
  committer: Committer = { commit: async (o) => { for (const op of o) { this.writes++; if (op.type === "set") this.tables[op.table].set(op.id, JSON.parse(JSON.stringify(op.data))); else this.tables[op.table].delete(op.id); } } };
}
class Device {
  ui: RemoteTables; local: Row[] = [];
  constructor(public store: FakeStore) { this.ui = this.snapshot(); this.local = tableToArray(this.ui.sessions); }
  snapshot() { const r = emptyRemoteTables(); this.store.tables.sessions.forEach((v, k) => r.sessions.set(k, v)); return r; }
  receive() { const merged = threeWayMergeRows(this.ui.sessions, this.local, this.store.tables.sessions); this.ui = this.snapshot(); this.local = merged; }
  async push() {
    const remote = this.snapshot();
    const merged = threeWayMergeRows(this.ui.sessions, this.local, remote.sessions);
    const plan = planWrites(remote, { sessions: merged });
    await commitInChunks(plan.ops, this.store.committer);
    this.ui = this.snapshot(); this.local = merged;
    return plan.ops.length;
  }
}

test("2 perangkat: 60 sesi berurutan + perubahan bersamaan -> gabungan lengkap, tanpa duplikasi/kehilangan", async () => {
  const store = new FakeStore();
  const A = new Device(store), B = new Device(store);
  for (let i = 0; i < 60; i++) {
    A.local.unshift(S(`RP-A${i}`, `2026-12-${String(1 + (i % 28)).padStart(2, "0")}`)); await A.push();
    if (i % 3 === 0) { B.local.unshift(S(`RP-B${i}`)); await B.push(); } // B belum menerima data A -> basi
  }
  assert.equal(store.tables.sessions.size, 60 + 20);
  A.receive(); B.receive();
  assert.equal(A.local.length, 80); assert.equal(B.local.length, 80);
  const before = store.writes;
  assert.equal(await A.push(), 0); assert.equal(await B.push(), 0); // sinkron diulang: tidak ada tulisan
  assert.equal(store.writes, before);
});

test("2 perangkat: hapus 1 sesi + tambah baru berkali-kali (gejala asli) tidak pernah gagal/hilang", async () => {
  const store = new FakeStore();
  const A = new Device(store);
  for (let i = 0; i < 30; i++) { A.local.unshift(S("RP-" + i)); await A.push(); }
  for (let i = 0; i < 20; i++) {
    A.local = A.local.filter((r) => r.id !== "RP-" + i); await A.push();
    A.local.unshift(S("RP-NEW" + i)); await A.push();
  }
  assert.equal(store.tables.sessions.size, 30);
  assert.ok(store.tables.sessions.has("RP-NEW19") && !store.tables.sessions.has("RP-0"));
});
