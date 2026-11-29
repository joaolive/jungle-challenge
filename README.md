# Jungle Wagering Processor

Implementação incremental do [desafio](desafio.md). A [spec aprovada](.spec/distributed-wagering/spec.md) define os contratos e invariantes; o [plano](PLANO.md) divide a entrega em commits verificáveis.

## Estado atual

NestJS, Bun, PostgreSQL, MiniStack, domínio financeiro e migrations estão implementados. A API abre e consulta wallets, lista o ledger com cursor e reconcilia o saldo a partir de um snapshot consistente. `POST /wagering/transactions` processa `BET`, `WIN`, `LOSS`, `REFUND` e `ROLLBACK` com idempotência persistida, lock da wallet, ledger e outbox atômicos. Referências fora de ordem são retomadas por um worker com backoff e prazo de 24 horas. O publicador da outbox envia eventos para `wager-events.fifo`, com reserva temporária no PostgreSQL, retry e retomada por outra instância. O consumidor de `wager-transactions.fifo` usa o mesmo caso de uso da API, registra inbox no commit financeiro, confirma após o commit e envia mensagens inválidas à DLQ.

## Requisitos

- Docker com Compose e acesso ao daemon.
- Bun 1.x somente para executar comandos fora dos containers. O container da aplicação já usa Bun 1.4.5.

## Iniciar e verificar o ambiente

```sh
docker compose up --build -d
docker compose ps
docker compose exec app bun run typecheck
docker compose exec app bun run check:dependencies
docker compose exec app bun audit
docker compose exec app bun test
```

O [teste de carga local](LOAD_TEST.md) roda com `docker compose exec -T app bun run test:load`. Ele usa banco e fila descartáveis, três processos e publica resultados de throughput, latência, erros, conflitos, lag da outbox e reconciliação.

O serviço `migrate` aplica migrations reversíveis antes de iniciar a aplicação. `check:dependencies` verifica `SELECT 1` no PostgreSQL e a existência das três filas SQS configuradas. Os testes de integração criam e removem bancos ou schemas descartáveis no PostgreSQL local. A inicialização das filas é idempotente e aceita `SQS_INPUT_QUEUE_NAME`, `SQS_DLQ_QUEUE_NAME` e `EVENTS_QUEUE_NAME`; defina essas variáveis antes de `docker compose up` para passá-las ao inicializador e à aplicação. As portas do Compose ficam vinculadas a `127.0.0.1`, para uso somente na máquina de desenvolvimento.

Para experimentar a API, crie uma wallet e use o `id` retornado na aposta:

```sh
curl -sS -X POST http://127.0.0.1:3000/wallets \
  -H 'Content-Type: application/json' \
  -d '{"playerId":"11111111-1111-4111-8111-111111111111","initialBalance":{"amount":"100.00","currency":"BRL"}}'

curl -sS -X POST http://127.0.0.1:3000/wagering/transactions \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: demo-bet-1' \
  -d '{"providerId":"demo","externalTransactionId":"demo-bet-1","playerId":"11111111-1111-4111-8111-111111111111","walletId":"COLE_O_ID_DA_WALLET","roundId":"round-1","gameId":"game-1","kind":"BET","money":{"amount":"80.00","currency":"BRL"}}'
```

Repetir o segundo comando com a mesma chave e payload retorna o resultado original com `idempotentReplay: true`. Usar a mesma chave com outro valor retorna `409`. Os [contratos e códigos HTTP](ARCHITECTURE.md#api-e-falhas) estão documentados na arquitetura.

O publicador da outbox roda ao iniciar a aplicação e consulta eventos pendentes a cada segundo. `OUTBOX_PUBLISHER_ENABLED=0` desliga somente esse worker; `OUTBOX_PUBLISHER_POLL_MS` ajusta o intervalo e `EVENTS_QUEUE_NAME` seleciona a fila de eventos. Eventos da mesma wallet são publicados na ordem da posição persistida. Mensagens usam o `eventId` como chave de deduplicação FIFO e o ID da wallet como grupo.

O consumidor SQS também inicia com a aplicação. `SQS_CONSUMER_ENABLED=0` desliga somente esse worker, `SQS_CONSUMER_POLL_MS` ajusta o intervalo, e `SQS_INPUT_QUEUE_NAME`/`SQS_DLQ_QUEUE_NAME` selecionam as filas. Erros transitórios deixam a mensagem sem ack e ajustam a visibilidade com backoff; `SQS_RETRY_BASE_SECONDS` controla a base, com padrão de 2 segundos. A política de redrive da fila limita as tentativas a cinco. Durante o processamento, um heartbeat renova a visibilidade a cada 20 segundos (`SQS_VISIBILITY_HEARTBEAT_MS`). Ao receber `SIGTERM`, o processo aguarda até 10 segundos e devolve a visibilidade de mensagens não confirmadas; `SQS_SHUTDOWN_GRACE_MS` ajusta esse prazo.

`GET /health/live` informa se o processo responde. `GET /health/ready` verifica PostgreSQL com prazo de dois segundos e os atributos das três filas configuradas no MiniStack; responde `503` quando uma dependência não está disponível. Erros de conexão PostgreSQL nas rotas financeiras também retornam `503`; deadlock e serialização repetem a transação até duas vezes com jitter.

`GET /metrics` expõe gauges persistidos do estado atual, contadores históricos de transição por status, retries de outbox e referências pendentes, lag da outbox e contadores locais de duplicatas HTTP/SQS, tentativas SQS, DLQ e conflitos de lock. A latência de processamento é exposta como histograma. As métricas usam apenas rótulos fixos; em várias instâncias, agregue os contadores locais no coletor.

Os logs operacionais são JSON e incluem IDs de correlação, mensagem, transação e wallet quando disponíveis. Não registram montantes, saldos nem corpos de mensagem. Uma divergência na reconciliação gera alerta e métrica. `LOG_ENABLED=0` desliga esses logs, principalmente para execução dos testes.

A suíte de integração inicia três processos Bun independentes sobre um banco descartável. Ela verifica concorrência na mesma wallet, progresso em wallets distintas e publicação dos eventos pendentes por uma instância substituta após encerrar a primeira. Outro teste mata um consumidor Bun após o commit e antes do ack e comprova que a redelivery não cria um segundo débito.

Para acompanhar logs ou encerrar:

```sh
docker compose logs -f app queue-init
docker compose down
```

Para desenvolvimento fora do container, copie `.env.example` para `.env`, execute `bun install --frozen-lockfile` e carregue as variáveis antes de `bun run dev`. O lockfile Bun é versionado. O MiniStack foi escolhido porque a imagem atual do LocalStack exige um token de licença para iniciar; o desafio aceita ambos os emuladores.

## Demonstração curta para a apresentação

Após `docker compose up --build -d`, execute os cenários abaixo. Cada teste cria recursos descartáveis no PostgreSQL/MiniStack e os remove ao terminar:

```sh
docker compose exec -T app bun test src/infrastructure/http/wager-http.integration.test.ts \
  -t 'two BETs of 80 against 100 leave one debit and balance 20'
docker compose exec -T app bun test src/infrastructure/http/wager-http.integration.test.ts \
  -t '50 parallel replays create one transaction and no extra ledger'
docker compose exec -T app bun test src/infrastructure/processes/three-instances.integration.test.ts \
  -t 'serialize competing bets against one wallet'
docker compose exec -T app bun test src/infrastructure/workers/sqs-wager-consumer.integration.test.ts \
  -t 'a killed worker after commit and before ack redelivers without a second debit'
```

Os resultados esperados são, nessa ordem: duas apostas de R$ 80 sobre R$ 100 deixam saldo de R$ 20 e um débito; 50 envios iguais produzem uma transação; três processos disputam a mesma wallet sem saldo negativo; e uma mensagem reenviada após a morte do worker não repete o débito. O [diagrama e as decisões de arquitetura](ARCHITECTURE.md#escopo-e-execução) mostram onde entram o lock da wallet, a inbox e a outbox. Para demonstrar volume, execute `docker compose exec -T app bun run test:load` e compare com o [resultado de referência](LOAD_TEST.md).

## Documentação e limites

As decisões, a taxonomia de falhas e as limitações estão em [ARCHITECTURE.md](ARCHITECTURE.md). A comparação com a spec aprovada está em [.spec/distributed-wagering/drift.md](.spec/distributed-wagering/drift.md); os achados e as correções verificadas estão em [CODE_REVIEW.md](CODE_REVIEW.md) e [SECURITY_REVIEW.md](SECURITY_REVIEW.md). Os três desvios financeiros da revisão completa foram corrigidos. **A API não autentica provedores ou titulares nesta demonstração e não deve receber tráfego público ou dados reais.**
