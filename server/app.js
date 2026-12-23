import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
import { env } from './config/env.js';
import { migrateDatabase } from './db/migrate.js';
import { ensureBootstrapData } from './lib/bootstrap.js';
import { attachSession } from './lib/sessions.js';
import authRoutes from './routes/auth.js';
import collectionRoutes from './routes/collections.js';
import cronRoutes from './routes/cron.js';
import notificationRoutes from './routes/notifications.js';
import directoryRoutes from './routes/directory.js';
import callsRoutes from './routes/calls.js';
import pushRoutes from './routes/push.js';
import { getRequestOrigin, isExpoHostingOrigin, isLocalOrigin } from './lib/request-origin.js';
import reportsRouter from './routes/reports.js';
import chatGroupRoutes from './routes/chat-groups.js';
import uploadRoutes from './routes/uploads.js';
import taskActivityRoutes from './routes/task-activity.js';
import usageRoutes from './routes/usage.js';
import { applySecurityHeaders, isTrustedRequestOrigin, requireTrustedOrigin } from './lib/security.js';
import { rateLimit } from './lib/rate-limit.js';

export const createApp = async () => {
    await migrateDatabase();
    if (
        env.isProduction
        && (
            env.sessionSecret === 'change-me-before-production'
            || env.sessionSecret.length < 32
        )
    ) {
        throw new Error('SESSION_SECRET debe ser aleatorio y tener al menos 32 caracteres en produccion.');
    }
    if (
        env.isProduction
        && (env.cronSecret.length < 32 || env.cronSecret.startsWith('change-me'))
    ) {
        throw new Error('CRON_SECRET debe ser aleatorio y tener al menos 32 caracteres en produccion.');
    }
    if (env.runBootstrapOnStart) {
        try {
            await ensureBootstrapData();
        } catch (error) {
            console.error('Bootstrap no disponible durante el arranque:', error?.message || error);
        }
    }

    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', 1);
    app.use(applySecurityHeaders);

    const allowedCorsOrigins = new Set([
        env.appBaseUrl,
        'capacitor://localhost',
        'ionic://localhost',
        'http://localhost',
        'https://localhost',
        'http://127.0.0.1',
        'http://127.0.0.1:3000',
        'http://localhost:3000',
        'http://127.0.0.1:8081',
        'http://localhost:8081',
        'http://127.0.0.1:19006',
        'http://localhost:19006'
    ].filter(Boolean));

    app.use((req, res, next) => {
        const origin = req.get('origin');
        if (origin && (allowedCorsOrigins.has(origin) || isExpoHostingOrigin(origin) || isTrustedRequestOrigin(req, origin))) {
            res.set('Access-Control-Allow-Origin', origin);
            res.set('Access-Control-Allow-Credentials', 'true');
            res.set('Cross-Origin-Resource-Policy', 'cross-origin');
            res.set('Vary', 'Origin');
        }
        res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        res.set('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
        if (req.method === 'OPTIONS') {
            res.status(204).end();
            return;
        }
        next();
    });

    app.use(requireTrustedOrigin);
    // Limita por IP antes de leer/parsear cuerpos potencialmente costosos.
    app.use('/api', rateLimit({ windowMs: 60_000, max: 600, keyPrefix: 'api-global' }));
    // Los adjuntos embebidos se limitan a 3 MB (aprox. 4 MB en base64).
    app.use(express.json({ limit: '6mb' }));
    app.use(cookieParser());
    app.use(attachSession);

    app.get('/api/health', (_req, res) => {
        res.json({ ok: true, appId: env.appId });
    });

    app.get('/api/config', (req, res) => {
        const requestOrigin = getRequestOrigin(req);
        const apiBaseUrl = isLocalOrigin(requestOrigin) ? '' : (env.appBaseUrl || '');
        const firebaseConfig = env.firebase.apiKey && env.firebase.appId
            ? {
                apiKey: env.firebase.apiKey,
                authDomain: env.firebase.authDomain,
                projectId: env.firebase.projectId,
                storageBucket: env.firebase.storageBucket,
                messagingSenderId: env.firebase.messagingSenderId,
                appId: env.firebase.appId,
                ...(env.firebase.measurementId ? { measurementId: env.firebase.measurementId } : {})
            }
            : null;
        res.set('Cache-Control', 'no-store');
        res.json({
            appId: env.appId,
            apiBaseUrl,
            firebase: firebaseConfig
        });
    });

    app.get('/app-config.js', (req, res) => {
        const requestOrigin = getRequestOrigin(req);
        const apiBaseUrl = isLocalOrigin(requestOrigin) ? '' : (env.appBaseUrl || '');
        const firebaseConfig = env.firebase.apiKey && env.firebase.appId
            ? {
                apiKey: env.firebase.apiKey,
                authDomain: env.firebase.authDomain,
                projectId: env.firebase.projectId,
                storageBucket: env.firebase.storageBucket,
                messagingSenderId: env.firebase.messagingSenderId,
                appId: env.firebase.appId,
                ...(env.firebase.measurementId ? { measurementId: env.firebase.measurementId } : {})
            }
            : null;

        res.type('application/javascript');
        res.set('Cache-Control', 'no-store');
        res.send([
            `window.__cluster_api_base_url = ${JSON.stringify(apiBaseUrl)};`,
            `window.__cluster_app_id = ${JSON.stringify(env.appId)};`,
            `window.__cluster_firebase_config = ${JSON.stringify(firebaseConfig)};`,
            `window.__cluster_firebase_web_push_vapid_key = ${JSON.stringify(
                /^[A-Za-z0-9_-]{80,120}$/.test(env.firebase.webPushVapidKey)
                    ? env.firebase.webPushVapidKey
                    : ''
            )};`
        ].join('\n'));
    });

    const authRateLimit = rateLimit({ windowMs: 15 * 60_000, max: 60, keyPrefix: 'auth' });
    app.use('/api/auth', (req, res, next) => {
        const path = String(req.path || '');
        const isAuthPoll = req.method === 'GET' && (
            path === '/session'
            || path === '/google/native/result'
            || path.endsWith('/session')
            || path.endsWith('/google/native/result')
        );
        if (isAuthPoll) {
            next();
            return;
        }
        authRateLimit(req, res, next);
    }, authRoutes);
    app.use('/api/collections', rateLimit({ windowMs: 60_000, max: 300, keyPrefix: 'collections' }), collectionRoutes);
    app.use('/api/cron', cronRoutes);
    app.use('/api/notifications', rateLimit({ windowMs: 10 * 60_000, max: 30, keyPrefix: 'notifications' }), notificationRoutes);
    app.use('/api/activity', rateLimit({ windowMs: 60_000, max: 180, keyPrefix: 'task-activity' }), taskActivityRoutes);
    app.use('/api/usage', rateLimit({ windowMs: 60_000, max: 60, keyPrefix: 'usage' }), usageRoutes);
    app.use('/api/directory', directoryRoutes);
    app.use('/api/calls', rateLimit({ windowMs: 10 * 60_000, max: 30, keyPrefix: 'calls' }), callsRoutes);
    app.use('/api/chat-groups', chatGroupRoutes);
    app.use('/api/push', rateLimit({ windowMs: 10 * 60_000, max: 30, keyPrefix: 'push' }), pushRoutes);
    app.use('/api/reports', reportsRouter);
    app.use('/api/uploads', rateLimit({ windowMs: 60_000, max: 40, keyPrefix: 'uploads' }), uploadRoutes);

    const publicDir = path.join(env.rootDir, 'public');
    app.use(express.static(publicDir, {
        extensions: ['html'],
        setHeaders(res, filePath) {
            if (filePath.endsWith('manifest.webmanifest')) {
                res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
            }
        }
    }));

    app.get('*', (req, res, next) => {
        if (req.path.startsWith('/api/')) {
            next();
            return;
        }
        res.sendFile(path.join(publicDir, 'index.html'));
    });

    app.use((error, _req, res, _next) => {
        const status = Number(error?.status || 500);
        const appCode = typeof error?.code === 'string' && error.code.includes('/')
            ? error.code
            : '';
        const isUnexpected = status >= 500 && !appCode;
        const payload = {
            error: {
                message: isUnexpected ? 'Error interno del servidor.' : (error?.message || 'Solicitud invalida.'),
                code: isUnexpected ? 'internal/error' : (appCode || 'request/error')
            }
        };
        if (isUnexpected) {
            console.error(error);
        }
        res.status(status).json(payload);
    });

    return app;
};
