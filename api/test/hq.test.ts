import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import app from '../../supabase/functions/make-server-283d8046/app.ts';
import * as kv from '../../supabase/functions/make-server-283d8046/kv.ts';
import { hqRequest } from '../hq';
import { startHarness, type Harness } from './harness';

let h: Harness;
const P = '/make-server-283d8046';
beforeAll(async () => {
  h = await startHarness({ LEGACY_MODERATOR_KEY: 'off' });
  await kv.set('churches:US:TX', []);
});
afterAll(async () => { await h.flush(); await h.mf.dispose(); });

describe('Harvous HQ', () => {
  it('reads the queue with no key, even with the moderator key retired', async () => {
    const res = await app.fetch(hqRequest(new Request('https://api.test/moderate/pending'))!);
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty('pendingSuggestions');
  });
  it('gets past sign-in to decide, keeping the body it sent', async () => {
    const body = JSON.stringify({ churchId: 'TX-none', field: 'phone' });
    const post = () => new Request('https://api.test/moderate/approve/suggestion', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    const res = await app.fetch(hqRequest(post())!);
    expect([400, 401]).not.toContain(res.status);
    expect((await app.fetch(post())).status).toBe(401);
  });
  it('opens nothing else', () => {
    for (const [method, path] of [['GET', '/moderate/operations'], ['POST', '/moderate/config'], ['POST', '/moderate/engine/backfill'], ['GET', '/moderate/church/a/b'], ['POST', '/churches/search'], ['GET', '/moderate/approve/church'], ['GET', `${P}/moderate/pending`], ['GET', '/churches/TX']]) {
      expect(hqRequest(new Request(`https://api.test${path}`, { method }))).toBeNull();
    }
  });
  it('is not something a request can claim for itself', async () => {
    for (const headers of [{ reviewer: 'harvous-hq' }, { 'x-harvous-hq': '1' }, {}] as Record<string, string>[]) {
      expect((await app.fetch(new Request(`https://api.test${P}/moderate/pending`, { headers }))).status).toBe(401);
    }
  });
});
