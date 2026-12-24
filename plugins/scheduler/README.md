# Scheduler

Plugin `pikuka.scheduler` untuk Pi Roam 1.10.0: alarm one-shot yang terikat pada satu sesi.
Agen memanggil tool `schedule`, lalu pada waktu jatuh tempo sebuah pesan wake-up ditempatkan ke
percakapan sesi itu dan sesi bangun untuk membacanya. Alarm disimpan sebagai thing
`pikuka.scheduler.alarm`, bertahan melewati restart worker, dikirim paling banyak sekali, dan
diperiksa ulang izinnya saat jatuh tempo.

## Instalasi

Persyaratan: Pi Roam `^1.10.0` (diuji pada 1.10.0) dan Node `>=26.15.1`. Plugin tidak punya dependensi runtime.

Instalasi dari sumber Git memerlukan `git` dan `npm` yang dapat dijalankan oleh proses server Pi Roam (Pi Roam menjalankan `npm install` untuk repo plugin).

```sh
pi-roam plugin install git:github.com/madearga/pikuka-plugins --yes
```

Atau lewat halaman **Plugins**: tambahkan sumber plugin `git:github.com/madearga/pikuka-plugins`, tinjau, lalu **Apply**.
Nama plugin: `pikuka.scheduler`. Nonaktifkan/aktifkan dengan sakelar di halaman **Plugins** atau
`pi-roam plugin off|on pikuka.scheduler`.

## Tool

Semua tool berada di code mode dengan namespace `pikuka__scheduler__alarm__*`.

| Tool | Input | Jawaban |
| --- | --- | --- |
| `pikuka__scheduler__alarm__schedule` | `text`, `inSeconds` atau `dueAt` (epoch ms) | `{ thing, task, dueAt }` |
| `pikuka__scheduler__alarm__list` | – | `{ alarms: [{ thing, name, text, dueAt, status }] }` (hanya sesi ini) |
| `pikuka__scheduler__alarm__cancel` | `alarm` (id thing dari schedule/list) | `{ cancelled, status }` |

`text` wajib 1–500 karakter dan harus cukup mandiri karena wake-up tetap dikirim walau percakapan
sudah bergerak. `dueAt` harus di masa depan dan paling jauh 7 hari ke depan (`ALARM_HORIZON_MS`).
Status: `scheduled` → `delivering` → `fired`, atau `cancelled` / `blocked`.

## Perilaku

- **Terikat sesi.** Alarm dibuat sebagai agen sesi itu (`makeAsAgents`) di workspace sesi. `list`
  hanya membaca thing yang hidup di workspace sesi (`from: "here"`) dan yang boleh dilihat
  pemanggil. `cancel` membutuhkan tick `cancel` (Participant); pembaca biasa (Viewer) hanya bisa
  membaca, orang tanpa peran di sesi tidak bisa membuka alarm.
- **Wake-up ke percakapan yang benar.** Task Durable `pikuka.scheduler.alarm` tidur sampai `dueAt`,
  lalu menempatkan pesan `⏰ <text>` ke percakapan pembuat alarm. Task dibuat dengan
  `abandonOnRestart: false`, sehingga alarm yang masih menunggu dilanjutkan setelah restart worker.
  Tidak ada cron OS dan plugin tidak memanggil model secara langsung.
- **Paling banyak sekali.** Klaim pengiriman dilakukan dalam satu transaksi nilai
  (`deliverClaim`: `scheduled` → `delivering`), sehingga `cancel` tidak bisa balapan dengan klaim.
  Pesan memakai `requestId` tetap per task (`pikuka-scheduler:<taskId>`), jadi replay setelah crash
  tetap diterima sekali.
- **Fail closed saat jatuh tempo.** Sebelum mengirim, task membuka alarm dengan tick `deliver`
  sebagai agen sesi. Thing yang dihapus, disembunyikan, atau izinnya dicabut sampai ke Viewer
  membuat pembukaan ditolak; task berakhir tanpa mengirim pesan. Percakapan yang sudah hilang atau
  gagal menempatkan pesan ditandai `blocked`. Bila akses hilang sebelum klaim, status tidak dapat
  diubah menjadi `blocked` dan tetap `scheduled` tanpa pengiriman.
- **Batas waktu dan ukuran.** Teks alarm maksimal 500 karakter; waktu jatuh tempo maksimal 7 hari
  ke depan. Permintaan di luar batas ditolak sebelum thing dibuat.

## Fitur yang lulus uji

| Fitur | Status |
| --- | --- |
| Alarm pendek memicu wake-up ke percakapannya dan ditandai `fired` | Lulus |
| Wake-up hanya masuk sekali | Lulus |
| `cancel` membatalkan alarm dan tidak ada wake-up saat jatuh tempo | Lulus |
| Alarm menunggu bertahan melewati restart worker lalu tetap berbunyi | Lulus |
| Thing alarm dihapus sebelum jatuh tempo: tidak ada pesan (fail closed) | Lulus |
| Izin dicabut ke Viewer sebelum jatuh tempo: tidak ada pesan (fail closed) | Lulus |
| `list` menjawab alarm sesi ini beserta statusnya | Lulus |
| Viewer bisa membaca tetapi tidak bisa membatalkan; orang tanpa peran tidak bisa membaca | Lulus |

Uji memakai test server dan test harness resmi Pi Roam 1.10.0, model faux tanpa kredensial, data
dummy, serta HOME/XDG/TMPDIR sementara yang unik. Tidak ada jaringan, model berbayar, atau data
Pi Roam yang hidup.

## Batasan yang disengaja

- **Hanya one-shot.** Belum ada alarm berulang dan belum ada pengubahan waktu; batalkan lalu buat
  ulang. Alarm berulang tidak dibuat karena belum ada kebutuhan yang membuktikan keamanannya.
- **Wake-up berupa input percakapan.** Bentuk tampilannya mengikuti penanganan submission Pi Roam,
  bukan plugin ini.
- **Tanpa UI, Settings, atau cron OS.** Semua akses lewat tool sesi dan kontrak thing.
- **Batas berupa konstanta** di `contract.ts` (500 karakter, 7 hari). Tidak ada batas jumlah alarm
  per sesi pada MVP ini.
- **Kegagalan akses tidak selalu mengubah status.** Bila agen kehilangan akses sebelum klaim, alarm
  tetap `scheduled` karena plugin tidak boleh menembus izin untuk menulis `blocked`.

## File

- `plugin.json` — manifest `pikuka.scheduler` (default aktif).
- `plugin.ts` — facet plugin dan pembuat nama.
- `contract.ts` — kind `alarm`: state (`text`, `dueAt`, `status`), method (`cancelAlarm`,
  `deliverClaim`, `deliverFinish`), tick (`read` viewer, `cancel` participant, `deliver` agen
  participant), tipe ekspor.
- `messages.ts` — katalog pesan untuk label tick dan penolakan make.
- `server.ts` — nilai berversi per alarm dan validasi waktu make.
- `tools.ts` — tiga tool agen (`schedule`, `list`, `cancel`).
- `tasks.ts` — task Durable alarm (tidur, klaim, cek izin, tempatkan pesan, selesai).
- `worker.ts` — facet worker: memasang task dan tool kind.
- `test/` — uji perilaku dengan server dan harness terisolasi.

## Cek dan uji

Dengan Node ≥ 26.15 dan instalasi Pi Roam terpasang (skrip mencari `PI_ROAM_INSTALL`, lalu `pi-roam` di `PATH`,
lalu `~/.local/share/pi/install/current`):

```sh
sh test/run.sh
```

Dari folder plugin, `pi-roam plugin check .` juga bisa dijalankan terhadap manifest dan kontrak.
