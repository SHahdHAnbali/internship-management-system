import { describe, expect, it } from 'vitest';
import {
  body,
  COMPANY_DOMAIN,
  createTestApi,
  seedEmployee,
  signInStaff,
  signInTrainee,
  uniqueEmail,
  withDb,
} from './helpers';

/**
 * Phase 2B (owner decisions): an employee's department is shown to its owner (My profile, `GET /api/staff/profile`) and
 * set by Admins only (`PUT /api/admin/users/:id/department`), an Admin's own department included. The role rules (no
 * own role change, at least one Admin) are untouched. No migration: the column already exists.
 */
const api = createTestApi();

const departmentOf = async (id: string) =>
  (
    await withDb((db) =>
      db.query<{ department: string | null; role: string }>('SELECT department, role FROM employees WHERE id = $1', [
        id,
      ]),
    )
  ).rows[0]!;
const setDepartment = (id: string, department: string | null) =>
  withDb(async (db) => {
    await db.query('BEGIN');
    await db.query("SELECT set_config('ims.actor_type', 'System', true)");
    await db.query('UPDATE employees SET department = $1 WHERE id = $2', [department, id]);
    await db.query('COMMIT');
  });

describe('GET /api/staff/profile: the signed-in staff member’s own department', () => {
  it.each(['Admin', 'HR', 'Employee'] as const)(
    '%s reads their own department, and null when none is set',
    async (role) => {
      const staff = await signInStaff(api, role);
      expect(await body(await staff.client.get('/api/staff/profile'))).toEqual({ department: null });
      await setDepartment(staff.user.id, `${role} Department`);
      const response = await staff.client.get('/api/staff/profile');
      expect(response.status).toBe(200);
      expect(await body(response)).toEqual({ department: `${role} Department` });
    },
  );

  it('each staff member sees only their own; no account id is accepted', async () => {
    const a = await signInStaff(api, 'Employee');
    const b = await signInStaff(api, 'HR');
    await setDepartment(a.user.id, 'Alpha');
    await setDepartment(b.user.id, 'Beta');
    expect(await body(await a.client.get('/api/staff/profile'))).toEqual({ department: 'Alpha' });
    expect(await body(await b.client.get('/api/staff/profile'))).toEqual({ department: 'Beta' });
    // Neither a query parameter nor a path id reaches another account.
    expect(await body(await a.client.get(`/api/staff/profile?id=${b.user.id}`))).toEqual({ department: 'Alpha' });
    expect((await a.client.get(`/api/staff/profile/${b.user.id}`)).status).toBe(404);
  });

  it('a trainee, a Google account without a staff role and a signed-out visitor are refused', async () => {
    const trainee = await signInTrainee(api);
    expect((await trainee.client.get('/api/staff/profile')).status).toBe(403);

    const google = api.client();
    const email = uniqueEmail('other.example');
    const signedIn = await google.post('/api/auth/staff/google', {
      idToken: await api.google.issue(email, 'other.example'),
    });
    expect(signedIn.status).toBe(200);
    expect((await google.get('/api/staff/profile')).status).toBe(403);

    expect((await api.client().get('/api/staff/profile')).status).toBe(401);
  });

  it('leaves GET /api/auth/me unchanged (no department in the session answer)', async () => {
    const staff = await signInStaff(api, 'HR');
    await setDepartment(staff.user.id, 'Hidden from me');
    expect(Object.keys(await body(await staff.client.get('/api/auth/me'))).sort()).toEqual([
      'email',
      'id',
      'name',
      'role',
    ]);
  });
});

describe('PUT /api/admin/users/:id/department (Admin only)', () => {
  it('an Admin sets another staff member’s department, trimmed; the role is unchanged; it reads back', async () => {
    const employee = await seedEmployee(uniqueEmail(COMPANY_DOMAIN), 'HR');
    const admin = await signInStaff(api, 'Admin');
    const response = await admin.client.put(`/api/admin/users/${employee.id}/department`, {
      department: '  Engineering  ',
    });
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({
      id: employee.id,
      fullName: 'New Employee',
      email: employee.email,
      department: 'Engineering',
      role: 'HR',
    });
    expect(await departmentOf(employee.id)).toEqual({ department: 'Engineering', role: 'HR' });
    const listed = await body<{ id: string; department: string | null }[]>(await admin.client.get('/api/admin/users'));
    expect(listed.find((u) => u.id === employee.id)?.department).toBe('Engineering');
  });

  it('an Admin sets their OWN department, and still cannot change their own role', async () => {
    const admin = await signInStaff(api, 'Admin');
    const own = await admin.client.put(`/api/admin/users/${admin.user.id}/department`, { department: 'Operations' });
    expect(own.status).toBe(200);
    expect(await departmentOf(admin.user.id)).toEqual({ department: 'Operations', role: 'Admin' });
    expect(await body(await admin.client.get('/api/staff/profile'))).toEqual({ department: 'Operations' });

    const role = await admin.client.put(`/api/admin/users/${admin.user.id}/role`, { role: 'HR' });
    expect(role.status).toBe(403);
    expect((await body(role)).code).toBe('employee.self_role_change');
    expect((await departmentOf(admin.user.id)).role).toBe('Admin');
  });

  it('empty or whitespace clears it (null); null clears it', async () => {
    const employee = await seedEmployee();
    const admin = await signInStaff(api, 'Admin');
    await setDepartment(employee.id, 'Sales');
    expect((await admin.client.put(`/api/admin/users/${employee.id}/department`, { department: '   ' })).status).toBe(
      200,
    );
    expect((await departmentOf(employee.id)).department).toBeNull();
    await setDepartment(employee.id, 'Sales');
    expect((await admin.client.put(`/api/admin/users/${employee.id}/department`, { department: null })).status).toBe(
      200,
    );
    expect((await departmentOf(employee.id)).department).toBeNull();
  });

  it.each([
    ['more than 200 characters', { department: 'x'.repeat(201) }],
    ['a number', { department: 42 }],
    ['an unknown property', { department: 'Sales', role: 'Admin' }],
    ['no department property', {}],
  ])('refuses %s with 400 and changes nothing', async (_case, request) => {
    const employee = await seedEmployee();
    const admin = await signInStaff(api, 'Admin');
    await setDepartment(employee.id, 'Before');
    const response = await admin.client.put(`/api/admin/users/${employee.id}/department`, request);
    expect(response.status).toBe(400);
    expect(await departmentOf(employee.id)).toEqual({ department: 'Before', role: 'Employee' });
  });

  it('accepts exactly 200 characters after trimming', async () => {
    const employee = await seedEmployee();
    const admin = await signInStaff(api, 'Admin');
    const longest = 'd'.repeat(200);
    const response = await admin.client.put(`/api/admin/users/${employee.id}/department`, {
      department: ` ${longest} `,
    });
    expect(response.status).toBe(200);
    expect((await departmentOf(employee.id)).department).toBe(longest);
  });

  it('an unknown account is 404', async () => {
    const admin = await signInStaff(api, 'Admin');
    const response = await admin.client.put(`/api/admin/users/${crypto.randomUUID()}/department`, {
      department: 'Sales',
    });
    expect(response.status).toBe(404);
  });

  it.each(['HR', 'Employee'] as const)('%s is refused (403) and nothing changes', async (role) => {
    const target = await seedEmployee();
    await setDepartment(target.id, 'Before');
    const staff = await signInStaff(api, role);
    for (const id of [target.id, staff.user.id]) {
      expect((await staff.client.put(`/api/admin/users/${id}/department`, { department: 'Mine' })).status).toBe(403);
    }
    expect((await departmentOf(target.id)).department).toBe('Before');
    expect((await departmentOf(staff.user.id)).department).toBeNull();
  });

  it('a trainee is refused (403); a signed-out visitor is 401; nothing changes', async () => {
    const target = await seedEmployee();
    await setDepartment(target.id, 'Before');
    const trainee = await signInTrainee(api);
    expect((await trainee.client.put(`/api/admin/users/${target.id}/department`, { department: 'X' })).status).toBe(
      403,
    );
    expect((await api.client().put(`/api/admin/users/${target.id}/department`, { department: 'X' })).status).toBe(401);
    expect((await departmentOf(target.id)).department).toBe('Before');
  });

  it('a caller demoted from Admin meanwhile is refused (re-checked under the locks)', async () => {
    const target = await seedEmployee();
    const admin = await signInStaff(api, 'Admin');
    await withDb((db) => db.query("UPDATE employees SET role = 'HR' WHERE id = $1", [admin.user.id]));
    expect((await admin.client.put(`/api/admin/users/${target.id}/department`, { department: 'X' })).status).toBe(403);
    expect((await departmentOf(target.id)).department).toBeNull();
  });

  it('concurrent changes run one at a time, each against the latest row', async () => {
    const target = await seedEmployee();
    const a = await signInStaff(api, 'Admin');
    const b = await signInStaff(api, 'Admin');
    const [first, second] = await Promise.all([
      a.client.put(`/api/admin/users/${target.id}/department`, { department: 'One' }),
      b.client.put(`/api/admin/users/${target.id}/department`, { department: 'Two' }),
    ]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(['One', 'Two']).toContain((await departmentOf(target.id)).department);
  });

  it('the last-Admin rule still holds after department changes', async () => {
    const admin = await signInStaff(api, 'Admin');
    await admin.client.put(`/api/admin/users/${admin.user.id}/department`, { department: 'Board' });
    const other = await signInStaff(api, 'Admin');
    // Another Admin may demote this one only while an Admin remains; the department plays no part in it.
    const demote = await other.client.put(`/api/admin/users/${admin.user.id}/role`, { role: 'Employee' });
    expect(demote.status).toBe(200);
    expect((await departmentOf(admin.user.id)).department).toBe('Board');
  });
});

describe('audit: a department change is recorded and described without its values', () => {
  it('the viewer says "department changed" and never returns the department itself', async () => {
    const employee = await seedEmployee();
    const admin = await signInStaff(api, 'Admin');
    const secret = `Dept-${crypto.randomUUID()}`;
    expect((await admin.client.put(`/api/admin/users/${employee.id}/department`, { department: secret })).status).toBe(
      200,
    );

    const stored = await withDb((db) =>
      db.query<{ new_values: Record<string, unknown> }>(
        "SELECT new_values FROM audit_logs WHERE table_name = 'employees' AND operation = 'UPDATE' AND entity_id = $1",
        [employee.id],
      ),
    );
    expect(stored.rows.map((r) => Object.keys(r.new_values))).toEqual([['department']]);

    const query = new URLSearchParams({ table: 'employees', operation: 'UPDATE', actorId: admin.user.id });
    const response = await admin.client.get(`/api/admin/audit-logs?${query}`);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(secret);
    const { entries } = JSON.parse(text) as {
      entries: { entityId: string; description: { event: string; params?: unknown } }[];
    };
    const entry = entries.find((e) => e.entityId === employee.id);
    expect(entry?.description).toEqual({ event: 'employee.departmentChanged' });
  });

  it('a role change is still described as a role change', async () => {
    const employee = await seedEmployee();
    const admin = await signInStaff(api, 'Admin');
    await admin.client.put(`/api/admin/users/${employee.id}/role`, { role: 'HR' });
    const query = new URLSearchParams({ table: 'employees', operation: 'UPDATE', actorId: admin.user.id });
    const { entries } = await body<{ entries: { entityId: string; description: unknown }[] }>(
      await admin.client.get(`/api/admin/audit-logs?${query}`),
    );
    expect(entries.find((e) => e.entityId === employee.id)?.description).toEqual({
      event: 'employee.roleChanged',
      params: { fromRole: 'Employee', toRole: 'HR' },
    });
  });
});
