-- Migration: 0028_add_ingredients_is_enabled
-- Description: Add is_enabled flag to ingredients (SQLite has no boolean:
-- INTEGER 0/1, default 1 so existing rows and the 0027 seed stay enabled).
-- NOT idempotent: SQLite has no ADD COLUMN IF NOT EXISTS. The d1 module
-- re-runs the whole migration list when any file changes, so on a rerun this
-- file fails with "duplicate column name: is_enabled" (expected, harmless).
-- The module loop's exit status is the LAST file's, so in terraform.tfvars
-- this file is listed BEFORE the idempotent 0027 seed on purpose.
-- Created: 2026-12-20

ALTER TABLE ingredients ADD COLUMN is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1));
