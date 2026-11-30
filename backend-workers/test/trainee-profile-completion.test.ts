import { describe, expect, it } from 'vitest';
import { body, createTestApi, signInStaff, signInTrainee, type TestClient, withDb } from './helpers';
import { newField, submitApplication } from './seed';

/**
 * Personal-information completion (owner decision, 2026-11-30): a trainee fills a genuinely missing full name and/or
 * university (NULL or only whitespace), also after HR accepted or rejected an application; a recorded value is never
 * replaced; no HR approval. Applications stay as Q34 says. Synthetic data only.
 */
const api = createTestApi();

/** The same session from a new client address (the route is rate-limited per address). */
const fresh = (client: TestClient) => {
  const next = api.client();
  for (const [k, v] of client.cookies) next.cookies.set(k, v);
  return next;
};
const complete = (client: TestClient, payload: unknown) => fresh(client).post('/api/trainee/profile/complete', payload);

const trainee = (id: string) =>
  withDb((db) =>
    db.query<{ full_name: string | null; university: string | null; phone: string | null }>(
      'SELECT full_name, university, phone FROM trainees WHERE id = $1',
      [id],
    ),
  ).then((r) => r.rows[0]!);
const application = (id: string) =>
  withDb((db) =>
    db.query<{ status: string; decided_by_id: string | null; hours: number; field_id: string }>(
      'SELECT status, decided_by_id, hours, field_id FROM training_applications WHERE id = $1',
      [id],
    ),
  ).then((r) => r.rows[0]!);
const setProfile = (id: string, fullName: string | null, university: string | null) =>
  withDb((db) =>
    db.query('UPDATE trainees SET full_name = $2, university = $3 WHERE id = $1', [id, fullName, university]),
  );

async function setup(decision: 'Accepted' | 'Rejected' | null = 'Accepted') {
  const admin = await signInStaff(api, 'Admin');
  const hr = await signInStaff(api, 'HR');
  const t = await signInTrainee(api);
  const applicationId = await submitApplication(t.client, (await newField(admin.client)).id, 'Recorded Name');
  if (decision === 'Accepted') {
    expect((await hr.client.post(`/api/hr/applications/${applicationId}/accept`)).status).toBe(200);
  } else if (decision === 'Rejected') {
    expect((await hr.client.post(`/api/hr/applications/${applicationId}/reject`, { reason: 'Synthetic' })).status).toBe(
      200,
    );
  }
  return { admin, hr, t, applicationId };
}

describe('completing genuinely missing personal information', () => {
  it('after acceptance: university only, then name only; the application is untouched; audited as the trainee', async () => {
    const s = await setup('Accepted');
    const before = await application(s.applicationId);
    await setProfile(s.t.user.id, 'Recorded Name', null);
    expect((await complete(s.t.client, { university: '  New University  ' })).status).toBe(200);
    expect(await trainee(s.t.user.id)).toMatchObject({ full_name: 'Recorded Name', university: 'New University' });

    await setProfile(s.t.user.id, '   ', 'New University'); // whitespace only counts as missing
    expect((await complete(s.t.client, { fullName: 'Completed Name' })).status).toBe(200);
    expect(await trainee(s.t.user.id)).toMatchObject({
      full_name: 'Completed Name',
      university: 'New University',
      phone: '000-0000',
    });
    expect(await application(s.applicationId)).toEqual(before);
    const { rows } = await withDb((db) =>
      db.query<{ actor_id: string }>(
        "SELECT actor_id FROM audit_logs WHERE table_name = 'trainees' AND operation = 'UPDATE' AND entity_id = $1::text ORDER BY id DESC LIMIT 1",
        [s.t.user.id],
      ),
    );
    expect(rows[0]!.actor_id).toBe(s.t.user.id);
    // The board still shows the accepted application, read-only (Q34): an edit is refused.
    const edit = new FormData();
    edit.append('hours', '1');
    expect(
      (await fresh(s.t.client).put(`/api/trainee/applications/${s.applicationId}`, edit)).status,
    ).toBeGreaterThanOrEqual(400);
  });

  it('after rejection, both fields at once', async () => {
    const s = await setup('Rejected');
    await setProfile(s.t.user.id, null, null);
    expect((await complete(s.t.client, { fullName: 'Both Name', university: 'Both University' })).status).toBe(200);
    expect(await trainee(s.t.user.id)).toMatchObject({ full_name: 'Both Name', university: 'Both University' });
    expect((await application(s.applicationId)).status).toBe('Rejected');
  });

  it('a recorded value is never replaced: 409, and a mixed request applies nothing (atomic)', async () => {
    const s = await setup('Accepted');
    for (const payload of [
      { fullName: 'Other' },
      { university: 'Other' },
      { fullName: 'Other', university: 'Other' },
    ]) {
      const r = await complete(s.t.client, payload);
      expect(r.status).toBe(409);
      expect((await body<{ code: string }>(r)).code).toBe('profile.field_already_set');
    }
    await setProfile(s.t.user.id, 'Recorded Name', null);
    const mixed = await complete(s.t.client, { fullName: 'Replacement', university: 'Would Be Missing' });
    expect(mixed.status).toBe(409);
    expect(await trainee(s.t.user.id)).toMatchObject({ full_name: 'Recorded Name', university: null });
  });

  it('validation: blank, whitespace, too long, nothing supplied, unrelated or protected fields, not JSON', async () => {
    const s = await setup('Accepted');
    await setProfile(s.t.user.id, null, null);
    const cases: [unknown, number, string | null][] = [
      [{ fullName: '' }, 400, 'validation.required'],
      [{ university: '   ' }, 400, 'validation.required'],
      [{ fullName: 'x'.repeat(201) }, 400, null],
      [{ university: 'x'.repeat(201) }, 400, null],
      [{}, 400, 'validation.required'],
      [{ fullName: null, university: null }, 400, 'validation.required'],
      [{ fullName: 'A', phone: '1' }, 400, null],
      [{ university: 'A', status: 'Accepted' }, 400, null],
      [{ university: 'A', traineeId: crypto.randomUUID() }, 400, null],
      [{ university: 'A', id: crypto.randomUUID() }, 400, null],
    ];
    for (const [payload, status, code] of cases) {
      const r = await complete(s.t.client, payload);
      expect(r.status, JSON.stringify(payload)).toBe(status);
      if (code) expect((await body<{ code: string }>(r)).code, JSON.stringify(payload)).toBe(code);
    }
    expect(
      (
        await fresh(s.t.client).request('POST', '/api/trainee/profile/complete', 'fullName=A', {
          'content-type': 'application/x-www-form-urlencoded',
        })
      ).status,
    ).toBe(415);
    expect(await trainee(s.t.user.id)).toMatchObject({ full_name: null, university: null, phone: '000-0000' });
    // The exact limit is accepted.
    expect((await complete(s.t.client, { fullName: 'x'.repeat(200) })).status).toBe(200);
  });

  it('only the signed-in trainee, for themselves: other roles 403, signed out 401; another trainee is never affected', async () => {
    const s = await setup('Accepted');
    const other = await setup('Accepted');
    await setProfile(s.t.user.id, 'Recorded Name', null);
    await setProfile(other.t.user.id, 'Other Name', null);
    for (const staff of [s.hr, s.admin, await signInStaff(api, 'Employee')]) {
      expect((await complete(staff.client, { university: 'X' })).status).toBe(403);
    }
    expect((await complete(api.client(), { university: 'X' })).status).toBe(401);
    // A forged identity in the body is refused; the session decides whose profile is completed.
    expect((await complete(s.t.client, { university: 'X', traineeId: other.t.user.id })).status).toBe(400);
    expect((await complete(s.t.client, { university: 'Mine' })).status).toBe(200);
    expect(await trainee(other.t.user.id)).toMatchObject({ university: null });
    expect(await trainee(s.t.user.id)).toMatchObject({ university: 'Mine' });
  });

  it('a trainee who never applied records the profile with the first application, not here', async () => {
    const t = await signInTrainee(api);
    const r = await complete(t.client, { fullName: 'Early', university: 'Early' });
    expect(r.status).toBe(409);
    expect((await body<{ code: string }>(r)).code).toBe('profile.not_recorded');
    expect(await trainee(t.user.id)).toMatchObject({ full_name: null, university: null });
  });

  it('a later application never records the profile, even with a missing name: no replacement after acceptance', async () => {
    const s = await setup('Accepted');
    await setProfile(s.t.user.id, null, 'Recorded University');
    const before = await trainee(s.t.user.id);
    // The application form's profile fields are ignored after the first application (the completion page fills gaps).
    await submitApplication(fresh(s.t.client), (await newField(s.admin.client)).id, 'Forged Name');
    expect(await trainee(s.t.user.id)).toEqual(before);
    const profile = await body<{ recorded: boolean }>(await s.t.client.get('/api/trainee/profile'));
    expect(profile.recorded).toBe(true);
    // The gap is filled through the completion route only, without touching the university.
    expect((await complete(s.t.client, { fullName: 'Completed Name' })).status).toBe(200);
    expect(await trainee(s.t.user.id)).toMatchObject({
      full_name: 'Completed Name',
      university: 'Recorded University',
    });
  });

  it('the first application records the whole profile; a completion racing it never leaves a partial profile', async () => {
    for (let i = 0; i < 3; i++) {
      const admin = await signInStaff(api, 'Admin');
      const t = await signInTrainee(api);
      expect((await body<{ recorded: boolean }>(await t.client.get('/api/trainee/profile'))).recorded).toBe(false);
      const field = (await newField(admin.client)).id;
      const [completion] = await Promise.all([
        complete(t.client, { fullName: 'Racing Name', university: 'Racing University' }),
        submitApplication(fresh(t.client), field, 'First Name'),
      ]);
      // Whatever the order, the profile is the first application's, complete; a completion before it is refused.
      expect([409, 200]).toContain(completion.status);
      const after = await trainee(t.user.id);
      expect(after.phone).toBe('000-0000');
      if (completion.status === 409)
        expect(after).toMatchObject({ full_name: 'First Name', university: 'Example University' });
      else expect.unreachable('the profile was recorded by the application, so nothing was missing');
    }
  });

  it('concurrent completions: exactly one fills the field, the others are refused; the value is never replaced', async () => {
    const s = await setup('Accepted');
    await setProfile(s.t.user.id, 'Recorded Name', null);
    const results = await Promise.all(
      ['First', 'Second', 'Third', 'Fourth'].map((university) => complete(s.t.client, { university })),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409, 409, 409]);
    const winner = ['First', 'Second', 'Third', 'Fourth'][results.findIndex((r) => r.status === 200)];
    expect((await trainee(s.t.user.id)).university).toBe(winner);
  });

  it('shared profile: a pending application and an accepted one both see the completed value; neither changes', async () => {
    const s = await setup('Accepted');
    const pending = await submitApplication(s.t.client, (await newField(s.admin.client)).id, 'Ignored');
    const before = [await application(s.applicationId), await application(pending)];
    await setProfile(s.t.user.id, 'Recorded Name', null);
    expect((await complete(s.t.client, { university: 'Shared University' })).status).toBe(200);
    const profile = await body<{ university: string }>(await s.t.client.get('/api/trainee/profile'));
    expect(profile.university).toBe('Shared University');
    expect([await application(s.applicationId), await application(pending)]).toEqual(before);
  });
});
