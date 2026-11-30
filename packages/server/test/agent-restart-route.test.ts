import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import Fastify from 'fastify';
import type { Project } from '@openspace/shared';

test('restart stops runs and clears the session only in the given channel', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openspace-restart-'));
  process.env.OPENSPACE_HOME = root;
  const { projectsService } = await import('../src/config/projects-service.js');
  const { closeAllDbs, openProjectDb } = await import('../src/db/index.js');
  const { agentRepo, agentRunRepo, runtimeSessionRepo } = await import('../src/db/repos.js');
  const { agentRoutes } = await import('../src/routes/agents.js');
  const { openAuthDb, closeAuthDb } = await import('../src/auth/db.js');
  const { createSession } = await import('../src/auth/session.js');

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
  const app = Fastify();
  try {
    const authDb = openAuthDb();
    authDb
      .prepare(
        'INSERT INTO users (id,username,password_hash,role,created_at,updated_at) VALUES (?,?,?,?,?,?)',
      )
      .run('admin', 'admin', 'test-only', 'admin', 0, 0);
    const headers = { cookie: `openspace_session=${createSession(authDb, 'admin').token}` };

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
    const runC1 = agentRunRepo.start(db, {
      agent_id: agent.id,
      channel_id: 'c1',
      status: 'working',
    });
    const runC2 = agentRunRepo.start(db, {
      agent_id: agent.id,
      channel_id: 'c2',
      status: 'working',
    });

    await app.register(agentRoutes);
    const url = `/api/agents/${agent.id}/restart`;
    const res = await app.inject({ method: 'POST', url, headers, payload: { channel_id: 'c1' } });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { ok: true, aborted: 1, sessions_cleared: 1 });
    const session = (agentId: string, ch: string) =>
      runtimeSessionRepo.get(db, { runtime: 'claude', agent_id: agentId, channel_id: ch });
    assert.equal(session(agent.id, 'c1'), null);
    assert.equal(session(agent.id, 'c2'), `${agent.id}-c2`);
    assert.equal(session(other.id, 'c1'), `${other.id}-c1`);
    assert.notEqual(agentRunRepo.getById(db, runC1.id)?.ended_at, null);
    assert.equal(agentRunRepo.getById(db, runC2.id)?.ended_at, null);

    assert.equal((await app.inject({ method: 'POST', url, headers, payload: {} })).statusCode, 400);
    assert.equal(
      (await app.inject({ method: 'POST', url, payload: { channel_id: 'c1' } })).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/agents/nope/restart',
          headers,
          payload: { channel_id: 'c1' },
        })
      ).statusCode,
      404,
    );
  } finally {
    await app.close();
    closeAllDbs();
    closeAuthDb();
    mock.restoreAll();
    rmSync(root, { recursive: true, force: true });
  }
});
