# Team Orchestrator

Plugin `pikuka.teams`.

Plugin Pi Roam 1.10.0 untuk pola **satu lead memanggil worker terarah**. Lead memakai tool `team` (di code mode:
`pikuka__teams__tools__team`) untuk memulai worker; worker berjalan dengan model dan tingkat berpikir sendiri.
Lead tetap bebas, dan jawaban worker kembali otomatis lalu membangunkan lead yang idle tanpa polling.

Plugin ini membungkus subagent bawaan Pi Roam (`pi__subagents__tools__*`), bukan mesin baru.

## Monitor (`pikuka.teams.monitor`)

Monitor adalah side-part bawaan plugin ini: panel web untuk melihat lead + worker secara hidup, tanpa kontrol
mutasi (baca saja). Buka dari halaman coding sebuah sesi lead lewat menu **+** (item `Pikuka Monitor`) atau langsung
di `~side/pikuka.teams.monitor`.

Yang ditampilkan:

- Kartu lead: nama, status run (`RunState` saja — tidak pernah menduga dari idle), model.
- Kartu per worker: nama, status `Berjalan/Selesai/Dihentikan/Gagal` dari API, model, tugas/progress singkat,
  penanda `worktree: <nama>` bila folder worker diawali `pikuka-teams-`, tombol **Buka** ke percakapan worker
  (kontrol bawaan host).
- Semua berubah hidup lewat hold reaktif (`useSessionAgent` + `useSessionModels`) — tanpa refresh, tanpa polling.
- Aksesibilitas: setiap kartu bisa difokus, `Ctrl/Cmd+M` fokus ke monitor, aria-live mengumumkan perubahan status;
  tema mengikuti token Elanor (light/dark otomatis).

Batasan: hanya membaca; tidak ada tombol start/stop; status gagal hanya muncul bila API melaporkannya.

## Fallback kuota (`team fallback`)

Saat worker GAGAL karena kuota/limit pemakaian provider yang terverifikasi, lead dapat melanjutkan worker yang
SAMA di model berikutnya dari chain yang dipilih eksplisit (opt-in), dengan satu panggilan:

```jsonc
{ "action": "fallback", "name": "worker-1" }
```

Yang dilakukan tool: baca status terakhir worker (`answer`), verifikasi teks kegagalan, cari posisi model kini
di chain, pindah ke model berikutnya lewat `pi__subagents__tools__update`, lalu kirim SATU pesan resume ke
percakapan worker yang sama. Laporan run berikutnya kembali ke lead seperti biasa; jika gagal kuota lagi,
panggil `fallback` sekali lagi untuk naik ke model berikutnya.

Mengaktifkan chain (tanpa chain, `fallback` selalu menolak). Lewat env atau file config
(`PIKUKA_TEAMS_CONFIG`), urutan = urutan pemakaian, format `provider/model` sesuai katalog Roam (id model
harus benar-benar ditawarkan provider sesi; `setModel` divalidasi server):

```sh
export PIKUKA_TEAMS_FALLBACK_CHAIN="zai/glm-5.3-flash,opencode-go/deepseek-v4.1-flash,ollama-cloud/deepseek-v4.1-flash-1214"
```

```jsonc
{ "fallbackChain": ["zai/glm-5.3-flash", "opencode-go/deepseek-v4.1-flash", "ollama-cloud/deepseek-v4.1-flash-1214"] }
```

(Contoh di atas adalah placeholder: ganti dengan id provider dan model persis seperti di katalog konfigurasi
Roam kamu. Jika chain memakai `models` allowlist, setiap model chain juga harus ada di allowlist — jika tidak,
`fallback` menolak, gagal tertutup.)

Kapan `fallback` MENOLAK pindah (semuanya disengaja):

- Worker masih `working` — run masih berjalan, hasilnya belum pasti.
- Worker `stopped` — stop manual tidak pernah di-timpa.
- Worker tidak `failed`, atau teks kegagalannya bukan kuota/limit pemakaian (mis. permission denied, error
  tool, throttle transient "429/rate limit" yang memang di-retry native oleh run itu sendiri).
- Model kini worker tidak ada di chain, atau sudah di entri terakhir (chain habis — lanjutkan manual).
- Model chain berikutnya tidak lolos allowlist.
- Sudah ada fallback sebelumnya yang resume-nya belum terlihat mulai (belum ada aktivitas percakapan lebih
  baru) — mencegah pindah ganda dari satu kegagalan yang sama.

Batas yang jujur: ini aksi di sisi lead (satu panggilan per kegagalan terverifikasi), bukan watcher otomatis —
API publik Roam tidak memberi hook ke plugin untuk bereaksi saat laporan kegagalan datang. Worker tidak bisa
menyembuhkan dirinya sendiri: setelah run gagal, worker tidak jalan, sehingga satu-satunya resume yang didukung
API publik adalah lewat lead (`update` + `send`; input antre ke percakapan failed di-admit Roam sebagai
"continue", kecuali karena stop/reset). Riwayat tidak dikirim ke provider lain di luar chain yang kamu
otorisasi sendiri; tidak ada kredensial yang disimpan plugin.

## Fitur yang lulus uji runtime

| Fitur | Status |
|---|---|
| `start`: worker dengan `provider`/`model`/`thinking` sendiri | Lulus |
| Hasil worker kembali otomatis dan membangunkan lead idle | Lulus |
| `fallback`: kuota terverifikasi → model chain berikutnya, worker yang sama, sekali | Lulus |
| `fallback`: tolak non-kuota, stop manual, chain habis, allowlist, chain salah tulis | Lulus |
| Lead tetap bisa menjawab pesan lain saat worker bekerja | Lulus |
| `send`: follow-up ke worker; model pilihan tetap dipakai dan hasilnya membangunkan lead | Lulus |
| `list`, `status`: state, model, lokasi, worktree, hasil | Lulus |
| `stop`: menghentikan worker aktif; `status`/`list` lalu menunjukkan `stopped` | Lulus |
| Allowlist model: model di luar daftar ditolak, tidak ada worker mulai | Lulus |
| `worktree: true`: dua worker menulis file yang sama di dua worktree terpisah | Lulus |
| `release`: menolak worktree kotor/untracked/ignored; menghapus hanya worktree bersih | Lulus |
| `release` menolak commit yang belum diamankan di branch/tag | Lulus |
| `accept`: merekam hasil worker selesai; commit diamankan di branch tanpa merge/checkout/hapus | Lulus |
| `worktree: true` tanpa lokasi folder: menolak (fail closed) | Lulus |
| Nama worker tidak aman (`../escape`): ditolak sebelum apa pun dibuat | Lulus |

Uji runtime memakai model faux resmi, HOME/XDG/TMPDIR sementara, dan repo git sementara. Tidak ada model berbayar,
jaringan, atau data Pi yang hidup.

## Batasan yang disengaja

- **Bukan approval manusia.** `accept` dijalankan agen lead. Ia merekam bukti hasil worker (commit dan branch) dan
  tidak pernah berarti orang menyetujui hasil itu. Tool tidak mengubah branch utama, tidak auto-merge, tidak
  checkout, dan tidak menghapus worktree.
- **Tidak ada strict delegation yang ditegakkan.** API publik yang dipakai tidak menyediakan gate izin per worker
  atau pembatasan delegasi berlapis. Plugin tidak berpura-pura memilikinya. Allowlist model hanya menolak pilihan
  model saat `start`; pilihan model worker tetap sama untuk follow-up.
- **Indikator stall hanya peringatan.** API subagent tidak memberi sinyal progres internal (persentase, langkah,
  waktu aktivitas). `status` melaporkan `observedSeconds` (lama proses ini mengamati state saat ini sejak `start`,
  `send`, atau perubahan state) dan `stallWarning: true` bila state `working` diamati lebih lama dari
  `stallSeconds`. Itu peringatan, **bukan bukti worker macet**. Penghitung hilang saat proses/plugin dimulai ulang.
- **Allowlist dibaca dari environment**, belum dari halaman Settings Pi. `models` kosong berarti semua model yang
  ditawarkan sesi boleh; `*` juga berarti semua. File konfigurasi tidak valid ditolak.
- **Worktree hanya untuk repo yang punya minimal satu commit.** Tidak ada worktree untuk lokasi non-git atau tanpa
  lokasi folder.
- **`release` dan `accept` memeriksa worktree lewat penanda milik plugin** (`.pikuka-teams-worker.json`) di folder
  sementara berawalan `pikuka-teams-`. Penanda yang hilang, berubah, atau tidak cocok tidak dipercaya; tidak ada data
  tak dikenal yang dihapus. Jalankan dari repo git yang sama dengan saat worktree dibuat. Folder sementara hanya
  dihapus bila kosong; file lain di dalamnya dibiarkan.
- **`accept` hanya untuk worker `idle`.** Worker yang masih `working` atau berakhir `failed`/`stopped` ditolak.
  Worktree kotor harus di-commit dulu. `accept` tidak membuat branch bila belum ada commit baru.
- **`release` menolak worktree dengan file berubah, untracked, atau ignored.** Bila worker punya commit di luar base,
  `release` hanya mengizinkan penghapusan setelah commit itu dapat dijangkau dari branch/tag (misalnya setelah
  `accept`). Tanpa itu worktree dan commit dibiarkan.
- **Batas nama worker:** harus diawali huruf/angka, hanya huruf, angka, `-`, `_`, dan titik pemisah tunggal; maksimal
  128 karakter. Nama `main` ditolak oleh subagent bawaan.

## Instalasi

Persyaratan: Pi Roam `^1.10.0` (diuji pada 1.10.0) dan Node `>=26.15.1`. Plugin tidak punya dependensi runtime
(hanya modul bawaan Pi Roam dan Node), jadi tidak perlu `npm install` untuk memakainya.

Instalasi dari sumber Git memerlukan `git` dan `npm` yang dapat dijalankan oleh proses server Pi Roam, karena Pi
Roam menjalankan `npm install` untuk repo plugin.

Pasang dari repo Pikuka (berisi ketiga plugin):

```sh
pi-roam plugin install git:github.com/madearga/pikuka-plugins --yes
```

Atau lewat halaman **Plugins**: tambahkan sumber plugin `git:github.com/madearga/pikuka-plugins`, tinjau, lalu **Apply**.
Untuk memasang folder plugin ini saja secara manual:

1. Salin folder plugin ke root plugin Pi, misalnya ke Pi bernama `default`:

   ```sh
   mkdir -p ~/.config/pi/server/default/plugins
   cp -R plugins/teams ~/.config/pi/server/default/plugins/pikuka.teams
   ```

   Letak XDG di Linux: konfigurasi Pi di `~/.config/pi/server/<nama>/` (atau root keluarga `~/.config/pi/plugins/`
   untuk semua Pi di mesin itu). Jalankan `pi-roam paths` untuk melihat letak persisnya.

   Alternatif saat Pi sudah berjalan: `pi-roam plugin install /path/ke/plugins/teams --yes`. Folder sumber akan
   di-link; cara salin di atas memberi salinan tetap.

2. (Opsional) Pakai konfigurasi allowlist. Salin `examples/pikuka.teams.json`, lalu set environment sebelum server
   Pi mulai (misalnya lewat unit systemd atau shell yang menjalankan `pi-roam`):

   ```sh
   export PIKUKA_TEAMS_CONFIG=/path/ke/pikuka.teams.json
   ```

   Environment menimpa file: `PIKUKA_TEAMS_MODEL_ALLOWLIST` (daftar dipisah koma; kosong = semua) dan
   `PIKUKA_TEAMS_STALL_SECONDS` (1–3600, bawaan 120).

   Contoh isi `pikuka.teams.json`:

   ```json
   {
     "models": ["provider-id/faux-thinking", "provider-id/faux"],
     "stallSeconds": 120
   }
   ```

3. Terapkan plugin lewat halaman **Plugins → Apply** di Pi, atau:

   ```sh
   pi-roam apply
   ```

   Lalu pastikan plugin aktif (bila perlu `pi-roam plugin on pikuka.teams`).

## Contoh pemakaian

Tool ada di belakang code mode. Contoh dari agen lead:

```js
const r = await tools.pikuka__teams__tools__team({
  action: "start",
  name: "researcher",
  task: "Read docs/ and list the risky assumptions.",
  provider: "provider-id",
  model: "faux-thinking",
  thinking: "high",
});
// r: { action: "start", started: true, name, conversation, tools, model, ... }
```

`model` boleh juga ditulis `"provider-id/faux-thinking"`. `thinking` salah satu dari
`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` (bawaan `off`).

Worker dengan worktree terpisah:

```js
await tools.pikuka__teams__tools__team({
  action: "start",
  name: "worker-a",
  task: "Edit shared.txt to say: from A",
  worktree: true,
});
```

Aksi lain:

```js
await tools.pikuka__teams__tools__team({ action: "list" });
await tools.pikuka__teams__tools__team({ action: "status", name: "worker-a" });
await tools.pikuka__teams__tools__team({ action: "send", name: "worker-a", message: "Also check line 3." });
await tools.pikuka__teams__tools__team({ action: "stop", name: "worker-a" });
await tools.pikuka__teams__tools__team({ action: "accept", name: "worker-a" });
await tools.pikuka__teams__tools__team({ action: "release", name: "worker-a", confirm: "worker-a" });
```

`status` mengembalikan `state`, `observedSeconds`, `stallSeconds`, `stallWarning`, `model`, `location`, `text`/`result`
bila ada, `conversation`, `archived`, dan `worktree` bila worker memakai worktree. Bila `stallWarning: true`, ada
`note` yang menjelaskan bahwa itu hanya peringatan.

`accept` (worker harus `idle`) menjawab `accepted`, `state`, `text`/`result`, dan untuk worktree: `worktree`, `base`,
`head`, `commits`, `branch` (bila ada commit), dan `integration`. Branch yang dibuat bernama
`pikuka/<nama>-<sha12>`; `contract` tidak di-merge, branch utama tidak diubah, worktree tidak dihapus. Contoh
`integration`: `git merge pikuka/worker-a-<sha>` atau `git cherry-pick <sha>`. `accepted: false` dikembalikan bila
worktree kotor/tidak bisa diamankan, dengan `reason`.

`release` menolak bila `confirm` tidak sama dengan `name`, worker masih `working`, worktree kotor/untracked/ignored,
atau ada commit yang belum diamankan di branch/tag. Ia menghapus worktree bersih dan penanda miliknya; folder
sementara hanya dihapus bila kosong.

## Uji

Dari akar repo:

```sh
sh tests/run.sh
```

Uji memakai instalasi Pi Roam terpasang, HOME/XDG/TMPDIR sementara, dan repo git sementara. Tidak ada perubahan pada
Pi Roam yang berjalan, tidak ada instalasi, restart, commit, atau push.
