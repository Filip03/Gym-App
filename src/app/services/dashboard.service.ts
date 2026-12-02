import { Injectable } from '@angular/core';
import { WorkoutPlan, Exercice, DayTypeMuscleGroup, PlanType, DayType } from '../models/models'
import { ApiService } from './api.service'
import { CacheService, TTL_1H, TTL_7D } from './cache.service'

// Ključevi keša (vidi CacheService). Šifarnici su globalni — isti za sve;
// liste planova su LIČNE (šta je „moje" zavisi od toga ko gleda), pa userId
// mora u ključ: telefon dijele dva korisnika.
const CACHE_PLAN_TYPES = 'dashboard.planTypes.global';
const CACHE_DAY_TYPES = 'dashboard.dayTypes.global';
const cacheMyPlans = (userId: string) => `dashboard.myPlans.${userId}`;
const cacheOtherPlans = (userId: string) => `dashboard.otherPlans.${userId}`;

/**
 * Domen keša RAZRIJEŠENOG aktivnog plana (puni ga `TrainingService.
 * getPlanForUser`). Izvezen odavde jer ga i ovaj servis mora obarati:
 * izmjena/brisanje plana mijenja i ono što se za korisnika razriješi.
 */
export const CACHE_ACTIVE_PLAN = 'training.activePlan';
export const cacheActivePlan = (userId: string) => `${CACHE_ACTIVE_PLAN}.${userId}`;

/** Dan plana kakav šalje ekran za kreiranje/izmjenu plana. */
type PlanDayInput = {
  dayNumber: number;
  dayName: string;
  dayTypeId: string | null; // null = rest day
  exercices: { exerciceId: string; targetSets: number | null; targetReps: number | null; orderNum: number }[];
};

/**
 * Planovi, šifarnici, follow/activate.
 *
 * Upiti su na AWS Lambda (`/plans/...` — backend/src/functions/plans/handler.ts).
 * Ovdje je ostao keš za prvi kadar i njegovo obaranje pri izmjenama.
 */
@Injectable({
  providedIn: 'root'
})
export class DashboardService {

  constructor(private api: ApiService, private cache: CacheService) {}

  // --- Keš za prvi kadar dashboarda ------------------------------------------
  // Sinhroni `peek`-ovi: komponenta crta odmah iz njih, pa ISTE metode ispod
  // svejedno odu na server i tiho zamijene prikaz (stale-while-revalidate).

  peekMyPlans(userId: string): any[] | null {
    return this.cache.peek<any[]>(cacheMyPlans(userId), TTL_1H);
  }

  peekOtherPlans(userId: string): any[] | null {
    return this.cache.peek<any[]>(cacheOtherPlans(userId), TTL_1H);
  }

  peekPlanTypes(): PlanType[] | null {
    return this.cache.peek<PlanType[]>(CACHE_PLAN_TYPES, TTL_7D);
  }

  peekDayTypes(): DayType[] | null {
    return this.cache.peek<DayType[]>(CACHE_DAY_TYPES, TTL_7D);
  }

  /** Sve što je izvedeno iz planova — pri svakoj izmjeni/brisanju plana. */
  private invalidatePlans(): void {
    this.cache.clear('dashboard.myPlans');
    this.cache.clear('dashboard.otherPlans');
    this.cache.clear(CACHE_ACTIVE_PLAN);
  }

  // Svi planovi - i tvoji i od drugih korisnika
  async getAllPlans(): Promise<WorkoutPlan[]> {
    return this.api.get<WorkoutPlan[]>('/plans');
  }

  // Samo planovi koje je trenutni korisnik kreirao
  async getMyPlans(userId: string): Promise<any[]> {
    const data = await this.api.get<any[]>('/plans/mine', { userId });
    this.cache.put(cacheMyPlans(userId), data);
    return data;
  }

  // Tuđi javni planovi (privatni ne idu u izlog — filtrira server)
  async getOtherPlans(userId: string): Promise<any[]> {
    const data = await this.api.get<any[]>('/plans/others', { userId });
    this.cache.put(cacheOtherPlans(userId), data);
    return data;
  }

  // Svi planovi, sa imenom kreatora ugnježdeno (JOIN sa profiles)
  async getAllPlansWithCreator() {
    return this.api.get<any[]>('/plans', { withCreator: 1 });
  }

  async postPlan(plan: {
    name: string;
    description?: string;
    plan_type_id?: string;
    created_by: string;
  }): Promise<WorkoutPlan> {
    return this.api.post<WorkoutPlan>('/plans', plan);
  }

  // NOVO: izmena plana
  async updatePlan(
    planId: string,
    changes: Partial<Pick<WorkoutPlan, 'name' | 'description' | 'plan_type_id'>>
  ): Promise<WorkoutPlan> {
    return this.api.patch<WorkoutPlan>(`/plans/${planId}`, changes);
  }

  // NOVO: brisanje plana
  async deletePlan(planId: string): Promise<void> {
    await this.api.delete(`/plans/${planId}`);

    // Keširane liste i razriješeni aktivni plan više ne odgovaraju bazi.
    this.invalidatePlans();
  }

  async getPlanTypes(): Promise<PlanType[]> {
    const data = await this.api.get<PlanType[]>('/plans/types');
    this.cache.put(CACHE_PLAN_TYPES, data);
    return data;
  }

  // Sve vježbe iz kataloga
  async getAllExercices(): Promise<Exercice[]> {
    return this.api.get<Exercice[]>('/plans/exercices');
  }

  async getDayTypes(): Promise<DayType[]> {
    const data = await this.api.get<DayType[]>('/plans/day-types');
    this.cache.put(CACHE_DAY_TYPES, data);
    return data;
  }

  // Vraća vježbe filtrirane po day_type preko muscle_group mapiranja
  async getExercicesForDayType(dayTypeId: string): Promise<Exercice[]> {
    return this.api.get<Exercice[]>(`/plans/day-types/${dayTypeId}/exercices`);
  }

  // Kreira ceo plan sa danima i vježbama u jednom pozivu
  async createFullPlan(
    plan: { name: string; description: string; plan_type_id: string; created_by: string; is_private?: boolean },
    days: PlanDayInput[]
  ): Promise<WorkoutPlan> {
    const newPlan = await this.api.post<WorkoutPlan>('/plans/full', { plan, days });

    // Nov plan mijenja liste, a možda i razriješeni aktivni plan (prvi svoj).
    this.invalidatePlans();

    return newPlan;
  }

  /**
   * Izmjena postojećeg plana — osnovni podaci se ažuriraju, a raspored po danima
   * se u potpunosti zamjenjuje novim.
   *
   * Redoslijed „prvo upiši novo, pa obriši staro" (da prekid na pola nikad ne
   * ostavi plan bez dana) sada izvršava Lambda — telefon šalje JEDAN zahtjev
   * umjesto do 14 serijskih, pa pucanje mobilne veze usred izmjene više ne
   * može prekinuti niz upisa. Vidi backend/src/functions/plans/handler.ts.
   */
  async updateFullPlan(
    planId: string,
    plan: { name: string; description: string; plan_type_id: string; is_private?: boolean },
    days: PlanDayInput[]
  ): Promise<void> {
    await this.api.put(`/plans/${planId}/full`, { plan, days });

    // Izmijenjen raspored: keširani plan bi na prvom kadru pokazivao stare dane.
    this.invalidatePlans();
  }

  // Da li je korisnik već pridružen tuđem planu
  async isFollowingPlan(planId: string, userId: string): Promise<boolean> {
    const { following } = await this.api.get<{ following: boolean }>(`/plans/${planId}/following`, { userId });
    return following;
  }

  async followPlan(planId: string, userId: string): Promise<void> {
    await this.api.post(`/plans/${planId}/follow`, { userId });

    // Praćeni plan ima prioritet pri razrješavanju — keširani „aktivni" je pao.
    this.cache.clear(cacheActivePlan(userId));
  }

  async unfollowPlan(planId: string, userId: string): Promise<void> {
    await this.api.delete(`/plans/${planId}/follow`, { userId });

    this.cache.clear(cacheActivePlan(userId));
  }

  // Plan_id koji korisnik trenutno prati (max jedan zbog unique constraint-a na profile_id)
  async getFollowedPlanId(userId: string): Promise<string | null> {
    const { planId } = await this.api.get<{ planId: string | null }>('/plans/followed', { userId });
    return planId;
  }

  // Aktivira jedan od sopstvenih planova - deaktivira sve ostale kreatorove planove
  async activatePlan(planId: string, userId: string): Promise<void> {
    await this.api.post(`/plans/${planId}/activate`, { userId });

    // Drugi plan je sada aktivan — razriješeni keš tog korisnika ne važi.
    this.cache.clear(cacheActivePlan(userId));
  }

  async deactivatePlan(planId: string): Promise<void> {
    await this.api.post(`/plans/${planId}/deactivate`);

    // Ovdje se ne zna čiji je plan — obara se cio domen (bezbjedno preširoko).
    this.cache.clear(CACHE_ACTIVE_PLAN);
  }

  async getFullPlan(planId: string) {
    return this.api.get<any>(`/plans/${planId}/full`);
  }
}
