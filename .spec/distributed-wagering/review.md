# Revisão da spec — 2026-11-27

Estado: achados conhecidos incorporados à spec; aprovação final do usuário recebida. Revisão estática, sem código ou testes executados.

## Achados críticos

1. `WIN` com referência era obrigada a ter o mesmo valor da `BET`, contrariando o desafio. Corrigido em §1.3, §1.5 e testes das etapas 2/5: prêmio maior ou menor usa o valor próprio da `WIN`.
2. O vínculo ledger↔transação estava impreciso. Corrigido em §2.3: trigger diferida exige ledger para operações processadas que movem saldo, proíbe ledger em `LOSS`/rejeições, confere direção, valor, wallet, moeda e snapshot.
3. O índice único de reversão permitia `reference_transaction_id = NULL` em transação processada. Corrigido em §2.3: `CHECK` exige referência interna resolvida, trigger confere alvo e índice parcial impede segunda reversão processada.
4. A terceira rodada encontrou contraexemplos de SQL direto: reversão de referência pendente, transação em moeda diferente da wallet e `OPENING` tardia. Corrigidos em §2.3 com status `PROCESSED` obrigatório na referência, moeda igual à wallet e `OPENING` única na versão 1.

## Achados importantes e menores

- Reconciliação podia dar falso positivo sob concorrência. §1.2 define snapshot `REPEATABLE READ, READ ONLY`.
- Crédito podia exceder `bigint` sem resultado definido. §2.4 e §2.7 definem `REJECTED/BALANCE_LIMIT_EXCEEDED`.
- Replays podiam perder o saldo original ou mudar o resultado terminal. §1.1/§2.3 congelam snapshot e estado; testes incluem replay de rejeição.
- Key antiga com wallet inexistente podia mascarar conflito de idempotência. §2.4 consulta key/ID externo antes de exigir a wallet.
- Wallet inexistente, campos internos de `OPENING`, payload dos eventos, hash canônico e taxonomia de falhas estavam incompletos. §§1.1, 2.3, 2.5 e 2.7 os definem.
- A verificação completa do ledger em cada commit crescia com o histórico. §2.3 passou a validar a sequência incremental; reconciliação e testes fazem soma integral.
- Redrive transitório manual duplicava a política nativa do SQS. §2.5 usa `RedrivePolicy` para transitórios e envio direto à DLQ só para erro permanente de protocolo.
- Moeda nula/mutável, wallet positiva sem `OPENING` e saldo de replay alterável passaram a ter constraints/triggers e testes SQL na etapa 3.
- `FAILED` não tinha evento permanente concreto. §3.1 mantém o estado no modelo, sem caminho automático nesta versão; falhas transitórias seguem retry e erros de protocolo vão à DLQ.

## Limite da revisão e decisão pendente

A skill `sdd2` limita a três rodadas de revisão. A terceira encontrou os contraexemplos críticos do item 4; o texto foi corrigido, mas não houve uma quarta revisão independente. A execução das migrations e os testes de SQL direto da etapa 3 serão a prova decisiva de que as regras do schema são implementáveis e fecham esses caminhos. Se um teste encontrar novo contraexemplo, a spec deve ser ajustada antes de aceitar o commit.

O usuário aprovou a spec corrigida para iniciar os incrementos. `spec.md` está `STATUS: APPROVED`; os testes SQL da etapa 3 continuam obrigatórios antes de aceitar o schema.
