// Lambda: VIJESTI — „šta je novo u aplikaciji".
//
// Šta je korisnik već vidio pamti se po UREĐAJU (localStorage u Angularu),
// pa to ovdje ne postoji — server samo vraća vijesti.

import { Router, check } from '../../shared/http';

const router = new Router()

  .get('/news', async ({ db }) =>
    check(await db.from('news').select('*').order('created_at', { ascending: false })) ?? [])

  .get('/news/latest', async ({ db }) =>
    ({ news: check(await db
      .from('news')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()) ?? null }));

export const handler = router.handler();
export { router };
