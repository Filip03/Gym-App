// Provjera identiteta pozivaoca.
//
// PRIJAVA OSTAJE NA SUPABASE AUTH-U
//
// Browser se i dalje prijavljuje preko Supabase Auth-a (email + lozinka) i
// dobija JWT (access token). Taj token šalje svakoj Lambdi u headeru
// `Authorization: Bearer <token>`. Lambda:
//
//   1. provjerava potpis i rok tokena (`getClaims` — preko Supabase JWKS
//      javnih ključeva; ključevi se keširaju između poziva tople Lambde),
//   2. pravi Supabase klijent koji ISTI token šalje dalje bazi — pa RLS
//      pravila u Postgresu važe tačno kao prije, kad je browser zvao bazu.
//
// Lambda nikad ne koristi service_role ključ: nema načina da preko nje neko
// vidi ili izmijeni više nego što bi mogao direktno.

import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { HttpError } from './errors';

export interface AuthUser {
  id: string;
  email: string | null;
}

const SUPABASE_URL = process.env.SUPABASE_URL ?? '';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY ?? '';

const CLIENT_OPTIONS = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
};

/**
 * Jedan klijent po kontejneru (van handlera) — samo za provjeru tokena.
 * Topla Lambda ga ponovo koristi, pa se JWKS ne skida pri svakom pozivu.
 */
let verifier: SupabaseClient | null = null;

function getVerifier(): SupabaseClient {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    throw new HttpError(500, 'Backend nije podešen: nedostaju SUPABASE_URL / SUPABASE_ANON_KEY.');
  }
  verifier ??= createClient(SUPABASE_URL, SUPABASE_ANON_KEY, CLIENT_OPTIONS);
  return verifier;
}

/** Klijent koji radi U IME korisnika — njegov token ide uz svaki upit. */
export function clientFor(accessToken: string | null): SupabaseClient {
  getVerifier();   // ista provjera konfiguracije
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    ...CLIENT_OPTIONS,
    global: accessToken ? { headers: { Authorization: `Bearer ${accessToken}` } } : {}
  });
}

export async function authenticate(
  headers: Record<string, string | undefined>,
  isPublic: boolean
): Promise<{ user: AuthUser; db: SupabaseClient }> {
  const header = headers['authorization'] ?? headers['Authorization'] ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;

  if (!token) {
    if (isPublic) return { user: { id: '', email: null }, db: clientFor(null) };
    throw new HttpError(401, 'Nisi ulogovan.');
  }

  // `getClaims` za potpuno neispravan string (nije ni JWT) baca izuzetak
  // umjesto da vrati `error` — oba slučaja znače isto: token ne važi.
  let claims: { sub?: string; email?: string } | null = null;
  try {
    const { data, error } = await getVerifier().auth.getClaims(token);
    if (!error) claims = (data?.claims as any) ?? null;
  } catch {
    claims = null;
  }

  if (!claims?.sub) {
    if (isPublic) return { user: { id: '', email: null }, db: clientFor(null) };
    throw new HttpError(401, 'Sesija je istekla. Prijavi se ponovo.');
  }

  return {
    user: { id: claims.sub, email: claims.email ?? null },
    db: clientFor(token)
  };
}
