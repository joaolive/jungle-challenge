import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode,
  NotFoundException, Param, Post, Query, UseGuards } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { OpenWallet, OpenWalletOutput, WalletAlreadyExistsError } from '../../application/open-wallet';
import { Money } from '../../domain/money';
import { GetWallet, WalletNotFoundError, WalletView } from '../../application/get-wallet';
import { ReconcileWallet, ReconciliationView } from '../../application/reconcile-wallet';
import { InvalidLedgerCursorError, LedgerPage, ListLedger } from '../../application/list-ledger';
import { rethrowDatabaseUnavailable } from './database-error-response';
import { MetricsRegistry } from '../observability/metrics-registry';
import { StructuredLogger } from '../observability/structured-logger';
import { ProviderIdentityGuard } from './provider-identity.guard';

const isUuid = (value: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

const exactKeys = (value: Record<string, unknown>, expected: string[]): boolean =>
  Object.keys(value).length === expected.length
  && expected.every((key) => Object.prototype.hasOwnProperty.call(value, key));

@Controller('wallets')
@UseGuards(ProviderIdentityGuard)
export class WalletController {
  constructor(
    private readonly openWallet: OpenWallet,
    private readonly getWallet: GetWallet,
    private readonly reconcileWallet: ReconcileWallet,
    private readonly listLedger: ListLedger,
    private readonly metrics: MetricsRegistry,
    private readonly logger: StructuredLogger,
  ) {}

  @Get(':id/ledger')
  async ledger(
    @Param('id') id: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ): Promise<LedgerPage> {
    const correlationId = randomUUID();
    this.validateId(id, correlationId);
    try {
      return await this.listLedger.execute(id, limit, cursor);
    } catch (error) {
      this.mapNotFound(error, correlationId);
      if (error instanceof InvalidLedgerCursorError) {
        throw new BadRequestException({
          code: 'INVALID_CURSOR', message: error.message, correlationId,
        });
      }
      rethrowDatabaseUnavailable(error, correlationId);
      throw error;
    }
  }

  @Get(':id')
  async get(@Param('id') id: string): Promise<WalletView> {
    const correlationId = randomUUID();
    this.validateId(id, correlationId);
    try {
      return await this.getWallet.execute(id);
    } catch (error) {
      this.mapNotFound(error, correlationId);
      rethrowDatabaseUnavailable(error, correlationId);
      throw error;
    }
  }

  @Post(':id/reconciliation')
  @HttpCode(200)
  async reconcile(@Param('id') id: string): Promise<ReconciliationView> {
    const correlationId = randomUUID();
    this.validateId(id, correlationId);
    try {
      const result = await this.reconcileWallet.execute(id);
      if (!result.consistent) {
        this.metrics.reconciliationMismatch();
        this.logger.errorEvent('wallet_reconciliation', 'balance_mismatch', {
          correlationId, walletId: id,
        });
      }
      return result;
    } catch (error) {
      this.mapNotFound(error, correlationId);
      rethrowDatabaseUnavailable(error, correlationId);
      throw error;
    }
  }

  @Post()
  async open(@Body() body: unknown): Promise<OpenWalletOutput> {
    const correlationId = randomUUID();
    const invalid = (): never => {
      throw new BadRequestException({
        code: 'INVALID_PAYLOAD', message: 'Invalid wallet payload', correlationId,
      });
    };
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return invalid();
    }
    const input = body as Record<string, unknown>;
    if (typeof input.playerId !== 'string' || typeof input.initialBalance !== 'object'
      || !isUuid(input.playerId) || !exactKeys(input, ['playerId', 'initialBalance'])
      || input.initialBalance === null || Array.isArray(input.initialBalance)) {
      return invalid();
    }
    const moneyInput = input.initialBalance as Record<string, unknown>;
    if (typeof moneyInput.amount !== 'string' || typeof moneyInput.currency !== 'string'
      || !exactKeys(moneyInput, ['amount', 'currency']) || moneyInput.currency !== 'BRL') {
      return invalid();
    }
    let money: Money;
    try {
      money = Money.from({ amount: moneyInput.amount, currency: moneyInput.currency });
    } catch {
      return invalid();
    }
    try {
      return await this.openWallet.execute({
        playerId: input.playerId, initialBalance: money, correlationId,
      });
    } catch (error) {
      if (error instanceof WalletAlreadyExistsError) {
        throw new ConflictException({
          code: 'WALLET_ALREADY_EXISTS', message: error.message, correlationId,
        });
      }
      rethrowDatabaseUnavailable(error, correlationId);
      throw error;
    }
  }

  private validateId(id: string, correlationId: string): void {
    if (!isUuid(id)) {
      throw new BadRequestException({
        code: 'INVALID_PAYLOAD', message: 'Invalid wallet ID', correlationId,
      });
    }
  }

  private mapNotFound(error: unknown, correlationId: string): void {
    if (error instanceof WalletNotFoundError) {
      throw new NotFoundException({
        code: 'WALLET_NOT_FOUND', message: error.message, correlationId,
      });
    }
  }
}
