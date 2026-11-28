# Jungle Wagering Processor

Implementação incremental do [desafio](desafio.md). A [spec aprovada](.spec/distributed-wagering/spec.md) define os contratos e invariantes; o [plano](PLANO.md) divide a entrega em commits verificáveis.

## Estado atual

O primeiro incremento prepara NestJS, TypeScript estrito, Bun e Docker Compose com PostgreSQL e três filas SQS no MiniStack. API financeira, migrations e workers entram nos próximos incrementos. O app ainda não expõe endpoints.

## Requisitos

- Docker com Compose e acesso ao daemon.
- Bun 1.x somente para executar comandos fora dos containers. O container da aplicação já usa Bun 1.x.

## Iniciar e verificar o ambiente

```sh
docker compose up --build -d
docker compose ps
docker compose exec app bun run typecheck
docker compose exec app bun run check:dependencies
```

O último comando verifica `SELECT 1` no PostgreSQL e a existência das três filas SQS. A inicialização das filas é idempotente. Para acompanhar logs ou encerrar:

```sh
docker compose logs -f app queue-init
docker compose down
```

Para desenvolvimento fora do container, copie `.env.example` para `.env`, execute `bun install --frozen-lockfile` e carregue as variáveis antes de `bun run dev`. O lockfile Bun é versionado. O MiniStack foi escolhido porque a imagem atual do LocalStack exige um token de licença para iniciar; o desafio aceita ambos os emuladores.

## Próximos incrementos

Domínio monetário, schema com constraints, API, idempotência, inbox/outbox, testes de concorrência e observabilidade seguem a ordem de [PLANO.md](PLANO.md). Autenticação externa está fora do prazo e será documentada como ponto de extensão em `ARCHITECTURE.md`.
