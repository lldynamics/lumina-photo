import assert from 'node:assert/strict';
import test from 'node:test';
import { newSharePasscodeError } from '../../shared/sharePasscode.js';

test('new share passcodes are optional, trimmed and counted as Unicode scalars', () => {
  assert.ok(newSharePasscodeError('\ufeff1234567'));
  assert.equal(newSharePasscodeError('\u00851234567'), null);
  for (const value of [undefined, '', '  12345678  ', '😀'.repeat(8), 'x'.repeat(256)]) {
    assert.equal(newSharePasscodeError(value), null);
  }
  for (const value of [' ', '   1234567   ', '😀'.repeat(7), '😀'.repeat(129), 'x'.repeat(257)]) {
    assert.ok(newSharePasscodeError(value));
  }
});
