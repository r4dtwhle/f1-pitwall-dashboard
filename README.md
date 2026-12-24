# F1 Pit-Wall Replay — Kelompok 12

Final project Analisis Big Data (SD234505), ITS. Pipeline data balapan Formula 1 dari data mentah sampai
dashboard bergaya *pit-wall*: pilih salah satu dari 24 Grand Prix musim 2024 di dropdown, tekan **Play**, dan
balapan diputar ulang seolah datanya mengalir: mobil bergerak di peta sirkuit, dan timing tower, battle, pit stop,
strategi ban, race trace, cuaca, serta race control ikut ter-update. Race utama untuk demo: Mexico City GP 2024.

> **Replay data historis — simulasi stream, bukan live.** Semua data berasal dari balapan yang sudah selesai dan
> diputar ulang. Inti project ini deskriptif/diagnostik. Sebagai tahap lanjutan ada dua model prediksi (lap time
> berikutnya dan peluang pit stop) yang selalu dibandingkan dengan baseline sederhana; lihat bagian Prediksi.

![Dashboard saat VER menjalani penalti 20 detik di pit stop lap 26](docs/screenshots/03_ver_penalti_pit.png)

## Alur pipeline

```
[A] ingestion/fetch_race.py      OpenF1 API  ->  data/raw/<race>/*.parquet          (akuisisi)
[B] etl/build_frames.py          raw  ->  per-lap table + frames tiap 2 detik      (ETL pandas, sinkronisasi waktu)
    etl/build_frames_spark.py    output sama persis, diproses dengan Apache Spark   (ETL PySpark)
[C]                              ->  data/processed/<race>/replay.json             (serving layer)
[D] analytics/*.py               laps_clean  ->  degradasi ban, biaya pit stop      (analitik)
[F] ml/lap_time_model.py         semua race  ->  prediksi lap time (Spark MLlib)   (prediksi, Tahap 1)
    ml/pit_window_model.py       semua race  ->  peluang pit dalam 3 lap           (prediksi, Tahap 2)
[E] dashboard/index.html         baca replay.json + hasil analitik  ->  replay di browser
    dashboard/model.html         evaluasi model prediksi
```

Semua komputasi berat ada di [B], [D] dan [F]. Dashboard hanya membaca JSON yang sudah jadi lalu memutarnya.

## Struktur folder

| Folder / file | Isi |
|---|---|
| `config.py` | Balapan yang dipakai (`RACE_YEAR`, `RACE_NAME`, bisa diganti lewat env `PITWALL_RACE`), interval frame (`TICK_SECONDS = 2`), lokasi folder data |
| `run_season.py` | Menjalankan seluruh pipeline untuk semua race satu musim, lalu menulis `data/processed/races.json` untuk dropdown dashboard |
| `ingestion/fetch_race.py` | Menarik drivers, laps, stints, pit, position, intervals, weather, race control, dan posisi X/Y mobil (~3,7 Hz) dari OpenF1 |
| `etl/build_frames.py` | Cleaning, kolom turunan per lap, sinkronisasi semua mobil ke satu jam acuan, lalu menulis `replay.json` (pandas) |
| `etl/build_frames_spark.py` | ETL yang sama di Apache Spark (PySpark), output identik |
| `analytics/tyre_degradation.py` | Degradasi ban per stint dan per compound (regresi, koreksi bahan bakar) |
| `analytics/pit_stops.py` | Waktu yang hilang per pit stop, penalti yang dijalani, dan analisis undercut/overcut |
| `ml/lap_time_model.py` | Model prediksi lap time berikutnya (Spark MLlib), dilatih dan diuji per race untuk seluruh musim |
| `ml/pit_window_model.py` | Model peluang pit stop dalam 3 lap (Spark MLlib), dilatih dan diuji per race untuk seluruh musim |
| `dashboard/index.html` | Dashboard Pit-Wall Replay (HTML/CSS/JS tanpa framework) |
| `dashboard/model.html` | Halaman evaluasi kedua model prediksi (Tahap 1 dan Tahap 2) |
| `dashboard/preview.html` | Halaman cek data sederhana, untuk debugging `replay.json` |
| `docs/screenshots/` | Screenshot cadangan untuk demo |
| `docs/presentasi/` | Slide presentasi (PPT) dengan catatan pembicara |
| `data/` | Hasil pipeline (tidak di-commit, dibuat ulang dengan script) |

## Sumber data

**OpenF1 API** (`https://api.openf1.org/v1`), gratis dan tanpa API key untuk data historis 2023 ke atas.
FastF1 awalnya direncanakan, tapi sejak versi 3.10 data timing dan posisinya butuh login akun F1TV berbayar,
jadi pipeline memakai OpenF1. Mexico City GP 2024 = `session_key 9625`.

## Instalasi

Butuh Python 3.12 dan koneksi internet (untuk tarikan data pertama). ETL versi Spark juga butuh Java 17 atau lebih
baru dengan `JAVA_HOME` terisi.

```powershell
py -3.12 -m venv .venv
.venv\Scripts\python -m pip install -r requirements.txt
```

## Menjalankan pipeline

Jalankan dari folder project, berurutan:

```powershell
.venv\Scripts\python ingestion\fetch_race.py        # ±3-5 menit pertama kali, selanjutnya pakai cache
.venv\Scripts\python etl\build_frames.py            # ±6 detik (pandas)
.venv\Scripts\python etl\build_frames_spark.py      # atau: versi Spark, ±40 detik, output sama
.venv\Scripts\python analytics\tyre_degradation.py  # opsional, panel degradasi + grafik
.venv\Scripts\python analytics\pit_stops.py         # opsional, panel pit stop + grafik
```

Respons API disimpan di `data/cache/openf1/`, jadi menjalankan ulang tidak menarik data lagi. Script di atas
memproses satu race (default Mexico City). Untuk race lain, isi `PITWALL_RACE` dengan nama lokasi OpenF1:

```powershell
$env:PITWALL_RACE = "Monaco"; .venv\Scripts\python ingestion\fetch_race.py
```

### Semua race 2024 sekaligus

```powershell
.venv\Scripts\python run_season.py                       # 24 race: ingestion, ETL, analitik, lalu races.json
.venv\Scripts\python run_season.py --only Monaco,Monza   # beberapa race saja (nama lokasi OpenF1)
.venv\Scripts\python run_season.py --engine spark        # ETL pakai PySpark
.venv\Scripts\python run_season.py --list                # hanya menulis ulang races.json
```

Tarikan pertama satu musim memakan waktu lama (data posisi X/Y ±500 ribu titik per race). Race yang sudah
punya `replay.json` dilewati, jadi kalau terputus cukup jalankan ulang. Log tiap race ada di `data/logs/`.
Hasilnya ±10 MB `replay.json` per race (±250 MB satu musim, tidak di-commit).

## ETL dengan Apache Spark

`etl/build_frames_spark.py` mengerjakan tahap [B] dengan Spark DataFrame, tanpa Python UDF, lalu menulis file yang
sama persis lewat fungsi output yang dipakai bersama versi pandas:

| Tahap | Operasi Spark |
|---|---|
| Tabel per lap | Window function (`lead`, carry-forward stint), *range join* lap × stint, *as-of join* posisi, `min` per lap untuk gap, *overlap join* dengan periode Safety Car |
| Sinkronisasi waktu | Tabel tick (satu baris per 2 detik) × 20 pembalap; interpolasi X/Y dari ±516 ribu titik lokasi dengan window maju dan mundur; *as-of join* posisi, gap, jumlah lap, cuaca, status lintasan; *range join* interval pit lane |
| Serving layer | Hasil ±61 ribu baris dikumpulkan lalu ditulis sebagai Parquet + `replay.json` |

Validasi terhadap versi pandas: semua kolom per lap dan per tick identik (posisi, gap, ban, pit, status, cuaca,
stint); hanya 3 dari 122.640 nilai X/Y berbeda 1 satuan karena aturan pembulatan .5 yang berbeda.
Opsi `--out <folder>` menulis ke folder lain untuk perbandingan. Peringatan `winutils.exe` saat Spark start di
Windows tidak berpengaruh, karena file ditulis lewat pandas/pyarrow, bukan lewat penulis Hadoop.

## Membuka dashboard

Dashboard harus dibuka lewat server lokal (browser memblokir pembacaan JSON kalau file HTML dibuka langsung):

```powershell
.venv\Scripts\python -m http.server 8765
```

Lalu buka **http://localhost:8765/dashboard/** di Chrome atau Edge. Dropdown di kiri atas berisi semua race
musim 2024 (urut ronde); race yang belum diproses tampil abu-abu. Tampilan satu layar penuh butuh lebar minimal
1360 px (dirancang untuk 1440×900 dan 1920×1080); di layar lebih kecil panel tersusun ke bawah.

Panel:

| Panel | Isi |
|---|---|
| Track map | Semua mobil bergerak di sirkuit; klik mobil untuk mengikutinya |
| Timing tower | Posisi, ±grid, ban + umur, jumlah pit, sektor S1–S3, lap terakhir, lap terbaik, gap ke leader, interval ke depan, tren interval 3 lap, speed trap. Ungu = tercepat keseluruhan, hijau = terbaik pribadi, redup = sektor dari lap sebelumnya |
| Pembalap dipilih | Ringkasan pembalap yang diikuti: posisi, gap, ban, lap terakhir/terbaik, prediksi lap berikutnya dari model (lihat bagian Prediksi), tren, degradasi ban stint ini (dihitung dari lap bersih sejauh ini, minimal 8 lap), pit stop |
| Battle | Pasangan dengan interval di bawah 2,5 s: status (< 1 s, mendekat, stabil, menjauh), tren s/lap, ban kedua mobil, selisih speed trap |
| Race trace | Gap ke leader per lap, periode Safety Car diarsir |
| Pit window | Skenario: kalau pembalap dipilih masuk pit sekarang, di posisi berapa ia keluar (pakai median biaya pit stop normal yang sudah terukur sampai titik replay; sebelum ada, asumsi 22 s). Ditambah peluang pit dalam 3 lap dari model Tahap 2 untuk pembalap dipilih dan tiga rival yang paling mungkin pit; mobil dengan peluang ≥ 50% diberi cincin |
| Pit stops | Semua pit stop sampai titik replay: ban sebelum → sesudah, waktu diam, waktu pit lane, waktu yang hilang, penalti/stop lambat |
| Race control | Pesan resmi race control (tanpa DRS dan blue flag) |
| Strategi & pace | Tab **Stint ban** (strategi semua pembalap) dan **Distribusi lap** (sebaran waktu lap hijau tanpa pit, dengan median) |

Semua angka hanya memakai data sampai detik replay saat itu, jadi tidak ada yang "bocor" dari masa depan. Karena itu
degradasi dan biaya pit berubah selama replay, lalu mendekati angka akhir di `analytics/`.

Kontrol:

- **Play / Pause**, atau tombol **Spasi**
- Kecepatan **1×, 5×, 10×, 30×, 60×** (10× = satu lap ±8 detik)
- Slider waktu untuk lompat ke titik mana pun; strip di atasnya menandai periode Safety Car, tiap 10 lap, dan pit stop pembalap terpilih
- **Panah kiri/kanan** untuk pindah satu lap
- Klik baris timing tower, mobil di peta, garis race trace, baris battle/pit stop, atau baris strategi untuk mengikuti pembalap lain
- Race dan posisi replay tersimpan di URL, misalnya `http://localhost:8765/dashboard/?race=2024_monaco_r#drv=LEC&t=600`.
  Tanpa `?race=` dashboard membuka Mexico City, misalnya `http://localhost:8765/dashboard/#drv=VER&t=1265` (bisa dipakai saat demo untuk langsung ke momen tertentu)

## Dashboard online (GitHub Pages)

Dashboard juga bisa dibuka tanpa instalasi di **https://r4dtwhle.github.io/f1-pitwall-dashboard/**.

- Website ini hanya menyajikan hasil pipeline yang sudah jadi (serving layer).
- Proses beratnya tetap di laptop (processing layer): tarik data, ETL Spark, analitik dan training model.
- `publish/build_site.py` menyalin dashboard dan JSON yang dibaca browser ke folder `site/`, ±225 MB untuk 24
  race. Yang tidak ikut: data mentah, Parquet, cache API, CSV dan grafik PNG.
- Folder `site/` tidak masuk branch `main`. Isinya di-push ke branch `gh-pages`, yang selalu berisi satu commit
  saja supaya repo tidak membengkak.

Memperbarui website setelah data atau model berubah:

```powershell
.venv\Scripts\python publish\build_site.py
cd site
git add -A
git commit -m "Update dashboard data"
git push --force https://github.com/r4dtwhle/f1-pitwall-dashboard.git gh-pages
```

Hanya sekali di awal: di GitHub buka repo → **Settings → Pages** → *Build and deployment*. Di sana pilih
*Deploy from a branch*, branch `gh-pages`, folder `/ (root)`, lalu **Save**. Untuk akun gratis, GitHub Pages
butuh repo yang public.

## Prediksi Tahap 1: lap time berikutnya

Pertanyaan yang dijawab: di akhir tiap lap, berapa lap time mobil ini di lap berikutnya?

```powershell
.venv\Scripts\python ml\lap_time_model.py     # ±12 menit, butuh Java 17+ seperti ETL Spark
```

Script ini membaca `laps_processed.parquet` semua race yang sudah diproses. Hasilnya ditulis ke
`data/processed/models/lap_time_model.json` (evaluasi) dan `data/processed/<race>/analytics/lap_predictions.json`
(prediksi per mobil per lap untuk replay).

**Cara kerja**

- Satu baris = satu mobil di akhir lap L. Lap L+1 dinilai kalau lap hijau yang bersih: tanpa SC/VSC, bukan lap
  pit, bukan lap 1, dan masih di stint yang sama.
- Target: koreksi dalam persen terhadap lap bersih terakhir. Karena skalanya persen, satu model bisa dipakai untuk
  Monaco (±75 s) maupun Spa (±105 s).
- Fitur hanya dari data sampai akhir lap L:
  - umur ban dan lap ke- dalam stint;
  - progres race dan sisa lap (proksi bahan bakar);
  - selisih lap terakhir terhadap pace;
  - tren pace 5 lap;
  - jarak ke mobil depan;
  - hujan, ban basah, dan lap sejak SC/VSC.
- Model: Spark MLlib `GBTRegressor` (30 pohon, kedalaman 4, loss absolut agar tidak terseret lap aneh karena
  traffic atau kesalahan).
- Validasi: 4-fold cross-validation dikelompokkan per race. Setiap race diprediksi oleh model yang tidak pernah
  melihat race itu.

**Hasil (24 race, 21.253 lap dinilai)**

| | Error rata-rata (MAE) |
|---|---|
| Model | **0,462 s** (76% prediksi meleset ≤ 0,5 s) |
| Baseline "sama dengan lap terakhir" | 0,482 s |
| Baseline "sama dengan pace saat ini" (median 3 lap bersih) | 0,531 s |

- Model mengalahkan baseline terbaik di 18 dari 24 race. Di Mexico City errornya 0,37 s (baseline 0,40 s).
- Per ban: Soft 0,41 s, Medium 0,45 s, Hard 0,41 s. Di ban Intermediate model kalah tipis (0,95 vs 0,93 s),
  karena lintasan yang makin kering berubah lebih cepat dari yang bisa dipelajari.
- Fitur paling berpengaruh: selisih lap terakhir (37%), progres race (13%), tren pace (10%). Umur ban hanya 4%,
  karena di dalam satu stint efek bahan bakar yang berkurang hampir menutupi keausan ban.
- Keunggulannya kecil (±4%), karena lap time dari lap ke lap memang sangat stabil. Karena itu model selalu
  dibandingkan dengan baseline, bukan hanya dilaporkan angkanya.
- Versi pertama memakai suhu udara dan lintasan sebagai fitur, dan hasilnya lebih buruk dari baseline (0,70 s).
  Pohon keputusan memakai suhu untuk mengenali sirkuit, lalu gagal di race yang belum pernah dilihat. Fitur yang
  "menamai" race kemudian dibuang.

**Di dashboard**

- Panel *Pembalap dipilih* di replay menampilkan baris **Prediksi model**:
  - lap time yang diprediksi untuk lap berikutnya;
  - proyeksi 5 lap ke depan kalau tetap di ban yang sama (kasar: fitur lain ditahan tetap);
  - prediksi lap sebelumnya dibanding aktualnya.
- Saat SC/VSC model tidak memprediksi.
- **http://localhost:8765/dashboard/model.html** berisi:
  - akurasi model vs baseline;
  - error per race (klik untuk memilih race);
  - grafik prediksi vs aktual per pembalap;
  - feature importance, sebaran error, dan error per jenis ban.
- Kedua halaman saling bertaut dan memakai `?race=` yang sama.

## Prediksi Tahap 2: pit window

Pertanyaan yang dijawab: di akhir tiap lap, seberapa besar peluang mobil ini masuk pit dalam 3 lap ke depan? Ini
berlaku untuk mobil sendiri (apakah jendela pit sudah terbuka?) dan untuk rival (siapa yang mau pit, supaya
undercut-nya bisa ditutup).

```powershell
.venv\Scripts\python ml\pit_window_model.py   # ±10 menit, butuh Java 17+
```

Hasilnya ditulis ke `data/processed/models/pit_window_model.json` (evaluasi) dan
`data/processed/<race>/analytics/pit_predictions.json` (peluang per mobil per lap untuk replay).

**Cara kerja**

- Satu baris = satu mobil di akhir lap L, selama mobil masih di lintasan. Label: mobil masuk pit di lap L+1, L+2
  atau L+3. Lap terakhir sebelum mobil retired tidak dipakai, karena masa depannya tidak diketahui.
- Fitur hanya dari data sampai akhir lap L:
  - ban: jenis, umur, lap ke- dalam stint, stint ke-, berapa jenis ban kering sudah dipakai (aturan wajib dua
    compound);
  - pace: lap terakhir vs pace, tren 5 lap;
  - race: sisa lap, progres, SC/VSC sekarang, lap sejak SC/VSC;
  - lalu lintas: jarak ke mobil depan dan belakang, dan jarak ke belakang dikurangi biaya pit sirkuit itu
    ("pit gratis");
  - rival: berapa mobil yang pit dalam 2 lap terakhir, dan apakah mobil di depan baru pit;
  - cuaca: hujan, ban basah.
- Model: Spark MLlib `GBTClassifier` (40 pohon, kedalaman 4).
- Validasi: 4-fold cross-validation dikelompokkan per race, sama seperti Tahap 1.
- Baseline: peluang pit menurut jenis ban dan umur ban (per 3 lap) dari race latih. Ini setara dengan tabel
  panjang stint yang biasa dipakai strategist.

**Hasil (24 race, 25.324 lap mobil, 750 pit stop; 8,8% lap diikuti pit dalam 3 lap)**

| | Model | Baseline |
|---|---|---|
| AUC (0,5 = acak, 1 = sempurna) | **0,789** | 0,665 |
| Average precision | **0,235** | 0,137 |
| Pit stop yang sudah diberi tanda ≥ 50% di 3 lap sebelumnya | **21%** | 1% |

- Model lebih baik dari baseline di **24 dari 24 race**. Di Mexico City AUC-nya 0,869 (baseline 0,789).
- Dengan tanda di 50%, 29% lap yang ditandai benar-benar diikuti pit. Dengan tanda di 30%, 44% pit stop
  tertangkap lebih awal, tapi alarm palsunya lebih banyak.
- Fitur paling berpengaruh: sisa lap (14%), progres race (13%), jenis ban (13%), mobil lain yang baru pit
  (10%), lap ke- dalam stint (10%). Umur ban sendiri hanya 8%. Keputusan pit ternyata lebih banyak dipengaruhi
  fase race dan reaksi terhadap rival daripada keausan ban saja.
- Kalibrasi: sampai ±40% peluangnya bisa dipercaya. Di atas itu model terlalu yakin. Separuh lap dengan peluang
  ≥ 60% berasal dari São Paulo (race basah, ban Intermediate dipakai jauh lebih lama daripada di Kanada dan
  Silverstone). Monaco juga menambah, karena hampir tidak ada pit setelah red flag. Untuk race kering angka
  peluangnya jauh lebih akurat.
- Pit stop sulit diprediksi tepat waktunya, karena tim sering memutuskan dari informasi yang tidak ada di data
  publik (radio, ban rival, ramalan cuaca). Karena itu model ditampilkan sebagai peluang, bukan keputusan.

**Di dashboard**

- Panel *Pit window* di replay menampilkan:
  - peluang pembalap dipilih pit dalam 3 lap (rendah/sedang/tinggi);
  - tiga rival dengan peluang tertinggi;
  - cincin hijau di mobil yang peluangnya ≥ 50%.
- Skenario posisi keluar pit tetap ada di bawahnya.
- **http://localhost:8765/dashboard/model.html?stage=2** berisi:
  - AUC dan pit stop yang tertangkap vs baseline;
  - AUC per race;
  - grafik peluang pit per lap untuk pembalap dipilih, dengan pit stop sebenarnya dan 3 lap sebelumnya
    ditandai;
  - feature importance;
  - kalibrasi;
  - tabel ambang peringatan.

## Format data `replay.json`

```jsonc
{
  "meta": { "race", "total_laps", "tick_seconds", "drivers", "teams", "grid", "fastest_lap", "etl_engine", "label" },
  "track_outline": [{ "x", "y" }],              // dari lap tercepat, untuk menggambar sirkuit
  "frames": [{                                  // satu per 2 detik, semua mobil pada jam yang sama
    "t", "clock_s", "lap", "track_status",
    "cars": [{ "drv", "x", "y", "pos", "compound", "tyre_age", "gap_leader", "laps_down", "in_pit", "lap", "status" }],
    "weather": { "track_temp", "air_temp", "humidity", "wind_speed", "rain" }
  }],
  "messages": [{ "t", "lap", "category", "message" }],   // race control
  "laps": { "<DRV>": [[lap, end_tick, pos, gap_to_leader, lap_time, compound, pit_in, pit_out,
                       sector1, sector2, sector3, speed_trap, green_lap]] },
  "stints": [{ "drv", "stint", "compound", "lap_start", "lap_end", "tyre_age_start" }],
  "pit_stops": [{ "drv", "lap", "tick", "lane_s", "stop_s" }]
}
```

`replay_sample.json` berisi format yang sama untuk lap 1–5 saja (±1 MB), untuk pengembangan front-end.

## Hasil analisis (Mexico City GP 2024)

| Temuan | Angka |
|---|---|
| Degradasi ban Medium (dikoreksi bahan bakar) | +0,080 s per lap umur ban (95% CI 0,073–0,086) |
| Degradasi ban Hard | +0,037 s per lap (95% CI 0,035–0,040) |
| Soft | Terlalu sedikit data (6 lap) |
| Waktu hilang per pit stop normal | ±22,3 s (19,7–24,8 s), diam di boks ±2,9 s |
| Pit stop terlama | VER lap 26: 42,8 s, termasuk penalti 20 s, turun P3 ke P15 |
| Undercut/overcut | Tidak ada battle (selisih ≤3,5 s) yang urutannya berubah karena pit stop, selain karena penalti |

Grafik dan tabel lengkap dibuat di `data/processed/2024_mexico_city_r/analytics/`.

## Keterbatasan

- Hasil analisis di bawah ini untuk Mexico City; dashboard bisa memutar semua race 2024, tapi angka analitik
  per race belum dibandingkan antar sirkuit.
- Efek bahan bakar memakai asumsi konstan 0,055 s/lap; efek lintasan yang makin cepat belum dipisahkan.
- Feed posisi resmi OpenF1 kadang terlambat beberapa detik dibanding gap di sekitar pit stop, sehingga urutan
  klasemen sesaat bisa tidak cocok dengan gap.
- Catatan data per race dari OpenF1: Monaco dimulai dari restart setelah red flag lap 1; urutan finis Miami
  belum memuat penalti SAI pasca-race; data stationary pit kosong di awal musim; di race basah (Montréal, São Paulo)
  "degradasi" Intermediate bisa negatif karena lintasan makin kering, bukan karena ban membaik.
- Biaya pit "normal" per race tidak memakai stop di bawah SC/VSC/red flag, penalti, atau stop yang jauh dari median.
- Prediksi Tahap 1 hanya satu lap ke depan. Proyeksi 5 lap di dashboard menahan fitur lain tetap, jadi itu
  gambaran kasar, bukan prediksi strategi.
- Model Tahap 2 memberi peluang, bukan keputusan pit. Di atas ±40% peluangnya terlalu tinggi, terutama di race
  basah. Fitur "pit gratis" memakai biaya pit median race itu sendiri; angka ini ciri sirkuit yang sudah
  diketahui tim sebelum race, tapi di sini dihitung dari data race yang sama.
- Untuk satu balapan Spark lebih lambat dari pandas (±40 s vs ±6 s) karena biaya start JVM dan shuffle; keunggulannya
  baru terasa saat data bertambah (banyak balapan atau satu musim), karena kodenya sudah terpartisi per pembalap.

## Screenshot cadangan demo

Untuk berjaga kalau demo langsung bermasalah (`docs/screenshots/`, 1440×900):

| File | Momen | Buka langsung |
|---|---|---|
| `01_start_lap1.png` | Detik ke-16 setelah start, mobil masih rapat | `#drv=SAI&t=8` |
| `02_safety_car.png` | Safety Car lap 3 setelah insiden ALB dan TSU | `#drv=VER&t=150` |
| `03_ver_penalti_pit.png` | VER keluar pit setelah penalti 20 s, P15 | `#drv=VER&t=1265` |
| `04_lap45_strategi.png` | Lap 45, LEC mendekati SAI 0,35 s/lap | `#drv=LEC&t=1942` |
| `05_finish.png` | Bendera finis, SAI menang | `#drv=SAI&t=3065` |
| `06_model_prediksi.png` | Halaman evaluasi model, LEC di Mexico City | `model.html?race=2024_mexico_city_r&drv=LEC` |
| `07_replay_prediksi.png` | Prediksi lap 44 di panel pembalap dipilih | `#drv=LEC&t=1942` |
| `08_replay_pit_window.png` | Lap 29: model memberi LEC peluang pit 67% (pit di lap 31), rival SAI, NOR, GAS | `#drv=LEC&t=1290` |
| `09_model_pit_window.png` | Halaman evaluasi Tahap 2, LEC di Mexico City | `model.html?stage=2&race=2024_mexico_city_r&drv=LEC` |

## Tim

- **Radithya** — Data Engineer: akuisisi, ETL, `frames`/`replay.json`
- **Juan** — Strategy Analyst: aturan cleaning dan analitik (degradasi, pit stop)
- **Desno** — BI/Dashboard Lead: replay engine dan visual pit-wall
