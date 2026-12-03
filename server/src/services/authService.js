import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { withTransaction } from '../db/pool.js';
import { AuthError, ConflictError, ForbiddenError } from '../utils/errors.js';

export function createAuthService({ pool, config, userRepo, auditRepo }) {
  return {
    async login({ email, password }) {
      const user = await userRepo.findByEmailForAuth(email);
      if (!user || !user.isActive) {
        throw new AuthError('Invalid email or password.', 'INVALID_CREDENTIALS');
      }

      const matches = await bcrypt.compare(password, user.passwordHash);
      if (!matches) {
        throw new AuthError('Invalid email or password.', 'INVALID_CREDENTIALS');
      }

      const csrfToken = crypto.randomBytes(32).toString('hex');
      const token = jwt.sign(
        {
          sub: user.id,
          role: user.role,
          csrfToken,
        },
        config.jwtSecret,
        {
          algorithm: 'HS256',
          expiresIn: config.jwtExpiresIn,
        }
      );

      return {
        token,
        csrfToken,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          isActive: user.isActive,
          createdAt: user.createdAt,
        },
      };
    },

    async registerUser(actor, { name, email, password, role }) {
      if (!actor || actor.role !== 'ADMIN') {
        throw new ForbiddenError('Only administrators may create user accounts.', 'ADMIN_REQUIRED');
      }

      const existing = await userRepo.findByEmailForAuth(email);
      if (existing) {
        throw new ConflictError('A user with this email already exists.', [{ field: 'email', issue: 'Already registered' }], 'EMAIL_ALREADY_EXISTS');
      }

      const passwordHash = await bcrypt.hash(password, 10);

      return withTransaction(pool, async (client) => {
        try {
          const created = await userRepo.create({ name, email, passwordHash, role }, client);
          await auditRepo.insert(
            {
              userId: actor.id,
              entityType: 'user',
              entityId: created.id,
              action: 'USER_CREATED',
              oldData: null,
              newData: { id: created.id, email: created.email, role: created.role },
            },
            client
          );
          return created;
        } catch (err) {
          if (err?.code === '23505') {
            throw new ConflictError('A user with this email already exists.', [{ field: 'email', issue: 'Already registered' }], 'EMAIL_ALREADY_EXISTS');
          }
          throw err;
        }
      });
    },
  };
}
