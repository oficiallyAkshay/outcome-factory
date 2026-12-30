import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROUTES } from '../src/trial-reader.mjs';

test('the reader replay compares every route of the window, the meters included', () => {
  for (const r of ['/api/tickets', '/api/questions', '/api/runs', '/api/stats', '/api/meters', '/api/cells']) assert.ok(ROUTES.includes(r), r);
});
