import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { Migrator } from '@mikro-orm/migrations';
import { MikroORM } from '@mikro-orm/postgresql';
import { CreateQueueCommand, DeleteQueueCommand, GetQueueAttributesCommand,
  SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { Client } from 'pg';

type Child = ReturnType<typeof Bun.spawn>;
type Wallet = { playerId: string; id: string };
type RequestResult = { status: number; processed: boolean; replay: boolean };

interface PhaseResult {
  requests: number;
  concurrency: number;
  durationSeconds: number;
  throughputRps: number;
  latencyMs: { p50: number; p95: number; p99: number; max: number };
  statusCodes: Record<string, number>;
  errors: number;
  errorSamples: string[];
}

function boundedInteger(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function percentile(sorted: number[], fraction: number): number {
  return Math.round(sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)]! * 100) / 100;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Could not allocate a local port'));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

async function startProcess(port: number, databaseUrl: string,
  eventQueueName: string, inputQueues?: { inputName: string; dlqName: string }): Promise<Child> {
  const child = Bun.spawn([process.execPath, 'src/main.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port), DATABASE_URL: databaseUrl,
      EVENTS_QUEUE_NAME: eventQueueName,
      OUTBOX_PUBLISHER_ENABLED: '1', OUTBOX_PUBLISHER_POLL_MS: '50',
      SQS_CONSUMER_ENABLED: inputQueues ? '1' : '0',
      SQS_CONSUMER_POLL_MS: '50',
      ...(inputQueues ? {
        SQS_INPUT_QUEUE_NAME: inputQueues.inputName,
        SQS_DLQ_QUEUE_NAME: inputQueues.dlqName,
      } : {}),
      PENDING_WORKER_ENABLED: '0', LOG_ENABLED: '0',
    },
    stdout: 'ignore', stderr: 'ignore',
  });
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`App process exited: ${child.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health/live`);
      if (response.ok) return child;
    } catch { /* Nest has not opened its socket yet. */ }
    await Bun.sleep(50);
  }
  child.kill('SIGKILL');
  await child.exited;
  throw new Error(`App process on port ${port} did not start`);
}

async function stopProcess(child: Child): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  const stopped = await Promise.race([
    child.exited.then(() => true), Bun.sleep(15_000).then(() => false),
  ]);
  if (!stopped) {
    child.kill('SIGKILL');
    await child.exited;
  }
}

async function openWallet(port: number): Promise<Wallet> {
  const playerId = randomUUID();
  const response = await fetch(`http://127.0.0.1:${port}/wallets`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      playerId, initialBalance: { amount: '10000.00', currency: 'BRL' },
    }),
  });
  if (response.status !== 201) throw new Error(`Wallet creation returned ${response.status}`);
  const body = await response.json() as { id: string };
  return { playerId, id: body.id };
}

async function submit(port: number, wallet: Wallet, externalId: string,
  key: string): Promise<RequestResult> {
  const response = await fetch(`http://127.0.0.1:${port}/wagering/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({
      providerId: 'load-test', externalTransactionId: externalId,
      playerId: wallet.playerId, walletId: wallet.id,
      roundId: 'load-round', gameId: 'load-game', kind: 'BET',
      money: { amount: '1.00', currency: 'BRL' },
    }),
  });
  const body = await response.json() as { status?: string; idempotentReplay?: boolean };
  return {
    status: response.status, processed: body.status === 'PROCESSED',
    replay: body.idempotentReplay === true,
  };
}

async function runPhase(requests: number, concurrency: number,
  send: (index: number) => Promise<RequestResult>,
  valid: (result: RequestResult) => boolean): Promise<PhaseResult> {
  const latencies: number[] = [];
  const statusCodes: Record<string, number> = {};
  const errorSamples: string[] = [];
  let next = 0;
  let errors = 0;
  const started = performance.now();
  await Promise.all(Array.from({ length: Math.min(requests, concurrency) }, async () => {
    while (next < requests) {
      const index = next++;
      const requestStart = performance.now();
      try {
        const result = await send(index);
        latencies.push(performance.now() - requestStart);
        statusCodes[result.status] = (statusCodes[result.status] ?? 0) + 1;
        if (!valid(result)) {
          errors += 1;
          if (errorSamples.length < 5) errorSamples.push(`request ${index}: HTTP ${result.status}`);
        }
      } catch (error) {
        latencies.push(performance.now() - requestStart);
        errors += 1;
        if (errorSamples.length < 5) {
          errorSamples.push(`request ${index}: ${error instanceof Error ? error.name : 'unknown error'}`);
        }
      }
    }
  }));
  const durationSeconds = (performance.now() - started) / 1000;
  latencies.sort((a, b) => a - b);
  return {
    requests, concurrency,
    durationSeconds: Math.round(durationSeconds * 100) / 100,
    throughputRps: Math.round(requests / durationSeconds * 100) / 100,
    latencyMs: {
      p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95),
      p99: percentile(latencies, 0.99), max: percentile(latencies, 1),
    },
    statusCodes, errors, errorSamples,
  };
}

async function outboxState(db: Client): Promise<{ pending: number; lagSeconds: number }> {
  const result = await db.query<{ pending: number; lag_seconds: number }>(`
    select count(*)::int as pending,
      coalesce(extract(epoch from now() - min(occurred_at)), 0)::float8 as lag_seconds
    from outbox_messages where published_at is null`);
  return {
    pending: result.rows[0]!.pending,
    lagSeconds: Math.round(result.rows[0]!.lag_seconds * 100) / 100,
  };
}

async function waitForOutbox(db: Client, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await outboxState(db)).pending === 0) return;
    await Bun.sleep(100);
  }
  throw new Error(`Outbox still has ${(await outboxState(db)).pending} unpublished events`);
}

async function queueDepth(sqs: SQSClient, queueUrl: string): Promise<number> {
  const attributes = ['ApproximateNumberOfMessages',
    'ApproximateNumberOfMessagesNotVisible', 'ApproximateNumberOfMessagesDelayed'] as const;
  const response = await sqs.send(new GetQueueAttributesCommand({
    QueueUrl: queueUrl,
    AttributeNames: [...attributes],
  }));
  return attributes.reduce((total, name) => {
    const value = Number(response.Attributes?.[name]);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`SQS did not return a valid ${name} queue attribute`);
    }
    return total + value;
  }, 0);
}

async function readMetricCounts(ports: number[], name: string): Promise<number[]> {
  return Promise.all(ports.map(async (port) => {
    const response = await fetch(`http://127.0.0.1:${port}/metrics`);
    if (!response.ok) throw new Error(`Metrics endpoint returned ${response.status}`);
    const metrics = await response.text();
    const line = metrics.split('\n').find((candidate) => candidate.startsWith(`${name} `));
    const value = Number(line?.slice(name.length + 1));
    if (!line || !Number.isSafeInteger(value) || value < 0) {
      throw new Error(`Metrics endpoint did not return a valid ${name}`);
    }
    return value;
  }));
}

async function readMetric(ports: number[], name: string): Promise<number> {
  return (await readMetricCounts(ports, name)).reduce((total, count) => total + count, 0);
}

interface SqsPhaseResult {
  messages: number;
  uniqueTransactions: number;
  duplicateMessagesSent: number;
  duplicateReplaysObserved: number;
  consumerProcessingCounts: number[];
  consumerRetriesObserved: number;
  wallets: number;
  enqueueSeconds: number;
  durationSeconds: number;
  throughputMessagesPerSecond: number;
  processingLatencyMs: { p50: number; p95: number; p99: number; max: number };
  sendErrors: number;
  dlqMessages: number;
  reconciled: boolean;
}

async function runSqsPhase(
  sqs: SQSClient, db: Client, inputUrl: string, dlqUrl: string,
  wallets: Wallet[], ports: number[], messages: number, concurrency: number, runId: string,
): Promise<SqsPhaseResult> {
  const uniqueCount = Math.max(1, Math.floor(messages * 0.95));
  const operations = Array.from({ length: uniqueCount }, (_, index) => {
    const wallet = wallets[index % wallets.length]!;
    const externalId = `sqs-load-${runId}-${index}`;
    return {
      wallet,
      externalId,
      envelope: {
        messageId: `message-${runId}-${index}`,
        type: 'WagerTransactionRequested',
        occurredAt: new Date().toISOString(),
        data: {
          providerId: 'load-test', externalTransactionId: externalId,
          idempotencyKey: `load-test:${externalId}`,
          playerId: wallet.playerId, walletId: wallet.id,
          roundId: 'load-sqs-round', gameId: 'load-game', kind: 'BET',
          money: { amount: '1.00', currency: 'BRL' },
        },
      },
    };
  });
  const firstSentAt = new Map<string, number>();
  const errorSamples: string[] = [];
  let errors = 0;
  let next = 0;
  const started = performance.now();
  await Promise.all(Array.from({ length: Math.min(messages, concurrency) }, async () => {
    while (next < messages) {
      const index = next++;
      const operation = operations[index % uniqueCount]!;
      if (!firstSentAt.has(operation.externalId)) {
        firstSentAt.set(operation.externalId, Date.now());
      }
      try {
        await sqs.send(new SendMessageCommand({
          QueueUrl: inputUrl,
          MessageBody: JSON.stringify(operation.envelope),
          MessageGroupId: operation.wallet.id,
          // A deduplicação do broker não deve esconder as redeliveries testadas aqui.
          MessageDeduplicationId: randomUUID(),
        }));
      } catch (error) {
        errors += 1;
        if (errorSamples.length < 5) {
          errorSamples.push(`message ${index}: ${error instanceof Error ? error.name : 'unknown error'}`);
        }
      }
    }
  }));
  const enqueueSeconds = (performance.now() - started) / 1000;
  if (errors) throw new Error(`SQS enqueue failed: ${errorSamples.join(', ')}`);

  const deadline = Date.now() + Math.max(60_000, messages * 1_000);
  const observedAt = new Map<string, number>();
  let settled = false;
  while (Date.now() < deadline) {
    const rows = await db.query<{ external_transaction_id: string; status: string }>(`
      select external_transaction_id, status
      from wager_transactions where external_transaction_id like $1`, [`sqs-load-${runId}-%`]);
    const seenAt = Date.now();
    for (const row of rows.rows) {
      if (row.status === 'PROCESSED' && !observedAt.has(row.external_transaction_id)) {
        observedAt.set(row.external_transaction_id, seenAt);
      }
    }
    if (observedAt.size === uniqueCount && rows.rows.length === uniqueCount
      && rows.rows.every((row) => row.status === 'PROCESSED')
      && await queueDepth(sqs, inputUrl) === 0) {
      settled = true;
      break;
    }
    await Bun.sleep(100);
  }
  if (!settled) throw new Error('SQS input load did not drain before the deadline');
  const durationSeconds = (performance.now() - started) / 1000;

  const latencies = [...observedAt].map(([externalId, seenAt]) =>
    seenAt - firstSentAt.get(externalId)!).sort((a, b) => a - b);
  const inbox = await db.query<{ count: number }>(`
    select count(*)::int as count from inbox_messages
    where message_id like $1`, [`message-${runId}-%`]);
  const walletRows = await db.query<{
    id: string; balance: string; ledger: string; entries: number;
  }>(`select w.id::text, w.balance_cents::text as balance,
      coalesce(sum(case when l.direction = 'CREDIT' then l.amount_cents::numeric
        else -l.amount_cents::numeric end), 0)::text as ledger,
      count(l.id)::int as entries
    from wallets w left join wallet_ledger_entries l on l.wallet_id = w.id
    where w.id = ANY($1::uuid[]) group by w.id`, [wallets.map((wallet) => wallet.id)]);
  const reconciled = walletRows.rows.length === wallets.length
    && walletRows.rows.every((row) => {
      const index = wallets.findIndex((wallet) => wallet.id === row.id);
      const count = Math.floor(uniqueCount / wallets.length)
        + (index < uniqueCount % wallets.length ? 1 : 0);
      return index >= 0 && row.balance === row.ledger
        && row.balance === (1_000_000n - BigInt(count) * 100n).toString()
        && row.entries === count + 1;
    });
  const dlqMessages = await queueDepth(sqs, dlqUrl);
  const duplicateReplaysObserved = await readMetric(ports,
    'jungle_duplicate_messages_total{source="sqs"}');
  const consumerProcessingCounts = await readMetricCounts(ports,
    'jungle_wager_processing_seconds_count');
  const consumerRetriesObserved = await readMetric(ports, 'jungle_sqs_retries_total');
  return {
    messages, uniqueTransactions: observedAt.size,
    duplicateMessagesSent: messages - uniqueCount, duplicateReplaysObserved,
    consumerProcessingCounts, consumerRetriesObserved,
    wallets: wallets.length,
    enqueueSeconds: Math.round(enqueueSeconds * 100) / 100,
    durationSeconds: Math.round(durationSeconds * 100) / 100,
    throughputMessagesPerSecond: Math.round(messages / durationSeconds * 100) / 100,
    processingLatencyMs: {
      p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95),
      p99: percentile(latencies, 0.99), max: percentile(latencies, 1),
    },
    sendErrors: errors, dlqMessages,
    reconciled: reconciled && inbox.rows[0]?.count === uniqueCount
      && duplicateReplaysObserved === messages - uniqueCount,
  };
}

async function main(): Promise<void> {
  const base = process.env.TEST_DATABASE_URL;
  if (!base) throw new Error('TEST_DATABASE_URL is required for an isolated local load test');
  const baseUrl = new URL(base);
  if (!['postgres', 'localhost', '127.0.0.1'].includes(baseUrl.hostname)) {
    throw new Error('Load tests require the local PostgreSQL service');
  }
  const sqsEndpoint = new URL(process.env.SQS_ENDPOINT ?? 'http://localhost:4566');
  if (!['ministack', 'localhost', '127.0.0.1'].includes(sqsEndpoint.hostname)) {
    throw new Error('Load tests require the local MiniStack service');
  }
  const requests = boundedInteger('LOAD_REQUESTS', 300, 50, 2000);
  const concurrency = boundedInteger('LOAD_CONCURRENCY', 24, 1, 64);
  const walletCount = boundedInteger('LOAD_WALLETS', 24, 2, 64);
  const replayCount = boundedInteger('LOAD_REPLAYS', 50, 2, 200);
  const sqsMessages = boundedInteger('LOAD_SQS_MESSAGES', 120, 20, 2000);
  const sqsConcurrency = boundedInteger('LOAD_SQS_CONCURRENCY', 16, 1, 64);
  const runId = randomUUID();
  const databaseName = `load_${runId.replaceAll('-', '')}`;
  const adminUrl = new URL(baseUrl);
  adminUrl.pathname = '/postgres';
  const testUrl = new URL(baseUrl);
  testUrl.pathname = `/${databaseName}`;
  const eventQueueName = `load-events-${runId}.fifo`;
  const inputQueueName = `load-wagers-${runId}.fifo`;
  const dlqQueueName = `load-wagers-dlq-${runId}.fifo`;
  const admin = new Client({ connectionString: adminUrl.toString() });
  const sqs = new SQSClient({
    region: process.env.AWS_REGION ?? 'us-east-1', endpoint: sqsEndpoint.toString(),
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
    },
  });
  let db: Client | undefined;
  let queueUrl: string | undefined;
  let inputQueueUrl: string | undefined;
  let dlqQueueUrl: string | undefined;
  let databaseCreated = false;
  let failure: unknown;
  const children: Child[] = [];
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    databaseCreated = true;
    const orm = await MikroORM.init({
      clientUrl: testUrl.toString(), entities: [],
      discovery: { warnWhenNoEntities: false }, extensions: [Migrator],
      migrations: { path: './migrations', pathTs: './migrations', snapshot: false },
    });
    try { await orm.migrator.up(); } finally { await orm.close(true); }
    db = new Client({ connectionString: testUrl.toString() });
    await db.connect();
    const queue = await sqs.send(new CreateQueueCommand({
      QueueName: eventQueueName, Attributes: { FifoQueue: 'true' },
    }));
    if (!queue.QueueUrl) throw new Error('MiniStack did not create the events queue');
    queueUrl = queue.QueueUrl;
    const ports: number[] = [];
    while (ports.length < 3) {
      const port = await freePort();
      if (!ports.includes(port)) ports.push(port);
    }
    for (const port of ports) {
      children.push(await startProcess(port, testUrl.toString(), eventQueueName));
    }
    const warmupWallet = await openWallet(ports[0]!);
    const warmup = await runPhase(10, 2, (index) => submit(ports[index % 3]!,
      warmupWallet, `warmup-${runId}-${index}`, `warmup-${runId}-${index}`),
    (result) => result.status === 201 && result.processed);
    if (warmup.errors) throw new Error(`Warmup failed: ${warmup.errorSamples.join(', ')}`);
    await waitForOutbox(db, 15_000);

    const hotWallet = await openWallet(ports[0]!);
    const wideWallets = await Promise.all(Array.from({ length: walletCount }, (_, index) =>
      openWallet(ports[index % 3]!)));
    const replayWallet = await openWallet(ports[0]!);
    await waitForOutbox(db, 15_000);

    const hot = await runPhase(requests, concurrency, (index) =>
      submit(ports[index % 3]!, hotWallet,
        `hot-${runId}-${index}`, `hot-${runId}-${index}`),
    (result) => result.status === 201 && result.processed);
    const outboxAfterHot = await outboxState(db);
    const distributed = await runPhase(requests, concurrency, (index) =>
      submit(ports[index % 3]!, wideWallets[index % walletCount]!,
        `wide-${runId}-${index}`, `wide-${runId}-${index}`),
    (result) => result.status === 201 && result.processed);
    const replayId = `replay-${runId}`;
    const replay = await runPhase(replayCount, Math.min(concurrency, replayCount), (index) =>
      submit(ports[index % 3]!, replayWallet, replayId, replayId),
    (result) => result.processed && (result.status === 201 ||
      result.status === 200 && result.replay));
    const outboxAfterLoad = await outboxState(db);
    await waitForOutbox(db, 90_000);
    const httpLockConflicts = await readMetric(ports, 'jungle_lock_conflicts_total');

    const sqsWallets = await Promise.all(Array.from({ length: walletCount }, (_, index) =>
      openWallet(ports[index % 3]!)));
    await waitForOutbox(db, 90_000);
    const dlq = await sqs.send(new CreateQueueCommand({
      QueueName: dlqQueueName, Attributes: { FifoQueue: 'true' },
    }));
    if (!dlq.QueueUrl) throw new Error('MiniStack did not create the DLQ');
    dlqQueueUrl = dlq.QueueUrl;
    const dlqAttributes = await sqs.send(new GetQueueAttributesCommand({
      QueueUrl: dlqQueueUrl, AttributeNames: ['QueueArn'],
    }));
    if (!dlqAttributes.Attributes?.QueueArn) throw new Error('MiniStack did not return the DLQ ARN');
    const input = await sqs.send(new CreateQueueCommand({
      QueueName: inputQueueName,
      Attributes: {
        FifoQueue: 'true', VisibilityTimeout: '60',
        RedrivePolicy: JSON.stringify({
          deadLetterTargetArn: dlqAttributes.Attributes.QueueArn, maxReceiveCount: 5,
        }),
      },
    }));
    if (!input.QueueUrl) throw new Error('MiniStack did not create the input queue');
    inputQueueUrl = input.QueueUrl;

    await Promise.all(children.map(stopProcess));
    children.length = 0;
    for (const port of ports) {
      children.push(await startProcess(port, testUrl.toString(), eventQueueName,
        { inputName: inputQueueName, dlqName: dlqQueueName }));
    }
    const sqsInput = await runSqsPhase(sqs, db, inputQueueUrl, dlqQueueUrl,
      sqsWallets, ports, sqsMessages, sqsConcurrency, runId);
    const outboxAfterSqs = await outboxState(db);
    await waitForOutbox(db, 90_000);

    const walletRows = await db.query<{
      id: string; balance: string; ledger: string; entries: number;
    }>(`
      select w.id::text, w.balance_cents::text as balance,
        coalesce(sum(case when l.direction = 'CREDIT' then l.amount_cents
          else -l.amount_cents end), 0)::text as ledger,
        count(l.id)::int as entries
      from wallets w left join wallet_ledger_entries l on l.wallet_id = w.id
      group by w.id, w.balance_cents`);
    const expectedOperations = new Map<string, number>([
      [warmupWallet.id, 10], [hotWallet.id, requests], [replayWallet.id, 1],
      ...wideWallets.map((wallet, index): [string, number] => [wallet.id,
        Math.floor(requests / walletCount) + (index < requests % walletCount ? 1 : 0)]),
      ...sqsWallets.map((wallet, index): [string, number] => [wallet.id,
        Math.floor(sqsInput.uniqueTransactions / sqsWallets.length)
          + (index < sqsInput.uniqueTransactions % sqsWallets.length ? 1 : 0)]),
    ]);
    const reconciled = walletRows.rows.length === expectedOperations.size
      && walletRows.rows.every((row) => {
        const count = expectedOperations.get(row.id);
        return count !== undefined && row.balance === row.ledger
          && row.balance === (1_000_000n - BigInt(count) * 100n).toString()
          && row.entries === count + 1;
      });
    const replayRows = await db.query<{ transactions: number; ledger_entries: number }>(`
      select count(distinct t.id)::int as transactions, count(l.id)::int as ledger_entries
      from wager_transactions t left join wallet_ledger_entries l on l.transaction_id = t.id
      where t.external_transaction_id = $1`, [replayId]);
    const publication = await db.query<{
      published: number; p95_seconds: number; p99_seconds: number; max_seconds: number;
    }>(`
      select count(*)::int as published,
        coalesce(percentile_cont(0.95) within group (order by
          extract(epoch from (published_at - occurred_at))), 0)::float8 as p95_seconds,
        coalesce(percentile_cont(0.99) within group (order by
          extract(epoch from (published_at - occurred_at))), 0)::float8 as p99_seconds,
        coalesce(max(extract(epoch from (published_at - occurred_at))), 0)::float8 as max_seconds
      from outbox_messages where published_at is not null`);
    const lockConflicts = httpLockConflicts
      + await readMetric(ports, 'jungle_lock_conflicts_total');
    const expectedEvents = 2 * (expectedOperations.size + 10 + 2 * requests + 1
      + sqsInput.uniqueTransactions);
    const result = {
      environment: { bun: Bun.version, processes: children.length,
        postgres: '17-alpine', sqs: 'MiniStack FIFO', database: 'disposable',
        eventQueue: 'disposable' },
      configuration: { requestsPerScenario: requests, concurrency,
        distributedWallets: walletCount, parallelReplays: replayCount,
        warmupRequests: 10, sqsMessages, sqsConcurrency, amount: 'BRL 1.00' },
      phases: { hotWallet: hot, distributedWallets: distributed,
        idempotentReplay: replay, sqsInput },
      outbox: { afterHot: outboxAfterHot, afterLoad: outboxAfterLoad,
        afterSqs: outboxAfterSqs,
        afterDrain: await outboxState(db), publication: publication.rows[0] },
      lockConflicts, walletCount: walletRows.rows.length,
      expectedEvents, reconciled,
      replayEffect: replayRows.rows[0],
    };
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (hot.errors || distributed.errors || replay.errors || sqsInput.sendErrors
      || sqsInput.consumerProcessingCounts.some((count) => count === 0)
      || sqsInput.dlqMessages || !sqsInput.reconciled || !reconciled
      || replayRows.rows[0]?.transactions !== 1 || replayRows.rows[0]?.ledger_entries !== 1
      || publication.rows[0]?.published !== expectedEvents) {
      throw new Error('Load test detected an error or a broken financial invariant');
    }
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const cleanupErrors: string[] = [];
    const cleanup = async (label: string, action: () => Promise<unknown>): Promise<void> => {
      try { await action(); }
      catch { cleanupErrors.push(label); }
    };
    await cleanup('stop processes', () => Promise.all(children.map(stopProcess)));
    if (queueUrl) {
      await cleanup('delete events queue', () =>
        sqs.send(new DeleteQueueCommand({ QueueUrl: queueUrl })));
    }
    if (inputQueueUrl) {
      await cleanup('delete input queue', () =>
        sqs.send(new DeleteQueueCommand({ QueueUrl: inputQueueUrl })));
    }
    if (dlqQueueUrl) {
      await cleanup('delete DLQ', () =>
        sqs.send(new DeleteQueueCommand({ QueueUrl: dlqQueueUrl })));
    }
    sqs.destroy();
    const connection = db;
    if (connection) await cleanup('close test connection', () => connection.end());
    if (databaseCreated) {
      await cleanup('drop disposable database', () =>
        admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`));
    }
    await cleanup('close admin connection', () => admin.end());
    if (cleanupErrors.length) {
      const message = `Load test cleanup failed: ${cleanupErrors.join(', ')}`;
      if (failure === undefined) throw new Error(message);
      process.stderr.write(`${message}\n`);
    }
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Load test failed'}\n`);
  process.exitCode = 1;
});
