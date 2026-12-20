-- Migration: 0027_seed_wrapper_nav_pages
-- Description: Seed the wrapper front-end navbar pages as ingredients
-- (type "page"; federated micro components / remotes use type "micro" and
-- the "micro-" id/slug prefix), so the ingredient-feature-flag micro component lists them
-- via GET /ingredients. url = relative route in the wrapper host app.
-- INSERT OR IGNORE keeps it idempotent: the d1 module re-runs the whole
-- migration list whenever any file in it changes.
-- Note: a direct INSERT skips the api-worker's graph sync
-- (syncIngredientCreated); a later PUT on each row self-heals the node.
-- Created: 2026-12-20

INSERT OR IGNORE INTO ingredients (id, nome, slug, type, url, permissions) VALUES
('page-card',               'Cards',             'page-card',               'page', '/card',                  NULL),
('page-smarttoir',          'Sensors',           'page-smarttoir',          'page', '/SmartToir',             NULL),
('page-arfiti',             'ARfiti',            'page-arfiti',             'page', '/ARfiti',                NULL),
('page-deck',               'DeckBoard',         'page-deck',               'page', '/Deck',                  NULL),
('page-deck-board-session', 'DeckBoard session', 'page-deck-board-session', 'page', '/deck-board-session',    NULL),
('page-deck-development',   'Deck development',  'page-deck-development',   'page', '/deck-development',      NULL),
('page-stage',              'Stage',             'page-stage',              'page', '/Stage',                 NULL),
('micro-chat',              'Chat',              'micro-chat',              'micro', '/modules/chat',          'ai:chat'),
('micro-feature-flag',      'Feature flags',     'micro-feature-flag',      'micro', '/modules/feature-flag',  NULL);
