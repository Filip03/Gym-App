// Mali router i HTTP pomoćnici zajednički za sve Lambda funkcije.
//
// ZAŠTO VLASTITI ROUTER, A NE EXPRESS
//
// Svaka funkcija pokriva jedan domen (trening, planovi...) i ima desetak ruta.
// Express bi u Lambdi trebao adapter (serverless-http) i vukao bi cio HTTP
// stack koji API Gateway već radi umjesto nas. Ovdje je dovoljno: metoda +
// šablon putanje (`/training/sessions/:id`) → funkcija. Hladni start ostaje
// kratak, a kod je čitljiv bez poznavanja ikakvog frameworka.

import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import type { SupabaseClient } from '@supabase/supabase-js';
import { authenticate, AuthUser } from './auth';
import { HttpError } from './errors';

export { HttpError };

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Sve što ruta dobija: parametri putanje, query, tijelo, korisnik, klijent baze. */
export interface RouteContext {
  params: Record<string, string>;
  query: Record<string, string>;
  body: any;
  /** Prijavljeni korisnik (iz Supabase JWT-a). Nema ga samo na javnim rutama. */
  user: AuthUser;
  /**
   * Supabase klijent koji šalje KORISNIKOV token — RLS pravila u Postgresu
   * važe isto kao kad je browser zvao bazu direktno.
   */
  db: SupabaseClient;
}

export type RouteHandler = (ctx: RouteContext) => Promise<unknown>;

interface Route {
  method: HttpMethod;
  parts: string[];
  handler: RouteHandler;
  isPublic: boolean;
}

const CORS_HEADERS = {
  'Content-Type': 'application/json',
  // CORS rješava i API Gateway (vidi template.yaml); ovi headeri su tu za
  // lokalni dev server, koji nema Gateway ispred sebe.
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS'
};

export function json(status: number, body: unknown): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode: status,
    headers: CORS_HEADERS,
    body: body === undefined ? '' : JSON.stringify(body)
  };
}

export class Router {
  private routes: Route[] = [];

  /** `path` je šablon: `/training/sessions/:id`. */
  on(method: HttpMethod, path: string, handler: RouteHandler, opts: { public?: boolean } = {}): this {
    this.routes.push({ method, parts: split(path), handler, isPublic: !!opts.public });
    return this;
  }

  get(path: string, h: RouteHandler) { return this.on('GET', path, h); }
  post(path: string, h: RouteHandler) { return this.on('POST', path, h); }
  put(path: string, h: RouteHandler) { return this.on('PUT', path, h); }
  patch(path: string, h: RouteHandler) { return this.on('PATCH', path, h); }
  delete(path: string, h: RouteHandler) { return this.on('DELETE', path, h); }

  /** Lambda ulazna tačka — `export const handler = router.handler();` */
  handler() {
    return (event: APIGatewayProxyEventV2) => this.dispatch(event);
  }

  async dispatch(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
    const method = event.requestContext.http.method.toUpperCase();
    if (method === 'OPTIONS') return json(204, undefined);

    const parts = split(event.rawPath);
    const match = this.match(method, parts);
    if (!match) return json(404, { error: { message: `Nepoznata ruta: ${method} ${event.rawPath}` } });

    try {
      const auth = await authenticate(event.headers ?? {}, match.route.isPublic);

      const ctx: RouteContext = {
        params: match.params,
        query: (event.queryStringParameters ?? {}) as Record<string, string>,
        body: parseBody(event),
        user: auth.user,
        db: auth.db
      };

      const result = await match.route.handler(ctx);
      return result === undefined ? json(204, undefined) : json(200, result);
    } catch (err: any) {
      return errorResponse(err);
    }
  }

  private match(method: string, parts: string[]) {
    for (const route of this.routes) {
      if (route.method !== method || route.parts.length !== parts.length) continue;

      const params: Record<string, string> = {};
      const ok = route.parts.every((p, i) => {
        if (p.startsWith(':')) { params[p.slice(1)] = decodeURIComponent(parts[i]); return true; }
        return p === parts[i];
      });

      if (ok) return { route, params };
    }
    return null;
  }
}

function split(path: string): string[] {
  return path.split('?')[0].split('/').filter(Boolean);
}

function parseBody(event: APIGatewayProxyEventV2): any {
  if (!event.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Tijelo zahtjeva nije ispravan JSON.');
  }
}

/**
 * Greške iz Postgresa/PostgREST-a nose `code` (npr. `23505` = duplikat) i
 * `message`. Oboje se prosljeđuje frontu: Angular servisi i `humanError()`
 * prepoznaju greške po tekstu poruke i po kodu, isto kao prije.
 */
function errorResponse(err: any): APIGatewayProxyStructuredResultV2 {
  if (err instanceof HttpError) {
    return json(err.status, { error: { message: err.message, code: err.code ?? null } });
  }

  const message = err?.message ?? 'Interna greška servera.';
  const code = err?.code ?? null;

  const status = statusFor(code);

  if (status >= 500) console.error('Neočekivana greška:', err);
  return json(status, { error: { message, code } });
}

/**
 * PGRST116 = `.single()` nije našao red → 404.
 * 42501 = RLS je odbio upit → 403.
 * Ostale greške baze (23505 duplikat, 23503 strani ključ...) su greške
 * zahtjeva → 400. Bez koda = nešto neočekivano u samoj funkciji → 500.
 */
function statusFor(code: string | null): number {
  if (!code) return 500;
  if (code === 'PGRST116') return 404;
  if (code === '42501') return 403;
  return 400;
}

// --- Validacija ulaza -------------------------------------------------------

export function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new HttpError(400, `Nedostaje parametar "${name}".`);
  }
  return value;
}

export function requireNumber(value: unknown, name: string): number {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) {
    throw new HttpError(400, `Parametar "${name}" mora biti broj.`);
  }
  return n;
}

export function requireDate(value: unknown, name: string): string {
  const s = requireString(value, name);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new HttpError(400, `Parametar "${name}" mora biti datum YYYY-MM-DD.`);
  return s;
}

/** `?ids=a,b,c` → `['a','b','c']`. */
export function listParam(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value !== 'string' || value === '') return [];
  return value.split(',').map(s => s.trim()).filter(Boolean);
}

/** `if (error) throw error;` — isti obrazac kao u Angular servisima. */
export function check<T>(res: { data: T; error: any }): T {
  if (res.error) throw res.error;
  return res.data;
}
