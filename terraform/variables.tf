variable "account_id" {
  description = "Cloudflare account identifier."
  type        = string
  nullable    = false
  validation {
    condition     = can(regex("^[0-9a-f]{32}$", var.account_id))
    error_message = "account_id must be a 32-character lowercase hexadecimal Cloudflare account ID."
  }
}

variable "environment" {
  description = "Deployment environment."
  type        = string
  nullable    = false
  validation {
    condition     = contains(["dev", "staging", "prod"], var.environment)
    error_message = "environment must be dev, staging, or prod."
  }
}

variable "workers_subdomain" {
  description = "Cloudflare account subdomain for workers.dev URLs (e.g., '0xhackerspace' for *.0xhackerspace.workers.dev)."
  type        = string
  nullable    = false
}

variable "cloudflare_api_token" {
  description = "Cloudflare API token for running D1 migrations."
  type        = string
  sensitive   = true
  default     = ""
}

variable "jwt_secret" {
  description = "JWT secret key for signing and verifying tokens."
  type        = string
  sensitive   = true

  # A missing GitHub secret arrives as "", which would deploy every worker
  # without JWT_SECRET. Fail the plan instead.
  validation {
    condition     = length(var.jwt_secret) >= 32
    error_message = "jwt_secret must have at least 32 characters. Set TF_VAR_jwt_secret (JWT_SECRET GitHub secret in CI/CD)."
  }
}

variable "hf_token" {
  description = "Hugging Face personal access token with Inference Providers permission."
  type        = string
  sensitive   = true
  default     = ""
}

variable "kv_namespaces" {
  description = "KV namespaces keyed by a stable logical name."
  type        = map(object({ title = optional(string) }))
  default     = {}
  nullable    = false
}

variable "r2_buckets" {
  description = "R2 buckets keyed by a stable logical name."
  type = map(object({
    name          = optional(string)
    location      = optional(string)
    jurisdiction  = optional(string)
    storage_class = optional(string)
  }))
  default  = {}
  nullable = false
}

variable "d1_databases" {
  description = "D1 databases keyed by a stable logical name."
  type = map(object({
    name                  = optional(string)
    primary_location_hint = optional(string)
    run_migrations        = optional(bool, false)
    migrations            = optional(list(string), [])
  }))
  default  = {}
  nullable = false
}

variable "queues" {
  description = "Cloudflare Queues keyed by a stable logical name."
  type        = map(object({ name = optional(string) }))
  default     = {}
  nullable    = false
}

variable "dns_records" {
  description = "DNS records keyed by a stable logical name."
  type = map(object({
    zone_id = string
    name    = string
    type    = string
    content = string
    ttl     = optional(number, 1)
    proxied = optional(bool)
    comment = optional(string)
  }))
  default  = {}
  nullable = false
}

variable "workers" {
  description = "Workers and their configuration. Binding resource_key references a resource collection key."
  type = map(object({
    script_path        = string
    script_name        = optional(string)
    compatibility_date = string
    subdomain_enabled  = optional(bool, true)
    previews_enabled   = optional(bool, false)
    bindings = optional(list(object({
      name         = string
      type         = string
      resource_key = optional(string)
    })), [])
    additional_bindings = optional(list(map(string)), [])
    # Workers Rate Limiting bindings (type "ratelimit"). namespace_id is a
    # positive integer, as a string, unique within the Cloudflare account.
    # period must be 10 or 60 (seconds).
    rate_limit_bindings = optional(list(object({
      name         = string
      namespace_id = string
      limit        = number
      period       = number
    })), [])
    service_bindings = optional(list(object({
      name          = string
      target_worker = optional(string) # key in var.workers
      target_rag    = optional(string) # key in var.rag_stacks
      entrypoint    = optional(string) # WorkerEntrypoint class name, if not the default export
    })), [])
  }))
  default  = {}
  nullable = false
}

variable "rag_stacks" {
  description = "Retrieval-augmented generation stacks keyed by a stable logical name. Each stack owns a Worker, an R2 bucket and a Vectorize index."
  type = map(object({
    script_path          = string
    compatibility_date   = string
    name                 = optional(string)
    subdomain_enabled    = optional(bool, true)
    previews_enabled     = optional(bool, false)
    bucket_name          = optional(string)
    bucket_location      = optional(string)
    bucket_jurisdiction  = optional(string)
    bucket_storage_class = optional(string)
    index_name           = optional(string)
    embedding_model      = optional(string)
    generation_model     = optional(string)
    embedding_dimensions = optional(number)
    vector_metric        = optional(string)
    chunk_size           = optional(number)
    chunk_overlap        = optional(number)
    top_k                = optional(number)
    metadata_indexes     = optional(map(string), { documentId = "string", source = "string" })
    additional_bindings  = optional(list(map(string)), [])
    service_bindings = optional(list(object({
      name          = string
      target_worker = optional(string) # key in var.workers
      target_rag    = optional(string) # key in var.rag_stacks
      entrypoint    = optional(string) # WorkerEntrypoint class name, if not the default export
    })), [])
  }))
  default  = {}
  nullable = false
}
