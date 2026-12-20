import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { uniMock } from './helpers/uni';
import { resolveApiBaseUrl, resolveBuiltinApiBaseUrl, resolveServerUrl } from '@/utils/server';

beforeEach(() => {
  uniMock.reset();
});

test('resolveServerUrl / resolveBuiltinApiBaseUrl：空存储且 import.meta.env 缺失时不抛错', () => {
  assert.equal(resolveServerUrl(), '');
  assert.equal(resolveApiBaseUrl(), '');
  assert.equal(resolveBuiltinApiBaseUrl(), '');
});
