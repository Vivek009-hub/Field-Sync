import { z } from 'zod';

export const ROLES = ['ADMIN', 'SUPERVISOR', 'FIELD_WORKER'];
export const PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
export const JOB_STATUSES = ['CREATED', 'ASSIGNED', 'IN_PROGRESS', 'COMPLETED'];

export const uuidSchema = z.string().uuid('Must be a valid UUID');

export const loginSchema = z
  .object({
    email: z.string().trim().email('Valid email is required'),
    password: z.string().min(1, 'Password is required'),
  })
  .strict();

export const registerUserSchema = z
  .object({
    name: z.string().trim().min(1, 'Name is required').max(150),
    email: z.string().trim().email('Valid email is required').max(255),
    password: z.string().min(8, 'Password must be at least 8 characters').max(128),
    role: z.enum(['ADMIN', 'SUPERVISOR', 'FIELD_WORKER']),
  })
  .strict();

export const updateUserSchema = z
  .object({
    role: z.enum(['ADMIN', 'SUPERVISOR', 'FIELD_WORKER']).optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((val) => val.role !== undefined || val.isActive !== undefined, {
    message: 'At least role or isActive must be provided',
  });

export const createJobSchema = z
  .object({
    title: z.string().trim().min(1, 'Title is required').max(200),
    description: z.string().max(5000).optional().default(''),
    equipmentId: z.string().trim().min(1, 'equipmentId is required').max(120),
    equipmentName: z.string().trim().max(200).nullable().optional().default(null),
    location: z.string().trim().min(1, 'location is required').max(200),
    priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']).optional().default('MEDIUM'),
    dueDate: z.string().datetime({ offset: true }).nullable().optional().default(null),
  })
  .strict();

export const updateJobSchema = z
  .object({
    expectedVersion: z.number().int().min(1, 'expectedVersion must be an integer >= 1'),
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(5000).optional(),
    equipmentId: z.string().trim().min(1).max(120).optional(),
    equipmentName: z.string().trim().max(200).nullable().optional(),
    location: z.string().trim().min(1).max(200).optional(),
    priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']).optional(),
    status: z.enum(['CREATED', 'ASSIGNED', 'IN_PROGRESS', 'COMPLETED']).optional(),
    dueDate: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .strict()
  .refine(
    (val) =>
      val.title !== undefined ||
      val.description !== undefined ||
      val.equipmentId !== undefined ||
      val.location !== undefined ||
      val.priority !== undefined ||
      val.status !== undefined ||
      val.dueDate !== undefined,
    { message: 'At least one updatable field must be provided' }
  );

export const assignJobSchema = z
  .object({
    expectedVersion: z.number().int().min(1, 'expectedVersion must be an integer >= 1'),
    assigneeIds: z.array(z.string().uuid('Each assigneeId must be a valid UUID')).max(50),
  })
  .strict();

export const listJobsQuerySchema = z.object({
  status: z.enum(['CREATED', 'ASSIGNED', 'IN_PROGRESS', 'COMPLETED']).optional(),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
  offset: z.coerce.number().int().min(0).optional().default(0),
});

export function parseExpectedVersionFromDelete(req) {
  const fromBody = req.body?.expectedVersion;
  const fromQuery = req.query?.expectedVersion;
  const fromHeader = req.get('if-match');

  let raw = fromBody ?? fromQuery;
  if (raw === undefined && fromHeader) {
    raw = fromHeader.replace(/^W\//i, '').replace(/^"|"$/g, '').trim();
  }

  const parsed = z.coerce.number().int().min(1).safeParse(raw);
  return parsed;
}
