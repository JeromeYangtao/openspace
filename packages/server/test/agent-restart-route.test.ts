import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, mock, test } from 'node:test';
import Fastify from 'fastify';
import type { Project } from '@openspace/shared';
import { projectsService } from '../src/config/projects-service.js';
import { closeAllDbs, openProjectDb } from '../src/db/index.js';
import { agentRepo, agentRunRepo, runtimeSessionRepo } from '../src/db/repos.js';
import { agentRoutes } from '../src/routes/agents.js';

let root: string | undefined;
afterEach(() => {
  closeAllDbs();
  mock.restoreAll();
  if (root) rmSync(root, { recursive: true, force: true });
});

test('restart stops active runs and clears the agent sessions in every channel', async () => {
  root = mkdtempSync(join(tmpdir(), 'openspace-restart-'));
  const project: Project = {
    id: 'p',
    name: 'p',
    workspace_path: join(root, 'p'),
    display_name: null,
    goal: '',
    team_rules: null,
    color: null,
    created_at: 0,
  };
  mock.method(projectsService, 'list', () => [project]);
  mock.method(projectsService, 'getByPath', () => project);
  const db = openProjectDb(project.workspace_path);
  for (const ch of ['c1', 'c2']) {
    db.prepare('INSERT INTO channels (id, name, type, created_at) VALUES (?, ?, ?, ?)').run(
      ch,
      ch,
      'channel',
      0,
    );
  }
  const agent = agentRepo.create(db, { name: 'a', runtime: 'claude' });
  const other = agentRepo.create(db, { name: 'b', runtime: 'claude' });
  const pairs: Array<[string, string]> = [
    [agent.id, 'c1'],
    [agent.id, 'c2'],
    [other.id, 'c1'],
  ];
  for (const [agentId, ch] of pairs) {
    runtimeSessionRepo.upsert(db, {
      runtime: 'claude',
      agent_id: agentId,
      channel_id: ch,
      session_id: `${agentId}-${ch}`,
    });
  }
  const run = agentRunRepo.start(db, { agent_id: agent.id, channel_id: 'c1', status: 'working' });

  const app = Fastify();
  await app.register(agentRoutes);
  const res = await app.inject({ method: 'POST', url: `/api/agents/${agent.id}/restart` });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true, aborted: 1, sessions_cleared: 2 });
  for (const ch of ['c1', 'c2']) {
    assert.equal(
      runtimeSessionRepo.get(db, { runtime: 'claude', agent_id: agent.id, channel_id: ch }),
      null,
    );
  }
  assert.equal(
    runtimeSessionRepo.get(db, { runtime: 'claude', agent_id: other.id, channel_id: 'c1' }),
    `${other.id}-c1`,
  );
  assert.notEqual(agentRunRepo.getById(db, run.id)?.ended_at, null);

  const missing = await app.inject({ method: 'POST', url: '/api/agents/nope/restart' });
  assert.equal(missing.statusCode, 404);
  await app.close();
});
