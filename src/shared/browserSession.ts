export type BrowserAction =
  | 'status'
  | 'locate'
  | 'takeover'
  | 'resume'
  | 'stop'
  | 'close';
export type BrowserSessionState = {
  sessionId: string;
  revision: number;
  page: 'idle' | 'opening' | 'open' | 'modal' | 'manual' | 'stopping' | 'lost';
  headless: boolean;
  active: boolean;
  saved?: 'saved' | 'partial' | 'failed';
  reason?: string;
  lastSuccessAt?: number;
  unknown?: boolean;
  deliveryUnconfirmed?: boolean;
  /** Opaque instance for control actions. Has no authority outside the bound Session API. */
  instance?: string;
};
