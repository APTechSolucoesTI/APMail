import { beforeAll, afterAll, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { createDb } from '../../src/client.js';
import { migrate } from '../../src/migrate.js';

const url = process.env.DATABASE_URL_TEST!;
if (!url || !new URL(url).pathname.endsWith('_test'))
  throw Error('Dedicated test database required');
const db = createDb(url);
const tz = 'America/Sao_Paulo';
const workday = [
  { start: '08:00', end: '12:00' },
  { start: '13:00', end: '18:00' },
];
const schedule = {
  enabled: true,
  weekly: [[], workday, workday, workday, workday, workday, []],
  exceptions: [{ date: '2026-12-25', intervals: [], reason: 'Natal' }],
};
beforeAll(async () => {
  await migrate(url);
}, 30000);
afterAll(async () => db.destroy());

const minutes = async (
  start: string,
  end: string,
  schedules: unknown[] = [schedule],
  cap?: number,
) =>
  Number(
    (
      await sql<{
        m: string;
      }>`select sla_business_minutes(${start}::timestamptz,${end}::timestamptz,${JSON.stringify(schedules)}::jsonb,${tz},${cap ?? null}) m`.execute(
        db,
      )
    ).rows[0]!.m,
  );

it('pauses SLA outside business hours, breaks, weekends and holidays', async () => {
  // Friday 18:01 -> Monday 08:30: only Monday 08:00-08:30 counts.
  expect(await minutes('2026-11-27T18:01:00-03:00', '2026-11-30T08:30:00-03:00')).toBe(30);
  // Friday 17:50 -> Monday 08:20: 10 + 20 minutes.
  expect(await minutes('2026-11-27T17:50:00-03:00', '2026-11-30T08:20:00-03:00')).toBe(30);
  // Saturday arrival starts counting on Monday 08:00.
  expect(await minutes('2026-11-28T10:00:00-03:00', '2026-11-30T08:15:00-03:00')).toBe(15);
  // Lunch break is excluded.
  expect(await minutes('2026-11-30T11:50:00-03:00', '2026-11-30T13:20:00-03:00')).toBe(30);
  // Dated exception (holiday) replaces the weekday.
  expect(await minutes('2026-12-24T17:50:00-03:00', '2026-12-28T08:20:00-03:00')).toBe(30);
  // Without an enabled schedule the time is continuous; the cap stops long walks early.
  expect(await minutes('2026-11-27T18:00:00-03:00', '2026-11-27T19:00:00-03:00', [])).toBe(60);
  expect(
    await minutes('2026-01-01T00:00:00-03:00', '2026-11-30T12:00:00-03:00', [schedule], 31),
  ).toBe(31);
  // Union of schedules (unassigned shared mailbox) counts when anyone works.
  const evening = {
    ...schedule,
    weekly: schedule.weekly.map((d) => (d.length ? [{ start: '18:00', end: '20:00' }] : [])),
  };
  expect(
    await minutes('2026-11-30T17:30:00-03:00', '2026-11-30T19:00:00-03:00', [schedule, evening]),
  ).toBe(90);
});

it('uses the responsible schedule and the company limit for overdue', async () => {
  const tenant = randomUUID(),
    user = randomUUID();
  await db
    .insertInto('tenants')
    .values({
      id: tenant,
      name: 'SLA QA',
      slug: tenant,
      settings: JSON.stringify({ sla_first_response_minutes: 30 }),
    })
    .execute();
  await db
    .insertInto('users')
    .values({ id: user, email: user + '@example.test', full_name: 'SLA QA', password_hash: 'x' })
    .execute();
  await db
    .insertInto('tenant_members')
    .values({
      tenant_id: tenant,
      user_id: user,
      role: 'member',
      access_schedule: JSON.stringify(schedule),
    })
    .execute();
  const overdue = async (start: string, at: string, who: string | null) =>
    (
      await sql<{
        v: boolean;
      }>`select sla_is_overdue(${tenant}::uuid,null::uuid,${who}::uuid,${start}::timestamptz,${at}::timestamptz) v`.execute(
        db,
      )
    ).rows[0]!.v;
  expect(await overdue('2026-11-27T17:50:00-03:00', '2026-11-30T08:19:00-03:00', user)).toBe(false);
  expect(await overdue('2026-11-27T17:50:00-03:00', '2026-11-30T08:21:00-03:00', user)).toBe(true);
  // Nobody responsible and no shared schedule: continuous time.
  expect(await overdue('2026-11-27T17:50:00-03:00', '2026-11-27T18:21:00-03:00', null)).toBe(true);
});
