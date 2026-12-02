// Otpremanje slika u Supabase Storage preko POTPISANOG URL-a.
//
// Lambda ne prima sam fajl: API Gateway ima krov od 10 MB po zahtjevu, a
// Lambda 6 MB — video ili veća slika bi pukli, a i plaćalo bi se vrijeme
// Lambde dok bajtovi samo prolaze kroz nju. Zato isti obrazac kao blog/R2:
//
//   1. Lambda odluči GDJE fajl ide i izda kratkotrajan token za otpremanje,
//   2. browser otpremi fajl direktno u Storage sa tim tokenom,
//   3. Lambda upiše putanju u bazu (profil / vježba).

import type { SupabaseClient } from '@supabase/supabase-js';
import { HttpError } from './errors';

export async function signedUpload(db: SupabaseClient, bucket: string, path: string) {
  const { data, error } = await db.storage.from(bucket).createSignedUploadUrl(path, { upsert: true });
  if (error || !data) throw error ?? new HttpError(500, 'Storage nije izdao token za otpremanje.');

  // Šalje se samo putanja i token — NE i `signedUrl`: on nosi adresu Supabase-a
  // kakvu vidi server, a telefon na LAN-u je vidi drugačije. Klijent složi
  // URL sam (`uploadToSignedUrl`).
  return { path: data.path, token: data.token };
}

/** Nastavak fajla — samo slova i brojevi, da proizvoljan string ne uđe u putanju. */
export function safeExt(ext: unknown): string {
  const s = String(ext ?? '').toLowerCase();
  if (!/^[a-z0-9]{1,5}$/.test(s)) throw new HttpError(400, 'Neispravan nastavak fajla.');
  return s;
}
