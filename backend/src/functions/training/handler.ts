// Lambda: TRENING — današnja sesija, upis serija i dropsetova, „echo"
// prethodnog treninga, pragovi ličnih rekorda, zamjena vježbi.
//
// Logika je prenesena iz Angular `TrainingService`. U browseru je ostalo samo
// ono što pripada uređaju: keš za prvi kadar i offline red čekanja serija.

import type { SupabaseClient } from '@supabase/supabase-js';
import { Router, check, requireString, requireDate, requireNumber, listParam, HttpError } from '../../shared/http';
import { resolvePlanForUser, getFullPlan } from '../../shared/plans';
import { dayNameFor } from '../../shared/dates';

/**
 * Koliko REDOVA najviše povući po vježbi kad se traži prethodni trening.
 * Redova, ne serija: kod jednoručne vježbe jedna serija su DVA reda (L i D).
 * 40 pokriva i jednoručni dan od dvadeset serija.
 */
const ECHO_ROW_LIMIT = 40;

/**
 * Krov za upite koji traže NAJBOLJI rezultat. Redovi stižu poređani od
 * najtežeg, pa bi odsijecanje pogodilo samo najslabije — one koji rekord
 * ionako nikad ne bi dobili.
 */
const BEST_ROW_LIMIT = 5000;

const SESSION_SELECT = `
  id, date, plan_id, workout_day_id, day_label, day_type_name, started_at, finished_at, note,
  workout_plan:plan_id ( name ),
  session_exercices (
    id, exercice_id, order_num, target_sets, target_reps, is_extra,
    exercices:exercice_id ( name, picture, description, is_bodyweight, is_unilateral,
      exercice_muscle ( muscle_group:muscle_group_id ( name ) ) ),
    replaced:replaced_exercice_id ( name )
  )
`;

const router = new Router()

  // --- Plan -----------------------------------------------------------------

  .get('/training/plan', async ({ db, query }) =>
    // `null` je ispravan odgovor („nema plana"), pa se šalje kao { plan: null }.
    ({ plan: await resolvePlanForUser(db, requireString(query.userId, 'userId')) }))

  // --- Sesija ---------------------------------------------------------------

  .get('/training/sessions', async ({ db, query }) =>
    ({ session: await findSession(db, requireString(query.userId, 'userId'), requireDate(query.date, 'date')) }))

  /**
   * Pravi sesiju za dan tako što PREPISUJE vježbe iz plana. Od tog trenutka
   * izmjene idu u sesiju, ne u plan — zato se vježba može zamijeniti samo za
   * danas. Plan se ovdje čita iz baze po id-ju; klijent šalje samo koji.
   */
  .post('/training/sessions', async ({ db, body }) => {
    const userId = requireString(body.userId, 'userId');
    const date = requireDate(body.date, 'date');
    const plan = await getFullPlan(db, requireString(body.planId, 'planId'));

    const dayName = dayNameFor(date);
    const day = (plan.workout_days ?? []).find((d: any) => d.name === dayName) ?? null;

    const { data: session, error } = await db
      .from('workout_sessions')
      .insert({
        user_id: userId,
        plan_id: plan.id,
        workout_day_id: day?.id ?? null,
        date,
        day_label: dayName,
        day_type_name: day?.day_type?.name ?? null
      })
      .select('id')
      .single();

    if (error) {
      // Dvostruki klik ili drugi uređaj: unique (user_id, date) je uhvatio
      // duplikat — sesija ipak postoji, samo je nije napravio ovaj poziv.
      if (error.code === '23505') {
        const raced = await findSession(db, userId, date);
        if (raced) return { session: raced };
      }
      throw error;
    }

    // Redoslijed uvijek dolazi IZ PLANA.
    await copyDayExercices(db, session.id, day);

    return { session: await findSession(db, userId, date) };
  })

  /**
   * Presloži DANAŠNJU, još neodrađenu sesiju iz DRUGOG dana plana.
   * `dayId = null` znači dan odmora: sesija ostaje, vježbe se isprazne.
   * Dozvoljeno SAMO dok nema nijedne upisane serije.
   */
  .post('/training/sessions/:id/day', async ({ db, params, body }) => {
    const sessionId = params.id;
    const userId = requireString(body.userId, 'userId');
    const date = requireDate(body.date, 'date');
    const planId = requireString(body.planId, 'planId');
    const dayId: string | null = body.dayId ?? null;

    const anyLog = check(await db
      .from('exercice_logs')
      .select('id')
      .eq('session_id', sessionId)
      .limit(1)
      .maybeSingle());
    if (anyLog) throw new HttpError(409, 'Trening je već počeo — dan se više ne mijenja.');

    // Dan se čita iz baze (a ne prima od klijenta) i mora pripadati planu.
    let day: any = null;
    if (dayId) {
      day = check(await db
        .from('workout_days')
        .select('id, plan_id, day_type:day_type ( name ), day_exercice ( exercice_id, order_num, target_sets, target_reps )')
        .eq('id', dayId)
        .single());
      if (day.plan_id !== planId) throw new HttpError(400, 'Izabrani dan ne pripada tom planu.');
    }

    check(await db
      .from('workout_sessions')
      .update({ plan_id: planId, workout_day_id: day?.id ?? null, day_type_name: day?.day_type?.name ?? null })
      .eq('id', sessionId));

    // Stare vježbe odlaze u komadu (preslaganje je svjestan novi početak dana).
    check(await db.from('session_exercices').delete().eq('session_id', sessionId));
    await copyDayExercices(db, sessionId, day);

    return { session: await findSession(db, userId, date) };
  })

  // Početak i kraj sesije — za dugme „Započni trening" na dashboardu.
  .get('/training/sessions/times', async ({ db, query }) => {
    const data = check(await db
      .from('workout_sessions')
      .select('started_at, finished_at')
      .eq('user_id', requireString(query.userId, 'userId'))
      .eq('date', requireDate(query.date, 'date'))
      .maybeSingle());
    return { startedAt: data?.started_at ?? null, finishedAt: data?.finished_at ?? null };
  })

  // Bilješka uz trening. Prazan tekst briše bilješku.
  .put('/training/sessions/:id/note', async ({ db, params, body }) => {
    const trimmed = String(body.note ?? '').trim();
    check(await db.from('workout_sessions').update({ note: trimmed || null }).eq('id', params.id));
  })

  .post('/training/sessions/:id/finish', async ({ db, params }) => {
    check(await db.from('workout_sessions').update({ finished_at: new Date().toISOString() }).eq('id', params.id));
  })

  // Ponovno otvaranje — oznaka „gotovo" je izjava namjere, ne brava.
  .post('/training/sessions/:id/reopen', async ({ db, params }) => {
    check(await db.from('workout_sessions').update({ finished_at: null }).eq('id', params.id));
  })

  // Vraća sat treninga na sada — pošten `started_at` kad trening stvarno počne.
  .post('/training/sessions/:id/restart-clock', async ({ db, params }) => {
    check(await db.from('workout_sessions').update({ started_at: new Date().toISOString() }).eq('id', params.id));
  })

  // --- Izmjene sesije — ništa od ovoga ne dira plan --------------------------

  .post('/training/sessions/:id/exercices', async ({ db, params, body }) => {
    check(await db.from('session_exercices').insert({
      session_id: params.id,
      exercice_id: requireString(body.exerciceId, 'exerciceId'),
      order_num: requireNumber(body.orderNum, 'orderNum'),
      is_extra: true
    }));
  })

  // Zamjena vježbe samo za ovaj trening. Pamti šta je plan predviđao.
  .post('/training/session-exercices/:id/replace', async ({ db, params, body }) => {
    check(await db
      .from('session_exercices')
      .update({
        exercice_id: requireString(body.newExerciceId, 'newExerciceId'),
        replaced_exercice_id: requireString(body.originalExerciceId, 'originalExerciceId')
      })
      .eq('id', params.id));
  })

  // Serije/ponavljanja za OVAJ trening.
  .patch('/training/session-exercices/:id', async ({ db, params, body }) => {
    check(await db
      .from('session_exercices')
      .update({ target_sets: body.targetSets ?? null, target_reps: body.targetReps ?? null })
      .eq('id', params.id));
  })

  .delete('/training/session-exercices/:id', async ({ db, params }) => {
    check(await db.from('session_exercices').delete().eq('id', params.id));
  })

  // Novi redoslijed vježbi u sesiji.
  .put('/training/session-exercices/order', async ({ db, body }) => {
    await setOrder(db, body.entries ?? []);
  })

  /**
   * Vraća redoslijed na onaj iz plana. Zamijenjene i ručno dodane vježbe nemaju
   * mjesto u planu, pa idu na kraj umjesto da se izgube.
   */
  .post('/training/sessions/:id/order/reset', async ({ db, params, body }) => {
    const rank = new Map<string, number>();
    [...(body.planDayExercices ?? [])]
      .sort((a: any, b: any) => (a.order_num ?? 0) - (b.order_num ?? 0))
      .forEach((de: any, i: number) => rank.set(de.exercice_id, i));

    const data = check(await db
      .from('session_exercices')
      .select('id, exercice_id, order_num')
      .eq('session_id', params.id)) ?? [];

    const sorted = [...data].sort((a: any, b: any) => {
      const ra = rank.get(a.exercice_id);
      const rb = rank.get(b.exercice_id);
      if (ra == null && rb == null) return (a.order_num ?? 0) - (b.order_num ?? 0);
      if (ra == null) return 1;
      if (rb == null) return -1;
      return ra - rb;
    });

    await setOrder(db, sorted.map((r: any, i) => ({ id: r.id, orderNum: i + 1 })));
  })

  // --- Upisi serija ---------------------------------------------------------

  .get('/training/sessions/:id/logs', async ({ db, params }) =>
    check(await db
      .from('exercice_logs')
      .select('*')
      .eq('session_id', params.id)
      .order('set_number', { ascending: true })))

  .post('/training/logs', async ({ db, body }) =>
    check(await db
      .from('exercice_logs')
      .insert({
        user_id: requireString(body.userId, 'userId'),
        session_id: requireString(body.sessionId, 'sessionId'),
        exercice_id: requireString(body.exerciceId, 'exerciceId'),
        plan_id: body.planId ?? null,
        date: requireDate(body.date, 'date'),
        set_number: requireNumber(body.setNumber, 'setNumber'),
        reps: requireNumber(body.reps, 'reps'),
        weight: requireNumber(body.weight, 'weight'),
        side: body.side ?? null
      })
      .select()
      .single()))

  .patch('/training/logs/:id', async ({ db, params, body }) =>
    check(await db
      .from('exercice_logs')
      .update({ reps: requireNumber(body.reps, 'reps'), weight: requireNumber(body.weight, 'weight') })
      .eq('id', params.id)
      .select()
      .single()))

  // Brisanje pogrešno upisane serije. Preostale se prenumerišu (vidi ispod).
  .delete('/training/logs/:id', async ({ db, params }) => {
    check(await db.from('exercice_logs').delete().eq('id', params.id));
  })

  .put('/training/logs/:id/set-number', async ({ db, params, body }) => {
    check(await db
      .from('exercice_logs')
      .update({ set_number: requireNumber(body.setNumber, 'setNumber') })
      .eq('id', params.id));
  })

  // --- Dropset — vezan za jednu working seriju ------------------------------

  // Svi dropsetovi sesije, grupisani po working seriji: { [logId]: Dropset[] }
  .get('/training/sessions/:id/dropsets', async ({ db, params }) => {
    const data = check(await db
      .from('dropset_logs')
      .select('id, exercice_log_id, order_num, reps, weight, exercice_logs!inner(session_id)')
      .eq('exercice_logs.session_id', params.id)
      .order('order_num', { ascending: true })) ?? [];

    const result: Record<string, any[]> = {};
    for (const row of data as any[]) {
      (result[row.exercice_log_id] ??= []).push({
        id: row.id,
        exercice_log_id: row.exercice_log_id,
        order_num: row.order_num,
        reps: row.reps,
        weight: row.weight
      });
    }
    return result;
  })

  .post('/training/dropsets', async ({ db, body }) =>
    check(await db
      .from('dropset_logs')
      .insert({
        exercice_log_id: requireString(body.exerciceLogId, 'exerciceLogId'),
        order_num: requireNumber(body.orderNum, 'orderNum'),
        reps: requireNumber(body.reps, 'reps'),
        weight: requireNumber(body.weight, 'weight')
      })
      .select()
      .single()))

  .patch('/training/dropsets/:id', async ({ db, params, body }) =>
    check(await db
      .from('dropset_logs')
      .update({ reps: requireNumber(body.reps, 'reps'), weight: requireNumber(body.weight, 'weight') })
      .eq('id', params.id)
      .select()
      .single()))

  .delete('/training/dropsets/:id', async ({ db, params }) => {
    check(await db.from('dropset_logs').delete().eq('id', params.id));
  })

  // --- Echo i rekordi -------------------------------------------------------

  /**
   * Za svaku vježbu rezultati iz POSLJEDNJEG treninga na kojem je rađena,
   * bez obzira na plan i dan u sedmici. Odgovor: { [exerciceId]: Echo }.
   *
   * Upit PO VJEŽBI sa granicom (umjesto jednog upita za cijelu istoriju): po
   * vježbi se traži najviše ECHO_ROW_LIMIT redova, redoslijedom koji indeks
   * `(user_id, exercice_id, date desc)` već pokriva. Upiti idu uporedo — i to
   * sada iz AWS-a, blizu baze, a telefon dobija samo gotov rezultat.
   */
  .get('/training/echo', async ({ db, query }) => {
    const userId = requireString(query.userId, 'userId');
    const before = requireDate(query.before, 'before');
    const exerciceIds = listParam(query.ids);

    const result: Record<string, { date: string; sets: any[] }> = {};
    if (exerciceIds.length === 0) return result;

    const byLogId = new Map<string, any>();

    const perExercice = await Promise.all(exerciceIds.map(async id => check(await db
      .from('exercice_logs')
      .select('id, exercice_id, date, set_number, reps, weight, side')
      .eq('user_id', userId)
      .eq('exercice_id', id)
      .lt('date', before)
      .order('date', { ascending: false })
      .order('set_number', { ascending: true })
      .limit(ECHO_ROW_LIMIT)) ?? []));

    for (const rows of perExercice as any[][]) {
      if (rows.length === 0) continue;

      // Redovi su poređani od najnovijeg datuma, pa je prvi red taj trening.
      const date = rows[0].date;
      const sets: any[] = [];

      for (const row of rows) {
        if (row.date !== date) break;   // stigli smo do starijeg treninga
        const set = { setNumber: row.set_number, reps: row.reps, weight: row.weight, side: row.side ?? null, dropsets: [] as any[] };
        sets.push(set);
        byLogId.set(row.id, set);
      }

      result[rows[0].exercice_id] = { date, sets };
    }

    // Dropsetovi samo za zadržane serije — zasebnim upitom.
    const ids = [...byLogId.keys()];
    if (ids.length > 0) {
      const drops = check(await db
        .from('dropset_logs')
        .select('exercice_log_id, order_num, reps, weight')
        .in('exercice_log_id', ids)
        .order('order_num', { ascending: true })) ?? [];

      for (const row of drops as any[]) {
        byLogId.get(row.exercice_log_id)?.dropsets.push({ reps: row.reps, weight: row.weight });
      }
    }

    return result;
  })

  /**
   * Pragovi ličnih rekorda PRIJE zadatog datuma: { [exerciceId]: broj }.
   *
   *   kind=weight      — najveća kilaža
   *   kind=bodyweight  — najviše ponavljanja BEZ tega (weight = 0)
   *
   * Današnji trening je namjerno isključen — inače bi prva serija odmah
   * postala „rekord" sama sebi.
   */
  .get('/training/bests', async ({ db, query }) => {
    const userId = requireString(query.userId, 'userId');
    const before = requireDate(query.before, 'before');
    const exerciceIds = listParam(query.ids);
    const bodyweight = query.kind === 'bodyweight';
    const column = bodyweight ? 'reps' : 'weight';

    const best: Record<string, number> = {};
    if (exerciceIds.length === 0) return best;

    let q = db
      .from('exercice_logs')
      .select(`exercice_id, ${column}`)
      .eq('user_id', userId)
      .in('exercice_id', exerciceIds)
      .lt('date', before);

    if (bodyweight) q = q.eq('weight', 0);

    const data = check(await q.order(column, { ascending: false }).limit(BEST_ROW_LIMIT)) ?? [];

    for (const row of data as any[]) {
      if (!(row.exercice_id in best)) best[row.exercice_id] = row[column];
    }
    return best;
  })

  // --- Katalog i zamjene ----------------------------------------------------

  /**
   * Flagovi na nivou VJEŽBE, ne treninga (katalog je zajednički):
   * `isUnilateral` — praćenje po stranama (L/D), `isBodyweight` — osnova je
   * tjelesna težina.
   */
  .patch('/training/exercices/:id/flags', async ({ db, params, body }) => {
    const changes: Record<string, boolean> = {};
    if (typeof body.isUnilateral === 'boolean') changes['is_unilateral'] = body.isUnilateral;
    if (typeof body.isBodyweight === 'boolean') changes['is_bodyweight'] = body.isBodyweight;
    if (Object.keys(changes).length === 0) throw new HttpError(400, 'Nema izmjena.');

    check(await db.from('exercices').update(changes).eq('id', params.id));
  })

  // Cijeli katalog — za dodavanje vježbe koje nema u planu za taj dan.
  .get('/training/exercices', async ({ db }) => {
    const data = check(await db.from('exercices').select('id, name, picture').order('name', { ascending: true })) ?? [];
    return (data as any[]).map(e => ({ id: e.id, name: e.name ?? '', picture: e.picture }));
  })

  /**
   * Vježbe koje dijele bar jednu mišićnu grupu sa BILO KOJOM iz datog skupa —
   * podrazumijevana ponuda pri dodavanju. Vraća niz id-jeva.
   */
  .get('/training/related', async ({ db, query }) => {
    const exerciceIds = listParam(query.ids);
    if (exerciceIds.length === 0) return [];

    const groupIds = await groupsOf(db, exerciceIds);
    if (groupIds.length === 0) return [];

    return siblingsOf(db, groupIds);
  })

  /**
   * Smislene zamjene: vježbe iz istih mišićnih grupa. Ako vježba nije ni u
   * jednoj grupi, vraća se cijeli katalog — bolje previše nego ništa.
   */
  .get('/training/exercices/:id/alternatives', async ({ db, params }) => {
    const groupIds = await groupsOf(db, [params.id]);
    const candidateIds = groupIds.length > 0 ? await siblingsOf(db, groupIds) : null;

    let q = db.from('exercices').select('id, name, picture').order('name', { ascending: true });
    if (candidateIds) q = q.in('id', candidateIds);

    const data = check(await q) ?? [];
    return (data as any[])
      .filter(e => e.id !== params.id)
      .map(e => ({ id: e.id, name: e.name ?? '', picture: e.picture }));
  });

// ---------------------------------------------------------------------------

async function findSession(db: SupabaseClient, userId: string, date: string) {
  const row: any = check(await db
    .from('workout_sessions')
    .select(SESSION_SELECT)
    .eq('user_id', userId)
    .eq('date', date)
    .maybeSingle());

  if (!row) return null;

  return {
    id: row.id,
    date: row.date,
    planId: row.plan_id,
    planName: row.workout_plan?.name ?? null,
    workoutDayId: row.workout_day_id ?? null,
    dayLabel: row.day_label,
    dayTypeName: row.day_type_name,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    note: row.note ?? null,
    exercices: ((row.session_exercices ?? []) as any[])
      .sort((a, b) => (a.order_num ?? 0) - (b.order_num ?? 0))
      .map(se => {
        const muscles = (se.exercices?.exercice_muscle ?? []) as any[];
        return {
          id: se.id,
          exerciceId: se.exercice_id,
          name: se.exercices?.name ?? '',
          picture: se.exercices?.picture ?? null,
          orderNum: se.order_num,
          targetSets: se.target_sets,
          targetReps: se.target_reps,
          replacedName: se.replaced?.name ?? null,
          isExtra: se.is_extra,
          isBodyweight: se.exercices?.is_bodyweight ?? false,
          isUnilateral: se.exercices?.is_unilateral ?? false,
          isLegs: muscles.some(m => /leg/i.test(m.muscle_group?.name ?? '')),
          description: se.exercices?.description ?? null,
          groups: muscles.map(m => m.muscle_group?.name).filter((n: any): n is string => !!n)
        };
      })
  };
}

/** Prepisuje vježbe dana plana u sesiju, redoslijedom iz plana. */
async function copyDayExercices(db: SupabaseClient, sessionId: string, day: any | null) {
  const dayExercices = [...(day?.day_exercice ?? [])]
    .sort((a: any, b: any) => (a.order_num ?? 0) - (b.order_num ?? 0));

  if (dayExercices.length === 0) return;

  check(await db.from('session_exercices').insert(dayExercices.map((dayEx: any, i: number) => ({
    session_id: sessionId,
    exercice_id: dayEx.exercice_id,
    order_num: i + 1,
    target_sets: dayEx.target_sets,
    target_reps: dayEx.target_reps
  }))));
}

/**
 * Novi redoslijed. Redovi su nezavisni, pa idu uporedo — iz browsera je ovo
 * bila serijska petlja (N odlazaka preko mobilne veze), ovdje je jedan
 * zahtjev sa telefona i N brzih upita unutar AWS-a.
 */
async function setOrder(db: SupabaseClient, entries: { id: string; orderNum: number }[]) {
  const results = await Promise.all(entries.map(e =>
    db.from('session_exercices').update({ order_num: e.orderNum }).eq('id', e.id)));
  for (const r of results) check(r);
}

async function groupsOf(db: SupabaseClient, exerciceIds: string[]): Promise<string[]> {
  const data = check(await db.from('exercice_muscle').select('muscle_group_id').in('exercice_id', exerciceIds)) ?? [];
  return [...new Set((data as any[]).map(g => g.muscle_group_id as string))];
}

async function siblingsOf(db: SupabaseClient, groupIds: string[]): Promise<string[]> {
  const data = check(await db.from('exercice_muscle').select('exercice_id').in('muscle_group_id', groupIds)) ?? [];
  return [...new Set((data as any[]).map(s => s.exercice_id as string))];
}

export const handler = router.handler();
export { router };
