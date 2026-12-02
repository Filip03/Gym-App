import { Injectable } from '@angular/core';
import { ApiService } from './api.service';
import { OfflineQueueService } from './offline-queue.service';
import { cacheActivePlan } from './dashboard.service';
import { CacheService, TTL_24H } from './cache.service';
import { CACHE_GROUPS } from './exercice.service';
import { ExerciceLog, DropsetLog } from '../models/models';

/**
 * Domen keša strukture DANAŠNJE sesije — vježbe dana, redoslijed, ciljevi.
 * NIKAD logovi: upisane serije su izvor istine i uvijek idu preko mreže.
 * Ključ je po korisniku (telefon dijele dva korisnika), a „do kraja dana"
 * važi kroz datum U SAMOM PODATKU — peek odbija sesiju drugog datuma.
 */
const CACHE_SESSION = 'training.session';
const cacheSession = (userId: string) => `${CACHE_SESSION}.${userId}`;

/** Vježba unutar današnjeg treninga, sa svime što ekran treba da prikaže. */
export interface SessionExercice {
  id: string;                       // session_exercices.id
  exerciceId: string;
  name: string;
  picture: string | null;
  orderNum: number;
  targetSets: number | null;
  targetReps: number | null;
  replacedName: string | null;      // naziv vježbe koju je zamijenila
  isExtra: boolean;
  /** Osnovno se radi tjelesnom težinom (zgibovi...) — vidi exercices.is_bodyweight. */
  isBodyweight: boolean;
  /** Prati se svaka ruka odvojeno (L/D) — vidi exercices.is_unilateral. */
  isUnilateral: boolean;
  /** Vježba za noge — L/D opcija tada govori o nogama, ne o rukama. */
  isLegs: boolean;
  /** Opis i mišićne grupe — za info popup (dodir na „Info" u meniju reda). */
  description: string | null;
  groups: string[];
}

export interface WorkoutSession {
  id: string;
  date: string;
  planId: string | null;
  planName: string | null;
  /** Dan plana iz kojeg je sesija presložena — za kvačicu u biraču dana. */
  workoutDayId: string | null;
  dayLabel: string | null;
  dayTypeName: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  /**
   * Bilješka uz TAJ dan treninga.
   *
   * Kolona `note` postoji u `workout_sessions` otkad je tabela napravljena, ali
   * se nigdje nije koristila. Pošto je ključ `UNIQUE (user_id, date)`, bilješka
   * je po danu — jedna po treningu, ne po vježbi.
   */
  note: string | null;
  exercices: SessionExercice[];
}

/** Strana tijela kod jednoručnih vježbi. null = obje ruke zajedno. */
export type Side = 'L' | 'D' | null;

/** Dropset odrađen uz seriju prethodnog treninga. */
export interface EchoDropset {
  reps: number;
  weight: number;
}

/** Rezultat jedne serije iz prethodnog treninga — "duh" u polju za unos. */
export interface EchoSet {
  setNumber: number;
  reps: number;
  weight: number;
  side: Side;
  /** Dropsetovi te serije prošli put, redom kojim su rađeni. */
  dropsets: EchoDropset[];
}

// Granice upita (ECHO_ROW_LIMIT, BEST_ROW_LIMIT) i sami upiti sada žive u
// Lambdi: backend/src/functions/training/handler.ts.

export interface Echo {
  date: string;
  sets: EchoSet[];
}


/**
 * Današnji trening, upis serija, echo, pragovi rekorda.
 *
 * Upiti nad bazom su na AWS Lambda (`/training/...` — vidi
 * backend/src/functions/training/handler.ts). U browseru je ostalo ono što
 * pripada UREĐAJU: keš za prvi kadar i offline red čekanja serija.
 */
@Injectable({
  providedIn: 'root'
})
export class TrainingService {

  constructor(
    private api: ApiService,
    private queue: OfflineQueueService,
    private cache: CacheService
  ) {
    // Red čekanja ne poznaje backend — ovdje mu se kaže kako se upis stvarno
    // šalje. Registruje se i pri pokretanju aplikacije, pa se zaostali upisi iz
    // prethodne sesije pošalju čim ima mreže, i bez otvaranja ekrana treninga.
    this.queue.registerSender(entry => this.insertLog({
      userId: entry.userId,
      sessionId: entry.sessionId,
      exerciceId: entry.exerciceId,
      planId: entry.planId,
      date: entry.date,
      setNumber: entry.setNumber,
      reps: entry.reps,
      weight: entry.weight,
      side: entry.side ?? null
    }));
  }

  // -------------------------------------------------------------------------
  // Plan
  // -------------------------------------------------------------------------

  /**
   * Razriješeni aktivni plan iz keša, SINHRONO — za prvi kadar trake „šta je
   * danas na redu" na dashboardu. `getPlanForUser` se svejedno zove poslije,
   * pa svjež plan tiho ispravi prikaz. Obara se pri izmjeni/brisanju plana i
   * pri follow/activate (vidi DashboardService).
   */
  peekPlanForUser(userId: string): any | null {
    return this.cache.peek<any>(cacheActivePlan(userId), TTL_24H);
  }

  // Praćen tuđi plan ima prioritet; inače sopstveni (jedini ili aktivni).
  // Pravilo razrješavanja je na serveru — backend/src/shared/plans.ts.
  async getPlanForUser(userId: string) {
    const { plan } = await this.api.get<{ plan: any }>('/training/plan', { userId });
    // I `null` je odgovor, ali se ne kešira: prazan keš i „nema plana" izgledaju
    // isto pri peek-u, a plan bez ijednog dana je rijedak i jeftin za dovući.
    if (plan) this.cache.put(cacheActivePlan(userId), plan);
    return plan;
  }

  // -------------------------------------------------------------------------
  // Sesija
  // -------------------------------------------------------------------------

  /**
   * Vraća današnji trening. Ako ga nema, pravi ga tako što PREPISUJE vježbe iz
   * plana za taj dan. Od tog trenutka izmjene idu u sesiju, ne u plan — zato se
   * vježba može zamijeniti samo za danas.
   *
   * PLAN SE DOVLAČI LIJENO: treći parametar je FUNKCIJA koja ga dovuče, i zove
   * se samo kad sesije još nema — dakle jednom po danu, pri prvom ulasku.
   * `null` znači „ne pravi sesiju ako je nema".
   *
   * Server dobija samo id plana i sam iz baze pročita dan koji odgovara
   * datumu — klijent ne šalje vježbe koje treba prepisati.
   */
  async getOrCreateSession(
    userId: string,
    date: string,
    loadPlan: (() => Promise<any>) | null
  ): Promise<WorkoutSession | null> {
    const existing = await this.findSession(userId, date);
    if (existing) return existing;

    const plan = loadPlan ? await loadPlan() : null;
    if (!plan) return null;

    const { session } = await this.api.post<{ session: WorkoutSession | null }>(
      '/training/sessions',
      { userId, date, planId: plan.id }
    );
    return this.remember(userId, date, session);
  }

  /**
   * Presloži DANAŠNJU, još neodrađenu sesiju iz DRUGOG dana plana.
   *
   * Život prekida plan (bolest, pauza) i propušteni dan ne smije biti
   * izgubljen — korisnik danas bira KOJI dan plana radi. Radi se na sesiji, ne
   * na planu. `day = null` znači dan odmora. Dozvoljeno SAMO dok nema nijedne
   * upisane serije (server to provjerava i vraća 409).
   */
  async changeSessionDay(
    userId: string,
    session: WorkoutSession,
    plan: any,
    day: any | null
  ): Promise<WorkoutSession | null> {
    const { session: fresh } = await this.api.post<{ session: WorkoutSession | null }>(
      `/training/sessions/${session.id}/day`,
      { userId, date: session.date, planId: plan.id, dayId: day?.id ?? null }
    );
    // Keš sesije se osvježi — prvi kadar ostaje istinit.
    return this.remember(userId, session.date, fresh);
  }

  /**
   * Sesija za DATI datum, bez pravljenja — za istoriju treninga. Sesija je
   * SNIMAK dana, pa kasnija promjena plana ne mijenja ono što je odrađeno.
   */
  async getSessionByDate(userId: string, date: string): Promise<WorkoutSession | null> {
    return this.findSession(userId, date);
  }

  /**
   * Struktura DANAŠNJE sesije iz keša, SINHRONO — za prvi kadar ekrana
   * treninga. Sesija drugog datuma se odbija — keš „do kraja dana" ističe
   * sam, promjenom datuma.
   */
  peekTodaySession(userId: string, date: string): WorkoutSession | null {
    const cached = this.cache.peek<WorkoutSession>(cacheSession(userId), TTL_24H);
    return cached && cached.date === date ? cached : null;
  }

  private async findSession(userId: string, date: string): Promise<WorkoutSession | null> {
    const { session } = await this.api.get<{ session: WorkoutSession | null }>(
      '/training/sessions',
      { userId, date }
    );
    return this.remember(userId, date, session);
  }

  /**
   * Kešira se SAMO današnja — pregled istorije ne smije pregaziti strukturu
   * dana koji se upravo trenira.
   */
  private remember(userId: string, date: string, session: WorkoutSession | null): WorkoutSession | null {
    if (session && date === this.todayIso()) {
      this.cache.put(cacheSession(userId), session);
    }
    return session;
  }

  /** Lokalni datum kao `YYYY-MM-DD` — `toISOString()` uveče pređe u sjutra. */
  private todayIso(): string {
    const now = new Date();
    const m = `${now.getMonth() + 1}`.padStart(2, '0');
    const d = `${now.getDate()}`.padStart(2, '0');
    return `${now.getFullYear()}-${m}-${d}`;
  }

  // -------------------------------------------------------------------------
  // Izmjene sesije — ništa od ovoga ne dira plan
  // -------------------------------------------------------------------------

  /** Zamjena vježbe samo za ovaj trening. Pamti šta je plan predviđao. */
  async replaceExercice(
    sessionExerciceId: string,
    newExerciceId: string,
    originalExerciceId: string
  ): Promise<void> {
    await this.api.post(`/training/session-exercices/${sessionExerciceId}/replace`,
      { newExerciceId, originalExerciceId });
    this.cache.clear(CACHE_SESSION);   // struktura dana se promijenila
  }

  async addExercice(sessionId: string, exerciceId: string, orderNum: number): Promise<void> {
    await this.api.post(`/training/sessions/${sessionId}/exercices`, { exerciceId, orderNum });
    this.cache.clear(CACHE_SESSION);   // struktura dana se promijenila
  }

  async removeExercice(sessionExerciceId: string): Promise<void> {
    await this.api.delete(`/training/session-exercices/${sessionExerciceId}`);
    this.cache.clear(CACHE_SESSION);   // struktura dana se promijenila
  }

  /**
   * Vraća redoslijed vježbi u sesiji na onaj iz plana. Zamijenjene i ručno
   * dodane vježbe idu na kraj umjesto da se izgube.
   */
  async resetOrderToPlan(sessionId: string, planDayExercices: any[]): Promise<void> {
    await this.api.post(`/training/sessions/${sessionId}/order/reset`, {
      planDayExercices: planDayExercices.map(de => ({ exercice_id: de.exercice_id, order_num: de.order_num }))
    });
    this.cache.clear(CACHE_SESSION);
  }

  /**
   * Novi redoslijed vježbi u sesiji. Plan ostaje netaknut.
   *
   * Ranije N odlazaka na server jedan za drugim (po jedan za svaku vježbu);
   * sada jedan zahtjev, a Lambda upiše sve uporedo, blizu baze.
   */
  async setOrder(entries: { id: string; orderNum: number }[]): Promise<void> {
    if (entries.length === 0) return;
    await this.api.put('/training/session-exercices/order', { entries });
    this.cache.clear(CACHE_SESSION);
  }

  /** Serije/ponavljanja za OVAJ trening. Plan ostaje netaknut. */
  async updateTargets(
    sessionExerciceId: string,
    targetSets: number | null,
    targetReps: number | null
  ): Promise<void> {
    await this.api.patch(`/training/session-exercices/${sessionExerciceId}`, { targetSets, targetReps });
    this.cache.clear(CACHE_SESSION);   // ciljevi su dio keširane strukture
  }

  /** Upis bilješke uz trening. Prazan tekst briše bilješku. */
  async saveNote(sessionId: string, note: string): Promise<void> {
    await this.api.put(`/training/sessions/${sessionId}/note`, { note });
    this.cache.clear(CACHE_SESSION);   // bilješka je dio keširane strukture
  }

  async finishSession(sessionId: string): Promise<void> {
    await this.api.post(`/training/sessions/${sessionId}/finish`);
    // `finishedAt` bira raspored prvog kadra (živ trening ↔ istorija).
    this.cache.clear(CACHE_SESSION);
  }

  /**
   * Ponovno otvaranje završenog treninga. Namjerno NIJE zaključavanje:
   * oznaka „gotovo" je izjava namjere, ne brava.
   */
  async reopenSession(sessionId: string): Promise<void> {
    await this.api.post(`/training/sessions/${sessionId}/reopen`);
    this.cache.clear(CACHE_SESSION);   // isto kao finishSession, drugi smjer
  }

  /**
   * Vraća sat treninga na sada — pošten `started_at`. Sesija nastaje već pri
   * PRVOM otvaranju ekrana; kad trening stvarno počne, sat se resetuje.
   */
  async restartSessionClock(sessionId: string): Promise<void> {
    await this.api.post(`/training/sessions/${sessionId}/restart-clock`);
  }

  /** Početak i kraj današnje sesije — za dugme „Započni trening" na dashboardu. */
  async getSessionTimes(
    userId: string,
    date: string
  ): Promise<{ startedAt: string | null; finishedAt: string | null }> {
    return this.api.get('/training/sessions/times', { userId, date });
  }

  // -------------------------------------------------------------------------
  // Upisi
  // -------------------------------------------------------------------------

  async getSessionLogs(sessionId: string): Promise<ExerciceLog[]> {
    return this.api.get<ExerciceLog[]>(`/training/sessions/${sessionId}/logs`);
  }

  /**
   * Pali/gasi praćenje po stranama (L/D) za vježbu — na nivou VJEŽBE, ne
   * treninga, jer je katalog vježbi zajednički.
   */
  async setUnilateral(exerciceId: string, value: boolean): Promise<void> {
    await this.api.patch(`/training/exercices/${exerciceId}/flags`, { isUnilateral: value });

    // Flag živi u katalogu, a prepisuje se i u keširanu strukturu sesije.
    this.cache.clear(CACHE_SESSION);
    this.cache.clear(CACHE_GROUPS);
  }

  /** Pali/gasi tjelesnu težinu kao osnovu vježbe. Isto pravilo kao gore. */
  async setBodyweight(exerciceId: string, value: boolean): Promise<void> {
    await this.api.patch(`/training/exercices/${exerciceId}/flags`, { isBodyweight: value });

    this.cache.clear(CACHE_SESSION);
    this.cache.clear(CACHE_GROUPS);
  }

  async logSet(entry: {
    userId: string;
    sessionId: string;
    exerciceId: string;
    planId: string | null;
    date: string;
    setNumber: number;
    reps: number;
    weight: number;
    side?: Side;
  }): Promise<ExerciceLog> {
    return this.insertLog(entry);
  }

  private async insertLog(entry: {
    userId: string;
    sessionId: string;
    exerciceId: string;
    planId: string | null;
    date: string;
    setNumber: number;
    reps: number;
    weight: number;
    side?: Side;
  }): Promise<ExerciceLog> {
    return this.api.post<ExerciceLog>('/training/logs', { ...entry, side: entry.side ?? null });
  }

  async updateLog(logId: string, reps: number, weight: number): Promise<ExerciceLog> {
    return this.api.patch<ExerciceLog>(`/training/logs/${logId}`, { reps, weight });
  }

  // -------------------------------------------------------------------------
  // Dropset — vezan za jednu working seriju, van exercice_logs (vidi
  // 20260727000000_dropset_logs.sql).
  // -------------------------------------------------------------------------

  /** Svi dropsetovi za sesiju, grupisani po working seriji kojoj pripadaju. */
  async getSessionDropsets(sessionId: string): Promise<Map<string, DropsetLog[]>> {
    const byLog = await this.api.get<Record<string, DropsetLog[]>>(`/training/sessions/${sessionId}/dropsets`);
    return new Map(Object.entries(byLog ?? {}));
  }

  async logDropset(entry: {
    exerciceLogId: string;
    orderNum: number;
    reps: number;
    weight: number;
  }): Promise<DropsetLog> {
    return this.api.post<DropsetLog>('/training/dropsets', entry);
  }

  async updateDropset(id: string, reps: number, weight: number): Promise<DropsetLog> {
    return this.api.patch<DropsetLog>(`/training/dropsets/${id}`, { reps, weight });
  }

  async deleteDropset(id: string): Promise<void> {
    await this.api.delete(`/training/dropsets/${id}`);
  }

  /** Brisanje pogrešno upisane serije. Preostale se prenumerišu na frontu. */
  async deleteLog(logId: string): Promise<void> {
    await this.api.delete(`/training/logs/${logId}`);
  }

  async renumberSet(logId: string, setNumber: number): Promise<void> {
    await this.api.put(`/training/logs/${logId}/set-number`, { setNumber });
  }

  // -------------------------------------------------------------------------
  // Echo — prethodni trening
  // -------------------------------------------------------------------------

  /**
   * Za svaku vježbu rezultati iz POSLJEDNJEG treninga na kojem je rađena,
   * bez obzira na plan i dan u sedmici. Jedan zahtjev za sve vježbe dana;
   * upite po vježbi (sa granicom) Lambda pušta uporedo.
   */
  async getEcho(
    userId: string,
    exerciceIds: string[],
    beforeDate: string
  ): Promise<Map<string, Echo>> {
    if (exerciceIds.length === 0) return new Map();
    const byExercice = await this.api.get<Record<string, Echo>>('/training/echo',
      { userId, ids: exerciceIds, before: beforeDate });
    return new Map(Object.entries(byExercice ?? {}));
  }

  /**
   * Najveća kilaža za datu vježbu PRIJE zadatog datuma. Današnji trening je
   * isključen — inače bi prva serija odmah postala „rekord" sama sebi.
   */
  async getPersonalBests(
    userId: string,
    exerciceIds: string[],
    beforeDate: string
  ): Promise<Map<string, number>> {
    return this.bests(userId, exerciceIds, beforeDate, 'weight');
  }

  /**
   * Najviše ponavljanja odrađenih BEZ tega (weight = 0), prije zadatog datuma
   * — prag rekorda za čiste bodyweight vježbe.
   */
  async getBodyweightBests(
    userId: string,
    exerciceIds: string[],
    beforeDate: string
  ): Promise<Map<string, number>> {
    return this.bests(userId, exerciceIds, beforeDate, 'bodyweight');
  }

  private async bests(
    userId: string,
    exerciceIds: string[],
    beforeDate: string,
    kind: 'weight' | 'bodyweight'
  ): Promise<Map<string, number>> {
    if (exerciceIds.length === 0) return new Map();
    const best = await this.api.get<Record<string, number>>('/training/bests',
      { userId, ids: exerciceIds, before: beforeDate, kind });
    return new Map(Object.entries(best ?? {}));
  }

  // -------------------------------------------------------------------------
  // Zamjena: ponuda vježbi
  // -------------------------------------------------------------------------

  /**
   * Vježbe koje dijele bar jednu mišićnu grupu sa BILO KOJOM iz datog skupa —
   * podrazumijevana ponuda pri dodavanju vježbe.
   */
  async getRelatedToAll(exerciceIds: string[]): Promise<Set<string>> {
    if (exerciceIds.length === 0) return new Set();
    const ids = await this.api.get<string[]>('/training/related', { ids: exerciceIds });
    return new Set(ids ?? []);
  }

  /** Cijeli katalog — za dodavanje vježbe koje nema u planu za taj dan. */
  async getAllExercices(): Promise<{ id: string; name: string; picture: string | null }[]> {
    return this.api.get('/training/exercices');
  }

  /** Smislene zamjene: vježbe iz istih mišićnih grupa (ili cio katalog). */
  async getAlternatives(exerciceId: string): Promise<{ id: string; name: string; picture: string | null }[]> {
    return this.api.get(`/training/exercices/${exerciceId}/alternatives`);
  }
}
