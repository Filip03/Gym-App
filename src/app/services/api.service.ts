import { Injectable } from '@angular/core';
import { SupabaseService } from './supabase_service';
import { environment } from '../../environments/env';

/**
 * Jedina tačka kroz koju Angular razgovara sa backendom na AWS Lambda.
 *
 * KAKO JE BILO, KAKO JE SADA
 *
 * Ranije je svaki servis gradio upit direktno nad Supabaseom iz browsera
 * (`supabase.client.from('tabela')...`). Sada servisi zovu HTTP API (API
 * Gateway → Lambda), a upiti nad bazom žive u `backend/src/functions/`.
 * Potpisi metoda u servisima su ostali isti, pa komponente nisu ni primijetile.
 *
 * Supabase je u browseru ostao samo za PRIJAVU (sesija, osvježavanje tokena)
 * i za otpremanje fajlova u Storage. Access token iz te sesije ide uz svaki
 * poziv (`Authorization: Bearer`) — Lambda ga provjerava i prosljeđuje bazi,
 * pa RLS važi kao i prije.
 *
 * GREŠKE
 *
 * Lambda vraća `{ error: { message, code } }`. Ovdje se to pretvara u `Error`
 * sa istom porukom i kodom — komponente i `humanError()` ih čitaju isto kao
 * nekadašnje Supabase greške. Pad mreže ostaje `TypeError: Failed to fetch`,
 * što hvataju i `humanError()` i offline red čekanja serija.
 */
@Injectable({ providedIn: 'root' })
export class ApiService {

  constructor(private supabase: SupabaseService) {}

  get<T>(path: string, query?: Record<string, string | number | boolean | string[] | null | undefined>): Promise<T> {
    return this.request<T>('GET', path + this.queryString(query));
  }

  post<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('POST', path, body);
  }

  put<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('PUT', path, body);
  }

  patch<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('PATCH', path, body);
  }

  delete<T>(path: string, query?: Record<string, string | number | boolean | null | undefined>): Promise<T> {
    return this.request<T>('DELETE', path + this.queryString(query));
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    // getSession() čita iz memorije/localStorage-a i sam osvježi token ako je
    // istekao — nema odlaska na server pri svakom pozivu.
    const { data } = await this.supabase.client.auth.getSession();
    const token = data.session?.access_token;

    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const response = await fetch(`${environment.lambdaApiUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });

    if (response.status === 204) return undefined as T;

    const text = await response.text();
    const payload = text ? JSON.parse(text) : null;

    if (!response.ok) {
      const err: any = new Error(payload?.error?.message ?? `Greška servera (${response.status}).`);
      err.code = payload?.error?.code ?? null;
      err.status = response.status;
      throw err;
    }

    return payload as T;
  }

  private queryString(query?: Record<string, unknown>): string {
    if (!query) return '';
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value === null || value === undefined) continue;
      params.set(key, Array.isArray(value) ? value.join(',') : String(value));
    }
    const s = params.toString();
    return s ? `?${s}` : '';
  }
}
