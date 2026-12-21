# ADR 0029: Modelos Gratuitos do OpenRouter no AI Worker via Cloudflare AI Gateway

O `ai-worker` passa a aceitar dois modelos gratuitos do OpenRouter, chamados pelo Cloudflare AI Gateway com o mesmo binding `env.AI` já usado para o Workers AI. Complementa o [ADR 0008](0008-openai-compatible-ai-api.md) e o [ADR 0023](0023-agent-tool-calling.md).

## Contexto

- O catálogo do `ai-worker` tinha só modelos do Workers AI.
- Qualquer usuário com `ai:chat` pode chamar `/v1/chat/completions` e as sessões; um modelo pago do OpenRouter gastaria o saldo da conta do dono.
- O AI Gateway guarda a chave do provider (BYOK) e registra logs das chamadas, que podem conter o texto das conversas.

## Decisão

- **Modelos permitidos** (somente gratuitos): `openrouter/z-ai/glm-5.3:free` e `openrouter/nvidia/nemotron-3.5-super-vl:free`. Qualquer outro id com prefixo `openrouter/` retorna `400 Unsupported OpenRouter model: <id>`, em `/v1/chat/completions`, `POST`/`PATCH /v1/agents` e `POST /v1/sessions/:id/messages`. Ambos aparecem em `GET /v1/models` com `owned_by: "openrouter"`.
- **Roteamento**: `lib/openrouter.mjs` (`runModel`) envia `openrouter/*` para `env.AI.gateway("default").run({ provider: "openrouter", endpoint: "chat/completions", ... })` e o resto para `env.AI.run()`. As respostas voltam no mesmo formato, então `lib/ai.mjs` não precisa saber o provider.
- **Chave**: fica no gateway (Provider Keys, alias `default`), não no worker. Sem novo secret, binding ou variável Terraform; o worker não envia `Authorization` (chamadas via binding já são autenticadas). O gateway `default` e a chave são configurados **manualmente** no dashboard da Cloudflare, fora do Terraform.
- **Logs**: header `cf-aig-collect-log-payload: false` em toda chamada, então o gateway guarda só metadados, sem o texto de prompts e respostas.
- **Reasoning**: enviado por modelo (`glm`: `{effort: "low", exclude: true}`; `nemotron`: `{enabled: false}`), pois o `glm` não desliga o reasoning e o default consumiria o `max_tokens` antes da resposta.
- **Streaming**: o parser SSE ignora comentários (keep-alive do OpenRouter) e CRLF, traduz chunks no formato OpenAI e emite chunk de erro se o stream falha ou termina vazio.
- **Tool calling**: mensagens de tool são convertidas para o formato OpenAI (`tool_calls`/`tool_call_id`); resultados de tool recarregados do histórico, sem `tool_calls` anterior, são descartados.

## Consequências

- Nenhum recurso Terraform novo; o gateway e a chave dependem de setup manual por ambiente.
- **Não verificado**: nenhuma chamada real pelo gateway foi feita; só há testes com mocks (`tests/ai-worker.test.mjs`).
- Modelos gratuitos podem retornar `429` ou sair do catálogo do OpenRouter. Um `429` do upstream chega ao cliente como `429` (`rate_limit_error`, com `Retry-After` quando informado); as demais falhas do provedor viram `502` (`upstream_error`), com o status original na mensagem.
- Agent ou sessão antigos com modelo não permitido falham com `400` só depois de a mensagem do usuário ser salva.
- Com tools, o replay do stream e a última chamada forçada enviam o histórico de tools sem o campo `tools`, e o OpenRouter pode recusar.
- O header de logs controla só o gateway; o que o OpenRouter e o provider do modelo retêm está fora do nosso controle.
- Liberar outro modelo exige mudar `OPENROUTER_MODELS` e fazer deploy.

## Trade-offs

| Abordagem | Vantagens | Desvantagens |
|---|---|---|
| **Gateway com BYOK, reusando `env.AI` (escolhida)** | Sem secret nem binding novos; logs controláveis | Setup manual fora do Terraform |
| Secret do worker (padrão `HF_TOKEN`, [ADR 0026](0026-huggingface-worker.md)) | Tudo no Terraform | Mais um secret; sem os recursos do gateway |
| Worker dedicado | Isolamento total | Mais infraestrutura para dois modelos |
| Hugging Face pelo gateway | Um caminho único | Fora de escopo; o `huggingface-worker` já cobre |
| Liberar qualquer `openrouter/*` | Flexível | Qualquer `ai:chat` gastaria o saldo |
