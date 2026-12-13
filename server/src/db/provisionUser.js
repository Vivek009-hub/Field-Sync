
import bcrypt from 'bcryptjs';
import { createPool } from './pool.js';

const ALLOWED_ROLES = new Set([
    'ADMIN',
    'SUPERVISOR',
    'FIELD_WORKER',
]);

async function main() {
    const databaseUrl = process.env.DATABASE_URL;
    const name = process.env.PROVISION_NAME?.trim();
    const email = process.env.PROVISION_EMAIL?.trim().toLowerCase();
    const password = process.env.PROVISION_PASSWORD;
    const role = process.env.PROVISION_ROLE?.trim().toUpperCase();

    if (process.env.NODE_ENV !== 'production') {
        throw new Error('NODE_ENV must be production.');
    }

    if (!databaseUrl) {
        throw new Error('DATABASE_URL is required.');
    }

    const target = new URL(databaseUrl);

    if (!target.hostname.endsWith('.neon.tech')) {
        throw new Error('Expected a Neon database hostname.');
    }

    if (!name || !email || !password || !role) {
        throw new Error('All provisioning variables are required.');
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new Error('Invalid email address.');
    }

    if (password.length < 12 || Buffer.byteLength(password, 'utf8') > 72) {
        throw new Error('Password must have at least 12 characters and at most 72 bytes.');
    }

    if (!ALLOWED_ROLES.has(role)) {
        throw new Error('Invalid user role.');
    }

    const pool = createPool(databaseUrl);

    try {
        const passwordHash = await bcrypt.hash(password, 10);

        const { rows } = await pool.query(
            `INSERT INTO users (
        name, email, password_hash, role, is_active
      )
      VALUES ($1, $2, $3, $4, true)
      ON CONFLICT (LOWER(email))
      DO NOTHING
      RETURNING id, name, email, role, is_active`,
            [name, email, passwordHash, role]
        );

        if (rows.length === 0) {
            console.log('Account already exists. No changes made.');
            return;
        }

        console.log('Production account created successfully:');
        console.table(rows);

    } finally {
        await pool.end();
    }
}

main().catch((error) => {
    console.error('Provisioning failed.');
    console.error('Error name:', error.name);
    console.error('Error code:', error.code || 'N/A');

    const safeMessage = String(error.message || '')
        .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, '[REDACTED]');

    console.error('Error message:', safeMessage);

    process.exitCode = 1;
});