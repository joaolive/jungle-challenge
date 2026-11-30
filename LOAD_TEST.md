# Teste de carga local

## Execução

```sh
docker compose up --build -d
docker compose exec -T app bun run test:load
```

`test:load` cria um banco PostgreSQL e três filas FIFO descartáveis no MiniStack, aplica as migrations e inicia três processos Bun. As fases HTTP rodam com o consumidor SQS desligado. Para a fase SQS, os três processos reiniciam com o consumidor ligado; o publicador da outbox fica ativo em todas as fases. O script remove os recursos ao terminar e falha se houver resposta financeira inesperada, DLQ não vazia, consumidor inativo, saldo divergente do ledger, lançamento ou evento faltando.

| Fase padrão | Carga | Verificação principal |
|---|---|---|
| Wallet disputada | 300 `BET` distintas na mesma wallet, concorrência 24 | Serialização e saldo. |
| Wallets distribuídas | 300 `BET` em 24 wallets, concorrência 24 | Progresso entre wallets. |
| Replay HTTP | 50 envios da mesma `BET` e chave, concorrência 24 | Uma transação e um débito. |
| Entrada SQS | 120 mensagens em 24 wallets, 16 produtores concorrentes; 114 operações únicas e 6 cópias | Inbox, três consumidores, DLQ, ledger e outbox. |

Antes dessas fases, o script abre as wallets e envia 10 requisições de aquecimento. Cada requisição HTTP vai a um dos três processos em rotação. A latência HTTP mede o envio até o corpo JSON completo. Cada mensagem SQS usa um `MessageDeduplicationId` novo, para que o broker entregue também as cópias. A latência SQS mede do início do envio até a **primeira observação da transação confirmada no PostgreSQL**; o polling ocorre a cada 100 ms. Ela inclui o commit, tem a resolução do polling e não inclui o ack da fila. A vazão SQS usa as 120 mensagens enviadas, inclusive as cópias, do primeiro envio até a fila esvaziar. Os percentis usam a posição `ceil(n × percentil)` das amostras ordenadas.

Os parâmetros podem ser ajustados sem editar o script:

```sh
docker compose exec -T app env LOAD_REQUESTS=500 LOAD_CONCURRENCY=32 \
  LOAD_WALLETS=32 LOAD_REPLAYS=100 LOAD_SQS_MESSAGES=500 \
  LOAD_SQS_CONCURRENCY=32 bun run test:load
```

## Resultado de referência — 29/11/2026

Execução local com parâmetros padrão: Docker 29.10.0, host com 24 CPUs e 32 GB de RAM, Bun 1.4.5, PostgreSQL 17 Alpine e MiniStack FIFO. Cliente e três processos da API rodaram no mesmo container; banco e fila rodaram em containers separados.

| Fase | Vazão | p50 | p95 | p99 | Erros de envio/resposta |
|---|---:|---:|---:|---:|---:|
| Wallet disputada | 136,85 req/s | 122,78 ms | 467,79 ms | 779,07 ms | 0/300 |
| Wallets distribuídas | 845,16 req/s | 24,51 ms | 50,94 ms | 55,93 ms | 0/300 |
| Replay HTTP | 427,67 req/s | 14,47 ms | 109,42 ms | 116,66 ms | 0/50 |
| Entrada SQS | 56,52 msg/s | 1.054 ms | 1.850 ms | 1.950 ms | 0/120 |

Na fase SQS, as três instâncias registraram respectivamente **41, 40 e 39 processamentos**, somando as mensagens originais e os replays. A métrica agregada registrou **6 replays**; ela não atribui cada replay a uma cópia específica. Houve **0 retries do consumidor** e **0 mensagens na DLQ**. O banco terminou com **114 transações financeiras** dessa fase, e as **24 wallets** conferiram com o ledger. O enfileiramento levou **0,08 s** e a fase inteira, **2,12 s**.

Considerando todas as fases, as **51 wallets** conferiram com o ledger, houve **0 conflitos de lock** contabilizados e os **1.552 eventos esperados** foram publicados. A outbox tinha **861 eventos pendentes** após as fases HTTP, com lag de **1,83 s** para o mais antigo, e chegou a zero após a fase SQS. O intervalo entre `occurred_at` e `published_at` teve p95 de **2,90 s**, p99 de **2,98 s** e máximo de **2,99 s**.

Esta é uma rajada curta em ambiente local. O consumidor lê uma mensagem por chamada SQS, a fila é MiniStack e não há tráfego de rede externo. As taxas e latências não representam capacidade sustentada nem um objetivo de produção; a profundidade da fila fornecida pelo SQS é aproximada.
