import { describe, it, expect } from 'vitest';
import { compactAction } from './helpers';

describe('compactAction', () => {
  it('keeps the characters inside the code, including newlines in template literals', () => {
    const source = 'const a = `\n`; const b = "x  y";\n';
    expect(compactAction(source)).toBe('const a = `\n`; const b = "x  y";');
  });
});
