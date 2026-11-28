import { createHash } from 'node:crypto';
import { MoneyProps } from './money';
import { WagerKind } from './wager-transaction';

export interface WagerPayload {
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: Exclude<WagerKind, 'OPENING'>;
  money: MoneyProps;
  referenceExternalTransactionId?: string | null;
}

export function hashWagerPayload(payload: WagerPayload): string {
  const business = {
    providerId: payload.providerId,
    externalTransactionId: payload.externalTransactionId,
    playerId: payload.playerId,
    walletId: payload.walletId,
    roundId: payload.roundId,
    gameId: payload.gameId,
    kind: payload.kind,
    money: { amount: payload.money.amount, currency: payload.money.currency },
    ...(payload.referenceExternalTransactionId == null
      ? {} : { referenceExternalTransactionId: payload.referenceExternalTransactionId }),
  };
  return createHash('sha256').update(canonicalJson(business), 'utf8').digest('hex');
}

export function hashInboxPayload(payload: WagerPayload, idempotencyKey: string): string {
  return createHash('sha256').update(canonicalJson({
    idempotencyKey, businessHash: hashWagerPayload(payload),
  }), 'utf8').digest('hex');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(',')}}`;
}
