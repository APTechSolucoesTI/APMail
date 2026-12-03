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

it('uses the mailbox policy: company hours for global, responsible hours for per-user', async () => {
  const weekday = [{ start: '08:00', end: '18:00' }];
  const company = {
    enabled: true,
    weekly: [[], weekday, weekday, weekday, weekday, weekday, []],
    exceptions: [],
  };
  const long = [{ start: '07:00', end: '17:15' }];
  const nadel = {
    enabled: true,
    weekly: [[], long, long, long, long, [{ start: '07:00', end: '16:15' }], []],
    exceptions: [],
  };
  const setup = async (service: unknown) => {
    const tenant = randomUUID();
    await db
      .insertInto('tenants')
      .values({
        id: tenant,
        name: 'SLA QA',
        slug: tenant,
        settings: JSON.stringify({ sla_first_response_minutes: 30, service_schedule: service }),
      })
      .execute();
    const people: Record<string, string> = {};
    for (const [name, hours] of [
      ['agent', nadel],
      ['admin', null],
    ] as const) {
      const id = randomUUID();
      people[name] = id;
      await db
        .insertInto('users')
        .values({ id, email: id + '@example.test', full_name: name, password_hash: 'x' })
        .execute();
      await db
        .insertInto('tenant_members')
        .values({
          tenant_id: tenant,
          user_id: id,
          role: name === 'admin' ? 'admin' : 'member',
          access_schedule: hours ? JSON.stringify(hours) : null,
        })
        .execute();
    }
    const box = async (mode: 'global' | 'user') =>
      (
        await db
          .insertInto('mailboxes')
          .values({
            tenant_id: tenant,
            name: 'Caixa ' + mode,
            email_address: randomUUID() + '@example.test',
            receiving_protocol: 'pop3',
            username: 'qa',
            imap_host: 'localhost',
            smtp_host: 'localhost',
            box_type: 'global',
            sla_schedule_mode: mode,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    const overdue = async (mailbox: string, who: string | null, start: string, at: string) =>
      (
        await sql<{
          v: boolean;
        }>`select sla_is_overdue(${tenant}::uuid,${mailbox}::uuid,${who}::uuid,${start}::timestamptz,${at}::timestamptz) v`.execute(
          db,
        )
      ).rows[0]!.v;
    return { people, box, overdue };
  };
  const { people, box, overdue } = await setup(company);
  const global = await box('global'),
    perUser = await box('user');
  const friday = '2026-11-27T17:50:00-03:00';
  // Global: Friday 17:50 counts 10 min, resumes Monday 08:00, due 08:20 — whoever is responsible.
  for (const who of [people.agent!, people.admin!, null]) {
    expect(await overdue(global, who, friday, '2026-11-30T08:19:00-03:00')).toBe(false);
    expect(await overdue(global, who, friday, '2026-11-30T08:21:00-03:00')).toBe(true);
  }
  // Global: Friday 18:01 starts Monday 08:00, due 08:30.
  expect(
    await overdue(global, null, '2026-11-27T18:01:00-03:00', '2026-11-30T08:29:00-03:00'),
  ).toBe(false);
  expect(
    await overdue(global, null, '2026-11-27T18:01:00-03:00', '2026-11-30T08:31:00-03:00'),
  ).toBe(true);
  // Per user: the agent's Friday ends 16:15, so it starts Monday 07:00, due 07:30.
  expect(await overdue(perUser, people.agent!, friday, '2026-11-30T07:29:00-03:00')).toBe(false);
  expect(await overdue(perUser, people.agent!, friday, '2026-11-30T07:31:00-03:00')).toBe(true);
  // Per user without own hours (admin) or without responsible: company hours.
  for (const who of [people.admin!, null]) {
    expect(await overdue(perUser, who, friday, '2026-11-30T08:19:00-03:00')).toBe(false);
    expect(await overdue(perUser, who, friday, '2026-11-30T08:21:00-03:00')).toBe(true);
  }
  // Transfer: the new responsible's calendar applies to the whole open wait.
  expect(await overdue(perUser, people.admin!, friday, '2026-11-30T07:31:00-03:00')).toBe(false);
  // No company hours configured: a global mailbox counts continuous time.
  const none = await setup(undefined);
  const plain = await none.box('global');
  expect(await none.overdue(plain, null, friday, '2026-11-27T18:21:00-03:00')).toBe(true);
});
