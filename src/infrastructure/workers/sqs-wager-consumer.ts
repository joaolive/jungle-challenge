import {
  ChangeMessageVisibilityCommand, DeleteMessageCommand, GetQueueUrlCommand,
  Message, ReceiveMessageCommand, ReceiveMessageCommandOutput,
  SendMessageCommand, SQSClient,
} from '@aws-sdk/client-sqs';
import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ProcessWager, ExternalTransactionConflictError, IdempotencyConflictError,
  InboxMessageConflictError } from '../../application/process-wager';
import { WalletNotFoundError } from '../../application/get-wallet';
import { Money } from '../../domain/money';
import { WagerPayload } from '../../domain/payload-hash';
import { InvalidWagerTransactionError } from '../../domain/wager-transaction';
import { MetricsRegistry } from '../observability/metrics-registry';
import { StructuredLogger } from '../observability/structured-logger';

class InvalidSqsEnvelopeError extends Error {}

interface ParsedWagerMessage {
  messageId: string;
  idempotencyKey: string;
  payload: WagerPayload;
}

const uuid = (value: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, required: string[], optional: string[] = []): boolean =>
  required.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));

function parseEnvelope(body: string): ParsedWagerMessage {
  if (Buffer.byteLength(body, 'utf8') > 65_536) {
    throw new InvalidSqsEnvelopeError('SQS message exceeds the size limit');
  }
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { throw new InvalidSqsEnvelopeError('Invalid JSON'); }
  if (!record(parsed) || !exactKeys(parsed,
    ['messageId', 'type', 'occurredAt', 'data'])) {
    throw new InvalidSqsEnvelopeError('Invalid SQS envelope');
  }
  if (!text(parsed.messageId, 128) || parsed.type !== 'WagerTransactionRequested'
    || typeof parsed.occurredAt !== 'string'
    || !Number.isFinite(Date.parse(parsed.occurredAt))) {
    throw new InvalidSqsEnvelopeError('Invalid SQS metadata');
  }
  const data = parsed.data;
  const required = ['providerId', 'externalTransactionId', 'idempotencyKey',
    'playerId', 'walletId', 'roundId', 'gameId', 'kind', 'money'];
  if (!record(data) || !exactKeys(data, required, ['referenceExternalTransactionId'])
    || !text(data.providerId, 64) || !text(data.externalTransactionId, 128)
    || !text(data.idempotencyKey, 200) || !text(data.roundId, 128)
    || !text(data.gameId, 128) || typeof data.playerId !== 'string'
    || !uuid(data.playerId) || typeof data.walletId !== 'string' || !uuid(data.walletId)) {
    throw new InvalidSqsEnvelopeError('Invalid wager data');
  }
  if (data.kind !== 'BET' && data.kind !== 'WIN' && data.kind !== 'LOSS'
    && data.kind !== 'REFUND' && data.kind !== 'ROLLBACK') {
    throw new InvalidSqsEnvelopeError('Invalid wager kind');
  }
  const hasReference = Object.prototype.hasOwnProperty.call(data,
    'referenceExternalTransactionId');
  if (hasReference && !text(data.referenceExternalTransactionId, 128)) {
    throw new InvalidSqsEnvelopeError('Invalid reference ID');
  }
  if ((data.kind === 'BET' || data.kind === 'LOSS') && hasReference
    || (data.kind === 'REFUND' || data.kind === 'ROLLBACK') && !hasReference) {
    throw new InvalidSqsEnvelopeError('Invalid reference for wager kind');
  }
  if (!record(data.money) || !exactKeys(data.money, ['amount', 'currency'])
    || !text(data.money.amount, 32) || data.money.currency !== 'BRL') {
    throw new InvalidSqsEnvelopeError('Invalid money');
  }
  try {
    const money = Money.from({ amount: data.money.amount, currency: data.money.currency });
    if (data.kind !== 'LOSS' && !money.isPositive()) {
      throw new InvalidSqsEnvelopeError('Invalid money');
    }
  }
  catch { throw new InvalidSqsEnvelopeError('Invalid money'); }
  return {
    messageId: parsed.messageId,
    idempotencyKey: data.idempotencyKey,
    payload: {
      providerId: data.providerId, externalTransactionId: data.externalTransactionId,
      playerId: data.playerId, walletId: data.walletId,
      roundId: data.roundId, gameId: data.gameId, kind: data.kind,
      money: { amount: data.money.amount, currency: data.money.currency },
      ...(hasReference
        ? { referenceExternalTransactionId: data.referenceExternalTransactionId as string }
        : {}),
    },
  };
}

@Injectable()
export class SqsWagerConsumer implements OnApplicationShutdown {
  private stopping = false;
  private receiveAbort: AbortController | undefined;
  private readonly inFlight = new Map<string, {
    queueUrl: string;
    heartbeat?: ReturnType<typeof setInterval>;
    renewal?: Promise<void>;
  }>();
  private readonly inputName = process.env.SQS_INPUT_QUEUE_NAME ?? 'wager-transactions.fifo';
  private readonly dlqName = process.env.SQS_DLQ_QUEUE_NAME ?? 'wager-transactions-dlq.fifo';
  private readonly visibilityHeartbeatMs = (() => {
    const configured = Number(process.env.SQS_VISIBILITY_HEARTBEAT_MS ?? '20000');
    return Number.isSafeInteger(configured)
      ? Math.max(50, Math.min(configured, 30_000)) : 20_000;
  })();
  private readonly retryBaseSeconds = (() => {
    const configured = Number(process.env.SQS_RETRY_BASE_SECONDS ?? '2');
    return Number.isSafeInteger(configured) && configured >= 0 && configured <= 30
      ? configured : 2;
  })();
  private readonly sqs = new SQSClient({
    region: process.env.AWS_REGION ?? 'us-east-1',
    endpoint: process.env.SQS_ENDPOINT ?? 'http://localhost:4566',
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
    },
  });

  constructor(
    private readonly processWager: ProcessWager,
    private readonly metrics: MetricsRegistry,
    private readonly logger: StructuredLogger,
  ) {}

  async consumeOnce(waitSeconds = 2): Promise<number> {
    if (this.stopping) return 0;
    const inputUrl = await this.queueUrl(this.inputName);
    if (this.stopping) return 0;
    const receiveAbort = new AbortController();
    this.receiveAbort = receiveAbort;
    let response: ReceiveMessageCommandOutput;
    try {
      response = await this.sqs.send(new ReceiveMessageCommand({
        QueueUrl: inputUrl, MaxNumberOfMessages: 1,
        WaitTimeSeconds: waitSeconds,
        MessageSystemAttributeNames: ['ApproximateReceiveCount'],
      }), { abortSignal: receiveAbort.signal });
    } catch (error) {
      if (this.stopping && receiveAbort.signal.aborted) return 0;
      throw error;
    } finally {
      if (this.receiveAbort === receiveAbort) this.receiveAbort = undefined;
    }
    const message = response.Messages?.[0];
    if (!message) return 0;
    if (!message.ReceiptHandle || message.Body === undefined) {
      throw new Error('SQS returned a message without body or receipt handle');
    }
    const receiptHandle = message.ReceiptHandle;
    if (this.stopping) {
      await this.sqs.send(new ChangeMessageVisibilityCommand({
        QueueUrl: inputUrl, ReceiptHandle: receiptHandle, VisibilityTimeout: 0,
      }));
      return 0;
    }
    this.inFlight.set(receiptHandle, { queueUrl: inputUrl });
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let parsed: ParsedWagerMessage | undefined;
    const correlationId = randomUUID();
    const startedAt = performance.now();
    try {
      parsed = parseEnvelope(message.Body);
      heartbeat = setInterval(() => {
        const active = this.inFlight.get(receiptHandle);
        if (!active || active.renewal) return;
        let renewal: Promise<void>;
        renewal = this.sqs.send(new ChangeMessageVisibilityCommand({
          QueueUrl: inputUrl, ReceiptHandle: receiptHandle,
          VisibilityTimeout: 60,
        })).then(() => undefined).catch((error: unknown) => {
          process.stderr.write(JSON.stringify({
            level: 'error', component: 'sqs_visibility_heartbeat',
            correlationId,
            messageId: message.MessageId,
            errorName: error instanceof Error ? error.name : 'UnknownError',
          }) + '\n');
        }).finally(() => {
          if (active.renewal === renewal) delete active.renewal;
        });
        active.renewal = renewal;
      }, this.visibilityHeartbeatMs);
      this.inFlight.get(receiptHandle)!.heartbeat = heartbeat;
      const result = await this.processWager.execute({
        payload: parsed.payload, idempotencyKey: parsed.idempotencyKey,
        correlationId,
        delivery: { consumerName: 'wager-transactions', messageId: parsed.messageId },
      });
      if (result.idempotentReplay) this.metrics.duplicate('sqs');
      this.logger.info('sqs_wager_consumer', 'processed', {
        correlationId, messageId: parsed.messageId,
        providerId: parsed.payload.providerId,
        walletId: parsed.payload.walletId,
        transactionId: result.transactionId,
        status: result.status,
        replay: result.idempotentReplay,
      });
      clearInterval(heartbeat);
      heartbeat = undefined;
      await this.ack(inputUrl, message.ReceiptHandle);
      return 1;
    } catch (error) {
      if (heartbeat) clearInterval(heartbeat);
      if (error instanceof InvalidSqsEnvelopeError
        || error instanceof InboxMessageConflictError
        || error instanceof WalletNotFoundError
        || error instanceof IdempotencyConflictError
        || error instanceof ExternalTransactionConflictError
        || error instanceof InvalidWagerTransactionError) {
        await this.sendToDlq(message);
        this.metrics.dlqManualSend();
        this.logger.warnEvent('sqs_wager_consumer', 'sent_to_dlq', {
          correlationId, messageId: parsed?.messageId ?? message.MessageId,
          providerId: parsed?.payload.providerId,
          walletId: parsed?.payload.walletId,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        await this.ack(inputUrl, message.ReceiptHandle);
        return 1;
      }
      const receiveCount = Number(message.Attributes?.ApproximateReceiveCount ?? '1');
      this.metrics.sqsRetry();
      this.metrics.lockConflict(error);
      this.logger.errorEvent('sqs_wager_consumer', 'retry_scheduled', {
        correlationId, messageId: parsed?.messageId ?? message.MessageId,
        providerId: parsed?.payload.providerId,
        walletId: parsed?.payload.walletId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      const delay = Math.min(this.retryBaseSeconds * 2 ** Math.min(receiveCount - 1, 6), 60);
      try {
        await this.sqs.send(new ChangeMessageVisibilityCommand({
          QueueUrl: inputUrl, ReceiptHandle: message.ReceiptHandle,
          VisibilityTimeout: delay,
        }));
      } catch {
        // The queue's original visibility timeout still permits redelivery.
      }
      return 0;
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      this.inFlight.delete(receiptHandle);
      this.metrics.duration((performance.now() - startedAt) / 1000);
    }
  }

  beginShutdown(): void {
    this.stopping = true;
    this.receiveAbort?.abort();
  }

  async releaseUnconfirmed(): Promise<void> {
    for (const [receiptHandle, active] of this.inFlight) {
      if (active.heartbeat) clearInterval(active.heartbeat);
      await active.renewal;
      try {
        await this.sqs.send(new ChangeMessageVisibilityCommand({
          QueueUrl: active.queueUrl, ReceiptHandle: receiptHandle,
          VisibilityTimeout: 0,
        }));
      } catch (error) {
        this.logger.errorEvent('sqs_wager_consumer', 'visibility_release_failed', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
      }
    }
  }

  private async queueUrl(queueName: string): Promise<string> {
    const response = await this.sqs.send(new GetQueueUrlCommand({ QueueName: queueName }));
    if (!response.QueueUrl) throw new Error(`SQS did not return URL for ${queueName}`);
    return response.QueueUrl;
  }

  private async sendToDlq(message: Message): Promise<void> {
    const dlqUrl = await this.queueUrl(this.dlqName);
    await this.sqs.send(new SendMessageCommand({
      QueueUrl: dlqUrl, MessageBody: message.Body,
      MessageGroupId: 'invalid-wager',
      MessageDeduplicationId: message.MessageId ?? randomUUID(),
    }));
  }

  private async ack(queueUrl: string, receiptHandle: string): Promise<void> {
    await this.sqs.send(new DeleteMessageCommand({
      QueueUrl: queueUrl, ReceiptHandle: receiptHandle,
    }));
  }

  onApplicationShutdown(): void {
    this.beginShutdown();
    this.sqs.destroy();
  }
}
