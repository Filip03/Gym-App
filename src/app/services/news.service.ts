import { Injectable } from '@angular/core';
import { ApiService } from './api.service';

export interface NewsItem {
  id: string;
  title: string;
  body: string;
  created_at: string;
}

// Ključ u localStorage — po uređaju, ne po korisniku (vidi migraciju 20260728010000_news.sql).
const LAST_SEEN_KEY = 'gymapp.news.lastSeenId';

@Injectable({
  providedIn: 'root'
})
export class NewsService {

  constructor(private api: ApiService) {}

  async getAllNews(): Promise<NewsItem[]> {
    return this.api.get<NewsItem[]>('/news');
  }

  async getLatestNews(): Promise<NewsItem | null> {
    const { news } = await this.api.get<{ news: NewsItem | null }>('/news/latest');
    return news;
  }

  getLastSeenId(): string | null {
    return localStorage.getItem(LAST_SEEN_KEY);
  }

  markSeen(newsId: string) {
    localStorage.setItem(LAST_SEEN_KEY, newsId);
  }

  /** Da li postoji update noviji od onog kojeg je ovaj uređaj već vidio. */
  async hasUnseenNews(): Promise<boolean> {
    const latest = await this.getLatestNews();
    if (!latest) return false;
    return latest.id !== this.getLastSeenId();
  }
}
