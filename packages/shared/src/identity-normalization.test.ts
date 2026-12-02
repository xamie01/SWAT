import { describe, expect, it } from 'vitest';
import {
  InvalidIdentityEmailError,
  canonicalizeEmail,
  sanitizeDisplayName
} from './identity-normalization.js';

describe('identity normalization', () => {
  it('canonicalizes Gmail and Googlemail dot and +tag aliases cleanly', () => {
    expect(canonicalizeEmail('  J.Doe+trading@gmail.com ')).toEqual({
      normalized: 'j.doe+trading@gmail.com',
      canonical: 'jdoe@gmail.com'
    });
    expect(canonicalizeEmail('j.d.o.e@googlemail.com')).toEqual({
      normalized: 'j.d.o.e@googlemail.com',
      canonical: 'jdoe@gmail.com'
    });
  });

  it('preserves distinct non-Gmail local dots while normalizing case and domain', () => {
    expect(canonicalizeEmail('Alice.Smith+work@Example.COM')).toEqual({
      normalized: 'alice.smith+work@example.com',
      canonical: 'alice.smith+work@example.com'
    });
  });

  it('rejects Unicode homoglyph emails such as Cyrillic о or zero-width characters', () => {
    expect(() => canonicalizeEmail('admin@g\u043Eogle.com')).toThrow(InvalidIdentityEmailError);
    expect(() => canonicalizeEmail('alice\u200B@gmail.com')).toThrow(InvalidIdentityEmailError);
    expect(() => canonicalizeEmail('alice\u202E@gmail.com')).toThrow(InvalidIdentityEmailError);
  });

  it('strips BiDi overrides, zero-width joiners, and control characters from displayName', () => {
    expect(sanitizeDisplayName('  Alice\u202E \u200BAdmin\x00  ')).toBe('Alice Admin');
    expect(sanitizeDisplayName('\u202E\u200B\uFEFF')).toBeNull();
    expect(sanitizeDisplayName('Ａｌｉｃｅ')).toBe('Alice');
  });
});
