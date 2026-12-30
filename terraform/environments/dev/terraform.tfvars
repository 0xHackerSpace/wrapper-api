# Fill IDs and resource declarations for development. Do not put tokens or secrets here.
account_id        = "dbe6f61104309ab5a6bf80c5721f4712"
environment       = "dev"
workers_subdomain = "0xhackerspace"
# cloudflare_api_token should be set via environment variable or HCP Terraform UI
# jwt_secret must come from the environment (export TF_VAR_jwt_secret="..."); CI/CD reads it from the JWT_SECRET GitHub secret. Never write it here.
# hf_token should be set via environment variable (export TF_VAR_hf_token="hf_...") or HCP Terraform UI

d1_databases = {
  auth = {
    name                  = "dev-auth"
    primary_location_hint = "wnam"
    run_migrations        = true
    migrations = [
      "migrations/0001_create_users.sql",
      "migrations/0002_create_auth_logs.sql",
      "migrations/0003_seed_users.sql",
      "migrations/0004_add_profiles_and_permissions.sql",
      "migrations/0005_seed_roles_and_permissions.sql",
      "migrations/0008_seed_graph_permissions.sql",
      "migrations/0009_seed_ingredient_permissions.sql",
      "migrations/0011_seed_ai_permissions.sql",
      "migrations/0012_seed_auth_stats_permission.sql",
      "migrations/0013_add_graphrag_permission.sql",
      "migrations/0017_seed_agent_permissions.sql",
      "migrations/0024_seed_team_permissions.sql",
      "migrations/0026_seed_huggingface_permission.sql",
      "migrations/0030_seed_ai_generate_permission.sql"
    ]
  }
  ingredient = {
    name                  = "dev-ingredient"
    primary_location_hint = "wnam"
    run_migrations        = true
    migrations = [
      "migrations/0006_create_ingredients.sql",
      # 0028 (ALTER, not idempotent) before the INSERT OR IGNORE seeds (0027,
      # 0029): the d1 module loop exits with the last file's status, so an
      # idempotent seed must stay last. See the 0028 header.
      "migrations/0028_add_ingredients_is_enabled.sql",
      # 0031 (ALTER, not idempotent) too; 0032 fills rows seeded by 0027/0029.
      "migrations/0031_add_ingredients_manifest.sql",
      "migrations/0027_seed_wrapper_nav_pages.sql",
      "migrations/0029_seed_remote_ingredients.sql",
      "migrations/0032_seed_ingredients_manifest.sql"
    ]
  }
  graph = {
    name                  = "dev-graph"
    primary_location_hint = "wnam"
    # run_migrations = true: aplicado automaticamente pelo terraform_data
    # do modulo d1 durante o apply. 0007 ja criou nodes/edges com dados;
    # 0010 e ALTER-based e faz backfill para nao perder linhas existentes.
    run_migrations = true
    migrations = [
      "migrations/0007_create_graph_nodes_and_edges.sql",
      "migrations/0010_add_graph_containers_and_access.sql"
    ]
  }
  chat = {
    name                  = "dev-chat"
    primary_location_hint = "wnam"
    run_migrations        = true
    migrations = [
      "migrations/0014_create_chat_sessions.sql",
      "migrations/0015_add_chat_access.sql",
      "migrations/0018_add_agent_snapshot_to_chat_sessions.sql",
      "migrations/0020_add_agent_tools_snapshot_to_chat_sessions.sql",
      "migrations/0022_add_agent_graph_id_snapshot_to_chat_sessions.sql",
      "migrations/0025_add_team_support_to_chat.sql"
    ]
  }
  agents = {
    name                  = "dev-agents"
    primary_location_hint = "wnam"
    run_migrations        = true
    migrations = [
      "migrations/0016_create_agents.sql",
      "migrations/0019_add_tools_to_agents.sql",
      "migrations/0021_add_graph_id_to_agents.sql",
      "migrations/0023_create_agent_teams.sql"
    ]
  }
}

workers = {
  api = {
    script_path        = "workers/api/dist/index.mjs"
    compatibility_date = "2026-08-24"
    bindings = [
      {
        name         = "INGREDIENTS_DB"
        type         = "d1"
        resource_key = "ingredient"
      }
    ]
    service_bindings = [
      { name = "GRAPH_WORKER", target_worker = "graph" }
    ]
  }
  auth = {
    script_path        = "workers/auth/dist/index.mjs"
    compatibility_date = "2026-08-24"
    bindings = [
      {
        name         = "DB"
        type         = "d1"
        resource_key = "auth"
      }
    ]
  }
  ai = {
    script_path        = "workers/ai/dist/index.mjs"
    compatibility_date = "2026-08-24"
    bindings = [
      {
        name = "AI"
        type = "ai"
      },
      {
        name         = "CHAT_DB"
        type         = "d1"
        resource_key = "chat"
      },
      {
        name         = "AGENTS_DB"
        type         = "d1"
        resource_key = "agents"
      }
    ]
    additional_bindings = [
      # Model behind POST /v1/generative-ui. The id picks the provider: "@cf/..."
      # is Workers AI, "openrouter/..." goes through AI Gateway (ADR 0029).
      {
        name = "GENERATIVE_UI_MODEL"
        type = "plain_text"
        text = "openrouter/nvidia/nemotron-3.5-super-vl:free"
      }
    ]
    # Per-user (JWT sub) limit on POST /v1/generative-ui: 10 requests per 60 s.
    # Keep period in sync with GENERATIVE_UI_RATE_LIMIT_PERIOD in
    # workers/ai/src/index.mjs (used for Retry-After).
    rate_limit_bindings = [
      {
        name         = "GENERATIVE_UI_RATE_LIMITER"
        namespace_id = "1001"
        limit        = 10
        period       = 60
      }
    ]
    service_bindings = [
      { name = "RAG_WORKER", target_rag = "rag" },
      { name = "GRAPH_WORKER", target_worker = "graph" }
    ]
  }
  graph = {
    script_path        = "workers/graph/dist/index.mjs"
    compatibility_date = "2026-08-24"
    bindings = [
      {
        name         = "GRAPH_DB"
        type         = "d1"
        resource_key = "graph"
      }
    ]
  }
  graphrag = {
    script_path        = "workers/graphrag/dist/index.mjs"
    compatibility_date = "2026-08-24"
    service_bindings = [
      { name = "RAG_WORKER", target_rag = "rag" },
      { name = "GRAPH_WORKER", target_worker = "graph" },
      { name = "AI_WORKER", target_worker = "ai" }
    ]
  }
  huggingface = {
    script_path        = "workers/huggingface/dist/index.mjs"
    compatibility_date = "2026-08-24"
  }
}

rag_stacks = {
  rag = {
    script_path        = "workers/rag/dist/index.mjs"
    compatibility_date = "2026-08-24"
    service_bindings = [
      { name = "GRAPH_WORKER", target_worker = "graph" },
      { name = "AI_WORKER", target_worker = "ai" }
    ]
  }
}