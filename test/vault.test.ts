import './helpers.ts';
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Vault } from '../src/vault.ts';
import { tempDir } from './helpers.ts';

const KEY = 'ab'.repeat(32);
const ref = { companyId: 42, loginName: 'xpel.com', domain: 'xpel.com' };
const login = { username: 'shop@x.com', password: 'hunter2-secret' };

test('a login survives a restart, unreadable on disk, and only opens for its own site', async () => {
  const dir = tempDir();
  await new Vault(dir, KEY).save(ref, login);
  const file = join(dir, 'logins.json');
  assert.doesNotMatch(readFileSync(file, 'utf8'), /hunter2|shop@x/);
  assert.equal(statSync(file).mode & 0o777, 0o600);

  const vault = new Vault(dir, KEY);
  assert.deepEqual(await vault.find(ref), login);
  assert.equal(await vault.find({ ...ref, companyId: 43 }), null);
  assert.equal(await vault.find({ ...ref, domain: 'evil.com' }), null);
  assert.deepEqual(await vault.domains(42), ['xpel.com']);
  assert.deepEqual(await vault.domains(4), []);
});

test('an entry moved to another company, or opened with another key, fails', async () => {
  const dir = tempDir();
  await new Vault(dir, KEY).save(ref, login);
  const file = join(dir, 'logins.json');
  await assert.rejects(new Vault(dir, 'cd'.repeat(32)).find(ref));
  writeFileSync(file, readFileSync(file, 'utf8').replace('42|', '43|'));
  await assert.rejects(new Vault(dir, KEY).find({ ...ref, companyId: 43 }));
});

test('saves made at the same time are all kept, and a login can be removed', async () => {
  const vault = new Vault(tempDir(), KEY);
  const names = ['a.com', 'b.com', 'c.com'];
  await Promise.all(names.map((domain) => vault.save({ ...ref, domain }, login)));
  assert.deepEqual(await vault.domains(42), names);
  assert.equal(await vault.remove({ ...ref, domain: 'a.com' }), true);
  assert.equal(await vault.remove({ ...ref, domain: 'a.com' }), false);
});
