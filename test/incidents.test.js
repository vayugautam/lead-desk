import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestServer, addUser } from '../support/helpers.js';
import { openDb, migrate } from '../server/db.js';
import { digestWindow } from '../server/lib/digest.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

const fixedNow = new Date('2026-01-02T03:30:00.000Z'); // 9 AM IST

test('daily digest includes late-night IST leads and uses an exclusive next-midnight bound', async () => {
  const { start, end, ymd } = digestWindow(fixedNow);
  assert.equal(ymd, '2026-01-01');
  assert.equal(start.toISOString(), '2025-12-31T18:30:00.000Z');
  assert.equal(end.toISOString(), '2026-01-01T18:30:00.000Z');

  const t = await startTestServer({ clock: () => fixedNow });
  const insert = t.db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)');
  insert.run('Late', 'late@test.example', 'Night', '2026-01-01T18:29:59.999Z');
  insert.run('Next day', 'next@test.example', 'Morning', '2026-01-01T18:30:00.000Z');
  const res = await t.request('/api/internal/digest', { method: 'POST' });
  assert.equal(res.body.count, 1);
  assert.equal(res.body.leads[0].name, 'Late');
  await t.close();
});

test('today count is read from shared database state after an app instance restarts', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const first = await startTestServer({ db, clock: () => fixedNow });
  const created = await first.request('/api/leads', {
    method: 'POST', body: { name: 'New', email: 'new@test.example', message: 'Hello' },
  });
  assert.equal(created.status, 201);
  db.prepare('UPDATE leads SET created_at = ? WHERE id = ?').run('2026-01-02T03:30:00.000Z', created.body.id);
  await first.close();

  const restarted = await startTestServer({ db, clock: () => fixedNow });
  assert.deepEqual((await restarted.request('/api/stats')).body, { leadsToday: 1 });
  await restarted.close();
  db.close();
});

test('lead list loads owner and note counts with one data query', async () => {
  const db = openDb(':memory:');
  migrate(db);
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  const insert = db.prepare('INSERT INTO leads (name, email, message, owner_id) VALUES (?, ?, ?, ?)');
  const a = insert.run('One', 'one@test.example', 'A', 1).lastInsertRowid;
  const b = insert.run('Two', 'two@test.example', 'B', 1).lastInsertRowid;
  db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, 1, ?, ?)').run(a, 'Note', 'Note');
  let prepares = 0;
  const countedDb = new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') return (...args) => { prepares += 1; return target.prepare(...args); };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const app = createApp({ db: countedDb });
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/leads`, { headers: { 'x-user-id': '1' } });
  const rows = await response.json();
  assert.equal(response.status, 200);
  assert.equal(prepares, 2); // user lookup plus one joined lead query
  assert.equal(rows.find((row) => row.id === Number(a)).notes_count, 1);
  assert.equal(rows.find((row) => row.id === Number(b)).notes_count, 0);
  await new Promise((resolve) => server.close(resolve));
  db.close();
});

test('managers only list, open, and add notes to leads in their own team', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'manager', team: 'sales' });
  const account = t.db.prepare("INSERT INTO leads (name, email, message, team) VALUES ('Private', 'a@test.example', 'A', 'accounts')").run();
  t.db.prepare("INSERT INTO leads (name, email, message, team) VALUES ('Local', 's@test.example', 'S', 'sales')").run();
  const list = await t.request('/api/leads', { userId: 1 });
  assert.deepEqual(list.body.map((lead) => lead.team), ['sales']);
  assert.equal((await t.request(`/api/leads/${account.lastInsertRowid}`, { userId: 1 })).status, 404);
  assert.equal((await t.request(`/api/leads/${account.lastInsertRowid}/notes`, {
    method: 'POST', userId: 1, body: { text: 'Unauthorized note' },
  })).status, 404);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 0);
  await t.close();
});

test('new migration backfills notes left empty by already applied migration 003', () => {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '../server/migrations');
  for (const name of ['001_init.sql', '002_notes.sql', '003_notes_content.sql']) {
    db.exec(readFileSync(join(migrationsDir, name), 'utf8'));
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(name, new Date().toISOString());
  }
  db.exec(`INSERT INTO users (id, name, email, role, team) VALUES (1, 'A', 'a@test.example', 'admin', 'sales');
           INSERT INTO leads (id, name, email, message) VALUES (1, 'Lead', 'l@test.example', 'Hello');
           INSERT INTO notes (lead_id, author_id, body) VALUES (1, 1, 'Keep this note');`);
  migrate(db);
  assert.equal(db.prepare('SELECT content FROM notes WHERE lead_id = 1').get().content, 'Keep this note');
  db.close();
});

test('idempotency migration keeps the earliest duplicate lead and reattaches its notes', () => {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '../server/migrations');
  for (const name of ['001_init.sql', '002_notes.sql', '003_notes_content.sql']) {
    db.exec(readFileSync(join(migrationsDir, name), 'utf8'));
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(name, new Date().toISOString());
  }
  db.exec(`INSERT INTO users (id, name, email, role, team) VALUES (1, 'A', 'a@test.example', 'admin', 'sales');
           INSERT INTO leads (id, name, email, message, submission_id) VALUES
             (1, 'First', 'first@test.example', 'A', 'duplicate-key'),
             (2, 'Retry', 'retry@test.example', 'B', 'duplicate-key');
           INSERT INTO notes (lead_id, author_id, body) VALUES
             (1, 1, 'First note'),
             (2, 1, 'Second note');`);
  migrate(db);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM leads WHERE submission_id = 'duplicate-key'").get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notes WHERE lead_id = 1').get().n, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notes WHERE lead_id = 2').get().n, 0);
  db.close();
});

test('retries with the same submission id create one lead and send one thank-you', async () => {
  const t = await startTestServer();
  const body = { name: 'Retry', email: 'retry@test.example', message: 'Hello', submission_id: 'same-request' };
  const [first, retry] = await Promise.all([
    t.request('/api/leads', { method: 'POST', body }),
    t.request('/api/leads', { method: 'POST', body }),
  ]);
  assert.equal(first.status, 201);
  assert.equal(retry.status, 200);
  assert.equal(first.body.id, retry.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});
