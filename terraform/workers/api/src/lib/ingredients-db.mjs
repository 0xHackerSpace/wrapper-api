// D1 stores is_enabled as 0/1; the API exposes a JSON boolean.
function toIngredient(row) {
  return { ...row, is_enabled: !!row.is_enabled };
}

export async function getAllIngredients(db) {
  if (!db) {
    throw new Error("Database not configured");
  }

  const results = await db
    .prepare("SELECT id, nome, slug, type, reference, url, permissions, is_enabled, created_at, updated_at FROM ingredients ORDER BY nome")
    .all();

  return (results.results || []).map(toIngredient);
}

export async function getEnabledIngredientNames(db) {
  if (!db) {
    throw new Error("Database not configured");
  }

  const results = await db
    .prepare("SELECT nome FROM ingredients WHERE is_enabled = 1 ORDER BY nome")
    .all();

  return (results.results || []).map((row) => ({ name: row.nome }));
}

// Enabled ingredients that are federated remotes (manifest set), for GET /remotes/manifest.
export async function getEnabledRemoteManifests(db) {
  if (!db) {
    throw new Error("Database not configured");
  }

  const results = await db
    .prepare("SELECT id, manifest, permissions FROM ingredients WHERE is_enabled = 1 AND manifest IS NOT NULL ORDER BY nome")
    .all();

  return results.results || [];
}

export async function getIngredientById(db, id) {
  if (!db) {
    throw new Error("Database not configured");
  }

  const result = await db
    .prepare("SELECT id, nome, slug, type, reference, url, permissions, is_enabled, created_at, updated_at FROM ingredients WHERE id = ?")
    .bind(id)
    .first();

  return result ? toIngredient(result) : null;
}

export async function getIngredientBySlug(db, slug) {
  if (!db) {
    throw new Error("Database not configured");
  }

  const result = await db
    .prepare("SELECT id, nome, slug, type, reference, url, permissions, is_enabled, created_at, updated_at FROM ingredients WHERE slug = ?")
    .bind(slug)
    .first();

  return result ? toIngredient(result) : null;
}

export async function createIngredient(db, { id, nome, slug, type, reference, url, permissions, is_enabled }) {
  if (!db) {
    throw new Error("Database not configured");
  }

  const existingSlug = await getIngredientBySlug(db, slug);
  if (existingSlug) {
    throw new Error("Ingredient with this slug already exists");
  }

  const columns = ["id", "nome", "slug", "type", "reference", "url", "permissions"];
  const values = [id, nome, slug, type, reference || null, url || null, permissions || null];
  if (is_enabled !== undefined) {
    columns.push("is_enabled");
    values.push(is_enabled ? 1 : 0);
  }

  const result = await db
    .prepare(`INSERT INTO ingredients (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
    .bind(...values)
    .run();

  if (!result.success) {
    throw new Error("Failed to create ingredient");
  }

  return getIngredientById(db, id);
}

export async function updateIngredient(db, id, { nome, slug, type, reference, url, permissions, is_enabled }) {
  if (!db) {
    throw new Error("Database not configured");
  }

  const existing = await getIngredientById(db, id);
  if (!existing) {
    throw new Error("Ingredient not found");
  }

  if (slug && slug !== existing.slug) {
    const existingSlug = await getIngredientBySlug(db, slug);
    if (existingSlug) {
      throw new Error("Ingredient with this slug already exists");
    }
  }

  const updates = [];
  const values = [];

  if (nome !== undefined) {
    updates.push("nome = ?");
    values.push(nome);
  }
  if (slug !== undefined) {
    updates.push("slug = ?");
    values.push(slug);
  }
  if (type !== undefined) {
    updates.push("type = ?");
    values.push(type);
  }
  if (reference !== undefined) {
    updates.push("reference = ?");
    values.push(reference);
  }
  if (url !== undefined) {
    updates.push("url = ?");
    values.push(url);
  }
  if (permissions !== undefined) {
    updates.push("permissions = ?");
    values.push(permissions);
  }

  if (is_enabled !== undefined) {
    updates.push("is_enabled = ?");
    values.push(is_enabled ? 1 : 0);
  }

  if (updates.length === 0) {
    return existing;
  }

  updates.push("updated_at = CURRENT_TIMESTAMP");
  values.push(id);

  const query = `UPDATE ingredients SET ${updates.join(", ")} WHERE id = ?`;

  const result = await db.prepare(query).bind(...values).run();

  if (!result.success) {
    throw new Error("Failed to update ingredient");
  }

  return getIngredientById(db, id);
}

export async function deleteIngredient(db, id) {
  if (!db) {
    throw new Error("Database not configured");
  }

  const existing = await getIngredientById(db, id);
  if (!existing) {
    throw new Error("Ingredient not found");
  }

  const result = await db
    .prepare("DELETE FROM ingredients WHERE id = ?")
    .bind(id)
    .run();

  if (!result.success) {
    throw new Error("Failed to delete ingredient");
  }

  return existing;
}
