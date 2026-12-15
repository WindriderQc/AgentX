'use strict';

const { asksActivity, categoryFromState } = require('../../src/services/routing/familyActivity');
const { categoryFor, description, limitation } = require('../../src/services/conversations/familyHandoff');
const host = 'http://localhost:11434';
const now = new Date('2025-01-02T10:00:00Z');
const job = { hosts: [host], principal: 'benchmark-service', kind: 'benchmark', recoveryState: 'MUTATING',
  acquiredAt: new Date(+now - 1000), expiresAt: new Date(+now + 5000) };
const inspect = changes => categoryFromState({ workloads: [{ ...job, ...changes }] }, host, now, { hash: null, resources: [] });

test.each(['BigBrain fait quoi ?', 'À quoi Big Brain est-il occupé ?', 'Pourquoi Big Brain est occupé ?',
  'Peux-tu me dire ce que fait Big Brain ?', 'Que fait Big Brain en ce moment ?', 'What is Big Brain working on?'])(
  'recognizes only a direct current activity question: %s', input => expect(asksActivity(input)).toBe(true));
test.each(['Big Brain fait quoi demain ?', 'Explique ce que fait Big Brain.', 'Dessine Big Brain.',
  'Que fait Big Brain et raconte une histoire ?', 'Why was Big Brain busy?', 'Il fait quoi ?'])(
  'leaves other requests to the dialogue: %s', input => expect(asksActivity(input)).toBe(false));

test.each([{ expiresAt: now }, { acquiredAt: new Date(+now + 1) }, { recoveryState: 'UNKNOWN' },
  { recoveryState: 'VERIFIED' }, { recoveryOwnerId: 'someone' }, { cancellation: {} },
  { hosts: ['http://worker-b:11434'] }])('unverified ownership cannot establish activity %j', changes => {
  expect(inspect(changes)).toBe('unknown');
});
test('reports only recognized reservations and never turns a yielded reservation into active generation', () => {
  expect(inspect({})).toBe('benchmark_reserved');
  expect(inspect({ yieldedAt: new Date(+now - 500) })).toBe('benchmark_reserved');
  expect(inspect({ principal: 'core-local-images', kind: 'images' })).toBe('image_reserved');
  expect(inspect({ principal: 'private-test', kind: 'images' })).toBe('workload_reserved');
  expect(categoryFor({ occupied: false, holder: { type: 'workload', ...job }, cause: 'workload_recovery_required' })).toBe('unknown');
  expect(description('private-test')).not.toMatch(/private|réservé|occupé/);
  expect(limitation('family_primary_required', 'benchmark_reserved')).toBe('Big Brain est réservé pour un test de modèle. Je n’ai pas pu lancer ton dessin.');
  expect(limitation('family_primary_required', 'unknown', 'en')).toBe('I couldn’t start your drawing.');
});
