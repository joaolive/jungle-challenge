# Jungle Wagering Processor

Implementação incremental do [desafio](desafio.md). A [spec aprovada](.spec/distributed-wagering/spec.md) define os contratos e invariantes; o [plano](PLANO.md) divide a entrega em commits verificáveis.

## Estado atual

NestJS, Bun, PostgreSQL, MiniStack, domínio financeiro e migrations estão implementados. A API abre e consulta wallets, lista o ledger com cursor e reconcilia o saldo a partir de um snapshot consistente. `POST /wagering/transactions` processa `BET`, `WIN`, `LOSS`, `REFUND` e `ROLLBACK` com idempotência persistida, lock da wallet, ledger e outbox atômicos. Referências fora de ordem são retomadas por um worker com backoff e prazo de 24 horas. O publicador da outbox envia eventos para `wager-events.fifo`, com reserva temporária no PostgreSQL, retry e retomada por outra instância. O consumidor de `wager-transactions.fifo` usa o mesmo caso de uso da API, registra inbox no commit financeiro, confirma após o commit e envia mensagens inválidas à DLQ.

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

O serviço `migrate` aplica migrations reversíveis antes de iniciar a aplicação. `check:dependencies` verifica `SELECT 1` no PostgreSQL e a existência das três filas SQS. Os testes de integração criam e removem bancos ou schemas descartáveis no PostgreSQL local. A inicialização das filas é idempotente. As portas do Compose ficam vinculadas a `127.0.0.1`, para uso somente na máquina de desenvolvimento.

O publicador da outbox roda ao iniciar a aplicação e consulta eventos pendentes a cada segundo. `OUTBOX_PUBLISHER_ENABLED=0` desliga somente esse worker; `OUTBOX_PUBLISHER_POLL_MS` ajusta o intervalo e `EVENTS_QUEUE_NAME` seleciona a fila de eventos. Mensagens usam o `eventId` como chave de deduplicação FIFO e o ID da wallet como grupo.

O consumidor SQS também inicia com a aplicação. `SQS_CONSUMER_ENABLED=0` desliga somente esse worker, `SQS_CONSUMER_POLL_MS` ajusta o intervalo, e `SQS_INPUT_QUEUE_NAME`/`SQS_DLQ_QUEUE_NAME` selecionam as filas. Erros transitórios deixam a mensagem sem ack e ajustam a visibilidade com backoff; a política de redrive da fila limita as tentativas a cinco. Durante o processamento, um heartbeat renova a visibilidade a cada 20 segundos (`SQS_VISIBILITY_HEARTBEAT_MS`). O processo aguarda o trabalho em andamento ao receber `SIGTERM`.

`GET /health/live` informa se o processo responde. `GET /health/ready` verifica PostgreSQL e as três filas no MiniStack; responde `503` quando uma dependência não está disponível.

`GET /metrics` expõe contagens persistidas de transações por status, retries de outbox e referências pendentes, lag da outbox e contadores locais de duplicatas HTTP/SQS, tentativas SQS, DLQ e conflitos de lock. A latência de processamento é exposta como histograma. As métricas usam apenas rótulos fixos; em várias instâncias, agregue os contadores locais no coletor.

Os logs operacionais são JSON e incluem IDs de correlação, mensagem, transação e wallet quando disponíveis. Não registram montantes, saldos nem corpos de mensagem. `LOG_ENABLED=0` desliga esses logs, principalmente para execução dos testes.

A suíte de integração inicia três processos Bun independentes sobre um banco descartável. Ela verifica concorrência na mesma wallet, progresso em wallets distintas e publicação dos eventos pendentes por uma instância substituta após encerrar a primeira.

Para acompanhar logs ou encerrar:

```sh
docker compose logs -f app queue-init
docker compose down
```

Para desenvolvimento fora do container, copie `.env.example` para `.env`, execute `bun install --frozen-lockfile` e carregue as variáveis antes de `bun run dev`. O lockfile Bun é versionado. O MiniStack foi escolhido porque a imagem atual do LocalStack exige um token de licença para iniciar; o desafio aceita ambos os emuladores.

## Próximos incrementos

Testes de falha e documentação final seguem a ordem de [PLANO.md](PLANO.md). Autenticação externa está fora do prazo e será documentada como ponto de extensão em `ARCHITECTURE.md`.
