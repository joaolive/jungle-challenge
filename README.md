# Jungle Wagering Processor

Implementação incremental do [desafio](desafio.md). A [spec aprovada](.spec/distributed-wagering/spec.md) define os contratos e invariantes; o [plano](PLANO.md) divide a entrega em commits verificáveis.

## Estado atual

NestJS, Bun, PostgreSQL, MiniStack, domínio financeiro e migrations estão implementados. A API abre e consulta wallets, lista o ledger com cursor e reconcilia o saldo a partir de um snapshot consistente. `POST /wagering/transactions` processa `BET`, `WIN`, `LOSS`, `REFUND` e `ROLLBACK` com idempotência persistida, lock da wallet, ledger e outbox atômicos. Referências fora de ordem são retomadas por um worker com backoff e prazo de 24 horas. O publicador da outbox envia eventos para `wager-events.fifo`, com reserva temporária no PostgreSQL, retry e retomada por outra instância. O consumidor SQS entra no próximo incremento.

## Requisitos

- Docker com Compose e acesso ao daemon.
- Bun 1.x somente para executar comandos fora dos containers. O container da aplicação já usa Bun 1.x.

## Iniciar e verificar o ambiente

```sh
docker compose up --build -d
docker compose ps
docker compose exec app bun run typecheck
docker compose exec app bun run check:dependencies
docker compose exec app bun test
```

O serviço `migrate` aplica migrations reversíveis antes de iniciar a aplicação. `check:dependencies` verifica `SELECT 1` no PostgreSQL e a existência das três filas SQS. Os testes de integração criam e removem um schema descartável no PostgreSQL local. A inicialização das filas é idempotente.

O publicador da outbox roda ao iniciar a aplicação e consulta eventos pendentes a cada segundo. `OUTBOX_PUBLISHER_ENABLED=0` desliga somente esse worker; `OUTBOX_PUBLISHER_POLL_MS` ajusta o intervalo e `EVENTS_QUEUE_NAME` seleciona a fila de eventos. Mensagens usam o `eventId` como chave de deduplicação FIFO e o ID da wallet como grupo.

`GET /health/live` informa se o processo responde. `GET /health/ready` verifica PostgreSQL e as três filas no MiniStack; responde `503` quando uma dependência não está disponível.

Para acompanhar logs ou encerrar:

```sh
docker compose logs -f app queue-init
docker compose down
```

Para desenvolvimento fora do container, copie `.env.example` para `.env`, execute `bun install --frozen-lockfile` e carregue as variáveis antes de `bun run dev`. O lockfile Bun é versionado. O MiniStack foi escolhido porque a imagem atual do LocalStack exige um token de licença para iniciar; o desafio aceita ambos os emuladores.

## Próximos incrementos

O caso de uso financeiro já registra a inbox na mesma transação SQL quando recebe um contexto de entrega SQS. Consumidor SQS, testes de falha e observabilidade seguem a ordem de [PLANO.md](PLANO.md). Autenticação externa está fora do prazo e será documentada como ponto de extensão em `ARCHITECTURE.md`.
