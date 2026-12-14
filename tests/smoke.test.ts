import { describe, expect, it } from 'vitest';
import { PAPERKIT_VERSION } from '../src/index.ts';

describe('paperkit package', () => {
  it('exposes package version', () => {
    expect(PAPERKIT_VERSION).toBe('0.1.0');
  });
});
