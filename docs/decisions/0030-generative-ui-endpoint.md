# ADR 0030: Endpoint de Generative UI no AI Worker (`ai:generate`)

O `ai-worker` ganha `POST /v1/generative-ui`, que transforma um prompt em OpenUI Lang para o remote `ingredient-generative-ui`. Complementa o [ADR 0021](0021-chat-streaming.md) e o [ADR 0029](0029-openrouter-ai-gateway-models.md).

## Contexto

- O remote renderiza OpenUI Lang (linhas `id = Expr`) usando só os componentes de um catálogo próprio.
- O contrato do front é `{ "prompt": string }` na entrada e texto puro em stream na saída, sem SSE e sem JSON.
- No MVP, só o profile Admin pode gerar telas.

## Decisão

- **Rota**: `POST /v1/generative-ui` no `ai-worker`, com resposta `text/plain` em stream. Reusa `chatCompletionStream()`.
- **Permission**: `ai:generate`, separada de `ai:chat`, atribuída só ao Admin (migration `0030`, `INSERT OR IGNORE`, última da lista do `dev-auth`).
- **Modelo**: variável `GENERATIVE_UI_MODEL` (`plain_text` no tfvars). O prefixo do id define o provedor: `@cf/` é Workers AI; `openrouter/` passa pelo AI Gateway e precisa estar na allowlist do ADR 0029. Valor inicial: `openrouter/nvidia/nemotron-3.5-super-vl:free`.
- **System prompt**: texto gerado por `buildSystemPrompt()` do ingredient e guardado em `lib/generative-ui-prompt.mjs`, sem adicionar `@openuidev/lang-core` e `zod` ao worker.
- **Limites**: prompt de até 4000 caracteres e resposta de até 4096 tokens.
- **Rate limit por usuário**: 10 requisições por 60 s por `sub` do JWT, com o binding de Rate Limiting do Workers `GENERATIVE_UI_RATE_LIMITER` (`rate_limit_bindings` do worker `ai` no tfvars, `namespace_id = "1001"`). Acima do limite, `429` com `type: "rate_limit_error"` e `Retry-After: 60` (o período inteiro, porque `limit()` só responde sim ou não). A checagem vem depois de `requirePermission`, então `401`/`403` não consomem cota, e antes da validação do corpo.
- **Erros**: `401`, `403` e `400` como nas outras rotas. Falha do modelo antes do primeiro byte vira `500`; depois disso o stream é abortado, para o cliente não tratar texto parcial como completo.

## Consequências

- Mudou o catálogo no ingredient, é preciso regenerar `lib/generative-ui-prompt.mjs`. Nada detecta a diferença automaticamente.
- O worker não valida o OpenUI Lang gerado; quem faz o parse e ignora componentes desconhecidos é o front.
- O limite é contado por localização da Cloudflare e é eventualmente consistente: é uma proteção contra loop de cliente, não uma cota exata.
- Sem o binding (antes do deploy, ou em testes), a rota segue sem limite e loga um `console.warn`. É falha aberta de propósito, diferente do resto do repo: perder o limite é menos grave que derrubar a rota.
- O período do binding e a constante `GENERATIVE_UI_RATE_LIMIT_PERIOD` em `index.mjs` (usada no `Retry-After`) precisam ficar iguais. O binding só aceita período de 10 ou 60 s.
- O `429` do provedor (OpenRouter) é repassado como `429` com o mesmo tipo `rate_limit_error`.
- Tokens emitidos antes da migration não têm `ai:generate`: é preciso novo login.
- Validado em `wrangler dev` com o modelo real em dois prompts (painel e formulário).

## Trade-offs

| Abordagem | Vantagens | Desvantagens |
|---|---|---|
| **Prompt gerado e versionado (escolhida)** | Sem dependências novas no worker | Precisa regenerar quando o catálogo muda |
| Copiar `catalog.ts` e `prompt.ts` | Prompt sempre vem do catálogo | Adiciona `lang-core` e `zod`; a cópia também diverge |
| Reusar `/v1/chat/completions` | Nenhuma rota nova | Front teria de conhecer o system prompt e o SSE |
