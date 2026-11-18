import { describe, expect, it } from 'vitest';
import { explainParseError, FIRST_UNREADABLE_PATCH } from '../server/demo/parse.ts';

describe('demo parser errors', () => {
  it('a demo from the 11 Nov 2026 CS2 update says so, with its patch, instead of EntityNotFound', () => {
    for (const raw of ['EntityNotFound', 'IllegalPathOp', 'FieldNoDecoder']) {
      const msg = explainParseError(new Error(raw), FIRST_UNREADABLE_PATCH).message;
      expect(msg).toContain('CS2 patch 14197');
      expect(msg).toContain('11 November');
      expect(msg).toContain('demoparser2');
      expect(msg).toContain(raw);
    }
  });

  it('the same error on an older demo: a damaged file, or a parser to update', () => {
    expect(explainParseError(new Error('EntityNotFound'), 14100).message).toMatch(/couldn't read this demo .*damaged/);
    expect(explainParseError(new Error('EntityNotFound'), null).message).toMatch(/couldn't read this demo/);
  });

  it('any other error is left as it was', () => {
    const e = new Error('File not found: x.dem');
    expect(explainParseError(e, 14197)).toBe(e);
  });
});
