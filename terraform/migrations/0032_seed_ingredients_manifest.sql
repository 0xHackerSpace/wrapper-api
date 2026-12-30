-- Migration: 0032_seed_ingredients_manifest
-- Description: Move the static remotes.manifest.json entries (IanOliv/wrapper,
-- remotes-manifest/) into ingredients.manifest for the 4 existing remotes
-- (rows from 0027 and 0029), and align micro-generative-ui with the static
-- manifest: permissions = 'ai:generate' (was NULL in 0029).
-- nav.requiredPermission is NOT stored in the JSON: GET /remotes/manifest
-- derives it from the permissions column (single source of truth).
-- Idempotent: every UPDATE only fills a NULL, so a re-run of the d1 module
-- never overwrites later edits. Listed last in terraform.tfvars (after 0027
-- and 0029, whose rows it updates), so the module loop exits 0 (see 0028).
-- Created: 2026-12-30

UPDATE ingredients SET permissions = 'ai:generate'
WHERE id = 'micro-generative-ui' AND permissions IS NULL;

UPDATE ingredients SET manifest = '{"id":"chat","name":"chat_remote","type":"module","entry":"https://ingredient-chat.0xhackerspace.workers.dev/remoteEntry.js","module":"Chat","nav":{"title":"Chat","icon":"ChatTeardropDots","group":"modules","description":"Conversations","aliases":["messages","talk","dm"]}}'
WHERE id = 'micro-chat' AND manifest IS NULL;

UPDATE ingredients SET manifest = '{"id":"feature-flag","name":"feature_flag_remote","type":"module","entry":"https://ingredient-feature-flag.0xhackerspace.workers.dev/remoteEntry.js","module":"FeatureFlag","nav":{"title":"Feature flags","icon":"ToggleRight","group":"labs","description":"Feature flags","aliases":["flags","features","toggles"]}}'
WHERE id = 'micro-feature-flag' AND manifest IS NULL;

UPDATE ingredients SET manifest = '{"id":"arfiti","name":"arfiti_remote","type":"module","entry":"https://ingredient-arfiti.0xhackerspace.workers.dev/remoteEntry.js","module":"Arfiti","nav":{"title":"ARfiti","icon":"Camera","group":"labs","description":"ARfiti","aliases":["ar","arfiti"],"fullBleed":true}}'
WHERE id = 'micro-arfiti' AND manifest IS NULL;

UPDATE ingredients SET manifest = '{"id":"generative-ui","name":"generative_ui_remote","type":"module","entry":"https://ingredient-generative-ui.0xhackerspace.workers.dev/remoteEntry.js","module":"GenerativeUi","nav":{"title":"Generative UI","icon":"ChatTeardropDots","group":"labs","description":"Generative UI","aliases":["generative-ui","genui","ui"]}}'
WHERE id = 'micro-generative-ui' AND manifest IS NULL;
