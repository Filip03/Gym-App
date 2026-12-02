// Upiti nad planovima koje dijele dvije funkcije: `plans` (ekran Planovi) i
// `training` (razrješavanje aktivnog plana pri ulasku u trening). Svaka
// funkcija se pakuje zasebno (esbuild), pa ovaj kod završi u obje — dijeli se
// izvor, ne proces.

import type { SupabaseClient } from '@supabase/supabase-js';
import { check } from './http';

/** Plan sa danima, vježbama po danu i imenom kreatora — sve što ekran treba. */
export async function getFullPlan(db: SupabaseClient, planId: string) {
  return check(await db
    .from('workout_plan')
    .select(`
      *,
      profiles:created_by ( username, profile_pic_url ),
      plan_type:plan_type_id ( name ),
      workout_days (
        *,
        day_type:day_type ( name ),
        day_exercice (
          *,
          exercices ( name, picture, description )
        )
      )
    `)
    .eq('id', planId)
    .single());
}

/**
 * Plan koji korisnik trenutno radi.
 *
 * Praćen tuđi plan ima prioritet (max jedan zbog unique constraint-a na
 * plan_members.profile_id). Ako korisnik ne prati nikog, koristi se sopstveni:
 * jedini ako ga ima samo jedan, inače onaj označen kao aktivan.
 */
export async function resolvePlanForUser(db: SupabaseClient, userId: string) {
  const membership = check(await db
    .from('plan_members')
    .select('plan_id')
    .eq('profile_id', userId)
    .maybeSingle());

  if (membership) return getFullPlan(db, membership.plan_id);

  const ownPlans = check(await db
    .from('workout_plan')
    .select('id, active')
    .eq('created_by', userId)) ?? [];

  if (ownPlans.length === 0) return null;
  if (ownPlans.length === 1) return getFullPlan(db, ownPlans[0].id);

  const activePlan = ownPlans.find(p => p.active);
  return activePlan ? getFullPlan(db, activePlan.id) : null;
}
