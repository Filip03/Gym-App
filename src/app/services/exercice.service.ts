import { Injectable } from '@angular/core';
import { SupabaseService } from './supabase_service';
import { ApiService } from './api.service';
import { CacheService, TTL_24H } from './cache.service';
import { Exercice, MuscleGroup } from '../models/models';

const BUCKET_NAME = 'exercices-pictures';

/**
 * Ključ keša za grupisani katalog. GLOBALAN (bez userId) — katalog je
 * zajednički svima, pa smije preživjeti i odjavu. Vidi `CacheService`.
 * Izvezen jer ga obara i `TrainingService`: paljenje/gašenje L·D i BW flagova
 * mijenja redove kataloga, a keširani bi ih na prvom kadru pokazivao stare.
 */
export const CACHE_GROUPS = 'exercices.groups.global';

export interface MuscleGroupWithExercices {
  id: string;
  name: string;
  exercices: Exercice[];
}

@Injectable({
  providedIn: 'root'
})
export class ExerciceService {

  constructor(
    private api: ApiService,
    private supabase: SupabaseService,   // samo Storage (URL i otpremanje slike)
    private cache: CacheService
  ) {}

  /**
   * Katalog iz keša, SINHRONO — za prvi kadar bez odlaska na server.
   * Poslije njega se `getExercicesGroupedByMuscleGroup` svejedno zove, pa
   * svjež katalog tiho zamijeni prikaz.
   */
  peekGroups(): MuscleGroupWithExercices[] | null {
    return this.cache.peek<MuscleGroupWithExercices[]>(CACHE_GROUPS, TTL_24H);
  }

  async getMuscleGroups(): Promise<MuscleGroup[]> {
    return this.api.get<MuscleGroup[]>('/exercices/muscle-groups');
  }

  // Sve vježbe, grupisane po mišićnim grupama (vježba se može pojaviti u više
  // grupa). Grupisanje radi Lambda — vidi backend/src/functions/exercices.
  async getExercicesGroupedByMuscleGroup(): Promise<MuscleGroupWithExercices[]> {
    const groups = await this.api.get<MuscleGroupWithExercices[]>('/exercices/grouped');

    // Svjež katalog u keš — sljedeći ulazak na bilo koji tab koji ga koristi
    // (Vježbe, Ekipa, Profil, birači u treningu i planovima) crta odmah.
    this.cache.put(CACHE_GROUPS, groups);

    return groups;
  }

  async addExercice(entry: {
    name: string;
    description: string;
    muscleGroupIds: string[];
    pictureFile: File | null;
    isBodyweight: boolean;
    isUnilateral: boolean;
  }): Promise<Exercice> {
    const newExercice = await this.api.post<Exercice>('/exercices', {
      name: entry.name,
      description: entry.description,
      muscleGroupIds: entry.muscleGroupIds,
      isBodyweight: entry.isBodyweight,
      isUnilateral: entry.isUnilateral
    });

    if (entry.pictureFile) {
      newExercice.picture = await this.uploadPicture(newExercice.id, entry.pictureFile);
    }

    // Katalog se promijenio — keširani bez nove vježbe više ne valja ni za
    // prvi kadar. Sljedeće dovlačenje upiše svjež.
    this.cache.clear(CACHE_GROUPS);

    return newExercice;
  }

  getPublicUrl(path: string): string {
    const { data } = this.supabase.client.storage.from(BUCKET_NAME).getPublicUrl(path);
    return data.publicUrl;
  }

  /** Isti tok kao profilna slika: token od Lambde → Storage → putanja u bazu. */
  private async uploadPicture(exerciceId: string, file: File): Promise<string> {
    const fileExt = file.name.split('.').pop();
    const { path, token } = await this.api.post<{ path: string; token: string }>(
      `/exercices/${exerciceId}/picture/upload-url`, { ext: fileExt });

    // Čitanje u ArrayBuffer da izbegnemo "No content provided" na iOS Safari-ju
    const fileBuffer = await file.arrayBuffer();

    const { error: uploadError } = await this.supabase.client.storage
      .from(BUCKET_NAME)
      .uploadToSignedUrl(path, token, fileBuffer, { contentType: file.type || 'image/jpeg' });

    if (uploadError) throw uploadError;

    await this.api.put(`/exercices/${exerciceId}/picture`, { path });

    return path;
  }
}
