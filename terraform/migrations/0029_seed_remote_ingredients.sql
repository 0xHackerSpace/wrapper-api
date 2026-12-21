-- Migration: 0029_seed_remote_ingredients
-- Description: Seed the generative-ui and arfiti federated remotes as
-- ingredients (type "micro", same convention as 0027), so the
-- ingredient-feature-flag micro component lists them via GET /ingredients.
-- micro-arfiti is the remote (/modules/arfiti); page-arfiti (0027) is the
-- native page and stays as is.
-- INSERT OR IGNORE keeps it idempotent, and it is listed last in
-- terraform.tfvars, so the d1 module loop still exits 0 (see 0028).
-- Created: 2026-12-21

INSERT OR IGNORE INTO ingredients (id, nome, slug, type, url, permissions) VALUES
('micro-generative-ui', 'Generative UI', 'micro-generative-ui', 'micro', '/modules/generative-ui', NULL),
('micro-arfiti',        'ARfiti',        'micro-arfiti',        'micro', '/modules/arfiti',        NULL);
