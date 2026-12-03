import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { withTransaction } from '../db/pool.js';
import { AuthError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js';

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

    async listUsers(actor, { role = null } = {}) {
      if (!actor || (actor.role !== 'ADMIN' && actor.role !== 'SUPERVISOR')) {
        throw new ForbiddenError('Only administrators or supervisors may list users.', 'FORBIDDEN');
      }
      if (actor.role === 'SUPERVISOR') {
        return userRepo.listUsers({ role: 'FIELD_WORKER', activeOnly: true });
      }
      return userRepo.listUsers({ role });
    },

    async updateUser(actor, targetUserId, { role, isActive }) {
      if (!actor || actor.role !== 'ADMIN') {
        throw new ForbiddenError('Only administrators may update user roles or status.', 'ADMIN_REQUIRED');
      }
      if (actor.id === targetUserId && isActive === false) {
        throw new ValidationError('Administrators cannot deactivate their own account.', [
          { field: 'isActive', issue: 'Cannot self-deactivate' },
        ]);
      }

      return withTransaction(pool, async (client) => {
        const existing = await userRepo.findById(targetUserId, client);
        if (!existing) {
          throw new NotFoundError('User account not found.', 'USER_NOT_FOUND');
        }
        const updated = await userRepo.updateRoleAndStatus(targetUserId, { role, isActive }, client);
        await auditRepo.insert(
          {
            userId: actor.id,
            entityType: 'user',
            entityId: targetUserId,
            action: 'USER_UPDATED',
            oldData: { role: existing.role, isActive: existing.isActive },
            newData: { role: updated.role, isActive: updated.isActive },
          },
          client
        );
        return updated;
      });
    },
  };
}
