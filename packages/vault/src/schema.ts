import { z } from 'zod';

export const CredentialEnvelopeSchema = z.object({
  credentialRef: z.string().min(1),
  keyVersion: z.number().int().nonnegative(),
  alg: z.literal('A256GCM'),
  iv: z.string(),
  ciphertext: z.string(),
  authTag: z.string(),
  wrappedDek: z.string(),
  dekWrap: z.object({
    alg: z.string(),
    iv: z.string().optional(),
    authTag: z.string().optional(),
    salt: z.string().optional(),
    kdf: z.enum(['argon2id', 'scrypt']).optional(),
    params: z.record(z.string(), z.number()).optional(),
  }),
  createdAt: z.string(),
  updatedAt: z.string(),
  expiresAt: z.string().optional(),
  label: z.string().optional(),
});

export type CredentialEnvelope = z.infer<typeof CredentialEnvelopeSchema>;
