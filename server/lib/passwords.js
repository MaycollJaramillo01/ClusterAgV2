import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { createHttpError } from './http.js';

const scrypt = promisify(crypto.scrypt);
const KEY_LENGTH = 64;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;
const DUMMY_HASH = 'scrypt$dummy$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

export const normalizePassword = (value = '') => String(value || '');

export const assertPasswordPolicy = (password = '') => {
    const next = normalizePassword(password);
    if (next.length < MIN_PASSWORD_LENGTH) {
        throw createHttpError(400, 'La contraseña debe tener al menos 8 caracteres.', 'auth/password-too-short');
    }
    if (next.length > MAX_PASSWORD_LENGTH) {
        throw createHttpError(400, 'La contraseña es demasiado larga.', 'auth/password-too-long');
    }
    return next;
};

export const hashPassword = async (password = '') => {
    const next = assertPasswordPolicy(password);
    const salt = crypto.randomBytes(16).toString('base64url');
    const derived = await scrypt(next, salt, KEY_LENGTH);
    return `scrypt$${salt}$${Buffer.from(derived).toString('base64url')}`;
};

export const verifyPassword = async (password = '', storedHash = '') => {
    const next = normalizePassword(password);
    const parts = String(storedHash || '').split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt' || !parts[1] || !parts[2]) {
        await scrypt(next || 'invalid', 'dummy', KEY_LENGTH);
        return false;
    }
    const derived = await scrypt(next, parts[1], KEY_LENGTH);
    const expected = Buffer.from(parts[2], 'base64url');
    const actual = Buffer.from(derived);
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
};

export const verifyPasswordOrDummy = async (password = '', storedHash = '') => {
    if (!storedHash) {
        await verifyPassword(password, DUMMY_HASH);
        return false;
    }
    return verifyPassword(password, storedHash);
};
