import { describe, expect, it } from 'vitest';
import { body, createTestApi, signInStaff, signInTrainee, type TestClient, withDb } from './helpers';
import { newField, submitApplication } from './seed';

/**
 * Q34 (owner, 2026-11-30): a trainee edits their own submitted application with the same form and validation, only
 * before HR accepts it (while it awaits HR's decision: Submitted or UnderReview). Afterwards it is read-only, and the
 * API refuses every edit. The shared profile changes only while none of the trainee's applications is Accepted.
 * Synthetic data only.
 */
const api = createTestApi();

const EDIT = {
  fullName: 'Edited Name',
  phone: '111-1111',
  university: 'Edited University',
  major: 'Edited Major',
  studyYear: 'Third year',
  availableFrom: '2032-02-01',
  availableTo: '2032-05-31',
  hours: '300',
  mandatoryForUniversity: 'false',
};
const formOf = (values: Record<string, string>) => {
  const form = new FormData();
  for (const [name, value] of Object.entries(values)) form.append(name, value);
  return form;
};
/** The same session from a new client address (the edit is rate-limited per address, as the submission). */
const fresh = (client: TestClient) => {
  const next = api.client();
  for (const [k, v] of client.cookies) next.cookies.set(k, v);
  return next;
};
const edit = (client: TestClient, id: string, values: Record<string, string>) =>
  fresh(client).put(`/api/trainee/applications/${id}`, formOf(values));

const row = (id: string) =>
  withDb((db) =>
    db.query<{
      field_id: string;
      status: string;
      available_from: string;
      available_to: string;
      hours: number;
      mandatory_for_university: boolean;
      trainee_id: string;
      decided_by_id: string | null;
      full_name: string;
      university: string;
      phone: string;
    }>(
      `SELECT a.field_id, a.status, a.available_from::text, a.available_to::text, a.hours, a.mandatory_for_university,
              a.trainee_id, a.decided_by_id, t.full_name, t.university, t.phone
         FROM training_applications a JOIN trainees t ON t.id = a.trainee_id WHERE a.id = $1`,
      [id],
    ),
  ).then((r) => r.rows[0]!);

async function setup() {
  const admin = await signInStaff(api, 'Admin');
  const hr = await signInStaff(api, 'HR');
  const trainee = await signInTrainee(api);
  const field = (await newField(admin.client)).id;
  const other = (await newField(admin.client)).id;
  const applicationId = await submitApplication(trainee.client, field, 'Original Name');
  return { admin, hr, trainee, field, other, applicationId };
}

describe('Q34: editing a submitted application before HR accepts it', () => {
  it('the owner trainee saves the whole form (request and profile) while Submitted and while UnderReview', async () => {
    const s = await setup();
    const saved = await edit(s.trainee.client, s.applicationId, { ...EDIT, fieldId: s.other });
    expect(saved.status).toBe(200);
    expect(await row(s.applicationId)).toMatchObject({
      field_id: s.other,
      status: 'Submitted',
      available_from: '2032-02-01',
      available_to: '2032-05-31',
      hours: 300,
      mandatory_for_university: false,
      full_name: 'Edited Name',
      university: 'Edited University',
      phone: '111-1111',
    });
    // The status board shows the saved values.
    const board = await body<{ id: string; hours: number; field: { id: string } }[]>(
      await s.trainee.client.get('/api/trainee/applications'),
    );
    expect(board.find((a) => a.id === s.applicationId)).toMatchObject({ hours: 300, field: { id: s.other } });
    const profile = await body<{ fullName: string; university: string }>(
      await s.trainee.client.get('/api/trainee/profile'),
    );
    expect(profile).toMatchObject({ fullName: 'Edited Name', university: 'Edited University' });

    expect((await s.hr.client.post(`/api/hr/applications/${s.applicationId}/review`)).status).toBe(200);
    expect((await edit(s.trainee.client, s.applicationId, { ...EDIT, fieldId: s.field, hours: '120' })).status).toBe(
      200,
    );
    expect(await row(s.applicationId)).toMatchObject({ status: 'UnderReview', hours: 120, field_id: s.field });
    // Audited automatically, with the trainee as the actor.
    const { rows } = await withDb((db) =>
      db.query<{ actor_id: string }>(
        "SELECT actor_id FROM audit_logs WHERE table_name = 'training_applications' AND operation = 'UPDATE' AND entity_id = $1::text ORDER BY id",
        [s.applicationId],
      ),
    );
    expect(rows.map((r) => r.actor_id)).toContain(s.trainee.user.id);
  });

  it('once accepted (or rejected), every edit is refused (409) and nothing changes', async () => {
    const accepted = await setup();
    expect((await accepted.hr.client.post(`/api/hr/applications/${accepted.applicationId}/accept`)).status).toBe(200);
    const before = await row(accepted.applicationId);
    const refused = await edit(accepted.trainee.client, accepted.applicationId, { ...EDIT, fieldId: accepted.other });
    expect(refused.status).toBe(409);
    expect((await body<{ code: string }>(refused)).code).toBe('application.not_editable');
    // Without the profile too.
    const { fullName: _n, phone: _p, university: _u, major: _m, studyYear: _y, ...request } = EDIT;
    expect(
      (await edit(accepted.trainee.client, accepted.applicationId, { ...request, fieldId: accepted.field })).status,
    ).toBe(409);
    expect(await row(accepted.applicationId)).toEqual(before);

    const rejected = await setup();
    expect(
      (await rejected.hr.client.post(`/api/hr/applications/${rejected.applicationId}/reject`, { reason: 'Synthetic' }))
        .status,
    ).toBe(200);
    const rejectedBefore = await row(rejected.applicationId);
    const refusedRejected = await edit(rejected.trainee.client, rejected.applicationId, {
      ...EDIT,
      fieldId: rejected.other,
    });
    expect(refusedRejected.status).toBe(409);
    expect((await body<{ code: string }>(refusedRejected)).code).toBe('application.not_editable');
    expect(await row(rejected.applicationId)).toEqual(rejectedBefore);
  });

  it("only the owner trainee: another trainee's or a missing application is 404; staff 403; signed out 401", async () => {
    const s = await setup();
    const before = await row(s.applicationId);
    const intruder = await signInTrainee(api);
    expect((await edit(intruder.client, s.applicationId, { ...EDIT, fieldId: s.field })).status).toBe(404);
    expect((await edit(s.trainee.client, crypto.randomUUID(), { ...EDIT, fieldId: s.field })).status).toBe(404);
    for (const staff of [s.hr, s.admin, await signInStaff(api, 'Employee')]) {
      expect((await edit(staff.client, s.applicationId, { ...EDIT, fieldId: s.field })).status).toBe(403);
    }
    expect((await edit(api.client(), s.applicationId, { ...EDIT, fieldId: s.field })).status).toBe(401);
    expect(await row(s.applicationId)).toEqual(before);
  });

  it('direct API bypass: status, decision, owner and attachments cannot be changed; JSON is refused', async () => {
    const s = await setup();
    const intruder = await signInTrainee(api);
    const forged = await edit(s.trainee.client, s.applicationId, {
      ...EDIT,
      fieldId: s.field,
      status: 'Accepted',
      decidedById: s.hr.user.id,
      decided_by_id: s.hr.user.id,
      traineeId: intruder.user.id,
      trainee_id: intruder.user.id,
    });
    expect(forged.status).toBe(200);
    expect(await row(s.applicationId)).toMatchObject({
      status: 'Submitted',
      decided_by_id: null,
      trainee_id: s.trainee.user.id,
    });
    const withFile = formOf({ ...EDIT, fieldId: s.field });
    withFile.append('cv', new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'cv.pdf', { type: 'application/pdf' }));
    const files = await fresh(s.trainee.client).put(`/api/trainee/applications/${s.applicationId}`, withFile);
    expect(files.status).toBe(400);
    expect((await body<{ code: string }>(files)).code).toBe('application.attachments_not_editable');
    expect(
      (await fresh(s.trainee.client).put(`/api/trainee/applications/${s.applicationId}`, { hours: 1 })).status,
    ).toBe(415);
    const { rows } = await withDb((db) =>
      db.query('SELECT 1 FROM application_attachments WHERE application_id = $1', [s.applicationId]),
    );
    expect(rows.length).toBe(1); // the submitted CV only
  });

  it('the submission validation applies unchanged', async () => {
    const s = await setup();
    const before = await row(s.applicationId);
    const cases: [Record<string, string>, string][] = [
      [{ availableFrom: '2032-06-01', availableTo: '2032-05-01' }, 'application.invalid_period'],
      [{ availableFrom: 'not-a-date' }, 'validation.required'],
      [{ hours: '0' }, 'validation.range'],
      [{ hours: '2.5' }, 'validation.range'],
      [{ mandatoryForUniversity: 'maybe' }, 'validation.required'],
      [{ fieldId: 'nope' }, 'validation.required'],
      [{ fullName: '   ' }, 'validation.required'],
    ];
    for (const [change, code] of cases) {
      const r = await edit(s.trainee.client, s.applicationId, { ...EDIT, fieldId: s.field, ...change });
      expect(r.status, JSON.stringify(change)).toBe(400);
      expect((await body<{ code: string }>(r)).code, JSON.stringify(change)).toBe(code);
    }
    // A new field must be open; the application's own field may be kept even if it was closed since.
    await withDb((db) => db.query('UPDATE fields SET is_active = false WHERE id = ANY($1)', [[s.other, s.field]]));
    const closed = await edit(s.trainee.client, s.applicationId, { ...EDIT, fieldId: s.other });
    expect((await body<{ code: string }>(closed)).code).toBe('application.field_unavailable');
    expect(await row(s.applicationId)).toEqual(before);
    expect((await edit(s.trainee.client, s.applicationId, { ...EDIT, fieldId: s.field })).status).toBe(200);
  });

  it('the shared profile is locked once any application of the trainee is accepted; the pending request stays editable', async () => {
    const s = await setup();
    expect((await s.hr.client.post(`/api/hr/applications/${s.applicationId}/accept`)).status).toBe(200);
    const pending = await submitApplication(s.trainee.client, s.field, 'Ignored');
    const locked = await edit(s.trainee.client, pending, { ...EDIT, fieldId: s.field });
    expect(locked.status).toBe(409);
    expect((await body<{ code: string }>(locked)).code).toBe('application.profile_locked');
    const { fullName: _n, phone: _p, university: _u, major: _m, studyYear: _y, ...request } = EDIT;
    expect((await edit(s.trainee.client, pending, { ...request, fieldId: s.field })).status).toBe(200);
    // The accepted training's profile (the certificate's name and university source) is unchanged.
    expect(await row(s.applicationId)).toMatchObject({ full_name: 'Original Name', university: 'Example University' });
    expect(await row(pending)).toMatchObject({ hours: 300, status: 'Submitted' });
  });

  it('race: an acceptance committed while the edit waits makes the edit fail (409) with nothing changed', async () => {
    const s = await setup();
    const before = await row(s.applicationId);
    await withDb(async (db) => {
      await db.query('BEGIN');
      await db.query("SELECT set_config('ims.actor_type', 'Staff', true), set_config('ims.actor_id', $1, true)", [
        s.hr.user.id,
      ]);
      await db.query(
        "UPDATE training_applications SET status = 'Accepted', decided_at = now(), decided_by_id = $2 WHERE id = $1",
        [s.applicationId, s.hr.user.id],
      );
      const pending = edit(s.trainee.client, s.applicationId, { ...EDIT, fieldId: s.other }); // blocks on the lock
      await new Promise((resolve) => setTimeout(resolve, 500));
      await db.query('COMMIT');
      expect((await pending).status).toBe(409);
    });
    expect(await row(s.applicationId)).toMatchObject({
      ...before,
      status: 'Accepted',
      decided_by_id: s.hr.user.id,
    });
  });

  it('race: a rejection committed while the edit waits makes the edit fail (409) with nothing changed', async () => {
    const s = await setup();
    const before = await row(s.applicationId);
    await withDb(async (db) => {
      await db.query('BEGIN');
      await db.query("SELECT set_config('ims.actor_type', 'Staff', true), set_config('ims.actor_id', $1, true)", [
        s.hr.user.id,
      ]);
      await db.query(
        "UPDATE training_applications SET status = 'Rejected', decided_at = now(), decided_by_id = $2, rejection_reason = 'Synthetic' WHERE id = $1",
        [s.applicationId, s.hr.user.id],
      );
      const pending = edit(s.trainee.client, s.applicationId, { ...EDIT, fieldId: s.other }); // blocks on the lock
      await new Promise((resolve) => setTimeout(resolve, 500));
      await db.query('COMMIT');
      expect((await pending).status).toBe(409);
    });
    expect(await row(s.applicationId)).toMatchObject({ ...before, status: 'Rejected', decided_by_id: s.hr.user.id });
  });

  it('race: concurrent HR acceptance and trainee saves never leave an edit after the acceptance', async () => {
    for (let i = 0; i < 4; i++) {
      const s = await setup();
      const [accept, save] = await Promise.all([
        s.hr.client.post(`/api/hr/applications/${s.applicationId}/accept`),
        edit(s.trainee.client, s.applicationId, { ...EDIT, fieldId: s.other }),
      ]);
      expect(accept.status).toBe(200);
      expect([200, 409]).toContain(save.status);
      const after = await row(s.applicationId);
      expect(after.status).toBe('Accepted');
      expect(after.hours).toBe(save.status === 200 ? 300 : 240);
      // Audit order: a successful edit was committed before the acceptance.
      const { rows } = await withDb((db) =>
        db.query<{ new_values: Record<string, unknown> }>(
          "SELECT new_values FROM audit_logs WHERE table_name = 'training_applications' AND operation = 'UPDATE' AND entity_id = $1::text ORDER BY id",
          [s.applicationId],
        ),
      );
      const acceptedAt = rows.findIndex((r) => r.new_values.status === 'Accepted');
      const editedAt = rows.findIndex((r) => r.new_values.hours === 300);
      if (save.status === 200) expect(editedAt).toBeLessThan(acceptedAt);
      else expect(editedAt).toBe(-1);
    }
  });
});
