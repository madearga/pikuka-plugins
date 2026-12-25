# Pikuka

Tiga plugin untuk Pi Roam 1.10.0 dan 1.11.0:

- [`pikuka.teams`](plugins/teams/README.md) — Team Orchestrator: lead menjalankan worker terarah dengan model dan
  tingkat berpikir sendiri; hasil worker kembali otomatis dan membangunkan lead.
- [`pikuka.memory`](plugins/memory/README.md) — memori lintas sesi per tempat (Pi, proyek, sesi): agen mengusulkan
  pelajaran, orang dengan izin Edit menyetujui, lalu pelajaran masuk prompt sesi yang memegangnya.
- [`pikuka.scheduler`](plugins/scheduler/README.md) — alarm one-shot terikat sesi: jadwalkan pesan wake-up, lihat
  daftar, dan batalkan.

Persyaratan: Pi Roam `^1.10.0` (diuji pada 1.10.0 dan 1.11.0) dan Node `>=26.15.1`. Plugin tidak punya dependensi runtime.

Instalasi dari sumber Git juga memerlukan `git` dan `npm` yang dapat dijalankan oleh proses server Pi Roam, karena Pi
Roam menjalankan `npm install` untuk repo plugin.

## Instalasi

Dari GitHub, ketiga plugin dipasang sekaligus sebagai satu sumber plugin Pi Roam:

```sh
pi-roam plugin install git:github.com/madearga/pikuka-plugins --yes
```

Untuk pin ke satu commit, tambahkan SHA 40 karakter:

```sh
pi-roam plugin install git:github.com/madearga/pikuka-plugins@<sha-40-hex> --yes
```

Lewat UI: buka halaman **Plugins**, tambahkan sumber plugin dengan isi `git:github.com/madearga/pikuka-plugins`, tinjau
preview, lalu tekan **Apply**.

Atau salin folder plugin secara manual ke folder plugin Pi (misalnya `~/.config/pi/server/default/plugins/`), lalu
jalankan `pi-roam apply`. Letak persis folder di mesin Anda: `pi-roam paths`.

## Mengaktifkan dan menonaktifkan

Ketiga plugin aktif secara bawaan (`pikuka.scheduler` juga menyatakan `default: on`). Sakelar ada di halaman
**Plugins**; lewat CLI:

```sh
pi-roam plugin off pikuka.scheduler
pi-roam plugin on pikuka.scheduler
```

Menonaktifkan atau mengaktifkan plugin tidak membutuhkan restart server. Data pelajaran dan alarm tetap tersimpan.

## Contoh pemakaian

Semua tool berada di belakang code mode. Contoh agen:

```js
// Teams: mulai worker dengan model sendiri
await tools.pikuka__teams__tools__team({
  action: "start",
  name: "researcher",
  task: "Read docs/ and list the risky assumptions.",
  provider: "provider-id",
  model: "faux-thinking",
  thinking: "high",
});

// Memory: usulkan pelajaran (baru ditulis setelah orang dengan izin Edit menyetujui)
await tools.pikuka__memory__lesson__remember({
  text: "Always check the service status before restarting it.",
  reason: "Avoid interrupting active sessions.",
});
await tools.pikuka__memory__lesson__revise({ lesson: "<id-pelajaran>", text: "Teks baru." });
await tools.pikuka__memory__lesson__forget({ lesson: "<id-pelajaran>" });

// Scheduler: alarm one-shot di percakapan ini
await tools.pikuka__scheduler__alarm__schedule({ text: "Check the deploy result.", inSeconds: 600 });
await tools.pikuka__scheduler__alarm__list({});
await tools.pikuka__scheduler__alarm__cancel({ alarm: "<id-alarm>" });
```

Detail argumen dan jawaban setiap tool ada di README masing-masing plugin.

## Izin dan pengaturan

- **Memory**: `LessonKind` boleh dibuat minimal Editor, dibaca Viewer, diubah Participant/Editor. Usulan
  (`Proposal`) hanya bisa dijawab orang dengan izin minimal Editor; agen tidak punya jalur menjawab usulannya
  sendiri. Untuk sesi yang tidak memegang pelajaran, teks pelajaran tidak masuk prompt.
- **Scheduler**: alarm dibuat sebagai agen sesi di workspace sesi. Viewer dapat membaca, Participant dapat
  membatalkan; orang tanpa peran di sesi tidak dapat membuka alarm. Saat jatuh tempo izin diperiksa ulang.
- **Teams**: allowlist model dibaca dari lingkungan server atau file JSON, bukan dari halaman Settings:
  `PIKUKA_TEAMS_CONFIG` (file, contoh di [`plugins/teams/examples/pikuka.teams.json`](plugins/teams/examples/pikuka.teams.json)),
  `PIKUKA_TEAMS_MODEL_ALLOWLIST` (dipisah koma; kosong atau `*` = semua model), dan `PIKUKA_TEAMS_STALL_SECONDS`
  (1–3600, bawaan 120).

## Batasan penting

- **Memory**: penyetujuan dilakukan orang dengan izin Edit (Editor bisa menyetujui usulan Memory). Agen tidak pernah
  menulis pelajaran langsung. `forget` mengosongkan teks pelajaran; bendanya tetap ada. Prompt memuat maksimal 40
  pelajaran terakhir, satu baris maksimal 240 karakter. Tidak ada halaman UI khusus atau alat pencarian pelajaran.
- **Scheduler**: hanya one-shot, tanpa alarm berulang dan tanpa pengubahan waktu (batalkan lalu buat ulang). Teks
  maksimal 500 karakter dan jatuh tempo paling jauh 7 hari ke depan. Tanpa UI, Settings, atau cron OS.
- **Teams**: `accept` adalah bukti yang dicatat agen lead, **bukan** approval manusia dan **tidak** melakukan
  merge otomatis, checkout, atau menghapus worktree. Tidak ada strict delegation dari API publik. `stallWarning`
  hanya peringatan heuristik, bukan bukti worker macet. `worktree: true` hanya untuk repo git yang punya minimal
  satu commit dan butuh lokasi folder yang jelas.

## Tes

Tes memakai instalasi Pi Roam terpasang, HOME/XDG/TMPDIR sementara, model faux resmi, dan repo git sementara. Tidak
ada jaringan, model berbayar, atau data Pi Roam hidup.

```sh
sh tests/run.sh                     # Teams dan subagents runtime
sh tests/integration/run.sh         # ketiga plugin dalam satu Pi Roam
sh plugins/memory/test/run.sh
sh plugins/scheduler/test/run.sh
```

Skrip mencari instalasi Pi Roam lewat `PI_ROAM_INSTALL`, lalu `pi-roam` di `PATH`, lalu
`~/.local/share/pi/install/current`. Set `PI_ROAM_INSTALL=/path/ke/instalasi` bila letaknya lain.
