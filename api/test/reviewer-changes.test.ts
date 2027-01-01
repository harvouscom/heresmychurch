import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../../supabase/functions/make-server-283d8046/app.ts';
import * as kv from '../../supabase/functions/make-server-283d8046/kv.ts';
import { queryAuditByChurch } from '../../supabase/functions/make-server-283d8046/audit.ts';
import { hqRequest } from '../hq';
import { startHarness, type Harness } from './harness';

let h: Harness;
let place: { lat: string; lon: string } | null;
const ask = async (path: string, body?: unknown) => {
  const res = await app.fetch(hqRequest(new Request(`https://api.test${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))!);
  return { status: res.status, body: (await res.json()) as any };
};
const listed = async () => (await kv.get('churches:US:TX')) as any[];
const one = async (id = 'TX-501') => (await listed()).find((c) => c.id === id);

beforeAll(async () => { h = await startHarness({ LEGACY_MODERATOR_KEY: 'off' }); });
beforeEach(async () => {
  place = { lat: '30.25', lon: '-97.75' };
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: any, init: any) => (String(input?.url ?? input).includes('nominatim') ? Response.json(place ? [place] : []) : real(input, init)));
  await kv.set('churches:US:TX', [
    { id: 'TX-501', shortId: '50100000', name: 'Old Chapel', address: '1 Main St', city: 'Austin', state: 'TX', lat: 30.2, lng: -97.7, phone: '5125550100', languages: ['English', 'Spanish'] },
  ]);
  await kv.del('suggestions:TX-501');
  await h.db.prepare('DELETE FROM hidden_churches').run();
});
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => { await h.flush(); await h.mf.dispose(); });

describe('a reviewer changing a church', () => {
  it('reads it as the form holds it', async () => {
    const { body } = await ask('/moderate/church/TX-501');
    expect(body.church).toMatchObject({ id: 'TX-501', shortId: '50100000', country: 'US', state: 'TX', claimed: false });
    expect(body.church.fields).toMatchObject({ name: 'Old Chapel', languages: 'English, Spanish', website: '' });
    expect((await ask('/moderate/church/TX-999')).status).toBe(404);
  });
  it('writes several fields at once, empties one, drops proposals they answer, and can be put back', async () => {
    await kv.set('suggestions:TX-501', { churchId: 'TX-501', submissions: [{ ip: '1', field: 'name', value: 'Wrong', timestamp: Date.now(), source: 'suggestion' }, { ip: '1', field: 'website', value: 'https://a.example', timestamp: Date.now(), source: 'suggestion' }] });
    const edit = await ask('/moderate/church/edit', { churchId: 'TX-501', fields: { name: 'New Chapel', phone: '', languages: 'English' }, was: { name: 'Old Chapel', phone: '5125550100' } });
    expect(edit.status).toBe(200);
    expect(await one()).toMatchObject({ name: 'New Chapel', languages: ['English'] });
    expect((await one()).phone).toBeUndefined();
    expect((await kv.get('suggestions:TX-501')).submissions.map((s: any) => s.field)).toEqual(['website']);
    const { before, after } = edit.body;
    expect((await ask('/moderate/church/edit', { churchId: 'TX-501', fields: before, was: after })).status).toBe(200);
    expect(await one()).toMatchObject({ name: 'Old Chapel', languages: ['English', 'Spanish'] });
    expect((await one()).phone).toContain('555');
    await h.flush();
    expect((await queryAuditByChurch('TX-501')).some((r: any) => r.source === 'reviewer_edit')).toBe(true);
  });
  it('writes nothing when a field changed since the form opened', async () => {
    const r = await ask('/moderate/church/edit', { churchId: 'TX-501', fields: { name: 'B', city: 'x' }, was: { name: 'Something else' } });
    expect(r.status).toBe(409);
    expect((await one()).name).toBe('Old Chapel');
  });
  it('moves the pin with the address, keeps it when only the street is unknown, and takes one by hand', async () => {
    const address = (o: object) => JSON.stringify({ address: '9 Oak St', city: 'Austin', state: 'TX', ...o });
    await ask('/moderate/church/edit', { churchId: 'TX-501', fields: { address: address({}) } });
    expect(await one()).toMatchObject({ address: '9 Oak St', lat: 30.25, lng: -97.75 });
    place = null;
    const kept = await ask('/moderate/church/edit', { churchId: 'TX-501', fields: { address: address({ address: '10 Oak St' }) } });
    expect(kept.body.note).toContain('pin stayed');
    expect(await one()).toMatchObject({ address: '10 Oak St', lat: 30.25 });
    expect((await ask('/moderate/church/edit', { churchId: 'TX-501', fields: { address: address({ city: 'Dallas' }) } })).status).toBe(400);
    await ask('/moderate/church/edit', { churchId: 'TX-501', fields: { address: address({ city: 'Dallas', lat: 32.78, lng: -96.8 }) } });
    expect(await one()).toMatchObject({ city: 'Dallas', lat: 32.78, lng: -96.8 });
  });
  it('says what an approval changed, so it can be undone', async () => {
    await kv.set('suggestions:TX-501', { churchId: 'TX-501', submissions: [{ ip: '1', field: 'name', value: 'Newer Chapel', timestamp: Date.now(), source: 'suggestion', needsModeration: true }] });
    const r = await ask('/moderate/approve/suggestion', { churchId: 'TX-501', field: 'name', value: 'Newest Chapel' });
    expect(r.body).toMatchObject({ before: 'Old Chapel', after: 'Newest Chapel' });
  });
  it('adds a church, after showing ones like it', async () => {
    const church = { name: 'Old Chapel', address: '1 Main St', city: 'Austin', state: 'tx', email: 'hi@old.example', languages: 'English, Korean' };
    place = { lat: '30.2001', lon: '-97.7001' };
    const first = await ask('/moderate/church/add', church);
    expect(first.body.similar[0]).toMatchObject({ id: 'TX-501' });
    expect(await listed()).toHaveLength(1);
    const added = await ask('/moderate/church/add', { ...church, name: 'Old Chapel North', confirmAdd: true });
    expect(added.body.church.fields).toMatchObject({ name: 'Old Chapel North', email: 'hi@old.example', languages: 'English, Korean' });
    expect(await kv.get(`suggestions:${added.body.church.id}`)).toBeFalsy();
    place = null;
    expect((await ask('/moderate/church/add', { ...church, confirmAdd: true })).body).toMatchObject({ field: 'address' });
    expect((await ask('/moderate/church/add', { ...church, state: 'ZZ' })).body).toMatchObject({ field: 'state' });
  });
  it('takes one off the map and puts it back', async () => {
    expect((await ask('/moderate/church/hide', { churchId: 'TX-501', reason: 'because' })).status).toBe(400);
    expect((await ask('/moderate/church/hide', { churchId: 'TX-501', reason: 'reportDuplicate' })).status).toBe(200);
    expect(await listed()).toEqual([]);
    expect((await ask('/moderate/church/TX-501')).body.church).toMatchObject({ hidden: 'reportDuplicate' });
    expect((await ask('/moderate/hidden')).body.hidden).toHaveLength(1);
    expect((await ask('/moderate/restore', { churchId: 'TX-501' })).status).toBe(200);
    expect(await listed()).toHaveLength(1);
  });
});
