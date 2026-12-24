# Analisis strategi pit stop

Penulis: Juan

Angka di tabel berasal dari hasil pipeline. Bagian bertanda "TULIS DI SINI" diisi dengan analisis sendiri, lalu tandanya dihapus.

## 1. Mexico City GP 2024

### Degradasi ban

| Ban | Tambahan waktu per lap umur ban | Rentang 95% |
|---|---|---|
| Medium | 0,080 detik | 0,073 sampai 0,086 |
| Hard | 0,037 detik | 0,035 sampai 0,040 |

Dikoreksi bahan bakar dengan asumsi 0,055 detik per lap.

Pertanyaan:
- Kenapa Medium lebih cepat aus daripada Hard?
- Apa artinya untuk urutan ban yang dipilih tim?

- **Kenapa Medium lebih cepat aus daripada Hard?**
  Kompon ban **Medium** menggunakan karet yang lebih lunak (*softer compound*) dibandingkan **Hard**. Karet yang lebih lunak memberikan daya cengkeram (*grip*) awal yang lebih tinggi, tetapi mengalami keausan termal dan mekanis lebih cepat. Pada data di atas, laju degradasi Medium mencapai **0,080 detik/lap** (rentang 95%: 0,073–0,086), lebih dari dua kali lipat laju degradasi Hard yang hanya **0,037 detik/lap** (rentang 95%: 0,035–0,040). Selain itu, sirkuit Mexico City berada di ketinggian sekitar 2.200 mdpl dengan udara tipis sehingga *downforce* aerodinamika berkurang; hal ini memicu lebih banyak *sliding* (selip mikro) yang mempercepat keausan ban Medium.
- **Apa artinya untuk urutan ban yang dipilih tim?**
  Tim lebih diuntungkan menggunakan strategi **Medium → Hard** (1-stop). Ban **Medium** dipakai di awal balapan untuk mendapatkan *grip* yang lebih baik saat start dan kondisi tangki bahan bakar penuh, lalu beralih ke **Hard** pada jendela pit tengah balapan agar mobil bisa bertahan hingga finis dengan penurunan performa yang sangat kecil (0,037 detik/lap). Sebaliknya, urutan **Hard → Medium** berisiko membuat pembalap kesulitan di awal lomba dan mengalami keausan berlebih jika *stint* kedua menggunakan Medium terlalu panjang.

### Pit stop

| Pembalap | Lap | Ban | Rugi waktu (detik) | Penalti (detik) | Posisi sebelum | Posisi sesudah |
|---|---|---|---|---|---|---|
| PER | 20 | HARD ke MEDIUM | 29,9 | 5 | 11 | 17 |
| VER | 26 | MEDIUM ke HARD | 42,8 | 20 | 3 | 15 |
| STR | 26 | MEDIUM ke HARD | 22,5 | 0 | 12 | 17 |
| HAM | 28 | MEDIUM ke HARD | 23,7 | 0 | 5 | 10 |
| GAS | 28 | MEDIUM ke HARD | 23,0 | 0 | 8 | 15 |
| HUL | 29 | MEDIUM ke HARD | 21,4 | 0 | 7 | 14 |
| NOR | 30 | MEDIUM ke HARD | 21,6 | 0 | 3 | 4 |
| MAG | 30 | MEDIUM ke HARD | 22,4 | 0 | 5 | 12 |
| LEC | 31 | MEDIUM ke HARD | 22,0 | 0 | 2 | 2 |
| RUS | 31 | MEDIUM ke HARD | 23,2 | 0 | 4 | 6 |
| SAI | 32 | MEDIUM ke HARD | 21,3 | 0 | 1 | 1 |
| PIA | 39 | MEDIUM ke HARD | 19,7 | 0 | 6 | 13 |
| LAW | 39 | HARD ke MEDIUM | 24,1 | 0 | 8 | 17 |
| ZHO | 43 | HARD ke MEDIUM | 23,9 | 0 | 15 | 16 |
| PER | 43 | MEDIUM ke MEDIUM | 20,2 | 0 | 17 | 17 |
| COL | 47 | HARD ke MEDIUM | 24,8 | 0 | 9 | 15 |
| OCO | 48 | HARD ke MEDIUM | 23,2 | 0 | 13 | 15 |
| BOT | 49 | HARD ke MEDIUM | 22,0 | 0 | 11 | 14 |
| LAW | 65 | MEDIUM ke SOFT | 36,6 | 0 | 12 | 17 |
| PER | 68 | MEDIUM ke SOFT | 22,1 | 0 | 15 | 17 |
| LEC | 69 | HARD ke SOFT | 22,0 | 0 | 3 | 3 |

- **Seberapa besar dampak penalti 20 detik terhadap balapan VER?**
  Dampaknya sangat besar dan langsung menghancurkan peluang podium VER. Dari tabel terlihat total rugi waktu pit stop VER pada lap 26 mencapai **42,8 detik**—sekitar **20,5 detik lebih lama** dibandingkan median biaya pit normal di Mexico City (22,3 detik)—karena VER harus menjalani penalti **20 detik** terlebih dahulu di *pit box* sebelum mekanik mengganti ban. Akibatnya, posisi VER langsung merosot drastis dari **P3 menjadi P15** (turun 12 posisi), keluar dari persaingan barisan depan dan terjebak di lalu lintas padat (*dirty air*), sehingga sisa balapannya hanya difokuskan untuk mengejar poin.
- **Kenapa sebagian besar tim memilih masuk pit di lap yang berdekatan?**
  Mayoritas pembalap masuk pit dalam rentang yang berdekatan, yaitu **lap 26 hingga 32** (STR lap 26, HAM & GAS lap 28, HUL lap 29, NOR & MAG lap 30, LEC & RUS lap 31, SAI lap 32), karena tiga alasan utama:
  1. **Titik optimal degradasi Medium:** Setelah sekitar 26–32 lap, akumulasi keausan ban Medium (~0,080 detik/lap) mulai membuat waktu lap kalah jauh dibanding mobil yang sudah memakai ban Hard baru (0,037 detik/lap).
  2. **Efek *undercut* dan strategi *cover*:** Begitu satu pembalap di grup tengah/depan masuk pit lebih awal dan mencatatkan sektor cepat dengan ban Hard baru, rival langsung di sekitarnya harus segera masuk di lap berikutnya untuk menghindari disalip melalui *undercut*.
  3. **Pembagian jarak *stint* 1-stop:** Masuk pit di sekitar lap 28–32 (dari total 71 lap) membagi balapan dengan ideal agar ban Hard pada *stint* kedua sanggup bertahan konsisten hingga finis.

## 2. Biaya pit di 24 sirkuit

Median waktu yang hilang per pit stop normal, dari yang terkecil.

| Race | Sirkuit | Biaya pit (detik) |
|---|---|---|
| Belgian Grand Prix | Spa-Francorchamps | 17,9 |
| Miami Grand Prix | Miami | 19,4 |
| Hungarian Grand Prix | Budapest | 19,8 |
| Australian Grand Prix | Melbourne | 20,0 |
| Austrian Grand Prix | Spielberg | 20,1 |
| Monaco Grand Prix | Monaco | 20,1 |
| Saudi Arabian Grand Prix | Jeddah | 20,7 |
| United States Grand Prix | Austin | 20,9 |
| Azerbaijan Grand Prix | Baku | 21,1 |
| Japanese Grand Prix | Suzuka | 21,3 |
| Las Vegas Grand Prix | Las Vegas | 21,7 |
| Spanish Grand Prix | Barcelona | 21,7 |
| Abu Dhabi Grand Prix | Yas Island | 22,0 |
| Dutch Grand Prix | Zandvoort | 22,2 |
| Mexico City Grand Prix | Mexico City | 22,3 |
| Chinese Grand Prix | Shanghai | 22,7 |
| British Grand Prix | Silverstone | 23,0 |
| Bahrain Grand Prix | Sakhir | 23,2 |
| Canadian Grand Prix | Montréal | 24,5 |
| Italian Grand Prix | Monza | 25,1 |
| Qatar Grand Prix | Lusail | 25,7 |
| São Paulo Grand Prix | São Paulo | 26,9 |
| Emilia Romagna Grand Prix | Imola | 27,3 |
| Singapore Grand Prix | Marina Bay | 29,0 |

Pertanyaan:
- Apa yang membuat Spa-Francorchamps paling murah dan Marina Bay paling mahal? Bandingkan panjang dan batas kecepatan pit lane, dan sebutkan sumbernya.
- Di sirkuit mana strategi dua stop lebih masuk akal?

- **Apa yang membuat Spa-Francorchamps paling murah dan Marina Bay paling mahal? Bandingkan panjang dan batas kecepatan pit lane, dan sebutkan sumbernya.**
  - **Spa-Francorchamps (17,9 detik — paling murah):**
    - **Panjang *pit lane* F1:** Sekitar **386 meter** dari garis batas masuk hingga keluar (catatan: panjang gabungan dengan *Endurance Pit Lane* mencapai ~994 m, tetapi F1 hanya menggunakan jalur pit utama).
    - **Batas kecepatan *pit lane*:** **80 km/jam** (batas standar regulasi F1 FIA; pada seri/sesi tertentu seperti GT dapat diturunkan menjadi 60 km/jam).
    - **Faktor tata letak:** Jalur *pit lane* Spa memotong langsung tikungan lambat *La Source* (Turn 1) menuju area setelah tikungan sebelum Eau Rouge. Karena mobil di lintasan utama harus mengerem keras dan melambat tajam di *hairpin* La Source, selisih waktu (*delta*) antara lewat lintasan balap dan lewat *pit lane* menjadi sangat kecil (~17,9 detik).
  - **Marina Bay / Singapore (29,0 detik — paling mahal):**
    - **Panjang *pit lane*:** Sekitar **400 meter**, dengan jalur masuk dan keluar (*pit entry/exit*) yang memanjang melewati tikungan awal (keluar di sisi kiri Turn 2).
    - **Batas kecepatan *pit lane*:** **80 km/jam** (secara historis sempat dibatasi 60 km/jam di sirkuit jalan raya yang sempit sebelum dinaikkan FIA menjadi 80 km/jam untuk membuka variasi strategi).
    - **Faktor tata letak:** Meskipun panjang *pit lane* (~400 m) hanya sedikit lebih panjang dari Spa (~386 m) dan sama-sama memakai batas 80 km/jam, *pit exit* Marina Bay bergabung kembali setelah zona tikungan lambat sementara jalur masuknya panjang dan sempit. Kombinasi kehilangan waktu akselerasi keluar dari kecepatan terbatas serta karakteristik sirkuit jalan raya membuat total rugi waktu pit stop membengkak hingga ~29,0 detik.
  - **Sumber:** FIA Formula 1 Sporting Regulations & Event Notes (fia.com), PitBrain Circuit Pit Lane Data (pitbrain.ai), serta RacingNews365 (racingnews365.com).
- **Di sirkuit mana strategi dua stop lebih masuk akal?**
  Strategi **dua stop (2-stop)** paling masuk akal di sirkuit dengan **biaya pit rendah** (sekitar **17,9–21,3 detik** di bagian atas tabel) yang dikombinasikan dengan **degradasi ban tinggi** dan **peluang menyalip yang baik**, antara lain:
  - **Spa-Francorchamps (17,9 dtk)**, **Miami (19,4 dtk)**, **Budapest / Hungaroring (19,8 dtk)**, **Melbourne (20,0 dtk)**, **Spielberg / Austria (20,1 dtk)**, **Jeddah (20,7 dtk)**, **Austin (20,9 dtk)**, **Baku (21,1 dtk)**, dan **Suzuka (21,3 dtk)**.
  - Di sirkuit seperti **Spa**, **Spielberg**, **Austin**, dan **Suzuka**, keuntungan waktu lap dari ban segar mudah menutupi biaya pit ~18–21 detik sekaligus memberi ruang untuk menyalip di trek. Sebaliknya, di sirkuit dengan biaya pit sangat mahal seperti **Marina Bay (29,0 dtk)**, **Imola (27,3 dtk)**, atau **São Paulo (26,9 dtk)**—maupun sirkuit yang sangat sulit menyalip seperti **Monaco (20,1 dtk)**—tim umumnya menghindari strategi 2-stop kecuali terpaksa oleh *Safety Car*.

## Kesimpulan

1. **Degradasi ban menentukan urutan strategi (Mexico City GP 2024):** Ban **Medium** mengalami keausan lebih dari dua kali lipat lebih cepat (**0,080 detik/lap**) dibanding **Hard** (**0,037 detik/lap**), sehingga pola paling rasional adalah **1-stop Medium → Hard** dengan jendela pit terkumpul pada **lap 26–32** untuk mengantisipasi *undercut*.
2. **Dampak penalti di pit sangat menentukan hasil lomba:** Kasus **VER** di lap 26 menunjukkan penalti 20 detik menggandakan rugi waktu pit stop menjadi **42,8 detik** (vs median normal 22,3 detik) dan menjatuhkan posisinya dari **P3 ke P15**.
3. **Biaya pit antar sirkuit bervariasi hingga >11 detik:** Dari yang termurah di **Spa-Francorchamps (17,9 detik)** hingga termahal di **Marina Bay (29,0 detik)** akibat perbedaan geometri *pit entry/exit* terhadap tikungan lintasan utama. Karena itu, strategi **2-stop** hanya efektif di sirkuit berbiaya pit rendah dengan degradasi tinggi dan peluang menyalip yang memadai, bukan di sirkuit berbiaya pit tinggi.
