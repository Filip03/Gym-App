// Lambda: PLANOVI — pregled, kreiranje, izmjena, brisanje, follow/activate,
// šifarnici (tipovi planova, tipovi dana) i katalog vježbi za birač u planu.
//
// Logika je prenesena iz Angular `DashboardService`; komentari o tome ZAŠTO
// je nešto urađeno baš tako putovali su zajedno sa kodom.

import type { SupabaseClient } from '@supabase/supabase-js';
import { Router, check, requireString, HttpError } from '../../shared/http';
import { getFullPlan } from '../../shared/plans';

interface DayInput {
  dayNumber: number;
  dayName: string;
  dayTypeId: string | null;   // null = rest day
  exercices: { exerciceId: string; targetSets: number | null; targetReps: number | null; orderNum: number }[];
}

const PLAN_WITH_CREATOR = `*, profiles:created_by ( username, profile_pic_url )`;

const router = new Router()

  // --- Šifarnici i katalog --------------------------------------------------
  // Statične rute PRIJE `/plans/:id/...` — router uzima prvo poklapanje.

  .get('/plans/types', async ({ db }) =>
    check(await db.from('plan_type').select('*').order('name', { ascending: true })))

  .get('/plans/day-types', async ({ db }) =>
    check(await db.from('day_type').select('*').order('name', { ascending: true })))

  .get('/plans/exercices', async ({ db }) =>
    check(await db.from('exercices').select('*').order('name', { ascending: true })))

  // Vježbe filtrirane po day_type preko muscle_group mapiranja.
  .get('/plans/day-types/:id/exercices', async ({ db, params }) => {
    // 1. Sve muscle_group_id mapirane na ovaj day_type
    const mappings = check(await db
      .from('day_type_muscle_group')
      .select('muscle_group_id')
      .eq('day_type_id', params.id)) ?? [];
    if (mappings.length === 0) return [];

    // 2. Sve vježbe povezane sa tim grupama
    const exerciceMappings = check(await db
      .from('exercice_muscle')
      .select('exercice_id')
      .in('muscle_group_id', mappings.map(m => m.muscle_group_id))) ?? [];
    if (exerciceMappings.length === 0) return [];

    // 3. Puni podaci o vježbama
    const exerciceIds = [...new Set(exerciceMappings.map(e => e.exercice_id))];
    return check(await db
      .from('exercices')
      .select('*')
      .in('id', exerciceIds)
      .order('name', { ascending: true }));
  })

  // --- Liste planova --------------------------------------------------------

  .get('/plans', async ({ db, query }) =>
    check(await db
      .from('workout_plan')
      .select(query.withCreator === '1' ? PLAN_WITH_CREATOR : '*')
      .order('created_at', { ascending: false })))

  // Samo planovi koje je dati korisnik kreirao
  .get('/plans/mine', async ({ db, query }) =>
    check(await db
      .from('workout_plan')
      .select(PLAN_WITH_CREATOR)
      .eq('created_by', requireString(query.userId, 'userId'))
      .order('created_at', { ascending: false })))

  .get('/plans/others', async ({ db, query }) =>
    check(await db
      .from('workout_plan')
      .select(PLAN_WITH_CREATOR)
      .neq('created_by', requireString(query.userId, 'userId'))
      // Privatni planovi ne idu u izlog. Ko takav plan VEĆ prati, ne dolazi
      // ovuda — njegov se razrješava direktno preko plan_members → getFullPlan.
      .eq('is_private', false)
      .order('created_at', { ascending: false })))

  // Plan_id koji korisnik trenutno prati (max jedan — unique na profile_id)
  .get('/plans/followed', async ({ db, query }) => {
    const data = check(await db
      .from('plan_members')
      .select('plan_id')
      .eq('profile_id', requireString(query.userId, 'userId'))
      .maybeSingle());
    return { planId: data?.plan_id ?? null };
  })

  // --- Jedan plan -----------------------------------------------------------

  .get('/plans/:id/full', async ({ db, params }) => getFullPlan(db, params.id))

  .post('/plans', async ({ db, body }) =>
    check(await db.from('workout_plan').insert(body).select().single()))

  .patch('/plans/:id', async ({ db, params, body }) => {
    const changes: Record<string, unknown> = {};
    for (const key of ['name', 'description', 'plan_type_id'] as const) {
      if (key in body) changes[key] = body[key];
    }
    return check(await db.from('workout_plan').update(changes).eq('id', params.id).select().single());
  })

  .delete('/plans/:id', async ({ db, params }) => {
    check(await db.from('workout_plan').delete().eq('id', params.id));
  })

  // Cijeli plan sa danima i vježbama u jednom pozivu
  .post('/plans/full', async ({ db, body }) => {
    const plan = body.plan ?? {};
    const days: DayInput[] = body.days ?? [];

    const newPlan = check(await db
      .from('workout_plan')
      .insert({
        name: plan.name,
        description: plan.description,
        plan_type_id: plan.plan_type_id,
        created_by: plan.created_by,
        is_private: plan.is_private ?? false
      })
      .select()
      .single());

    await insertDays(db, newPlan.id, days);
    return newPlan;
  })

  /**
   * Izmjena postojećeg plana — osnovni podaci se ažuriraju, a raspored po
   * danima se u potpunosti zamjenjuje novim.
   *
   * PRVO UPIŠI NOVO, PA OBRIŠI STARO
   *
   * Prekid na pola ostavlja plan sa starim danima, dakle ispravan; nedovršeni
   * novi dani se čiste u `insertDays`. `workout_days` nema unique ograničenje
   * na `(plan_id, day_number)`, pa dva kompleta dana mogu nakratko stajati
   * jedan pored drugog. Prednost Lambde ovdje: cijeli niz upisa se dešava u
   * AWS-u, blizu baze — prekid mobilne veze usred izmjene više ne može
   * ostaviti posao napola, jer telefon šalje samo JEDAN zahtjev.
   */
  .put('/plans/:id/full', async ({ db, params, body }) => {
    const planId = params.id;
    const plan = body.plan ?? {};
    const days: DayInput[] = body.days ?? [];

    check(await db
      .from('workout_plan')
      .update({
        name: plan.name,
        description: plan.description,
        plan_type_id: plan.plan_type_id,
        is_private: plan.is_private ?? false
      })
      .eq('id', planId));

    // Id-jevi STARIH dana se pamte prije upisa novih.
    const existingDays = check(await db.from('workout_days').select('id').eq('plan_id', planId)) ?? [];
    const oldDayIds = existingDays.map(d => d.id);

    // 1) Novi raspored ide u bazu prvi. Ako ovdje pukne, plan i dalje ima stari.
    await insertDays(db, planId, days);

    // 2) Tek sada stari dani odlaze — PO ID-JEVIMA, ne po plan_id.
    if (oldDayIds.length > 0) {
      check(await db.from('day_exercice').delete().in('workout_day_id', oldDayIds));
      check(await db.from('workout_days').delete().in('id', oldDayIds));
    }
  })

  // --- Praćenje i aktivacija ------------------------------------------------

  .get('/plans/:id/following', async ({ db, params, query }) => {
    const data = check(await db
      .from('plan_members')
      .select('id')
      .eq('plan_id', params.id)
      .eq('profile_id', requireString(query.userId, 'userId'))
      .maybeSingle());
    return { following: !!data };
  })

  .post('/plans/:id/follow', async ({ db, params, body }) => {
    check(await db
      .from('plan_members')
      .insert({ plan_id: params.id, profile_id: requireString(body.userId, 'userId') }));
  })

  .delete('/plans/:id/follow', async ({ db, params, query }) => {
    check(await db
      .from('plan_members')
      .delete()
      .eq('plan_id', params.id)
      .eq('profile_id', requireString(query.userId, 'userId')));
  })

  // Aktivira jedan od sopstvenih planova — deaktivira sve ostale kreatorove.
  .post('/plans/:id/activate', async ({ db, params, body }) => {
    check(await db
      .from('workout_plan')
      .update({ active: false })
      .eq('created_by', requireString(body.userId, 'userId')));
    check(await db.from('workout_plan').update({ active: true }).eq('id', params.id));
  })

  .post('/plans/:id/deactivate', async ({ db, params }) => {
    check(await db.from('workout_plan').update({ active: false }).eq('id', params.id));
  });

/**
 * Upisuje dane plana i vraća id-jeve napravljenih redova. Dani su nezavisni,
 * pa idu UPOREDO. Ako ijedan padne, počisti se ono što je stiglo da se upiše
 * i baci se greška — pola upisanog rasporeda je gore od nijednog.
 */
async function insertDays(db: SupabaseClient, planId: string, days: DayInput[]): Promise<string[]> {
  if (!Array.isArray(days)) throw new HttpError(400, 'Polje "days" mora biti niz.');

  const results = await Promise.allSettled(days.map(day => insertDay(db, planId, day)));

  const created = results
    .filter((r): r is PromiseFulfilledResult<string> => r.status === 'fulfilled')
    .map(r => r.value);

  const failed = results.find(r => r.status === 'rejected') as PromiseRejectedResult | undefined;
  if (failed) {
    await deleteDaysById(db, created);
    throw failed.reason;
  }

  return created;
}

/** Jedan dan sa svojim vježbama. Vraća id novog reda u `workout_days`. */
async function insertDay(db: SupabaseClient, planId: string, day: DayInput): Promise<string> {
  const newDay = check(await db
    .from('workout_days')
    .insert({ plan_id: planId, name: day.dayName, day_number: day.dayNumber, day_type: day.dayTypeId })
    .select()
    .single());

  if (!day.exercices || day.exercices.length === 0) return newDay.id as string;

  const { error } = await db.from('day_exercice').insert(day.exercices.map(ex => ({
    workout_day_id: newDay.id,
    exercice_id: ex.exerciceId,
    order_num: ex.orderNum,
    target_sets: ex.targetSets,
    target_reps: ex.targetReps
  })));

  if (error) {
    // Dan bez svojih vježbi ne smije ostati za sobom.
    await deleteDaysById(db, [newDay.id as string]);
    throw error;
  }

  return newDay.id as string;
}

/** Čišćenje nedovršenog upisa. Tiho na grešci — greška upisa je važnija. */
async function deleteDaysById(db: SupabaseClient, dayIds: string[]): Promise<void> {
  if (dayIds.length === 0) return;
  try {
    // `day_exercice` ima FK sa `on delete cascade`, pa vježbe tih dana odu same.
    await db.from('workout_days').delete().in('id', dayIds);
  } catch {
    // Plan je i dalje ispravan sa starim danima.
  }
}

export const handler = router.handler();
export { router };
