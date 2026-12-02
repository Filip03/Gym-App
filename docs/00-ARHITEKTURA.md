# 00 — Arhitektura

## Granice sistema

> **Od 2026-12-02 (ADR-0005):** backend logika je na **AWS Lambda**. Opis
> ispod je ažuriran; detalji backenda su u `backend/README.md`.

```
┌──────────────────────────────┐        ┌─────────────────────────────────┐
│  Browser                     │        │  AWS                            │
│                              │ HTTPS  │                                 │
│  Angular 16 SPA              │ + JWT  │  API Gateway (HTTP API)         │
│    komponente → servisi      │───────▶│    └→ Lambda (8, po domenu)     │
│      → ApiService            │        │        training, plans,         │
│                              │        │        leaderboard, profile,    │
│  supabase-js: SAMO           │        │        exercices, blog, news,   │
│    Auth (prijava, sesija)    │        │        auth (javna)             │
│    Storage (otpremanje fajla)│        └───────────────┬─────────────────┘
│  Service Worker (ngsw)       │                        │ korisnikov JWT
└──────────────┬───────────────┘                        ▼
               │ prijava / fajl         ┌─────────────────────────────────┐
               └───────────────────────▶│  Supabase                       │
                                        │    Auth (JWKS za provjeru JWT)  │
                                        │    PostgREST + Postgres (RLS)   │
                                        │    Storage (3 bucketa)          │
                                        └─────────────────────────────────┘
```

Lambda radi **u ime korisnika**: provjeri njegov JWT i isti token proslijedi
bazi, pa je RLS u Postgresu i dalje jedina prava granica povjerenja (vidi
`03-SIGURNOST.md`). Lambda nema `service_role` ključ.

Posljedice koje treba imati na umu:

- Tajne koje ne smiju u browser sada imaju mjesto (parametri Lambde) — za sad
  tamo stoje samo Supabase adresa i javni ključ.
- Višekoračni upisi (izmjena plana, redoslijed vježbi, pravljenje sesije) su
  jedan HTTP zahtjev; niz upisa izvršava Lambda. To još nije transakcija u
  bazi, ali prekid mobilne veze više ne može prekinuti niz na pola.
- „Danas" šalje klijent (Lambda je u UTC-u, dan treninga je lokalni).

## Slojevi u kodu

### 1. Komponente (`src/app/components/`)

Drže stanje ekrana i pozivaju servise. Nema shared state managementa (nema NgRx,
nema signal store-a) — svaka komponenta učitava svoje podatke u `ngOnInit`.

Ustaljeni obrazac:

```ts
async ngOnInit() {
  const user = this.authService.getCurrentUser();
  if (!user) { this.errorMessage = 'Nisi ulogovan.'; this.loading = false; return; }
  try   { /* await servis... */ }
  catch (err: any) { this.errorMessage = err.message ?? 'Greška...'; }
  finally { this.loading = false; }
}
```

### 2. Servisi (`src/app/services/`)

Jedan servis po domenu. Svi su `providedIn: 'root'` (singletoni). Svaki prima
`ApiService` kroz DI i zove odgovarajuću Lambda rutu; keš za prvi kadar
(ADR-0003) i offline red serija ostaju u servisima.

Ustaljeni obrazac:

```ts
const data = await this.api.get<Tip[]>('/domen/resurs', { userId });
this.cache.put(kljuc, data);   // gdje postoji keš
return data;
```

Upiti nad bazom su u `backend/src/functions/<domen>/handler.ts`:

```ts
.get('/domen/resurs', async ({ db, query }) =>
  check(await db.from('tabela').select('*').eq('user_id', query.userId)))
```

Servisi **bacaju** greške; komponente ih hvataju i prikazuju. Nema interceptora,
nema globalnog error handlera, nema retry logike.

### 3. `ApiService` i `SupabaseService`

`ApiService` je jedina tačka prema backendu: doda `Authorization: Bearer
<access token>`, pošalje JSON, a odgovor `{ error: { message, code } }`
pretvori u `Error` (sa `code`), da komponente i `humanError()` rade kao prije.

`SupabaseService` je jedino mjesto gdje se kreira `SupabaseClient` — sada samo
za Auth (sesija, obnavljanje tokena) i Storage (javni URL, otpremanje).

## Tok autentikacije

```
Login forma (username, password)
   └→ AuthService.signInWithUsername()
        └→ POST /auth/username-lookup (javna Lambda) → RPC get_email_by_username → email
             └→ supabase.auth.signInWithPassword(email, password)
                  └→ onAuthStateChange → currentUserSubject.next(user)
```

Sesija se čuva u `localStorage` (default supabase-js ponašanja) i obnavlja pri
učitavanju stranice preko `getSession()`.

> **Poznat problem:** `getSession()` je asinhron, a komponente čitaju
> `getCurrentUser()` sinhrono u `ngOnInit`. Na refresh stranice sesija još nije
> učitana → korisnik vidi „Nisi ulogovan". Detaljno u `02-STANJE-KODA.md`.

## Tok podataka: primjer „upis serije"

```
TrainingComponent.saveLog()
  └→ TrainingService.logSet({ userId, exerciceId, planId, date, setNumber, reps, weight })
       └→ ApiService.post('/training/logs')        (offline → OfflineQueueService)
            └→ API Gateway → TrainingFunction (provjera JWT-a)
                 └→ INSERT INTO exercice_logs        (RLS sa korisnikovim tokenom)
            └→ vraćeni red se gura u ex.loggedSets (lokalno stanje)
```

Broj serije se računa **na frontu** kao `loggedSets.length + 1`. Nema
provjere u bazi — vidi poznata ograničenja.

## Rutiranje

`app-routing.module.ts` — 9 ruta, sve eager-loaded, **bez guardova**, bez lazy
loadinga, bez wildcard rute. `AppComponent` skriva logo i footer na osnovu
`router.url` poređenjem sa hardkodiranim listama.

## PWA

`@angular/service-worker` je uključen samo u produkcijskom buildu
(`enabled: !isDevMode()`). `ngsw-config.json` keširа `index.html`, JS/CSS i
`/assets/**`. **API pozivi (Lambda) se ne keširaju u service workeru** — aplikacija offline može
da se otvori, ali ne može da učita ni upiše podatke.

Material Icons se učitavaju sa Google CDN-a (`index.html`), što znači da ikone
ne rade offline — u suprotnosti sa PWA namjerom.

## Build i deploy

| | |
|---|---|
| Build | `ng build` → `dist/gym-app/` (statika) |
| Deploy | Vercel, statički hosting |
| Env | `src/environments/env.ts` — **`env.prod.ts` se trenutno ne koristi** (nema `fileReplacements` u `angular.json`) |

Za lokalni razvoj Vercel nije potreban ni u jednom koraku.
