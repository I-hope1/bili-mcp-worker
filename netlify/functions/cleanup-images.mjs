import { getStore } from '@netlify/blobs';
import { deleteExpiredImages } from '../../src/netlify-blobs-adapter.js';

export default async function cleanupImages() {
  await deleteExpiredImages(getStore({ name: 'bili-mcp-kv', consistency: 'strong' }));
}

export const config = { schedule: '@hourly' };
