import { Injectable } from '@angular/core';
import { SupabaseService } from './supabase_service';
import { ApiService } from './api.service';
import { CacheService, TTL_1H, TTL_6H } from './cache.service';
import { Profile } from '../models/models';

const BUCKET_NAME = 'profile-pictures';

// Ključevi keša (vidi CacheService) — oba LIČNA, userId obavezan u ključu.
const cacheProfile = (userId: string) => `profile.profile.${userId}`;
const cacheCalendar = (userId: string) => `profile.calendar.${userId}`;

/** Jedan odrađen dan u kalendaru treninga. */
export interface TrainingDay {
  date: string;
  /** Broj upisanih serija tog dana — određuje jačinu zelene. */
  sets: number;
}

export interface ProgressPoint {
  date: string;
  weight: number;
  reps: number;
  set_number: number;
}

export interface WeightPoint {
  date: string;
  weight: number;
}

/**
 * Profil, napredak, težina, kalendar, profilna slika.
 *
 * Upiti su na AWS Lambda (`/profiles/...` — backend/src/functions/profile/
 * handler.ts). Supabase klijent je ovdje ostao samo za Storage: javni URL
 * slike (čista računica, bez mreže) i samo otpremanje fajla.
 */
@Injectable({
  providedIn: 'root'
})
export class ProfileService {

  constructor(
    private api: ApiService,
    private supabase: SupabaseService,
    private cache: CacheService
  ) {}

  // --- Keš za prvi kadar profila ---------------------------------------------
  // Sinhroni peek-ovi; prave metode se svejedno zovu poslije i tiho dopune.

  peekProfile(userId: string): Profile | null {
    return this.cache.peek<Profile>(cacheProfile(userId), TTL_6H);
  }

  peekTrainingCalendar(userId: string): TrainingDay[] | null {
    return this.cache.peek<TrainingDay[]>(cacheCalendar(userId), TTL_1H);
  }

  async getProfile(userId: string): Promise<Profile> {
    const data = await this.api.get<Profile>(`/profiles/${userId}`);
    this.cache.put(cacheProfile(userId), data);
    return data;
  }

  async updateProfile(
    userId: string,
    changes: Partial<Pick<Profile, 'username' | 'height' | 'weight'>>
  ): Promise<Profile> {
    const data = await this.api.patch<Profile>(`/profiles/${userId}`, changes);
    this.cache.put(cacheProfile(userId), data);   // svjež snimak umjesto starog
    return data;
  }

  // Progres kroz vreme za jednu vježbu: svi setovi, sortirano hronološki
  // (filtriranje po set_number se radi na frontu, da ne bi trebalo ponovo da se gađa server)
  async getProgress(userId: string, exerciceId: string): Promise<ProgressPoint[]> {
    return this.api.get<ProgressPoint[]>(`/profiles/${userId}/progress`, { exerciceId });
  }

  // Istorija tjelesne težine, sortirano hronološki.
  async getWeightHistory(profileId: string): Promise<WeightPoint[]> {
    return this.api.get<WeightPoint[]>(`/profiles/${profileId}/weight`);
  }

  // Upisuje/ažurira težinu za dati datum (jedan upis po danu); server postavlja
  // profiles.weight na NAJNOVIJI upis i vraća osvježen profil.
  async logWeight(profileId: string, date: string, weight: number): Promise<Profile> {
    const data = await this.api.post<Profile>(`/profiles/${profileId}/weight`, { date, weight });
    this.cache.put(cacheProfile(profileId), data);
    return data;
  }

  /** Svi članovi — za mapiranje `id → korisničko ime` (blog, poređenja). */
  async getAllProfiles(): Promise<{ id: string; username: string; avatarUrl: string | null }[]> {
    const rows = await this.api.get<{ id: string; username: string; avatarPath: string | null }[]>('/profiles');
    return rows.map(p => ({
      id: p.id,
      username: p.username,
      avatarUrl: p.avatarPath ? this.getPublicUrl(p.avatarPath) : null
    }));
  }

  async getOtherProfiles(excludeUserId: string): Promise<{ id: string; username: string }[]> {
    const rows = await this.api.get<{ id: string; username: string }[]>('/profiles', { exclude: excludeUserId });
    return rows.map(p => ({ id: p.id, username: p.username }));
  }

  /**
   * Svi dani u kojima je bilo treninga, za kalendar u profilu.
   *
   * Dan ulazi u kalendar samo ako ima bar jednu upisanu seriju, ili je sesija
   * izričito završena dugmetom „Trening gotov". Ranije je telefon za ovo
   * povlačio godinu dana serija; sada Lambda prebroji i vrati samo
   * `{ date, sets }` po danu.
   */
  async getTrainingCalendar(userId: string, sinceIso: string): Promise<TrainingDay[]> {
    const days = await this.api.get<TrainingDay[]>(`/profiles/${userId}/calendar`, { since: sinceIso });

    // `sinceIso` se ne pamti: uvijek je „godina unazad", pa se između dva
    // ulaska razlikuje za dan-dva — na kalendaru nevidljivo.
    this.cache.put(cacheCalendar(userId), days);

    return days;
  }

  getPublicUrl(path: string): string {
    const { data } = this.supabase.client.storage.from(BUCKET_NAME).getPublicUrl(path);
    return data.publicUrl;
  }

  /**
   * Otpremanje profilne slike u tri koraka:
   *   1. Lambda odredi putanju i izda token za otpremanje,
   *   2. browser otpremi fajl direktno u Storage (fajl ne ide kroz Lambdu —
   *      API Gateway ima krov od 10 MB),
   *   3. Lambda upiše putanju u profil.
   */
  async uploadProfilePicture(userId: string, file: File): Promise<string> {
    const fileExt = file.name.split('.').pop();
    const { path, token } = await this.api.post<{ path: string; token: string }>(
      `/profiles/${userId}/picture/upload-url`, { ext: fileExt });

    // Na iOS Safari-ju upload sa "sirovim" File objektom ume da pošalje prazno telo zahteva
    // ("No content provided") - čitanje u ArrayBuffer pre upload-a to zaobilazi.
    const fileBuffer = await file.arrayBuffer();

    const { error: uploadError } = await this.supabase.client.storage
      .from(BUCKET_NAME)
      .uploadToSignedUrl(path, token, fileBuffer, { contentType: file.type || 'image/jpeg' });

    if (uploadError) throw uploadError;

    await this.api.put(`/profiles/${userId}/picture`, { path });

    // Keširani profil nosi staru sliku — neka sljedeće dovlačenje upiše svjež.
    this.cache.clear(cacheProfile(userId));

    return path;
  }
}
