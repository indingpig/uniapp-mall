import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { uniMock } from './helpers/uni';
import { storage } from '@/utils/storage';

beforeEach(() => {
  uniMock.reset();
});

test('storage.get：未命中键（真机返回空串）归一为 null', () => {
  assert.equal(storage.get<string>('missing-key'), null);
});

test('storage.get：空串值归一为 null，非空值原样返回', () => {
  uniMock.seed('empty', '');
  uniMock.seed('value', 'ok');
  assert.equal(storage.get<string>('empty'), null);
  assert.equal(storage.get<string>('value'), 'ok');
});
