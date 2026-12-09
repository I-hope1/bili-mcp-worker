import { getStore } from '@netlify/blobs';
import worker from '../../src/worker.js';
import { createNetlifyBlobsStores } from '../../src/netlify-blobs-adapter.js';

export default async function handler(request) {
  const rawEnv = typeof globalThis.Netlify?.env?.toObject === 'function'
    ? globalThis.Netlify.env.toObject()
    : {};

  const { kv, db } = createNetlifyBlobsStores({
    kvStore: getStore({ name: 'bili-mcp-kv', consistency: 'strong' }),
    memStore: getStore({ name: 'bili-mcp-memories', consistency: 'strong' }),
  });

  const env = {
    ...rawEnv,
    BILI_KV: kv,
    BILI_DB: db,
  };

  return worker.fetch(request, env);
}

export const config = {
  path: '/*',
};
