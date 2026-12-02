# ADR-0005 — Serverless backend na AWS Lambda

**Datum:** 2026-12-02
**Status:** prihvaćeno

## Kontekst

Aplikacija je fakultetski projekat iz predmeta koji traži da backend bude
hostovan u oblaku, po **serverless arhitekturi**, uz upotrebu **AWS Lambda**
funkcija. Dogovoreno je sa profesorom da se koristi postojeća aplikacija, uz
izmjenu backend logike.

Do sada backend sloj nije postojao (vidi `CLAUDE.md`): svaki Angular servis je
gradio upite i pozivao Supabase **direktno iz browsera** (~90 metoda, ~120
upita). Logika (razrješavanje aktivnog plana, „echo", rang lista, kalendar…)
izvršavala se na telefonu, a telefon je povlačio i sirove podatke za nju —
rang lista npr. hiljade redova cijele ekipe da bi prikazala četiri broja.

Ograničenja:
- frontend (Angular, Vercel), baza, prijava i Storage (Supabase) ostaju,
- komponente se ne smiju mijenjati (obim posla, rizik),
- RLS u bazi je i dalje jedina prava granica povjerenja (sigurnost je zasebna
  faza — `03-SIGURNOST.md`), pa novi sloj ne smije imati VIŠE prava od korisnika.

## Razmotrene opcije

### Obim

**A — Sav pristup bazi kroz Lambdu (izabrano).** Svi upiti nad tabelama idu
kroz API. Browser zadržava samo Supabase Auth (prijava, sesija, obnavljanje
tokena) i otpremanje fajla u Storage.
**B — Samo jezgro (trening, planovi, rang).** Manje posla, ali mješovita
arhitektura koju je teško braniti kao serverless backend.
**C — A + seliti i R2 Edge Functions.** Sitna dobit, a R2 ključevi bi se
selili iz jednog sistema tajni u drugi; odloženo.

### Kako Lambda pristupa bazi

**supabase-js sa korisnikovim JWT-om (izabrano).** Lambda provjeri token pa ga
proslijedi Supabase-u; RLS važi kao i do sada. Upiti su preneseni gotovo
doslovno — najmanji rizik da se promijeni ponašanje.
**Direktan Postgres (`pg`) sa servisnim nalogom.** „Pravi" backend, ali svi
upiti bi se pisali ispočetka, RLS bi se zaobilazio i autorizacija bi se morala
napisati u Lambdi — to je posao Faze 5, ne ovog koraka. Uz to Lambda + Postgres
traži connection pooler (kratkotrajne instance iscrpe konekcije).

### Alat za infrastrukturu

**AWS SAM (izabrano)** — zvanični AWS alat, jedan `template.yaml`, ugrađen
esbuild za TypeScript, `sam local` za emulaciju.
**Serverless Framework** — v4 traži nalog na njihovoj platformi.
**AWS CDK** — moćnije, ali više koncepata, a ovdje nema potrebe za tim.

### Granulacija funkcija

**Jedna funkcija po domenu (izabrano, 8 funkcija).** Svaka ima svoj paket,
memoriju, logove i metrike — mikroservisi bez 90 zasebnih konfiguracija.
**Funkcija po endpointu (~80).** Najčistiji FaaS, ali konfiguracija bi
nadjačala kod. **Jedna funkcija za sve.** Najjednostavnije, ali ne pokazuje
ništa od serverless podjele.

## Odluka

Osam Lambda funkcija (Node.js 22, arm64) iza jednog API Gateway HTTP API-ja,
opisano u `backend/template.yaml`. Svaka funkcija provjerava Supabase JWT
(`getClaims`, JWKS) i radi u ime korisnika. Angular servisi zadržavaju iste
potpise metoda i zovu API preko novog `ApiService`; komponente su netaknute.

Presudan razlog za način pristupa bazi: **ponašanje aplikacije i sigurnosni
model ostaju isti**, a mijenja se samo GDJE se logika izvršava.

## Posljedice

**Dobijamo:**
- Agregacije (rang, sedmica, rekordi, kalendar) se računaju u AWS-u; telefon
  dobija gotov rezultat umjesto hiljada redova.
- Višekoračne operacije (izmjena plana, novi redoslijed vježbi, pravljenje
  sesije) su JEDAN zahtjev sa telefona; prekid mobilne veze ne može više
  ostaviti niz upisa napola.
- Mjesto za buduću serversku validaciju i autorizaciju (Faza 5).
- Logovi i metrike po domenu (CloudWatch).

**Prihvatamo:**
- Jedan skok više (telefon → API Gateway → Lambda → Supabase) i hladni start
  (~300–600 ms za prvi poziv uspavane funkcije). Keš za prvi kadar
  (ADR-0003) to skriva na ekranima koji su ga već imali.
- „Danas" mora slati klijent: Lambda radi u UTC-u, a dan treninga je lokalni.
- Lokalni razvoj traži i backend proces (`npm run api` / `backend: npm run dev`).
- Id „aktera" (`userId`, `created_by`, `profileId`) i dalje šalje klijent, kao
  i ranije; RLS odlučuje. Izvlačenje iz tokena je stavka za Fazu 5
  (`04-ROADMAP.md` → 5.6) — namjerno nije urađeno usput, jer bi npr. offline
  red čekanja na dijeljenom telefonu tiho pripisao seriju pogrešnom korisniku.
- Konstante prozora „trenira sada" (`WARMUP_GRACE_MIN`, `LIVE_WINDOW_H`)
  postoje na dva mjesta (frontend ih koristi za dashboard dugme). Mijenjati obje.

**Ostaje van Lambde (namjerno):**
- Prijava/registracija/odjava — supabase-js u browseru čuva i obnavlja sesiju.
- Otpremanje fajla — ide direktno u Storage sa tokenom koji izda Lambda
  (API Gateway ima krov od 10 MB po zahtjevu).
- R2 presign/delete — Supabase Edge Functions (tamo su R2 ključevi).
- Push notifikacije — Spring Boot servis (ADR-0002).
