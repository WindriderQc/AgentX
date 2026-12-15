'use strict';

const { memoryPublicationsDb } = require('../helpers/memoryPublications');
const { mongoPublications } = require('../../src/services/vectorStore/documentPublications');
const { databaseUri } = require('../../config/db');

jest.mock('mongoose', () => ({ connection: {}, mongo: { MongoClient: jest.fn() } }));
const { MongoClient } = require('mongoose').mongo;

test('a standalone writer coordinates with the server and closes its client even on conflict', async () => {
  const shared = memoryPublicationsDb();
  const close = jest.fn();
  MongoClient.mockImplementation(() => ({ connect: async () => {}, db: () => shared, close }));
  const server = mongoPublications('synthetic', () => shared);
  const standalone = mongoPublications('synthetic');
  expect(await standalone.generation()).toBeUndefined();

  await server.run('doc', async () => {
    await expect(standalone.run('doc', () => { throw new Error('should not enter'); }))
      .rejects.toMatchObject({ code: 'RAG_DOCUMENT_CHANGED' });
  });
  const generation = await server.generation();
  await standalone.run('doc', renew => renew());
  expect(await server.generation()).not.toBe(generation);
  expect(MongoClient).toHaveBeenCalledWith(databaseUri(), expect.objectContaining({ maxPoolSize: 1 }));
  expect(close).toHaveBeenCalledTimes(2);
});

test('standalone Mongo failure releases resources and never admits a write', async () => {
  const close = jest.fn();
  MongoClient.mockImplementation(() => ({ connect: async () => { throw new Error('offline'); }, close }));
  const write = jest.fn();
  await expect(mongoPublications('synthetic').run('doc', write)).rejects.toThrow('offline');
  expect(write).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(1);
});

test('the standalone URI respects the same test database boundary as the server', () => {
  const environment = jest.replaceProperty(process, 'env', {
    ...process.env, NODE_ENV: 'test', MONGODB_URI: 'production', MONGODB_URI_TEST: 'test'
  });
  try {
    expect(databaseUri()).toBe('test');
  } finally {
    environment.restore();
  }
});
