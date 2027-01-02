export class InterruptedError extends Error {
  constructor() {
    super("Interrotto dall'utente.");
    this.name = 'InterruptedError';
  }
}
