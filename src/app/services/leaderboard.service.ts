import { Injectable } from '@angular/core';
import { ApiService } from './api.service';
import { CacheService, TTL_30MIN, TTL_1H } from './cache.service';
import { ExerciceService, MuscleGroupWithExercices } from './exercice.service';
import { ProfileService } from './profile.service';

// Ključevi keša (vidi CacheService). Sekcije su TIMSKE — isti podatak za
// svakoga ko gleda — pa su ključevi globalni. „Ko trenira sada"
// (`getLiveSessions`) se NAMJERNO ne kešira: jučerašnje „trenira sada" je laž.
const CACHE_WEEK = 'leaderboard.week.global';
const CACHE_RECORDS = 'leaderboard.records.global';

/**
 * Podaci za ekran „Ekipa" (ranije „Leaderboard").
 *
 * KAKO SE RANGIRA I ZAŠTO BAŠ TAKO
 *
 * Rangira se po **najvećoj kilaži podignutoj u periodu**. Ako dvoje imaju istu
 * kilažu, bolji je onaj ko ju je podigao **više puta**; ako je i to isto, gleda
 * se broj ponavljanja. Ponavljanja ne ulaze u rang, samo se prikazuju.
 *
 * Odbačene su dvije alternative:
 *
 *   procijenjeni 1RM  — pošteniji prema seriji 60×15, ali je izveden broj koji
 *                       niko ne prepoznaje kao svoj rezultat
 *   ukupna kilaža     — mjeri koje su vježbe bile na rasporedu, ne čovjeka
 *
 * PERIOD JE DIO METRIKE, NE FILTER
 *
 * Podrazumijevano se gleda **zadnjih 30 dana**. Poenta je da rekord ne traje
 * zauvijek: ko jednom digne 140 kg i prestane da dolazi, za mjesec dana ispada
 * sa liste. Duži periodi (2, 6, 12 mjeseci) postoje kao istorija — da se vidi
 * čiji je najveći rezultat ikad, ali to nije podrazumijevani pogled.
 *
 * ZATEČENA GREŠKA KOJA JE OVDJE ISPRAVLJENA
 *
 * Raniji upit je imao `.eq('set_number', 1)` i uzimao **posljednji** zapis po
 * datumu. Dvije posljedice: najteža serija se nije vidjela ako nije bila prva u
 * vježbi, a lakši trenažni dan te je prikazivao kao slabijeg nego prošle
 * sedmice. (`A3` u `docs/02-STANJE-KODA.md`.)
 */

/*
 * Sama računica (rang, sedmica, živi treninzi, rekordi) je na AWS Lambda:
 * backend/src/functions/leaderboard/handler.ts. Ranije je telefon povlačio
 * hiljade redova cijele ekipe da bi izračunao par brojeva; sada mu stiže
 * samo gotov rezultat.
 */

/** Broj dana unazad. `0` = bez vremenskog ograničenja („Sve vrijeme"). */
export type PeriodDays = 0 | 30 | 60 | 180 | 365;

/**
 * `label` je ono što stoji NA dugmetu — kratko, jer pet natpisa mora stati u
 * širinu telefona. Puni tekst („2 mjeseca") se ponavljao i lomio, pa je pomjeren
 * u `full`, koji se koristi u rečenici ispod liste.
 */
export const PERIODS: { days: PeriodDays; label: string; full: string }[] = [
  { days: 30,  label: '1m',  full: '30 dana' },
  { days: 60,  label: '2m',  full: '2 mjeseca' },
  { days: 180, label: '6m',  full: '6 mjeseci' },
  { days: 365, label: '1g',  full: 'godinu dana' },
  { days: 0,   label: 'Sve', full: 'sve vrijeme' }
];

export interface LeaderEntry {
  userId: string;
  username: string;
  avatarUrl: string | null;
  /** Najveća kilaža u periodu. `null` = nije radio ovu vježbu u periodu. */
  weight: number | null;
  /** Koliko puta je ta kilaža podignuta — prvi kriterijum za neriješeno. */
  times: number;
  /** Najviše ponavljanja na toj kilaži — drugi kriterijum. */
  reps: number;
  /** Kad je ta kilaža prvi put dostignuta. */
  date: string | null;
  /** 1, 2, 3… — dodjeljuje se samo onima koji imaju rezultat. */
  rank: number | null;
}

export interface WeekMember {
  userId: string;
  username: string;
  avatarUrl: string | null;
  /** Ponedjeljak → nedjelja tekuće sedmice. */
  days: boolean[];
  count: number;
  /** „danas", „juče", „prije 4 dana", „—". */
  lastLabel: string;
}

/** Neko ko je upravo u teretani. */
export interface LiveSession {
  userId: string;
  username: string;
  avatarUrl: string | null;
  /** Minuta od početka treninga. */
  minutes: number;
  /** Koliko je serija dosad upisao. */
  sets: number;
  /** Još bez ijedne serije — u prozoru zagrijavanja (WARMUP_GRACE_MIN). */
  warmingUp: boolean;
}

export interface RecordEvent {
  userId: string;
  username: string;
  avatarUrl: string | null;
  exerciceId: string;
  exerciceName: string;
  weight: number;
  reps: number;
  date: string;
  /** Kilaža koju je oborio — da se vidi koliko je skočio. */
  prevWeight: number;
  dayLabel: string;
}

/** Odgovor servera: umjesto URL-a avatara stiže putanja u Storage bucketu. */
type WithAvatarPath<T> = Omit<T, 'avatarUrl'> & { avatarPath: string | null };

@Injectable({
  providedIn: 'root'
})
export class LeaderboardService {

  constructor(
    private api: ApiService,
    private cache: CacheService,
    private exerciceService: ExerciceService,
    private profileService: ProfileService
  ) {}

  // --- Keš za prvi kadar ekrana „Ekipa" --------------------------------------
  // Sinhroni peek-ovi; prave metode se svejedno zovu poslije i tiho dopune.

  peekTeamWeek(): WeekMember[] | null {
    return this.cache.peek<WeekMember[]>(CACHE_WEEK, TTL_30MIN);
  }

  peekRecords(): RecordEvent[] | null {
    return this.cache.peek<RecordEvent[]>(CACHE_RECORDS, TTL_1H);
  }

  async getExerciceGroups(): Promise<MuscleGroupWithExercices[]> {
    return this.exerciceService.getExercicesGroupedByMuscleGroup();
  }

  /**
   * Rang po vježbi. Svi članovi ekipe, i oni bez rezultata u periodu — kad
   * nas je četvoro, „—" pored svog imena je jasnija poruka nego da te nema.
   * `days === 0` znači „Sve vrijeme".
   */
  async getLeaderboard(exerciceId: string, days: PeriodDays): Promise<LeaderEntry[]> {
    const rows = await this.api.get<WithAvatarPath<LeaderEntry>[]>(
      `/leaderboard/exercices/${exerciceId}`, { days, today: this.todayIso() });
    return rows.map(r => this.withAvatar(r));
  }

  /**
   * Ko je trenirao kog dana ove sedmice. Dan se broji isto kao u kalendaru
   * profila: bar jedna upisana serija, ili izričito završen trening.
   */
  async getTeamWeek(): Promise<WeekMember[]> {
    const rows = await this.api.get<WithAvatarPath<WeekMember>[]>(
      '/leaderboard/week', { today: this.todayIso() });
    const members = rows.map(r => this.withAvatar(r));
    this.cache.put(CACHE_WEEK, members);
    return members;
  }

  /**
   * Ko je trenutno u teretani — otvorena sesija danas sa bar jednom serijom,
   * ili svjež start (prozor zagrijavanja, vidi shared/warmup-grace.ts).
   */
  async getLiveSessions(): Promise<LiveSession[]> {
    const rows = await this.api.get<WithAvatarPath<LiveSession>[]>(
      '/leaderboard/live', { today: this.todayIso() });
    return rows.map(r => this.withAvatar(r));
  }

  /** Svaka kilaža koja je u zadnja tri mjeseca oborila prethodnu, najnovija prva. */
  async getRecords(): Promise<RecordEvent[]> {
    const rows = await this.api.get<WithAvatarPath<RecordEvent>[]>(
      '/leaderboard/records', { today: this.todayIso() });
    const events = rows.map(r => this.withAvatar(r));
    this.cache.put(CACHE_RECORDS, events);
    return events;
  }

  // ---------------------------------------------------------------------------

  /**
   * Putanja avatara → javni URL. Slaže se OVDJE, ne na serveru: adresa
   * Supabase Storage-a zavisi od uređaja (računar ↔ telefon na LAN-u).
   */
  private withAvatar<T>(row: WithAvatarPath<T>): T {
    const { avatarPath, ...rest } = row as any;
    return { ...rest, avatarUrl: avatarPath ? this.profileService.getPublicUrl(avatarPath) : null } as T;
  }

  /**
   * „Danas" se šalje serveru: Lambda radi u UTC-u, a dan treninga je LOKALNI
   * dan telefona. `toISOString()` se ne koristi — uveče vraća sjutrašnji dan.
   */
  private todayIso(): string {
    const d = new Date();
    const m = `${d.getMonth() + 1}`.padStart(2, '0');
    const day = `${d.getDate()}`.padStart(2, '0');
    return `${d.getFullYear()}-${m}-${day}`;
  }
}
