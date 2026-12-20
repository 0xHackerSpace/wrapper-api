# ADR 0027: Troca de Senha do Próprio Usuário no Auth Worker

O Worker `auth` ganha `POST /change-password`, que permite a um usuário autenticado trocar a própria senha. Complementa o [ADR 0007](0007-rbac-jwt-permissions.md) (JWT/RBAC) e segue o padrão de rotas protegidas do [ADR 0013](0013-jwt-permission-enforcement.md), mas sem permission nova.

## Contexto

- Não havia como um usuário alterar a senha após o `/signup`.
- O projeto não tem envio de e-mail, então "esqueci a senha" não é viável hoje.

## Decisão

- **Endpoint**: `POST /change-password`, `Authorization: Bearer <access token>`, corpo `{ "currentPassword", "newPassword" }`. Sucesso: `200 {"success": true}`. Token do tipo `refresh` é recusado com `401`.
- **Sem permission nova**: qualquer usuário autenticado troca a própria senha. O alvo é sempre o `sub` do JWT; não há `userId` no corpo, então não é possível trocar a senha de outro usuário.
- **Validação (`400`)**: corpo inválido, campos ausentes ou não-string, `newPassword` com menos de `MIN_PASSWORD_LENGTH` (8) caracteres (constante agora compartilhada com `/signup`), `newPassword` igual à atual.
- **`401` genérico**: sem token, token inválido/refresh, senha atual errada, usuário inexistente ou inativo. Nos casos de credencial a mensagem é sempre `"Invalid credentials"`, para não vazar existência de conta.
- **`500`** se o binding `DB` não existir.
- **Hash**: PBKDF2-SHA256, igual ao signup; `users.updated_at` é atualizado.
- **Auditoria**: tentativas gravadas em `auth_logs` com action `change_password` e status `success`/`failed`. Senhas e hashes nunca são logados.
- **Sem migration e sem mudança de Terraform.**

## Consequências

- JWT é stateless e não há revogação nem `/logout` server-side: access e refresh tokens emitidos antes da troca continuam válidos até expirar (1 h / 7 dias). Trocar a senha não derruba sessões existentes.
- Não há limite de tentativas na rota: um token roubado permite tentar adivinhar a senha atual. Mitigação (rate limit) fica para depois.
- Recuperação de senha por e-mail ("esqueci a senha") está fora de escopo até existir envio de e-mail.

## Trade-offs

| Abordagem | Vantagens | Desvantagens |
|---|---|---|
| **Rota autenticada sem permission nova (escolhida)** | Sem migration; todo usuário pode trocar a própria senha; sem risco de escalar para outro usuário | Não há como restringir quem pode trocar a senha via RBAC |
| Permission dedicada (`auth:change_password`) | Controle fino | Exige migration e seed para todos os profiles, para uma ação que todo usuário deve ter |
| Revogar tokens antigos na troca | Segurança maior | Exige estado (denylist/versão de token) em um JWT stateless; fora de escopo |

## Próximos Passos

- [ ] Estratégia de revogação de tokens (ex: `password_changed_at` checado no `verifyToken`)
- [ ] Rate limit em `/change-password` e `/login`
- [ ] Fluxo "esqueci a senha" quando houver envio de e-mail

## Referências

- [[0007-rbac-jwt-permissions|ADR 0007: RBAC + JWT authentication]]
- [[0013-jwt-permission-enforcement|ADR 0013: Enforcement de Permissões do JWT nos Workers]]
- [[0014-ai-chat-and-auth-stats-permission-enforcement|ADR 0014: Enforcement de Permissões no AI Worker e no /stats]]
