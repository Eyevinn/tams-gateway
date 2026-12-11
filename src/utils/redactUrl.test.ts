import { describe, it, expect } from 'vitest';
import { redactUrl } from './redactUrl';

describe('redactUrl', () => {
  it('masks the user name and the password but keeps the address', () => {
    const out = redactUrl('http://admin:s3cret@couch.internal:8080/db');
    expect(out).toBe('http://***:***@couch.internal:8080/db');
    expect(out).not.toContain('s3cret');
    expect(out).not.toContain('admin');
  });

  it('masks a password given without a user name', () => {
    expect(redactUrl('http://:s3cret@host:5984/')).not.toContain('s3cret');
  });

  it('leaves a URL without credentials as it is', () => {
    expect(redactUrl('https://couch.example.com/')).toBe(
      'https://couch.example.com/'
    );
  });

  it('accepts a URL object', () => {
    const url = new URL('http://admin:s3cret@host:5984/');
    expect(redactUrl(url)).not.toContain('s3cret');
  });

  it('masks everything when the input is not a URL', () => {
    expect(redactUrl('not a url with s3cret')).toBe('***');
  });
});
