import assert from 'node:assert/strict';
import test from 'node:test';
import { hashPassword, verifyPassword, verifyPasswordOrDummy } from './passwords.js';

test('hashPassword stores a scrypt hash that verifies', async () => {
    const hash = await hashPassword('clave-segura');
    assert.match(hash, /^scrypt\$/);
    assert.equal(await verifyPassword('clave-segura', hash), true);
    assert.equal(await verifyPassword('otra-clave', hash), false);
});

test('hashPassword rejects short passwords', async () => {
    await assert.rejects(() => hashPassword('corta'), /al menos 8/);
});

test('verifyPasswordOrDummy fails when the account has no password', async () => {
    assert.equal(await verifyPasswordOrDummy('clave-segura', ''), false);
});
