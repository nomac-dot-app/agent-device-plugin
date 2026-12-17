import { decodeAppLogLifetimeId } from '@agent-device/capture-kit/app-log-lifetime-id';
import type { ProviderAppLogReader } from '@agent-device/capture-kit/provider-app-log';
import { APP_LOG_RESOURCE_KIND } from '@agent-device/contracts/app-log-runtime';
import type { DurableDescriptorCodec } from '@agent-device/contracts/durable-resource-envelope';
import type { NomacClient } from './client.ts';

/**
 * `logs start` on a NoMac phone: simulator-use's `app_logs` read every few seconds, and only the lines
 * not seen before appended to the session's app.log. The app's own output is streamed on the phone
 * from its launch by `open`, so these reads are cheap; they are spaced so a session that logs for an
 * hour sends a call every few seconds, not every second.
 */
export const NOMAC_LOG_POLL_MS = 3_000;
/** How far back each read looks; far more than the time between two reads. */
const READ_WINDOW = '60s';
/** The tail this reader hands the poller, and the lines it remembers to tell new from seen. */
const MAX_LINES = 2_000;

export type NomacAppLogDescriptor = Readonly<{
  transport: 'nomac-log-poller';
  leaseId: string;
  phoneId: string;
  appBundleId: string;
  outputPath: string;
  /** Absent on a descriptor written before app logs were scoped to a session lifetime. */
  lifetimeId?: string;
}>;

export const nomacAppLogDescriptorCodec: DurableDescriptorCodec<
  NomacAppLogDescriptor,
  typeof APP_LOG_RESOURCE_KIND
> = Object.freeze({
  resourceKind: APP_LOG_RESOURCE_KIND,
  version: 1,
  encode: (descriptor) => ({ ...descriptor }),
  decode: (body) => {
    const lifetime = decodeAppLogLifetimeId(body.lifetimeId);
    if (
      !lifetime ||
      body.transport !== 'nomac-log-poller' ||
      !isNonEmptyString(body.leaseId) ||
      !isNonEmptyString(body.phoneId) ||
      !isNonEmptyString(body.appBundleId) ||
      !isNonEmptyString(body.outputPath)
    ) {
      return { status: 'invalid', message: 'Invalid NoMac app-log descriptor' };
    }
    return {
      status: 'decoded',
      descriptor: Object.freeze({
        transport: 'nomac-log-poller',
        leaseId: body.leaseId,
        phoneId: body.phoneId,
        appBundleId: body.appBundleId,
        outputPath: body.outputPath,
        ...lifetime,
      }),
    };
  },
});

export type NomacAppLogReader = ProviderAppLogReader &
  Readonly<{ leaseId: string; phoneId: string }>;

/**
 * A reader of one phone's app logs. `app_logs` answers the app's print output (its whole console,
 * the last 80 lines shown, with the total) and its system log lines of the window, each stamped with
 * its time. The reader keeps one growing tail: the console lines past the count it already took, and
 * the system lines it has not seen.
 */
export function createNomacAppLogReader(
  input: Readonly<{
    client: NomacClient;
    leaseId: string;
    phoneId: string;
    now?: () => number;
    pollMs?: number;
  }>,
): NomacAppLogReader {
  const now = input.now ?? Date.now;
  const pollMs = input.pollMs ?? NOMAC_LOG_POLL_MS;
  let lines: string[] = [];
  let seen = new Set<string>();
  let consoleTaken = 0;
  let lastRead = Number.NEGATIVE_INFINITY;
  let app: string | undefined;
  const tail = (limit: number) => lines.slice(-limit).join('\n');
  const append = (line: string) => {
    lines.push(line);
    if (lines.length > MAX_LINES * 2) {
      lines = lines.slice(-MAX_LINES);
      seen = new Set(lines);
    }
  };
  return Object.freeze({
    leaseId: input.leaseId,
    phoneId: input.phoneId,
    readLogs: async (appBundleId: string, lineLimit: number, signal: AbortSignal) => {
      if (app !== appBundleId) {
        app = appBundleId;
        lines = [];
        seen = new Set();
        consoleTaken = 0;
        lastRead = Number.NEGATIVE_INFINITY;
      }
      if (now() - lastRead < pollMs) return tail(lineLimit);
      lastRead = now();
      const answer = await input.client.tool(
        input.phoneId,
        'app_logs',
        { app: appBundleId, since: READ_WINDOW },
        signal,
      );
      if (answer.isError) throw new Error(answer.text.split('\n')[0] ?? 'app_logs failed');
      const read = parseAppLogs(answer.text);
      // A relaunched app starts a new console: its count starts again from zero.
      if (read.consoleTotal < consoleTaken) consoleTaken = 0;
      const fresh = Math.min(read.consoleTotal - consoleTaken, read.console.length);
      for (const line of read.console.slice(read.console.length - fresh)) append(line);
      consoleTaken = read.consoleTotal;
      for (const line of read.system) {
        if (seen.has(line)) continue;
        seen.add(line);
        append(line);
      }
      return tail(lineLimit);
    },
    [Symbol.asyncDispose]: async () => {},
  });
}

const CONSOLE_HEADING = /^print output \((?:last \d+ of )?(\d+) lines?\):$/;
const SYSTEM_HEADING = /^system log, last [^(]+\((?:last \d+ of )?\d+ lines?\):$/;

/** The sections of one `app_logs` answer; an answer with no lines has neither heading. */
export function parseAppLogs(text: string): {
  console: string[];
  consoleTotal: number;
  system: string[];
} {
  const console: string[] = [];
  const system: string[] = [];
  let consoleTotal = 0;
  let section: string[] | undefined;
  for (const line of text.split('\n')) {
    const consoleHeading = CONSOLE_HEADING.exec(line);
    if (consoleHeading) {
      consoleTotal = Number(consoleHeading[1]);
      section = console;
      continue;
    }
    if (SYSTEM_HEADING.test(line)) {
      section = system;
      continue;
    }
    // The last line of a long answer names the file the phone saved every line to.
    if (line.startsWith('All lines: ')) {
      section = undefined;
      continue;
    }
    if (section && line) section.push(line);
  }
  return { console, consoleTotal, system };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
