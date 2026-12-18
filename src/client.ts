import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { isLoopbackHostname } from '@agent-device/contracts/loopback-host';
import { AppError, CLOUD_ATTACHMENT_REASONS } from '@agent-device/kernel/errors';
import { NOMAC_BASE_URL_VARIABLE, NOMAC_DEFAULT_BASE_URL } from './variables.ts';

/** NoMac's REST API for NoMac Simulator phones (https://nomac.app/docs/simulator). */
export { NOMAC_DEFAULT_BASE_URL };
const SESSIONS = '/api/v1/simulator/sessions';
// NoMac or the phone busy for a moment. A 429 was not taken, so any request may be sent again.
const PASSING = new Set([429, 502, 503, 504]);
const JOB = /Next: job_status \{job_id: "([^"]+)"\}/;
// job_status's answer while the job still runs (simulator-use's tools/jobs.ts): read it again.
const STILL_RUNNING = /\nNext: job_status again, or job_cancel\./;
/**
 * How long a call waits on NoMac at most: a tool call it answers as running (`callMs`), a long build's
 * job (`jobMs`; each job_status waits up to 40 s), an uploaded archive being unpacked (`unpackMs`).
 */
export type NomacBudgets = Readonly<{ callMs: number; jobMs: number; unpackMs: number }>;
const DEFAULT_BUDGETS: NomacBudgets = {
  callMs: 10 * 60_000,
  jobMs: 60 * 60_000,
  unpackMs: 10 * 60_000,
};

/**
 * A phone another owner booked: its own token (`nmp_...`), good until `endsAt` (epoch ms). The
 * token reaches that phone's tools, calls and files only; NoMac refuses it anything else.
 */
export type NomacPhoneToken = Readonly<{ token: string; endsAt: number }>;

export type NomacClientOptions = Readonly<{
  /** Without a key or a phone token, every request refuses with UNAUTHORIZED (the daemon still starts). */
  apiKey?: string;
  /** Used instead of the key: an attached phone's token. */
  phoneToken?: NomacPhoneToken;
  baseUrl?: string;
  clientVersion: string;
  fetch?: typeof fetch;
  budgets?: Partial<NomacBudgets>;
}>;
export type NomacPhone = {
  id: string;
  state: 'queued' | 'provisioning' | 'ready' | 'stopping' | 'stopped' | 'failed';
  failure_code?: string | null;
  label?: string | null;
  device?: string;
  [field: string]: unknown;
};

export type NomacToolContent = { type: string; text?: string; data?: string; mimeType?: string };

export type NomacToolResult = { text: string; content: NomacToolContent[]; isError: boolean };

type RequestOptions = {
  body?: unknown;
  idempotencyKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
};

/** A request key for one operation: the same key makes a retry the same operation on NoMac. */
const nomacRequestKey = (prefix: string) => `agent-device-${prefix}-${randomUUID()}`;

export class NomacClient {
  private readonly auth: string;
  private readonly base: string;
  /** An address that is not https (or plain http to this machine): every request refuses. */
  private readonly baseRefused: boolean;
  private readonly userAgent: string;
  private readonly send: typeof fetch;
  private readonly budgets: NomacBudgets;
  /** Set for an attached phone: the moment its token ends, after which nothing is sent. */
  private readonly endsAt: number | undefined;

  constructor(options: NomacClientOptions) {
    this.budgets = { ...DEFAULT_BUDGETS, ...options.budgets };
    this.endsAt = options.phoneToken?.endsAt;
    this.auth = options.phoneToken
      ? `Bearer ${options.phoneToken.token}`
      : options.apiKey
        ? `Bearer ${options.apiKey}`
        : '';
    this.base = (options.baseUrl ?? NOMAC_DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    this.baseRefused = !isSecureBase(this.base);
    // agent-device-cli/<version>, as every provider attributes agent-device's traffic.
    this.userAgent = `agent-device-cli/${options.clientVersion}`;
    this.send = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /**
   * One call: JSON in and out, NoMac's refusal as an AppError. A read, a stop, a request with a key,
   * and anything NoMac answered 429 are sent again up to three times while NoMac is busy or silent.
   */
  async request<T = Record<string, unknown>>(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<T> {
    this.assertTokenCurrent();
    if (this.baseRefused) {
      throw new AppError(
        'INVALID_ARGS',
        `${NOMAC_BASE_URL_VARIABLE} must be an https address; plain http reaches only this machine.`,
        {
          variables: [NOMAC_BASE_URL_VARIABLE],
          hint: `Leave ${NOMAC_BASE_URL_VARIABLE} unset for https://nomac.app, then restart the daemon: agent-device daemon stop`,
        },
      );
    }
    if (!this.auth) {
      throw new AppError(
        'UNAUTHORIZED',
        "The NoMac provider needs NOMAC_API_KEY, a NoMac account's API key.",
        {
          hint: 'Create an API key at https://nomac.app/dash/keys and set it as NOMAC_API_KEY, then restart the daemon: agent-device daemon stop',
        },
      );
    }
    const repeatable = method === 'GET' || method === 'DELETE' || Boolean(options.idempotencyKey);
    for (let attempt = 1; ; attempt++) {
      options.signal?.throwIfAborted();
      if (attempt > 1) this.assertTokenCurrent();
      const more = attempt < 4;
      const outcome = await this.attempt<T>(method, path, options, {
        network: repeatable && more,
        busy: more,
      });
      if ('value' in outcome) return outcome.value;
      await sleep(outcome.retryAfterMs ?? attempt * 1000, undefined, { signal: options.signal });
    }
  }

  /**
   * One try: NoMac's answer, or a wait before the next try (a lost answer to a request that may be sent
   * again; a busy NoMac for those, or for anything it answered 429), or the error that ends the request.
   */
  private async attempt<T>(
    method: string,
    path: string,
    options: RequestOptions,
    retry: { network: boolean; busy: boolean },
  ): Promise<{ value: T } | { retryAfterMs?: number }> {
    let response: Response;
    try {
      response = await this.send(`${this.base}${path}`, {
        method,
        headers: this.headers(options),
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        // The credential goes to NoMac and nowhere else: a redirect is refused, not followed.
        redirect: 'manual',
        signal: anySignal(options.signal, AbortSignal.timeout(options.timeoutMs ?? 90_000)),
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (retry.network) return {};
      throw new AppError(
        'COMMAND_FAILED',
        'NoMac did not answer.',
        { hint: 'Check the network, then retry.' },
        error,
      );
    }
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => {});
      throw new AppError(
        'COMMAND_FAILED',
        'NoMac answered with a redirect, which this plugin does not follow with a credential.',
        { status: response.status },
      );
    }
    const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (response.ok) return { value: payload as T };
    if (PASSING.has(response.status) && (retry.network || (retry.busy && response.status === 429)))
      return { retryAfterMs: retryAfter(response) };
    throw this.endsAt === undefined
      ? nomacError(response.status, payload)
      : attachedPhoneError(response.status, payload);
  }

  /** Whether this client drives a phone another owner booked, by that phone's token. */
  get attached(): boolean {
    return this.endsAt !== undefined;
  }

  /** An attached phone's token is not sent past its end: the booking is over by then. */
  private assertTokenCurrent(): void {
    if (this.endsAt !== undefined && Date.now() >= this.endsAt) {
      throw new AppError('COMMAND_FAILED', "The NoMac phone's token expired.", {
        reason: CLOUD_ATTACHMENT_REASONS.tokenRejected.reason,
        hint: 'Run agent-device connect again to renew it, or disconnect to end the session.',
      });
    }
  }

  /** Starting, stopping and listing phones need the account's key; a phone token never does them. */
  private assertAccount(what: string): void {
    if (this.attached) {
      throw new AppError('UNSUPPORTED_OPERATION', `An attached NoMac phone cannot ${what}.`, {
        hint: 'The service that booked the phone starts and stops it.',
      });
    }
  }

  private headers(options: RequestOptions): Record<string, string> {
    return {
      authorization: this.auth,
      'user-agent': this.userAgent,
      ...(options.idempotencyKey ? { 'idempotency-key': options.idempotencyKey } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
    };
  }

  async startPhone(
    requestKey: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<NomacPhone> {
    this.assertAccount('start a phone');
    return (
      await this.request<{ session: NomacPhone }>('POST', SESSIONS, {
        body,
        idempotencyKey: requestKey,
        signal,
      })
    ).session;
  }

  async readPhone(id: string, signal?: AbortSignal): Promise<NomacPhone> {
    return (
      await this.request<{ session: NomacPhone }>('GET', `${SESSIONS}/${encodeURIComponent(id)}`, {
        signal,
      })
    ).session;
  }

  async stopPhone(id: string, signal?: AbortSignal): Promise<NomacPhone> {
    this.assertAccount('stop a phone');
    return (
      await this.request<{ session: NomacPhone }>(
        'DELETE',
        `${SESSIONS}/${encodeURIComponent(id)}`,
        { signal },
      )
    ).session;
  }

  /** The phones with a label: a lease's own, to find after the daemon lost track of it. */
  async phonesWithLabel(label: string, signal?: AbortSignal): Promise<NomacPhone[]> {
    this.assertAccount('list phones');
    return (
      await this.request<{ sessions: NomacPhone[] }>(
        'GET',
        `${SESSIONS}?label=${encodeURIComponent(label)}`,
        { signal },
      )
    ).sessions;
  }

  /**
   * Runs one of simulator-use's tools on the phone and waits for its result. A long build that hands
   * back a job is followed with job_status until it ends; one still running past the budget fails
   * instead of passing for a finished one.
   */
  async tool(
    id: string,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<NomacToolResult> {
    let result = await this.call(id, name, args, signal);
    const job = result.isError ? undefined : JOB.exec(result.text)?.[1];
    if (!job) return result;
    const by = Date.now() + this.budgets.jobMs;
    for (let round = 1; ; round++) {
      result = await this.call(id, 'job_status', { job_id: job }, signal);
      if (result.isError || (!STILL_RUNNING.test(result.text) && !JOB.test(result.text)))
        return result;
      if (Date.now() >= by) {
        throw new AppError(
          'COMMAND_FAILED',
          `NoMac's phone was still running ${name} (job ${job}) after ${Math.round(this.budgets.jobMs / 1000)} s.`,
          { tool: name, nomacJob: job, hint: 'job_cancel stops it on the phone.' },
        );
      }
      // job_status itself waits up to 40 s; a quick answer still leaves a little room between reads.
      await sleep(Math.min(round, 4) * 250, undefined, { signal });
    }
  }

  private async call(
    id: string,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<NomacToolResult> {
    const path = `${SESSIONS}/${encodeURIComponent(id)}`;
    let answer = await this.request<Record<string, any>>(
      'POST',
      `${path}/tools/${encodeURIComponent(name)}`,
      {
        body: args,
        idempotencyKey: nomacRequestKey(name),
        signal,
      },
    );
    const by = Date.now() + this.budgets.callMs;
    while (answer.state === 'running' && typeof answer.id === 'string') {
      if (Date.now() >= by) {
        throw new AppError(
          'COMMAND_FAILED',
          `NoMac's phone was still running ${name} after ${Math.round(this.budgets.callMs / 1000)} s.`,
          { tool: name, nomacCall: answer.id },
        );
      }
      await sleep(400, undefined, { signal });
      answer = await this.request<Record<string, any>>('GET', `${path}/calls/${answer.id}`, {
        signal,
      });
    }
    if (answer.state === 'cancelled')
      return { text: `${name} was cancelled.`, content: [], isError: true };
    if (!answer.result) {
      throw new AppError(
        'COMMAND_FAILED',
        `NoMac's phone could not run ${name}: ${answer.message ?? answer.error ?? answer.state}.`,
        {
          tool: name,
        },
      );
    }
    const content = (answer.result.content ?? []) as NomacToolContent[];
    const text = content
      .filter((c) => c.type === 'text')
      .map((c) => c.text ?? '')
      .join('\n');
    return { text, content, isError: Boolean(answer.result.isError) };
  }

  /** A file an answer names, by its link (no credential: the link is it). */
  async download(url: string, signal?: AbortSignal): Promise<Buffer> {
    if (!url.startsWith(`${this.base}/`))
      throw new AppError('COMMAND_FAILED', 'NoMac named a file somewhere else.', { url });
    const response = await this.transfer(
      'fetch a file',
      signal,
      async (transferSignal) => await this.send(url, { signal: transferSignal }),
    );
    if (!response.ok)
      throw new AppError(
        'COMMAND_FAILED',
        `NoMac could not hand over a file (${response.status}).`,
      );
    return Buffer.from(await response.arrayBuffer());
  }

  /**
   * One transfer outside NoMac's API (a file link, a signed upload): a network failure is a typed
   * COMMAND_FAILED like every other answer this client gives, and only the caller's abort stays raw.
   */
  private async transfer(
    what: string,
    signal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<Response>,
    timeoutMs = 60_000,
  ): Promise<Response> {
    try {
      return await run(anySignal(signal, AbortSignal.timeout(timeoutMs)));
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new AppError(
        'COMMAND_FAILED',
        `NoMac did not answer while trying to ${what}.`,
        { hint: 'Check the network, then retry.' },
        error,
      );
    }
  }

  /**
   * An archive (a .tar.gz or .zip of a .app built for the Simulator) into the phone's workspace under
   * `name`: uploaded to storage, then unpacked. Answers the unpacked root and the .app in it.
   */
  async uploadArchive(
    id: string,
    archive: Buffer,
    name: string,
    signal?: AbortSignal,
  ): Promise<{ root: string; app?: string }> {
    const path = `${SESSIONS}/${encodeURIComponent(id)}`;
    const sha256 = createHash('sha256').update(archive).digest('hex');
    const link = await this.request<{ upload_url: string }>('POST', `${path}/sync/upload`, {
      body: { size: archive.length, sha256 },
      signal,
    });
    const put = await this.transfer(
      'upload the app',
      signal,
      async (transferSignal) =>
        await this.send(link.upload_url, {
          method: 'PUT',
          body: new Uint8Array(archive),
          signal: transferSignal,
        }),
      30 * 60_000,
    );
    if (!put.ok)
      throw new AppError('COMMAND_FAILED', `NoMac's storage refused the upload (${put.status}).`);
    const key = nomacRequestKey('fetch');
    const by = Date.now() + this.budgets.unpackMs;
    for (;;) {
      const answer = await this.request<Record<string, any>>('POST', `${path}/sync/fetch`, {
        body: { sha256, name },
        idempotencyKey: key,
        signal,
      });
      if (answer.state === 'running') {
        if (Date.now() >= by) {
          throw new AppError(
            'COMMAND_FAILED',
            `NoMac's phone was still unpacking the app after ${Math.round(this.budgets.unpackMs / 1000)} s.`,
          );
        }
        await sleep(1000, undefined, { signal });
        continue;
      }
      if (answer.state !== 'done') {
        throw new AppError(
          'COMMAND_FAILED',
          `NoMac's phone could not unpack the app: ${answer.message ?? answer.error ?? answer.state}.`,
        );
      }
      return {
        root: String(answer.root),
        ...(typeof answer.app === 'string' ? { app: answer.app } : {}),
      };
    }
  }
}

/**
 * An attached phone's refusal: a token NoMac no longer takes is the booking's to renew, and a phone
 * that is gone ended the session. Nothing here names the token.
 */
function attachedPhoneError(status: number, payload: Record<string, unknown>): AppError {
  const error = (payload.error ?? {}) as { code?: string; message?: string };
  const details = { nomacCode: error.code, status };
  if (status === 401) {
    return new AppError('COMMAND_FAILED', error.message ?? "NoMac refused the phone's token.", {
      ...details,
      reason: CLOUD_ATTACHMENT_REASONS.tokenRejected.reason,
      hint: 'Run agent-device connect again to renew it, or disconnect to end the session.',
    });
  }
  if (error.code === 'session_not_found' || error.code === 'session_not_ready') {
    return new AppError('COMMAND_FAILED', error.message ?? 'The NoMac phone has ended.', {
      ...details,
      reason: CLOUD_ATTACHMENT_REASONS.sessionEnded.reason,
      hint: 'Run agent-device disconnect, then connect again for a new phone.',
    });
  }
  return nomacError(status, payload, false);
}

/** NoMac's refusal in agent-device's terms, NoMac's own code and words kept. */
function nomacError(status: number, payload: Record<string, unknown>, account = true): AppError {
  const error = (payload.error ?? {}) as { code?: string; message?: string };
  const message = error.message ?? `NoMac answered ${status}.`;
  const details = { nomacCode: error.code, status };
  if (status === 401 || status === 403) {
    return new AppError('UNAUTHORIZED', message, {
      ...details,
      ...(account
        ? { hint: 'Set NOMAC_API_KEY to an API key from https://nomac.app/dash/keys' }
        : {}),
    });
  }
  if (status === 402)
    return new AppError('COMMAND_FAILED', message, {
      ...details,
      hint: 'Add credit at https://nomac.app/dash',
    });
  if (status === 404) return new AppError('DEVICE_NOT_FOUND', message, details);
  if (status === 400 || status === 422) return new AppError('INVALID_ARGS', message, details);
  return new AppError('COMMAND_FAILED', message, details);
}

function retryAfter(response: Response): number | undefined {
  const seconds = Number(response.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 30) * 1000 : undefined;
}

function anySignal(...signals: (AbortSignal | undefined)[]): AbortSignal {
  return AbortSignal.any(signals.filter((s): s is AbortSignal => s !== undefined));
}

/**
 * Every request carries the account's key or the phone's token, so it goes over TLS. Plain http is only for a
 * NoMac running on this machine (local testing), and an address never carries a user name or password.
 */
function isSecureBase(value: string): boolean {
  const url = URL.parse(value);
  if (!url || url.username || url.password) return false;
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHostname(url.hostname));
}
