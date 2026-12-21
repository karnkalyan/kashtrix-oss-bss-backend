function getClientIp(req) {
    const xff = req.headers?.['x-forwarded-for'];
    const raw = (typeof xff === 'string' && xff.length > 0 ? xff.split(',')[0] : null)
        || req.headers?.['x-real-ip']
        || req.ip
        || req.socket?.remoteAddress
        || '';
    return String(raw).trim().replace(/^::ffff:/i, '');
}

function createRateLimit(options = {}) {
    const windowMs = Number(options.windowMs || 60000);
    const max = Number(options.max || 240);
    const message = options.message || 'Too many requests. Please slow down and try again shortly.';
    const keyGenerator = typeof options.keyGenerator === 'function' ? options.keyGenerator : null;
    const buckets = new Map();

    setInterval(() => {
        const now = Date.now();
        for (const [key, bucket] of buckets.entries()) {
            if (bucket.resetAt <= now) buckets.delete(key);
        }
    }, Math.min(windowMs, 60000)).unref?.();

    return (req, res, next) => {
        const userKey = keyGenerator
            ? keyGenerator(req)
            : (req.user?.id ? `user:${req.user.id}` : `ip:${getClientIp(req)}`);
        const key = `${userKey}:${req.path}`;
        const now = Date.now();
        const current = buckets.get(key);

        if (!current || current.resetAt <= now) {
            buckets.set(key, { count: 1, resetAt: now + windowMs });
            res.setHeader('X-RateLimit-Limit', String(max));
            res.setHeader('X-RateLimit-Remaining', String(max - 1));
            return next();
        }

        current.count += 1;
        res.setHeader('X-RateLimit-Limit', String(max));
        res.setHeader('X-RateLimit-Remaining', String(Math.max(max - current.count, 0)));
        res.setHeader('X-RateLimit-Reset', String(Math.ceil(current.resetAt / 1000)));

        if (current.count > max) {
            return res.status(429).json({ error: message });
        }

        next();
    };
}

createRateLimit.getClientIp = getClientIp;
module.exports = createRateLimit;
