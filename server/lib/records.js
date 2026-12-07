import { db } from '../db/knex.js';
import { createRecordId } from './crypto.js';
import { createHttpError } from './http.js';
import { nowIso } from './time.js';
import { normalizeEmail } from './text.js';
import { isDeepStrictEqual } from 'node:util';
import { CLOSED_STATUS_BY_COLLECTION, TASK_WINDOW_COLLECTIONS } from './task-window.js';

const TASK_COLLECTIONS = TASK_WINDOW_COLLECTIONS;
// Colecciones cuyos adjuntos (base64) se recortan en los listados para no
// transferir MB en cada polling; el detalle completo se pide via getRecord.
const ATTACHMENT_COLLECTIONS = new Set([...TASK_COLLECTIONS, 'client_chats']);

const stripUndefined = (value) => JSON.parse(JSON.stringify(value));

const isDuplicateRecordError = (error) => (
    error?.code === '23505'
    || error?.code === 'SQLITE_CONSTRAINT'
    || error?.code === 'SQLITE_CONSTRAINT_UNIQUE'
    || error?.code === 'ER_DUP_ENTRY'
    || error?.errno === 1062
);

// Los adjuntos guardan el archivo como base64 en `data` (hasta 8MB c/u). Si se
// devuelven completos en cada listado, el polling (cada 2 min, por pestaña)
// vuelve a transferir esos MB una y otra vez sin que nadie los este viendo.
// El listado solo manda metadata; el detalle completo se pide bajo demanda
// via getRecord (GET /api/collections/:collectionName/:recordId).
const stripAttachmentData = (record) => {
    if (!Array.isArray(record?.attachments) || record.attachments.length === 0) return record;
    return {
        ...record,
        attachments: record.attachments.map(({ data, ...meta }) => ({
            ...meta,
            hasData: Boolean(data)
        }))
    };
};

const parsePayload = (row = {}) => {
    try {
        return JSON.parse(row.payload_json || '{}');
    } catch {
        return {};
    }
};

const buildRecord = (row = {}) => ({
    id: row.record_id,
    ...parsePayload(row)
});

const getClient = (trx) => trx || db;

const trackRecordChange = ({ collectionName, recordId, action, trx }) => getClient(trx)('record_changes').insert({
    collection_name: collectionName,
    record_id: recordId,
    action,
    changed_at: nowIso()
});

const getIndexes = (collectionName, payload = {}) => ({
    email_index: normalizeEmail(payload.email),
    role_index: payload.role ? String(payload.role) : null,
    is_active_index: typeof payload.isActive === 'boolean' ? payload.isActive : null,
    auth_uid_index: payload.authUid ? String(payload.authUid) : null,
    management_key_index: payload.managementKey ? String(payload.managementKey) : null,
    date_index: payload.date ? String(payload.date).slice(0, 20) : null,
    status_index: payload.status ? String(payload.status) : null
});

const compareValues = (left, right, direction = 'asc') => {
    const leftValue = left ?? '';
    const rightValue = right ?? '';
    if (leftValue === rightValue) return 0;
    const baseResult = leftValue > rightValue ? 1 : -1;
    return direction === 'desc' ? baseResult * -1 : baseResult;
};

const SORT_COLUMN_BY_FIELD = {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
    date: 'date_index',
    status: 'status_index'
};

const applyTaskWindow = (query, { collectionName, dateFrom, dateTo, includeOpenBefore = false }) => {
    if (!TASK_COLLECTIONS.has(collectionName) || !dateFrom || !dateTo) return query;
    const closedStatuses = [...(CLOSED_STATUS_BY_COLLECTION[collectionName] || new Set())];
    return query.andWhere((builder) => {
        builder.whereBetween('date_index', [dateFrom, dateTo]);
        if (includeOpenBefore) {
            builder.orWhere((openOutside) => {
                openOutside.where((dates) => {
                    dates.whereNull('date_index')
                        .orWhere('date_index', '<', dateFrom)
                        .orWhere('date_index', '>', dateTo);
                });
                if (closedStatuses.length > 0) {
                    openOutside.where((statusClause) => {
                        statusClause.whereNotIn('status_index', closedStatuses)
                            .orWhereNull('status_index');
                    });
                }
            });
        }
    });
};

export const getRecord = async ({ collectionName, recordId, trx }) => {
    const row = await getClient(trx)('app_records')
        .where({ collection_name: collectionName, record_id: recordId })
        .first();
    return row ? buildRecord(row) : null;
};

export const listRecords = async ({
    collectionName,
    sortBy = 'updatedAt',
    sortDirection = 'asc',
    limitCount,
    offsetCount = 0,
    dateFrom,
    dateTo,
    includeOpenBefore = false,
    createdFrom,
    createdTo,
    updatedFrom,
    trx
}) => {
    const query = getClient(trx)('app_records').where({ collection_name: collectionName });
    applyTaskWindow(query, { collectionName, dateFrom, dateTo, includeOpenBefore });
    if (createdFrom) query.andWhere('created_at', '>=', String(createdFrom));
    if (createdTo) query.andWhere('created_at', '<', String(createdTo));
    if (updatedFrom) query.andWhere('updated_at', '>=', String(updatedFrom));

    const stripHeavyFields = ATTACHMENT_COLLECTIONS.has(collectionName)
        ? (record) => stripAttachmentData(record)
        : (record) => record;

    const sortColumn = SORT_COLUMN_BY_FIELD[sortBy];
    if (sortColumn) {
        // id breaks ties so offset pages never overlap or skip rows.
        query.orderBy([
            { column: sortColumn, order: sortDirection === 'desc' ? 'desc' : 'asc' },
            { column: 'id', order: 'asc' }
        ]);
        if (limitCount) query.limit(limitCount);
        if (offsetCount) query.offset(offsetCount);
        return (await query).map(buildRecord).map(stripHeavyFields);
    }

    const rows = await query;
    let records = rows.map(buildRecord).map(stripHeavyFields);
    records = records.sort((left, right) => compareValues(left?.[sortBy], right?.[sortBy], sortDirection));
    if (offsetCount || limitCount) {
        records = records.slice(offsetCount || 0, limitCount ? (offsetCount || 0) + limitCount : undefined);
    }
    return records;
};

export const createRecord = async ({ collectionName, payload, recordId = createRecordId(), trx }) => {
    const stamp = nowIso();
    const nextPayload = stripUndefined({
        ...payload,
        id: recordId,
        createdAt: payload?.createdAt || stamp,
        updatedAt: payload?.updatedAt || stamp
    });
    const row = {
        collection_name: collectionName,
        record_id: recordId,
        payload_json: JSON.stringify(nextPayload),
        created_at: nextPayload.createdAt,
        updated_at: nextPayload.updatedAt,
        ...getIndexes(collectionName, nextPayload)
    };

    try {
        await getClient(trx)('app_records').insert(row);
    } catch (error) {
        if (isDuplicateRecordError(error)) {
            throw createHttpError(409, 'El documento ya existe.', 'document/already-exists');
        }
        throw error;
    }
    await trackRecordChange({ collectionName, recordId, action: 'upsert', trx });

    return { id: recordId, ...nextPayload };
};

export const upsertRecord = async ({ collectionName, recordId = createRecordId(), payload, merge = true, trx }) => {
    const existing = await getRecord({ collectionName, recordId, trx });
    if (!existing) return createRecord({ collectionName, payload, recordId, trx });

    const stamp = nowIso();
    const nextPayload = stripUndefined(merge
        ? {
            ...existing,
            ...payload,
            id: recordId,
            createdAt: existing.createdAt || payload?.createdAt || stamp,
            updatedAt: payload?.updatedAt || stamp
        }
        : {
            ...payload,
            id: recordId,
            createdAt: payload?.createdAt || existing.createdAt || stamp,
            updatedAt: payload?.updatedAt || stamp
        });

    const existingComparable = { ...existing };
    const nextComparable = { ...nextPayload };
    delete existingComparable.updatedAt;
    delete nextComparable.updatedAt;
    if (isDeepStrictEqual(existingComparable, nextComparable)) {
        return existing;
    }

    await getClient(trx)('app_records')
        .where({ collection_name: collectionName, record_id: recordId })
        .update({
            payload_json: JSON.stringify(nextPayload),
            created_at: nextPayload.createdAt,
            updated_at: nextPayload.updatedAt,
            ...getIndexes(collectionName, nextPayload)
        });
    await trackRecordChange({ collectionName, recordId, action: 'upsert', trx });

    return { id: recordId, ...nextPayload };
};

export const deleteRecord = async ({ collectionName, recordId, trx }) => {
    const deleted = await getClient(trx)('app_records')
        .where({ collection_name: collectionName, record_id: recordId })
        .delete();
    if (!deleted) return false;
    await trackRecordChange({ collectionName, recordId, action: 'delete', trx });
    return true;
};

export const getLatestRecordChangeId = async ({ trx } = {}) => {
    const row = await getClient(trx)('record_changes').max('id as id').first();
    return Number(row?.id || 0);
};

export const listRecordChanges = async ({ afterId = 0, collections = [], limitCount = 500, trx } = {}) => {
    const client = getClient(trx);
    const query = client('record_changes')
        .where('id', '>', Number(afterId) || 0)
        .orderBy('id', 'asc')
        .limit(limitCount);
    if (collections.length > 0) query.whereIn('collection_name', collections);

    const rows = await query;
    const latestByRecord = new Map();
    rows.forEach((row) => latestByRecord.set(`${row.collection_name}:${row.record_id}`, row));

    const recordsByKey = new Map();
    const idsByCollection = new Map();
    latestByRecord.forEach((row) => {
        if (row.action === 'delete') return;
        if (!idsByCollection.has(row.collection_name)) idsByCollection.set(row.collection_name, []);
        idsByCollection.get(row.collection_name).push(row.record_id);
    });
    for (const [collectionName, recordIds] of idsByCollection) {
        const recordRows = await client('app_records')
            .where({ collection_name: collectionName })
            .whereIn('record_id', recordIds);
        recordRows.forEach((row) => {
            const record = buildRecord(row);
            recordsByKey.set(`${collectionName}:${row.record_id}`, ATTACHMENT_COLLECTIONS.has(collectionName)
                ? stripAttachmentData(record)
                : record);
        });
    }

    return {
        cursor: Number(rows.at(-1)?.id || afterId || 0),
        hasMore: rows.length === limitCount,
        changes: [...latestByRecord.values()].map((row) => ({
            collectionName: row.collection_name,
            recordId: row.record_id,
            action: row.action,
            record: recordsByKey.get(`${row.collection_name}:${row.record_id}`) || null
        }))
    };
};

export const findFirstRecordByEmail = async ({ collectionName, email, trx }) => {
    const row = await getClient(trx)('app_records')
        .where({ collection_name: collectionName, email_index: normalizeEmail(email) })
        .first();
    return row ? buildRecord(row) : null;
};

export const findFirstRecordByAuthUid = async ({ collectionName, authUid, trx }) => {
    const row = await getClient(trx)('app_records')
        .where({ collection_name: collectionName, auth_uid_index: String(authUid || '') })
        .first();
    return row ? buildRecord(row) : null;
};
