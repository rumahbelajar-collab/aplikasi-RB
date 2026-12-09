# Migrasi Database Firestore (satu dokumen per baris)

## Mengapa ini perlu
Sebelumnya setiap tabel disimpan sebagai **satu dokumen** `rumahBelajar/<tabel>` berisi array `payload`.
Firestore membatasi satu dokumen **1 MiB**. Dengan ±226 byte per sesi, dokumen `sessions` penuh di
**±4.600 sesi** (estimasi; lihat `tests/integration.test.ts`). Saat penuh, `setDoc` ditolak sehingga
menghapus 1 sesi memberi ruang untuk 1 sesi baru, lalu gagal lagi. Itu cocok dengan gejala yang dilaporkan.
Karena `performPush` lama menulis dokumen secara berurutan, dokumen setelah `sessions`
(payments, slips, absensi, dst.) juga tidak ikut tersimpan ketika sesi gagal.

## Struktur baru
| Data | Lokasi |
|---|---|
| sessions, attendanceReports, payments, slips, otherIncomes, expenses, schedules, raports | koleksi sendiri, **1 baris = 1 dokumen**, ID dokumen = `id` baris |
| programs, students, tutors | tetap `rumahBelajar/<tabel>` (kecil & terbatas) |
| studentLedger, tutorLedger, kas | **tidak disimpan lagi** (dibangun ulang dari data di atas) |
| penanda migrasi | `rumahBelajar/migrationStatus` |

Dokumen lama **tidak pernah dihapus atau diubah**; itu cadangan & jalur rollback.

## Langkah (urut, jangan dilewati)
1. `npm install`
2. Firebase Console → Firestore → Rules: tempel isi **`firestore.rules`** (Tahap 1) → Publish.
3. Dry-run (tidak menulis): `npm run migrate -- dry-run`
   Periksa jumlah data dan daftar peringatan/masalah. Cadangan JSON dibuat di `backups/` (+ sha256).
   **Simpan folder `backups/` di tempat aman.**
4. Jika dry-run bersih: `npm run migrate -- execute`
   Menulis, lalu memverifikasi isi **setiap baris** + total nominal. Penanda `completed` hanya ditulis bila lulus.
5. `npm run migrate -- verify` (boleh diulang kapan saja).
6. Deploy app versi baru. Sampai penanda `completed` ada, app baru berjalan **baca-saja**
   dan menahan penyimpanan agar data tidak terpecah.
7. Pastikan semua HP memuat versi baru (lihat catatan Service Worker). Pantau ≥ 7 hari.
8. Opsional: publikasikan `firestore.rules.stage2` untuk mengunci penulisan dokumen lama.

## Rollback
`npm run migrate -- rollback` menghapus **hanya** dokumen hasil migrasi (bertanda `_src`) dan mencabut penanda.
Baris yang dibuat/diedit setelah migrasi **tidak dihapus** dan dicadangkan ke `backups/new-collections-*.json`.
Lalu kembalikan app ke versi lama (data lama utuh sampai titik migrasi).
Data yang dimasukkan setelah migrasi hanya ada di koleksi baru/berkas cadangan itu.

## Penting
- **Service Worker**: `public/sw.js` memakai cache-first untuk `/` dan `index.html`, tanpa versi.
  HP bisa terus menjalankan app lama setelah deploy. Minta pengguna menutup penuh lalu membuka ulang
  (atau hapus data situs / "Add to Home Screen" ulang) dan cek versi sebelum Tahap 2 rules.
- **Biaya baca**: memuat seluruh riwayat berarti 1 baca per dokumen. 100 sesi/hari ≈ 36.000 sesi/tahun;
  satu pembukaan penuh dari server = ±36.000 baca. Kuota gratis Spark = 50.000 baca/hari. Cache persisten
  (aktif) menekan ini, tetapi tidak menghilangkannya. Lihat bagian "Keterbatasan" di laporan.
- Bila di dry-run ada baris tanpa ID, ID ganda berbeda isi, atau dokumen lama bukan array → migrasi berhenti. Kirimkan laporannya.
