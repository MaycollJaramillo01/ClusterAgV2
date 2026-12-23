const LOCAL_HOSTNAMES = new Set([
    'localhost',
    '127.0.0.1',
    '0.0.0.0',
    '::1',
    '[::1]'
]);

export const getRequestOrigin = (req) => {
    const host = String(req.get?.('host') || '').trim();
    if (!host) return '';

    const forwardedProto = String(req.get?.('x-forwarded-proto') || '')
        .split(',')[0]
        .trim();
    const protocol = forwardedProto || req.protocol || 'http';
    return `${protocol}://${host}`.replace(/\/+$/, '');
};

const isPrivateIpv4 = (hostname = '') => {
    const parts = String(hostname).split('.').map((part) => Number(part));
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
        return false;
    }
    if (parts[0] === 10) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    return parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31;
};

export const isExpoHostingOrigin = (origin = '') => {
    try {
        const { protocol, hostname } = new URL(origin);
        if (protocol !== 'https:') return false;
        return hostname === 'cluster-os.expo.app' || /^cluster-os--[a-z0-9]+\.expo\.app$/.test(hostname);
    } catch {
        return false;
    }
};

export const isLocalOrigin = (origin = '') => {
    try {
        const { hostname } = new URL(origin);
        return LOCAL_HOSTNAMES.has(hostname) || isPrivateIpv4(hostname);
    } catch {
        return false;
    }
};

export const getLocalGoogleCallbackUrl = (req) => {
    const origin = getRequestOrigin(req);
    return isLocalOrigin(origin) ? `${origin}/api/auth/google/callback` : '';
};
