import { Router } from 'express';
import { db } from '../db/knex.js';
import { createRecordId } from '../lib/crypto.js';
import { env } from '../config/env.js';
import { escapeHtml, sendEmail } from '../lib/email.js';
import { asyncHandler, createHttpError } from '../lib/http.js';
import { findFirstRecordByEmail, getRecord } from '../lib/records.js';
import { getCollectionPermission, hasPermission } from '../lib/permissions.js';
import { getRequestOrigin } from '../lib/request-origin.js';
import { requireAuthenticatedUser } from '../lib/sessions.js';
import { normalizeEmail } from '../lib/text.js';
import { nowIso } from '../lib/time.js';

const router = Router();

const NOTIFICATION_TYPES = new Set([
    'assigned',
    'mention',
    'chat_mention',
    'call_invite',
    'client_priority',
    'task_updated',
    'video_ready',
    'video_approved',
    'video_rejected',
    'correction_requested',
    'review_requested'
]);
const RECIPIENT_COLLECTIONS = ['users', 'managers', 'editors'];
const TASK_COLLECTION_BY_TYPE = {
    accountTask: 'account_tasks',
    editingTask: 'editing',
    managementTask: 'management_tasks',
    event: 'events'
};

const collectTaskParticipantIds = async (task = {}) => {
    const ids = [
        ...(Array.isArray(task.assignees) ? task.assignees : []),
        task.contextId,
        task.assigneeUserId,
        task.accountId
    ].filter(Boolean).map(String);
    if (task.accountId) {
        const account = await getRecord({
            collectionName: 'managers',
            recordId: String(task.accountId)
        });
        if (account?.userId) ids.push(String(account.userId));
        if (account?.linkedUserId) ids.push(String(account.linkedUserId));
    }
    for (const assigneeId of (Array.isArray(task.assignees) ? task.assignees : [])) {
        const editor = await getRecord({
            collectionName: 'editors',
            recordId: String(assigneeId)
        });
        if (editor?.userId) ids.push(String(editor.userId));
        const manager = editor
            ? null
            : await getRecord({ collectionName: 'managers', recordId: String(assigneeId) });
        if (manager?.userId) ids.push(String(manager.userId));
    }
    if (task.contextId) {
        const editor = await getRecord({
            collectionName: 'editors',
            recordId: String(task.contextId)
        });
        if (editor?.userId) ids.push(String(editor.userId));
    }
    return [...new Set(ids)];
};

const findRecipient = async (email) => {
    const matches = await Promise.all(RECIPIENT_COLLECTIONS.map((collectionName) => (
        findFirstRecordByEmail({ collectionName, email })
    )));
    return matches.find(Boolean) || null;
};

const cleanJoinParam = (value = '') => String(value || '').trim().slice(0, 240);

const notificationTitle = (type) => ({
    assigned: 'Tarea asignada',
    mention: 'Te mencionaron en una tarea',
    task_updated: 'Tarea modificada',
    chat_mention: 'Te mencionaron en el chat',
    call_invite: 'Invitación a llamada',
    client_priority: 'Cambio de prioridad',
    video_ready: 'Video listo para revisar',
    video_approved: 'Video aprobado',
    video_rejected: 'Video rechazado',
    correction_requested: 'Corrección solicitada',
    review_requested: 'Revisión solicitada'
}[type] || 'Notificación');

const notificationBody = ({ type, actorName, taskTitle, clientName, priorityLabel }) => {
    const task = String(taskTitle || 'una tarea').trim().slice(0, 180);
    const client = String(clientName || 'un cliente').trim().slice(0, 180);
    const actorLabel = String(actorName || 'Alguien').trim().slice(0, 120);
    if (type === 'assigned') return `${actorLabel} te asignó: ${task}`;
    if (type === 'task_updated') return `${actorLabel} modificó: ${task}`;
    if (type === 'mention') return `${actorLabel} te mencionó en: ${task}`;
    if (type === 'chat_mention') return `${actorLabel} te mencionó en el chat de ${client}`;
    if (type === 'call_invite') return `${actorLabel} te invitó a una llamada de ${client}`;
    if (type === 'client_priority') return `${client} cambió a prioridad ${String(priorityLabel || 'alta').slice(0, 40)}`;
    if (type === 'video_ready') return `${actorLabel} subió el video editado de: ${task}`;
    if (type === 'video_approved') return `${actorLabel} aprobó el video de: ${task}`;
    if (type === 'video_rejected') return `${actorLabel} rechazó el video de: ${task}`;
    if (type === 'correction_requested') return `${actorLabel} solicitó una corrección en: ${task}`;
    if (type === 'review_requested') return `${actorLabel} solicitó revisión de: ${task}`;
    return 'Tienes una notificación nueva.';
};

const toNotification = (row) => ({
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body,
    actorId: row.actor_id,
    actorName: row.actor_name,
    entityType: row.entity_type || '',
    entityId: row.entity_id || '',
    entityCollection: row.entity_collection || '',
    createdAt: row.created_at,
    readAt: row.read_at || ''
});

router.get('/', asyncHandler(async (req, res) => {
    const actor = requireAuthenticatedUser(req);
    const rows = await db('user_notifications')
        .where({ recipient_id: String(actor.id) })
        .orderBy('created_at', 'desc')
        .limit(100);
    const unreadCount = rows.filter((row) => !row.read_at).length;
    res.json({ notifications: rows.map(toNotification), unreadCount });
}));

router.patch('/:notificationId/read', asyncHandler(async (req, res) => {
    const actor = requireAuthenticatedUser(req);
    const notificationId = String(req.params.notificationId || '').trim();
    const readAt = nowIso();
    await db('user_notifications')
        .where({ id: notificationId, recipient_id: String(actor.id) })
        .whereNull('read_at')
        .update({ read_at: readAt });
    res.json({ ok: true, readAt });
}));

router.post('/read-all', asyncHandler(async (req, res) => {
    const actor = requireAuthenticatedUser(req);
    await db('user_notifications')
        .where({ recipient_id: String(actor.id) })
        .whereNull('read_at')
        .update({ read_at: nowIso() });
    res.json({ ok: true });
}));

export const buildCallJoinUrl = (appUrl, { roomId, clientId, messageId } = {}) => {
    const safeRoomId = cleanJoinParam(roomId);
    const safeClientId = cleanJoinParam(clientId);
    const safeMessageId = cleanJoinParam(messageId);
    if (!safeRoomId || !safeClientId) return '';

    try {
        const target = new URL(appUrl);
        if (!['http:', 'https:'].includes(target.protocol)) return '';
        target.searchParams.set('callRoom', safeRoomId);
        target.searchParams.set('callClient', safeClientId);
        if (safeMessageId) target.searchParams.set('callMessage', safeMessageId);
        return target.toString();
    } catch {
        return '';
    }
};

export const buildEmail = ({ type, senderName, taskTitle, taskType, comment, appUrl, clientName, callUrl, priorityLabel }) => {
    const isChat = type === 'chat_mention';
    const isCall = type === 'call_invite';
    const accent = isCall ? '#16a34a'
        : isChat ? '#0ea5e9'
            : taskType === 'accountTask' ? '#4f46e5'
                : taskType === 'editingTask' ? '#d97706'
                    : '#7c3aed';
    const typeLabel = isCall ? 'Llamada'
        : isChat ? 'Chat'
            : taskType === 'accountTask' ? 'Account'
                : taskType === 'editingTask' ? 'Edición'
                    : 'Gestión';

    const linkHref = isCall ? callUrl : appUrl;
    const linkLabel = isCall ? 'Unirse a la llamada'
        : isChat ? 'Abrir chat en Cluster OS'
            : 'Abrir tarea en Cluster OS';
    const link = linkHref
        ? `<p style="margin:20px 0 0;"><a href="${escapeHtml(linkHref)}" style="background:${accent};color:#fff;padding:11px 22px;border-radius:10px;text-decoration:none;font-weight:700;font-size:14px;">${linkLabel}</a></p>`
        : '';

    let subject = '';
    let heading = '';
    let body = '';

    if (type === 'assigned') {
        subject = `📋 Te asignaron a: ${taskTitle}`;
        heading = 'Te asignaron a una tarea';
        body = `<strong>${escapeHtml(senderName)}</strong> te asignó a la tarea <strong>"${escapeHtml(taskTitle)}"</strong> en el módulo de <strong>${typeLabel}</strong>.`;
    } else if (type === 'task_updated') {
        subject = `✏️ Actualizaron: ${taskTitle}`;
        heading = 'Se modificó una tarea';
        body = `<strong>${escapeHtml(senderName)}</strong> editó la tarea <strong>"${escapeHtml(taskTitle)}"</strong> en el módulo de <strong>${typeLabel}</strong>.`;
    } else if (type === 'mention') {
        subject = `💬 ${senderName} te mencionó en: ${taskTitle}`;
        heading = 'Te mencionaron en un comentario';
        body = `<strong>${escapeHtml(senderName)}</strong> te mencionó en la tarea <strong>"${escapeHtml(taskTitle)}"</strong>:<br/><br/>
            <blockquote style="margin:12px 0;padding:12px 16px;background:#f8fafc;border-left:3px solid ${accent};border-radius:0 8px 8px 0;color:#475569;font-style:italic;">
                "${escapeHtml(comment)}"
            </blockquote>`;
    } else if (type === 'client_priority') {
        subject = `🚩 ${clientName} quedó en prioridad ${priorityLabel || 'alta'}`;
        heading = 'Cambio de prioridad';
        body = `<strong>${escapeHtml(senderName)}</strong> marcó a <strong>"${escapeHtml(clientName)}"</strong> como <strong>${escapeHtml(priorityLabel || 'alta')}</strong>.`;
    } else if (type === 'chat_mention') {
        subject = `💬 ${senderName} te mencionó en el chat de ${clientName}`;
        heading = 'Te mencionaron en el chat';
        body = `<strong>${escapeHtml(senderName)}</strong> te mencionó en el chat interno de <strong>"${escapeHtml(clientName)}"</strong>:<br/><br/>
            <blockquote style="margin:12px 0;padding:12px 16px;background:#f8fafc;border-left:3px solid ${accent};border-radius:0 8px 8px 0;color:#475569;font-style:italic;">
                "${escapeHtml(comment)}"
            </blockquote>`;
    } else if (type === 'video_ready') {
        subject = `🎬 Video listo para revisar: ${taskTitle}`;
        heading = 'Video editado listo';
        body = `<strong>${escapeHtml(senderName)}</strong> subió el video editado de <strong>"${escapeHtml(taskTitle)}"</strong>. Revísalo y aprueba o rechaza desde la tarea.`;
    } else if (type === 'video_approved') {
        subject = `✅ Video aprobado: ${taskTitle}`;
        heading = 'Video aprobado';
        body = `<strong>${escapeHtml(senderName)}</strong> aprobó el video de la tarea <strong>"${escapeHtml(taskTitle)}"</strong>. La tarea pasó a estado aprobado.`;
    } else if (type === 'review_requested') {
        subject = `👀 Revisión solicitada: ${taskTitle}`;
        heading = 'Revisión solicitada';
        body = `<strong>${escapeHtml(senderName)}</strong> pidió que revises <strong>"${escapeHtml(taskTitle)}"</strong>. Abre la tarea para aprobar o solicitar una corrección.`;
    } else if (type === 'correction_requested') {
        subject = `✏️ Corrección solicitada: ${taskTitle}`;
        heading = 'Corrección solicitada';
        body = `<strong>${escapeHtml(senderName)}</strong> solicitó una corrección en <strong>"${escapeHtml(taskTitle)}"</strong>. Borra el video anterior y sube la nueva entrega.`;
    } else if (type === 'video_rejected') {
        subject = `⛔ Video rechazado: ${taskTitle}`;
        heading = 'Video rechazado';
        body = `<strong>${escapeHtml(senderName)}</strong> rechazó el video de la tarea <strong>"${escapeHtml(taskTitle)}"</strong>. El estado de la tarea no cambió.`;
    } else {
        subject = `📞 ${senderName} te invitó a una llamada de ${clientName}`;
        heading = 'Te invitaron a una llamada';
        body = `<strong>${escapeHtml(senderName)}</strong> te invitó a una videollamada del cliente <strong>"${escapeHtml(clientName)}"</strong>. Haz clic para unirte.`;
    }

    const html = `
        <div style="font-family:Arial,sans-serif;background:#f1f5f9;padding:24px;">
            <div style="max-width:540px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #e2e8f0;">
                <div style="background:${accent};padding:20px 24px;">
                    <p style="margin:0;font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:rgba(255,255,255,.75);">Cluster OS · ${escapeHtml(typeLabel)}</p>
                    <h2 style="margin:6px 0 0;font-size:20px;color:#fff;">${escapeHtml(heading)}</h2>
                </div>
                <div style="padding:24px;">
                    <p style="margin:0;color:#334155;font-size:14px;line-height:1.6;">${body}</p>
                    ${link}
                    <p style="margin:20px 0 0;color:#94a3b8;font-size:12px;">Notificación automática de Cluster OS. No respondas este correo.</p>
                </div>
            </div>
        </div>`;

    return { subject, html };
};

// POST /api/notifications/send
router.post('/send', asyncHandler(async (req, res) => {
    const actor = requireAuthenticatedUser(req);
    const to = normalizeEmail(req.body?.to);
    const type = String(req.body?.type || '');
    if (!to || !NOTIFICATION_TYPES.has(type)) {
        throw createHttpError(400, 'Destinatario o tipo de notificacion invalido.', 'notifications/invalid-request');
    }

    const recipient = await findRecipient(to);
    if (!recipient || recipient.isActive === false) {
        throw createHttpError(400, 'El destinatario no pertenece al equipo activo.', 'notifications/invalid-recipient');
    }

    let entityType = '';
    let entityId = '';
    let entityCollection = '';
    if (type === 'chat_mention' || type === 'call_invite') {
        if (!hasPermission(actor, 'send_client_chat')) {
            throw createHttpError(403, 'No tienes permisos para notificar desde el chat.', 'auth/insufficient-permission');
        }
        const messageId = String(req.body?.messageId || '').trim();
        const message = messageId
            ? await getRecord({ collectionName: 'client_chats', recordId: messageId })
            : null;
        const isAuthoredByActor = String(message?.authorId || '') === String(actor.id || '');
        const includesRecipient = (message?.mentionedIds || []).map(String).includes(String(recipient.id));
        const hasMatchingClient = String(message?.clientId || '') === String(req.body?.clientId || '');
        const hasMatchingCall = type !== 'call_invite'
            || String(message?.call?.roomId || '') === String(req.body?.roomId || '');
        if (!message || !isAuthoredByActor || !includesRecipient || !hasMatchingClient || !hasMatchingCall) {
            throw createHttpError(403, 'La notificacion no corresponde a un mensaje valido.', 'notifications/resource-mismatch');
        }
        entityType = 'chat';
        entityId = String(req.body?.clientId || '');
    } else if (type === 'client_priority') {
        if (!hasPermission(actor, 'manage_clients')) {
            throw createHttpError(403, 'No tienes permisos para notificar prioridad de clientes.', 'auth/insufficient-permission');
        }
        const clientId = String(req.body?.clientId || '').trim();
        const client = clientId ? await getRecord({ collectionName: 'clients', recordId: clientId }) : null;
        if (!client) {
            throw createHttpError(403, 'La notificacion no corresponde a un cliente valido.', 'notifications/resource-mismatch');
        }
        const managerIds = [client.managerId, client.managerUserId].filter(Boolean).map(String);
        if (managerIds.length && !managerIds.includes(String(recipient.id))) {
            throw createHttpError(403, 'El destinatario no es el asignado de este cliente.', 'notifications/resource-mismatch');
        }
        entityType = 'client';
        entityId = clientId;
    } else {
        const collectionName = TASK_COLLECTION_BY_TYPE[String(req.body?.taskType || '')];
        const taskId = String(req.body?.taskId || '').trim();
        const readPermission = collectionName ? getCollectionPermission(collectionName, 'read') : null;
        const task = collectionName && taskId
            ? await getRecord({ collectionName, recordId: taskId })
            : null;
        if (!task || !readPermission || !hasPermission(actor, readPermission)) {
            throw createHttpError(403, 'La notificacion no corresponde a una tarea accesible.', 'notifications/resource-mismatch');
        }
        if (
            type === 'assigned'
            || type === 'task_updated'
            || type === 'video_ready'
            || type === 'video_approved'
            || type === 'video_rejected'
            || type === 'correction_requested'
            || type === 'review_requested'
        ) {
            const participantIds = await collectTaskParticipantIds(task);
            if (!participantIds.includes(String(recipient.id))) {
                throw createHttpError(403, 'El destinatario no esta asignado a esta tarea.', 'notifications/resource-mismatch');
            }
            if (type === 'video_ready' || type === 'review_requested') {
                if (!task.accountId) {
                    throw createHttpError(403, 'La tarea no tiene account asignado.', 'notifications/resource-mismatch');
                }
                const account = await getRecord({
                    collectionName: 'managers',
                    recordId: String(task.accountId)
                });
                const accountIds = new Set(
                    [task.accountId, account?.userId, account?.linkedUserId]
                        .filter(Boolean)
                        .map(String)
                );
                if (!accountIds.has(String(recipient.id))) {
                    throw createHttpError(403, 'Solo el account puede recibir esta notificacion.', 'notifications/resource-mismatch');
                }
            }
        }
        if (type === 'mention') {
            const comments = Array.isArray(task.comments) ? task.comments : [];
            const comment = comments.at(-1);
            const isAuthoredByActor = String(comment?.authorId || '') === String(actor.id || '');
            const includesRecipient = (comment?.mentionedIds || []).map(String).includes(String(recipient.id));
            if (!isAuthoredByActor || !includesRecipient) {
                throw createHttpError(403, 'La mencion no corresponde al comentario guardado.', 'notifications/resource-mismatch');
            }
        }
        entityType = 'task';
        entityId = taskId;
        entityCollection = collectionName;
    }

    if (String(recipient.id) !== String(actor.id)) {
        const actorName = actor.name || actor.email || 'Usuario';
        await db('user_notifications').insert({
            id: createRecordId(),
            recipient_id: String(recipient.id),
            actor_id: String(actor.id),
            actor_name: String(actorName).slice(0, 180),
            type,
            title: notificationTitle(type),
            body: notificationBody({
                type,
                actorName,
                taskTitle: req.body?.taskTitle,
                clientName: req.body?.clientName,
                priorityLabel: req.body?.priorityLabel
            }),
            entity_type: entityType,
            entity_id: entityId.slice(0, 120),
            entity_collection: entityCollection,
            created_at: nowIso(),
            read_at: null
        });
    }

    const appUrl = env.appBaseUrl || getRequestOrigin(req);
    const { subject, html } = buildEmail({
        type,
        senderName: actor.name || actor.email || 'Usuario',
        taskTitle: req.body?.taskTitle,
        taskType: req.body?.taskType,
        comment: req.body?.comment,
        appUrl,
        clientName: req.body?.clientName,
        priorityLabel: req.body?.priorityLabel,
        callUrl: buildCallJoinUrl(appUrl, {
            roomId: req.body?.roomId,
            clientId: req.body?.clientId,
            messageId: req.body?.messageId
        })
    });
    const result = await sendEmail({ to, subject, html, logLabel: 'notification' });
    res.json({ ok: true, mode: result.mode });
}));

export default router;
