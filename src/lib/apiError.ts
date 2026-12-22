export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The signed-in browser a request came from (identified by the media server). */
export interface Caller {
  session: string;
  device: string;
  /** This computer's name, as reported by the media server. */
  pc?: string;
}
