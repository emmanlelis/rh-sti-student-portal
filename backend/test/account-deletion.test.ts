import type { Express } from 'express';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ERROR_CODES } from '../src/http/errors.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { studentRow, userRow } from './support/fake-auth-repository.js';
import {
  API,
  TEST_PASSWORD,
  bearerToken,
  makeTestApp,
  people,
  type TestApp,
} from './support/make-test-app.js';

/**
 * What a withdrawal order is answered with.
 *
 * The rule these tests hold is the one the route cannot delegate: hiding an account closes every
 * sign-in and writes one ledger entry, and it does that without touching the rows underneath - the
 * roster row, the login, the link between them and the file the student built all stay in place,
 * because the Restore on the shelf has to have something to uncover.
 *
 * What changed on 2026-11-30 is the owner's ruling that the button is a soft delete. Before it, this
 * file's first section proved a refusal: a student with paperwork could not be destroyed, and
 * `ACCOUNT_HAS_PAPERWORK` named which table held the row. That guard is gone, and gone with it the
 * question - a withdrawal erases nothing, so nothing on file can hold the account in place. The unit
 * tier cannot show a card or an application anyway (the fake models the identity tables only), so
 * what it proves here is the absence of a gate: the delete consults no counts at all. That a student
 * with a real application and a real card is hidden rather than refused, and that their rows survive
 * the transaction, is `account-deletion-integration.test.ts`.
 *
 * The ledger assertions read `fixture.auth.deletions`, the fake's copy of `account_deletions`: the
 * snapshot's values, not the append-only trigger that protects them.
 */

const { juan, maria, admin } = people;

let fixture: TestApp;
let app: Express;
let storedHash: string;

beforeAll(async () => {
  storedHash = await hashPassword(TEST_PASSWORD);
}, 60_000);

beforeEach(() => {
  fixture = makeTestApp(storedHash);
  app = fixture.app;
});

async function adminToken(): Promise<string> {
  return bearerToken(app, admin.email);
}

async function remove(studentId: string, token: string) {
  return request(app)
    .delete(`${API}/students/${studentId}`)
    .set('Authorization', `Bearer ${token}`);
}

async function restore(studentId: string, token: string) {
  return request(app)
    .post(`${API}/students/${studentId}/restore`)
    .set('Authorization', `Bearer ${token}`);
}

async function rosterIds(token: string): Promise<string[]> {
  const response = await request(app)
    .get(`${API}/students`)
    .set('Authorization', `Bearer ${token}`);

  return (response.body.items as { id: string }[]).map((row) => row.id);
}

/** Whether the three rows one account is still stand in place, and whether the roster hides them. */
function hidden(studentId: string): {
  rosterRow: boolean;
  login: boolean;
  link: boolean;
  withdrawn: boolean;
  active: boolean;
} {
  const account = fixture.auth.accounts.find((row) => row.studentId === studentId);
  const user = fixture.auth.users.find((row) => row.id === account?.userId);

  return {
    rosterRow: fixture.auth.students.some((row) => row.id === studentId),
    login: user !== undefined,
    link: account !== undefined,
    withdrawn: fixture.auth.deletedAtFor(studentId) !== null,
    active: user?.isActive ?? false,
  };
}

describe('the withdrawal: what a delete does, and what it leaves', () => {
  it('answers with nothing, keeps every row and hides one', async () => {
    await bearerToken(app, juan.email);

    const response = await remove(juan.studentId, await adminToken());

    // 204, as it was when the route destroyed: what changed is what the silence covers. The office
    // asked for the account off the roster, and the answer is that the roster no longer holds it.
    expect(response.status).toBe(204);
    expect(response.text).toBe('');

    const state = hidden(juan.studentId);
    expect(state).toEqual({
      rosterRow: true,
      login: true,
      link: true,
      withdrawn: true,
      active: false,
    });
  });

  it('takes the student out of the roster and out of their own record read', async () => {
    const token = await adminToken();
    await bearerToken(app, juan.email);

    expect(await rosterIds(token)).toHaveLength(2);
    expect((await remove(juan.studentId, token)).status).toBe(204);

    expect(await rosterIds(token)).toEqual([maria.studentId]);

    // The detail route walks the same filtered read the list does, so a withdrawn student is not
    // openable from a remembered URL either. The shelf row is the only read that still answers.
    const detail = await request(app)
      .get(`${API}/students/${juan.studentId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(detail.status).toBe(404);
  });

  it('ends every sign-in and leaves the administrator who ordered it signed in', async () => {
    const token = await adminToken();
    await bearerToken(app, juan.email);

    expect(fixture.auth.liveSessionCount(juan.id)).toBe(1);
    expect((await remove(juan.studentId, token)).status).toBe(204);

    expect(fixture.auth.liveSessionCount(juan.id)).toBe(0);
    expect(fixture.auth.sessions.some((row) => row.userId === admin.id)).toBe(true);
  });

  it('closes the login without destroying the secret', async () => {
    await bearerToken(app, juan.email);
    expect((await remove(juan.studentId, await adminToken())).status).toBe(204);

    const attempt = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: juan.email, password: TEST_PASSWORD });

    // `accountDisabled` and not `invalidCredentials`: the password was right. The old route could not
    // make that distinction because the login was gone, and a student who was restored would have had
    // to be issued a new secret. The two doors are not worded alike - the number walk starts at the
    // roster row, which is hidden, so a number gets the ordinary "no such account" answer.
    expect(attempt.status).toBe(401);
    expect(attempt.body.error.code).toBe(ERROR_CODES.accountDisabled);
  });

  it('answers a second deletion with a conflict and writes no second entry', async () => {
    const token = await adminToken();

    expect((await remove(juan.studentId, token)).status).toBe(204);

    const second = await remove(juan.studentId, token);
    expect(second.status).toBe(409);
    expect(second.body.error.message).toContain('already in Recently Deleted');

    // Not 404: the account is on the shelf, which is where the office is being sent. Two entries for
    // one withdrawal would read on the ledger as two destructions of one student.
    expect(fixture.auth.deletions).toHaveLength(1);
  });
});

describe('the restoration: the shelf has a way back', () => {
  it('puts the roster row back and answers with the one fact the screen needs', async () => {
    const token = await adminToken();
    expect((await remove(juan.studentId, token)).status).toBe(204);

    const response = await restore(juan.studentId, token);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ restored: true });

    const state = hidden(juan.studentId);
    expect(state).toEqual({
      rosterRow: true,
      login: true,
      link: true,
      withdrawn: false,
      active: true,
    });
    expect(await rosterIds(token)).toContain(juan.studentId);
  });

  it('hands the student a working sign-in, and not a session', async () => {
    const token = await adminToken();
    await bearerToken(app, juan.email);
    expect((await remove(juan.studentId, token)).status).toBe(204);

    expect((await restore(juan.studentId, token)).status).toBe(200);

    // The login works because the secret survived, which is the difference from the old route. It has
    // to be *typed* again: the withdrawal revoked the refresh tokens, and a restore that re-issued one
    // would put a signed-in student back on a device the office had just locked out.
    expect(fixture.auth.liveSessionCount(juan.id)).toBe(0);
    const signedIn = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: juan.email, password: TEST_PASSWORD });
    expect(signedIn.status).toBe(200);
    expect(fixture.auth.liveSessionCount(juan.id)).toBe(1);
  });

  it('restores the hiding and not the verdict: a disabled account comes back disabled', async () => {
    const token = await adminToken();
    await request(app)
      .patch(`${API}/students/${juan.studentId}/account`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'disabled' });

    expect((await remove(juan.studentId, token)).status).toBe(204);
    expect((await restore(juan.studentId, token)).status).toBe(200);

    // `is_active` is derived from the status the account holds rather than remembered from the delete,
    // so a restore cannot be used to overrule a decision the office made about the student.
    expect(hidden(juan.studentId).active).toBe(false);

    const attempt = await request(app)
      .post(`${API}/auth/login`)
      .send({ email: juan.email, password: TEST_PASSWORD });
    expect(attempt.body.error.code).toBe(ERROR_CODES.accountDisabled);
  });

  it('keeps the ledger entry and hides it from the shelf', async () => {
    const token = await adminToken();
    expect((await remove(juan.studentId, token)).status).toBe(204);
    expect((await restore(juan.studentId, token)).status).toBe(200);

    // No second entry for the restoration: the ledger records what the office removed, and undoing a
    // removal removes nothing. The deletion row survives so the history is still answerable, and the
    // read hides it so a restored student does not sit on a shelf they left.
    expect(fixture.auth.deletions).toHaveLength(1);

    const shelf = await request(app)
      .get(`${API}/account-deletions`)
      .set('Authorization', `Bearer ${token}`);
    expect(shelf.body.items).toHaveLength(0);
    expect(shelf.body.total).toBe(0);
  });

  it('answers a restore nobody had to make with a conflict', async () => {
    const token = await adminToken();

    const response = await restore(juan.studentId, token);

    // 409 and not 200: a success would tell this administrator their click returned the student, when
    // what it found was a row that was never hidden - or one somebody else restored first.
    expect(response.status).toBe(409);
    expect(response.body.error.message).toContain('nothing to restore');
    expect(fixture.auth.deletions).toHaveLength(0);
  });

  it('refuses a second restore, and an unknown id', async () => {
    const token = await adminToken();
    expect((await remove(juan.studentId, token)).status).toBe(204);
    expect((await restore(juan.studentId, token)).status).toBe(200);

    expect((await restore(juan.studentId, token)).status).toBe(409);
    expect((await restore(randomUUID(), token)).status).toBe(404);
  });
});

describe('a withdrawn account is not somebody to decide about', () => {
  it('refuses a verdict on the hidden student and leaves the login shut', async () => {
    const token = await adminToken();
    expect((await remove(juan.studentId, token)).status).toBe(204);

    const decision = await request(app)
      .patch(`${API}/students/${juan.studentId}/account`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'verified' });

    // The account table still holds the row - `student_accounts` has no soft-delete column, because the
    // roster row is what hides - so the refusal is made inside the transaction, on the locked student.
    // Without it a verify on a hidden account would write `is_active = true` and hand a withdrawn
    // person their login back while the roster still said the student did not exist.
    expect(decision.status).toBe(404);
    expect(hidden(juan.studentId)).toEqual({
      rosterRow: true,
      login: true,
      link: true,
      withdrawn: true,
      active: false,
    });
    expect(fixture.auth.accounts.find((row) => row.studentId === juan.studentId)?.status).toBe(
      'pending',
    );
  });
});

describe('the ledger: the last word on an account', () => {
  it('snapshots the identity as the rows held it', async () => {
    await remove(juan.studentId, await adminToken());

    expect(fixture.auth.deletions).toHaveLength(1);
    expect(fixture.auth.deletions[0]).toEqual({
      userId: juan.id,
      studentId: juan.studentId,
      email: juan.email,
      fullName: 'Juan Dela Cruz',
      studentNumber: juan.number,
      accountStatus: 'pending',
      deletedBy: admin.id,
      deletedByRole: 'admin',
      // The SQL column answers `DEFAULT now()`, and the ledger read orders by it, so the moment is part
      // of what a record is rather than something the office supplies.
      deletedAt: expect.any(Date),
    });
  });

  it('records the status the account had reached, not a verdict about the deletion', async () => {
    // Earned through the decision route rather than assigned: what the ledger keeps is the status
    // the account held when the order landed, and this is how the fake is shown holding one.
    await request(app)
      .patch(`${API}/students/${juan.studentId}/account`)
      .set('Authorization', `Bearer ${await adminToken()}`)
      .send({ status: 'disabled' });

    await remove(juan.studentId, await adminToken());

    expect(fixture.auth.deletions).toHaveLength(1);
    expect(fixture.auth.deletions[0]).toMatchObject({
      accountStatus: 'disabled',
      deletedByRole: 'admin',
    });
  });

  it('names the administrator behind the order, by id and in the capacity the route required', async () => {
    await remove(juan.studentId, await adminToken());

    // The id rather than a name, because the id is what `users` held and can be set NULL for later;
    // `deleted_by_role` is what makes the attribution survive even then.
    expect(fixture.auth.deletions[0]!.deletedBy).toBe(admin.id);
    expect(fixture.auth.deletions[0]!.deletedByRole).toBe('admin');
  });
});

describe('who may order a deletion, and of what', () => {
  it('refuses the student the deletion of their own account', async () => {
    const studentToken = await bearerToken(app, juan.email);

    const response = await remove(juan.studentId, studentToken);

    expect(response.status).toBe(403);
    expect(hidden(juan.studentId).withdrawn).toBe(false);
    expect(fixture.auth.deletions).toHaveLength(0);
  });

  it('refuses a restore to the student themselves, and to anybody not signed in', async () => {
    const token = await adminToken();
    expect((await remove(juan.studentId, token)).status).toBe(204);

    const student = await restore(juan.studentId, await bearerToken(app, maria.email));
    expect(student.status).toBe(403);

    const anonymous = await request(app).post(`${API}/students/${juan.studentId}/restore`);
    expect(anonymous.status).toBe(401);

    // The two refusals did not undo the withdrawal, so the shelf still lists the row the administrator
    // put there, and still says it can be brought back.
    const shelf = await request(app)
      .get(`${API}/account-deletions`)
      .set('Authorization', `Bearer ${token}`);
    expect(shelf.body.items).toHaveLength(1);
    expect(shelf.body.items[0]).toMatchObject({ studentId: juan.studentId, restorable: true });
  });

  it('refuses anybody who has not signed in', async () => {
    const response = await request(app).delete(`${API}/students/${juan.studentId}`);

    expect(response.status).toBe(401);
    expect(hidden(juan.studentId).withdrawn).toBe(false);
  });

  it('answers an unknown id with 404, not with a refusal', async () => {
    const response = await remove(randomUUID(), await adminToken());

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe(ERROR_CODES.notFound);
  });

  it('answers a roster row that never registered with the same 404', async () => {
    // No account to hide is the same answer as no student: the office must not be told a student is on
    // the shelf when nothing was withdrawn, and must not be handed a Restore for a login never opened.
    const orphanId = randomUUID();
    fixture.auth.students.push(
      studentRow({
        id: orphanId,
        studentNumber: '2026-00404',
        firstName: 'Never',
        lastName: 'Registered',
      }),
    );

    const response = await remove(orphanId, await adminToken());

    expect(response.status).toBe(404);
    expect(fixture.auth.deletions).toHaveLength(0);
    expect(fixture.auth.students.some((row) => row.id === orphanId)).toBe(true);
  });
});

/**
 * The ledger read the Recently Deleted section answers with.
 *
 * `account_deletions` was written from the day the delete existed and read by nothing: an office could
 * hide an account and no screen said so. Five claims are this tier's - who may ask, what one record is
 * allowed to contain, that the record survives the departure of the administrator who signed it, that
 * the paging arithmetic belongs to the service rather than to the shelf it was read from, and (since
 * 2026-11-30) which rows the shelf is allowed to offer buttons on.
 *
 * What the fake cannot carry is the ordering rule. `deleted_at desc, id desc` lives in the SQL, and the
 * stand-in below only sorts by the moment the deletion was made; the pause between the two withdrawals
 * is what lets a test say the list *arranges* rows by that moment instead of by the order of the writes.
 * The real ordering, the `NOT EXISTS` clauses and the foreign key that blanks `deleted_by` are proved
 * in `account-deletion-integration.test.ts`.
 */
describe('the ledger read', () => {
  function ledger(token: string, query = '') {
    return request(app)
      .get(`${API}/account-deletions${query}`)
      .set('Authorization', `Bearer ${token}`);
  }

  /** Distinct moments for the rows a paging test sorts, since `new Date()` is millisecond resolution. */
  function pause(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 5));
  }

  it('answers an office that has never deleted with an empty page, not a refusal', async () => {
    const response = await ledger(await adminToken());

    // 200 with a page of nothing: the section is a shelf, and an empty shelf is an answer. The
    // `totalPages: 1` for `total: 0` is what keeps the pager from offering a page that is not there.
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      items: [],
      page: 1,
      perPage: 20,
      total: 0,
      totalPages: 1,
    });
  });

  it('hands the shelf the identity it recorded, the act, and the way back', async () => {
    const token = await adminToken();
    expect((await remove(juan.studentId, token)).status).toBe(204);

    const response = await ledger(token);

    // Exactly these nine fields. `studentId` is here because the shelf's two buttons act on the
    // student's row rather than on the ledger entry, and `restorable` is the answer to whether that row
    // can be found at all - the roster hides it, so no client-side read could tell.
    expect(response.body.items).toEqual([
      {
        id: expect.any(String),
        studentId: juan.studentId,
        fullName: 'Juan Dela Cruz',
        studentNumber: juan.number,
        email: juan.email,
        accountStatus: 'pending',
        deletedByFullName: 'R. Registrar',
        deletedAt: expect.any(String),
        restorable: true,
      },
    ]);
    expect(response.body.total).toBe(1);

    // The row's id is not the student's, so a screen cannot mistake the entry for the account and
    // offer a read of a student the roster no longer lists.
    expect(response.body.items[0].id).not.toBe(juan.studentId);
  });

  it('says a row whose account was erased for good has nothing to bring back', async () => {
    const token = await adminToken();
    expect((await remove(juan.studentId, token)).status).toBe(204);

    const erased = await request(app)
      .delete(`${API}/students/${juan.studentId}/purge`)
      .set('Authorization', `Bearer ${token}`);
    expect(erased.status).toBe(200);

    const response = await ledger(token);

    // The erasure writes its own ledger entry, so the newest row for the student is the one describing
    // rows that no longer exist anywhere: the shelf keeps it as history and offers no button, which is
    // the difference between this row and a withdrawal a colleague could still undo.
    expect(response.body.items).toHaveLength(1);
    expect(response.body.items[0]).toMatchObject({
      studentNumber: juan.number,
      restorable: false,
    });
    expect(fixture.auth.students.some((row) => row.id === juan.studentId)).toBe(false);
  });

  it('lists only the newest entry for a student deleted, restored and deleted again', async () => {
    const token = await adminToken();
    expect((await remove(juan.studentId, token)).status).toBe(204);
    await pause();
    expect((await restore(juan.studentId, token)).status).toBe(200);
    await pause();
    expect((await remove(juan.studentId, token)).status).toBe(204);

    const response = await ledger(token);

    // Two rows of one person's history are on the ledger, and one row on the shelf: the office acts on
    // the account as it stands now, and the earlier hiding is the record that it happened before.
    expect(fixture.auth.deletions).toHaveLength(2);
    expect(response.body.items).toHaveLength(1);
    expect(response.body.total).toBe(1);
    expect(response.body.items[0]).toMatchObject({ studentId: juan.studentId, restorable: true });
  });

  it('keeps the record and loses the name when the administrator who signed it is gone', async () => {
    // A second office account so the first can still ask. Nothing in this build deletes a login from
    // the inside, so the departure is the one fact supplied by hand: the fake carries no foreign key to
    // fire, and the lookup that returns no user is what the LEFT JOIN becomes once `ON DELETE SET NULL`
    // has blanked `deleted_by`.
    const otherId = '3c3d0e1f-2a3b-4c5d-9e8f-1a2b3c4d5e6f';
    fixture.auth.addUser(
      userRow({
        id: otherId,
        email: 'registrar2@rh-sti.edu.ph',
        passwordHash: storedHash,
        role: 'admin',
        fullName: 'A. Assistant',
      }),
    );

    expect(
      (await remove(juan.studentId, await bearerToken(app, 'registrar2@rh-sti.edu.ph'))).status,
    ).toBe(204);

    const at = fixture.auth.users.findIndex((row) => row.id === otherId);
    fixture.auth.users.splice(at, 1);

    const response = await ledger(await adminToken());

    // The withdrawal is still on the shelf, and the row says nothing about who made it rather than
    // disappearing with the name: a school's record of a removal outlives the account that ordered it.
    expect(response.body.items).toHaveLength(1);
    expect(response.body.items[0]).toMatchObject({
      studentNumber: juan.number,
      deletedByFullName: null,
    });
  });

  it('pages by the moment of the deletion and counts the rows it did not send', async () => {
    const token = await adminToken();

    await remove(juan.studentId, token);
    await pause();
    await remove(maria.studentId, token);

    const first = await ledger(token, '?page=1&perPage=1');

    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ page: 1, perPage: 1, total: 2, totalPages: 2 });
    expect(first.body.items.map((row: { studentNumber: string }) => row.studentNumber)).toEqual([
      maria.number,
    ]);

    const second = await ledger(token, '?page=2&perPage=1');
    expect(second.body.items.map((row: { studentNumber: string }) => row.studentNumber)).toEqual([
      juan.number,
    ]);

    // One row each, not the same row twice: the offset is the service's arithmetic, and a page that
    // repeated would make the office think a deletion had been undone.
    expect(second.body).toMatchObject({ page: 2, total: 2, totalPages: 2 });
  });

  it('refuses the deletion ledger to a student, and to nobody at all', async () => {
    const token = await adminToken();
    expect((await remove(juan.studentId, token)).status).toBe(204);

    const student = await ledger(await bearerToken(app, maria.email));
    expect(student.status).toBe(403);

    const anonymous = await request(app).get(`${API}/account-deletions`);
    expect(anonymous.status).toBe(401);
  });
});
