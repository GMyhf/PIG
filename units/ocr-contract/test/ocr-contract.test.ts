import { describe, it, expect } from 'vitest';
import { OcrInputSchema, OcrOutputSchema, OCR_UNIT_CONTRACT_INFO } from '../src/index.js';
import type { OcrInput, OcrOutput, OcrUnit, OcrUnitSpec } from '../src/index.js';

describe('@pig/unit-ocr-contract (contract only, ADR-0042)', () => {
  it('exports schema + interface types only and marks engine as not implemented', () => {
    expect(OCR_UNIT_CONTRACT_INFO.contractOnly).toBe(true);
    expect(OCR_UNIT_CONTRACT_INFO.engineImplemented).toBe(false);
  });

  it('accepts valid OcrInput and rejects invalid inputs', () => {
    const minimal: OcrInput = OcrInputSchema.parse({ imageRef: 'obj_01' });
    expect(minimal.imageRef).toBe('obj_01');
    const full = OcrInputSchema.safeParse({ imageRef: 'obj_02', language: 'zh-CN' });
    expect(full.success).toBe(true);

    expect(OcrInputSchema.safeParse({}).success).toBe(false);
    expect(OcrInputSchema.safeParse({ imageRef: '' }).success).toBe(false);
    expect(OcrInputSchema.safeParse({ imageRef: 123 }).success).toBe(false);
  });

  it('accepts valid OcrOutput and rejects bad bbox / confidence / missing lines', () => {
    const out: OcrOutput = {
      fullText: '冷原子物理\n第二行',
      lines: [
        { text: '冷原子物理', bbox: [10, 20, 120, 48], confidence: 0.98 },
        { text: '第二行', bbox: [10, 60, 80, 88], confidence: 0 },
      ],
    };
    expect(OcrOutputSchema.safeParse(out).success).toBe(true);

    expect(
      OcrOutputSchema.safeParse({ fullText: 'x', lines: [{ text: 'x', bbox: [1, 2, 3], confidence: 0.9 }] }).success,
    ).toBe(false);
    expect(
      OcrOutputSchema.safeParse({ fullText: 'x', lines: [{ text: 'x', bbox: [1, 2, 3, 4], confidence: 1.5 }] }).success,
    ).toBe(false);
    expect(OcrOutputSchema.safeParse({ fullText: 'x' }).success).toBe(false);
  });

  it('OcrUnit / OcrUnitSpec interface types can describe an external implementation without runtime engine', () => {
    const fake: OcrUnitSpec & OcrUnit = {
      unitId: 'external-ocr',
      capabilityId: 'ai.pig.ocr',
      computeProfile: { cpuThreadsDefault: 1, estimatedRamMb: 512 },
      validateInput: (x) => OcrInputSchema.parse(x),
      run: async (input) => ({ fullText: input.imageRef, lines: [] }),
    };
    expect(fake.validateInput({ imageRef: 'obj_1' }).imageRef).toBe('obj_1');
    return expect(fake.run({ imageRef: 'obj_1' })).resolves.toEqual({ fullText: 'obj_1', lines: [] });
  });
});
