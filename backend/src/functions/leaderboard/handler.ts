// Lambda: EKIPA — rang po vježbi, sedmica ekipe, ko trenira sada, feed rekorda.
//
// Ovo je domen koji je najviše dobio selidbom na server: svaka sekcija čita
// upise CIJELE ekipe (hiljade redova) samo da bi izračunala nekoliko brojeva.
// Ranije su ti redovi putovali na telefon u teretani; sada se agregacija radi
// u Lambdi, a telefonu stiže samo gotov rezultat od par stotina bajtova.
//
// Logika je prenesena iz Angular `LeaderboardService` — vidi tamošnji
// komentar „KAKO SE RANGIRA I ZAŠTO BAŠ TAKO".

import type { SupabaseClient } from '@supabase/supabase-js';
import { Router, check, requireDate, requireNumber } from '../../shared/http';
import { addDays, mondayOf, agoLabel } from '../../shared/dates';

/** Krov broja redova po upitu — zaštita, ne poslovno pravilo. */
const TEAM_ROW_LIMIT = 20000;

/** Prozor za rekorde — osjetno duži od prikaza, da povratak poslije pauze ne ispadne „rekord". */
const RECORD_WINDOW_DAYS = 90;

/** Vidi src/app/shared/warmup-grace.ts u Angular projektu — iste vrijednosti. */
const WARMUP_GRACE_MIN = 30;
const LIVE_WINDOW_H = 4;

/**
 * Član ekipe. `avatarPath` je putanja u Storage bucketu, NE puni URL: adresu
 * Supabase-a zna klijent (lokalno zavisi od toga da li se gleda sa računara ili
 * telefona na LAN-u), pa URL slaže Angular `ProfileService.getPublicUrl`.
 */
interface TeamProfile {
  id: string;
  username: string;
  avatarPath: string | null;
}

const router = new Router()

  /**
   * Rang po NAJVEĆOJ KILAŽI u periodu; neriješeno → više puta podignuta →
   * više ponavljanja. `days = 0` znači „sve vrijeme".
   * Svi članovi su na spisku, i oni bez rezultata (rank = null).
   */
  .get('/leaderboard/exercices/:id', async ({ db, params, query }) => {
    const today = requireDate(query.today, 'today');
    const days = requireNumber(query.days ?? 30, 'days');
    const since = days === 0 ? null : addDays(today, -days);

    let logsQuery = db.from('exercice_logs').select('user_id, weight, reps, date').eq('exercice_id', params.id);
    if (since) logsQuery = logsQuery.gte('date', since);

    const [profiles, logs] = await Promise.all([
      fetchProfiles(db),
      logsQuery.limit(TEAM_ROW_LIMIT).then(r => (check(r) ?? []) as any[])
    ]);

    const byUser = new Map<string, { weight: number; times: number; reps: number; date: string }>();

    for (const row of logs) {
      const weight = Number(row.weight ?? 0);
      const reps = Number(row.reps ?? 0);
      if (!weight) continue;

      const best = byUser.get(row.user_id);

      if (!best || weight > best.weight) {
        byUser.set(row.user_id, { weight, times: 1, reps, date: row.date });
        continue;
      }

      if (weight === best.weight) {
        best.times += 1;
        if (reps > best.reps) best.reps = reps;
        if (row.date < best.date) best.date = row.date;   // prvi put kad je dostignuta
      }
    }

    const entries = profiles.map(p => {
      const best = byUser.get(p.id);
      return {
        userId: p.id,
        username: p.username,
        avatarPath: p.avatarPath,
        weight: best?.weight ?? null,
        times: best?.times ?? 0,
        reps: best?.reps ?? 0,
        date: best?.date ?? null,
        rank: null as number | null
      };
    });

    entries.sort((a, b) => {
      if (a.weight === null && b.weight === null) return a.username.localeCompare(b.username);
      if (a.weight === null) return 1;
      if (b.weight === null) return -1;
      if (b.weight !== a.weight) return b.weight - a.weight;   // kilaža
      if (b.times !== a.times) return b.times - a.times;       // pa broj puta
      return b.reps - a.reps;                                  // pa ponavljanja
    });

    // Isti rezultat = isto mjesto.
    let rank = 0;
    let previous: (typeof entries)[number] | null = null;
    entries.forEach((e, i) => {
      if (e.weight === null) { e.rank = null; return; }
      const tied = previous && previous.weight === e.weight && previous.times === e.times && previous.reps === e.reps;
      rank = tied ? rank : i + 1;
      e.rank = rank;
      previous = e;
    });

    return entries;
  })

  /**
   * Ko je trenirao kog dana ove sedmice. Dan se broji kao u kalendaru profila:
   * bar jedna upisana serija, ili izričito završen trening.
   */
  .get('/leaderboard/week', async ({ db, query }) => {
    const today = requireDate(query.today, 'today');
    const monday = mondayOf(today);
    const week = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
    const since = addDays(monday, -60);   // i ranije, za „posljednji trening"

    const [profiles, sessions, logs] = await Promise.all([
      fetchProfiles(db),
      db.from('workout_sessions').select('user_id, date, finished_at')
        .not('finished_at', 'is', null).gte('date', since).limit(TEAM_ROW_LIMIT)
        .then(r => (check(r) ?? []) as any[]),
      db.from('exercice_logs').select('user_id, date')
        .gte('date', since).limit(TEAM_ROW_LIMIT)
        .then(r => (check(r) ?? []) as any[])
    ]);

    const datesByUser = new Map<string, Set<string>>();
    const add = (userId: string, date: string) => {
      const set = datesByUser.get(userId) ?? new Set<string>();
      set.add(date);
      datesByUser.set(userId, set);
    };
    for (const s of sessions) add(s.user_id, s.date);
    for (const l of logs) add(l.user_id, l.date);

    return profiles.map(p => {
      const dates = datesByUser.get(p.id) ?? new Set<string>();
      const days = week.map(d => dates.has(d));
      const last = [...dates].filter(d => d <= today).sort().pop() ?? null;

      return {
        userId: p.id,
        username: p.username,
        avatarPath: p.avatarPath,
        days,
        count: days.filter(Boolean).length,
        lastLabel: agoLabel(last, today)
      };
    }).sort((a, b) => b.count - a.count || a.username.localeCompare(b.username));
  })

  /**
   * Ko je trenutno u teretani: otvorena sesija danas + bar jedna serija, ILI
   * svjež start (prvih WARMUP_GRACE_MIN minuta, `warmingUp`).
   */
  .get('/leaderboard/live', async ({ db, query }) => {
    const today = requireDate(query.today, 'today');

    const [profiles, sessions, logs] = await Promise.all([
      fetchProfiles(db),
      db.from('workout_sessions').select('user_id, started_at')
        .eq('date', today).is('finished_at', null)
        .then(r => (check(r) ?? []) as any[]),
      db.from('exercice_logs').select('user_id, exercice_id, set_number, side')
        .eq('date', today)
        .then(r => (check(r) ?? []) as any[])
    ]);

    // Jednoručne vježbe: L i D su dva reda a jedna serija — broje se parovi.
    const setsByUser = new Map<string, Set<string>>();
    for (const row of logs) {
      const done = setsByUser.get(row.user_id) ?? new Set<string>();
      done.add(`${row.exercice_id}#${row.set_number}`);
      setsByUser.set(row.user_id, done);
    }

    const profileById = new Map(profiles.map(p => [p.id, p]));
    const now = Date.now();
    const live = [];

    for (const row of sessions) {
      const sets = setsByUser.get(row.user_id)?.size ?? 0;
      const minutes = Math.max(0, Math.round((now - new Date(row.started_at).getTime()) / 60000));

      if (sets === 0 && minutes >= WARMUP_GRACE_MIN) continue;   // zavirivanje, ne trening
      if (minutes > LIVE_WINDOW_H * 60) continue;                // zaboravio da završi

      const profile = profileById.get(row.user_id);
      if (!profile) continue;

      live.push({ userId: row.user_id, username: profile.username, avatarPath: profile.avatarPath,
                  minutes, sets, warmingUp: sets === 0 });
    }

    return live.sort((a, b) => b.sets - a.sets);
  })

  /** Svaka kilaža koja je u zadnja tri mjeseca oborila prethodnu, najnovija prva. */
  .get('/leaderboard/records', async ({ db, query }) => {
    const today = requireDate(query.today, 'today');

    const [profiles, logs, exercices] = await Promise.all([
      fetchProfiles(db),
      db.from('exercice_logs').select('user_id, exercice_id, weight, reps, date, set_number')
        .gte('date', addDays(today, -RECORD_WINDOW_DAYS)).limit(TEAM_ROW_LIMIT)
        .then(r => (check(r) ?? []) as any[]),
      db.from('exercices').select('id, name')
        .then(r => (check(r) ?? []) as any[])
    ]);

    const names = new Map(exercices.map(e => [e.id as string, (e.name ?? '') as string]));
    const profileById = new Map(profiles.map(p => [p.id, p]));

    // Zapis je rekord samo u odnosu na ono što mu prethodi.
    const sorted = [...logs].sort((a, b) =>
      a.date < b.date ? -1 : a.date > b.date ? 1 : Number(a.set_number) - Number(b.set_number));

    const bestSoFar = new Map<string, number>();
    const events = [];

    for (const row of sorted) {
      const weight = Number(row.weight ?? 0);
      if (!weight) continue;

      const key = `${row.user_id}|${row.exercice_id}`;
      const prev = bestSoFar.get(key);

      if (prev === undefined) { bestSoFar.set(key, weight); continue; }   // prvi put — nema šta da obori
      if (weight <= prev) continue;
      bestSoFar.set(key, weight);

      const profile = profileById.get(row.user_id);
      if (!profile) continue;

      events.push({
        userId: row.user_id,
        username: profile.username,
        avatarPath: profile.avatarPath,
        exerciceId: row.exercice_id,
        exerciceName: names.get(row.exercice_id) ?? 'Vježba',
        weight,
        reps: Number(row.reps ?? 0),
        date: row.date,
        prevWeight: prev,
        dayLabel: agoLabel(row.date, today)
      });
    }

    return events.reverse();   // najnoviji prvi
  });

async function fetchProfiles(db: SupabaseClient): Promise<TeamProfile[]> {
  const data = check(await db
    .from('profiles')
    .select('id, username, profile_pic_url')
    .order('username', { ascending: true })) ?? [];

  return (data as any[]).map(p => ({
    id: p.id as string,
    username: (p.username ?? 'Nepoznat') as string,
    avatarPath: (p.profile_pic_url ?? null) as string | null
  }));
}

export const handler = router.handler();
export { router };
