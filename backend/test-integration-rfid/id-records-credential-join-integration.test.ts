import type { Express } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import { createReleasedCardFixture } from '../test-integration/support/replacement-fixture.js';
import { API, makeLiveApp } from '../test-integration/support/live-app.js';
import { nextEmail, nextStudentNumber, nextUid } from './support/ids.js';

/**
 * The card queue's read of the RFID register, executed by PostgreSQL.
 *
 * The unit fake answers the same question, but it answers it with a JavaScript predicate over an
 * array. What only a real database settles here is that the question is part of the query: the
 * column is a correlated scalar subquery over `rfid_assignments` and the `rfid` filter is an
 * `exists`/`not exists` over the same text, so a page of `untagged` cards is a page of cards still
 * waiting for a tag rather than a page diluted by rows the desk cannot act on - and `total`, which
 * the route counts with the same predicate, says so.
 *
 * The ruling this serves is the owner's of 2026-11-23: a card whose holder already wears a credential
 * leaves the register's tagging list and says so on the card's own screens. Nothing in the pipeline
 * writes that fact. The register is read and never told, which is why the two subqueries below are the
 * whole join.
 *
 * This database accumulates, so every assertion is about a row this test created, addressed by its own
 * student - never about how the table ranks page to page.
 */

let app: Express;

beforeAll(() => {
  app = makeLiveApp();
});

/** A card the print desk has cut, under identities this file has not used before. */
async function printedCard(who: string) {
  return createReleasedCardFixture(app, {
    cardStage: 'printed',
    email: await nextEmail(`${who}-student`),
    studentNumber: await nextStudentNumber(),
    adminEmail: await nextEmail(`${who}-registrar`),
  });
}

async function list(token: string, query: string) {
  return request(app).get(`${API}/id-records${query}`).set('Authorization', `Bearer ${token}`);
}

/** Register plastic and put it on the holder, through the two routes that do it. */
async function tag(token: string, studentNumber: string): Promise<{ uid: string; id: string }> {
  const uid = nextUid();
  expect(
    (
      await request(app)
        .post(`${API}/rfid-cards`)
        .set('Authorization', `Bearer ${token}`)
        .send({ uid })
    ).status,
  ).toBe(201);

  const response = await request(app)
    .post(`${API}/rfid-assignments`)
    .set('Authorization', `Bearer ${token}`)
    .send({ studentNumber, uid });
  expect(response.status).toBe(201);

  return { uid, id: response.body.assignment.id as string };
}

describe('the credential the card queue reads about a holder', () => {
  it('names the live assignment on the row, and null on a holder wearing nothing', async () => {
    const tagged = await printedCard('join-a');
    const plain = await printedCard('join-b');
    const credential = await tag(tagged.admin.token, tagged.student.studentNumber);

    const first = await list(tagged.admin.token, `?studentId=${tagged.studentId}`);
    expect(first.status).toBe(200);
    expect(first.body.total).toBe(1);
    expect(first.body.items[0]).toMatchObject({
      id: tagged.recordId,
      status: 'printed',
      rfidAssignmentId: credential.id,
    });

    const second = await list(plain.admin.token, `?studentId=${plain.studentId}`);
    expect(second.body.items[0]).toMatchObject({
      id: plain.recordId,
      rfidAssignmentId: null,
    });

    // No part of the UID travels on a card surface - not the whole number the register has shown
    // since the owner's ruling of 2026-11-24, and not the masked tail the register used to show. The
    // id is the only thing the join is allowed to carry.
    const wire = JSON.stringify(first.body);
    expect(wire).not.toContain(credential.uid);
    expect(wire).not.toContain('*'.repeat(credential.uid.length - 2));
  });

  it('filters at the database, on the same question the column answers', async () => {
    const tagged = await printedCard('filter-a');
    const plain = await printedCard('filter-b');
    await tag(tagged.admin.token, tagged.student.studentNumber);

    for (const [query, expected] of [
      ['?rfid=tagged', tagged],
      ['?rfid=untagged', plain],
    ] as const) {
      const response = await list(expected.admin.token, `${query}&studentId=${expected.studentId}`);
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ total: 1 });
      expect(response.body.items[0]).toMatchObject({ id: expected.recordId });
    }

    // And the two refusals, which are the half the fake proves least well: the row is not returned
    // with the label missing, it is not on the page and not in the count.
    const hidden = await list(tagged.admin.token, `?rfid=untagged&studentId=${tagged.studentId}`);
    expect(hidden.body).toMatchObject({ items: [], total: 0, totalPages: 1 });

    const notYet = await list(plain.admin.token, `?rfid=tagged&studentId=${plain.studentId}`);
    expect(notYet.body).toMatchObject({ items: [], total: 0 });

    expect((await list(tagged.admin.token, '?rfid=worn')).status).toBe(422);
  });

  it('follows the ledger: an ended credential leaves the holder untagged again', async () => {
    const fixture = await printedCard('ended-a');
    const credential = await tag(fixture.admin.token, fixture.student.studentNumber);

    expect(
      (await list(fixture.admin.token, `?rfid=tagged&studentId=${fixture.studentId}`)).body.total,
    ).toBe(1);

    const retired = await request(app)
      .post(`${API}/rfid-assignments/${credential.id}/retire`)
      .set('Authorization', `Bearer ${fixture.admin.token}`)
      .send();
    expect(retired.status).toBe(200);

    // The subquery is pinned to `status = 'assigned'`, and this is the assertion that would notice if
    // it were not: the card that left the register's tagging list on the strength of the tag comes
    // back to it when the tag ends, with no write to `id_records` at either moment.
    const after = await list(fixture.admin.token, `?studentId=${fixture.studentId}`);
    expect(after.body.items[0]).toMatchObject({
      id: fixture.recordId,
      status: 'printed',
      rfidAssignmentId: null,
    });
    expect(
      (await list(fixture.admin.token, `?rfid=untagged&studentId=${fixture.studentId}`)).body.total,
    ).toBe(1);
  });
});
