# Plano de entrega — dois dias

Este plano deriva de `desafio.md` e de `.spec/distributed-wagering/brief.md`. Cada etapa termina com verificação local e um commit. A spec detalhada precisa ser aprovada antes de começar código de implementação, conforme o fluxo SDD 2.0.

## Fluxo de trabalho com as skills

- **sdd2:** aprovar brief e spec antes do primeiro código; comparar a implementação final com a spec.
- **tdd:** para cada regra nova, escrever teste, observar a falha correta, implementar o mínimo e refatorar com a suíte verde. Integração real para banco/SQS; unidade para domínio puro.
- **auditor:** revisar o diff dos marcos financeiros (commits 3–6) e de mensageria (commit 7), registrando achados antes de correções.
- **seguranca:** rodar revisão focada em entrada, identidade de provedor, idempotência e concorrência antes do fechamento.
- **professor:** explicar cada decisão e seu teste com um exemplo pequeno durante a implementação, para que os commits sejam entendidos e defendidos na apresentação.

## Ordem e commits propostos

| Ordem | Janela | Commit sugerido | Entrega verificável |
|---|---|---|---|
| 0 | Dia 1, início | `docs: define invariants and delivery plan` | Brief, invariantes, spec aprovada e decisões fechadas. |
| 1 | Dia 1 | `chore: bootstrap NestJS Bun and local services` | NestJS estrito, Bun, Compose com PostgreSQL/LocalStack, filas e comandos de setup; app e serviços sobem. |
| 2 | Dia 1 | `feat: model money wallet and wagering domain` | `Money`, `Wallet`, transações, ledger e eventos; testes de unidade de escala, moeda, transições e regras. |
| 3 | Dia 1 | `feat: add financial schema and reversible migrations` | Tabelas, índices, constraints, triggers e migrations `up/down`; teste em PostgreSQL real prova unicidade, imutabilidade, não negatividade e reconciliação. |
| 4 | Dia 1 | `feat: create wallets and expose read APIs` | Criação atômica com `OPENING`, consultas, cursor estável e health live/ready; testes de integração, inclusive duplicata de wallet e dependências indisponíveis. |
| 5 | Dia 1 → 2 | `feat: process wagers atomically with persistent idempotency` | Mesmo caso de uso para HTTP e futuro SQS; cinco operações, replay, conflito, saldo original persistido, ledger/outbox atômicos; teste das duas apostas de 80 sobre 100 e 50 replays paralelos. |
| 6 | Dia 2 | `feat: retry out-of-order references` | `PENDING_REFERENCE` para referência ausente ou ainda pendente, worker com backoff e expiração, rejeições auditáveis; testes de `REFUND` e `ROLLBACK` antes da referência. |
| 7 | Dia 2 | `feat: consume wagers and publish events via SQS` | Inbox, consumidor, ack após commit, redelivery, retry/DLQ, outbox com múltiplos publishers e shutdown; testes em LocalStack. |
| 8 | Dia 2, fim | `feat: add structured logs and required metrics` | Logs JSON com IDs de correlação e métricas de status, duplicatas, retries, DLQ, locks, lag da outbox e latência; verificação dos endpoints e de ausência de payload financeiro nos logs. |
| 9 | Dia 2, fim | `test: exercise multi-instance failure recovery` | Três processos, wallets independentes, crash após commit antes de ack, crash após commit antes de publicar, outro publisher assume com mesmo `eventId`, reinício e invariante `saldo = ledger`. |
| 10 | Dia 2, fim | `docs: explain architecture operations and limitations` | README, ARCHITECTURE, taxonomia de falhas, tabela HTTP, comandos, evidências dos testes e riscos remanescentes. |

## Gates de cada commit

1. Código compila em TypeScript estrito, quando houver código.
2. Testes pertinentes ao incremento passam sem substituir PostgreSQL/SQS por mocks nas provas de integração.
3. Migration nova possui `down`; schema e documentação acompanham mudanças de contrato.
4. `wallet.balance = soma do ledger` é verificado após todo teste que move saldo.
5. O commit contém uma mudança coesa e deixa o projeto executável para o próximo incremento.
6. Para comportamento novo, o teste falhou pela razão correta antes do código e voltou a passar depois, conforme TDD.

## Prioridade sob prazo

As garantias eliminatórias e os testes de corrida/falha têm prioridade sobre acabamento. Autenticação fica documentada, como permitido no enunciado; telemetria extra, partidas dobradas e carga ficam fora do timebox. Se uma etapa atrasar, reduzir acabamento e recursos opcionais, sem retirar constraints de banco, ledger, inbox/outbox ou testes reais de concorrência.

## Dependências práticas

- O ambiente atual tem Node e Docker, mas não tem `bun` no PATH; o setup deverá usar Bun em container ou instalar Bun localmente antes dos testes.
- O diretório contém um `.git` vazio e `git status` informa que não é um repositório; os commits começam após inicializar o repositório ou conectar um remoto existente.
