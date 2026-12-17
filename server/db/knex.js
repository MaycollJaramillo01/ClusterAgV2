import fs from 'node:fs';
import path from 'node:path';
import knex from 'knex';
import { env } from '../config/env.js';

if (env.databaseClient === 'sqlite3') {
    fs.mkdirSync(path.dirname(env.sqliteFilename), { recursive: true });
    const seedFilename = path.resolve(env.rootDir, 'server/db/seed/clusterag.sqlite');
    if (
        env.sqliteSeedOnEmpty
        && fs.existsSync(seedFilename)
        && !fs.existsSync(env.sqliteFilename)
    ) {
        fs.copyFileSync(seedFilename, env.sqliteFilename);
    }
}

// Los tiempos de espera importan en serverless: si Neon tarda en despertar o el
// pooler esta saturado, el default de knex (acquireConnectionTimeout 60s) deja
// la peticion colgada hasta que Vercel mata la funcion con
// FUNCTION_INVOCATION_TIMEOUT (504). Un 504 no lleva cuerpo JSON, asi que el
// cliente no puede distinguirlo de "no hay datos" y dibuja la app vacia. Con
// 8s falla dentro del limite de la funcion y devuelve un error de verdad.
const CONNECTION_TIMEOUT_MS = 8000;
// Cada sentencia tiene que terminar antes del maxDuration (30s) de la funcion,
// incluso si antes se gastaron 8s esperando una conexion.
const STATEMENT_TIMEOUT_MS = 12000;
// Entre sondeos (5s o mas) la instancia no debe retener conexiones del pooler.
const IDLE_TIMEOUT_MS = 1000;

const config = env.databaseClient === 'pg'
    ? {
        client: 'pg',
        connection: {
            connectionString: env.databaseUrl,
            connectionTimeoutMillis: CONNECTION_TIMEOUT_MS
        },
        acquireConnectionTimeout: CONNECTION_TIMEOUT_MS,
        pool: {
            min: 0,
            max: 2,
            acquireTimeoutMillis: CONNECTION_TIMEOUT_MS,
            createTimeoutMillis: CONNECTION_TIMEOUT_MS,
            idleTimeoutMillis: IDLE_TIMEOUT_MS,
            afterCreate(conn, done) {
                conn.query(
                    'SELECT set_config($1, $2, false)',
                    ['statement_timeout', String(STATEMENT_TIMEOUT_MS)],
                    (error) => done(error, conn)
                );
            }
        }
    }
    : {
        client: 'sqlite3',
        connection: {
            filename: env.sqliteFilename
        },
        useNullAsDefault: true
    };

export const db = knex(config);
