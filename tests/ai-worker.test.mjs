// Runs with the Node.js test runner and no dependencies: node --test tests
import assert from "node:assert/strict";
import test from "node:test";

import AiWorker from "../terraform/workers/ai/src/index.mjs";
import { generateToken } from "../terraform/workers/ai/src/lib/jwt.mjs";

const JWT_SECRET = "test-secret";

// In-memory mock of CHAT_DB (dev-chat: chat_sessions + chat_access +
// chat_messages), same approach as tests/graph-worker.test.mjs's
// createGraphDB(): interprets prepare(sql).bind(...).first()/.all()/.run()
// via substring matching on the query text rather than executing real SQL.
// chat_access mirrors graph_access (see graph-worker.test.mjs's createGraphDB
// + seedGraph) adapted to sessions instead of graphs.
function createChatDB(seedSessions = [], seedAccess = [], seedMessages = []) {
  const sessions = [...seedSessions];
  const access = [...seedAccess];
  const messages = [...seedMessages];

  // Monotonic fake clock so created_at/updated_at strictly increase across
  // inserts/updates, even when several happen within the same millisecond --
  // needed to deterministically test ordering/pagination.
  let clock = 0;
  function nextTimestamp() {
    clock += 1;
    return new Date(Date.UTC(2024, 0, 1, 0, 0, 0, clock)).toISOString();
  }

  function makeStatement(sql) {
    let boundArgs = [];
    return {
      bind(...args) {
        boundArgs = args;
        return this;
      },
      async first() {
        if (sql.includes("FROM chat_sessions") && sql.includes("WHERE id = ?")) {
          const [id] = boundArgs;
          return sessions.find((s) => s.id === id) || null;
        }
        if (sql.includes("FROM chat_messages") && sql.includes("WHERE id = ?")) {
          const [id] = boundArgs;
          return messages.find((m) => m.id === id) || null;
        }
        if (sql.includes("FROM chat_access") && sql.includes("WHERE session_id = ? AND user_id = ?")) {
          const [sessionId, userId] = boundArgs;
          return access.find((a) => a.session_id === sessionId && a.user_id === userId) || null;
        }
        return null;
      },
      async all() {
        if (sql.includes("FROM chat_sessions cs") && sql.includes("JOIN chat_access ca")) {
          const hasCursor = sql.includes("cs.updated_at <");
          const userId = boundArgs[0];
          let cursorValue = null;
          let cursorId = null;
          let limit;
          if (hasCursor) {
            [, cursorValue, , cursorId, limit] = boundArgs;
          } else {
            [, limit] = boundArgs;
          }

          let results = sessions
            .filter((s) => access.some((a) => a.session_id === s.id && a.user_id === userId))
            .map((s) => ({ ...s, role: access.find((a) => a.session_id === s.id && a.user_id === userId).role }))
            .sort((a, b) => {
              const byUpdated = (b.updated_at || "").localeCompare(a.updated_at || "");
              return byUpdated !== 0 ? byUpdated : (b.id || "").localeCompare(a.id || "");
            });

          if (hasCursor) {
            results = results.filter(
              (s) => s.updated_at < cursorValue || (s.updated_at === cursorValue && s.id < cursorId)
            );
          }

          return { results: results.slice(0, limit) };
        }
        if (sql.includes("FROM chat_messages cm") && sql.includes("WHERE cm.session_id = ?")) {
          const hasCursor = sql.includes("cm.created_at >");
          const sessionId = boundArgs[0];
          let cursorValue = null;
          let cursorId = null;
          let limit;
          if (hasCursor) {
            [, cursorValue, , cursorId, limit] = boundArgs;
          } else {
            [, limit] = boundArgs;
          }

          let results = messages
            .filter((m) => m.session_id === sessionId)
            .sort((a, b) => {
              const byCreated = (a.created_at || "").localeCompare(b.created_at || "");
              return byCreated !== 0 ? byCreated : (a.id || "").localeCompare(b.id || "");
            });

          if (hasCursor) {
            results = results.filter(
              (m) => m.created_at > cursorValue || (m.created_at === cursorValue && m.id > cursorId)
            );
          }

          return { results: results.slice(0, limit) };
        }
        if (sql.includes("FROM chat_messages") && sql.includes("ORDER BY created_at DESC LIMIT ?")) {
          const [sessionId, limit] = boundArgs;
          const results = messages
            .filter((m) => m.session_id === sessionId)
            .sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""))
            .slice(0, limit);
          return { results };
        }
        if (sql.includes("FROM chat_access") && sql.includes("WHERE session_id = ?") && sql.includes("ORDER BY created_at")) {
          const [sessionId] = boundArgs;
          const results = access
            .filter((a) => a.session_id === sessionId)
            .sort((x, y) => (x.created_at || "").localeCompare(y.created_at || ""));
          return { results };
        }
        return { results: [] };
      },
      async run() {
        if (sql.startsWith("INSERT INTO chat_sessions")) {
          const [
            id,
            userId,
            agentId,
            agentSystemPrompt,
            agentModel,
            agentTemperature,
            agentMaxTokens,
            agentTopP,
            agentTools,
            agentMaxToolIterations,
            agentGraphId,
            teamId,
          ] = boundArgs;
          const now = nextTimestamp();
          sessions.push({
            id,
            user_id: userId,
            title: null,
            agent_id: agentId ?? null,
            agent_system_prompt: agentSystemPrompt ?? null,
            agent_model: agentModel ?? null,
            agent_temperature: agentTemperature ?? null,
            agent_max_tokens: agentMaxTokens ?? null,
            agent_top_p: agentTopP ?? null,
            agent_tools: agentTools ?? null,
            agent_max_tool_iterations: agentMaxToolIterations ?? null,
            agent_graph_id: agentGraphId ?? null,
            // docs/specs/agent-teams.md: live reference, no snapshot columns.
            team_id: teamId ?? null,
            created_at: now,
            updated_at: now,
          });
          return { success: true };
        }
        if (sql.startsWith("INSERT INTO chat_access")) {
          const [id, sessionId, userId, role] = boundArgs;
          access.push({ id, session_id: sessionId, user_id: userId, role, created_at: nextTimestamp() });
          return { success: true };
        }
        if (sql.startsWith("UPDATE chat_access")) {
          const [role, sessionId, userId] = boundArgs;
          const row = access.find((a) => a.session_id === sessionId && a.user_id === userId);
          if (row) row.role = role;
          return { success: true };
        }
        if (sql.startsWith("DELETE FROM chat_access")) {
          const [sessionId, userId] = boundArgs;
          const index = access.findIndex((a) => a.session_id === sessionId && a.user_id === userId);
          if (index !== -1) access.splice(index, 1);
          return { success: true };
        }
        if (sql.startsWith("INSERT INTO chat_messages")) {
          const [id, sessionId, role, content, agentId] = boundArgs;
          messages.push({ id, session_id: sessionId, role, content, agent_id: agentId ?? null, created_at: nextTimestamp() });
          return { success: true };
        }
        // touchSession: UPDATE chat_sessions SET updated_at = CURRENT_TIMESTAMP, title = COALESCE(title, ?) WHERE id = ?
        if (sql.includes("COALESCE")) {
          const [title, id] = boundArgs;
          const row = sessions.find((s) => s.id === id);
          if (row) {
            row.updated_at = nextTimestamp();
            if (row.title === null || row.title === undefined) row.title = title;
          }
          return { success: true };
        }
        // renameSession: UPDATE chat_sessions SET title = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
        if (sql.startsWith("UPDATE chat_sessions") && sql.includes("title = ?")) {
          const [title, id] = boundArgs;
          const row = sessions.find((s) => s.id === id);
          if (row) {
            row.title = title;
            row.updated_at = nextTimestamp();
          }
          return { success: true };
        }
        if (sql.startsWith("DELETE FROM chat_sessions")) {
          const [id] = boundArgs;
          const index = sessions.findIndex((s) => s.id === id);
          if (index !== -1) {
            sessions.splice(index, 1);
            // Simulates the ON DELETE CASCADE constraints on chat_messages
            // (migration 0014) and chat_access (migration 0015) -- no manual
            // cleanup needed in chat-db.mjs.
            for (let i = messages.length - 1; i >= 0; i--) {
              if (messages[i].session_id === id) messages.splice(i, 1);
            }
            for (let i = access.length - 1; i >= 0; i--) {
              if (access[i].session_id === id) access.splice(i, 1);
            }
          }
          return { success: true };
        }
        return { success: false };
      },
    };
  }

  return {
    prepare: (sql) => makeStatement(sql),
    _sessions: sessions,
    _access: access,
    _messages: messages,
    _nextTimestamp: nextTimestamp,
  };
}

// Seeds a session plus its chat_access rows directly in the mock D1,
// mirroring tests/graph-worker.test.mjs's seedGraph() helper.
function seedSession(db, { id = "s1", userId = "user-1", title = null, teamId = null, owners, editors = [], viewers = [] } = {}) {
  const ownerIds = owners || [userId];
  const createdAt = db._nextTimestamp();
  db._sessions.push({ id, user_id: userId, title, agent_id: null, team_id: teamId, created_at: createdAt, updated_at: createdAt });
  for (const uid of ownerIds) {
    db._access.push({ id: `acc-${id}-${uid}`, session_id: id, user_id: uid, role: "owner", created_at: db._nextTimestamp() });
  }
  for (const uid of editors) {
    db._access.push({ id: `acc-${id}-${uid}`, session_id: id, user_id: uid, role: "editor", created_at: db._nextTimestamp() });
  }
  for (const uid of viewers) {
    db._access.push({ id: `acc-${id}-${uid}`, session_id: id, user_id: uid, role: "viewer", created_at: db._nextTimestamp() });
  }
  return id;
}

// In-memory mock of AGENTS_DB (dev-agents: agents + agent_access + the
// agent_teams/team_members/team_access tables added by
// docs/specs/agent-teams.md -- same D1, see team-db.mjs), same
// substring-matching approach as createChatDB() above. agent_access/team_access
// mirror chat_access adapted to agents/teams instead of sessions
// (docs/specs/agent-registration.md, agent-teams.md).
function createAgentsDB(seedAgents = [], seedAccess = []) {
  const agents = [...seedAgents];
  const access = [...seedAccess];
  const teams = [];
  const teamMembers = [];
  const teamAccess = [];

  let clock = 0;
  function nextTimestamp() {
    clock += 1;
    return new Date(Date.UTC(2024, 0, 1, 0, 0, 0, clock)).toISOString();
  }

  function makeStatement(sql) {
    let boundArgs = [];
    return {
      bind(...args) {
        boundArgs = args;
        return this;
      },
      async first() {
        if (sql.includes("FROM agents") && sql.includes("WHERE id = ?")) {
          const [id] = boundArgs;
          return agents.find((a) => a.id === id) || null;
        }
        if (sql.includes("FROM agent_access") && sql.includes("WHERE agent_id = ? AND user_id = ?")) {
          const [agentId, userId] = boundArgs;
          return access.find((a) => a.agent_id === agentId && a.user_id === userId) || null;
        }
        if (sql.includes("FROM agent_teams") && sql.includes("WHERE id = ?")) {
          const [id] = boundArgs;
          return teams.find((t) => t.id === id) || null;
        }
        if (sql.includes("FROM team_access") && sql.includes("WHERE team_id = ? AND user_id = ?")) {
          const [teamId, userId] = boundArgs;
          return teamAccess.find((a) => a.team_id === teamId && a.user_id === userId) || null;
        }
        return null;
      },
      async all() {
        if (sql.includes("FROM team_members") && sql.includes("WHERE team_id = ?") && sql.includes("ORDER BY order_index")) {
          const [teamId] = boundArgs;
          const results = teamMembers
            .filter((m) => m.team_id === teamId)
            .sort((a, b) => a.order_index - b.order_index);
          return { results };
        }
        if (sql.includes("FROM agent_teams t") && sql.includes("JOIN team_access ta")) {
          const hasCursor = sql.includes("t.updated_at <");
          const userId = boundArgs[0];
          let cursorValue = null;
          let cursorId = null;
          let limit;
          if (hasCursor) {
            [, cursorValue, , cursorId, limit] = boundArgs;
          } else {
            [, limit] = boundArgs;
          }

          let results = teams
            .filter((t) => teamAccess.some((a) => a.team_id === t.id && a.user_id === userId))
            .map((t) => ({ ...t, role: teamAccess.find((a) => a.team_id === t.id && a.user_id === userId).role }))
            .sort((a, b) => {
              const byUpdated = (b.updated_at || "").localeCompare(a.updated_at || "");
              return byUpdated !== 0 ? byUpdated : (b.id || "").localeCompare(a.id || "");
            });

          if (hasCursor) {
            results = results.filter(
              (t) => t.updated_at < cursorValue || (t.updated_at === cursorValue && t.id < cursorId)
            );
          }

          return { results: results.slice(0, limit) };
        }
        if (sql.includes("FROM team_access") && sql.includes("WHERE team_id = ?") && sql.includes("ORDER BY created_at")) {
          const [teamId] = boundArgs;
          const results = teamAccess
            .filter((a) => a.team_id === teamId)
            .sort((x, y) => (x.created_at || "").localeCompare(y.created_at || ""));
          return { results };
        }
        if (sql.includes("FROM agents a") && sql.includes("JOIN agent_access aa")) {
          const hasCursor = sql.includes("a.updated_at <");
          const userId = boundArgs[0];
          let cursorValue = null;
          let cursorId = null;
          let limit;
          if (hasCursor) {
            [, cursorValue, , cursorId, limit] = boundArgs;
          } else {
            [, limit] = boundArgs;
          }

          let results = agents
            .filter((a) => access.some((acc) => acc.agent_id === a.id && acc.user_id === userId))
            .map((a) => ({ ...a, role: access.find((acc) => acc.agent_id === a.id && acc.user_id === userId).role }))
            .sort((a, b) => {
              const byUpdated = (b.updated_at || "").localeCompare(a.updated_at || "");
              return byUpdated !== 0 ? byUpdated : (b.id || "").localeCompare(a.id || "");
            });

          if (hasCursor) {
            results = results.filter(
              (a) => a.updated_at < cursorValue || (a.updated_at === cursorValue && a.id < cursorId)
            );
          }

          return { results: results.slice(0, limit) };
        }
        if (sql.includes("FROM agent_access") && sql.includes("WHERE agent_id = ?") && sql.includes("ORDER BY created_at")) {
          const [agentId] = boundArgs;
          const results = access
            .filter((a) => a.agent_id === agentId)
            .sort((x, y) => (x.created_at || "").localeCompare(y.created_at || ""));
          return { results };
        }
        return { results: [] };
      },
      async run() {
        if (sql.startsWith("INSERT INTO agents")) {
          const [id, name, systemPrompt, model, temperature, maxTokens, topP, tools, maxToolIterations, graphId] = boundArgs;
          const now = nextTimestamp();
          agents.push({
            id,
            name,
            system_prompt: systemPrompt,
            model,
            temperature: temperature ?? null,
            max_tokens: maxTokens ?? null,
            top_p: topP ?? null,
            tools: tools ?? null,
            max_tool_iterations: maxToolIterations ?? null,
            graph_id: graphId ?? null,
            created_at: now,
            updated_at: now,
          });
          return { success: true };
        }
        if (sql.startsWith("INSERT INTO agent_access")) {
          const [id, agentId, userId, role] = boundArgs;
          access.push({ id, agent_id: agentId, user_id: userId, role, created_at: nextTimestamp() });
          return { success: true };
        }
        if (sql.startsWith("UPDATE agent_access")) {
          const [role, agentId, userId] = boundArgs;
          const row = access.find((a) => a.agent_id === agentId && a.user_id === userId);
          if (row) row.role = role;
          return { success: true };
        }
        if (sql.startsWith("DELETE FROM agent_access")) {
          const [agentId, userId] = boundArgs;
          const index = access.findIndex((a) => a.agent_id === agentId && a.user_id === userId);
          if (index !== -1) access.splice(index, 1);
          return { success: true };
        }
        if (sql.startsWith("UPDATE agents")) {
          const [name, systemPrompt, model, temperature, maxTokens, topP, tools, maxToolIterations, graphId, id] = boundArgs;
          const row = agents.find((a) => a.id === id);
          if (row) {
            row.name = name;
            row.system_prompt = systemPrompt;
            row.model = model;
            row.temperature = temperature ?? null;
            row.max_tokens = maxTokens ?? null;
            row.top_p = topP ?? null;
            row.tools = tools ?? null;
            row.max_tool_iterations = maxToolIterations ?? null;
            row.graph_id = graphId ?? null;
            row.updated_at = nextTimestamp();
          }
          return { success: true };
        }
        if (sql.startsWith("DELETE FROM agents")) {
          const [id] = boundArgs;
          const index = agents.findIndex((a) => a.id === id);
          if (index !== -1) {
            agents.splice(index, 1);
            // Simulates ON DELETE CASCADE on agent_access (migration 0016).
            for (let i = access.length - 1; i >= 0; i--) {
              if (access[i].agent_id === id) access.splice(i, 1);
            }
          }
          return { success: true };
        }
        if (sql.startsWith("INSERT INTO agent_teams")) {
          const [id, name, orchestrationMode, leadAgentId, rounds, terminationStrategy, maxOrchestratorSteps] = boundArgs;
          const now = nextTimestamp();
          teams.push({
            id,
            name,
            orchestration_mode: orchestrationMode,
            lead_agent_id: leadAgentId ?? null,
            rounds: rounds ?? null,
            termination_strategy: terminationStrategy ?? null,
            max_orchestrator_steps: maxOrchestratorSteps ?? null,
            created_at: now,
            updated_at: now,
          });
          return { success: true };
        }
        if (sql.startsWith("INSERT INTO team_members")) {
          const [id, teamId, agentId, orderIndex] = boundArgs;
          teamMembers.push({ id, team_id: teamId, agent_id: agentId, order_index: orderIndex });
          return { success: true };
        }
        if (sql.startsWith("DELETE FROM team_members")) {
          const [teamId] = boundArgs;
          for (let i = teamMembers.length - 1; i >= 0; i--) {
            if (teamMembers[i].team_id === teamId) teamMembers.splice(i, 1);
          }
          return { success: true };
        }
        if (sql.startsWith("INSERT INTO team_access")) {
          const [id, teamId, userId, role] = boundArgs;
          teamAccess.push({ id, team_id: teamId, user_id: userId, role, created_at: nextTimestamp() });
          return { success: true };
        }
        if (sql.startsWith("UPDATE team_access")) {
          const [role, teamId, userId] = boundArgs;
          const row = teamAccess.find((a) => a.team_id === teamId && a.user_id === userId);
          if (row) row.role = role;
          return { success: true };
        }
        if (sql.startsWith("DELETE FROM team_access")) {
          const [teamId, userId] = boundArgs;
          const index = teamAccess.findIndex((a) => a.team_id === teamId && a.user_id === userId);
          if (index !== -1) teamAccess.splice(index, 1);
          return { success: true };
        }
        if (sql.startsWith("UPDATE agent_teams")) {
          const [name, orchestrationMode, leadAgentId, rounds, terminationStrategy, maxOrchestratorSteps, id] = boundArgs;
          const row = teams.find((t) => t.id === id);
          if (row) {
            row.name = name;
            row.orchestration_mode = orchestrationMode;
            row.lead_agent_id = leadAgentId ?? null;
            row.rounds = rounds ?? null;
            row.termination_strategy = terminationStrategy ?? null;
            row.max_orchestrator_steps = maxOrchestratorSteps ?? null;
            row.updated_at = nextTimestamp();
          }
          return { success: true };
        }
        if (sql.startsWith("DELETE FROM agent_teams")) {
          const [id] = boundArgs;
          const index = teams.findIndex((t) => t.id === id);
          if (index !== -1) {
            teams.splice(index, 1);
            // Simulates ON DELETE CASCADE on team_members/team_access (migration 0023).
            for (let i = teamMembers.length - 1; i >= 0; i--) {
              if (teamMembers[i].team_id === id) teamMembers.splice(i, 1);
            }
            for (let i = teamAccess.length - 1; i >= 0; i--) {
              if (teamAccess[i].team_id === id) teamAccess.splice(i, 1);
            }
          }
          return { success: true };
        }
        return { success: false };
      },
    };
  }

  return {
    prepare: (sql) => makeStatement(sql),
    _agents: agents,
    _access: access,
    _teams: teams,
    _teamMembers: teamMembers,
    _teamAccess: teamAccess,
    _nextTimestamp: nextTimestamp,
  };
}

// Seeds an agent plus its agent_access rows directly in the mock D1,
// mirroring seedSession() above.
function seedAgent(
  db,
  {
    id = "a1",
    name = "Agent",
    systemPrompt = "You are helpful.",
    model = "@cf/mistral/mistral-7b-instruct-v0.1",
    temperature = null,
    maxTokens = null,
    topP = null,
    tools = null,
    maxToolIterations = null,
    graphId = null,
    owners,
    editors = [],
    viewers = [],
  } = {}
) {
  const ownerIds = owners || ["user-1"];
  const createdAt = db._nextTimestamp();
  db._agents.push({
    id,
    name,
    system_prompt: systemPrompt,
    model,
    temperature,
    max_tokens: maxTokens,
    top_p: topP,
    tools: tools ? JSON.stringify(tools) : null,
    max_tool_iterations: maxToolIterations,
    graph_id: graphId,
    created_at: createdAt,
    updated_at: createdAt,
  });
  for (const uid of ownerIds) {
    db._access.push({ id: `acc-${id}-${uid}`, agent_id: id, user_id: uid, role: "owner", created_at: db._nextTimestamp() });
  }
  for (const uid of editors) {
    db._access.push({ id: `acc-${id}-${uid}`, agent_id: id, user_id: uid, role: "editor", created_at: db._nextTimestamp() });
  }
  for (const uid of viewers) {
    db._access.push({ id: `acc-${id}-${uid}`, agent_id: id, user_id: uid, role: "viewer", created_at: db._nextTimestamp() });
  }
  return id;
}

// Seeds a team plus its team_members and team_access rows directly in the
// mock D1 (docs/specs/agent-teams.md), mirroring seedAgent()/seedSession()
// above. `members` is `[{ agentId, orderIndex }]`; orderIndex defaults to
// position in the array when omitted, same as team-db.mjs's own default.
function seedTeam(
  db,
  {
    id = "t1",
    name = "Team",
    orchestrationMode = "pipeline",
    leadAgentId = null,
    rounds = null,
    terminationStrategy = null,
    maxOrchestratorSteps = null,
    members = [],
    owners,
    editors = [],
    viewers = [],
  } = {}
) {
  const ownerIds = owners || ["user-1"];
  const createdAt = db._nextTimestamp();
  db._teams.push({
    id,
    name,
    orchestration_mode: orchestrationMode,
    lead_agent_id: leadAgentId,
    rounds,
    termination_strategy: terminationStrategy,
    max_orchestrator_steps: maxOrchestratorSteps,
    created_at: createdAt,
    updated_at: createdAt,
  });
  members.forEach((member, index) => {
    db._teamMembers.push({
      id: `tm-${id}-${member.agentId}`,
      team_id: id,
      agent_id: member.agentId,
      order_index: member.orderIndex !== undefined ? member.orderIndex : index,
    });
  });
  for (const uid of ownerIds) {
    db._teamAccess.push({ id: `tacc-${id}-${uid}`, team_id: id, user_id: uid, role: "owner", created_at: db._nextTimestamp() });
  }
  for (const uid of editors) {
    db._teamAccess.push({ id: `tacc-${id}-${uid}`, team_id: id, user_id: uid, role: "editor", created_at: db._nextTimestamp() });
  }
  for (const uid of viewers) {
    db._teamAccess.push({ id: `tacc-${id}-${uid}`, team_id: id, user_id: uid, role: "viewer", created_at: db._nextTimestamp() });
  }
  return id;
}

function harness(overrides = {}) {
  const runCalls = [];
  const chatDb = "CHAT_DB" in overrides ? overrides.CHAT_DB : createChatDB();
  const agentsDb = "AGENTS_DB" in overrides ? overrides.AGENTS_DB : createAgentsDB();
  const env = {
    JWT_SECRET,
    AI: {
      async run(model, input) {
        runCalls.push({ model, input });
        return { response: "mocked response", usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } };
      },
    },
    ...overrides,
    CHAT_DB: chatDb,
    AGENTS_DB: agentsDb,
  };

  const worker = new AiWorker({}, env);

  const call = async (path, init) => {
    const response = await worker.fetch(new Request(`https://ai.test${path}`, init));
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  };
  const get = (path, headers = {}) => call(path, { method: "GET", headers });
  const post = (path, body, headers = {}) =>
    call(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
  const put = (path, body, headers = {}) =>
    call(path, { method: "PUT", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
  const patch = (path, body, headers = {}) =>
    call(path, { method: "PATCH", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
  const del = (path, headers = {}) => call(path, { method: "DELETE", headers });

  return { env, worker, runCalls, chatDb, agentsDb, call, get, post, put, patch, del };
}

async function authHeader(payload = { sub: "user-1", permissions: ["ai:chat"] }) {
  const token = await generateToken(payload, JWT_SECRET);
  return { authorization: `Bearer ${token}` };
}

// Second AI.run() mock mode: when called with stream: true, returns a raw
// Workers AI SSE ReadableStream (`data: {"response":"token"}\n\n`, terminated
// by `data: [DONE]\n\n`) instead of the plain object the default harness mock
// returns. `failAfter` simulates the underlying stream erroring out mid-way
// (e.g. a model failure) by calling controller.error() instead of enqueuing
// the remaining chunks.
function createStreamingAI({
  chunks = ["mocked ", "response"],
  usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  failAfter = null,
  runCalls,
} = {}) {
  const encoder = new TextEncoder();
  return {
    async run(model, input) {
      if (runCalls) runCalls.push({ model, input });

      if (!input.stream) {
        return { response: chunks.join(""), usage };
      }

      return new ReadableStream({
        async start(controller) {
          for (let i = 0; i < chunks.length; i++) {
            if (failAfter !== null && i === failAfter) {
              controller.error(new Error("simulated stream failure"));
              return;
            }
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ response: chunks[i] })}\n\n`));
            // Yield a macrotask (not just a microtask) so the consumer's
            // reader.read() pipeline actually has a chance to drain this
            // chunk first -- per the ReadableStream spec, controller.error()
            // discards any chunks still sitting in the internal queue that
            // no pending read() has claimed yet, so a same-tick error right
            // after enqueue() can silently drop it before any test assertion
            // ever sees it.
            await new Promise((resolve) => setTimeout(resolve, 0));
          }
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ response: "", usage })}\n\n`));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
    },
  };
}

// Mock of env.AI for the tool-calling loop (docs/specs/agent-tool-calling.md).
// Non-streaming calls (runToolCallingLoop's rounds) walk through `turns` in
// order, each shaped like the raw Workers AI response
// ({ response, tool_calls, usage }); the last turn repeats for any extra
// calls beyond turns.length (e.g. the forced tools-less final call). A
// streaming call (input.stream === true, used only for the final replay when
// the client asked for stream: true) ignores `turns` and instead emits
// `streamChunks` (defaulting to the last turn's response) as a raw Workers AI
// SSE stream, exactly like createStreamingAI() above.
function createToolCallingAI({ turns, streamChunks, usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, runCalls } = {}) {
  const encoder = new TextEncoder();
  let callIndex = 0;

  return {
    async run(model, input) {
      if (runCalls) runCalls.push({ model, input });

      if (input.stream) {
        const chunks = streamChunks || [turns[turns.length - 1].response];
        return new ReadableStream({
          async start(controller) {
            for (const chunk of chunks) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ response: chunk })}\n\n`));
              await new Promise((resolve) => setTimeout(resolve, 0));
            }
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ response: "", usage })}\n\n`));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
      }

      const turn = turns[Math.min(callIndex, turns.length - 1)];
      callIndex += 1;
      return {
        response: turn.response ?? null,
        tool_calls: turn.tool_calls ?? null,
        usage,
      };
    },
  };
}

// Reads a text/event-stream Response body fully and splits it back into
// individual events: parsed JSON for `data: {...}` lines, or the literal
// string "[DONE]" for the terminator.
async function readSSEEvents(response) {
  const text = await response.text();
  return text
    .split("\n\n")
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => chunk.replace(/^data:\s*/, ""))
    .map((payload) => (payload === "[DONE]" ? "[DONE]" : JSON.parse(payload)));
}

test("GET /health reports service status", async () => {
  const { get } = harness();
  const { status, body } = await get("/health");

  assert.equal(status, 200);
  assert.equal(body.service, "ai");
  assert.equal(body.status, "ok");
});

test("OPTIONS preflight requests return 204 with CORS headers", async () => {
  const { call } = harness();
  const { status, headers, body } = await call("/v1/sessions", { method: "OPTIONS" });

  assert.equal(status, 204);
  assert.equal(body, null);
  assert.equal(headers.get("access-control-allow-origin"), "*");
  assert.equal(headers.get("access-control-allow-methods"), "GET, POST, PATCH, DELETE, PUT, OPTIONS");
  assert.equal(headers.get("access-control-allow-headers"), "Content-Type, Authorization");
});

test("normal responses include the Access-Control-Allow-Origin header", async () => {
  const { get } = harness();
  const { headers } = await get("/health");

  assert.equal(headers.get("access-control-allow-origin"), "*");
});

test("GET / and GET /v1 describe available endpoints", async () => {
  const { get } = harness();

  const root = await get("/");
  assert.equal(root.status, 200);
  assert.equal(root.body.service, "ai");
  assert.ok(root.body.endpoints.chat_completions);
  assert.ok(root.body.endpoints.list_messages);
  assert.ok(root.body.endpoints.grant_access);

  const v1 = await get("/v1");
  assert.equal(v1.status, 200);
  assert.equal(v1.body.service, "ai");
});

test("GET /v1/models lists available models", async () => {
  const { get } = harness();
  const { status, body } = await get("/v1/models");

  assert.equal(status, 200);
  assert.equal(body.object, "list");
  assert.ok(body.data.some((m) => m.id === "@cf/mistral/mistral-7b-instruct-v0.1"));
});

test("POST /v1/chat/completions returns an OpenAI-compatible response", async () => {
  const { post } = harness();
  const headers = await authHeader();
  const { status, body } = await post(
    "/v1/chat/completions",
    { messages: [{ role: "user", content: "hello" }] },
    headers
  );

  assert.equal(status, 200);
  assert.equal(body.object, "chat.completion");
  assert.ok(body.id.startsWith("chatcmpl-"));
  assert.equal(body.choices[0].message.role, "assistant");
  assert.equal(body.choices[0].message.content, "mocked response");
  assert.equal(body.choices[0].finish_reason, "stop");
  assert.deepEqual(body.usage, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
});

test("POST /v1/chat/completions requires a valid JWT with the ai:chat permission", async () => {
  const { post } = harness();

  const noToken = await post("/v1/chat/completions", { messages: [{ role: "user", content: "hi" }] });
  assert.equal(noToken.status, 401);

  const invalidToken = await post(
    "/v1/chat/completions",
    { messages: [{ role: "user", content: "hi" }] },
    { authorization: "Bearer invalid" }
  );
  assert.equal(invalidToken.status, 401);

  const withoutPermission = await authHeader({ sub: "user-1", permissions: [] });
  const forbidden = await post(
    "/v1/chat/completions",
    { messages: [{ role: "user", content: "hi" }] },
    withoutPermission
  );
  assert.equal(forbidden.status, 403);
});

test("POST /v1/chat/completions rejects missing or empty messages", async () => {
  const { post } = harness();
  const headers = await authHeader();

  assert.equal((await post("/v1/chat/completions", {}, headers)).status, 400);
  assert.equal((await post("/v1/chat/completions", { messages: [] }, headers)).status, 400);
  assert.equal((await post("/v1/chat/completions", { messages: [{ role: "user" }] }, headers)).status, 400);
  assert.equal((await post("/v1/chat/completions", { messages: [{ role: "bogus", content: "hi" }] }, headers)).status, 400);
});

test("POST /v1/chat/completions fails closed when AI binding is missing", async () => {
  const { post } = harness({ AI: undefined });
  const headers = await authHeader();
  const { status, body } = await post(
    "/v1/chat/completions",
    { messages: [{ role: "user", content: "hi" }] },
    headers
  );

  assert.equal(status, 500);
  assert.match(body.error.message, /AI binding/);
});

test("POST /v1/chat/completions fails closed when JWT_SECRET is missing", async () => {
  const { post } = harness({ JWT_SECRET: undefined });
  const { status, body } = await post("/v1/chat/completions", { messages: [{ role: "user", content: "hi" }] });

  assert.equal(status, 500);
  assert.match(body.error.message, /JWT_SECRET/);
});

// --- Streaming (docs/specs/chat-streaming.md) ---

test("POST /v1/chat/completions with stream: true returns chat.completion.chunk SSE events", async () => {
  const { worker } = harness({ AI: createStreamingAI({ chunks: ["hello ", "world"] }) });
  const headers = await authHeader();

  const response = await worker.fetch(
    new Request("https://ai.test/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], stream: true }),
      headers: { "content-type": "application/json", ...headers },
    })
  );

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);

  const events = await readSSEEvents(response);
  assert.equal(events[events.length - 1], "[DONE]");

  const contentEvents = events.slice(0, -3);
  assert.deepEqual(
    contentEvents.map((e) => e.choices[0].delta.content),
    ["hello ", "world"]
  );
  for (const e of contentEvents) {
    assert.equal(e.object, "chat.completion.chunk");
    assert.equal(e.choices[0].finish_reason, null);
  }

  const [finishEvent, usageEvent] = events.slice(-3, -1);
  assert.deepEqual(finishEvent.choices[0].delta, {});
  assert.equal(finishEvent.choices[0].finish_reason, "stop");
  assert.deepEqual(usageEvent.usage, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
});

test("POST /v1/chat/completions without stream (or stream: false) behaves exactly as before", async () => {
  const { post } = harness({ AI: createStreamingAI({ chunks: ["hello ", "world"] }) });
  const headers = await authHeader();

  const withoutField = await post("/v1/chat/completions", { messages: [{ role: "user", content: "hi" }] }, headers);
  assert.equal(withoutField.status, 200);
  assert.equal(withoutField.body.object, "chat.completion");
  assert.equal(withoutField.body.choices[0].message.content, "hello world");

  const explicitFalse = await post(
    "/v1/chat/completions",
    { messages: [{ role: "user", content: "hi" }], stream: false },
    headers
  );
  assert.equal(explicitFalse.status, 200);
  assert.equal(explicitFalse.body.object, "chat.completion");
});

test("a failure mid-stream in /v1/chat/completions emits an error chunk + [DONE], HTTP status stays 200", async () => {
  const { worker } = harness({ AI: createStreamingAI({ chunks: ["hello ", "world"], failAfter: 1 }) });
  const headers = await authHeader();

  const response = await worker.fetch(
    new Request("https://ai.test/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], stream: true }),
      headers: { "content-type": "application/json", ...headers },
    })
  );

  assert.equal(response.status, 200);

  const events = await readSSEEvents(response);
  assert.equal(events[events.length - 1], "[DONE]");

  const errorEvent = events[events.length - 2];
  assert.ok(errorEvent.error);
  assert.equal(errorEvent.error.type, "internal_error");
  assert.match(errorEvent.error.message, /simulated stream failure/);

  // Only the one content chunk before the failure should have been forwarded.
  assert.equal(events.length, 3);
  assert.equal(events[0].choices[0].delta.content, "hello ");
});

test("a system message is merged into the first user message before reaching Workers AI", async () => {
  // Cloudflare Workers AI requires strict user/assistant role alternation and rejects
  // a bare "system" role (error 3030). The worker must normalize it away.
  const { post, runCalls } = harness();
  const headers = await authHeader();

  const { status } = await post(
    "/v1/chat/completions",
    {
      messages: [
        { role: "system", content: "You are a helpful assistant." },
        { role: "user", content: "hello" },
      ],
    },
    headers
  );

  assert.equal(status, 200);
  assert.equal(runCalls.length, 1);

  const sentRoles = runCalls[0].input.messages.map((m) => m.role);
  assert.deepEqual(sentRoles, ["user"], "no 'system' role should ever reach Workers AI");
  assert.match(runCalls[0].input.messages[0].content, /You are a helpful assistant/);
  assert.match(runCalls[0].input.messages[0].content, /hello/);
});

test("chat() RPC method returns a chat completion without going through HTTP", async () => {
  // Simulates how another worker calls this one over a Service Binding (RPC),
  // bypassing fetch()/requirePermission entirely.
  const { worker, runCalls } = harness();

  const result = await worker.chat([{ role: "user", content: "hello" }]);

  assert.equal(result.object, "chat.completion");
  assert.equal(result.choices[0].message.role, "assistant");
  assert.equal(result.choices[0].message.content, "mocked response");
  assert.equal(runCalls.length, 1);
});

test("chat() RPC method validates messages the same way as the HTTP endpoint", async () => {
  const { worker } = harness();

  await assert.rejects(() => worker.chat([]), /messages array cannot be empty/);
  await assert.rejects(() => worker.chat([{ role: "bogus", content: "hi" }]), /message role must be/);
});

test("unknown endpoints return 404", async () => {
  const { get } = harness();
  const { status } = await get("/unknown");

  assert.equal(status, 404);
});

// --- Chat sessions (docs/specs/chat-sessions.md, chat-sessions-sharing-and-pagination.md) ---

test("POST /v1/sessions creates an empty session with a null title, and the creator becomes owner", async () => {
  const { post, chatDb } = harness();
  const headers = await authHeader();

  const { status, body } = await post("/v1/sessions", {}, headers);

  assert.equal(status, 201);
  assert.ok(body.id);
  assert.equal(body.title, null);
  assert.ok(body.created_at);

  const access = chatDb._access.find((a) => a.session_id === body.id && a.user_id === "user-1");
  assert.equal(access.role, "owner");
});

test("session routes require a valid JWT with the ai:chat permission", async () => {
  const { post } = harness();

  const noToken = await post("/v1/sessions", {});
  assert.equal(noToken.status, 401);

  const withoutPermission = await authHeader({ sub: "user-1", permissions: [] });
  const forbidden = await post("/v1/sessions", {}, withoutPermission);
  assert.equal(forbidden.status, 403);
});

test("a user with no chat_access row at all gets 404 on every /v1/sessions/:id* route", async () => {
  const { post, get, patch, del } = harness();
  const ownerHeaders = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });
  const strangerHeaders = await authHeader({ sub: "user-2", permissions: ["ai:chat"] });

  const created = await post("/v1/sessions", {}, ownerHeaders);
  const sessionId = created.body.id;

  assert.equal((await get(`/v1/sessions/${sessionId}`, strangerHeaders)).status, 404);
  assert.equal((await del(`/v1/sessions/${sessionId}`, strangerHeaders)).status, 404);
  assert.equal((await patch(`/v1/sessions/${sessionId}`, { title: "x" }, strangerHeaders)).status, 404);

  const message = await post(`/v1/sessions/${sessionId}/messages`, { content: "hi" }, strangerHeaders);
  assert.equal(message.status, 404);
  assert.match(message.body.error.message, /not found/i);

  assert.equal((await get(`/v1/sessions/${sessionId}/messages`, strangerHeaders)).status, 404);
});

test("GET /v1/sessions/:id returns metadata and role, without an inline messages array", async () => {
  const { post, get } = harness();
  const headers = await authHeader();

  const created = await post("/v1/sessions", {}, headers);
  const sessionId = created.body.id;
  await post(`/v1/sessions/${sessionId}/messages`, { content: "hello" }, headers);

  const { status, body } = await get(`/v1/sessions/${sessionId}`, headers);

  assert.equal(status, 200);
  assert.equal(body.id, sessionId);
  assert.equal(body.role, "owner");
  assert.equal(body.messages, undefined);
});

test("the first message in a session fills in the title, truncated to ~50 chars", async () => {
  const { post, get } = harness();
  const headers = await authHeader();

  const created = await post("/v1/sessions", {}, headers);
  const sessionId = created.body.id;
  assert.equal(created.body.title, null);

  const longContent = "a".repeat(80);
  const sent = await post(`/v1/sessions/${sessionId}/messages`, { content: longContent }, headers);

  assert.equal(sent.status, 200);
  assert.equal(sent.body.session_id, sessionId);
  assert.equal(sent.body.message.role, "assistant");
  assert.equal(sent.body.message.content, "mocked response");
  assert.deepEqual(sent.body.usage, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });

  const session = await get(`/v1/sessions/${sessionId}`, headers);
  assert.equal(session.body.title, longContent.slice(0, 50));

  // A second message must not overwrite the already-filled title.
  await post(`/v1/sessions/${sessionId}/messages`, { content: "second message" }, headers);
  const sessionAfter = await get(`/v1/sessions/${sessionId}`, headers);
  assert.equal(sessionAfter.body.title, longContent.slice(0, 50));
});

test("POST /v1/sessions/:id/messages rejects empty content", async () => {
  const { post } = harness();
  const headers = await authHeader();

  const created = await post("/v1/sessions", {}, headers);
  const sessionId = created.body.id;

  assert.equal((await post(`/v1/sessions/${sessionId}/messages`, {}, headers)).status, 400);
  assert.equal((await post(`/v1/sessions/${sessionId}/messages`, { content: "   " }, headers)).status, 400);
});

test("POST /v1/sessions/:id/messages with stream: true persists the full assistant message only after the stream ends", async () => {
  const { worker, post, get } = harness({ AI: createStreamingAI({ chunks: ["hello ", "world"] }) });
  const headers = await authHeader();

  const created = await post("/v1/sessions", {}, headers);
  const sessionId = created.body.id;

  const response = await worker.fetch(
    new Request(`https://ai.test/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: "hi", stream: true }),
      headers: { "content-type": "application/json", ...headers },
    })
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);

  const events = await readSSEEvents(response);
  assert.equal(events[events.length - 1], "[DONE]");

  const messagesAfter = await get(`/v1/sessions/${sessionId}/messages`, headers);
  const assistantMessage = messagesAfter.body.data.find((m) => m.role === "assistant");
  assert.ok(assistantMessage, "assistant message should be persisted after the stream ends");
  assert.equal(assistantMessage.content, "hello world");

  const userMessage = messagesAfter.body.data.find((m) => m.role === "user");
  assert.equal(userMessage.content, "hi");
});

test("a failure mid-stream in /v1/sessions/:id/messages persists nothing from the assistant, but the user message stays", async () => {
  const { worker, post, get } = harness({ AI: createStreamingAI({ chunks: ["hello ", "world"], failAfter: 1 }) });
  const headers = await authHeader();

  const created = await post("/v1/sessions", {}, headers);
  const sessionId = created.body.id;

  const response = await worker.fetch(
    new Request(`https://ai.test/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: "hi", stream: true }),
      headers: { "content-type": "application/json", ...headers },
    })
  );
  assert.equal(response.status, 200);

  const events = await readSSEEvents(response);
  const errorEvent = events[events.length - 2];
  assert.ok(errorEvent.error);

  const messagesAfter = await get(`/v1/sessions/${sessionId}/messages`, headers);
  assert.equal(messagesAfter.body.data.filter((m) => m.role === "assistant").length, 0);
  assert.equal(messagesAfter.body.data.filter((m) => m.role === "user").length, 1);
  assert.equal(messagesAfter.body.data[0].content, "hi");
});

test("a viewer with stream: true on /v1/sessions/:id/messages gets 403 without starting a stream", async () => {
  const db = createChatDB();
  seedSession(db, { id: "s1", owners: ["user-1"], viewers: ["user-2"] });
  const { post } = harness({ CHAT_DB: db, AI: createStreamingAI() });
  const viewerHeaders = await authHeader({ sub: "user-2", permissions: ["ai:chat"] });

  const { status, body } = await post("/v1/sessions/s1/messages", { content: "hi", stream: true }, viewerHeaders);

  assert.equal(status, 403);
  assert.equal(body.error !== undefined, true);
});

test("a session with more than 20 messages only sends the last 20 to the model, but every message stays persisted", async () => {
  const { post, runCalls, chatDb } = harness();
  const headers = await authHeader();

  const created = await post("/v1/sessions", {}, headers);
  const sessionId = created.body.id;

  // Seed 25 prior messages directly in D1, bypassing the HTTP endpoint.
  for (let i = 1; i <= 25; i++) {
    chatDb._messages.push({
      id: `seed-${i}`,
      session_id: sessionId,
      role: i % 2 === 0 ? "assistant" : "user",
      content: `history message ${i}`,
      created_at: new Date(Date.UTC(2023, 0, 1, 0, 0, i)).toISOString(),
    });
  }

  const sent = await post(`/v1/sessions/${sessionId}/messages`, { content: "the newest message" }, headers);
  assert.equal(sent.status, 200);

  // 25 seeded + 1 new user message = 26 persisted before the call; only the
  // last 20 (the window) should have been sent to AI.run().
  const lastCall = runCalls[runCalls.length - 1];
  assert.equal(lastCall.input.messages.length, 20);
  assert.equal(lastCall.input.messages[19].content, "the newest message");
  assert.equal(lastCall.input.messages[0].content, "history message 7");

  // Full history (25 seeded + user message + assistant reply = 27) is still
  // all persisted, nothing is discarded.
  assert.equal(chatDb._messages.filter((m) => m.session_id === sessionId).length, 27);
});

test("DELETE /v1/sessions/:id cascades to its messages and chat_access rows", async () => {
  const { post, get, del, chatDb } = harness();
  const headers = await authHeader();

  const created = await post("/v1/sessions", {}, headers);
  const sessionId = created.body.id;
  await post(`/v1/sessions/${sessionId}/messages`, { content: "hello" }, headers);

  assert.ok(chatDb._messages.some((m) => m.session_id === sessionId));
  assert.ok(chatDb._access.some((a) => a.session_id === sessionId));

  const { status, body } = await del(`/v1/sessions/${sessionId}`, headers);
  assert.equal(status, 200);
  assert.deepEqual(body, { success: true });

  assert.equal(chatDb._sessions.some((s) => s.id === sessionId), false);
  assert.equal(chatDb._messages.some((m) => m.session_id === sessionId), false);
  assert.equal(chatDb._access.some((a) => a.session_id === sessionId), false);

  const afterDelete = await get(`/v1/sessions/${sessionId}`, headers);
  assert.equal(afterDelete.status, 404);
});

test("GET /v1/sessions lists the user's sessions ordered by updated_at desc, with role and a null next_cursor when done", async () => {
  const { post, get } = harness();
  const headers = await authHeader();

  const first = await post("/v1/sessions", {}, headers);
  const second = await post("/v1/sessions", {}, headers);

  // Sending a message to the first (older) session bumps its updated_at past
  // the second (newer, but otherwise untouched) session.
  await post(`/v1/sessions/${first.body.id}/messages`, { content: "hi" }, headers);

  const { status, body } = await get("/v1/sessions", headers);

  assert.equal(status, 200);
  assert.equal(body.object, "list");
  assert.equal(body.data.length, 2);
  assert.equal(body.data[0].id, first.body.id);
  assert.equal(body.data[1].id, second.body.id);
  assert.equal(body.data[0].role, "owner");
  assert.equal(body.next_cursor, null);
});

test("GET /v1/sessions only returns sessions the caller has chat_access to", async () => {
  const { post, get } = harness();
  const user1Headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });
  const user2Headers = await authHeader({ sub: "user-2", permissions: ["ai:chat"] });

  await post("/v1/sessions", {}, user1Headers);
  await post("/v1/sessions", {}, user2Headers);

  const { body } = await get("/v1/sessions", user1Headers);

  assert.equal(body.data.length, 1);
});

test("GET /v1/sessions paginates without losing or duplicating sessions across pages", async () => {
  const db = createChatDB();
  for (let i = 1; i <= 25; i++) {
    seedSession(db, { id: `s${i}`, userId: "user-1" });
  }
  const { get } = harness({ CHAT_DB: db });
  const headers = await authHeader();

  const seen = [];
  let cursor = null;
  let pages = 0;
  do {
    const path = cursor ? `/v1/sessions?limit=10&cursor=${encodeURIComponent(cursor)}` : "/v1/sessions?limit=10";
    const { status, body } = await get(path, headers);
    assert.equal(status, 200);
    assert.ok(body.data.length <= 10);
    seen.push(...body.data.map((s) => s.id));
    cursor = body.next_cursor;
    pages += 1;
    assert.ok(pages <= 10, "pagination should terminate well before this many pages");
  } while (cursor);

  assert.equal(pages, 3);
  assert.equal(seen.length, 25);
  assert.equal(new Set(seen).size, 25, "no session id should repeat across pages");
});

test("GET /v1/sessions/:id/messages paginates the full history without losing or duplicating messages", async () => {
  const { post, get, chatDb } = harness();
  const headers = await authHeader();

  const created = await post("/v1/sessions", {}, headers);
  const sessionId = created.body.id;

  for (let i = 1; i <= 25; i++) {
    chatDb._messages.push({
      id: `m${i}`,
      session_id: sessionId,
      role: i % 2 === 0 ? "assistant" : "user",
      content: `message ${i}`,
      created_at: new Date(Date.UTC(2023, 0, 1, 0, 0, i)).toISOString(),
    });
  }

  const seen = [];
  let cursor = null;
  let pages = 0;
  do {
    const path = cursor
      ? `/v1/sessions/${sessionId}/messages?limit=10&cursor=${encodeURIComponent(cursor)}`
      : `/v1/sessions/${sessionId}/messages?limit=10`;
    const { status, body } = await get(path, headers);
    assert.equal(status, 200);
    assert.ok(body.data.length <= 10);
    seen.push(...body.data.map((m) => m.id));
    cursor = body.next_cursor;
    pages += 1;
    assert.ok(pages <= 10, "pagination should terminate well before this many pages");
  } while (cursor);

  assert.equal(pages, 3);
  assert.equal(seen.length, 25);
  assert.equal(new Set(seen).size, 25, "no message id should repeat across pages");
  // Oldest first (created_at asc), consistent across page boundaries.
  assert.deepEqual(
    seen,
    Array.from({ length: 25 }, (_, i) => `m${i + 1}`)
  );
});

// --- Sharing / ACL (docs/specs/chat-sessions-sharing-and-pagination.md) ---

test("PUT /v1/sessions/:id/access/:userId grants editor: that user can send messages and rename, but not manage access or delete", async () => {
  const db = createChatDB();
  seedSession(db, { id: "s1", owners: ["user-1"] });
  const { put, post, patch, del } = harness({ CHAT_DB: db });
  const ownerHeaders = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });
  const editorHeaders = await authHeader({ sub: "user-2", permissions: ["ai:chat"] });

  const granted = await put("/v1/sessions/s1/access/user-2", { role: "editor" }, ownerHeaders);
  assert.equal(granted.status, 200);
  assert.deepEqual(granted.body.data, { session_id: "s1", user_id: "user-2", role: "editor" });

  assert.equal((await post("/v1/sessions/s1/messages", { content: "hi" }, editorHeaders)).status, 200);
  assert.equal((await patch("/v1/sessions/s1", { title: "renamed" }, editorHeaders)).status, 200);

  assert.equal((await put("/v1/sessions/s1/access/user-3", { role: "viewer" }, editorHeaders)).status, 403);
  assert.equal((await del("/v1/sessions/s1/access/user-1", editorHeaders)).status, 403);
  assert.equal((await del("/v1/sessions/s1", editorHeaders)).status, 403);
});

test("a viewer cannot send messages, rename, or delete the session (403)", async () => {
  const db = createChatDB();
  seedSession(db, { id: "s1", owners: ["user-1"], viewers: ["user-2"] });
  const { post, patch, del } = harness({ CHAT_DB: db });
  const viewerHeaders = await authHeader({ sub: "user-2", permissions: ["ai:chat"] });

  assert.equal((await post("/v1/sessions/s1/messages", { content: "hi" }, viewerHeaders)).status, 403);
  assert.equal((await patch("/v1/sessions/s1", { title: "x" }, viewerHeaders)).status, 403);
  assert.equal((await del("/v1/sessions/s1", viewerHeaders)).status, 403);
});

test("PUT /v1/sessions/:id/access/:userId rejects an invalid role with 400", async () => {
  const db = createChatDB();
  seedSession(db, { id: "s1", owners: ["user-1"] });
  const { put } = harness({ CHAT_DB: db });
  const headers = await authHeader();

  const { status, body } = await put("/v1/sessions/s1/access/user-2", { role: "admin" }, headers);

  assert.equal(status, 400);
  assert.match(body.error.message, /role/);
});

test("PUT /v1/sessions/:id/access/:userId rejects downgrading the sole owner with 409", async () => {
  const db = createChatDB();
  seedSession(db, { id: "s1", owners: ["user-1"] });
  const { put } = harness({ CHAT_DB: db });
  const headers = await authHeader();

  const { status, body } = await put("/v1/sessions/s1/access/user-1", { role: "editor" }, headers);

  assert.equal(status, 409);
  assert.match(body.error.message, /at least one owner/);
});

test("PUT /v1/sessions/:id/access/:userId upserts: granting to an existing collaborator updates the role instead of duplicating", async () => {
  const db = createChatDB();
  seedSession(db, { id: "s1", owners: ["user-1"], viewers: ["user-2"] });
  const { put } = harness({ CHAT_DB: db });
  const headers = await authHeader();

  const { status, body } = await put("/v1/sessions/s1/access/user-2", { role: "editor" }, headers);

  assert.equal(status, 200);
  assert.equal(body.data.role, "editor");
  assert.equal(db._access.filter((a) => a.user_id === "user-2").length, 1);
  assert.equal(db._access.find((a) => a.user_id === "user-2").role, "editor");
});

test("DELETE /v1/sessions/:id/access/:userId of oneself succeeds even as a mere viewer", async () => {
  const db = createChatDB();
  seedSession(db, { id: "s1", owners: ["user-1"], viewers: ["user-2"] });
  const { del } = harness({ CHAT_DB: db });
  const viewerHeaders = await authHeader({ sub: "user-2", permissions: ["ai:chat"] });

  const { status } = await del("/v1/sessions/s1/access/user-2", viewerHeaders);

  assert.equal(status, 200);
  assert.equal(db._access.some((a) => a.user_id === "user-2"), false);
});

test("DELETE /v1/sessions/:id/access/:userId rejects removing the sole owner, self or by another owner, with 409", async () => {
  const db = createChatDB();
  seedSession(db, { id: "s1", owners: ["user-1"] });
  const { del } = harness({ CHAT_DB: db });
  const selfHeaders = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const selfRemoval = await del("/v1/sessions/s1/access/user-1", selfHeaders);
  assert.equal(selfRemoval.status, 409);
  assert.match(selfRemoval.body.error.message, /at least one owner/);

  const db2 = createChatDB();
  seedSession(db2, { id: "s2", owners: ["user-1", "user-2"] });
  const { del: del2 } = harness({ CHAT_DB: db2 });
  const otherOwnerHeaders = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const firstRemoval = await del2("/v1/sessions/s2/access/user-2", otherOwnerHeaders);
  assert.equal(firstRemoval.status, 200);

  const lastOwnerRemoval = await del2("/v1/sessions/s2/access/user-1", otherOwnerHeaders);
  assert.equal(lastOwnerRemoval.status, 409);
  assert.match(lastOwnerRemoval.body.error.message, /at least one owner/);
});

test("DELETE /v1/sessions/:id/access/:userId returns 404 when the target has no access row", async () => {
  const db = createChatDB();
  seedSession(db, { id: "s1", owners: ["user-1"] });
  const { del } = harness({ CHAT_DB: db });
  const headers = await authHeader();

  const { status, body } = await del("/v1/sessions/s1/access/user-2", headers);

  assert.equal(status, 404);
  assert.match(body.error.message, /not found/i);
});

test("GET /v1/sessions/:id/access can be called by a viewer and lists every collaborator", async () => {
  const db = createChatDB();
  seedSession(db, { id: "s1", owners: ["user-2"], viewers: ["user-1"] });
  const { get } = harness({ CHAT_DB: db });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const { status, body } = await get("/v1/sessions/s1/access", headers);

  assert.equal(status, 200);
  assert.equal(body.count, 2);
  const byUser = Object.fromEntries(body.data.map((row) => [row.user_id, row.role]));
  assert.equal(byUser["user-1"], "viewer");
  assert.equal(byUser["user-2"], "owner");
});

test("access routes 404 for a session no one has access to (nonexistent session)", async () => {
  const { put, del, get } = harness();
  const headers = await authHeader();

  assert.equal((await put("/v1/sessions/missing/access/user-2", { role: "viewer" }, headers)).status, 404);
  assert.equal((await del("/v1/sessions/missing/access/user-2", headers)).status, 404);
  assert.equal((await get("/v1/sessions/missing/access", headers)).status, 404);
});

test("PATCH /v1/sessions/:id renames the session and rejects invalid titles", async () => {
  const db = createChatDB();
  seedSession(db, { id: "s1", owners: ["user-1"] });
  const { patch } = harness({ CHAT_DB: db });
  const headers = await authHeader();

  const renamed = await patch("/v1/sessions/s1", { title: "New title" }, headers);
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.title, "New title");
  assert.equal(renamed.body.role, "owner");

  assert.equal((await patch("/v1/sessions/s1", { title: "" }, headers)).status, 400);
  assert.equal((await patch("/v1/sessions/s1", { title: "   " }, headers)).status, 400);
  assert.equal((await patch("/v1/sessions/s1", { title: "a".repeat(201) }, headers)).status, 400);
  assert.equal((await patch("/v1/sessions/s1", { title: "a".repeat(200) }, headers)).status, 200);
});

test("a session created before the chat_access migration works after a simulated backfill", async () => {
  // Simulates a session row that predates migration 0015 (chat_access): it
  // exists in chat_sessions but has no corresponding chat_access row yet.
  const db = createChatDB();
  db._sessions.push({ id: "legacy-1", user_id: "user-1", title: null, created_at: "t0", updated_at: "t0" });
  const { get } = harness({ CHAT_DB: db });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const beforeBackfill = await get("/v1/sessions/legacy-1", headers);
  assert.equal(beforeBackfill.status, 404);

  // The migration's backfill inserts an owner row for chat_sessions.user_id.
  db._access.push({ id: "backfill-1", session_id: "legacy-1", user_id: "user-1", role: "owner", created_at: db._nextTimestamp() });

  const afterBackfill = await get("/v1/sessions/legacy-1", headers);
  assert.equal(afterBackfill.status, 200);
  assert.equal(afterBackfill.body.role, "owner");
});

// --- Agents (docs/specs/agent-registration.md, agent-registration-out-of-scope.md) ---

test("POST /v1/agents creates an agent and the creator becomes owner", async () => {
  const { post, agentsDb } = harness();
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:agents"] });

  const { status, body } = await post(
    "/v1/agents",
    {
      name: "Support Bot",
      system_prompt: "You are a support agent.",
      model: "@cf/mistral/mistral-7b-instruct-v0.1",
      temperature: 0.5,
      max_tokens: 512,
      top_p: 0.9,
    },
    headers
  );

  assert.equal(status, 201);
  assert.ok(body.id);
  assert.equal(body.name, "Support Bot");
  assert.equal(body.system_prompt, "You are a support agent.");
  assert.equal(body.model, "@cf/mistral/mistral-7b-instruct-v0.1");
  assert.equal(body.temperature, 0.5);
  assert.equal(body.max_tokens, 512);
  assert.equal(body.top_p, 0.9);
  assert.equal(body.role, "owner");

  const access = agentsDb._access.find((a) => a.agent_id === body.id && a.user_id === "user-1");
  assert.equal(access.role, "owner");
});

test("POST /v1/agents rejects missing required fields", async () => {
  const { post } = harness();
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:agents"] });

  assert.equal((await post("/v1/agents", {}, headers)).status, 400);
  assert.equal((await post("/v1/agents", { name: "x" }, headers)).status, 400);
  assert.equal((await post("/v1/agents", { name: "x", system_prompt: "y" }, headers)).status, 400);
});

test("agent routes require a valid JWT with the ai:agents permission", async () => {
  const { post } = harness();

  const noToken = await post("/v1/agents", {});
  assert.equal(noToken.status, 401);

  const withoutPermission = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });
  const forbidden = await post("/v1/agents", { name: "x", system_prompt: "y", model: "m" }, withoutPermission);
  assert.equal(forbidden.status, 403);
});

test("missing ai:agents permission returns 403 before ever touching AGENTS_DB", async () => {
  const { post } = harness({ AGENTS_DB: undefined });
  const headers = await authHeader({ sub: "user-1", permissions: [] });

  const { status } = await post("/v1/agents", { name: "x", system_prompt: "y", model: "m" }, headers);
  assert.equal(status, 403);
});

test("POST /v1/agents fails closed when AGENTS_DB is missing", async () => {
  const { post } = harness({ AGENTS_DB: undefined });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:agents"] });

  const { status, body } = await post("/v1/agents", { name: "x", system_prompt: "y", model: "m" }, headers);
  assert.equal(status, 500);
  assert.match(body.error.message, /Agents database/);
});

test("a user with no agent_access row at all gets 404 on every /v1/agents/:id* route", async () => {
  const db = createAgentsDB();
  seedAgent(db, { id: "a1", owners: ["user-1"] });
  const { get, patch, del, put } = harness({ AGENTS_DB: db });
  const strangerHeaders = await authHeader({ sub: "user-2", permissions: ["ai:agents"] });

  assert.equal((await get("/v1/agents/a1", strangerHeaders)).status, 404);
  assert.equal((await patch("/v1/agents/a1", { name: "x" }, strangerHeaders)).status, 404);
  assert.equal((await del("/v1/agents/a1", strangerHeaders)).status, 404);
  assert.equal((await get("/v1/agents/a1/access", strangerHeaders)).status, 404);
  assert.equal((await put("/v1/agents/a1/access/user-3", { role: "viewer" }, strangerHeaders)).status, 404);
  assert.equal((await del("/v1/agents/a1/access/user-3", strangerHeaders)).status, 404);
});

test("a viewer can read an agent but not PATCH or DELETE it (403)", async () => {
  const db = createAgentsDB();
  seedAgent(db, { id: "a1", owners: ["user-1"], viewers: ["user-2"] });
  const { get, patch, del } = harness({ AGENTS_DB: db });
  const viewerHeaders = await authHeader({ sub: "user-2", permissions: ["ai:agents"] });

  assert.equal((await get("/v1/agents/a1", viewerHeaders)).status, 200);
  assert.equal((await patch("/v1/agents/a1", { name: "x" }, viewerHeaders)).status, 403);
  assert.equal((await del("/v1/agents/a1", viewerHeaders)).status, 403);
});

test("an editor can PATCH an agent but not DELETE it or manage access (403)", async () => {
  const db = createAgentsDB();
  seedAgent(db, { id: "a1", owners: ["user-1"], editors: ["user-2"] });
  const { patch, del, put } = harness({ AGENTS_DB: db });
  const editorHeaders = await authHeader({ sub: "user-2", permissions: ["ai:agents"] });

  const patched = await patch("/v1/agents/a1", { name: "Renamed" }, editorHeaders);
  assert.equal(patched.status, 200);
  assert.equal(patched.body.name, "Renamed");

  assert.equal((await del("/v1/agents/a1", editorHeaders)).status, 403);
  assert.equal((await put("/v1/agents/a1/access/user-3", { role: "viewer" }, editorHeaders)).status, 403);
});

test("PATCH /v1/agents/:id updates only the provided fields", async () => {
  const db = createAgentsDB();
  seedAgent(db, { id: "a1", owners: ["user-1"], name: "Original", systemPrompt: "Prompt", model: "model-a", temperature: 0.5 });
  const { patch } = harness({ AGENTS_DB: db });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:agents"] });

  const { status, body } = await patch("/v1/agents/a1", { temperature: 0.9 }, headers);

  assert.equal(status, 200);
  assert.equal(body.name, "Original");
  assert.equal(body.system_prompt, "Prompt");
  assert.equal(body.model, "model-a");
  assert.equal(body.temperature, 0.9);
});

test("DELETE /v1/agents/:id removes the agent and cascades its agent_access rows", async () => {
  const db = createAgentsDB();
  seedAgent(db, { id: "a1", owners: ["user-1"] });
  const { del, get } = harness({ AGENTS_DB: db });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:agents"] });

  const { status, body } = await del("/v1/agents/a1", headers);
  assert.equal(status, 200);
  assert.deepEqual(body, { success: true });

  assert.equal(db._agents.some((a) => a.id === "a1"), false);
  assert.equal(db._access.some((a) => a.agent_id === "a1"), false);
  assert.equal((await get("/v1/agents/a1", headers)).status, 404);
});

test("PUT /v1/agents/:id/access/:userId rejects an invalid role with 400", async () => {
  const db = createAgentsDB();
  seedAgent(db, { id: "a1", owners: ["user-1"] });
  const { put } = harness({ AGENTS_DB: db });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:agents"] });

  const { status, body } = await put("/v1/agents/a1/access/user-2", { role: "admin" }, headers);

  assert.equal(status, 400);
  assert.match(body.error.message, /role/);
});

test("PUT /v1/agents/:id/access/:userId rejects downgrading the sole owner with 409", async () => {
  const db = createAgentsDB();
  seedAgent(db, { id: "a1", owners: ["user-1"] });
  const { put } = harness({ AGENTS_DB: db });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:agents"] });

  const { status, body } = await put("/v1/agents/a1/access/user-1", { role: "editor" }, headers);

  assert.equal(status, 409);
  assert.match(body.error.message, /at least one owner/);
});

test("DELETE /v1/agents/:id/access/:userId rejects removing the sole owner with 409, but self-removal works as a mere viewer", async () => {
  const db = createAgentsDB();
  seedAgent(db, { id: "a1", owners: ["user-1"] });
  const { del } = harness({ AGENTS_DB: db });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:agents"] });

  const soleOwnerRemoval = await del("/v1/agents/a1/access/user-1", headers);
  assert.equal(soleOwnerRemoval.status, 409);
  assert.match(soleOwnerRemoval.body.error.message, /at least one owner/);

  const db2 = createAgentsDB();
  seedAgent(db2, { id: "a2", owners: ["user-1"], viewers: ["user-2"] });
  const { del: del2 } = harness({ AGENTS_DB: db2 });
  const viewerHeaders = await authHeader({ sub: "user-2", permissions: ["ai:agents"] });

  const selfRemoval = await del2("/v1/agents/a2/access/user-2", viewerHeaders);
  assert.equal(selfRemoval.status, 200);
});

test("DELETE /v1/agents/:id/access/:userId returns 404 when the target has no access row", async () => {
  const db = createAgentsDB();
  seedAgent(db, { id: "a1", owners: ["user-1"] });
  const { del } = harness({ AGENTS_DB: db });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:agents"] });

  const { status, body } = await del("/v1/agents/a1/access/user-2", headers);

  assert.equal(status, 404);
  assert.match(body.error.message, /not found/i);
});

test("GET /v1/agents/:id/access can be called by a viewer and lists every collaborator", async () => {
  const db = createAgentsDB();
  seedAgent(db, { id: "a1", owners: ["user-2"], viewers: ["user-1"] });
  const { get } = harness({ AGENTS_DB: db });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:agents"] });

  const { status, body } = await get("/v1/agents/a1/access", headers);

  assert.equal(status, 200);
  assert.equal(body.count, 2);
  const byUser = Object.fromEntries(body.data.map((row) => [row.user_id, row.role]));
  assert.equal(byUser["user-1"], "viewer");
  assert.equal(byUser["user-2"], "owner");
});

test("GET /v1/agents lists only the agents the caller has agent_access to", async () => {
  const { post, get } = harness();
  const user1Headers = await authHeader({ sub: "user-1", permissions: ["ai:agents"] });
  const user2Headers = await authHeader({ sub: "user-2", permissions: ["ai:agents"] });

  await post("/v1/agents", { name: "A", system_prompt: "p", model: "m" }, user1Headers);
  await post("/v1/agents", { name: "B", system_prompt: "p", model: "m" }, user2Headers);

  const { body } = await get("/v1/agents", user1Headers);

  assert.equal(body.data.length, 1);
  assert.equal(body.data[0].name, "A");
});

// --- Agent -> session snapshot (docs/specs/agent-registration.md) ---

test("POST /v1/sessions with a valid agent_id snapshots the agent's config onto the session", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, {
    id: "a1",
    owners: ["user-1"],
    name: "Support",
    systemPrompt: "Be nice.",
    model: "custom-model",
    temperature: 0.3,
    maxTokens: 256,
    topP: 0.8,
  });
  const { post, chatDb } = harness({ AGENTS_DB: agentsDb });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const { status, body } = await post("/v1/sessions", { agent_id: "a1" }, headers);

  assert.equal(status, 201);
  assert.equal(body.agent_id, "a1");

  const session = chatDb._sessions.find((s) => s.id === body.id);
  assert.equal(session.agent_system_prompt, "Be nice.");
  assert.equal(session.agent_model, "custom-model");
  assert.equal(session.agent_temperature, 0.3);
  assert.equal(session.agent_max_tokens, 256);
  assert.equal(session.agent_top_p, 0.8);
});

test("POST /v1/sessions without agent_id leaves the snapshot columns null (unchanged behavior)", async () => {
  const { post, chatDb } = harness();
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const { status, body } = await post("/v1/sessions", {}, headers);

  assert.equal(status, 201);
  assert.equal(body.agent_id, null);

  const session = chatDb._sessions.find((s) => s.id === body.id);
  assert.equal(session.agent_system_prompt, null);
  assert.equal(session.agent_model, null);
});

test("POST /v1/sessions with a nonexistent agent_id returns 404", async () => {
  const { post } = harness();
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const { status } = await post("/v1/sessions", { agent_id: "missing" }, headers);

  assert.equal(status, 404);
});

test("POST /v1/sessions with an agent_id the user has no access to returns 404 (not 403)", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-2"] });
  const { post } = harness({ AGENTS_DB: agentsDb });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const { status } = await post("/v1/sessions", { agent_id: "a1" }, headers);

  assert.equal(status, 404);
});

test("POST /v1/sessions with agent_id fails closed when AGENTS_DB is missing", async () => {
  const { post } = harness({ AGENTS_DB: undefined });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const { status, body } = await post("/v1/sessions", { agent_id: "a1" }, headers);

  assert.equal(status, 500);
  assert.match(body.error.message, /Agents database/);
});

test("a viewer of an agent can create a session referencing it, but cannot PATCH/DELETE the agent", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"], viewers: ["user-2"] });
  const { post, patch, del } = harness({ AGENTS_DB: agentsDb });
  const viewerHeaders = await authHeader({ sub: "user-2", permissions: ["ai:chat", "ai:agents"] });

  const created = await post("/v1/sessions", { agent_id: "a1" }, viewerHeaders);
  assert.equal(created.status, 201);
  assert.equal(created.body.agent_id, "a1");

  assert.equal((await patch("/v1/agents/a1", { name: "x" }, viewerHeaders)).status, 403);
  assert.equal((await del("/v1/agents/a1", viewerHeaders)).status, 403);
});

test("editing an agent after a session is created does not change the session's already-copied snapshot", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, {
    id: "a1",
    owners: ["user-1"],
    systemPrompt: "Original prompt",
    model: "model-a",
    temperature: 0.4,
  });
  const { post, patch, chatDb } = harness({ AGENTS_DB: agentsDb });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat", "ai:agents"] });

  const created = await post("/v1/sessions", { agent_id: "a1" }, headers);
  const sessionId = created.body.id;

  const patched = await patch(
    "/v1/agents/a1",
    { system_prompt: "Updated prompt", model: "model-b", temperature: 0.9 },
    headers
  );
  assert.equal(patched.status, 200);

  const session = chatDb._sessions.find((s) => s.id === sessionId);
  assert.equal(session.agent_system_prompt, "Original prompt");
  assert.equal(session.agent_model, "model-a");
  assert.equal(session.agent_temperature, 0.4);
});

test("POST /v1/sessions/:id/messages on a session with an agent applies the snapshot's system prompt and generation params", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, {
    id: "a1",
    owners: ["user-1"],
    systemPrompt: "You are a pirate.",
    model: "agent-model",
    temperature: 0.2,
    maxTokens: 111,
    topP: 0.6,
  });
  const { post, runCalls } = harness({ AGENTS_DB: agentsDb });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat", "ai:agents"] });

  const created = await post("/v1/sessions", { agent_id: "a1" }, headers);
  const sessionId = created.body.id;

  const sent = await post(`/v1/sessions/${sessionId}/messages`, { content: "ahoy" }, headers);
  assert.equal(sent.status, 200);

  const lastCall = runCalls[runCalls.length - 1];
  assert.equal(lastCall.model, "agent-model");
  assert.equal(lastCall.input.temperature, 0.2);
  assert.equal(lastCall.input.max_tokens, 111);
  assert.equal(lastCall.input.top_p, 0.6);

  const sentRoles = lastCall.input.messages.map((m) => m.role);
  assert.deepEqual(sentRoles, ["user"], "the agent's system prompt must be merged into the first user message");
  assert.match(lastCall.input.messages[0].content, /You are a pirate/);
  assert.match(lastCall.input.messages[0].content, /ahoy/);
});

test("POST /v1/sessions/:id/messages without an agent snapshot uses the default generation params (unchanged behavior)", async () => {
  const { post, runCalls } = harness();
  const headers = await authHeader();

  const created = await post("/v1/sessions", {}, headers);
  const sessionId = created.body.id;

  await post(`/v1/sessions/${sessionId}/messages`, { content: "hi" }, headers);

  const lastCall = runCalls[runCalls.length - 1];
  assert.equal(lastCall.input.temperature, 0.7);
  assert.equal(lastCall.input.max_tokens, 1024);
  assert.equal(lastCall.input.top_p, 1);
});

// --- Tool calling (docs/specs/agent-tool-calling.md, agent-tool-calling-out-of-scope.md) ---

test("POST /v1/agents rejects an unknown tool name with 400", async () => {
  const { post } = harness();
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:agents"] });

  const { status, body } = await post(
    "/v1/agents",
    { name: "x", system_prompt: "y", model: "@cf/meta/llama-3.1-8b-instruct", tools: ["not_a_real_tool"] },
    headers
  );

  assert.equal(status, 400);
  assert.match(body.error.message, /Unknown tool/);
});

test("POST /v1/agents accepts known tools and defaults max_tool_iterations to 5", async () => {
  const { post } = harness();
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:agents"] });

  const { status, body } = await post(
    "/v1/agents",
    { name: "x", system_prompt: "y", model: "@cf/meta/llama-3.1-8b-instruct", tools: ["query_knowledge_base"] },
    headers
  );

  assert.equal(status, 201);
  assert.deepEqual(body.tools, ["query_knowledge_base"]);
  assert.equal(body.max_tool_iterations, 5);
});

test("PATCH /v1/agents/:id rejects an unknown tool name with 400", async () => {
  const db = createAgentsDB();
  seedAgent(db, { id: "a1", owners: ["user-1"] });
  const { patch } = harness({ AGENTS_DB: db });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:agents"] });

  const { status, body } = await patch("/v1/agents/a1", { tools: ["bogus_tool"] }, headers);

  assert.equal(status, 400);
  assert.match(body.error.message, /Unknown tool/);
});

test("POST /v1/sessions with an agent that has tools snapshots tools and max_tool_iterations onto the session", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, {
    id: "a1",
    owners: ["user-1"],
    model: "@cf/meta/llama-3.1-8b-instruct",
    tools: ["query_knowledge_base"],
    maxToolIterations: 3,
  });
  const { post, chatDb } = harness({ AGENTS_DB: agentsDb });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const { status, body } = await post("/v1/sessions", { agent_id: "a1" }, headers);
  assert.equal(status, 201);

  const session = chatDb._sessions.find((s) => s.id === body.id);
  assert.deepEqual(JSON.parse(session.agent_tools), ["query_knowledge_base"]);
  assert.equal(session.agent_max_tool_iterations, 3);
});

test("POST /v1/sessions/:id/messages with agent tools runs the tool-calling loop and persists the full exchange in order", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, {
    id: "a1",
    owners: ["user-1"],
    systemPrompt: "You are a helpful assistant.",
    model: "@cf/meta/llama-3.1-8b-instruct",
    tools: ["query_knowledge_base"],
    maxToolIterations: 5,
  });

  const runCalls = [];
  const ai = createToolCallingAI({
    turns: [
      { tool_calls: [{ name: "query_knowledge_base", arguments: { question: "what is x?" } }] },
      { response: "The final answer is 42." },
    ],
    runCalls,
  });

  const ragCalls = [];
  const ragWorker = {
    async query(question, opts) {
      ragCalls.push({ question, opts });
      return { question, answer: "x is 42", sources: [{ id: "doc-1" }] };
    },
  };

  const { post, get } = harness({ AGENTS_DB: agentsDb, AI: ai, RAG_WORKER: ragWorker });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat", "ai:agents"] });

  const created = await post("/v1/sessions", { agent_id: "a1" }, headers);
  const sessionId = created.body.id;

  const sent = await post(`/v1/sessions/${sessionId}/messages`, { content: "what is x?" }, headers);

  assert.equal(sent.status, 200);
  assert.equal(sent.body.message.role, "assistant");
  assert.equal(sent.body.message.content, "The final answer is 42.");

  // The RAG tool was actually invoked with the model-provided question.
  assert.equal(ragCalls.length, 1);
  assert.equal(ragCalls[0].question, "what is x?");

  // Only 2 rounds needed (tool_calls, then a final text answer) -> exactly 2 ai.run() calls.
  assert.equal(runCalls.length, 2);
  assert.ok(runCalls[0].input.tools && runCalls[0].input.tools.length > 0);
  const firstRoles = runCalls[0].input.messages.map((m) => m.role);
  assert.deepEqual(firstRoles, ["system", "user"], "native system role must be preserved, not merged into user");

  // Full persisted history, in order: user, assistant(tool call), tool(result), assistant(final).
  const messages = (await get(`/v1/sessions/${sessionId}/messages`, headers)).body.data;
  assert.equal(messages.length, 4);
  assert.equal(messages[0].role, "user");
  assert.equal(messages[0].content, "what is x?");
  assert.equal(messages[1].role, "assistant");
  const toolCallRequest = JSON.parse(messages[1].content);
  assert.equal(toolCallRequest.tool_calls[0].name, "query_knowledge_base");
  assert.equal(messages[2].role, "tool");
  const toolResult = JSON.parse(messages[2].content);
  assert.equal(toolResult.answer, "x is 42");
  assert.equal(messages[3].role, "assistant");
  assert.equal(messages[3].content, "The final answer is 42.");
});

test("a failing tool becomes an error result fed back to the model, the loop continues instead of aborting", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, {
    id: "a1",
    owners: ["user-1"],
    model: "@cf/meta/llama-3.1-8b-instruct",
    tools: ["query_knowledge_base"],
    maxToolIterations: 5,
  });

  const ai = createToolCallingAI({
    turns: [
      { tool_calls: [{ name: "query_knowledge_base", arguments: { question: "hi" } }] },
      { response: "Sorry, I could not look that up." },
    ],
  });

  // No RAG_WORKER binding configured at all -- the tool's own execute()
  // throws "RAG_WORKER binding not configured".
  const { post, get } = harness({ AGENTS_DB: agentsDb, AI: ai, RAG_WORKER: undefined });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat", "ai:agents"] });

  const created = await post("/v1/sessions", { agent_id: "a1" }, headers);
  const sessionId = created.body.id;

  const sent = await post(`/v1/sessions/${sessionId}/messages`, { content: "hi" }, headers);

  assert.equal(sent.status, 200);
  assert.equal(sent.body.message.content, "Sorry, I could not look that up.");

  const messages = (await get(`/v1/sessions/${sessionId}/messages`, headers)).body.data;
  const toolMessage = messages.find((m) => m.role === "tool");
  assert.ok(toolMessage);
  const toolResult = JSON.parse(toolMessage.content);
  assert.match(toolResult.error, /RAG_WORKER binding not configured/);
});

test("the tool-calling loop stops after max_tool_iterations cycles and forces a final tools-less call", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, {
    id: "a1",
    owners: ["user-1"],
    model: "@cf/meta/llama-3.1-8b-instruct",
    tools: ["query_knowledge_base"],
    maxToolIterations: 2,
  });

  const runCalls = [];
  const ai = createToolCallingAI({
    turns: [
      { tool_calls: [{ name: "query_knowledge_base", arguments: { question: "q1" } }] },
      { tool_calls: [{ name: "query_knowledge_base", arguments: { question: "q2" } }] },
      { response: "final after max iterations" },
    ],
    runCalls,
  });
  const ragWorker = { async query(question) { return { question, answer: "ok", sources: [] }; } };

  const { post } = harness({ AGENTS_DB: agentsDb, AI: ai, RAG_WORKER: ragWorker });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat", "ai:agents"] });

  const created = await post("/v1/sessions", { agent_id: "a1" }, headers);
  const sessionId = created.body.id;

  const sent = await post(`/v1/sessions/${sessionId}/messages`, { content: "hi" }, headers);

  assert.equal(sent.status, 200);
  assert.equal(sent.body.message.content, "final after max iterations");

  // 2 tool-calling rounds (maxToolIterations) + 1 forced final call without tools.
  assert.equal(runCalls.length, 3);
  assert.ok(runCalls[0].input.tools && runCalls[0].input.tools.length > 0);
  assert.ok(runCalls[1].input.tools && runCalls[1].input.tools.length > 0);
  assert.equal(runCalls[2].input.tools, undefined, "the forced final call must omit tools entirely");
});

test("POST /v1/sessions/:id/messages with tools and stream: true returns the same final content as non-streaming", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, {
    id: "a1",
    owners: ["user-1"],
    model: "@cf/meta/llama-3.1-8b-instruct",
    tools: ["query_knowledge_base"],
    maxToolIterations: 5,
  });

  const ai = createToolCallingAI({
    turns: [
      { tool_calls: [{ name: "query_knowledge_base", arguments: { question: "hi" } }] },
      { response: "streamed final answer" },
    ],
    streamChunks: ["streamed ", "final ", "answer"],
  });
  const ragWorker = { async query(question) { return { question, answer: "ok", sources: [] }; } };

  const { worker, post, get } = harness({ AGENTS_DB: agentsDb, AI: ai, RAG_WORKER: ragWorker });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat", "ai:agents"] });

  const created = await post("/v1/sessions", { agent_id: "a1" }, headers);
  const sessionId = created.body.id;

  const response = await worker.fetch(
    new Request(`https://ai.test/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: "hi", stream: true }),
      headers: { "content-type": "application/json", ...headers },
    })
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);

  const events = await readSSEEvents(response);
  assert.equal(events[events.length - 1], "[DONE]");

  const messages = (await get(`/v1/sessions/${sessionId}/messages`, headers)).body.data;
  const assistantFinal = messages[messages.length - 1];
  assert.equal(assistantFinal.role, "assistant");
  assert.equal(assistantFinal.content, "streamed final answer");
});

test("a session with an agent that has no tools (or tools: []) behaves exactly as before -- no tool-calling loop", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"], model: "@cf/mistral/mistral-7b-instruct-v0.1", tools: [] });
  const { post, runCalls } = harness({ AGENTS_DB: agentsDb });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat", "ai:agents"] });

  const created = await post("/v1/sessions", { agent_id: "a1" }, headers);
  const sessionId = created.body.id;

  const sent = await post(`/v1/sessions/${sessionId}/messages`, { content: "hi" }, headers);

  assert.equal(sent.status, 200);
  assert.equal(sent.body.message.content, "mocked response");
  assert.equal(runCalls.length, 1, "no tool-calling loop should run for an agent without tools");
});

// --- find_node / graph tool (docs/specs/agent-graph-tool.md) ---

test("POST /v1/agents accepts an optional graph_id, no existence/access validation at cadastro time", async () => {
  const { post } = harness();
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:agents"] });

  const { status, body } = await post(
    "/v1/agents",
    { name: "x", system_prompt: "y", model: "@cf/meta/llama-3.1-8b-instruct", tools: ["find_node"], graph_id: "g1" },
    headers
  );

  assert.equal(status, 201);
  assert.equal(body.graph_id, "g1");
});

test("PATCH /v1/agents/:id updates graph_id", async () => {
  const db = createAgentsDB();
  seedAgent(db, { id: "a1", owners: ["user-1"], graphId: "g1" });
  const { patch } = harness({ AGENTS_DB: db });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:agents"] });

  const { status, body } = await patch("/v1/agents/a1", { graph_id: "g2" }, headers);

  assert.equal(status, 200);
  assert.equal(body.graph_id, "g2");
});

test("POST /v1/sessions with an agent that has a graph_id snapshots agent_graph_id onto the session", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, {
    id: "a1",
    owners: ["user-1"],
    model: "@cf/meta/llama-3.1-8b-instruct",
    tools: ["find_node"],
    graphId: "g1",
  });
  const { post, chatDb } = harness({ AGENTS_DB: agentsDb });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const { status, body } = await post("/v1/sessions", { agent_id: "a1" }, headers);
  assert.equal(status, 201);

  const session = chatDb._sessions.find((s) => s.id === body.id);
  assert.equal(session.agent_graph_id, "g1");
});

test("find_node executes with the graphId/actorSub from context (session's agent + real user), not from the model's own arguments", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, {
    id: "a1",
    owners: ["user-1"],
    systemPrompt: "You are a helpful assistant.",
    model: "@cf/meta/llama-3.1-8b-instruct",
    tools: ["find_node"],
    maxToolIterations: 5,
    graphId: "g1",
  });

  const ai = createToolCallingAI({
    turns: [
      { tool_calls: [{ name: "find_node", arguments: { type: "Ingredient", label: "Salt" } }] },
      { response: "Found the Salt node." },
    ],
  });

  const graphCalls = [];
  const graphWorker = {
    async findNodeByLabel(graphId, actorSub, type, label) {
      graphCalls.push({ graphId, actorSub, type, label });
      return { id: "n1", graph_id: graphId, type, label, properties: null, source_document_id: null };
    },
  };

  const { post, get } = harness({ AGENTS_DB: agentsDb, AI: ai, GRAPH_WORKER: graphWorker });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat", "ai:agents"] });

  const created = await post("/v1/sessions", { agent_id: "a1" }, headers);
  const sessionId = created.body.id;

  const sent = await post(`/v1/sessions/${sessionId}/messages`, { content: "find salt" }, headers);

  assert.equal(sent.status, 200);
  assert.equal(sent.body.message.content, "Found the Salt node.");

  assert.equal(graphCalls.length, 1);
  assert.deepEqual(graphCalls[0], { graphId: "g1", actorSub: "user-1", type: "Ingredient", label: "Salt" });

  const messages = (await get(`/v1/sessions/${sessionId}/messages`, headers)).body.data;
  const toolMessage = messages.find((m) => m.role === "tool");
  const toolResult = JSON.parse(toolMessage.content);
  assert.equal(toolResult.id, "n1");
  assert.equal(toolResult.label, "Salt");
});

test("find_node returns { found: false } (not an error) when no node matches type/label", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, {
    id: "a1",
    owners: ["user-1"],
    model: "@cf/meta/llama-3.1-8b-instruct",
    tools: ["find_node"],
    maxToolIterations: 5,
    graphId: "g1",
  });

  const ai = createToolCallingAI({
    turns: [
      { tool_calls: [{ name: "find_node", arguments: { type: "Ingredient", label: "Unobtainium" } }] },
      { response: "I could not find that node." },
    ],
  });

  const graphWorker = { async findNodeByLabel() { return null; } };

  const { post, get } = harness({ AGENTS_DB: agentsDb, AI: ai, GRAPH_WORKER: graphWorker });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat", "ai:agents"] });

  const created = await post("/v1/sessions", { agent_id: "a1" }, headers);
  const sessionId = created.body.id;

  const sent = await post(`/v1/sessions/${sessionId}/messages`, { content: "find unobtainium" }, headers);

  assert.equal(sent.status, 200);
  assert.equal(sent.body.message.content, "I could not find that node.");

  const messages = (await get(`/v1/sessions/${sessionId}/messages`, headers)).body.data;
  const toolMessage = messages.find((m) => m.role === "tool");
  const toolResult = JSON.parse(toolMessage.content);
  assert.deepEqual(toolResult, { found: false });
});

test("find_node access denied (graph-worker's requireRole throwing) becomes a normal tool error, the loop continues", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, {
    id: "a1",
    owners: ["user-1"],
    model: "@cf/meta/llama-3.1-8b-instruct",
    tools: ["find_node"],
    maxToolIterations: 5,
    graphId: "g1",
  });

  const ai = createToolCallingAI({
    turns: [
      { tool_calls: [{ name: "find_node", arguments: { type: "Ingredient", label: "Salt" } }] },
      { response: "I don't have access to look that up." },
    ],
  });

  const graphWorker = {
    async findNodeByLabel() {
      throw new Error("No access to this graph");
    },
  };

  const { post, get } = harness({ AGENTS_DB: agentsDb, AI: ai, GRAPH_WORKER: graphWorker });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat", "ai:agents"] });

  const created = await post("/v1/sessions", { agent_id: "a1" }, headers);
  const sessionId = created.body.id;

  const sent = await post(`/v1/sessions/${sessionId}/messages`, { content: "find salt" }, headers);

  assert.equal(sent.status, 200);
  assert.equal(sent.body.message.content, "I don't have access to look that up.");

  const messages = (await get(`/v1/sessions/${sessionId}/messages`, headers)).body.data;
  const toolMessage = messages.find((m) => m.role === "tool");
  const toolResult = JSON.parse(toolMessage.content);
  assert.match(toolResult.error, /No access to this graph/);
});

test("find_node enabled but the agent has no graph_id configured fails with a clear tool error, not a crash", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, {
    id: "a1",
    owners: ["user-1"],
    model: "@cf/meta/llama-3.1-8b-instruct",
    tools: ["find_node"],
    maxToolIterations: 5,
    graphId: null,
  });

  const ai = createToolCallingAI({
    turns: [
      { tool_calls: [{ name: "find_node", arguments: { type: "Ingredient", label: "Salt" } }] },
      { response: "I could not look that up." },
    ],
  });

  const graphWorker = { async findNodeByLabel() { throw new Error("should not be called"); } };

  const { post, get } = harness({ AGENTS_DB: agentsDb, AI: ai, GRAPH_WORKER: graphWorker });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat", "ai:agents"] });

  const created = await post("/v1/sessions", { agent_id: "a1" }, headers);
  const sessionId = created.body.id;

  const sent = await post(`/v1/sessions/${sessionId}/messages`, { content: "find salt" }, headers);

  assert.equal(sent.status, 200);
  assert.equal(sent.body.message.content, "I could not look that up.");

  const messages = (await get(`/v1/sessions/${sessionId}/messages`, headers)).body.data;
  const toolMessage = messages.find((m) => m.role === "tool");
  const toolResult = JSON.parse(toolMessage.content);
  assert.match(toolResult.error, /Agent has no graph_id configured/);
});

test("find_node fails closed with a clear tool error when GRAPH_WORKER binding is not configured", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, {
    id: "a1",
    owners: ["user-1"],
    model: "@cf/meta/llama-3.1-8b-instruct",
    tools: ["find_node"],
    maxToolIterations: 5,
    graphId: "g1",
  });

  const ai = createToolCallingAI({
    turns: [
      { tool_calls: [{ name: "find_node", arguments: { type: "Ingredient", label: "Salt" } }] },
      { response: "I could not look that up." },
    ],
  });

  const { post, get } = harness({ AGENTS_DB: agentsDb, AI: ai, GRAPH_WORKER: undefined });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat", "ai:agents"] });

  const created = await post("/v1/sessions", { agent_id: "a1" }, headers);
  const sessionId = created.body.id;

  const sent = await post(`/v1/sessions/${sessionId}/messages`, { content: "find salt" }, headers);

  assert.equal(sent.status, 200);

  const messages = (await get(`/v1/sessions/${sessionId}/messages`, headers)).body.data;
  const toolMessage = messages.find((m) => m.role === "tool");
  const toolResult = JSON.parse(toolMessage.content);
  assert.match(toolResult.error, /GRAPH_WORKER binding not configured/);
});

test("two agents with different graph_ids stay independent -- no context leakage between them in the same session-less flow", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"], tools: ["find_node"], maxToolIterations: 5, graphId: "g1" });
  seedAgent(agentsDb, { id: "a2", owners: ["user-1"], tools: ["find_node"], maxToolIterations: 5, graphId: "g2" });

  const graphCalls = [];
  const graphWorker = {
    async findNodeByLabel(graphId, actorSub, type, label) {
      graphCalls.push({ graphId, actorSub, type, label });
      return { id: `${graphId}-n1`, graph_id: graphId, type, label, properties: null, source_document_id: null };
    },
  };

  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat", "ai:agents"] });

  const ai1 = createToolCallingAI({
    turns: [{ tool_calls: [{ name: "find_node", arguments: { type: "Ingredient", label: "Salt" } }] }, { response: "done 1" }],
  });
  const h1 = harness({ AGENTS_DB: agentsDb, AI: ai1, GRAPH_WORKER: graphWorker });
  const s1 = await h1.post("/v1/sessions", { agent_id: "a1" }, headers);
  await h1.post(`/v1/sessions/${s1.body.id}/messages`, { content: "find salt" }, headers);

  const ai2 = createToolCallingAI({
    turns: [{ tool_calls: [{ name: "find_node", arguments: { type: "Ingredient", label: "Salt" } }] }, { response: "done 2" }],
  });
  const h2 = harness({ AGENTS_DB: agentsDb, AI: ai2, GRAPH_WORKER: graphWorker });
  const s2 = await h2.post("/v1/sessions", { agent_id: "a2" }, headers);
  await h2.post(`/v1/sessions/${s2.body.id}/messages`, { content: "find salt" }, headers);

  assert.equal(graphCalls.length, 2);
  assert.equal(graphCalls[0].graphId, "g1");
  assert.equal(graphCalls[1].graphId, "g2");
});

test("query_knowledge_base still works unchanged with the new execute(env, args, context) signature (context ignored)", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, {
    id: "a1",
    owners: ["user-1"],
    model: "@cf/meta/llama-3.1-8b-instruct",
    tools: ["query_knowledge_base"],
    maxToolIterations: 5,
  });

  const ai = createToolCallingAI({
    turns: [
      { tool_calls: [{ name: "query_knowledge_base", arguments: { question: "what is x?" } }] },
      { response: "42." },
    ],
  });
  const ragWorker = { async query(question) { return { question, answer: "x is 42", sources: [] }; } };

  const { post } = harness({ AGENTS_DB: agentsDb, AI: ai, RAG_WORKER: ragWorker });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat", "ai:agents"] });

  const created = await post("/v1/sessions", { agent_id: "a1" }, headers);
  const sessionId = created.body.id;

  const sent = await post(`/v1/sessions/${sessionId}/messages`, { content: "what is x?" }, headers);

  assert.equal(sent.status, 200);
  assert.equal(sent.body.message.content, "42.");
});

// --- Teams: CRUD + ACL (docs/specs/agent-teams.md, agent-teams-out-of-scope.md) ---

test("POST /v1/teams creates a pipeline team and the creator becomes owner", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"] });
  seedAgent(agentsDb, { id: "a2", owners: ["user-1"] });
  const { post } = harness({ AGENTS_DB: agentsDb });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:teams"] });

  const { status, body } = await post(
    "/v1/teams",
    { name: "Content Pipeline", orchestration_mode: "pipeline", members: [{ agent_id: "a1" }, { agent_id: "a2" }] },
    headers
  );

  assert.equal(status, 201);
  assert.ok(body.id);
  assert.equal(body.name, "Content Pipeline");
  assert.equal(body.orchestration_mode, "pipeline");
  assert.equal(body.lead_agent_id, null);
  assert.equal(body.role, "owner");
  assert.deepEqual(body.members, [
    { agent_id: "a1", order_index: 0 },
    { agent_id: "a2", order_index: 1 },
  ]);

  const access = agentsDb._teamAccess.find((a) => a.team_id === body.id && a.user_id === "user-1");
  assert.equal(access.role, "owner");
});

test("team routes require a valid JWT with the ai:teams permission", async () => {
  const { post } = harness();

  const noToken = await post("/v1/teams", {});
  assert.equal(noToken.status, 401);

  const withoutPermission = await authHeader({ sub: "user-1", permissions: ["ai:agents"] });
  const forbidden = await post("/v1/teams", { name: "x", orchestration_mode: "pipeline", members: [] }, withoutPermission);
  assert.equal(forbidden.status, 403);
});

test("POST /v1/teams rejects an empty or missing members list", async () => {
  const { post } = harness();
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:teams"] });

  assert.equal((await post("/v1/teams", { name: "x", orchestration_mode: "pipeline" }, headers)).status, 400);
  assert.equal((await post("/v1/teams", { name: "x", orchestration_mode: "pipeline", members: [] }, headers)).status, 400);
});

test("POST /v1/teams pipeline mode rejects lead_agent_id/rounds/termination_strategy/max_orchestrator_steps if sent", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"] });
  const { post } = harness({ AGENTS_DB: agentsDb });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:teams"] });

  const base = { name: "x", orchestration_mode: "pipeline", members: [{ agent_id: "a1" }] };

  assert.equal((await post("/v1/teams", { ...base, lead_agent_id: "a1" }, headers)).status, 400);
  assert.equal((await post("/v1/teams", { ...base, rounds: 3 }, headers)).status, 400);
  assert.equal((await post("/v1/teams", { ...base, termination_strategy: "fixed_rounds" }, headers)).status, 400);
  assert.equal((await post("/v1/teams", { ...base, max_orchestrator_steps: 5 }, headers)).status, 400);
  assert.equal((await post("/v1/teams", base, headers)).status, 201);
});

test("POST /v1/teams debate mode requires lead_agent_id, rounds and termination_strategy", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"] });
  seedAgent(agentsDb, { id: "a2", owners: ["user-1"] });
  const { post } = harness({ AGENTS_DB: agentsDb });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:teams"] });

  const members = [{ agent_id: "a1" }, { agent_id: "a2" }];

  assert.equal((await post("/v1/teams", { name: "x", orchestration_mode: "debate", members }, headers)).status, 400);
  assert.equal(
    (await post("/v1/teams", { name: "x", orchestration_mode: "debate", members, lead_agent_id: "a1" }, headers)).status,
    400
  );
  assert.equal(
    (await post("/v1/teams", { name: "x", orchestration_mode: "debate", members, lead_agent_id: "a1", rounds: 3 }, headers)).status,
    400
  );
  assert.equal(
    (
      await post(
        "/v1/teams",
        { name: "x", orchestration_mode: "debate", members, lead_agent_id: "a1", rounds: 3, termination_strategy: "bogus" },
        headers
      )
    ).status,
    400
  );

  const { status, body } = await post(
    "/v1/teams",
    { name: "x", orchestration_mode: "debate", members, lead_agent_id: "a1", rounds: 3, termination_strategy: "moderator" },
    headers
  );
  assert.equal(status, 201);
  assert.equal(body.lead_agent_id, "a1");
  assert.equal(body.rounds, 3);
  assert.equal(body.termination_strategy, "moderator");
});

test("POST /v1/teams orchestrator mode requires lead_agent_id and defaults max_orchestrator_steps to 10", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"] });
  seedAgent(agentsDb, { id: "a2", owners: ["user-1"] });
  const { post } = harness({ AGENTS_DB: agentsDb });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:teams"] });

  const members = [{ agent_id: "a1" }, { agent_id: "a2" }];

  assert.equal((await post("/v1/teams", { name: "x", orchestration_mode: "orchestrator", members }, headers)).status, 400);

  const { status, body } = await post(
    "/v1/teams",
    { name: "x", orchestration_mode: "orchestrator", members, lead_agent_id: "a1" },
    headers
  );
  assert.equal(status, 201);
  assert.equal(body.max_orchestrator_steps, 10);

  const explicit = await post(
    "/v1/teams",
    { name: "y", orchestration_mode: "orchestrator", members, lead_agent_id: "a1", max_orchestrator_steps: 3 },
    headers
  );
  assert.equal(explicit.status, 201);
  assert.equal(explicit.body.max_orchestrator_steps, 3);
});

test("POST /v1/teams rejects a lead_agent_id that isn't one of the team's members", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"] });
  seedAgent(agentsDb, { id: "a2", owners: ["user-1"] });
  const { post } = harness({ AGENTS_DB: agentsDb });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:teams"] });

  const { status, body } = await post(
    "/v1/teams",
    { name: "x", orchestration_mode: "orchestrator", members: [{ agent_id: "a1" }], lead_agent_id: "a2" },
    headers
  );

  assert.equal(status, 400);
  assert.match(body.error.message, /lead_agent_id must be one of the team's members/);
});

test("a user with no team_access row at all gets 404 on every /v1/teams/:id* route", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"] });
  seedTeam(agentsDb, { id: "t1", members: [{ agentId: "a1" }], owners: ["user-1"] });
  const { get, patch, del, put } = harness({ AGENTS_DB: agentsDb });
  const strangerHeaders = await authHeader({ sub: "user-2", permissions: ["ai:teams"] });

  assert.equal((await get("/v1/teams/t1", strangerHeaders)).status, 404);
  assert.equal((await patch("/v1/teams/t1", { name: "x" }, strangerHeaders)).status, 404);
  assert.equal((await del("/v1/teams/t1", strangerHeaders)).status, 404);
  assert.equal((await get("/v1/teams/t1/access", strangerHeaders)).status, 404);
  assert.equal((await put("/v1/teams/t1/access/user-3", { role: "viewer" }, strangerHeaders)).status, 404);
  assert.equal((await del("/v1/teams/t1/access/user-3", strangerHeaders)).status, 404);
});

test("a viewer can read a team (including its ordered members) but not PATCH or DELETE it (403)", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"] });
  seedAgent(agentsDb, { id: "a2", owners: ["user-1"] });
  seedTeam(agentsDb, { id: "t1", members: [{ agentId: "a2" }, { agentId: "a1" }], owners: ["user-1"], viewers: ["user-2"] });
  const { get, patch, del } = harness({ AGENTS_DB: agentsDb });
  const viewerHeaders = await authHeader({ sub: "user-2", permissions: ["ai:teams"] });

  const got = await get("/v1/teams/t1", viewerHeaders);
  assert.equal(got.status, 200);
  assert.deepEqual(got.body.members, [
    { agent_id: "a2", order_index: 0 },
    { agent_id: "a1", order_index: 1 },
  ]);

  assert.equal((await patch("/v1/teams/t1", { name: "x" }, viewerHeaders)).status, 403);
  assert.equal((await del("/v1/teams/t1", viewerHeaders)).status, 403);
});

test("an editor can PATCH a team (replacing members) but not DELETE it or manage access (403)", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"] });
  seedAgent(agentsDb, { id: "a2", owners: ["user-1"] });
  seedTeam(agentsDb, { id: "t1", members: [{ agentId: "a1" }], owners: ["user-1"], editors: ["user-2"] });
  const { patch, del, put } = harness({ AGENTS_DB: agentsDb });
  const editorHeaders = await authHeader({ sub: "user-2", permissions: ["ai:teams"] });

  const patched = await patch("/v1/teams/t1", { members: [{ agent_id: "a1" }, { agent_id: "a2" }] }, editorHeaders);
  assert.equal(patched.status, 200);
  assert.equal(patched.body.members.length, 2);

  assert.equal((await del("/v1/teams/t1", editorHeaders)).status, 403);
  assert.equal((await put("/v1/teams/t1/access/user-3", { role: "viewer" }, editorHeaders)).status, 403);
});

test("PATCH /v1/teams/:id rejects removing the current lead_agent_id from members without replacing it", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"] });
  seedAgent(agentsDb, { id: "a2", owners: ["user-1"] });
  seedTeam(agentsDb, {
    id: "t1",
    orchestrationMode: "debate",
    leadAgentId: "a1",
    rounds: 2,
    terminationStrategy: "fixed_rounds",
    members: [{ agentId: "a1" }, { agentId: "a2" }],
    owners: ["user-1"],
  });
  const { patch } = harness({ AGENTS_DB: agentsDb });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:teams"] });

  const { status, body } = await patch("/v1/teams/t1", { members: [{ agent_id: "a2" }] }, headers);

  assert.equal(status, 400);
  assert.match(body.error.message, /lead_agent_id must be one of the team's members/);

  const withNewLead = await patch(
    "/v1/teams/t1",
    { members: [{ agent_id: "a2" }], lead_agent_id: "a2" },
    headers
  );
  assert.equal(withNewLead.status, 200);
  assert.equal(withNewLead.body.lead_agent_id, "a2");
});

test("DELETE /v1/teams/:id removes the team, its members and its team_access rows, but not the member agents", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"] });
  seedTeam(agentsDb, { id: "t1", members: [{ agentId: "a1" }], owners: ["user-1"] });
  const { del, get } = harness({ AGENTS_DB: agentsDb });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:teams"] });

  const { status, body } = await del("/v1/teams/t1", headers);
  assert.equal(status, 200);
  assert.deepEqual(body, { success: true });

  assert.equal(agentsDb._teams.some((t) => t.id === "t1"), false);
  assert.equal(agentsDb._teamMembers.some((m) => m.team_id === "t1"), false);
  assert.equal(agentsDb._teamAccess.some((a) => a.team_id === "t1"), false);
  assert.equal(agentsDb._agents.some((a) => a.id === "a1"), true, "deleting a team must not delete its member agents");

  assert.equal((await get("/v1/teams/t1", headers)).status, 404);
});

test("GET /v1/teams lists only the teams the caller has team_access to", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"] });
  seedTeam(agentsDb, { id: "t1", members: [{ agentId: "a1" }], owners: ["user-1"] });
  seedTeam(agentsDb, { id: "t2", members: [{ agentId: "a1" }], owners: ["user-2"] });
  const { get } = harness({ AGENTS_DB: agentsDb });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:teams"] });

  const { status, body } = await get("/v1/teams", headers);

  assert.equal(status, 200);
  assert.equal(body.data.length, 1);
  assert.equal(body.data[0].id, "t1");
  // The list view omits the members array (see team-db.mjs's mapTeamRow) --
  // only GET /v1/teams/:id includes it.
  assert.equal(body.data[0].members, undefined);
});

test("PUT /v1/teams/:id/access/:userId rejects an invalid role with 400 and downgrading the sole owner with 409", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"] });
  seedTeam(agentsDb, { id: "t1", members: [{ agentId: "a1" }], owners: ["user-1"] });
  const { put } = harness({ AGENTS_DB: agentsDb });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:teams"] });

  const invalidRole = await put("/v1/teams/t1/access/user-2", { role: "admin" }, headers);
  assert.equal(invalidRole.status, 400);

  const downgrade = await put("/v1/teams/t1/access/user-1", { role: "editor" }, headers);
  assert.equal(downgrade.status, 409);
  assert.match(downgrade.body.error.message, /at least one owner/);
});

test("GET /v1/teams/:id/access lists every collaborator and DELETE self-removal works even as a viewer", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"] });
  seedTeam(agentsDb, { id: "t1", members: [{ agentId: "a1" }], owners: ["user-1"], viewers: ["user-2"] });
  const { get, del } = harness({ AGENTS_DB: agentsDb });
  const viewerHeaders = await authHeader({ sub: "user-2", permissions: ["ai:teams"] });

  const list = await get("/v1/teams/t1/access", viewerHeaders);
  assert.equal(list.status, 200);
  assert.equal(list.body.count, 2);

  const { status } = await del("/v1/teams/t1/access/user-2", viewerHeaders);
  assert.equal(status, 200);
  assert.equal(agentsDb._teamAccess.some((a) => a.user_id === "user-2"), false);
});

// --- Sessions referencing a team (docs/specs/agent-teams.md) ---

test("POST /v1/sessions with agent_id and team_id together returns 400", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"] });
  seedTeam(agentsDb, { id: "t1", members: [{ agentId: "a1" }], owners: ["user-1"] });
  const { post } = harness({ AGENTS_DB: agentsDb });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const { status, body } = await post("/v1/sessions", { agent_id: "a1", team_id: "t1" }, headers);

  assert.equal(status, 400);
  assert.match(body.error.message, /mutually exclusive/);
});

test("POST /v1/sessions with a team_id the user has no access to returns 404 (not 403)", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-2"] });
  seedTeam(agentsDb, { id: "t1", members: [{ agentId: "a1" }], owners: ["user-2"] });
  const { post } = harness({ AGENTS_DB: agentsDb });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const { status } = await post("/v1/sessions", { team_id: "t1" }, headers);

  assert.equal(status, 404);
});

test("POST /v1/sessions with a team_id stores a live reference, not a snapshot", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"] });
  seedTeam(agentsDb, { id: "t1", members: [{ agentId: "a1" }], owners: ["user-1"] });
  const { post, chatDb } = harness({ AGENTS_DB: agentsDb });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const { status, body } = await post("/v1/sessions", { team_id: "t1" }, headers);

  assert.equal(status, 201);
  assert.equal(body.team_id, "t1");
  assert.equal(body.agent_id, null);

  const session = chatDb._sessions.find((s) => s.id === body.id);
  assert.equal(session.agent_system_prompt, null);
  assert.equal(session.agent_model, null);
  assert.equal(session.agent_tools, null);
});

test("a session with a team_id is a live reference: editing the team changes the very next message's behavior", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"], name: "AgentOne" });
  seedAgent(agentsDb, { id: "a2", owners: ["user-1"], name: "AgentTwo" });
  seedTeam(agentsDb, { id: "t1", orchestrationMode: "pipeline", members: [{ agentId: "a1" }], owners: ["user-1"] });

  const runCalls = [];
  const ai = createToolCallingAI({
    turns: [{ response: "only agent one" }, { response: "agent one, round 2" }, { response: "agent two speaks" }],
    runCalls,
  });
  const chatDb = createChatDB();
  const { post, patch } = harness({ AGENTS_DB: agentsDb, CHAT_DB: chatDb, AI: ai });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat", "ai:teams"] });

  const created = await post("/v1/sessions", { team_id: "t1" }, headers);
  const sessionId = created.body.id;

  const first = await post(`/v1/sessions/${sessionId}/messages`, { content: "hi" }, headers);
  assert.equal(first.body.message.content, "only agent one");
  assert.equal(runCalls.length, 1);

  const patchRes = await patch("/v1/teams/t1", { members: [{ agent_id: "a1" }, { agent_id: "a2" }] }, headers);
  assert.equal(patchRes.status, 200);

  const second = await post(`/v1/sessions/${sessionId}/messages`, { content: "hi again" }, headers);
  assert.equal(second.body.message.content, "agent two speaks");
  assert.equal(runCalls.length, 3);
});

// --- Team orchestration (docs/specs/agent-teams.md) ---

test("team pipeline mode: each member sees only the previous member's output, the last member's output is the final answer", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"], name: "Writer", systemPrompt: "You write drafts." });
  seedAgent(agentsDb, { id: "a2", owners: ["user-1"], name: "Editor", systemPrompt: "You polish drafts." });
  seedTeam(agentsDb, {
    id: "t1",
    name: "Pipeline Team",
    orchestrationMode: "pipeline",
    members: [{ agentId: "a1" }, { agentId: "a2" }],
    owners: ["user-1"],
  });

  const runCalls = [];
  const ai = createToolCallingAI({ turns: [{ response: "draft from writer" }, { response: "polished by editor" }], runCalls });

  const chatDb = createChatDB();
  const { post, get } = harness({ AGENTS_DB: agentsDb, CHAT_DB: chatDb, AI: ai });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const created = await post("/v1/sessions", { team_id: "t1" }, headers);
  assert.equal(created.status, 201);
  assert.equal(created.body.team_id, "t1");

  const sent = await post(`/v1/sessions/${created.body.id}/messages`, { content: "write something" }, headers);
  assert.equal(sent.status, 200);
  assert.equal(sent.body.message.content, "polished by editor");

  assert.equal(runCalls.length, 2);
  const firstUserMsg = runCalls[0].input.messages.find((m) => m.role === "user");
  assert.match(firstUserMsg.content, /write something/);
  const secondUserMsg = runCalls[1].input.messages.find((m) => m.role === "user");
  assert.match(secondUserMsg.content, /draft from writer/);

  const messages = (await get(`/v1/sessions/${created.body.id}/messages`, headers)).body.data;
  const assistantMessages = messages.filter((m) => m.role === "assistant");
  assert.equal(assistantMessages.length, 2);
  assert.equal(assistantMessages[0].agent_id, "a1");
  assert.equal(assistantMessages[0].content, "draft from writer");
  assert.equal(assistantMessages[1].agent_id, "a2");
  assert.equal(assistantMessages[1].content, "polished by editor");
});

test("team debate mode with fixed_rounds: runs exactly `rounds` rounds, then the lead agent synthesizes the final answer", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"], name: "Pro" });
  seedAgent(agentsDb, { id: "a2", owners: ["user-1"], name: "Con" });
  seedTeam(agentsDb, {
    id: "t1",
    orchestrationMode: "debate",
    leadAgentId: "a1",
    rounds: 2,
    terminationStrategy: "fixed_rounds",
    members: [{ agentId: "a1" }, { agentId: "a2" }],
    owners: ["user-1"],
  });

  const runCalls = [];
  const ai = createToolCallingAI({
    turns: [
      { response: "Pro round 1" },
      { response: "Con round 1" },
      { response: "Pro round 2" },
      { response: "Con round 2" },
      { response: "Final synthesis" },
    ],
    runCalls,
  });

  const chatDb = createChatDB();
  const { post, get } = harness({ AGENTS_DB: agentsDb, CHAT_DB: chatDb, AI: ai });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const created = await post("/v1/sessions", { team_id: "t1" }, headers);
  const sent = await post(`/v1/sessions/${created.body.id}/messages`, { content: "Should we do X?" }, headers);

  assert.equal(sent.status, 200);
  assert.equal(sent.body.message.content, "Final synthesis");
  assert.equal(runCalls.length, 5);

  const messages = (await get(`/v1/sessions/${created.body.id}/messages`, headers)).body.data;
  const assistantMessages = messages.filter((m) => m.role === "assistant");
  assert.equal(assistantMessages.length, 5);
  assert.deepEqual(assistantMessages.map((m) => m.agent_id), ["a1", "a2", "a1", "a2", "a1"]);
});

test("team debate mode with moderator: the lead agent can stop the discussion before the rounds ceiling", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"], name: "Moderator" });
  seedAgent(agentsDb, { id: "a2", owners: ["user-1"], name: "Debater" });
  seedTeam(agentsDb, {
    id: "t1",
    orchestrationMode: "debate",
    leadAgentId: "a1",
    rounds: 3,
    terminationStrategy: "moderator",
    members: [{ agentId: "a1" }, { agentId: "a2" }],
    owners: ["user-1"],
  });

  const runCalls = [];
  const ai = createToolCallingAI({
    turns: [{ response: "a1 opening statement" }, { response: "a2 opening statement" }, { response: "[FINAL] The answer is 42." }],
    runCalls,
  });

  const chatDb = createChatDB();
  const { post } = harness({ AGENTS_DB: agentsDb, CHAT_DB: chatDb, AI: ai });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const created = await post("/v1/sessions", { team_id: "t1" }, headers);
  const sent = await post(`/v1/sessions/${created.body.id}/messages`, { content: "hi" }, headers);

  assert.equal(sent.status, 200);
  assert.equal(sent.body.message.content, "The answer is 42.");
  // Only 1 round (2 members) + 1 moderator check -- not the full 3-round ceiling.
  assert.equal(runCalls.length, 3);
});

test("team debate mode with moderator: an adversarial moderator that never says [FINAL] still terminates at the rounds ceiling", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"], name: "Moderator" });
  seedAgent(agentsDb, { id: "a2", owners: ["user-1"], name: "Debater" });
  seedTeam(agentsDb, {
    id: "t1",
    orchestrationMode: "debate",
    leadAgentId: "a1",
    rounds: 2,
    terminationStrategy: "moderator",
    members: [{ agentId: "a1" }, { agentId: "a2" }],
    owners: ["user-1"],
  });

  const runCalls = [];
  const ai = createToolCallingAI({
    turns: [
      { response: "a1 round 1" },
      { response: "a2 round 1" },
      { response: "[CONTINUE] not done yet" },
      { response: "a1 round 2" },
      { response: "a2 round 2" },
      { response: "Forced final answer" },
    ],
    runCalls,
  });

  const chatDb = createChatDB();
  const { post } = harness({ AGENTS_DB: agentsDb, CHAT_DB: chatDb, AI: ai });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const created = await post("/v1/sessions", { team_id: "t1" }, headers);
  const sent = await post(`/v1/sessions/${created.body.id}/messages`, { content: "hi" }, headers);

  assert.equal(sent.status, 200);
  assert.equal(sent.body.message.content, "Forced final answer");
  assert.equal(runCalls.length, 6);
});

test("team orchestrator mode: the coordinator selects a member via select_next_agent, then finishes", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"], name: "Coordinator", model: "@cf/meta/llama-3.1-8b-instruct" });
  seedAgent(agentsDb, { id: "a2", owners: ["user-1"], name: "Researcher" });
  seedTeam(agentsDb, {
    id: "t1",
    orchestrationMode: "orchestrator",
    leadAgentId: "a1",
    members: [{ agentId: "a1" }, { agentId: "a2" }],
    owners: ["user-1"],
  });

  const runCalls = [];
  const ai = createToolCallingAI({
    turns: [
      { tool_calls: [{ name: "select_next_agent", arguments: { action: "speak", next_agent: "Researcher" } }] },
      { response: "Some research findings." },
      { tool_calls: [{ name: "select_next_agent", arguments: { action: "finish", final_answer: "Final answer using research." } }] },
    ],
    runCalls,
  });

  const chatDb = createChatDB();
  const { post, get } = harness({ AGENTS_DB: agentsDb, CHAT_DB: chatDb, AI: ai });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const created = await post("/v1/sessions", { team_id: "t1" }, headers);
  const sent = await post(`/v1/sessions/${created.body.id}/messages`, { content: "Research X for me" }, headers);

  assert.equal(sent.status, 200);
  assert.equal(sent.body.message.content, "Final answer using research.");
  assert.equal(runCalls.length, 3);
  assert.ok(runCalls[0].input.tools?.some((t) => t.function.name === "select_next_agent"));

  const messages = (await get(`/v1/sessions/${created.body.id}/messages`, headers)).body.data;
  const assistantMessages = messages.filter((m) => m.role === "assistant");
  assert.equal(assistantMessages.length, 3);
  assert.equal(assistantMessages[1].agent_id, "a2");
  assert.equal(assistantMessages[1].content, "Some research findings.");
});

test("team orchestrator mode: reaching max_orchestrator_steps forces a finish-only call", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"], name: "Coordinator", model: "@cf/meta/llama-3.1-8b-instruct" });
  seedAgent(agentsDb, { id: "a2", owners: ["user-1"], name: "Researcher" });
  seedTeam(agentsDb, {
    id: "t1",
    orchestrationMode: "orchestrator",
    leadAgentId: "a1",
    maxOrchestratorSteps: 2,
    members: [{ agentId: "a1" }, { agentId: "a2" }],
    owners: ["user-1"],
  });

  const runCalls = [];
  const ai = createToolCallingAI({
    turns: [
      { tool_calls: [{ name: "select_next_agent", arguments: { action: "speak", next_agent: "Researcher" } }] },
      { response: "a2 says round1" },
      { tool_calls: [{ name: "select_next_agent", arguments: { action: "finish", final_answer: "Forced final." } }] },
    ],
    runCalls,
  });

  const chatDb = createChatDB();
  const { post } = harness({ AGENTS_DB: agentsDb, CHAT_DB: chatDb, AI: ai });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const created = await post("/v1/sessions", { team_id: "t1" }, headers);
  const sent = await post(`/v1/sessions/${created.body.id}/messages`, { content: "go" }, headers);

  assert.equal(sent.status, 200);
  assert.equal(sent.body.message.content, "Forced final.");
  assert.equal(runCalls.length, 3);
  // The forced (2nd) coordinator call only offers the finish action.
  const forcedCallTool = runCalls[2].input.tools[0];
  assert.deepEqual(forcedCallTool.function.parameters.properties.action.enum, ["finish"]);
});

test("a team member with tools configured runs its own tool-calling loop inside its turn, tagged with its agent_id", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, {
    id: "a1",
    owners: ["user-1"],
    name: "Researcher",
    model: "@cf/meta/llama-3.1-8b-instruct",
    tools: ["query_knowledge_base"],
    maxToolIterations: 5,
  });
  seedAgent(agentsDb, { id: "a2", owners: ["user-1"], name: "Writer" });
  seedTeam(agentsDb, {
    id: "t1",
    orchestrationMode: "pipeline",
    members: [{ agentId: "a1" }, { agentId: "a2" }],
    owners: ["user-1"],
  });

  const runCalls = [];
  const ai = createToolCallingAI({
    turns: [
      { tool_calls: [{ name: "query_knowledge_base", arguments: { question: "what is x?" } }] },
      { response: "x is 42" },
      { response: "Report: x is 42." },
    ],
    runCalls,
  });

  const ragWorker = {
    async query(question) {
      return { question, answer: "x is 42", sources: [] };
    },
  };

  const chatDb = createChatDB();
  const { post, get } = harness({ AGENTS_DB: agentsDb, CHAT_DB: chatDb, AI: ai, RAG_WORKER: ragWorker });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const created = await post("/v1/sessions", { team_id: "t1" }, headers);
  const sent = await post(`/v1/sessions/${created.body.id}/messages`, { content: "what is x?" }, headers);

  assert.equal(sent.status, 200);
  assert.equal(sent.body.message.content, "Report: x is 42.");
  assert.equal(runCalls.length, 3, "a1's own tool-calling loop ceiling is independent of the team's pipeline");

  const messages = (await get(`/v1/sessions/${created.body.id}/messages`, headers)).body.data;
  const toolMessage = messages.find((m) => m.role === "tool");
  assert.ok(toolMessage);
  assert.equal(toolMessage.agent_id, "a1");

  const assistantMessages = messages.filter((m) => m.role === "assistant");
  assert.equal(assistantMessages.length, 3);
  assert.equal(assistantMessages[0].agent_id, "a1"); // a1's tool_calls request
  assert.equal(assistantMessages[0].content, JSON.stringify({ tool_calls: [{ name: "query_knowledge_base", arguments: { question: "what is x?" } }] }));
  assert.equal(assistantMessages[1].agent_id, "a1"); // a1's own final turn content
  assert.equal(assistantMessages[1].content, "x is 42");
  assert.equal(assistantMessages[2].agent_id, "a2"); // a2's turn
  assert.equal(assistantMessages[2].content, "Report: x is 42.");
});

test("team orchestration failures (a real model error) abort the whole request with an error response", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"] });
  seedAgent(agentsDb, { id: "a2", owners: ["user-1"] });
  seedTeam(agentsDb, {
    id: "t1",
    orchestrationMode: "pipeline",
    members: [{ agentId: "a1" }, { agentId: "a2" }],
    owners: ["user-1"],
  });

  const ai = {
    async run() {
      throw new Error("simulated model failure");
    },
  };

  const chatDb = createChatDB();
  const { post } = harness({ AGENTS_DB: agentsDb, CHAT_DB: chatDb, AI: ai });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const created = await post("/v1/sessions", { team_id: "t1" }, headers);
  const sent = await post(`/v1/sessions/${created.body.id}/messages`, { content: "hi" }, headers);

  assert.equal(sent.status, 500);
  assert.match(sent.body.error.message, /simulated model failure/);
});

test("team send-message with stream: true replays the final answer via SSE", async () => {
  const agentsDb = createAgentsDB();
  seedAgent(agentsDb, { id: "a1", owners: ["user-1"], name: "Writer" });
  seedTeam(agentsDb, { id: "t1", orchestrationMode: "pipeline", members: [{ agentId: "a1" }], owners: ["user-1"] });

  const ai = createStreamingAI({ chunks: ["stream", "ed answer"] });
  const chatDb = createChatDB();
  const { worker, post, get } = harness({ AGENTS_DB: agentsDb, CHAT_DB: chatDb, AI: ai });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat"] });

  const created = await post("/v1/sessions", { team_id: "t1" }, headers);
  const sessionId = created.body.id;

  const response = await worker.fetch(
    new Request(`https://ai.test/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: "hi", stream: true }),
      headers: { "content-type": "application/json", ...headers },
    })
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);

  const events = await readSSEEvents(response);
  assert.equal(events[events.length - 1], "[DONE]");

  const messages = (await get(`/v1/sessions/${sessionId}/messages`, headers)).body.data;
  const assistantMessages = messages.filter((m) => m.role === "assistant");
  // a1's own (tagged) turn from the non-streaming orchestration pass, plus
  // the freshly-regenerated (untagged) streamed final answer -- see
  // handleTeamSendMessage's comment on this accepted double-persist trade-off.
  assert.equal(assistantMessages.length, 2);
  assert.equal(assistantMessages[assistantMessages.length - 1].content, "streamed answer");
  assert.equal(assistantMessages[assistantMessages.length - 1].agent_id, null);
});

// --- OpenRouter models through AI Gateway ---

const GLM = "openrouter/z-ai/glm-5.3:free";
const NEMOTRON = "openrouter/nvidia/nemotron-3.5-super-vl:free";

function openRouterReply(message, finishReason = "stop") {
  return Response.json({
    choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finishReason }],
    usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
  });
}

function sseReply(text) {
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

// AI mock whose gateway(id).run() returns the given Responses in order and
// records every call; ai.run() calls are recorded separately.
function createGatewayAI(...replies) {
  const gatewayCalls = [];
  const runCalls = [];
  return {
    gatewayCalls,
    runCalls,
    async run(model, input) {
      runCalls.push({ model, input });
      return { response: "from workers ai" };
    },
    gateway(id) {
      return {
        async run(data, options) {
          gatewayCalls.push({ id, data, options });
          return replies.shift();
        },
      };
    },
  };
}

test("GET /v1/models lists the allowed OpenRouter models", async () => {
  const { get } = harness();
  const { body } = await get("/v1/models");

  const ids = body.data.filter((m) => m.owned_by === "openrouter").map((m) => m.id);
  assert.deepEqual(ids, [GLM, NEMOTRON]);
});

test("an OpenRouter model goes through the AI Gateway without payload logs or an Authorization header", async () => {
  const ai = createGatewayAI(openRouterReply({ content: "hello from glm" }), openRouterReply({ content: "hello from nemotron" }));
  const { post } = harness({ AI: ai });
  const headers = await authHeader();
  const messages = [{ role: "user", content: "hi" }];

  const glm = await post("/v1/chat/completions", { model: GLM, messages }, headers);
  assert.equal(glm.status, 200);
  assert.equal(glm.body.model, GLM);
  assert.equal(glm.body.choices[0].message.content, "hello from glm");
  assert.deepEqual(glm.body.usage, { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 });

  const nemotron = await post("/v1/chat/completions", { model: NEMOTRON, messages }, headers);
  assert.equal(nemotron.body.choices[0].message.content, "hello from nemotron");

  const [first, second] = ai.gatewayCalls;
  assert.equal(first.id, "default");
  assert.equal(first.data.provider, "openrouter");
  assert.equal(first.data.endpoint, "chat/completions");
  assert.deepEqual(first.data.query, {
    model: "z-ai/glm-5.3:free",
    messages,
    temperature: 0.7,
    max_tokens: 1024,
    top_p: 1,
    reasoning: { effort: "low", exclude: true },
  });
  assert.equal(second.data.query.model, "nvidia/nemotron-3.5-super-vl:free");
  assert.deepEqual(second.data.query.reasoning, { enabled: false });

  for (const sent of [first.data.headers, first.options.extraHeaders]) {
    assert.equal(sent["cf-aig-collect-log-payload"], "false");
    assert.ok(!Object.keys(sent).some((name) => name.toLowerCase() === "authorization"));
  }
  assert.equal(ai.runCalls.length, 0);
});

test("streaming an OpenRouter model translates OpenAI chunks, ignoring SSE comments and CRLF", async () => {
  const ai = createGatewayAI(
    sseReply(
      ": OPENROUTER PROCESSING\n\n" +
        ': OPENROUTER PROCESSING\ndata: {"choices":[{"delta":{"content":"hel"}}]}\n\n' +
        'data: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}\r\n\r\n' +
        'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":3,"total_tokens":10}}\n\n' +
        "data: [DONE]\n\n"
    )
  );
  const { worker } = harness({ AI: ai });

  const response = await worker.fetch(
    new Request("https://ai.test/v1/chat/completions", {
      method: "POST",
      headers: await authHeader(),
      body: JSON.stringify({ model: GLM, stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
  );
  assert.equal(response.status, 200);

  const events = await readSSEEvents(response);
  const content = events.map((e) => e.choices?.[0]?.delta?.content ?? "").join("");
  assert.equal(content, "hello");
  assert.deepEqual(events.at(-2).usage, { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 });
  assert.equal(events.at(-1), "[DONE]");

  const { query } = ai.gatewayCalls[0].data;
  assert.equal(query.stream, true);
  assert.deepEqual(query.stream_options, { include_usage: true });
});

test("an OpenRouter stream that fails mid-way or ends empty emits an error chunk", async () => {
  const cases = [
    ['data: {"choices":[{"delta":{"content":"hel"}}]}\n\ndata: {"error":{"code":502,"message":"provider died"}}\n\n', /provider died/],
    ['data: {"choices":[{"delta":{"content":""},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n', /finish_reason: length/],
  ];

  for (const [sse, expected] of cases) {
    const { worker, chatDb } = harness({ AI: createGatewayAI(sseReply(sse)) });
    seedSession(chatDb, { id: "s1" });

    const response = await worker.fetch(
      new Request("https://ai.test/v1/sessions/s1/messages", {
        method: "POST",
        headers: await authHeader(),
        body: JSON.stringify({ model: GLM, stream: true, content: "hi" }),
      })
    );
    const events = await readSSEEvents(response);

    assert.match(events.at(-2).error.message, expected);
    assert.deepEqual(chatDb._messages.map((m) => m.role), ["user"]);
  }
});

test("an OpenRouter model outside the allowlist is rejected with 400 before any side effect", async () => {
  const ai = createGatewayAI();
  const { post, patch, worker, chatDb, agentsDb } = harness({ AI: ai });
  seedSession(chatDb, { id: "s1" });
  seedAgent(agentsDb, { id: "a1" });
  const headers = await authHeader({ sub: "user-1", permissions: ["ai:chat", "ai:agents"] });
  const model = "openrouter/openai/gpt-5";
  const messages = [{ role: "user", content: "hi" }];

  const responses = [
    await post("/v1/chat/completions", { model, messages }, headers),
    await post("/v1/chat/completions", { model, messages, stream: true }, headers),
    await post("/v1/agents", { name: "x", system_prompt: "y", model }, headers),
    await patch("/v1/agents/a1", { model }, headers),
    await post("/v1/sessions/s1/messages", { content: "hi", model }, headers),
  ];
  for (const { status, body } of responses) {
    assert.equal(status, 400);
    assert.match(body.error.message, /^Unsupported OpenRouter model: openrouter\/openai\/gpt-5$/);
  }
  await assert.rejects(worker.chat(messages, { model }), /Unsupported OpenRouter model/);

  assert.equal(chatDb._messages.length, 0);
  assert.equal(agentsDb._agents.length, 1);
  assert.equal(ai.gatewayCalls.length + ai.runCalls.length, 0);
});

test("an agent row that already holds a disallowed OpenRouter model never reaches the gateway", async () => {
  const ai = createGatewayAI();
  const { post, agentsDb } = harness({ AI: ai });
  seedAgent(agentsDb, { id: "a1", model: "openrouter/openai/gpt-5" });
  const headers = await authHeader();

  const session = await post("/v1/sessions", { agent_id: "a1" }, headers);
  const { status } = await post(`/v1/sessions/${session.body.id}/messages`, { content: "hi" }, headers);

  assert.equal(status, 400);
  assert.equal(ai.gatewayCalls.length + ai.runCalls.length, 0);
});

test("OpenRouter 429 is relayed as 429 rate_limit_error with Retry-After", async () => {
  for (const stream of [false, true]) {
    const reply = Response.json({ error: { code: 429, message: "Rate limit exceeded" } }, { status: 429, headers: { "Retry-After": "30" } });
    const { worker } = harness({ AI: createGatewayAI(reply) });
    const response = await worker.fetch(
      new Request("https://ai.test/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(await authHeader()) },
        body: JSON.stringify({ model: GLM, stream, messages: [{ role: "user", content: "hi" }] }),
      })
    );
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "30");
    const body = await response.json();
    assert.equal(body.error.type, "rate_limit_error");
    assert.match(body.error.message, /429.*Rate limit exceeded/);
  }
});

test("other OpenRouter failures and empty answers surface as 502 upstream_error", async () => {
  const cases = [
    [Response.json({ error: { code: 502, message: "Provider returned error" } }), false, /502.*Provider returned error/],
    [Response.json({ success: false, error: [{ code: 2001, message: "Please configure AI Gateway" }] }, { status: 400 }), false, /400.*Please configure AI Gateway/],
    [new Response("<html>", { status: 503 }), false, /503/],
    [openRouterReply({ content: "" }, "length"), false, /empty response \(finish_reason: length\)/],
  ];

  for (const [reply, stream, expected] of cases) {
    const { post } = harness({ AI: createGatewayAI(reply) });
    const { status, body } = await post(
      "/v1/chat/completions",
      { model: GLM, stream, messages: [{ role: "user", content: "hi" }] },
      await authHeader()
    );
    assert.equal(status, 502);
    assert.equal(body.error.type, "upstream_error");
    assert.match(body.error.message, expected);
  }
});

test("tool calling with an OpenRouter agent uses the OpenAI message format on the wire", async () => {
  const toolCall = (id, args) => ({ id, type: "function", function: { name: "query_knowledge_base", arguments: args } });
  const ai = createGatewayAI(
    // Two calls in one round, one of them without an id; round 2 reuses an id
    // and sends malformed arguments.
    openRouterReply({ content: null, tool_calls: [toolCall("call_a", '{"question":"q1"}'), toolCall(undefined, '{"question":"q2"}')] }, "tool_calls"),
    openRouterReply({ content: "", tool_calls: [toolCall("call_a", "{broken")] }, "tool_calls"),
    openRouterReply({ content: "the answer" }),
    openRouterReply({ content: "second answer" })
  );
  const questions = [];
  const ragWorker = {
    async query(question) {
      questions.push(question);
      return { answer: `answer to ${question}` };
    },
  };
  const { post, agentsDb } = harness({ AI: ai, RAG_WORKER: ragWorker });
  seedAgent(agentsDb, { id: "a1", model: GLM, tools: ["query_knowledge_base"], maxToolIterations: 5 });
  const headers = await authHeader();

  const session = await post("/v1/sessions", { agent_id: "a1" }, headers);
  const path = `/v1/sessions/${session.body.id}/messages`;
  const sent = await post(path, { content: "hi" }, headers);

  assert.equal(sent.status, 200);
  assert.equal(sent.body.message.content, "the answer");
  assert.deepEqual(questions.slice(0, 2), ["q1", "q2"]);

  const wire = ai.gatewayCalls[2].data.query;
  assert.equal(wire.tools[0].type, "function");
  assert.equal(wire.tools[0].function.name, "query_knowledge_base");
  assert.deepEqual(wire.messages.map((m) => m.role), ["system", "user", "assistant", "tool", "tool", "assistant", "tool"]);
  const calls = wire.messages.flatMap((m) => m.tool_calls ?? []);
  const results = wire.messages.filter((m) => m.role === "tool");
  assert.equal(calls[0].id, "call_a");
  assert.equal(calls[0].type, "function");
  assert.equal(calls[0].function.arguments, '{"question":"q1"}');
  assert.equal(calls[2].function.arguments, "{}");
  assert.equal(new Set(calls.map((c) => c.id)).size, 3);
  assert.deepEqual(results.map((m) => m.tool_call_id), calls.map((c) => c.id));
  assert.match(results[1].content, /answer to q2/);

  // The next message reloads the tool results from history without their
  // tool_calls: they must not be sent.
  const next = await post(path, { content: "and now?" }, headers);
  assert.equal(next.body.message.content, "second answer");
  assert.ok(!ai.gatewayCalls[3].data.query.messages.some((m) => m.role === "tool"));
});

test("a Workers AI model still goes to ai.run() and never to the gateway", async () => {
  const ai = createGatewayAI();
  const { post } = harness({ AI: ai });
  const { status, body } = await post(
    "/v1/chat/completions",
    { model: "@cf/mistral/mistral-7b-instruct-v0.1", messages: [{ role: "user", content: "hi" }] },
    await authHeader()
  );

  assert.equal(status, 200);
  assert.equal(body.choices[0].message.content, "from workers ai");
  assert.equal(ai.runCalls[0].model, "@cf/mistral/mistral-7b-instruct-v0.1");
  assert.equal(ai.gatewayCalls.length, 0);
});

// --- POST /v1/generative-ui ---

async function generateUi(ai, body, { headers, model = NEMOTRON, env = {} } = {}) {
  const { worker } = harness({ AI: ai, GENERATIVE_UI_MODEL: model, ...env });
  return worker.fetch(
    new Request("https://ai.test/v1/generative-ui", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    })
  );
}

async function generateHeader(permissions = ["ai:generate"], sub = "user-1") {
  return { Authorization: `Bearer ${await generateToken({ sub, permissions }, JWT_SECRET, 3600)}` };
}

// Mimics the Workers Rate Limiting binding: limit({ key }) -> { success }.
function createRateLimiter(limit) {
  const counts = new Map();
  return {
    keys: [],
    async limit({ key }) {
      this.keys.push(key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return { success: counts.get(key) <= limit };
    },
  };
}

function openAiStreamReply(...chunks) {
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  });
}

test("POST /v1/generative-ui streams plain OpenUI Lang text from the configured model", async () => {
  const ai = createGatewayAI(
    openAiStreamReply(
      { choices: [{ delta: { content: "root = Stack([t])\n" } }] },
      { choices: [{ delta: { content: 't = TextContent("Olá")' }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
    )
  );
  const response = await generateUi(ai, { prompt: "vendas" }, { headers: await generateHeader() });

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/plain/);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(await response.text(), 'root = Stack([t])\nt = TextContent("Olá")');

  const { query } = ai.gatewayCalls[0].data;
  assert.equal(query.model, NEMOTRON.replace("openrouter/", ""));
  assert.equal(query.stream, true);
  assert.match(query.messages[0].content, /OpenUI Lang/);
  assert.match(query.messages[0].content, /vendas$/);
});

test("POST /v1/generative-ui sends the catalog rules (issue #30) after the generated prompt", async () => {
  const ai = createGatewayAI(openAiStreamReply({ choices: [{ delta: { content: "root = Stack([])" } }] }));
  const response = await generateUi(ai, { prompt: "formulário de contato" }, { headers: await generateHeader() });
  await response.text();

  const content = ai.gatewayCalls[0].data.query.messages[0].content;
  assert.ok(content.indexOf("## Component Signatures") < content.indexOf("## Catalog Rules (STRICT)"));
  assert.match(content, /Never invent other components/);
  assert.match(content, /Form: exactly 2/);
  assert.match(content, /Input `type` must be one of "text", "number", "email"/);
  assert.match(content, /no Input type "url"/);
  assert.match(content, /Form takes only \(name, children\)/);
});

test("POST /v1/generative-ui requires ai:generate, ai:chat is not enough", async () => {
  const ai = createGatewayAI();
  assert.equal((await generateUi(ai, { prompt: "x" })).status, 401);
  assert.equal((await generateUi(ai, { prompt: "x" }, { headers: await generateHeader(["ai:chat"]) })).status, 403);
  assert.equal(ai.gatewayCalls.length, 0);
});

test("POST /v1/generative-ui rejects a missing, blank or too long prompt and invalid JSON", async () => {
  const ai = createGatewayAI();
  const headers = await generateHeader();
  for (const body of [{}, { prompt: "  " }, { prompt: 1 }, { prompt: "x".repeat(4001) }, "not json"]) {
    assert.equal((await generateUi(ai, body, { headers })).status, 400);
  }
  assert.equal(ai.gatewayCalls.length, 0);
});

test("POST /v1/generative-ui: upstream 429 is relayed before the stream and aborts it afterwards", async () => {
  const headers = await generateHeader();
  const before = createGatewayAI(Response.json({ error: { message: "rate limited" } }, { status: 429 }));
  const failed = await generateUi(before, { prompt: "x" }, { headers });
  assert.equal(failed.status, 429);
  assert.match((await failed.json()).error.message, /429.*rate limited/);

  const during = createGatewayAI(openAiStreamReply({ choices: [{ delta: { content: "root" } }] }, { error: { message: "boom" } }));
  const aborted = await generateUi(during, { prompt: "x" }, { headers });
  await assert.rejects(aborted.text(), /boom/);
});

test("POST /v1/generative-ui: per-user rate limit returns 429 rate_limit_error with Retry-After", async () => {
  const limiter = createRateLimiter(2);
  const env = { GENERATIVE_UI_RATE_LIMITER: limiter };
  const reply = () => openAiStreamReply({ choices: [{ delta: { content: "root" } }] });
  const ai = createGatewayAI(reply(), reply(), reply());
  const headers = await generateHeader();

  for (let i = 0; i < 2; i++) {
    const ok = await generateUi(ai, { prompt: "x" }, { headers, env });
    assert.equal(ok.status, 200);
    await ok.text();
  }

  const limited = await generateUi(ai, { prompt: "x" }, { headers, env });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  assert.equal((await limited.json()).error.type, "rate_limit_error");
  assert.equal(ai.gatewayCalls.length, 2);

  // Another user has their own bucket.
  const other = await generateUi(ai, { prompt: "x" }, { headers: await generateHeader(undefined, "user-2"), env });
  assert.equal(other.status, 200);
  assert.deepEqual(limiter.keys, ["user-1", "user-1", "user-1", "user-2"]);

  // 401/403 never reach the limiter.
  await generateUi(ai, { prompt: "x" }, { env });
  await generateUi(ai, { prompt: "x" }, { headers: await generateHeader(["ai:chat"]), env });
  assert.equal(limiter.keys.length, 4);
});
