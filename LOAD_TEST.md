# Teste de carga local

## Execução

```sh
docker compose up --build -d
docker compose exec -T app bun run test:load
```

O script `scripts/load-test.ts` exige `TEST_DATABASE_URL` e `SQS_ENDPOINT` apontando para os serviços locais. Ele cria um banco PostgreSQL e uma fila FIFO de eventos com nomes exclusivos, aplica as migrations, inicia três processos Bun independentes e remove os recursos ao terminar. O consumidor de comandos SQS e o worker de pendências ficam desligados; os três publicadores da outbox permanecem ativos com polling a cada 50 ms. O script retorna erro se alguma resposta financeira for inesperada, se a outbox não drenar, se saldo ou quantidade de lançamentos não corresponderem às operações esperadas, se algum saldo divergir do ledger, se faltar evento ou se os replays criarem mais de um efeito.

O cenário padrão usa 10 requisições de aquecimento, seguidas de três fases sequenciais:

| Fase | Carga | O que mede |
|---|---|---|
| Wallet disputada | 300 `BET` distintas de R$ 1,00, concorrência 24, uma wallet | Serialização no mesmo saldo. |
| Wallets distribuídas | 300 `BET` distintas, concorrência 24, 24 wallets | Progresso com menor disputa por linha. |
| Replay idempotente | 50 envios da mesma `BET` e chave, concorrência 24 | Deduplicação entre três processos. |

Cada requisição é enviada a um dos três processos em rotação. A criação das wallets, migrations e aquecimento ficam fora da medição. A latência mede o tempo de `fetch` até o corpo JSON completo; throughput é o número de requisições concluídas dividido pela duração da fase. p50/p95/p99 usam o elemento de posição `ceil(n × percentil)` das latências ordenadas. As fases são rajadas limitadas por concorrência, sem tempo de espera artificial entre requisições.

Os parâmetros podem ser ajustados sem editar o script:

```sh
docker compose exec -T app env LOAD_REQUESTS=500 LOAD_CONCURRENCY=32 \
  LOAD_WALLETS=32 LOAD_REPLAYS=100 bun run test:load
```

## Resultado de referência — 28/11/2026

Ambiente local: Docker 29.10.0, host com 24 CPUs e 32 GB de RAM; Bun 1.4.5 no container, PostgreSQL 17 Alpine e MiniStack FIFO. Cliente e três processos da API rodaram no mesmo container; banco e fila rodaram em containers separados. A tabela registra uma execução completa com os parâmetros padrão depois das correções da revisão geral e das migrations 009/010. Esses números descrevem esta máquina e este perfil de rajada; não são uma capacidade garantida de produção.

| Fase | RPS | p50 | p95 | p99 | Máxima | Erros |
|---|---:|---:|---:|---:|---:|---:|
| Wallet disputada | 226,87 | 75,95 ms | 265,43 ms | 464,74 ms | 494,35 ms | 0/300 |
| Wallets distribuídas | 1.553,37 | 14,75 ms | 26,07 ms | 29,57 ms | 32,73 ms | 0/300 |
| Replay idempotente | 977,30 | 14,85 ms | 47,73 ms | 51,02 ms | 51,02 ms | 0/50 |

- Respostas: 300 `201` na wallet disputada, 300 `201` nas distribuídas e um `201` mais 49 `200` nos replays. O replay produziu **uma** transação e **um** lançamento de aposta.
- Os **27 saldos** do banco descartável conferiram com a soma dos respectivos lançamentos. A métrica somada de conflitos de lock foi **0**; isso não mede o tempo esperando pelo lock da wallet.
- Outbox: **411 eventos pendentes** ao fim da primeira fase (lag do mais antigo: 0,81 s), **906** ao fim da carga (1,03 s) e **0** após a drenagem. Foram publicados os **1.276 eventos esperados**; o tempo entre `occurred_at` e `published_at` teve p95 de **2,09 s**, p99 de **2,17 s** e máximo de **2,19 s**.

O teste não mede carga SQS de entrada, tráfego de rede externo, comportamento sustentado por horas nem limites de um ambiente de produção. Os percentis e RPS da tabela são de uma execução local; repita as medições em hardware e configuração próximos do destino antes de definir metas operacionais.
