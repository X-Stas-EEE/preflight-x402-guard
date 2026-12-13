export type Recommendation = "proceed" | "caution" | "do_not_pay" | "not_x402";

export interface GuardEvent {
  url: string | null;
  checked: boolean;
  blocked: boolean;
  reason: string;
  recommendation?: Recommendation;
  cached?: boolean;
  costUsd?: number;
  result?: Record<string, unknown>;
}

export interface GuardOptions {
  signer: unknown;
  maxSpendUsd?: number;
  checkAboveUsd?: number;
  block?: Recommendation[];
  checkRecipient?: boolean;
  onUnavailable?: "allow" | "block";
  cacheTtlMs?: number;
  shareUrl?: (url: string) => string | null;
  onResult?: (event: GuardEvent) => void;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function preflightGuard(client: unknown, options: GuardOptions): { spentUsd(): number };
export function stripUrl(url: string): string;
export const VERSION: string;
export const TERMS: Readonly<Record<string, unknown>>;
