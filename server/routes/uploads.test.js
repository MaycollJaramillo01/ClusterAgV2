import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';

const tempDir = await mkdtemp(path.join(os.tmpdir(), 'clusterag-uploads-'));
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
    SQLITE_FILENAME: path.join(tempDir, 'uploads.sqlite'),
    SESSION_SECRET: 'uploads-test-secret-32-characters-min',
    SESSION_COOKIE_NAME: 'cluster_session',
    APP_BASE_URL: 'https://app.example.test',
    SMTP_HOST: '',
    SMTP_USER: '',
    SMTP_PASSWORD: '',
    RUN_BOOTSTRAP_ON_START: 'false',
    SEED_SUPER_ADMIN_EMAILS: 'bootstrap@example.test',
    SEED_MANAGEMENT_TEAM_JSON: '[]',
    SEED_EDITOR_TEAM_JSON: '[]',
    R2_ACCOUNT_ID: '',
    R2_ACCESS_KEY_ID: '',
    R2_SECRET_ACCESS_KEY: '',
    R2_BUCKET: ''
});

const [{ createApp }, { db }, { createRecord }, { randomToken, sha256 }, { addHoursToIso, nowIso }] = await Promise.all([
    import('../app.js'),
    import('../db/knex.js'),
    import('../lib/records.js'),
    import('../lib/crypto.js'),
    import('../lib/time.js')
]);

let server;
let baseUrl;
let editorToken;

const request = async (pathname, { token, method = 'GET', body } = {}) => {
    const response = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers: {
            ...(token ? { cookie: `cluster_session=${token}` } : {}),
            ...(body === undefined ? {} : { 'content-type': 'application/json' })
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const payload = await response.json().catch(() => null);
    return { status: response.status, payload };
};

before(async () => {
    const app = await createApp();
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    await createRecord({
        collectionName: 'users',
        recordId: 'editor-uploads',
        payload: {
            name: 'Editor Uploads',
            email: 'editor-uploads@example.test',
            role: 'editor',
            isActive: true
        }
    });
    const token = randomToken(48);
    await db('auth_sessions').insert({
        session_id: sha256(token),
        user_record_id: 'editor-uploads',
        provider: 'test',
        expires_at: addHoursToIso(1),
        last_seen_at: nowIso(),
        created_at: nowIso()
    });
    editorToken = token;
});

after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await db.destroy();
    await rm(tempDir, { recursive: true, force: true });
});

test('upload status requires a session', async () => {
    const anon = await request('/api/uploads/status');
    assert.equal(anon.status, 401);
    const authed = await request('/api/uploads/status', { token: editorToken });
    assert.equal(authed.status, 200);
    assert.equal(authed.payload.r2, false);
    assert.equal(authed.payload.taskMaxBytes, 1_000_000_000);
    assert.equal(authed.payload.maxBytes, 1_000_000_000);
    assert.equal(authed.payload.retentionDays, 0);
});

test('task uploads accept a 1 GB limit and reject files above it', async () => {
    const tooLarge = await request('/api/uploads/sign', {
        token: editorToken,
        method: 'POST',
        body: {
            collectionName: 'editing',
            taskId: 'task-1',
            fileName: 'corte.mp4',
            contentType: 'video/mp4',
            size: 1_000_000_001
        }
    });
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.payload?.error?.code, 'attachment/too-large');

    const withinLimit = await request('/api/uploads/sign', {
        token: editorToken,
        method: 'POST',
        body: {
            collectionName: 'editing',
            taskId: 'task-1',
            fileName: 'corte.mp4',
            contentType: 'video/mp4',
            size: 1_000_000_000
        }
    });
    // The limit check passes; this test task is intentionally absent.
    assert.equal(withinLimit.status, 404);
    assert.equal(withinLimit.payload?.error?.code, 'document/not-found');
});

test('signing an upload without R2 creates an authenticated database upload session', async () => {
    const bytes = Buffer.from('small test attachment');
    await createRecord({
        collectionName: 'editing',
        recordId: 'task-1',
        payload: { title: 'Tarea de edición', status: 'editar', attachments: [] }
    });
    const response = await request('/api/uploads/sign', {
        token: editorToken,
        method: 'POST',
        body: {
            collectionName: 'editing',
            taskId: 'task-1',
            fileName: 'corte.mp4',
            contentType: 'video/mp4',
            size: bytes.length
        }
    });
    assert.equal(response.status, 200);
    assert.equal(response.payload.storage, 'database');
    assert.match(response.payload.uploadUrl, /mode=chunked/);
    assert.ok(response.payload.key.startsWith('tasks/editing/task-1/'));

    const uploadUrl = new URL(response.payload.uploadUrl);
    uploadUrl.searchParams.set('part', '0');
    const uploaded = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
            cookie: `cluster_session=${editorToken}`,
            'content-type': 'application/octet-stream'
        },
        body: bytes
    });
    assert.equal(uploaded.status, 200);
    assert.equal((await uploaded.json()).complete, true);

    const resolved = await request('/api/uploads/url', {
        token: editorToken,
        method: 'POST',
        body: { key: response.payload.key, storage: 'database' }
    });
    assert.equal(resolved.status, 200);
    const downloaded = await fetch(resolved.payload.url, {
        headers: { cookie: `cluster_session=${editorToken}` }
    });
    assert.equal(downloaded.status, 200);
    assert.equal(downloaded.headers.get('accept-ranges'), 'bytes');
    assert.match(downloaded.headers.get('cache-control') || '', /max-age=31536000/);
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);

    const ranged = await fetch(resolved.payload.url, {
        headers: {
            cookie: `cluster_session=${editorToken}`,
            range: 'bytes=0-4'
        }
    });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers.get('content-range'), `bytes 0-4/${bytes.length}`);
    assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), bytes.subarray(0, 5));

    const cached = await fetch(resolved.payload.url, {
        headers: {
            cookie: `cluster_session=${editorToken}`,
            'if-none-match': downloaded.headers.get('etag')
        }
    });
    assert.equal(cached.status, 304);
});

test('task activity records opens and field names for task updates', async () => {
    const opened = await request('/api/activity/open', {
        token: editorToken,
        method: 'POST',
        body: { collectionName: 'editing', taskId: 'task-1' }
    });
    assert.equal(opened.status, 201);

    const updated = await request('/api/collections/editing/task-1', {
        token: editorToken,
        method: 'PATCH',
        body: { data: { title: 'Tarea actualizada' } }
    });
    assert.equal(updated.status, 200);

    const activity = await request('/api/activity?actorId=editor-uploads&limit=10', {
        token: editorToken
    });
    assert.equal(activity.status, 200);
    assert.deepEqual(activity.payload.events.map((event) => event.action), ['updated', 'opened']);
    assert.deepEqual(activity.payload.events[0].fields, ['title']);
    assert.ok(Number.isFinite(Date.parse(activity.payload.events[0].createdAt)));
});

test('chat uploads require membership in the conversation', async () => {
    await createRecord({
        collectionName: 'clients',
        recordId: 'client-chat-upload',
        payload: { name: 'Cliente chat', managerId: '' }
    });
    const body = {
        collectionName: 'client_chats',
        clientId: 'client-chat-upload',
        fileName: 'nota.png',
        contentType: 'image/png',
        size: 4
    };
    const denied = await request('/api/uploads/sign', {
        token: editorToken,
        method: 'POST',
        body
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.payload?.error?.code, 'chat-groups/membership-required');

    await createRecord({
        collectionName: 'chat_group_memberships',
        recordId: 'client-chat-upload',
        payload: {
            clientId: 'client-chat-upload',
            memberIds: ['editor-uploads'],
            updatedAt: nowIso()
        }
    });
    const allowed = await request('/api/uploads/sign', {
        token: editorToken,
        method: 'POST',
        body
    });
    assert.equal(allowed.status, 200);
    assert.ok(String(allowed.payload?.key || '').startsWith('chats/client-chat-upload/'));
});

test('chunked uploads assemble out of order and open ranges are capped for players', async () => {
    const chunkBytes = 3 * 1024 * 1024;
    const bytes = Buffer.alloc(chunkBytes + 2 * 1024 * 1024);
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = index % 251;
    await createRecord({
        collectionName: 'editing',
        recordId: 'task-big',
        payload: { title: 'Video grande', status: 'editar', attachments: [] }
    });
    const signed = await request('/api/uploads/sign', {
        token: editorToken,
        method: 'POST',
        body: { collectionName: 'editing', taskId: 'task-big', fileName: 'largo.mp4', contentType: 'video/mp4', size: bytes.length }
    });
    assert.equal(signed.status, 200);
    const putPart = async (part) => {
        const url = new URL(signed.payload.uploadUrl);
        url.searchParams.set('part', String(part));
        const response = await fetch(url, {
            method: 'PUT',
            headers: { cookie: `cluster_session=${editorToken}`, 'content-type': 'application/octet-stream' },
            body: bytes.subarray(part * chunkBytes, Math.min(bytes.length, (part + 1) * chunkBytes))
        });
        assert.equal(response.status, 200);
        return response.json();
    };
    assert.equal((await putPart(1)).complete, false);
    assert.equal((await putPart(0)).complete, true);

    const blobUrl = `${baseUrl}/api/uploads/blob?key=${encodeURIComponent(signed.payload.key)}`;
    const head = await fetch(blobUrl, { headers: { cookie: `cluster_session=${editorToken}`, range: 'bytes=0-' } });
    assert.equal(head.status, 206);
    const capped = 4 * 1024 * 1024;
    assert.equal(head.headers.get('content-range'), `bytes 0-${capped - 1}/${bytes.length}`);
    assert.deepEqual(Buffer.from(await head.arrayBuffer()), bytes.subarray(0, capped));
    const tail = await fetch(blobUrl, { headers: { cookie: `cluster_session=${editorToken}`, range: `bytes=${capped}-` } });
    assert.deepEqual(Buffer.from(await tail.arrayBuffer()), bytes.subarray(capped));
});

test('forwarding copies a stored file into the target chat', async () => {
    const bytes = Buffer.from('video reenviado');
    await createRecord({
        collectionName: 'clients',
        recordId: 'client-forward-target',
        payload: { name: 'Destino', managerId: '' }
    });
    await createRecord({
        collectionName: 'chat_group_memberships',
        recordId: 'client-forward-target',
        payload: { clientId: 'client-forward-target', memberIds: ['editor-uploads'], updatedAt: nowIso() }
    });
    const signed = await request('/api/uploads/sign', {
        token: editorToken,
        method: 'POST',
        body: { collectionName: 'client_chats', clientId: 'client-chat-upload', fileName: 'clip.mp4', contentType: 'video/mp4', size: bytes.length }
    });
    assert.equal(signed.status, 200);
    const url = new URL(signed.payload.uploadUrl);
    url.searchParams.set('part', '0');
    await fetch(url, {
        method: 'PUT',
        headers: { cookie: `cluster_session=${editorToken}`, 'content-type': 'application/octet-stream' },
        body: bytes
    });

    const copy = await request('/api/uploads/copy', {
        token: editorToken,
        method: 'POST',
        body: { key: signed.payload.key, storage: 'database', clientId: 'client-forward-target' }
    });
    assert.equal(copy.status, 200);
    assert.ok(copy.payload.key.startsWith('chats/client-forward-target/'));
    const blob = await fetch(`${baseUrl}/api/uploads/blob?key=${encodeURIComponent(copy.payload.key)}`, {
        headers: { cookie: `cluster_session=${editorToken}` }
    });
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), bytes);

    const denied = await request('/api/uploads/copy', {
        token: editorToken,
        method: 'POST',
        body: { key: signed.payload.key, storage: 'database', clientId: 'client-not-member' }
    });
    assert.notEqual(denied.status, 200);
});

test('collection lists page with offset and report hasMore', async () => {
    const all = await request('/api/collections/editing', { token: editorToken });
    assert.equal(all.status, 200);
    assert.ok(all.payload.records.length >= 2);
    const ids = [];
    for (let offset = 0; ; offset += 1) {
        const page = await request(`/api/collections/editing?limit=1&offset=${offset}`, { token: editorToken });
        ids.push(...page.payload.records.map((record) => record.id));
        if (!page.payload.hasMore) break;
    }
    assert.deepEqual(ids, all.payload.records.map((record) => record.id));
    const capped = await request('/api/collections/audit_logs?limit=2000', { token: editorToken });
    assert.equal(capped.payload?.hasMore ?? false, false);
});
