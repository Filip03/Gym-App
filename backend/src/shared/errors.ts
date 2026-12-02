/** Greška sa HTTP statusom — sve ostalo što nije greška baze postaje 500. */
export class HttpError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}
