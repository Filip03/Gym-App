// Lambda: AUTH — jedina JAVNA funkcija (radi bez prijave).
//
// Prijava ide preko korisničkog imena, a Supabase Auth zna samo email. Prije
// prijave se zato korisničko ime prevodi u email (RPC `get_email_by_username`).
// Sama prijava, registracija, odjava i osvježavanje tokena ostaju u browseru
// na Supabase Auth-u — ta biblioteka čuva sesiju i obnavlja token u pozadini,
// i nema smisla da to ide kroz posrednika.

import { Router, check, requireString } from '../../shared/http';

const router = new Router()

  .on('POST', '/auth/username-lookup', async ({ db, body }) => {
    const email = check(await db.rpc('get_email_by_username', {
      p_username: requireString(body.username, 'username')
    }));
    return { email: email ?? null };
  }, { public: true });

export const handler = router.handler();
export { router };
