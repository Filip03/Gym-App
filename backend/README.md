# GymApp — serverless backend (AWS Lambda)

Backend aplikacije: **8 AWS Lambda funkcija** (jedna po domenu) iza jednog
**API Gateway HTTP API-ja**, definisano kao infrastruktura-kao-kod u
[`template.yaml`](template.yaml) (AWS SAM). Odluka i razlozi:
[ADR-0005](../docs/05-decisions/ADR-0005-serverless-backend-aws-lambda.md).

```
 Angular (Vercel)                AWS                                   Supabase
 ┌──────────────┐  HTTPS + JWT  ┌─────────────┐   ┌────────────────┐   ┌──────────────┐
 │ servisi      │──────────────▶│ API Gateway │──▶│ Lambda         │──▶│ Postgres     │
 │  → ApiService│               │ (HTTP API)  │   │  training      │   │  (RLS važi)  │
 │              │               │ CORS,       │   │  plans         │   └──────────────┘
 │              │               │ throttling  │   │  leaderboard   │
 │              │               └─────────────┘   │  profile       │   ┌──────────────┐
 │              │                                 │  exercices     │   │ Auth (JWKS)  │
 │ Supabase Auth│◀── prijava, sesija, token ──────│  blog          │──▶│ provjera JWT │
 │ Storage      │◀── otpremanje fajla (token) ────│  news          │   └──────────────┘
 └──────────────┘                                 │  auth (javna)  │
                                                  └────────────────┘
```

## Kako radi jedan zahtjev

1. Angular servis (npr. `TrainingService.logSet`) zove `ApiService.post('/training/logs', …)`.
2. `ApiService` uzme access token iz Supabase sesije i pošalje ga kao
   `Authorization: Bearer <JWT>`.
3. API Gateway po putanji (`/training/*`) pozove **TrainingFunction**.
4. Lambda ([`src/shared/auth.ts`](src/shared/auth.ts)) provjeri potpis i rok
   tokena preko Supabase JWKS javnih ključeva → 401 ako ne važi.
5. Router ([`src/shared/http.ts`](src/shared/http.ts)) nađe rutu i izvrši je.
   Upiti idu na Supabase sa **istim korisnikovim tokenom**, pa RLS pravila u
   bazi važe kao i ranije. Lambda nikad ne koristi `service_role` ključ.
6. Odgovor je JSON; greška je `{ error: { message, code } }` sa odgovarajućim
   HTTP statusom (400/401/403/404/409/500).

## Struktura

```
backend/
  template.yaml               # SAM: HTTP API + 8 funkcija + parametri
  src/
    shared/
      http.ts                 # router, JSON odgovori, mapiranje grešaka, validacija
      auth.ts                 # provjera JWT-a, Supabase klijent u ime korisnika
      errors.ts               # HttpError
      dates.ts                # datumi (lokalni dan šalje klijent — vidi komentar)
      plans.ts                # getFullPlan / resolvePlanForUser (plans + training)
      storage.ts              # potpisani token za otpremanje u Storage
    functions/
      training/handler.ts     # /training/*     sesije, serije, dropset, echo, rekordi
      plans/handler.ts        # /plans/*        planovi, follow/activate, šifarnici
      leaderboard/handler.ts  # /leaderboard/*  rang, sedmica, ko trenira, rekordi
      profile/handler.ts      # /profiles/*     profil, težina, kalendar, slika
      exercices/handler.ts    # /exercices/*    katalog vježbi
      blog/handler.ts         # /blog/*         objave i reakcije
      news/handler.ts         # /news/*         vijesti
      auth/handler.ts         # /auth/*         JAVNA: korisničko ime → email
  scripts/dev-server.ts       # lokalni server koji pokreće iste handlere
```

## Lokalni razvoj (bez Dockera i bez AWS naloga)

```bash
cd backend
npm install
cp .env.local.example .env.local     # već upućuje na lokalni Supabase
npm run dev                          # → http://localhost:3000
```

U drugom terminalu, iz korijena projekta: `npm start` (Angular). Lokalni
`env.ts` gađa `http://<host>:3000`, pa radi i sa telefona na istoj mreži.

`npm run dev` je tanak HTTP omot oko istih `handler.ts` fajlova koji idu u
Lambdu — pravi Lambda događaj (format 2.0) od HTTP zahtjeva, kao API Gateway.
Za vjernu emulaciju (Docker kontejner po funkciji) postoji i
`sam build && sam local start-api`.

Provjera tipova: `npm run typecheck`.

## Deploy na AWS

Jednokratna priprema:

1. AWS nalog + IAM korisnik sa pravima za CloudFormation, Lambda, API Gateway,
   IAM (role za funkcije) i S3 (SAM tu drži paket).
2. Instalirati [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html)
   i [AWS SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html)
   (macOS: `brew install awscli aws-sam-cli`).
3. `aws configure` — access key, secret, region (npr. `eu-central-1`, Frankfurt).

Prvi deploy:

```bash
cd backend
npm install
npm run deploy:guided
```

SAM pita za parametre:

| Parametar | Vrijednost |
|---|---|
| Stack Name | `gym-app-backend` |
| AWS Region | `eu-central-1` |
| `SupabaseUrl` | `https://nsiwfwjpzyzfzxejewar.supabase.co` |
| `SupabaseAnonKey` | publishable/anon ključ iz `src/environments/env.prod.ts` |
| `AllowedOrigins` | Vercel domen aplikacije, npr. `https://gym-app.vercel.app` (ili `*` za probu) |
| „Save arguments to samconfig.toml" | `Y` — sljedeći put je dovoljno `npm run deploy` |

Na kraju SAM ispiše **`ApiUrl`** (npr. `https://abc123.execute-api.eu-central-1.amazonaws.com`).
Ta adresa ide u `src/environments/env.prod.ts` → `lambdaApiUrl`, pa novi build
frontenda na Vercel.

Svaki sljedeći deploy: `npm run deploy`.

> `SupabaseAnonKey` je `NoEcho` parametar i **ne čuva se** u `samconfig.toml`.
> Običan `npm run deploy` zadrži postojeću vrijednost, ali ako se mijenja bilo
> koji parametar, svi se šalju ponovo (u zsh-u `*` mora pod navodnike):
>
> ```bash
> npm run deploy -- --parameter-overrides SupabaseUrl=https://<ref>.supabase.co SupabaseAnonKey=sb_publishable_... 'AllowedOrigins=*'
> ```

## Šta se vidi u AWS konzoli (za odbranu)

- **Lambda** → 8 funkcija `gym-app-backend-*Function-*`, svaka sa svojim
  metrikama (broj poziva, trajanje, greške, hladni startovi).
- **API Gateway** → HTTP API sa rutama `/training/{proxy+}`, `/plans`, …
- **CloudWatch Logs** → log po funkciji (`console.error` iz `http.ts` za 500-ke).
- **CloudFormation** → stack `gym-app-backend` — sve gore nastalo iz `template.yaml`.

## Serverless osobine u ovom projektu

| Osobina | Gdje se vidi |
|---|---|
| Nema servera za održavanje | Samo `template.yaml` + kod funkcija; AWS upravlja izvršavanjem |
| Automatsko skaliranje | Svaki istovremeni zahtjev dobija svoju instancu funkcije; 0 instanci kad niko ne trenira |
| Plaćanje po korišćenju | Naplata po pozivu i ms izvršavanja; za ekipu od par ljudi unutar besplatnog nivoa (1M poziva/mj.) |
| Mikroservisi | Jedna funkcija po domenu — zaseban paket, memorija, logovi i metrike |
| Kontrola troškova | Throttling na API Gateway-u (25 req/s, burst 50) |
