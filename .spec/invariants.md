# Invariantes do processador de apostas

Fonte: `desafio.md`. As regras vivem em `src/domain`, `src/application`, `src/infrastructure` e nas migrations versionadas; os testes de integração exercitam PostgreSQL e MiniStack reais.

- Dinheiro entra e sai como string decimal de duas casas; aritmética nunca usa `number`, `float` ou `double` (domínio `Money`, contratos e colunas `bigint` de centavos).
- Operações monetárias entre moedas diferentes falham; wallet e transação usam a mesma moeda (domínio, caso de uso e schema).
- Uma wallet por `(player_id, currency)` e saldo sempre não negativo (constraint e transação SQL).
- Toda mudança de saldo tem exatamente um lançamento no ledger e todo lançamento corresponde a uma mudança de saldo; saldo persistido é igual à soma do ledger (domínio calcula, transação persiste, trigger diferida valida a sequência incremental, reconciliação soma o histórico).
- Ledger é append-only; `UPDATE` e `DELETE` são bloqueados pelo banco (trigger).
- No máximo um lançamento por `(wallet_id, transaction_id)` (índice único).
- `version` da wallet começa em 1 e cresce apenas quando o saldo muda (domínio calcula, trigger rejeita persistência inválida).
- A mesma idempotency key com o mesmo payload retorna o resultado original; com payload diferente gera conflito (índice único e hash canônico persistido).
- `(provider_id, external_transaction_id)` identifica uma operação de forma única (índice único).
- `PROCESSED`, `REJECTED` e `FAILED` são estados terminais (domínio e transições persistidas sob lock).
- `OPENING` só nasce internamente ao criar wallet; crédito inicial, ledger e wallet são atômicos (caso de uso e transação SQL).
- `BET` sem saldo e reversão que causaria saldo negativo são rejeições distintas, auditáveis e sem lançamento (domínio e caso de uso).
- Referências de reversão pertencem ao mesmo provider, player, wallet, moeda e rodada; valor é igual; apenas tipos permitidos podem ser revertidos; no máximo uma reversão processada por referência, inclusive entre `REFUND` e `ROLLBACK` da mesma `BET` (domínio, lock da wallet e índice parcial).
- Operações que movimentam saldo têm valor estritamente positivo; `LOSS` registra resultado sem ledger nem mudança de versão (contrato, domínio e schema).
- Referência ausente persiste como `PENDING_REFERENCE`; tentativas são limitadas, com backoff, e expiração gera rejeição auditável (worker e schema).
- Inbox, operação financeira, ledger e outbox são confirmados na mesma transação; `ack` da fila só ocorre após commit (caso de uso e consumidor).
- Eventos de integração só são publicados após commit; publicação é pelo menos uma vez e usa `eventId` estável (outbox e publisher).
- Concorrência é isolada por wallet; três ou mais instâncias preservam as mesmas invariantes (lock por linha e constraints).
- Health de liveness é aberto; readiness verifica PostgreSQL e SQS (API).

## Convenções arquiteturais propostas

- TypeScript estrito, Bun 1.x, NestJS, MikroORM, PostgreSQL e SQS em MiniStack; Compose para desenvolvimento e testes.
- Entidades de domínio sem dependência de NestJS/ORM. Factories `create`/`open` e `rehydrate` distinguem criação de reconstrução.
- Migrations SQL versionadas com `up` e `down`; nenhuma garantia financeira depende só de validação em memória.
- Logs JSON sem payload financeiro completo; identificadores de correlação são propagados de HTTP/SQS até eventos.
