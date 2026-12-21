-- Migration: 0030_seed_ai_generate_permission
-- Description: Add ai:generate permission (POST /v1/generative-ui), assigned
-- to Admin only for the MVP.
-- INSERT OR IGNORE keeps it idempotent: the d1 module re-runs the whole
-- migration list whenever it changes and exits with the last file's status,
-- so this file must stay last in terraform.tfvars (see ADR 0028).
-- Created: 2026-12-21

INSERT OR IGNORE INTO permissions (id, resource, action, description) VALUES
('perm-ai-generate', 'ai', 'generate', 'Generate UI from a prompt');

INSERT OR IGNORE INTO profile_permissions (id, profile_id, permission_id) VALUES
('pp-admin-ai-generate', 'profile-admin', 'perm-ai-generate');
