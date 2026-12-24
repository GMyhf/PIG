import { z } from 'zod';
import type { ComputeUnitSpec } from '@pig/contract';

/**
 * ADR-0042: OCR capability is contract-only in PIG core.
 * No OCR engine, native dependency, or model is bundled in this package.
 */

export const OcrInputSchema = z.object({
  imageRef: z.string().min(1),
  language: z.string().optional(),
});
export type OcrInput = z.infer<typeof OcrInputSchema>;

export const OcrBBoxSchema = z.tuple([z.number(), z.number(), z.number(), z.number()]);
export type OcrBBox = z.infer<typeof OcrBBoxSchema>;

export const OcrLineSchema = z.object({
  text: z.string(),
  bbox: OcrBBoxSchema,
  confidence: z.number().min(0).max(1),
});
export type OcrLine = z.infer<typeof OcrLineSchema>;

export const OcrOutputSchema = z.object({
  fullText: z.string(),
  lines: z.array(OcrLineSchema),
});
export type OcrOutput = z.infer<typeof OcrOutputSchema>;

export interface OcrUnitSpec extends ComputeUnitSpec<OcrInput, OcrOutput> {
  readonly unitId: string;
  readonly capabilityId: string;
}

/** Interface signature an external/pluggable OCR unit would implement. */
export interface OcrUnit extends OcrUnitSpec {}

export const OCR_UNIT_CONTRACT_INFO = {
  contractOnly: true,
  engineImplemented: false,
  capabilityHint: 'ocr',
} as const;

export default {
  OcrInputSchema,
  OcrOutputSchema,
};
