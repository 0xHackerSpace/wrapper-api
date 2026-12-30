-- Migration: 0031_add_ingredients_manifest
-- Description: Add the manifest column (TEXT holding one remotes.manifest.json
-- entry as JSON) to ingredients, read by the api-worker's GET /remotes/manifest.
-- NULL = not a federated remote (pages, plain ingredients).
-- NOT idempotent, same as 0028: SQLite has no ADD COLUMN IF NOT EXISTS, so a
-- re-run of the d1 module fails here with "duplicate column name: manifest"
-- (expected, harmless). Kept alone in its own file so that failure never
-- skips the data seed in 0032, and listed BEFORE the idempotent seeds in
-- terraform.tfvars so the module loop still exits 0.
-- Created: 2026-12-30

ALTER TABLE ingredients ADD COLUMN manifest TEXT;
