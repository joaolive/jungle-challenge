import { BadRequestException, Body, ConflictException, Controller, Get, Headers,
  NotFoundException, Param, Post, Res, UseGuards } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ProcessWager, ProcessWagerResult, IdempotencyConflictError,
  ExternalTransactionConflictError } from '../../application/process-wager';
import { WalletNotFoundError } from '../../application/get-wallet';
import { Money } from '../../domain/money';
import { WagerPayload } from '../../domain/payload-hash';
import { InvalidWagerTransactionError } from '../../domain/wager-transaction';
import { GetWagerTransaction, TransactionNotFoundError,
  WagerTransactionView } from '../../application/get-wager-transaction';
import { MetricsRegistry } from '../observability/metrics-registry';
import { StructuredLogger } from '../observability/structured-logger';
import { rethrowDatabaseUnavailable } from './database-error-response';
import { ProviderIdentityGuard } from './provider-identity.guard';

const uuid = (value: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max;

@Controller('wagering/transactions')
@UseGuards(ProviderIdentityGuard)
export class WagerController {
  constructor(
    private readonly processWager: ProcessWager,
    private readonly getWagerTransaction: GetWagerTransaction,
    private readonly metrics: MetricsRegistry,
    private readonly logger: StructuredLogger,
  ) {}

  @Get(':id')
  async get(@Param('id') id: string): Promise<WagerTransactionView> {
    const correlationId = randomUUID();
    if (!uuid(id)) {
      throw new BadRequestException({
        code: 'INVALID_PAYLOAD', message: 'Invalid transaction ID', correlationId,
      });
    }
    try {
      return await this.getWagerTransaction.byId(id);
    } catch (error) {
      if (error instanceof TransactionNotFoundError) {
        throw new NotFoundException({
          code: 'TRANSACTION_NOT_FOUND', message: error.message, correlationId,
        });
      }
      rethrowDatabaseUnavailable(error, correlationId);
      throw error;
    }
  }

  @Post()
  async submit(
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) response: { status(code: number): void },
  ): Promise<ProcessWagerResult> {
    const correlationId = randomUUID();
    const invalid = (code = 'INVALID_PAYLOAD'): never => {
      throw new BadRequestException({ code, message: 'Invalid wager payload', correlationId });
    };
    if (!text(idempotencyKey, 200) || body === null || typeof body !== 'object'
      || Array.isArray(body) || Buffer.byteLength(JSON.stringify(body), 'utf8') > 65_536) {
      return invalid();
    }
    const input = body as Record<string, unknown>;
    const required = ['providerId', 'externalTransactionId', 'playerId', 'walletId',
      'roundId', 'gameId', 'kind', 'money'];
    if (!required.every((field) => Object.prototype.hasOwnProperty.call(input, field))
      || Object.keys(input).some((field) => !required.includes(field)
        && field !== 'referenceExternalTransactionId')) {
      return invalid();
    }
    if (!text(input.providerId, 64) || !text(input.externalTransactionId, 128)
      || !text(input.roundId, 128) || !text(input.gameId, 128)
      || typeof input.playerId !== 'string' || !uuid(input.playerId)
      || typeof input.walletId !== 'string' || !uuid(input.walletId)) {
      return invalid();
    }
    if (input.kind === 'OPENING') return invalid('INVALID_KIND');
    if (input.kind !== 'BET' && input.kind !== 'WIN' && input.kind !== 'LOSS'
      && input.kind !== 'REFUND' && input.kind !== 'ROLLBACK') return invalid('INVALID_KIND');
    const hasReference = Object.prototype.hasOwnProperty.call(input,
      'referenceExternalTransactionId');
    if (hasReference && !text(input.referenceExternalTransactionId, 128)) return invalid();
    if ((input.kind === 'BET' || input.kind === 'LOSS') && hasReference
      || (input.kind === 'REFUND' || input.kind === 'ROLLBACK') && !hasReference) return invalid();
    if (input.money === null || typeof input.money !== 'object'
      || Array.isArray(input.money)) return invalid();
    const money = input.money as Record<string, unknown>;
    if (Object.keys(money).length !== 2 || !text(money.amount, 32)
      || money.currency !== 'BRL') return invalid();
    try {
      const parsedMoney = Money.from({ amount: money.amount, currency: money.currency });
      if (input.kind !== 'LOSS' && !parsedMoney.isPositive()) return invalid();
    } catch {
      return invalid();
    }
    const payload: WagerPayload = {
      providerId: input.providerId,
      externalTransactionId: input.externalTransactionId,
      playerId: input.playerId,
      walletId: input.walletId,
      roundId: input.roundId,
      gameId: input.gameId,
      kind: input.kind,
      money: { amount: money.amount, currency: money.currency },
      ...(!hasReference ? {}
        : { referenceExternalTransactionId: input.referenceExternalTransactionId as string }),
    };
    const startedAt = performance.now();
    try {
      const result = await this.processWager.execute({ payload, idempotencyKey, correlationId });
      if (result.idempotentReplay) this.metrics.duplicate('http');
      this.logger.info('wager_http', 'processed', {
        correlationId, providerId: payload.providerId, walletId: payload.walletId,
        transactionId: result.transactionId, status: result.status,
        replay: result.idempotentReplay,
      });
      response.status(result.status === 'PROCESSED'
        ? result.idempotentReplay ? 200 : 201
        : result.status === 'REJECTED' ? 422
          : result.status === 'FAILED' ? 500 : 202);
      return result;
    } catch (error) {
      this.metrics.lockConflict(error);
      this.logger.warnEvent('wager_http', 'submission_failed', {
        correlationId, providerId: payload.providerId, walletId: payload.walletId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      if (error instanceof WalletNotFoundError) {
        throw new NotFoundException({
          code: 'WALLET_NOT_FOUND', message: error.message, correlationId,
        });
      }
      if (error instanceof IdempotencyConflictError
        || error instanceof ExternalTransactionConflictError) {
        throw new ConflictException({
          code: error instanceof IdempotencyConflictError
            ? 'IDEMPOTENCY_CONFLICT' : 'EXTERNAL_TRANSACTION_CONFLICT',
          message: error.message, correlationId,
        });
      }
      if (error instanceof InvalidWagerTransactionError) return invalid();
      rethrowDatabaseUnavailable(error, correlationId);
      throw error;
    } finally {
      this.metrics.duration((performance.now() - startedAt) / 1000);
    }
  }
}

@Controller('providers/:providerId/wagering/transactions')
@UseGuards(ProviderIdentityGuard)
export class ProviderWagerController {
  constructor(private readonly getWagerTransaction: GetWagerTransaction) {}

  @Get(':externalId')
  async get(
    @Param('providerId') providerId: string,
    @Param('externalId') externalId: string,
  ): Promise<WagerTransactionView> {
    const correlationId = randomUUID();
    if (!text(providerId, 64) || !text(externalId, 128)) {
      throw new BadRequestException({
        code: 'INVALID_PAYLOAD', message: 'Invalid transaction identifier', correlationId,
      });
    }
    try {
      return await this.getWagerTransaction.byExternal(providerId, externalId);
    } catch (error) {
      if (error instanceof TransactionNotFoundError) {
        throw new NotFoundException({
          code: 'TRANSACTION_NOT_FOUND', message: error.message, correlationId,
        });
      }
      rethrowDatabaseUnavailable(error, correlationId);
      throw error;
    }
  }
}
