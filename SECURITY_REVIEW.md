# Revisão de segurança

**Veredito: NO-GO para exposição pública ou dados reais.** O desafio aceita a ausência de IdP nesta entrega de dois dias; esta configuração serve apenas para demonstração local. O Compose vincula as portas a `127.0.0.1`, mas isso não substitui autenticação e autorização. Auditoria completa dos blocos A–G da skill `seguranca`; os dois achados de validação foram corrigidos após a revisão.

## Achados da revisão e estado atual

### [SEC-12] Guard permissivo nas rotas de domínio — Crítica — confirmado

- **Onde:** `src/infrastructure/http/provider-identity.guard.ts`, `src/infrastructure/http/wallet.controller.ts`, `src/infrastructure/http/wager.controller.ts`.
- **Evidência:** `canActivate()` retorna `true` sem verificar credenciais ou vincular `playerId`/`providerId` a uma identidade.
- **Exploração:** se a API for alcançável, qualquer cliente pode abrir uma wallet com `initialBalance` e enviar `WIN` com crédito arbitrário, além de submeter operações como outro provedor. O saldo segue coerente com o ledger, mas a origem do comando não é confiável.
- **Correção:** integrar um IdP OIDC e fazer o guard validar assinatura, issuer, audience, expiração e claims; exigir vínculo do principal com o player e o provider em todas as rotas de domínio.
- **Prova:** `canActivate()` retorna `true`; os POSTs aceitam `playerId`, `providerId` e `initialBalance`/`WIN` do corpo. A demonstração foi mantida permissiva conforme `desafio.md` §2; o risco fica explícito no README e na arquitetura.

### [SEC-13] Leitura de wallet e transação por ID sem autorização (CWE-639) — Crítica — confirmado

- **Onde:** `src/infrastructure/http/wallet.controller.ts`, `src/infrastructure/http/wager.controller.ts`, `src/application/get-wager-transaction.ts`.
- **Evidência:** as rotas aceitam IDs fornecidos pelo cliente; o guard acima não autentica o titular nem o provider. IDs válidos conhecidos podem ser consultados por terceiros.
- **Exploração:** um cliente com ID obtido de logs, evento ou outra fonte lê saldo, ledger e resultado de outra pessoa.
- **Correção:** filtrar cada consulta pelo player/provider autenticado e responder `403` ou `404` quando o recurso não pertencer ao principal.
- **Prova:** inspeção dos controllers e dos casos de uso de leitura. Não há duas identidades de teste porque o perfil atual não implementa contas.

### [SEC-32] Criação e métricas públicas sem quota — Alta — confirmado

- **Onde:** `src/infrastructure/http/wallet.controller.ts`, `src/infrastructure/http/metrics.controller.ts`.
- **Evidência:** `POST /wallets` cria linhas para UUIDs arbitrários sem limite por origem. `GET /metrics` é público e faz agregações de tabelas financeiras e outbox em toda requisição; `curl` local recebeu `200` sem credenciais.
- **Exploração:** um cliente que alcance a API pode crescer o banco e consumir CPU/I/O com muitas requisições pequenas.
- **Correção:** restringir métricas ao coletor, autenticar comandos e aplicar quotas por provedor e por origem; preservar os contadores históricos se a outbox for arquivada.
- **Prova:** inspeção das rotas e consultas de `/metrics` e requisição HTTP local sem autenticação. Não foi executado teste de carga destrutivo.

### [SEC-20] Aplicação usa superusuário PostgreSQL — Média — confirmado

- **Onde:** `compose.yaml` (serviços `postgres` e `app`).
- **Evidência:** `POSTGRES_USER=jungle` cria um superusuário e a aplicação usa a mesma conta; `select rolsuper from pg_roles where rolname='jungle'` retornou `true` no ambiente local.
- **Exploração:** caso o processo seja comprometido, essa conta pode contornar controles financeiros no banco.
- **Correção:** criar conta de runtime sem privilégios administrativos e separar a conta de migrations.
- **Prova:** Compose e consulta local ao catálogo de roles PostgreSQL.

### [SEC-26] Transporte e cabeçalhos de produção ausentes — Média — confirmado

- **Onde:** `src/main.ts`, `compose.yaml`.
- **Evidência:** a aplicação escuta HTTP local, sem terminação TLS ou cabeçalhos como HSTS, `X-Content-Type-Options` e CSP configurados no repositório. Resposta local ainda expõe `X-Powered-By: Express`.
- **Exploração:** em implantação pública sem proxy seguro, tráfego e respostas ficam sem proteção adequada.
- **Correção:** exigir TLS em proxy confiável, acrescentar cabeçalhos de segurança e manter a API em rede privada até a integração de identidade.
- **Prova:** inspeção do bootstrap e do Compose e resposta HTTP local. A porta do Compose está limitada a `127.0.0.1` no perfil entregue.

### [SEC-06] Cursor do ledger sem comprimento máximo — Baixa — corrigido

- **Onde:** `src/application/list-ledger.ts:23`.
- **Evidência:** o cursor passa por regex, `Buffer.from` e `JSON.parse` sem limite explícito de caracteres. O servidor limita indiretamente o tamanho da linha HTTP.
- **Exploração:** requisições com cursor muito longo consomem CPU e memória até o limite imposto pelo servidor, mesmo sendo inválidas.
- **Correção:** `decodeCursor` rejeita cursores acima de 512 caracteres antes da regex, decodificação e análise JSON.
- **Prova:** teste HTTP envia um cursor maior que o limite com campos JSON válidos e recebe `400 INVALID_CURSOR`.

### [SEC-10] JSON malformado recebia detalhe do parser — Baixa — corrigido

- **Onde:** `src/infrastructure/http/configure-http.ts:9`.
- **Evidência:** o middleware normaliza apenas `entity.too.large`. `POST /wallets` com `{"playerId":invalid}` retornou `400` com `JSON Parse error: Unexpected identifier "invalid"`, sem `code` ou `correlationId`.
- **Exploração:** a resposta revela detalhe da análise do corpo enviado e quebra o formato de erro documentado; não houve exposição de stack ou SQL.
- **Correção:** `configureHttp` mapeia `entity.parse.failed` para `400 INVALID_PAYLOAD`, mensagem genérica e `correlationId`.
- **Prova:** teste HTTP envia JSON malformado e verifica o envelope e a ausência do detalhe do parser.

## Matriz Go/No-Go do checklist

Legenda: ✅ verificado; ❌ proteção ausente; ⚠️ não verificado por completo; N/A não se aplica.

| Item | Estado | Evidência ou motivo |
|---|---|---|
| SEC-01 segredos | ✅ | Busca no código e histórico encontrou apenas credenciais locais de exemplo (`test`/`jungle`). |
| SEC-02 arquivos sensíveis | ✅ | `.gitignore` cobre `.env`, `*.pem` e `*.key`; só `.env.example` está versionado. |
| SEC-03 segredo no navegador | N/A | Não há frontend. |
| SEC-04 superfície | ❌ | Rotas financeiras e `/metrics` não têm autorização; ver SEC-12/32. |
| SEC-05 dependências | ✅ | `bun audit` consultou 142 pacotes em 28/11/2026 e retornou `No vulnerabilities found`. Auditoria pontual, sem gate de CI. |
| SEC-06 limite de entrada | ✅ | Corpo HTTP/SQS limitado; cursor do ledger rejeitado acima de 512 caracteres antes da decodificação. |
| SEC-07 upload | N/A | Não há upload. |
| SEC-08 mídia externa | N/A | Não há mídia. |
| SEC-09 injeção/XSS | ✅ | SQL usa parâmetros; não há HTML ou comando shell construído a partir da API. |
| SEC-10 erros | ✅ | JSON malformado recebe `400 INVALID_PAYLOAD` genérico com `correlationId`. |
| SEC-11 enumeração de login | N/A | Não há login. |
| SEC-12 autenticação | ❌ | Guard permissivo; ver achado. |
| SEC-13 IDOR | ❌ | Consultas por ID sem principal; ver achado. |
| SEC-14 RLS/BaaS | N/A | PostgreSQL é acessado apenas pelo servidor; não há cliente BaaS. |
| SEC-15 atomicidade | ✅ | Lock da wallet, constraints/triggers, proteção de retenção do ledger/transações e testes com 50 replays e três processos. |
| SEC-16 integrações | ✅ | Inbox única e hash protegem redelivery SQS; fila é canal interno confiável definido pelo desafio. |
| SEC-17 confiança no cliente | ❌ | Valores e identidades são validados estruturalmente, mas a origem de crédito não é autenticada; ver SEC-12. |
| SEC-18 afiliados | N/A | Não há afiliados. |
| SEC-19 casos limite | ✅ | Testes cobrem zero, negativos, overflow, saldo insuficiente e referências inválidas. |
| SEC-20 segurança por padrão | ❌ | Usuário PostgreSQL do runtime é superusuário; também faltam identidade e TLS. |
| SEC-21 separação | ✅ | Domínio, aplicação e infraestrutura separados; acesso SQL fica no repositório PostgreSQL. |
| SEC-22 integração | ❌ | 144 testes passaram em PostgreSQL/MiniStack descartáveis, mas falta cenário entre contas até haver autenticação; ver SEC-13. |
| SEC-23 CORS | ✅ | CORS com credenciais não é habilitado. |
| SEC-24 sessão/CSRF | N/A | Não há cookies ou sessão. |
| SEC-25 JWT | N/A | Não há JWT. |
| SEC-26 HTTPS/cabeçalhos | ❌ | Sem configuração de produção; ver achado. |
| SEC-27 debug | ✅ | Sem Swagger/debug público ou log do corpo financeiro. |
| SEC-28 mass assignment | ✅ | DTOs permitem apenas campos conhecidos; campos adicionais são recusados. |
| SEC-29 SSRF/redirect | N/A | API não busca URL indicada pelo usuário nem redireciona. |
| SEC-30 path traversal | N/A | API não recebe caminhos de arquivo. |
| SEC-31 logs sensíveis | ✅ | Logs estruturados usam IDs e estado, sem valor, saldo ou corpo. |
| SEC-32 abuso de custo | ❌ | Sem rate limit; `/metrics` consulta tabelas inteiras por requisição; ver achado. |
| SEC-33 recuperação de senha | N/A | Não há senha. |
| SEC-34 containers | ✅ | `USER bun`, sem segredo na imagem, portas do Compose em loopback e `JSON.parse` sem execução dinâmica. |

## Escopo e testes

A revisão cobriu o repositório e o histórico Git disponível. Testes dinâmicos foram executados apenas em PostgreSQL/MiniStack locais, com bancos e filas de teste descartáveis. `docker compose exec -T app bun test` terminou com **144 pass, 0 fail** após a inclusão do teste de 50 `BET` simultâneas; `bun run typecheck` passou e `bun audit` não encontrou advisory nos 142 pacotes auditados. A revisão geral confirmou as fragilidades de retenção financeira REV-07/09, corrigidas pelos bloqueios de `DELETE` de transações e `TRUNCATE` do ledger; não identificou outros achados novos além dos riscos de produção já documentados acima. O [teste de carga](LOAD_TEST.md) executou três processos e verificou 650 requisições medidas sem erro, além da reconciliação e da drenagem da outbox. A suíte comprova concorrência, idempotência, redelivery, limite de entrada e reconciliação; não houve pentest de infraestrutura externa, teste de carga sustentada ou verificação de proxy de produção. Credenciais `jungle`/`test` no Compose são apenas do perfil local e não devem ser reutilizadas em outro ambiente.
