# ADR 0028: `is_enabled` em Ingredientes e Ordem de Migrations Não Idempotentes

Ingredientes ganham o campo `is_enabled` (migration `0028`). A migration não é idempotente, o que exige uma ordem específica na lista do D1 `dev-ingredient`. Complementa o [ADR 0006](0006-ingredients-crud-api.md) e o [ADR 0004](0004-d1-multiple-databases.md).

## Contexto

- Era preciso marcar ingredientes como habilitados/desabilitados sem apagá-los.
- SQLite não tem `ADD COLUMN IF NOT EXISTS`, então `0028_add_ingredients_is_enabled.sql` falha se re-executada.
- O módulo `terraform/modules/d1/main.tf` (`terraform_data` + `local-exec`) re-executa a lista inteira de migrations quando qualquer arquivo muda, e o status de saída do loop é o do último arquivo.

## Decisão

- **Schema**: `is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0,1))`. Linhas existentes ficam habilitadas.
- **API**: todo ingrediente retornado tem `is_enabled: boolean`. `POST /ingredients` e `PUT /ingredients/:id` aceitam `is_enabled` opcional (boolean JSON); outro tipo retorna `400 {"error": "is_enabled must be a boolean"}`. Sem o campo no POST, vale `true`. `GET /ingredients` continua listando todos, sem filtro.
- **Ordem no tfvars (`dev`)**: `0006, 0028, 0027` (depois acrescida da `0029`, seed também idempotente, no fim). As migrations idempotentes e a não idempotente ficam de modo que a última (`0027`, `INSERT OR IGNORE`) tenha sucesso, e o loop saia com status 0 mesmo no re-run.
- No re-run, os erros `duplicate column name: is_enabled` e `index idx_ingredients_slug already exists` são esperados e ignorados.

## Consequências

- Reordenar a lista ou adicionar uma migration depois da `0028` pode fazer o `terraform apply` falhar no re-run.
- Toda nova migration não idempotente neste D1 precisa respeitar a mesma regra (ficar antes de uma idempotente final) ou o módulo d1 precisa ser corrigido.
- Desabilitar não remove nada; consumidores que quiserem ocultar itens devem filtrar por `is_enabled` no cliente.

## Trade-offs

| Abordagem | Vantagens | Desvantagens |
|---|---|---|
| **Ordenar a lista no tfvars (escolhida)** | Sem mudar o módulo d1 | Convenção frágil, depende de ordem |
| Tracking de migrations aplicadas no módulo d1 | Correto e robusto | Mexe em módulo compartilhado; fora de escopo |
| Filtrar `is_enabled` em `GET /ingredients` | Oculta itens por padrão | Quebra contrato; não pedido |
