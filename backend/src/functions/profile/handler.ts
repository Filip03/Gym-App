// Lambda: PROFIL — podaci profila, napredak po vježbi, tjelesna težina,
// kalendar treninga, profilna slika.
//
// Logika je prenesena iz Angular `ProfileService` (i `AuthService.
// getCurrentProfile`, koji sada zove `GET /profiles/:id`).

import { Router, check, requireString, requireDate, requireNumber, HttpError } from '../../shared/http';
import { signedUpload, safeExt } from '../../shared/storage';

const BUCKET_NAME = 'profile-pictures';

const router = new Router()

  /**
   * Svi članovi — za mapiranje `id → korisničko ime` (blog, poređenja).
   * `?exclude=<id>` vraća sve OSIM tog korisnika (bivši getOtherProfiles).
   * `avatarPath` je putanja u bucketu; URL slaže klijent.
   */
  .get('/profiles', async ({ db, query }) => {
    let q = db.from('profiles').select('id, username, profile_pic_url').order('username', { ascending: true });
    if (query.exclude) q = q.neq('id', query.exclude);

    const data = check(await q) ?? [];
    return (data as any[]).map(p => ({
      id: p.id as string,
      username: (p.username ?? 'Nepoznat') as string,
      avatarPath: (p.profile_pic_url ?? null) as string | null
    }));
  })

  .get('/profiles/:id', async ({ db, params }) =>
    check(await db.from('profiles').select('*').eq('id', params.id).single()))

  .patch('/profiles/:id', async ({ db, params, body }) => {
    const changes: Record<string, unknown> = {};
    for (const key of ['username', 'height', 'weight'] as const) {
      if (key in body) changes[key] = body[key];
    }
    if (Object.keys(changes).length === 0) throw new HttpError(400, 'Nema izmjena.');
    return check(await db.from('profiles').update(changes).eq('id', params.id).select().single());
  })

  // Progres kroz vrijeme za jednu vježbu: svi setovi, hronološki.
  .get('/profiles/:id/progress', async ({ db, params, query }) =>
    check(await db
      .from('exercice_logs')
      .select('date, weight, reps, set_number')
      .eq('user_id', params.id)
      .eq('exercice_id', requireString(query.exerciceId, 'exerciceId'))
      .order('date', { ascending: true })) ?? [])

  // Istorija tjelesne težine, hronološki.
  .get('/profiles/:id/weight', async ({ db, params }) =>
    check(await db
      .from('weight_logs')
      .select('date, weight')
      .eq('profile_id', params.id)
      .order('date', { ascending: true })) ?? [])

  /**
   * Upis težine za datum (jedan upis po danu), pa `profiles.weight` dobija
   * vrijednost NAJNOVIJEG upisa — ne nužno ovog, jer se može upisati i
   * stariji datum. Vraća osvježen profil.
   */
  .post('/profiles/:id/weight', async ({ db, params, body }) => {
    const profileId = params.id;
    const date = requireDate(body.date, 'date');
    const weight = requireNumber(body.weight, 'weight');

    check(await db
      .from('weight_logs')
      .upsert({ profile_id: profileId, date, weight }, { onConflict: 'profile_id,date' }));

    const latest = check(await db
      .from('weight_logs')
      .select('weight')
      .eq('profile_id', profileId)
      .order('date', { ascending: false })
      .limit(1)
      .single());

    return check(await db.from('profiles').update({ weight: latest!.weight }).eq('id', profileId).select().single());
  })

  /**
   * Dani sa treningom, za kalendar u profilu: { date, sets }[].
   *
   * Dan ulazi u kalendar samo ako ima bar jednu upisanu seriju ILI je sesija
   * izričito završena („Trening gotov"). Sam red u `workout_sessions` nije
   * dovoljan — nastaje već pri otvaranju ekrana treninga. Broje se PAROVI
   * (vježba, redni broj): kod jednoručne vježbe L i D su jedna serija.
   */
  .get('/profiles/:id/calendar', async ({ db, params, query }) => {
    const since = requireDate(query.since, 'since');

    const [sessions, logs] = await Promise.all([
      db.from('workout_sessions').select('date, finished_at')
        .eq('user_id', params.id).not('finished_at', 'is', null).gte('date', since).limit(2000)
        .then(r => (check(r) ?? []) as any[]),
      db.from('exercice_logs').select('date, exercice_id, set_number')
        .eq('user_id', params.id).gte('date', since).limit(20000)
        .then(r => (check(r) ?? []) as any[])
    ]);

    const byDate = new Map<string, number>();
    for (const row of sessions) byDate.set(row.date, byDate.get(row.date) ?? 0);

    const pairsByDate = new Map<string, Set<string>>();
    for (const row of logs) {
      const seen = pairsByDate.get(row.date) ?? new Set<string>();
      seen.add(`${row.exercice_id}#${row.set_number}`);
      pairsByDate.set(row.date, seen);
    }
    for (const [date, seen] of pairsByDate) byDate.set(date, seen.size);

    return [...byDate.entries()]
      .map(([date, sets]) => ({ date, sets }))
      .sort((a, b) => a.date.localeCompare(b.date));
  })

  // --- Profilna slika (vidi shared/storage.ts) ------------------------------

  .post('/profiles/:id/picture/upload-url', async ({ db, params, body }) =>
    signedUpload(db, BUCKET_NAME, `${params.id}/avatar.${safeExt(body.ext)}`))

  .put('/profiles/:id/picture', async ({ db, params, body }) => {
    const path = requireString(body.path, 'path');
    if (!path.startsWith(`${params.id}/`)) throw new HttpError(400, 'Putanja ne pripada tom profilu.');
    check(await db.from('profiles').update({ profile_pic_url: path }).eq('id', params.id));
    return { path };
  });

export const handler = router.handler();
export { router };
