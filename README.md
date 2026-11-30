# Jungle Wagering Processor

Serviço para processar transações de apostas recebidas por HTTP ou SQS. Mantém saldo e ledger consistentes mesmo com requisições concorrentes, mensagens duplicadas e falhas entre o commit e a publicação de eventos.

**Stack:** Bun 1.x, TypeScript, NestJS, MikroORM, PostgreSQL 17, SQS via MiniStack e Docker Compose.

## Executar

É necessário ter Docker e Docker Compose. O Bun já está incluído na imagem da aplicação.

```sh
docker compose up --build -d
docker compose exec -T app bun run check:dependencies
curl -sS http://127.0.0.1:3000/health/ready
```

O Compose cria as filas, aplica as migrations e inicia a API em `http://127.0.0.1:3000`. PostgreSQL e MiniStack também ficam acessíveis apenas em `127.0.0.1`. Para acompanhar a aplicação ou encerrar o ambiente:

```sh
docker compose logs -f app
docker compose down
```

## API

| Método e rota | Função |
|---|---|
| `POST /wallets` | Criar wallet; saldo inicial positivo gera `OPENING` e crédito no ledger. |
| `GET /wallets/:id` | Consultar saldo e versão. |
| `GET /wallets/:id/ledger?limit=50&cursor=...` | Consultar lançamentos com paginação. |
| `POST /wallets/:id/reconciliation` | Comparar saldo e ledger; retorna `walletId`, saldos, diferença, `consistent` e `checkedEntries`. |
| `POST /wagering/transactions` | Processar `BET`, `WIN`, `LOSS`, `REFUND` ou `ROLLBACK`. |
| `GET /wagering/transactions/:id` | Consultar uma transação pelo ID interno. |
| `GET /providers/:providerId/wagering/transactions/:externalId` | Consultar uma transação pelo ID do provedor. |
| `GET /health/live`, `GET /health/ready` | Verificar processo e dependências. |
| `GET /metrics` | Consultar métricas Prometheus, incluindo conflitos de lock e profundidade da DLQ. |

Valores monetários entram e saem como strings decimais de duas casas. Esta configuração aceita `BRL`.

### Exemplo: criar uma wallet e apostar

```sh
curl -sS -X POST http://127.0.0.1:3000/wallets \
  -H 'Content-Type: application/json' \
  -d '{"playerId":"11111111-1111-4111-8111-111111111111","initialBalance":{"amount":"100.00","currency":"BRL"}}'
```

Use o `id` retornado como `WALLET_ID` no comando seguinte:

```sh
WALLET_ID='id-retornado-pelo-comando-anterior'

curl -sS -X POST http://127.0.0.1:3000/wagering/transactions \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: demo:bet-1' \
  -d "{\"providerId\":\"demo\",\"externalTransactionId\":\"bet-1\",\"playerId\":\"11111111-1111-4111-8111-111111111111\",\"walletId\":\"$WALLET_ID\",\"roundId\":\"round-1\",\"gameId\":\"game-1\",\"kind\":\"BET\",\"money\":{\"amount\":\"80.00\",\"currency\":\"BRL\"}}"
```

A aposta retorna `PROCESSED` e saldo de `20.00 BRL`. Repetir o mesmo comando devolve o resultado original com `idempotentReplay: true`; reutilizar a chave com outro payload retorna `409`. Uma operação rejeitada por regra de negócio retorna `422` com `failureCode`; uma referência ainda ausente retorna `202` e é retomada pelo worker. Os demais códigos e contratos estão em [ARCHITECTURE.md](ARCHITECTURE.md#api-e-falhas).

## Processamento assíncrono

O consumidor lê `wager-transactions.fifo` e executa o mesmo caso de uso da API. Inbox, transação, saldo, ledger e outbox são gravados no mesmo commit. A mensagem de entrada só recebe ack depois do commit; falhas transitórias são reenviadas e mensagens inválidas vão para `wager-transactions-dlq.fifo`.

O publicador envia eventos confirmados da outbox para `wager-events.fifo`. Eventos podem ser publicados novamente após uma falha; consumidores devem deduplicar pelo `eventId`. Referências recebidas fora de ordem ficam pendentes e são reavaliadas com backoff por até 24 horas. Uma falha em um item é reagendada sem interromper os demais do lote.

Os nomes das filas podem ser definidos antes de subir o Compose com `SQS_INPUT_QUEUE_NAME`, `SQS_DLQ_QUEUE_NAME` e `EVENTS_QUEUE_NAME`. Para executar a aplicação fora do container, use [.env.example](.env.example), `bun install --frozen-lockfile` e `bun run dev`.

## Verificação e diagnóstico

```sh
docker compose exec -T app bun run typecheck
docker compose exec -T app bun test
docker compose exec -T app bun run test:properties
docker compose exec -T app bun run test:load
docker compose exec -T app bun audit
```

Os testes de integração usam PostgreSQL e MiniStack em containers, com bancos e filas descartáveis. `test:properties` usa uma semente fixa para os dados gerados e confere saldo, ledger e idempotência sob concorrência; a ordem efetiva das operações pode variar. O [teste de carga](LOAD_TEST.md) executa três processos, inclui entrada HTTP e SQS e registra throughput, latência, erros, conflitos, lag da outbox e reconciliação. Para diagnóstico em execução, use `/health/live`, `/health/ready`, `/metrics` e `docker compose logs app`. A métrica `jungle_dlq_depth` inclui o redrive nativo; se a consulta ao SQS falhar, `jungle_dlq_probe_success` vale `0` e as demais métricas continuam disponíveis.

## Limitação de acesso

Esta configuração não autentica provedores nem titulares. Use-a apenas em ambiente local ou isolado, sem dados reais. O ponto de extensão e o desenho para integrar um provedor de identidade estão em [ARCHITECTURE.md](ARCHITECTURE.md#limitações-e-próximas-decisões).
