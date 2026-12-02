// Datumi kao `YYYY-MM-DD`.
//
// ZAŠTO "DANAS" ŠALJE KLIJENT
//
// Lambda radi u UTC-u, a korisnici su u srednjoevropskoj zoni. Između ponoći
// i 01/02h po našem vremenu server bi mislio da je još juče — trening upisan
// u 00:30 bi se brojao u pogrešan dan. Zato kolona `date` (datum bez vremena)
// uvijek dolazi iz telefona: klijent pošalje svoj lokalni datum (`today`), a
// server od njega računa „prije 30 dana", „ponedjeljak ove sedmice" itd. —
// isto kao kad je ta računica bila u browseru.

/** Datum u podne — sabiranje dana ne može preskočiti dan zbog pomaka sata. */
function noon(iso: string): Date {
  return new Date(`${iso}T12:00:00Z`);
}

function isoOf(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function addDays(iso: string, days: number): string {
  const d = noon(iso);
  d.setUTCDate(d.getUTCDate() + days);
  return isoOf(d);
}

/** Ponedjeljak sedmice u kojoj je dati datum. */
export function mondayOf(iso: string): string {
  const js = noon(iso).getUTCDay();              // 0 = nedjelja
  return addDays(iso, -(js === 0 ? 6 : js - 1));
}

/** „danas", „juče", „prije 4 dana", „prošle sedmice", „14.07." */
export function agoLabel(date: string | null, today: string): string {
  if (!date) return '—';

  const days = Math.round((noon(today).getTime() - noon(date).getTime()) / 86400000);

  if (days <= 0) return 'danas';
  if (days === 1) return 'juče';
  if (days < 7) return `prije ${days} dana`;
  if (days < 14) return 'prošle sedmice';
  return date.slice(8, 10) + '.' + date.slice(5, 7) + '.';
}

const DAYS = ['Ponedeljak', 'Utorak', 'Srijeda', 'Četvrtak', 'Petak', 'Subota', 'Nedelja'];

/** Naziv dana u sedmici za datum — isti nazivi kao `workout_days.name`. */
export function dayNameFor(date: string): string {
  const js = noon(date).getUTCDay();
  return DAYS[js === 0 ? 6 : js - 1];
}
