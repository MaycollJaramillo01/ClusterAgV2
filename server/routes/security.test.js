import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';

const tempDir = await mkdtemp(path.join(os.tmpdir(), 'clusterag-security-'));
const emptyEnv = path.join(tempDir, 'empty.env');
await writeFile(emptyEnv, '');

Object.assign(process.env, {
    NODE_ENV: 'test',
    DOTENV_CONFIG_PATH: emptyEnv,
    DATABASE_CLIENT: 'sqlite3',
    DATABASE_URL: '',
    POSTGRES_URL: '',
    POSTGRES_PRISMA_URL: '',
    POSTGRES_URL_NON_POOLING: '',
    DATABASE_URL_UNPOOLED: '',
    SQLITE_FILENAME: path.join(tempDir, 'audit.sqlite'),
    SESSION_SECRET: 'security-test-secret',
    SESSION_COOKIE_NAME: 'cluster_session',
    APP_BASE_URL: 'https://app.example.test',
    SMTP_HOST: '',
    SMTP_USER: '',
    SMTP_PASSWORD: '',
    SEED_SUPER_ADMIN_EMAILS: 'bootstrap@example.test',
    SEED_MANAGEMENT_TEAM_JSON: '[]',
    SEED_EDITOR_TEAM_JSON: '[]'
});

const [{ createApp }, { db }, { createRecord, getRecord, upsertRecord }, { randomToken, sha256, signPayload }, { addHoursToIso, nowIso }, { resolveSafeWebRedirect }, { ensureAuthUserRecord }] = await Promise.all([
    import('../app.js'),
    import('../db/knex.js'),
    import('../lib/records.js'),
    import('../lib/crypto.js'),
    import('../lib/time.js'),
    import('./auth.js'),
    import('../lib/users.js')
]);

let server;
let baseUrl;
let viewerToken;
let operationsToken;
let managerToken;
let editorToken;
let superAdminToken;
let supervisorToken;

const createToken = async (userId) => {
    const token = randomToken(48);
    const stamp = nowIso();
    await db('auth_sessions').insert({
        session_id: sha256(token),
        user_record_id: userId,
        provider: 'test',
        expires_at: addHoursToIso(1),
        last_seen_at: stamp,
        created_at: stamp
    });
    return token;
};

const request = async (pathname, { token, bearer, method = 'GET', body, origin } = {}) => {
    const response = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers: {
            ...(token ? { cookie: `cluster_session=${token}` } : {}),
            ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
            ...(origin ? { origin } : {}),
            ...(body === undefined ? {} : { 'content-type': 'application/json' })
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const payload = await response.json().catch(() => null);
    return { status: response.status, payload, headers: response.headers };
};

before(async () => {
    const app = await createApp();
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    await createRecord({
        collectionName: 'users',
        recordId: 'viewer',
        payload: {
            name: 'Viewer Test',
            email: 'viewer@example.test',
            role: 'viewer',
            isActive: true
        }
    });
    await createRecord({
        collectionName: 'users',
        recordId: 'operations',
        payload: {
            name: 'Operations Test',
            email: 'operations@example.test',
            role: 'operations',
            isActive: true
        }
    });
    await createRecord({
        collectionName: 'users',
        recordId: 'supervisor',
        payload: {
            name: 'Supervisor Test',
            email: 'supervisor@example.test',
            role: 'supervisor',
            isActive: true
        }
    });
    await createRecord({
        collectionName: 'users',
        recordId: 'manager',
        payload: {
            name: 'Manager Test',
            email: 'manager@example.test',
            role: 'manager',
            isActive: true
        }
    });
    await createRecord({
        collectionName: 'users',
        recordId: 'super-admin',
        payload: {
            name: 'Super Admin Test',
            email: 'super@example.test',
            role: 'super_admin',
            isActive: true
        }
    });
    await createRecord({
        collectionName: 'users',
        recordId: 'editor',
        payload: {
            name: 'Editor Test',
            email: 'editor@example.test',
            role: 'editor',
            isActive: true
        }
    });
    await createRecord({
        collectionName: 'clients',
        recordId: 'client-1',
        payload: { name: 'Cliente de prueba' }
    });
    await createRecord({
        collectionName: 'events',
        recordId: 'event-production-1',
        payload: {
            title: 'Produccion de prueba',
            type: 'production',
            date: '2026-08-06',
            status: 'programado'
        }
    });
    await createRecord({
        collectionName: 'client_chats',
        recordId: 'message-1',
        payload: {
            clientId: 'client-1',
            text: 'Mensaje historico',
            authorId: 'viewer',
            authorEmail: 'viewer@example.test',
            authorName: 'Viewer Test'
        }
    });

    viewerToken = await createToken('viewer');
    operationsToken = await createToken('operations');
    supervisorToken = await createToken('supervisor');
    managerToken = await createToken('manager');
    editorToken = await createToken('editor');
    superAdminToken = await createToken('super-admin');
});

after(async () => {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await db.destroy();
    await rm(tempDir, { recursive: true, force: true });
});

test('business collections require an authenticated session', async () => {
    assert.equal((await request('/api/collections/clients')).status, 401);
    assert.equal((await request('/api/collections/clients', { token: viewerToken })).status, 403);
    assert.equal((await request('/api/collections/clients', { token: managerToken })).status, 200);
});

test('supervisor manages client plans, weighted tasks and report settings', async () => {
    const plan = await request('/api/collections/client_plans', {
        token: supervisorToken,
        method: 'POST',
        body: {
            id: 'supervisor-basic-plan',
            data: {
                name: 'Plan Básico',
                monthlyQuota: { videos: 10, publications: 5, advertising: 2 }
            }
        }
    });
    assert.equal(plan.status, 201);
    assert.equal((await request('/api/collections/client_plans', { token: managerToken })).status, 200);
    assert.equal((await request('/api/collections/client_plans', { token: viewerToken })).status, 403);

    const client = await request('/api/collections/clients', {
        token: supervisorToken,
        method: 'POST',
        body: {
            id: 'supervisor-plan-client',
            data: {
                name: 'Plan Cliente',
                planId: 'supervisor-basic-plan',
                planName: 'No debe reemplazar el nombre del plan',
                monthlyQuota: { videos: 1, publications: 1, advertising: 1 }
            }
        }
    });
    assert.equal(client.status, 201);
    assert.equal(client.payload.record.planId, 'supervisor-basic-plan');
    assert.equal(client.payload.record.planName, 'Plan Básico');
    assert.deepEqual(client.payload.record.monthlyQuota, {
        videos: 10,
        publications: 5,
        advertising: 2
    });

    const missingPlan = await request('/api/collections/clients', {
        token: supervisorToken,
        method: 'POST',
        body: {
            id: 'supervisor-missing-plan-client',
            data: { name: 'Cliente sin plan válido', planId: 'missing-plan' }
        }
    });
    assert.equal(missingPlan.status, 400);
    assert.equal(missingPlan.payload?.error?.code, 'document/invalid-reference');

    const task = await request('/api/collections/editing', {
        token: supervisorToken,
        method: 'POST',
        body: {
            id: 'supervisor-weighted-task',
            data: {
                title: 'Pauta de prueba',
                clientId: 'supervisor-plan-client',
                contextId: 'editor',
                accountId: 'manager',
                quotaCategory: 'advertising',
                quotaPercent: 30,
                status: 'editar'
            }
        }
    });
    assert.equal(task.status, 201);
    assert.equal(task.payload.record.quotaCategory, 'advertising');
    assert.equal(task.payload.record.quotaPercent, 30);

    const invalidQuota = await request('/api/collections/clients', {
        token: supervisorToken,
        method: 'POST',
        body: {
            id: 'supervisor-invalid-client',
            data: { name: 'Cuota inválida', monthlyQuota: { videos: -1 } }
        }
    });
    assert.equal(invalidQuota.status, 400);
    assert.equal(invalidQuota.payload?.error?.code, 'client/invalid-quota');

    const invalidPlan = await request('/api/collections/client_plans', {
        token: supervisorToken,
        method: 'POST',
        body: {
            id: 'supervisor-invalid-plan',
            data: { name: 'Plan inválido', monthlyQuota: { videos: -1 } }
        }
    });
    assert.equal(invalidPlan.status, 400);
    assert.equal(invalidPlan.payload?.error?.code, 'client-plan/invalid-quota');

    const invalidWeight = await request('/api/collections/editing', {
        token: supervisorToken,
        method: 'POST',
        body: {
            id: 'supervisor-invalid-task',
            data: { title: 'Peso inválido', quotaPercent: 120 }
        }
    });
    assert.equal(invalidWeight.status, 400);
    assert.equal(invalidWeight.payload?.error?.code, 'task/invalid-quota-percent');

    const settings = await request('/api/collections/supervision_settings/global', {
        token: supervisorToken,
        method: 'PUT',
        body: { data: { frequency: 'monthly', recipients: ['report@example.test'] } }
    });
    assert.equal(settings.status, 200);
    assert.equal(settings.payload.record.frequency, 'monthly');
    assert.deepEqual(settings.payload.record.recipients, ['report@example.test']);
    assert.equal((await request('/api/collections/supervision_settings', { token: viewerToken })).status, 403);
});

test('unsafe cross-origin requests are rejected and security headers are present', async () => {
    const rejected = await request('/api/collections/events', {
        token: operationsToken,
        method: 'POST',
        origin: 'https://evil.example.test',
        body: { data: { title: 'No debe crearse', date: '2026-08-10' } }
    });
    assert.equal(rejected.status, 403);
    assert.equal(rejected.payload?.error?.code, 'security/origin-denied');

    const safe = await request('/api/collections/events', { token: operationsToken });
    assert.equal(safe.status, 200);
    const contentSecurityPolicy = safe.headers.get('content-security-policy') || '';
    assert.match(contentSecurityPolicy, /default-src 'self'/);
    assert.match(contentSecurityPolicy, /script-src 'self' https:\/\/8x8\.vc/);
    assert.equal(safe.headers.get('x-content-type-options'), 'nosniff');

    const popup = await request('/api/auth/google/start?popup=1');
    assert.equal(popup.status, 200);
    assert.match(popup.headers.get('content-security-policy') || '', /script-src 'nonce-[A-Za-z0-9_-]+'/);
});

test('authentication is invitation-only and inactive sessions are rejected', async () => {
    await assert.rejects(
        () => ensureAuthUserRecord({
            email: 'unknown@example.test',
            name: 'Unknown',
            provider: 'google',
            authUid: 'unknown-provider-id',
            verified: true
        }),
        (error) => error?.code === 'auth/invitation-required'
    );

    await upsertRecord({
        collectionName: 'users',
        recordId: 'viewer',
        payload: { isActive: false }
    });
    const inactive = await request('/api/collections/users', { token: viewerToken });
    assert.equal(inactive.status, 401);
    assert.equal(inactive.payload?.error?.code, 'auth/session-required');
    await upsertRecord({
        collectionName: 'users',
        recordId: 'viewer',
        payload: { isActive: true }
    });
    viewerToken = await createToken('viewer');
});

test('native login tokens are single-use and reusable refresh tokens are rejected', async () => {
    const state = 'native-security-state';
    const nativeToken = signPayload({
        typ: 'native_google',
        state,
        email: 'viewer@example.test',
        name: 'Viewer Test',
        provider: 'google.com',
        authUid: 'viewer-native',
        exp: addHoursToIso(1)
    }, 'security-test-secret');
    await db('auth_oauth_states').insert({
        state,
        popup: false,
        redirect_after: 'clusteragency://auth/google',
        result_token: nativeToken,
        expires_at: addHoursToIso(1),
        created_at: nowIso()
    });

    const exchanged = await request('/api/auth/token/exchange', {
        method: 'POST',
        body: { token: nativeToken }
    });
    assert.equal(exchanged.status, 200);
    assert.equal(typeof exchanged.payload?.sessionToken, 'string');
    assert.ok(exchanged.payload.sessionToken.length > 20);
    assert.equal((await request('/api/auth/session', {
        bearer: exchanged.payload.sessionToken
    })).payload?.user?.email, 'viewer@example.test');
    assert.equal((await request('/api/auth/token/exchange', {
        method: 'POST',
        body: { token: nativeToken }
    })).status, 400);

    const refreshToken = signPayload({
        typ: 'refresh',
        email: 'viewer@example.test',
        exp: addHoursToIso(1)
    }, 'security-test-secret');
    assert.equal((await request('/api/auth/token/exchange', {
        method: 'POST',
        body: { token: refreshToken }
    })).status, 400);
});

test('audit logs are immutable and sensitive collections reject batches', async () => {
    const auditCreate = await request('/api/collections/audit_logs', {
        token: superAdminToken,
        method: 'POST',
        body: { data: { action: 'forged' } }
    });
    assert.equal(auditCreate.status, 403);
    assert.equal(auditCreate.payload?.error?.code, 'audit/immutable');

    const userBatch = await request('/api/collections/_batch', {
        token: superAdminToken,
        method: 'POST',
        body: {
            ops: [{
                collectionName: 'users',
                action: 'create',
                recordId: 'forged-admin',
                data: { email: 'forged@example.test', role: 'super_admin' }
            }]
        }
    });
    assert.equal(userBatch.status, 403);
    assert.equal(userBatch.payload?.error?.code, 'batch/collection-denied');
});

test('chat authorship and private metadata ownership are server-enforced', async () => {
    await createRecord({
        collectionName: 'clients',
        recordId: 'client-authorship',
        payload: { name: 'Cliente autoria' }
    });
    await createRecord({
        collectionName: 'client_chats',
        recordId: 'authorship-membership',
        payload: {
            clientId: 'client-authorship',
            text: 'Mensaje inicial',
            authorId: 'manager',
            authorEmail: 'manager@example.test',
            authorName: 'Manager Test'
        }
    });

    const created = await request('/api/collections/client_chats', {
        token: managerToken,
        method: 'POST',
        body: {
            data: {
                clientId: 'client-authorship',
                text: 'Mensaje autentico',
                authorId: 'super-admin',
                authorEmail: 'super@example.test',
                authorName: 'Suplantado'
            }
        }
    });
    assert.equal(created.status, 201);
    assert.equal(created.payload?.record?.authorId, 'manager');
    assert.equal(created.payload?.record?.authorEmail, 'manager@example.test');
    assert.equal(created.payload?.record?.authorName, 'Manager Test');

    const forgedMention = await request('/api/collections/client_chats', {
        token: managerToken,
        method: 'POST',
        body: {
            data: {
                clientId: 'client-authorship',
                text: 'Mencion no autorizada',
                mentionedIds: ['super-admin']
            }
        }
    });
    assert.equal(forgedMention.status, 403);
    assert.equal(forgedMention.payload?.error?.code, 'chat/mention-not-allowed');

    const unsafeAttachment = await request('/api/collections/client_chats', {
        token: managerToken,
        method: 'POST',
        body: {
            data: {
                clientId: 'client-authorship',
                attachments: [{
                    name: 'pagina.html',
                    type: 'text/html',
                    data: 'data:text/html;base64,PGgxPk5vPC9oMT4='
                }]
            }
        }
    });
    assert.equal(unsafeAttachment.status, 400);
    assert.equal(unsafeAttachment.payload?.error?.code, 'attachment/type-denied');

    const lastReadAt = nowIso();
    const firstRead = await request('/api/collections/chat_reads/manager__client-authorship', {
        token: managerToken,
        method: 'PUT',
        body: { data: { clientId: 'client-authorship', userId: 'manager', lastReadAt } }
    });
    assert.equal(firstRead.status, 200);
    assert.equal(firstRead.payload?.record?.lastReadAt, lastReadAt);

    await createRecord({
        collectionName: 'chat_reads',
        recordId: 'private-read',
        payload: {
            clientId: 'client-authorship',
            userId: 'viewer',
            lastReadAt: nowIso()
        }
    });
    const ownership = await request('/api/collections/chat_reads/private-read', {
        token: managerToken,
        method: 'PATCH',
        body: { data: { lastReadAt: nowIso() } }
    });
    assert.equal(ownership.status, 403);
    assert.equal(ownership.payload?.error?.code, 'auth/resource-owner-required');
});

test('referenced records cannot be deleted directly or through a batch', async () => {
    const direct = await request('/api/collections/clients/client-1', {
        token: operationsToken,
        method: 'DELETE'
    });
    assert.equal(direct.status, 409);
    assert.equal(direct.payload?.error?.code, 'document/must-deactivate');

    const batched = await request('/api/collections/_batch', {
        token: operationsToken,
        method: 'POST',
        body: {
            ops: [{
                collectionName: 'clients',
                action: 'delete',
                recordId: 'client-1'
            }]
        }
    });
    assert.equal(batched.status, 409);
    assert.equal(batched.payload?.error?.code, 'document/must-deactivate');
    assert.ok(await getRecord({ collectionName: 'clients', recordId: 'client-1' }));
});

test('inactive clients can be deleted even with chat history', async () => {
    await upsertRecord({
        collectionName: 'clients',
        recordId: 'client-1',
        payload: { name: 'Cliente de prueba', status: 'Inactivo' }
    });
    const deleted = await request('/api/collections/clients/client-1', {
        token: operationsToken,
        method: 'DELETE'
    });
    assert.equal(deleted.status, 200);
    assert.equal(await getRecord({ collectionName: 'clients', recordId: 'client-1' }), null);
    await createRecord({
        collectionName: 'clients',
        recordId: 'client-1',
        payload: { name: 'Cliente de prueba' }
    });
});

test('inactive users can be deleted after deactivation', async () => {
    await createRecord({
        collectionName: 'users',
        recordId: 'inactive-user',
        payload: {
            name: 'Ex integrante',
            email: 'ex@example.test',
            role: 'viewer',
            isActive: false
        }
    });
    const activeBlocked = await request('/api/collections/users/viewer', {
        token: operationsToken,
        method: 'DELETE'
    });
    assert.equal(activeBlocked.status, 409);
    assert.equal(activeBlocked.payload?.error?.code, 'document/must-deactivate');

    const deleted = await request('/api/collections/users/inactive-user', {
        token: operationsToken,
        method: 'DELETE'
    });
    assert.equal(deleted.status, 200);
    assert.equal(await getRecord({ collectionName: 'users', recordId: 'inactive-user' }), null);
});

test('quien puede crear eventos tambien puede moverlos en Produccion', async () => {
    // Las tarjetas de Produccion/Podcast son eventos: crear sin poder actualizar
    // dejaba al equipo con tarjetas inmovibles.
    for (const token of [editorToken, managerToken, operationsToken]) {
        assert.equal((await request('/api/collections/events', {
            token,
            method: 'POST',
            body: { data: { title: 'Rodaje', type: 'production', date: '2026-08-06', status: 'programado' } }
        })).status, 201);
        assert.equal((await request('/api/collections/events/event-production-1', {
            token,
            method: 'PATCH',
            body: { data: { status: 'publicado' } }
        })).status, 200);
    }

    // El viewer sigue solo mirando: no crea ni mueve eventos.
    assert.equal((await request('/api/collections/events', {
        token: viewerToken,
        method: 'POST',
        body: { data: { title: 'Rodaje', type: 'production', date: '2026-08-06' } }
    })).status, 403);
    assert.equal((await request('/api/collections/events/event-production-1', {
        token: viewerToken,
        method: 'PATCH',
        body: { data: { status: 'publicado' } }
    })).status, 403);
});

test('users collection is readable but scoped to the caller without view_users', async () => {
    const own = await request('/api/collections/users', { token: managerToken });
    assert.equal(own.status, 200);
    assert.deepEqual(own.payload.records.map((record) => record.id), ['manager']);
    assert.equal(own.payload.records[0].role, 'manager');

    const all = await request('/api/collections/users', { token: operationsToken });
    assert.equal(all.status, 200);
    assert.ok(all.payload.records.length > 1);

    assert.equal((await request('/api/collections/users/manager', { token: managerToken })).status, 200);
    assert.equal((await request('/api/collections/users/viewer', { token: managerToken })).status, 403);
    assert.equal((await request('/api/collections/users')).status, 401);
});

test('POST cannot overwrite an existing record through a conflicting id', async () => {
    await createRecord({
        collectionName: 'management_tasks',
        recordId: 'protected-task',
        payload: {
            title: 'Original',
            date: '2026-07-27',
            time: '17:00',
            contextId: 'viewer'
        }
    });

    const response = await request('/api/collections/management_tasks', {
        token: operationsToken,
        method: 'POST',
        body: {
            id: 'protected-task',
            data: {
                title: 'Sobrescrita',
                date: '2026-07-27',
                time: '17:00',
                contextId: 'viewer'
            }
        }
    });

    assert.equal(response.status, 409);
    assert.equal((await getRecord({
        collectionName: 'management_tasks',
        recordId: 'protected-task'
    })).title, 'Original');
});

test('management tasks reject an empty title', async () => {
    const response = await request('/api/collections/management_tasks', {
        token: operationsToken,
        method: 'POST',
        body: {
            data: {
                title: '   ',
                date: '2026-07-27',
                time: '17:00',
                contextId: 'viewer'
            }
        }
    });
    assert.equal(response.status, 400);
    assert.equal(response.payload?.error?.code, 'management_tasks/title-required');
});

test('task creation defaults missing due time to 17:00 Honduras and preserves explicit time', async () => {
    for (const [collectionName, id, data] of [
        ['account_tasks', 'account-default-time', { title: 'Account con fecha', date: '2026-11-03' }],
        ['editing', 'editing-default-time', { title: 'Edición con fecha', date: '2026-11-03' }],
        ['management_tasks', 'management-default-time', {
            title: 'Gestión con fecha', date: '2026-11-03', contextId: 'viewer', notificationsEnabled: false
        }]
    ]) {
        const response = await request(`/api/collections/${collectionName}`, {
            token: operationsToken,
            method: 'POST',
            body: { id, data }
        });
        assert.equal(response.status, 201, `${collectionName}: ${JSON.stringify(response.payload)}`);
        assert.equal(response.payload.record.time, '17:00');
    }

    const explicit = await request('/api/collections/account_tasks', {
        token: operationsToken,
        method: 'POST',
        body: { id: 'account-explicit-time', data: { title: 'Hora específica', date: '2026-11-03', time: '14:30' } }
    });
    assert.equal(explicit.status, 201);
    assert.equal(explicit.payload.record.time, '14:30');
});

test('chat members of every chat role can add participants without removing others', async () => {
    await createRecord({
        collectionName: 'users',
        recordId: 'management-member',
        payload: { name: 'Gestion', email: 'gestion@example.test', role: 'management', isActive: true }
    });
    const managementToken = await createToken('management-member');
    await createRecord({
        collectionName: 'clients',
        recordId: 'client-members',
        payload: { name: 'Grupo con todos los roles' }
    });
    const memberIds = ['editor', 'operations', 'management-member'];
    await createRecord({
        collectionName: 'chat_group_memberships',
        recordId: 'client-members',
        payload: { clientId: 'client-members', memberIds, managed: true }
    });

    assert.equal((await request('/api/chat-groups/client-members/members', {
        method: 'PUT', body: { memberIds }
    })).status, 401);
    // No se permite que una persona se una agregandose a la lista.
    const outside = await request('/api/chat-groups/client-1/members', {
        token: editorToken, method: 'PUT', body: { memberIds: ['viewer', 'editor'] }
    });
    assert.equal(outside.status, 403);
    assert.equal(outside.payload?.error?.code, 'chat-groups/membership-required');

    for (const [token, newMemberId] of [
        [editorToken, 'manager'],
        [operationsToken, 'super-admin'],
        [managementToken, 'viewer']
    ]) {
        memberIds.push(newMemberId);
        const added = await request('/api/chat-groups/client-members/members', {
            token, method: 'PUT', body: { memberIds }
        });
        assert.equal(added.status, 200);
        assert.deepEqual(added.payload?.group?.memberIds, memberIds);
        const removed = await request('/api/chat-groups/client-members/members', {
            token, method: 'PUT', body: { memberIds: memberIds.filter((id) => id !== 'editor') }
        });
        assert.equal(removed.status, 403);
        assert.equal(removed.payload?.error?.code, 'chat-groups/remove-forbidden');
    }
    assert.equal((await request('/api/chat-groups/client-members/members', {
        token: editorToken, method: 'PUT', body: { memberIds: [...memberIds, 'unknown-user'] }
    })).status, 400);
    assert.equal((await request('/api/chat-groups/client-members/members', {
        token: editorToken, method: 'PUT', body: {}
    })).status, 400);
    assert.deepEqual((await getRecord({
        collectionName: 'chat_group_memberships', recordId: 'client-members'
    })).memberIds, memberIds);

    // Los grupos internos comparten el selector y ya admiten cambios por estos roles.
    await createRecord({
        collectionName: 'team_groups',
        recordId: 'team-members',
        payload: { name: 'Equipo', memberIds: ['editor', 'operations', 'management-member'] }
    });
    const teamIds = ['editor', 'operations', 'management-member'];
    for (const [token, newMemberId] of [
        [editorToken, 'manager'], [operationsToken, 'super-admin'], [managementToken, 'viewer']
    ]) {
        teamIds.push(newMemberId);
        assert.equal((await request('/api/collections/team_groups/team-members', {
            token, method: 'PATCH', body: { data: { memberIds: teamIds } }
        })).status, 200);
    }
    assert.deepEqual((await getRecord({
        collectionName: 'team_groups', recordId: 'team-members'
    })).memberIds, teamIds);
});

test('chat groups derive members and enforce manager and superadmin rules', async () => {
    const initial = await request('/api/chat-groups', { token: managerToken });
    assert.equal(initial.status, 200);
    assert.deepEqual(
        initial.payload?.groups?.find((group) => group.clientId === 'client-1')?.memberIds,
        ['viewer']
    );

    assert.equal((await request('/api/chat-groups/client-1/members', {
        token: viewerToken,
        method: 'PUT',
        body: { memberIds: ['viewer'] }
    })).status, 403);

    assert.equal((await request('/api/chat-groups/client-1/members', {
        token: managerToken,
        method: 'PUT',
        body: { memberIds: ['viewer', 'manager'] }
    })).status, 200);

    const managerLeaves = await request('/api/chat-groups/client-1/members', {
        token: managerToken,
        method: 'PUT',
        body: { memberIds: ['viewer'] }
    });
    assert.equal(managerLeaves.status, 403);
    assert.equal(managerLeaves.payload?.error?.code, 'chat-groups/manager-cannot-leave');

    assert.equal((await request('/api/chat-groups/client-1/members', {
        token: superAdminToken,
        method: 'PUT',
        body: { memberIds: ['viewer', 'manager', 'super-admin'] }
    })).status, 200);
    assert.equal((await request('/api/chat-groups/client-1/members', {
        token: superAdminToken,
        method: 'PUT',
        body: { memberIds: ['viewer', 'manager'] }
    })).status, 200);

    assert.equal((await request('/api/chat-groups/client-1/members', {
        token: managerToken,
        method: 'PUT',
        body: { memberIds: ['manager'] }
    })).status, 200);
    assert.equal(
        (await request('/api/collections/client_chats', { token: viewerToken })).status,
        403
    );
    const removedMemberSend = await request('/api/collections/client_chats', {
        token: viewerToken,
        method: 'POST',
        body: { data: { clientId: 'client-1', text: 'No permitido' } }
    });
    assert.equal(removedMemberSend.status, 403);
    assert.equal(removedMemberSend.payload?.error?.code, 'auth/insufficient-permission');

    const archivedAdminSend = await request('/api/collections/client_chats', {
        token: superAdminToken,
        method: 'POST',
        body: { data: { clientId: 'client-1', text: 'Tampoco permitido' } }
    });
    assert.equal(archivedAdminSend.status, 403);
    assert.equal((await request('/api/collections/client_chats', {
        token: managerToken,
        method: 'POST',
        body: { data: { clientId: 'client-1', text: 'Mensaje del integrante' } }
    })).status, 201);
});

test('kanban task moves persist column and vertical order for the shared board', async () => {
    const tasks = [
        { id: 'kanban-a', status: 'por_disenar', boardOrder: 10 },
        { id: 'kanban-b', status: 'por_disenar', boardOrder: 20 },
        { id: 'kanban-c', status: 'aprobacion_interna', boardOrder: 10 }
    ];
    for (const task of tasks) {
        await createRecord({
            collectionName: 'account_tasks',
            recordId: task.id,
            payload: { title: task.id, date: '2026-11-02', ...task }
        });
    }

    const vertical = await request('/api/collections/_kanban/move', {
        token: managerToken,
        method: 'POST',
        body: {
            collectionName: 'account_tasks',
            taskId: 'kanban-b',
            targetStatus: 'por_disenar',
            beforeId: 'kanban-a'
        }
    });
    assert.equal(vertical.status, 200);
    assert.equal((await getRecord({ collectionName: 'account_tasks', recordId: 'kanban-b' })).boardOrder, 10);
    assert.equal((await getRecord({ collectionName: 'account_tasks', recordId: 'kanban-a' })).boardOrder, 20);

    const horizontal = await request('/api/collections/_kanban/move', {
        token: managerToken,
        method: 'POST',
        body: {
            collectionName: 'account_tasks',
            taskId: 'kanban-b',
            targetStatus: 'publicado',
            statusPatch: {
                publishedAt: '2000-01-01T00:00:00.000Z',
                completedAt: '2000-01-01T00:00:00.000Z'
            }
        }
    });
    assert.equal(horizontal.status, 200);
    const moved = await getRecord({ collectionName: 'account_tasks', recordId: 'kanban-b' });
    assert.equal(moved.status, 'publicado');
    assert.equal(moved.boardOrder, 10);
    assert.notEqual(moved.publishedAt, '2000-01-01T00:00:00.000Z');
    assert.notEqual(moved.completedAt, '2000-01-01T00:00:00.000Z');
    assert.equal(typeof moved.publishedAt, 'string');
    assert.ok(moved.publishedAt);

    const forbidden = await request('/api/collections/_kanban/move', {
        token: viewerToken,
        method: 'POST',
        body: {
            collectionName: 'account_tasks',
            taskId: 'kanban-a',
            targetStatus: 'publicado'
        }
    });
    assert.equal(forbidden.status, 403);
});

test('notifications require a session and a known active recipient', async () => {
    assert.equal((await request('/api/notifications/send', {
        method: 'POST',
        body: {}
    })).status, 401);

    assert.equal((await request('/api/notifications/send', {
        token: viewerToken,
        method: 'POST',
        body: { to: 'outside@example.test', type: 'mention' }
    })).status, 400);

    await createRecord({
        collectionName: 'management_tasks',
        recordId: 'notification-task',
        payload: {
            title: 'Prueba',
            comments: [{
                authorId: 'manager',
                mentionedIds: ['operations'],
                text: 'Mensaje'
            }]
        }
    });

    assert.equal((await request('/api/notifications/send', {
        token: managerToken,
        method: 'POST',
        body: {
            to: 'operations@example.test',
            type: 'mention',
            taskTitle: 'Prueba',
            taskType: 'managementTask',
            taskId: 'notification-task',
            comment: 'Mensaje'
        }
    })).status, 200);
});

test('editor performance report is protected and database portable', async () => {
    assert.equal((await request('/api/reports/rendimiento-editores')).status, 401);
    assert.equal((await request('/api/reports/rendimiento-diario.pdf')).status, 401);
    assert.equal((await request('/api/reports/rendimiento-semanal.pdf')).status, 401);
    assert.equal((await request('/api/reports/rendimiento-editores', { token: viewerToken })).status, 403);

    await createRecord({
        collectionName: 'users',
        recordId: 'developer-without-session',
        payload: {
            name: 'Leandro Matias',
            email: 'leandro@example.test',
            role: 'super_admin',
            isActive: true,
            lastDisconnectedAt: '2026-08-07T15:30:00.000Z',
            lastSeenAt: '2026-08-07T15:30:00.000Z'
        }
    });

    const response = await request('/api/reports/rendimiento-editores', { token: operationsToken });
    assert.equal(response.status, 200);
    assert.equal(response.payload?.success, true);
    assert.ok(response.payload?.data?.some((item) => item.email === 'viewer@example.test'));
    assert.ok(response.payload?.data?.some((item) => (
        item.nombre === 'Leandro Matias'
        && item.ultima_desconexion === '2026-08-07T15:30:00.000Z'
    )));
});

test('presence records disconnection time without requiring a new Google login', async () => {
    const response = await request('/api/auth/presence/disconnect', {
        token: viewerToken,
        method: 'POST'
    });
    assert.equal(response.status, 204);

    const viewer = await getRecord({ collectionName: 'users', recordId: 'viewer' });
    assert.ok(Number.isFinite(Date.parse(viewer.lastDisconnectedAt)));
    assert.equal(viewer.lastSeenAt, viewer.lastDisconnectedAt);

    const sessionResponse = await request('/api/auth/session', { token: viewerToken });
    assert.equal(sessionResponse.status, 200);
    assert.equal(sessionResponse.payload?.user?.email, 'viewer@example.test');
});

test('OAuth web redirects stay on the application origin', () => {
    const req = {
        protocol: 'https',
        get: (name) => (name === 'host' ? 'app.example.test' : '')
    };
    assert.equal(resolveSafeWebRedirect(req, '/sala?tab=gestion'), '/sala?tab=gestion');
    assert.equal(resolveSafeWebRedirect(req, 'https://app.example.test/reportes#hoy'), '/reportes#hoy');
    assert.equal(resolveSafeWebRedirect(req, 'https://evil.example/phishing'), '/');
    assert.equal(resolveSafeWebRedirect(req, '//evil.example/phishing'), '/');
});
