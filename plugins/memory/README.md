# Pikuka Memory

Memori lintas sesi untuk Pi Roam, dibatasi menurut tempat (workspace): Pi, workspace proyek, atau workspace sesi. Agen mengusulkan pelajaran (lesson), tetapi hanya orang dengan izin Edit yang dapat menyetujui atau menolak usulan. Pelajaran yang disetujui masuk ke prompt hanya pada sesi yang memegang pelajaran itu.

## Instalasi

Persyaratan: Pi Roam `^1.10.0` (diuji pada 1.10.0) dan Node `>=26.15.1`. Plugin tidak punya dependensi runtime.

Instalasi dari sumber Git memerlukan `git` dan `npm` yang dapat dijalankan oleh proses server Pi Roam (Pi Roam menjalankan `npm install` untuk repo plugin).

```sh
pi-roam plugin install git:github.com/madearga/pikuka-plugins --yes
```

Atau lewat halaman **Plugins**: tambahkan sumber plugin `git:github.com/madearga/pikuka-plugins`, tinjau, lalu **Apply**.
Nama plugin: `pikuka.memory`. Nonaktifkan/aktifkan dengan sakelar di halaman **Plugins** atau
`pi-roam plugin off|on pikuka.memory`.

## Bentuk data

- `LessonKind` (`pikuka.memory.lesson`): satu pelajaran dengan teks `text`. Teks disimpan sebagai nilai berversi lewat lapisan things; plugin tidak punya penyimpanan sendiri.
- `Proposal` (`pikuka.memory.proposal`): request yang dijawab orang. Aksi: `add` (pelajaran baru), `revise` (teks baru), atau `forget` (mengosongkan teks). Jawaban `{ approve: boolean }`.
- Tempat pelajaran menentukan cakupannya:
  - Pi: berlaku di semua sesi.
  - Workspace proyek: berlaku untuk sesi di bawah proyek itu.
  - Workspace sesi: hanya berlaku di sesi itu.
- Sesi memegang pelajaran lewat hold native lapisan things. Yang tidak dipegang tidak dapat dibaca dan tidak masuk prompt.

## Izin

- `LessonKind`: `make` minimal Editor, `read` minimal Viewer, `write` minimal Participant, `edit` untuk orang minimal Editor.
- `Proposal`: `answeredBy` minimal Editor. Request tidak punya jalur jawaban untuk agen, jadi agen tidak dapat menyetujui usulannya sendiri.
- `Proposal` dinaikkan sebagai agen (`raisedBy: "agents"`, `workerRaise: true`) dengan `notice: false`, sehingga kartunya tampil di bawah pemanggilan alat dan penyelesaiannya membangunkan panggilan itu. Tidak ada giliran baru dari pesan status.
- Agen tidak pernah memanggil penulisan pelajaran secara langsung. Perubahan baru terjadi di alat setelah pihak server mencatat jawaban orang yang menyetujui.

## Alat agen

Tiga alat tersedia di sesi:

- `pikuka__memory__lesson__remember`: mengusulkan pelajaran baru (`text`, opsional `workspace`, `reason`).
- `pikuka__memory__lesson__revise`: mengusulkan teks baru untuk pelajaran (`lesson`, `text`, opsional `reason`).
- `pikuka__memory__lesson__forget`: mengusulkan mengosongkan pelajaran (`lesson`, opsional `reason`).

Setiap alat:

1. Menyimpan satu ID request di memo `pikuka.memory.asked`.
2. Menaikkan `Proposal` lalu parkir menunggu sinyal `RequestSettled`.
3. Saat bangun, membaca sinyal:
   - `resolved` dengan `result.approve === true`: menerapkan perubahan sebagai agen.
   - `declined`, `expired`, atau `closed`: menolak panggilan dan tidak menulis apa pun.
4. Pada wake, reload, atau restart, memo yang sama mencegah request ganda; alat memakai request yang sudah ada.

Jawaban pemilik diberikan lewat kartu proposal atau Inbox (form request default di `web.tsx`). Setelah pihak server mencatat jawaban, layanan pengiriman Pi Roam mengirim sinyal penyelesaian ke task yang parkir, sehingga panggilan alat berlanjut dan perubahan diterapkan.

## Konteks prompt

Facet worker memakai `thingHarness` untuk mengambil pelajaran yang dipegang sesi. Bila ada, plugin menambahkan satu section prompt:

- Maksimal 40 pelajaran terakhir; pelajaran dari tempat terdekat ada di baris paling akhir.
- Satu pelajaran menjadi satu baris, maksimal 240 karakter; karakter kontrol dihapus dan spasi dirapatkan.
- Teks kosong tidak ditampilkan.
- Bila teks berubah, section dirender ulang.
- Bila sesi tidak memegang pelajaran apa pun, tidak ada section yang ditambahkan.

## Penyimpanan dan persistensi

- Data pelajaran ada di lapisan things dan mengikuti aturan store Pi Roam (termasuk persistensi dan restart worker).
- Request, memo, dan task parkir ada di Durable; usulan yang belum dijawab tetap menunggu setelah restart worker dan dapat diselesaikan setelah worker hidup lagi.
- Pelajaran yang sudah disetujui tetap ada dan kembali masuk prompt setelah restart worker.

## Batasan

- `forget` mengosongkan teks pelajaran (teks kosong tidak masuk prompt). Benda pelajaran tetap ada; penghapusan benda sepenuhnya dilakukan lewat pengelolaan things biasa.
- Tidak ada halaman UI khusus. UI hanya menyediakan form jawaban proposal dan daftar field kind Lesson di Settings tempat.
- Tidak ada alat pencarian pelajaran; agen hanya menerima pelajaran yang dipegang lewat section prompt.

## Berkas

- `contract.ts`: nama, schema, izin, dan tick untuk `LessonKind` dan `Proposal`.
- `server.ts`: facet server untuk tipe request dan nilai `text` berversi.
- `worker.ts`: facet worker untuk alat, hold, parkir, dan section prompt.
- `sections.ts`: pembentuk teks section (murni, tanpa impor).
- `web.tsx`: form request proposal dan terjemahan pesan.
- `plugin.ts`, `messages.ts`, `plugin.json`, `package.json`: identitas plugin dan teks.

## Tes

Jalankan dari folder plugin:

```sh
sh test/run.sh
```

Skrip membuat `HOME`, `XDG`, dan `TMPDIR` sementara yang terpisah dari profil hidup, menyalin plugin ke folder sementara, dan memakai Node 26 dari instalasi Pi Roam. Instalasi dicari lewat `PI_ROAM_INSTALL`, lalu `pi-roam` di `PATH`, lalu `~/.local/share/pi/install/current`. Tidak ada jaringan, model berbayar, atau data Pi Roam hidup.

Cakupan tes:

- `test/memory.test.ts` (test harness + model palsu): persetujuan dan penolakan, penolakan penjawab tanpa izin Edit, usulan parkir melewati restart worker, pelajaran yang disetujui melewati restart worker, isolasi prompt antar sesi, revise, forget, dan prompt section.
- `test/approval-e2e.test.ts` (worker sesi nyata lewat `testServer` + `testModelProvider`): pengiriman keputusan normal dari server ke task parkir untuk setuju dan tolak.
- `test/sections.test.ts`: batas jumlah dan panjang baris, normalisasi karakter kontrol, dan urutan pelajaran.

Catatan harness: `testHarness` menautkan worker dalam proses sebagai child link, sedangkan jembatan pengiriman server mengirim sinyal ke worker proses terpisah. Karena itu tes harness meneruskan nilai `RequestSettled` yang sama ke task parkir di durable harness setelah jawaban server dicatat; jalur pengiriman normal diuji terpisah di `approval-e2e.test.ts`.

Untuk pemeriksaan plugin:

```sh
pi-roam plugin check .
```
