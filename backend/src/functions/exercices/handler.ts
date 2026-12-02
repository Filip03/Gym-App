// Lambda: KATALOG VJEŽBI — mišićne grupe, katalog grupisan po grupama,
// dodavanje nove vježbe i njene slike.
//
// Logika je prenesena iz Angular `ExerciceService`.

import { Router, check, requireString, HttpError } from '../../shared/http';
import { signedUpload, safeExt } from '../../shared/storage';

const BUCKET_NAME = 'exercices-pictures';

const router = new Router()

  .get('/exercices/muscle-groups', async ({ db }) =>
    check(await db.from('muscle_group').select('*').order('name', { ascending: true })))

  // Sve vježbe, grupisane po mišićnim grupama (vježba može biti u više grupa).
  .get('/exercices/grouped', async ({ db }) => {
    const [muscleGroups, exercices] = await Promise.all([
      db.from('muscle_group').select('*').order('name', { ascending: true })
        .then(r => (check(r) ?? []) as any[]),
      db.from('exercices').select(`*, exercice_muscle ( muscle_group_id )`).order('name', { ascending: true })
        .then(r => (check(r) ?? []) as any[])
    ]);

    const groups = muscleGroups.map(mg => ({ id: mg.id, name: mg.name ?? '', exercices: [] as any[] }));
    const groupById = new Map(groups.map(g => [g.id, g]));
    const uncategorized: any[] = [];

    for (const ex of exercices) {
      const muscleGroupIds: string[] = (ex.exercice_muscle ?? []).map((em: any) => em.muscle_group_id);

      if (muscleGroupIds.length === 0) { uncategorized.push(ex); continue; }

      for (const mgId of muscleGroupIds) groupById.get(mgId)?.exercices.push(ex);
    }

    if (uncategorized.length > 0) {
      groups.push({ id: 'uncategorized', name: 'Nekategorisano', exercices: uncategorized });
    }

    return groups;
  })

  /** Nova vježba + veze sa mišićnim grupama. Slika ide zasebno (ispod). */
  .post('/exercices', async ({ db, body }) => {
    const name = requireString(body.name, 'name');

    const newExercice = check(await db
      .from('exercices')
      .insert({
        name,
        description: body.description || null,
        picture: null,
        is_bodyweight: !!body.isBodyweight,
        is_unilateral: !!body.isUnilateral
      })
      .select()
      .single());

    const muscleGroupIds: string[] = Array.isArray(body.muscleGroupIds) ? body.muscleGroupIds : [];
    if (muscleGroupIds.length > 0) {
      check(await db.from('exercice_muscle').insert(
        muscleGroupIds.map(mgId => ({ exercice_id: newExercice.id, muscle_group_id: mgId }))));
    }

    return newExercice;
  })

  // --- Slika vježbe (vidi shared/storage.ts) --------------------------------

  .post('/exercices/:id/picture/upload-url', async ({ db, params, body }) =>
    signedUpload(db, BUCKET_NAME, `${params.id}/picture.${safeExt(body.ext)}`))

  .put('/exercices/:id/picture', async ({ db, params, body }) => {
    const path = requireString(body.path, 'path');
    if (!path.startsWith(`${params.id}/`)) throw new HttpError(400, 'Putanja ne pripada toj vježbi.');
    check(await db.from('exercices').update({ picture: path }).eq('id', params.id));
    return { path };
  });

export const handler = router.handler();
export { router };
