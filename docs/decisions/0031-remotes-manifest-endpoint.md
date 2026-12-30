# ADR 0031: Manifest Dinâmico de Remotes (`GET /remotes/manifest`) no `api-worker`

O host do wrapper passa a poder descobrir os remotes federados por um endpoint que monta o `remotes.manifest.json` a partir da tabela `ingredients`, filtrado pelas permissões do usuário. Complementa o [ADR 0006](0006-ingredients-crud-api.md), o [ADR 0007](0007-rbac-jwt-permissions.md), o [ADR 0013](0013-jwt-permission-enforcement.md) e o [ADR 0028](0028-ingredients-is-enabled-migration-order.md). Issue #38.

## Contexto

- Hoje o host baixa um manifest estático (`IanOliv/wrapper`, `remotes-manifest/remotes.manifest.json`) com todos os remotes e filtra no cliente: `nav.requiredPermission` contra o token, e `is_enabled` via `GET /ingredients`. Todo usuário vê a lista completa, e incluir ou tirar um remote exige PR e deploy no wrapper.
- A tabela `ingredients` (D1 `dev-ingredient`) já tem `permissions` e `is_enabled`, mas não os campos do manifest (`entry`, `name`, `module`, `nav`).
- A issue pedia o endpoint no `auth-worker`, mas ele só tem o binding do D1 `dev-auth`.
- `micro-generative-ui` estava com `permissions = NULL` (`0029`), enquanto o manifest estático exige `ai:generate`.

## Decisão

- **Worker e rota**: `GET /remotes/manifest` no `api-worker`, que já é dono dos ingredientes, já valida o JWT e já tem o binding `INGREDIENTS_DB`. Sem binding novo nem Service Binding. O nome segue o padrão REST do worker (`/ingredients`, `/feature-flags`), sem extensão `.json` no path; o `Content-Type: application/json` já diz o formato.
- **Dados**: coluna nova `manifest TEXT` em `ingredients`, com o JSON de uma entrada do manifest (`id`, `name`, `type`, `entry`, `module`, `nav`). `NULL` = não é remote. `nav.requiredPermission` **não** é gravado no JSON: o endpoint o injeta a partir da coluna `permissions`, que é a única fonte de verdade da permissão.
- **Filtro**: `is_enabled = 1 AND manifest IS NOT NULL`, ordenado por `nome`. Fica o remote cuja `permissions` é nula ou está no array `permissions` do JWT. Uma linha com JSON inválido é ignorada (com log), sem derrubar a resposta.
- **Autenticação**:
  - sem header `Authorization`: 200 só com os remotes públicos (`permissions` nula), como o `/feature-flags`;
  - header mal formatado, token inválido ou expirado, ou token com `type !== "access"` (inclui o de refresh): 401. O token ruim nunca vira anônimo em silêncio;
  - as permissões vêm do JWT, não do D1 `dev-auth` (o `api-worker` não tem esse binding). Um token antigo reflete as permissões da emissão até expirar (1 h).
- **Resposta**: `{ "version": 1, "remotes": [...] }`, mesmo formato do manifest estático (sem mudança no parser do host). Headers `Cache-Control: private, no-store` (varia por usuário) e o CORS que o worker já usa (`*`).
- **Migrations** (o pedido era uma só; foi dividida em duas por causa do re-run do módulo d1, ver ADR 0028):
  - `0031_add_ingredients_manifest.sql`: só o `ALTER TABLE ... ADD COLUMN manifest TEXT`. Não é idempotente; no re-run falha com `duplicate column name: manifest`, esperado. Fica sozinha para que essa falha nunca impeça os `UPDATE`s de rodar (o `wrangler d1 execute --file` para no primeiro erro).
  - `0032_seed_ingredients_manifest.sql`: grava o manifest dos 4 remotes existentes (`micro-chat`, `micro-feature-flag`, `micro-arfiti`, `micro-generative-ui`), copiado do manifest estático, e alinha `micro-generative-ui` para `permissions = 'ai:generate'`. Cada `UPDATE` só preenche valor `NULL`, então o re-run é seguro e não sobrescreve edições posteriores.
  - Ordem no tfvars (`dev`): `0006, 0028, 0031, 0027, 0029, 0032`. As não idempotentes vêm antes; a `0032` fica por último porque atualiza linhas criadas pela `0027` e pela `0029`, e é idempotente, então o loop sai com status 0.

## Consequências

- Ligar e desligar um remote passa a ser um `PUT /ingredients/:id` com `is_enabled`, sem PR no wrapper.
- Criar um remote novo ou editar o `manifest` ainda é SQL manual: o CRUD de `/ingredients` não lê nem grava a coluna `manifest`.
- A ordem dos remotes passa a ser por `nome` (ARfiti, Chat, Feature flags, Generative UI), diferente da ordem do arquivo estático.
- Com a `0032`, `micro-generative-ui` passa a exigir `ai:generate` no manifest e em quem lê `permissions` via `GET /ingredients`. O `GET /feature-flags` não muda, porque não filtra por permissão.
- O host precisa de uma mudança à parte (`IanOliv/wrapper`): apontar `VITE_REMOTES_MANIFEST_URL` para este endpoint e enviar o `Authorization`. O manifest estático continua de fallback até lá.
- O CORS continua `*`; a origem explícita fica para a issue `IanOliv/wrapper#47`.

## Trade-offs

| Abordagem | Vantagens | Desvantagens |
|---|---|---|
| **Rota no `api-worker` (escolhida)** | Já tem o D1 e o JWT; zero infra nova | Permissões vêm só do JWT |
| Rota no `auth-worker` com binding de leitura para `dev-ingredient` | Permissões frescas do D1 `dev-auth` | Binding novo, dois workers donos da mesma tabela |
| Rota no `auth-worker` com Service Binding para o `api` | Isolamento | Dois saltos e um RPC novo para um filtro simples |
| **Coluna `manifest` em JSON (escolhida)** | Uma migration, formato igual ao do host | Sem validação de schema no D1 |
| Colunas novas (`entry`, `module`, `nav_*`) | Tipadas | Muitas colunas para um objeto aninhado (`nav`, `aliases`) |
| Tabela `remotes` ligada a `ingredients` | Normalizada | JOIN e CRUD novos sem necessidade hoje |
| **Anônimo recebe os públicos (escolhida)** | Igual ao `/feature-flags`; nav funciona antes do login | Expõe os remotes públicos sem login (já são públicos) |
| Anônimo recebe 401 | Mais fechado | Host sem nav antes do login |
