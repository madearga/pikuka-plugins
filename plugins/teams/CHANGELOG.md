# Changelog

## [0.1.0] — nama `pikuka.teams`

- Nama plugin, namespace tool, konfigurasi, dan contoh menjadi `pikuka.teams`, `pikuka__teams__tools__team`,
  `PIKUKA_TEAMS_*`, dan `pikuka.teams.json`. Folder repo menjadi `pikuka`. Tidak ada nama lama yang tertinggal di kode, konfigurasi, atau uji plugin.
- Aksi `accept`: merekam hasil worker `idle` dan melestarikan commit di branch `pikuka/<nama>-<sha12>` tanpa merge,
  checkout, atau hapus. Ini bukti yang dicatat agen lead, bukan approval manusia.
- `release`: menghapus hanya worktree bersih milik penanda plugin (`.pikuka-teams-worker.json`) yang tidak punya
  perubahan, file untracked/ignored, atau commit yang belum diamankan di branch/tag. Data tak dikenal tidak dihapus;
  folder sementara hanya dihapus bila kosong.
- Nama worker divalidasi sebelum worktree atau worker dibuat; path worktree selalu di folder sementara acak milik
  `createTempDir` dengan awalan `pikuka-teams-`.
- `status`: menambah `observedSeconds`, `stallSeconds`, `stallWarning`, dan `note`. Peringatan stall hanya dari
  pengamatan state `working` di proses ini, bukan bukti worker macet.
- Uji runtime: `send`, `list`, `status`, `stop`, allowlist model termasuk follow-up, accept/release dengan commit
  belum di-merge, penanda dan data asing, nama tidak aman. Tetap memakai model faux, HOME/XDG/TMPDIR sementara, dan
  repo git sementara.
- Batasan didokumentasikan: strict delegation tidak ada di API publik; indikator stall heuristik; konfigurasi lewat
  environment.
