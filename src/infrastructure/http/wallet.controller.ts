import { BadRequestException, Body, ConflictException, Controller, Post } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { OpenWallet, OpenWalletOutput, WalletAlreadyExistsError } from '../../application/open-wallet';
import { Money } from '../../domain/money';

const isUuid = (value: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

const exactKeys = (value: Record<string, unknown>, expected: string[]): boolean =>
  Object.keys(value).length === expected.length
  && expected.every((key) => Object.prototype.hasOwnProperty.call(value, key));

@Controller('wallets')
export class WalletController {
  constructor(private readonly openWallet: OpenWallet) {}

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
      throw error;
    }
  }
}
