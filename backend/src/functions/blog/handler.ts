// Lambda: BLOG — evidencija objava (tabela blog_media) i reakcije.
//
// Sami fajlovi žive na Cloudflare R2 i otpremaju se direktno iz browsera
// preko potpisanog URL-a koji izdaje Supabase Edge Function `r2-presign`
// (tamo su R2 ključevi). Ova Lambda vodi samo BAZU: šta je otpremljeno, ko
// je otpremio, ko je kako reagovao.
//
// Logika je prenesena iz Angular `BlogService`.

import { Router, check, requireString, requireNumber, HttpError } from '../../shared/http';

const router = new Router()

  // Objave, najnovije prve. URL fajla slaže klijent (javna R2 adresa iz env-a).
  .get('/blog/media', async ({ db }) => {
    const data = check(await db
      .from('blog_media')
      .select('id, key, type, created_at, uploaded_by, size, caption')
      .order('created_at', { ascending: false })) ?? [];

    return (data as any[]).map(row => ({
      id: row.id,
      key: row.key,
      type: row.type,
      createdAt: row.created_at,
      ownerId: row.uploaded_by,
      size: row.size ?? 0,
      caption: row.caption ?? null
    }));
  })

  // Upis objave POSLIJE uspješnog otpremanja na R2.
  .post('/blog/media', async ({ db, body }) => {
    const type = body.type === 'video' ? 'video' : body.type === 'image' ? 'image' : null;
    if (!type) throw new HttpError(400, 'Tip mora biti "image" ili "video".');

    check(await db.from('blog_media').insert({
      key: requireString(body.key, 'key'),
      type,
      uploaded_by: requireString(body.userId, 'userId'),
      size: requireNumber(body.size, 'size'),
      caption: body.caption ?? null
    }));
  })

  // Reakcije odu kaskadno preko FK.
  .delete('/blog/media/:id', async ({ db, params }) => {
    check(await db.from('blog_media').delete().eq('id', params.id));
  })

  // Sve reakcije odjednom — grupa je mala, jedan upit umjesto upita po objavi.
  .get('/blog/reactions', async ({ db }) => {
    const data = check(await db
      .from('blog_reactions')
      .select('media_id, profile_id, kind')
      .order('created_at', { ascending: true })) ?? [];

    return (data as any[]).map(r => ({ mediaId: r.media_id, profileId: r.profile_id, kind: r.kind }));
  })

  /**
   * Postavi/skini SVOJU reakciju — jedna po osobi po objavi (unique u bazi):
   * ista vrsta = skidanje, druga vrsta = zamjena, ničega = dodavanje.
   */
  .post('/blog/media/:id/reaction', async ({ db, params, body }) => {
    const mediaId = params.id;
    const profileId = requireString(body.profileId, 'profileId');
    const kind = requireString(body.kind, 'kind');

    const existing = check(await db
      .from('blog_reactions')
      .select('id, kind')
      .eq('media_id', mediaId)
      .eq('profile_id', profileId)
      .maybeSingle());

    if (!existing) {
      check(await db.from('blog_reactions').insert({ media_id: mediaId, profile_id: profileId, kind }));
      return { result: 'added' };
    }

    if (existing.kind === kind) {
      check(await db.from('blog_reactions').delete().eq('id', existing.id));
      return { result: 'removed' };
    }

    check(await db.from('blog_reactions').update({ kind }).eq('id', existing.id));
    return { result: 'replaced' };
  });

export const handler = router.handler();
export { router };
