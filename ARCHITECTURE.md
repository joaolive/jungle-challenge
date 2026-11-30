# Arquitetura do processador de apostas

## Escopo e execução

O serviço é uma API NestJS executada com Bun. PostgreSQL 17 guarda o estado financeiro e as tabelas de inbox/outbox; MiniStack fornece as filas SQS locais. O Compose sobe PostgreSQL e MiniStack, cria as filas, aplica as migrations e inicia a aplicação. A mesma imagem pode rodar em várias instâncias conectadas ao mesmo banco e às mesmas filas.

```mermaid
flowchart LR
  H[HTTP] --> U[ProcessWager]
  Q[wager-transactions.fifo] --> C[Consumidor SQS]
  C --> U
  U --> P[(PostgreSQL: wallet, transação, ledger, inbox, outbox)]
  P --> O[Publicador da outbox]
  O --> E[wager-events.fifo]
  C --> D[wager-transactions-dlq.fifo]
```

`Money`, `Wallet`, `WagerTransaction`, `WalletLedgerEntry` e os quatro eventos vivem em `src/domain`, sem dependências de NestJS ou AWS. Os casos de uso delimitam transações com `EntityManager.transactional()`; a porta `FinancialRepository` separa decisões de negócio de acesso a dados. O adaptador PostgreSQL mapeia wallet, transação, ledger, inbox e outbox no MikroORM. `ExactCentsType` converte colunas `bigint` em strings inteiras antes de criar `Money`, sem passar por `number`. Locks, inserts sujeitos a triggers e claims da outbox usam SQL parametrizado dentro do repositório. As migrations definem o contrato persistente.

## Invariantes financeiros

- Valores de entrada são strings decimais com duas casas. `Money` calcula em `bigint`; PostgreSQL armazena centavos em `bigint`. A API aceita BRL nesta entrega.
- Uma wallet existe por `(player_id, currency)`. Seu saldo não fica negativo e a versão começa em 1, aumentando uma vez por mudança de saldo.
- Cada mudança de saldo cria um lançamento imutável com saldo anterior, saldo posterior, direção, valor e versão. `LOSS` não muda saldo nem cria lançamento. A reconciliação soma créditos menos débitos em um snapshot `REPEATABLE READ READ ONLY`.
- `OPENING` é interno. Uma abertura positiva persiste wallet, transação, ledger e dois eventos no mesmo commit. Abertura com zero cria somente a wallet.
- A idempotência usa chave globalmente única e SHA-256 do payload financeiro canônico. O formato recomendado é `providerId:externalTransactionId` para evitar colisão entre provedores. Replay devolve o estado e o saldo guardados na transação original. Reutilizar a chave com outro payload ou o ID externo com outra chave gera conflito.
- `REFUND` e `ROLLBACK` exigem referência processada da mesma operação, provider, player, wallet, moeda e rodada. O valor da reversão é o valor referenciado. Um índice parcial impede duas reversões diretas processadas da mesma referência.

As migrations acrescentam checks de formato/estado, índices únicos, triggers de imutabilidade e triggers diferidas que verificam wallet, ledger e transação ao fim do commit. A migration 008 também valida cada novo lançamento contra tipo, status, moeda, direção, valor e saldo da transação, e recusa um histórico que já viole esse contrato. A migration 009 impede excluir transações persistidas; a 010 impede `TRUNCATE` do ledger. O endpoint de reconciliação oferece uma verificação independente do total do histórico.

## Fluxo de escrita

1. A entrada HTTP ou SQS é validada antes de chamar `ProcessWager`. A entrada SQS acrescenta `(consumerName, messageId)`.
2. O caso de uso abre uma transação SQL. Para SQS, insere ou consulta a inbox antes de obter o lock financeiro. Um `messageId` repetido com hash diferente falha sem novo efeito.
3. Faz `SELECT ... FOR UPDATE` na linha da wallet. Após o lock, consulta novamente a chave de idempotência e o ID externo; assim duas instâncias não decidem com saldo desatualizado. Se o registro confirmar entre essas duas consultas, a leitura por ID externo ainda reconhece chave e hash iguais como replay.
4. Resolve a referência, aplica a regra de domínio e grava a transação. Se houver movimento, atualiza wallet e insere ledger. Registra o evento de status e, quando há movimento, `WalletBalanceChanged` na outbox dentro da mesma transação.
5. O commit torna o resultado visível. O consumidor SQS apaga a mensagem de entrada somente depois desse ponto.

`BET` debita. `WIN` credita seu próprio valor, inclusive quando referencia uma `BET` de outro valor. `LOSS` apenas registra um resultado. `REFUND` credita uma `BET` processada. `ROLLBACK` aplica a direção inversa de uma `BET`, `WIN` ou `REFUND`. Falta de saldo e limite de `bigint` tornam a operação `REJECTED` sem lançamento.

Referência inexistente ou ainda pendente deixa a transação em `PENDING_REFERENCE`. O worker procura IDs vencidos, obtém o lock da wallet antes da linha da transação, revalida o estado e tenta novamente. O backoff começa em 5 segundos e chega a 5 minutos; o prazo da primeira tentativa é 24 horas. Após o prazo, a operação é rejeitada se a referência ainda não tiver sido processada ou se tiver sido processada tarde. Uma referência processada antes do prazo continua válida mesmo que o worker acorde depois. Uma referência rejeitada gera rejeição persistida e auditável.

Se um item falhar durante o reprocessamento, o worker o reagenda com backoff e continua os demais itens do lote. A falha é registrada com IDs da transação e da wallet, sem payload financeiro.

## SQS, inbox e outbox

O consumidor usa long polling em `wager-transactions.fifo`. Envelope inválido, wallet inexistente e conflito de identidade/idempotência são enviados diretamente à DLQ. A origem só recebe ack após a DLQ aceitar a cópia. Falhas transitórias deixam a origem sem ack e ajustam a visibilidade com backoff. A fila tem redrive nativo após cinco recebimentos. Um heartbeat renova a visibilidade durante processamento demorado. Em `SIGTERM`, o poller interrompe a busca ativa, aguarda até 10 segundos pela operação em andamento e devolve a visibilidade da mensagem sem confirmação ao SQS. `SQS_SHUTDOWN_GRACE_MS` ajusta esse prazo até 20 segundos.

A inbox guarda `(consumer_name, message_id)` e SHA-256 do envelope canônico `{ messageId, type, data }`, com `idempotencyKey` em `data` e sem `occurredAt`. Registros gravados antes dessa correção continuam reconhecidos pelo hash anterior durante redelivery. Inbox, transação financeira, ledger e outbox participam do mesmo commit. Uma redelivery após o commit e antes do ack encontra o registro e não duplica o movimento.

O publicador reserva até 25 linhas da outbox com `FOR UPDATE SKIP LOCKED`, confirma a reserva e só então chama SQS. A coluna `position` define a ordem de inserção; apenas o primeiro evento ainda não publicado de cada wallet pode ser reservado. A reserva dura 60 segundos; outra instância assume uma reserva expirada. O payload publicado contém o `eventId` persistido, que também é `MessageDeduplicationId`; a wallet é `MessageGroupId`. Falhas de envio liberam o claim e agendam backoff. A entrega é pelo menos uma vez: consumidores de `wager-events.fifo` precisam deduplicar por `eventId`.

## API e falhas

| Rota | Uso | Respostas principais |
|---|---|---|
| `POST /wallets` | Abrir wallet | `201`, `400`, `409`, `503` |
| `GET /wallets/:id` | Saldo e versão | `200`, `400`, `404`, `503` |
| `GET /wallets/:id/ledger` | Ledger com cursor estável | `200`, `400`, `404`, `503` |
| `POST /wallets/:id/reconciliation` | Comparar saldo e soma do ledger | `200`, `400`, `404`, `503` |
| `POST /wagering/transactions` | Processar operação com `Idempotency-Key` | `201`, `200` replay, `202` pendente, `400`, `404`, `409`, `422`, `503` |
| `GET /wagering/transactions/:id` | Consultar resultado persistido | `200`, `400`, `404`, `503` |
| `GET /providers/:providerId/wagering/transactions/:externalId` | Consultar pelo ID externo | `200`, `400`, `404`, `503` |
| `GET /health/live`, `GET /health/ready` | Vida do processo e dependências | `200`; readiness pode retornar `503` |
| `GET /metrics` | Métricas Prometheus | `200` quando o banco responde; `503` se o banco estiver indisponível |

Respostas de erro HTTP conhecidas incluem `code`, `message` e `correlationId`. Rejeições financeiras ficam na transação com `failureCode` e não geram ledger. Códigos usados incluem `INSUFFICIENT_FUNDS`, `REVERSAL_INSUFFICIENT_FUNDS`, `BALANCE_LIMIT_EXCEEDED`, `PLAYER_WALLET_MISMATCH`, `CURRENCY_MISMATCH`, `REFERENCE_SELF`, `REFERENCE_NOT_FOUND`, `REFERENCE_TIMEOUT`, `REFERENCE_NOT_PROCESSED`, `REFERENCE_CONTEXT_MISMATCH`, `REFERENCE_KIND_INVALID`, `REFERENCE_AMOUNT_MISMATCH` e `REFERENCE_ALREADY_REVERSED`.

`FAILED` existe no modelo e no schema, mas esta entrega não converte indisponibilidade temporária em estado terminal. Operações já confirmadas continuam consultáveis pelo ID interno ou externo.

## Operação e verificação

Os comandos de setup, teste e diagnóstico estão no [README](README.md). `GET /health/live` não consulta dependências. `GET /health/ready` faz `SELECT 1` com prazo de dois segundos e consulta os atributos das três filas SQS configuradas. Os scripts de criação e checagem usam esses mesmos nomes. O cursor do ledger preserva os microssegundos de `created_at` para não saltar lançamentos. `GET /metrics` consulta PostgreSQL e SQS. Se a sonda SQS falhar, `jungle_dlq_probe_success` vira `0`, a profundidade da DLQ é omitida e as demais métricas continuam disponíveis; se o banco falhar, o endpoint devolve `503`. Expõe gauges do estado atual, contadores históricos de transição por status derivados da outbox persistida e lag de publicação, além de contadores locais de duplicatas, retry SQS, conflitos de lock e histograma de latência. `jungle_dlq_depth` mostra a profundidade aproximada da DLQ, inclusive mensagens movidas pelo redrive nativo; `jungle_dlq_manual_sends_total` conta apenas envios manuais por esta instância. Conflitos resolvidos pelo retry interno também são contados. Os contadores históricos pressupõem a retenção da outbox; uma futura política de arquivamento precisa preservar esses totais. Agregue os contadores locais de todas as instâncias no coletor. Logs JSON carregam IDs, estado e nomes de erro; o `correlationId` da entrega SQS acompanha o caso de uso e seus logs. Os logs não carregam valor, saldo ou payload de mensagem.

A suíte usa bancos descartáveis e filas SQS de teste. Ela cobre constraints e reversão de migrations, 50 envios simultâneos da mesma `BET` com um único débito, saldo disputado por três processos Bun reais, morte de worker após commit e antes do ack com redelivery, cinco falhas transitórias até o redrive nativo, dois publishers, ordem por wallet, takeover de claim vencido, e publicação após reinício de uma instância. Também injeta falhas em um item pendente e em seu reagendamento para verificar que o lote avança, confere o contrato da reconciliação e mede a DLQ após redrive nativo. As verificações financeiras são feitas no PostgreSQL real, com MiniStack para as filas.

## Limitações e próximas decisões

- **Identidade:** não existe IdP ativo nesta demonstração. `ProviderIdentityGuard`, aplicado às rotas de wallet e transações, é o ponto de extensão e hoje permite todas as requisições. As rotas de domínio e métricas estão abertas; não exponha a aplicação à internet ou a dados reais. A integração planejada é com um IdP OIDC externo: o guard deve validar assinatura, issuer, audience e expiração, vincular os claims do principal ao `providerId` e `playerId` dos comandos e restringir consultas aos recursos desse principal. Também deve negar acesso a uma wallet de outro jogador **antes de criar uma transação**, pois uma rejeição de domínio por `PLAYER_WALLET_MISMATCH` guarda o saldo observado e gera evento. A autorização do saldo inicial de `POST /wallets` precisa ser definida nessa integração. `/health/live` e `/health/ready` permanecem abertos. Mensagens SQS são recebidas por um canal interno confiável, sem autenticação HTTP; seu `providerId` é validado no envelope e submetido às mesmas regras de domínio, inclusive à conferência com o provider da transação referenciada.
- **Métricas em volume alto:** as agregações de status e retries leem tabelas transacionais em cada scrape. Antes de operar com grande volume, é preciso definir retenção da inbox/outbox e contadores agregados persistentes ou outra coleta que não varra o histórico inteiro.
- **Publicação após falha dupla de banco:** se o SQS aceitar um evento e o banco falhar tanto ao marcar publicação quanto ao reagendar, o claim dos demais itens do lote expira em até 60 segundos. Outra instância retoma a publicação; o mesmo `eventId` permite deduplicação no consumidor. Eventos confirmados não têm limite de tentativas que os descarte.
- **Migração de dados antigos:** a migration 008 falha se encontrar ledger que não corresponda à transação. É preciso corrigir esses dados antes de aplicá-la a um banco preexistente.
- **Falha no commit após perda de conexão:** o cliente pode não saber se a transação foi confirmada. Deve consultar o ID externo ou reenviar a mesma chave e payload; a idempotência devolve o resultado persistido quando o commit ocorreu.
- **Erro permanente no worker de referências:** o backoff evita que um item impeça os demais, mas uma falha persistente antes de avaliar o domínio pode mantê-lo pendente além do TTL. O log `item_retry_scheduled` ou `item_reschedule_failed` identifica a transação para intervenção. O worker não a torna terminal sem conseguir verificar com segurança a referência e o saldo.
- **Contrato HTTP:** o bootstrap limita o corpo JSON bruto a 64 KiB e responde `400 INVALID_PAYLOAD` com `correlationId` quando o limite é excedido. A operação de aposta também valida o objeto serializado.
- **Migração da ordem da outbox:** eventos anteriores à coluna `position` são numerados por `occurred_at` e ID. Se dois eventos antigos tiverem exatamente o mesmo horário, essa ordem histórica pode diferir da ordem original de inserção. Eventos novos recebem sequência na inserção.
