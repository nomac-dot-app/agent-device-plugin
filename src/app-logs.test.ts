import { expect, test } from 'vitest';
import { createNomacAppLogReader, nomacAppLogDescriptorCodec, parseAppLogs } from './app-logs.ts';
import { NomacClient } from './client.ts';
import { fakeNomac } from './fake-nomac.fixtures.ts';

const answer = (console: string[], total: number, system: string[]) =>
  [
    `print output (${total > console.length ? `last ${console.length} of ${total}` : total} lines):`,
    ...console,
    `system log, last 1 min (${system.length} lines):`,
    ...system,
  ].join('\n');

test("app_logs' answer splits into the print output, its total, and the system log", () => {
  expect(
    parseAppLogs(
      `${answer(['hello', 'world'], 120, ['12:00:01.000 Default boot'])}\nAll lines: /tmp/x.txt`,
    ),
  ).toEqual({
    console: ['hello', 'world'],
    consoleTotal: 120,
    system: ['12:00:01.000 Default boot'],
  });
  expect(parseAppLogs('No log lines from Demo in the last 60 s.')).toEqual({
    console: [],
    consoleTotal: 0,
    system: [],
  });
});

test('the reader appends only new lines, spaces its reads, and starts over for a relaunched app', async () => {
  const answers = [
    answer(['a'], 1, ['12:00:01.000 one']),
    answer(['a', 'b', 'c'], 3, ['12:00:01.000 one', '12:00:02.000 two']),
    answer(['x'], 1, ['12:00:02.000 two']),
  ];
  const nomac = fakeNomac({ toolAnswers: { app_logs: () => ({ text: answers.shift()! }) } });
  const client = new NomacClient({
    apiKey: 'nmk_test',
    baseUrl: 'https://nomac.test',
    clientVersion: '0',
    fetch: nomac.fetch,
  });
  const phone = await client.startPhone('agent-device-lease-logs', {});
  let now = 0;
  const reader = createNomacAppLogReader({
    client,
    leaseId: 'lease-logs',
    phoneId: phone.id,
    now: () => now,
    pollMs: 1_000,
  });
  const signal = new AbortController().signal;
  expect(await reader.readLogs('dev.simtap.demo', 1_000, signal)).toBe('a\n12:00:01.000 one');
  // Within the poll interval the last tail is answered without a call.
  now = 500;
  expect(await reader.readLogs('dev.simtap.demo', 1_000, signal)).toBe('a\n12:00:01.000 one');
  now = 1_000;
  expect(await reader.readLogs('dev.simtap.demo', 1_000, signal)).toBe(
    'a\n12:00:01.000 one\nb\nc\n12:00:02.000 two',
  );
  now = 2_000;
  // A relaunch restarts the console count; a system line already taken is not taken twice.
  expect(await reader.readLogs('dev.simtap.demo', 2, signal)).toBe('12:00:02.000 two\nx');
  expect(nomac.seen.filter((r) => r.path.endsWith('/tools/app_logs')).map((r) => r.body)).toEqual([
    { app: 'dev.simtap.demo', since: '60s' },
    { app: 'dev.simtap.demo', since: '60s' },
    { app: 'dev.simtap.demo', since: '60s' },
  ]);
});

test('a descriptor round-trips, and one from another transport is refused', () => {
  const descriptor = {
    transport: 'nomac-log-poller' as const,
    leaseId: 'lease-logs',
    phoneId: 'ses_1',
    appBundleId: 'dev.simtap.demo',
    outputPath: '/tmp/app.log',
  };
  expect(nomacAppLogDescriptorCodec.decode(nomacAppLogDescriptorCodec.encode(descriptor))).toEqual({
    status: 'decoded',
    descriptor,
  });
  expect(
    nomacAppLogDescriptorCodec.decode({ ...descriptor, transport: 'limrun-log-poller' }),
  ).toMatchObject({ status: 'invalid' });
});
