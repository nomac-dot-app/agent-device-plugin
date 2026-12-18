import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type {
  DeviceInventoryProvider,
  DeviceLease,
  LeaseLifecycleContext,
  LeaseLifecycleProvider,
  ProviderDeviceInstallOptions,
  ProviderDeviceInstallResult,
  ProviderDeviceRuntime,
  ProviderExpiredLeaseRecovery,
  ProviderRentalIdentity,
} from '@agent-device/contracts/device';
import type { Interactor, RunnerContext } from '@agent-device/contracts/interactor-types';
import {
  providerRuntimeInstance,
  providerRuntimeOwner,
} from '@agent-device/contracts/platform-runtime';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeProviderModule,
} from '@agent-device/contracts/platform-runtime-operations';
import { rejectRefusedProviderProfileFields } from '@agent-device/contracts/provider-profile-fields';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, CLOUD_ATTACHMENT_REASONS } from '@agent-device/kernel/errors';
import { type NomacAttachedPhone, nomacAssignment } from './attachment.ts';
import { NOMAC_DEFAULT_BASE_URL, NomacClient, type NomacPhone } from './client.ts';
import {
  buildNomacDevice,
  isNomacLeaseBackend,
  NOMAC_PROFILE_FIELDS,
  NOMAC_PROVIDER,
  type NomacPhoneDevice,
  nomacPhoneDevice,
  parseNomacDeviceId,
  readNomacPhoneDevice,
} from './device.ts';
import { createNomacIosInteractor } from './interactor.ts';
import { NomacPhoneState } from './phone-state.ts';

export type NomacRuntimeOptions = Readonly<{
  /** The NoMac account's API key (nmk_...); a lease refuses without one. */
  apiKey?: string;
  /** https://nomac.app unless set (tests, a staging host). */
  baseUrl?: string;
  /**
   * A phone another owner booked: the runtime drives it with its token and never starts or stops a
   * phone. Its address is always https://nomac.app.
   */
  attached?: NomacAttachment;
  clientVersion: string;
  /** The phone's limits; NoMac's own defaults (2 hours, 10 idle minutes, $5) when left out. */
  maxDurationSeconds?: number;
  idleTimeoutSeconds?: number;
  spendCapMicrounits?: string;
  fetch?: typeof fetch;
  /** How often a phone that is not ready yet is read again (1 s). */
  readyPollMs?: number;
  /** How long a lost start waits before its phone is looked up by label a second time (2 s). */
  labelRetryMs?: number;
  /** How often a lease's beat asks NoMac whether its phone still runs (10 s). */
  beatReadMs?: number;
  /** The host's environment, for the tar that packs an app to install (its PATH and locale). */
  env?: Readonly<Record<string, string | undefined>>;
}>;

export type NomacAttachment = Readonly<{
  phone: NomacAttachedPhone;
  /** Epoch ms: the booking's end, after which nothing is sent with the token. */
  endsAt: number;
}>;

type NomacSession = Readonly<{
  lease: DeviceLease;
  phoneId: string;
  phone: NomacPhoneDevice;
  device: DeviceInfo;
  state: NomacPhoneState;
}>;

/** What the platform runtime needs to reach one phone outside the interactor. */
export type NomacPhoneHandle = Readonly<{
  client: NomacClient;
  phoneId: string;
  phone: NomacPhoneDevice;
  state: NomacPhoneState;
}>;

export type NomacRuntime = ProviderDeviceRuntime & {
  recoverExpiredLease: ProviderExpiredLeaseRecovery;
  hasLiveSession(device: DeviceInfo): boolean;
  phoneFor(device: DeviceInfo): NomacPhoneHandle | undefined;
};

export type NomacRuntimeRegistration = Readonly<{
  runtime: NomacRuntime;
  platformModule: PlatformRuntimeProviderModule;
}>;

// A phone from the pool is ready in seconds; one that waits in line, up to 5 minutes.
const READY_WAIT_MS = 6 * 60_000;
const READY_POLL_MS = 1_000;
const LABEL_RETRY_MS = 2_000;
// The client beats as often as every second during an upload: NoMac is asked about a phone at most this often.
const BEAT_READ_MS = 10_000;
const LIVE_STATES = new Set(['queued', 'provisioning', 'ready']);
const ENDED_STATES = new Set(['failed', 'stopped', 'stopping']);

export function createNomacRuntime(options: NomacRuntimeOptions): NomacRuntimeRegistration {
  const runtime = new NomacRuntimeImplementation(options);
  const owner = providerRuntimeOwner(NOMAC_PROVIDER, runtime.rentalRecoveryPrincipal);
  if (owner.kind !== 'provider-runtime') throw new TypeError('Invalid NoMac runtime owner');
  return Object.freeze({
    runtime,
    platformModule: Object.freeze({
      owner,
      loadRuntime: async (host: PlatformRuntimeHost) => {
        const { createNomacPlatformRuntimeOwner } = await import('./platform-runtime.ts');
        return createNomacPlatformRuntimeOwner({
          host,
          runtimeInstance: owner.instance,
          ownsDevice: (device) => runtime.ownsDevice(device),
          hasLiveSession: (device) => runtime.hasLiveSession(device),
          getInteractor: (device, runner) => runtime.getInteractor(device, runner),
          phoneFor: (device) => runtime.phoneFor(device),
          installApp: async (device, appPath, appHint, signal) =>
            await runtime.installInstallablePath(
              device,
              appPath,
              { appIdentifierHint: appHint },
              signal,
            ),
        });
      },
    }),
  });
}

class NomacRuntimeImplementation implements NomacRuntime {
  readonly provider = NOMAC_PROVIDER;
  /** A digest of the account and NoMac's address, or of the attached phone: never the key itself. */
  readonly rentalRecoveryPrincipal: string;
  private readonly options: NomacRuntimeOptions;
  /** NoMac's client: a daemon without a key still starts, and only its requests (a lease's) refuse. */
  private readonly client: NomacClient;
  private readonly sessions = new Map<string, NomacSession>();
  private readonly readyPollMs: number;
  private readonly labelRetryMs: number;
  private readonly beatReadMs: number;
  private readonly attached: NomacAttachment | undefined;
  /** When a beat last asked NoMac about each lease's phone (epoch ms). */
  private readonly beatReadAt = new Map<string, number>();
  /** Allocations still starting their phone: a shutdown waits for each, which stops what it started. */
  private readonly allocations = new Set<Promise<unknown>>();
  /** Aborted by shutdown, so a phone still starting stops waiting and is stopped by its allocation. */
  private readonly closing = new AbortController();
  private shutDown = false;

  readonly leaseLifecycle: LeaseLifecycleProvider = {
    allocate: async (lease, context) =>
      this.attached
        ? await this.attach(lease, this.attached, context)
        : await this.allocate(lease, context),
    recoverRental: async (lease, identity, recordInstance) =>
      await this.recoverRental(lease, identity, recordInstance),
    heartbeat: async (lease, context) => await this.heartbeat(lease, context),
    release: async (lease) => {
      if (lease.leaseProvider !== this.provider) return undefined;
      try {
        return { release: 'confirmed', provider: await this.release(lease) };
      } catch (error) {
        return { release: 'unknown', error };
      }
    },
  };

  readonly recoverExpiredLease: ProviderExpiredLeaseRecovery = async (lease) => {
    requireNomacLease(lease, 'recover');
    await this.release(lease);
  };

  readonly deviceInventoryProvider: DeviceInventoryProvider = async (request) => {
    if (request.leaseProvider !== this.provider || !request.leaseId) return null;
    const session = this.liveSession(request.leaseId);
    if (!session) return null;
    if (request.platform && request.platform !== 'ios' && request.platform !== 'apple') return [];
    return [session.device];
  };

  constructor(options: NomacRuntimeOptions) {
    this.options = options;
    this.attached = options.attached;
    this.readyPollMs = options.readyPollMs ?? READY_POLL_MS;
    this.labelRetryMs = options.labelRetryMs ?? LABEL_RETRY_MS;
    this.beatReadMs = options.beatReadMs ?? BEAT_READ_MS;
    if (options.attached) {
      const { phone, endsAt } = options.attached;
      this.client = new NomacClient({
        phoneToken: { token: phone.token, endsAt },
        baseUrl: phone.apiUrl,
        clientVersion: options.clientVersion,
        fetch: options.fetch,
      });
      this.rentalRecoveryPrincipal = providerRuntimeInstance(NOMAC_PROVIDER, [
        ['attachedPhone', nomacAssignment(phone)],
      ]);
      return;
    }
    this.client = new NomacClient(options);
    this.rentalRecoveryPrincipal = providerRuntimeInstance(NOMAC_PROVIDER, [
      // The address the client calls: https://nomac.app/ and https://nomac.app are one account.
      ['apiUrl', (options.baseUrl ?? NOMAC_DEFAULT_BASE_URL).replace(/\/+$/, '')],
      ['apiKey', options.apiKey],
    ]);
  }

  ownsDevice(device: DeviceInfo): boolean {
    return parseNomacDeviceId(device.id) !== undefined;
  }

  hasLiveSession(device: DeviceInfo): boolean {
    return this.sessionFor(device) !== undefined;
  }

  getInteractor(device: DeviceInfo, runner?: RunnerContext): Interactor | undefined {
    const session = this.sessionFor(device);
    return session
      ? createNomacIosInteractor({
          client: this.client,
          phoneId: session.phoneId,
          state: session.state,
          ...(runner?.signal ? { signal: runner.signal } : {}),
        })
      : undefined;
  }

  phoneFor(device: DeviceInfo): NomacPhoneHandle | undefined {
    const session = this.sessionFor(device);
    return session
      ? {
          client: this.client,
          phoneId: session.phoneId,
          phone: session.phone,
          state: session.state,
        }
      : undefined;
  }

  async installApp(
    device: DeviceInfo,
    app: string,
    appPath: string,
    options?: ProviderDeviceInstallOptions,
  ): Promise<ProviderDeviceInstallResult | undefined> {
    return await this.installInstallablePath(device, appPath, {
      ...options,
      appIdentifierHint: options?.appIdentifierHint ?? app,
    });
  }

  /**
   * A .app built for the Simulator (or a .zip or .tar.gz of one) onto the phone: packed, uploaded to
   * NoMac's storage, unpacked into the phone's workspace, then installed.
   */
  async installInstallablePath(
    device: DeviceInfo,
    installablePath: string,
    options?: ProviderDeviceInstallOptions,
    signal?: AbortSignal,
  ): Promise<ProviderDeviceInstallResult | undefined> {
    const session = this.sessionFor(device);
    if (!session) return undefined;
    const archive = await packApp(installablePath, this.options.env ?? {});
    try {
      const name = `agent-device-${createHash('sha256').update(path.resolve(installablePath)).digest('hex').slice(0, 16)}`;
      const unpacked = await this.client.uploadArchive(
        session.phoneId,
        await fs.promises.readFile(archive.file),
        name,
        signal,
      );
      if (!unpacked.app) {
        throw new AppError(
          'INVALID_ARGS',
          `${path.basename(installablePath)} holds no .app built for the Simulator.`,
          {
            hint: 'Build with xcodebuild -sdk iphonesimulator; the .app is under Build/Products/Debug-iphonesimulator.',
          },
        );
      }
      const installed = await this.client.tool(
        session.phoneId,
        'app_control',
        { action: 'install', app: unpacked.app },
        signal,
      );
      if (installed.isError) {
        throw new AppError(
          'COMMAND_FAILED',
          `NoMac's phone could not install the app: ${installed.text.split('\n')[0]}`,
        );
      }
      // "Installed Demo (dev.simtap.demo) on iPhone 17 Pro (iOS 27.2).": an app's name may hold parentheses of
      // its own, so the bundle id is the last parenthesis before " on ".
      const named = /Installed (.+) \(([A-Za-z0-9.-]+)\) on /.exec(installed.text);
      const bundleId = named?.[2] ?? options?.appIdentifierHint;
      if (bundleId) session.state.removedApps.delete(bundleId);
      return {
        ...(bundleId ? { bundleId, launchTarget: bundleId } : {}),
        ...(named?.[1] ? { appName: named[1] } : {}),
      };
    } finally {
      await archive.cleanup();
    }
  }

  /**
   * Stops every phone this runtime started, those still starting too, and refuses any later allocation. A
   * phone that could not be stopped is billed until its idle timeout, so each one is named in the error. An
   * attached runtime started none: it only lets go of the phone it drove, which its owner ends.
   */
  async shutdown(): Promise<void> {
    this.shutDown = true;
    // A phone still starting stops waiting; its allocation then stops it, or names it if it cannot.
    this.closing.abort();
    const starting = await Promise.allSettled(this.allocations);
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    this.beatReadAt.clear();
    if (this.attached) return;
    const stops = await Promise.allSettled(
      sessions.map(async (session) => await this.stopIfLive(session.phoneId)),
    );
    const left: string[] = [];
    const causes: unknown[] = [];
    stops.forEach((stop, i) => {
      if (stop.status === 'rejected') {
        left.push(sessions[i]!.phoneId);
        causes.push(stop.reason);
      }
    });
    for (const allocation of starting) {
      if (allocation.status !== 'rejected' || !(allocation.reason instanceof AppError)) continue;
      const phone = allocation.reason.details?.nomacPhoneNotStopped;
      if (typeof phone !== 'string') continue;
      left.push(phone);
      causes.push(allocation.reason);
    }
    if (left.length === 0) return;
    throw new AppError(
      'COMMAND_FAILED',
      `NoMac could not stop ${left.length === 1 ? 'a phone' : `${String(left.length)} phones`} this daemon started: ${left.join(', ')}.`,
      {
        nomacPhonesNotStopped: left,
        hint: 'Each stops by itself after its idle timeout; to stop one now, stop it on nomac.app.',
      },
      new AggregateError(causes, 'NoMac phones not stopped'),
    );
  }

  /**
   * A lease's beat: a phone that ended outside the daemon (its time limit, idle timeout or spend cap, the
   * account's credit, a stop on nomac.app, an attached phone's owner) ends its lease, with the reason the
   * daemon ends a lease on. NoMac is asked at most every beatReadMs per lease, and a read that fails
   * (the network, a busy NoMac) says nothing, so only NoMac's own answer ends a lease.
   */
  private async heartbeat(
    lease: DeviceLease,
    context?: LeaseLifecycleContext,
  ): Promise<Record<string, unknown> | undefined> {
    if (lease.leaseProvider !== this.provider) return undefined;
    const session = this.sessions.get(lease.leaseId);
    if (!session) return undefined;
    const now = Date.now();
    let phone: NomacPhone | undefined;
    if (!this.attached || now < this.attached.endsAt) {
      if (now < (this.beatReadAt.get(lease.leaseId) ?? 0) + this.beatReadMs) return undefined;
      this.beatReadAt.set(lease.leaseId, now);
      try {
        phone = await this.client.readPhone(session.phoneId, context?.signal);
      } catch (error) {
        // A phone NoMac no longer has has ended; any other failure says nothing.
        if (!(error instanceof AppError && error.code === 'DEVICE_NOT_FOUND')) return undefined;
      }
      if (phone && !ENDED_STATES.has(phone.state)) return undefined;
    }
    // A release that ran during the read already took the lease.
    if (this.sessions.get(lease.leaseId) !== session) return undefined;
    this.sessions.delete(lease.leaseId);
    this.beatReadAt.delete(lease.leaseId);
    const why = phone
      ? (phone.failure_code ?? phone.state)
      : this.attached && now >= this.attached.endsAt
        ? 'its booking ended'
        : 'gone';
    const { LEASE_REASONS } = await import('@agent-device/contracts/lease-scope');
    throw new AppError('COMMAND_FAILED', `The NoMac phone has ended (${why}).`, {
      reason: LEASE_REASONS.instanceEnded.reason,
      nomacPhoneId: session.phoneId,
      ...(phone?.failure_code ? { failureCode: phone.failure_code } : {}),
      hint: this.attached
        ? 'Run agent-device disconnect, then connect again for a new phone.'
        : 'A new lease starts a new phone.',
    });
  }

  /**
   * Binds a lease to the phone another owner booked: one read of the phone, waiting while NoMac
   * still prepares it. One lease holds it at a time; a release only lets go of it.
   */
  private async attach(
    lease: DeviceLease,
    attached: NomacAttachment,
    context?: LeaseLifecycleContext,
  ): Promise<Record<string, unknown> | undefined> {
    if (lease.leaseProvider !== this.provider || !isNomacLeaseBackend(lease.backend))
      return undefined;
    const existing = this.liveSession(lease.leaseId);
    if (existing) return allocationResult(existing);
    if (this.shutDown) throw runtimeShutDown(lease);
    const holder = [...this.sessions.values()].find((s) => s.lease.leaseId !== lease.leaseId);
    if (holder) {
      throw new AppError('DEVICE_IN_USE', 'Another lease holds this attached NoMac phone.', {
        leaseId: lease.leaseId,
      });
    }
    context?.signal?.throwIfAborted();
    const deadline = Math.min(attached.endsAt, context?.deadline ?? Number.POSITIVE_INFINITY);
    const phone = await this.untilReady(
      await this.client.readPhone(attached.phone.phoneId, context?.signal),
      context,
      deadline,
    );
    context?.signal?.throwIfAborted();
    const kind = readNomacPhoneDevice(phone.device) ?? 'iphone';
    const session: NomacSession = {
      lease,
      phoneId: phone.id,
      phone: kind,
      device: buildNomacDevice(lease, kind),
      state: new NomacPhoneState(),
    };
    this.sessions.set(lease.leaseId, session);
    return allocationResult(session);
  }

  private async allocate(
    lease: DeviceLease,
    context?: LeaseLifecycleContext,
  ): Promise<Record<string, unknown> | undefined> {
    if (lease.leaseProvider !== this.provider || !isNomacLeaseBackend(lease.backend))
      return undefined;
    rejectRefusedProviderProfileFields(context?.flags, NOMAC_PROFILE_FIELDS);
    const existing = this.sessions.get(lease.leaseId);
    if (existing) return allocationResult(existing);
    if (this.shutDown) throw runtimeShutDown(lease);
    // Counted before anything is awaited, so a shutdown from here on waits for it and its cleanup.
    const allocation = this.startLease(lease, context);
    this.allocations.add(allocation);
    try {
      return await allocation;
    } finally {
      this.allocations.delete(allocation);
    }
  }

  private async startLease(
    lease: DeviceLease,
    leaseContext?: LeaseLifecycleContext,
  ): Promise<Record<string, unknown>> {
    // The request's own cancellation, or the runtime's shutdown, whichever comes first.
    const signal = leaseContext?.signal
      ? AbortSignal.any([leaseContext.signal, this.closing.signal])
      : this.closing.signal;
    const context: LeaseLifecycleContext = { ...leaseContext, signal };
    const phoneDevice = nomacPhoneDevice(context.flags);
    // An allocation cancelled before its start is sent starts nothing, so there is nothing to stop.
    context.signal?.throwIfAborted();
    let phoneId: string | undefined;
    // The lease's own request key: an allocation retried after a lost answer reaches the same phone.
    const requestKey = leaseRequestKey(lease.leaseId);
    try {
      // Journaled before the start, so a daemon that dies mid-start finds the phone again by label.
      context.rental?.beforeCreate(requestKey);
      const started = await this.client.startPhone(
        requestKey,
        {
          device: phoneDevice,
          label: leaseLabel(lease.leaseId),
          ...(this.phoneLimits() ? { limits: this.phoneLimits() } : {}),
        },
        context.signal,
      );
      phoneId = started.id;
      context.rental?.rented(started.id);
      const phone = await this.untilReady(started, context);
      context.signal?.throwIfAborted();
      const session: NomacSession = {
        lease,
        phoneId: phone.id,
        phone: phoneDevice,
        device: buildNomacDevice(lease, phoneDevice),
        state: new NomacPhoneState(),
      };
      this.sessions.set(lease.leaseId, session);
      return allocationResult(session);
    } catch (error) {
      // No exit but success keeps a phone: the daemon drops a lease that failed to allocate without
      // asking the provider to release it, so whatever this allocation started stops here. A cancelled
      // allocation ends with the cancellation itself, whichever await the abort reached; one the
      // shutdown ended, with the shutdown.
      const failure = leaseContext?.signal?.aborted
        ? leaseContext.signal.reason
        : this.closing.signal.aborted
          ? runtimeShutDown(lease)
          : error;
      throw await this.stopUnallocated(lease, phoneId, failure, error);
    }
  }

  /**
   * Ends a rental a previous daemon journaled: the phone it named, or the phones carrying the
   * lease's label when it never learned the id. True only once NoMac confirmed each is stopping or
   * gone. An attached runtime rents nothing, so it has nothing to end.
   */
  private async recoverRental(
    lease: DeviceLease,
    identity: ProviderRentalIdentity,
    recordInstance: (instanceId: string) => void,
  ): Promise<boolean> {
    requireNomacLease(lease, 'recover');
    if (this.attached) return true;
    if (identity.instanceId) {
      await this.stopIfLive(identity.instanceId);
      return true;
    }
    const phones = await this.phonesLabelled(leaseLabel(lease.leaseId));
    for (const phone of phones) {
      if (!LIVE_STATES.has(phone.state)) continue;
      recordInstance(phone.id);
      await this.stopIfLive(phone.id);
    }
    return true;
  }

  /** A stop of a phone NoMac no longer has is a confirmed stop. */
  private async stopIfLive(phoneId: string): Promise<void> {
    try {
      await this.client.stopPhone(phoneId);
    } catch (error) {
      if (error instanceof AppError && error.code === 'DEVICE_NOT_FOUND') return;
      throw error;
    }
  }

  /**
   * Stops the phone a failed or abandoned allocation started, with no signal, so the abort that ended
   * the allocation cannot stop the cleanup too. When the start's answer never came (aborted or lost in
   * flight) or was a 5xx, the phone NoMac may have made carries the lease's label and is found by it;
   * a start NoMac refused with a 4xx started nothing. A phone that cannot be stopped, or one the label
   * lookup never found, is named in the error, so it is never left unmentioned.
   */
  private async stopUnallocated(
    lease: DeviceLease,
    phoneId: string | undefined,
    error: unknown,
    cause: unknown = error,
  ): Promise<unknown> {
    // A 4xx refused the start; after a 5xx the phone may still have been made, so it is looked up. The
    // cause is what the start itself met, even when a cancellation or a shutdown names the failure.
    const refusedStart =
      phoneId === undefined &&
      cause instanceof AppError &&
      typeof cause.details?.status === 'number' &&
      cause.details.status < 500;
    if (refusedStart) return error;
    const label = leaseLabel(lease.leaseId);
    try {
      if (phoneId) {
        await this.stopIfLive(phoneId);
        return error;
      }
      const phones = await this.phonesLabelled(label);
      for (const phone of phones) {
        if (LIVE_STATES.has(phone.state)) await this.stopIfLive(phone.id);
      }
      return phones.length > 0
        ? error
        : phoneNotStopped(error, `the phone labelled ${label}, if NoMac made one`);
    } catch (stopError) {
      return phoneNotStopped(error, phoneId ?? `the phone labelled ${label}`, stopError);
    }
  }

  /**
   * The phones a lost start may have made. NoMac may not have recorded a start that was still in
   * flight when the allocation ended, so an empty answer is asked again once, after a short wait.
   */
  private async phonesLabelled(label: string): Promise<NomacPhone[]> {
    const phones = await this.client.phonesWithLabel(label);
    if (phones.length > 0) return phones;
    await sleep(this.labelRetryMs);
    return await this.client.phonesWithLabel(label);
  }

  private async untilReady(
    phone: NomacPhone,
    context?: LeaseLifecycleContext,
    deadline = Number.POSITIVE_INFINITY,
  ): Promise<NomacPhone> {
    const by = Math.min(
      Date.now() + READY_WAIT_MS,
      context?.deadline ?? Number.POSITIVE_INFINITY,
      deadline,
    );
    let current = phone;
    for (;;) {
      if (current.state === 'ready') return current;
      if (ENDED_STATES.has(current.state)) {
        throw new AppError(
          'COMMAND_FAILED',
          this.attached
            ? `The NoMac phone has ended (${current.failure_code ?? current.state}).`
            : `NoMac's phone did not start (${current.failure_code ?? current.state}).`,
          {
            nomacPhoneId: current.id,
            ...(this.attached
              ? {
                  reason: CLOUD_ATTACHMENT_REASONS.sessionEnded.reason,
                  hint: 'Run agent-device disconnect, then connect again for a new phone.',
                }
              : current.failure_code === 'capacity_unavailable'
                ? { hint: 'Every NoMac phone was in use for 5 minutes; try again.' }
                : {}),
          },
        );
      }
      if (Date.now() >= by) {
        throw new AppError(
          'COMMAND_FAILED',
          `NoMac's phone was not ready in time (${current.state}).`,
          { nomacPhoneId: current.id },
        );
      }
      await sleep(this.readyPollMs, undefined, { signal: context?.signal });
      current = await this.client.readPhone(current.id, context?.signal);
    }
  }

  /**
   * Ends the lease's phone, or throws so the daemon keeps the release pending and retries it. An
   * attached phone is only let go of: its owner ends it.
   */
  private async release(lease: DeviceLease): Promise<Record<string, unknown> | undefined> {
    const session = this.sessions.get(lease.leaseId);
    this.beatReadAt.delete(lease.leaseId);
    if (this.attached) {
      this.sessions.delete(lease.leaseId);
      return session ? { nomacPhoneId: session.phoneId } : undefined;
    }
    if (session) {
      await this.stopIfLive(session.phoneId);
      this.sessions.delete(lease.leaseId);
      return { nomacPhoneId: session.phoneId };
    }
    // A lease this daemon lost track of (a restart): its phones carry the lease's label.
    if (lease.leaseProvider !== this.provider || !isNomacLeaseBackend(lease.backend))
      return undefined;
    const phones = (await this.client.phonesWithLabel(leaseLabel(lease.leaseId))).filter((p) =>
      LIVE_STATES.has(p.state),
    );
    for (const phone of phones) await this.stopIfLive(phone.id);
    return phones.length
      ? { nomacPhoneId: phones[0]!.id, nomacPhoneCount: phones.length }
      : undefined;
  }

  private phoneLimits(): Record<string, unknown> | undefined {
    const { maxDurationSeconds, idleTimeoutSeconds, spendCapMicrounits } = this.options;
    if (
      maxDurationSeconds === undefined &&
      idleTimeoutSeconds === undefined &&
      spendCapMicrounits === undefined
    )
      return undefined;
    return {
      max_duration_seconds: maxDurationSeconds ?? 7200,
      idle_timeout_seconds: idleTimeoutSeconds ?? 600,
      spend_cap_microunits: spendCapMicrounits ?? '5000000',
    };
  }

  /** A lease's phone while it may be driven: an attached one only until its booking ends. */
  private liveSession(leaseId: string): NomacSession | undefined {
    if (this.attached && Date.now() >= this.attached.endsAt) return undefined;
    return this.sessions.get(leaseId);
  }

  private sessionFor(device: DeviceInfo): NomacSession | undefined {
    const parsed = parseNomacDeviceId(device.id);
    return parsed ? this.liveSession(parsed.leaseId) : undefined;
  }
}

/** What the lease lifecycle reports: the phone, as NoMac names it, and the device it is. */
function allocationResult(session: NomacSession): Record<string, unknown> {
  return {
    nomacPhoneId: session.phoneId,
    providerSessionId: session.phoneId,
    device: session.device,
  };
}

/** Recovery and lifecycle calls arrive for one provider's lease; anything else is a routing bug. */
function requireNomacLease(lease: DeviceLease, operation: 'recover' | 'release'): void {
  if (lease.leaseProvider === NOMAC_PROVIDER && isNomacLeaseBackend(lease.backend)) return;
  throw new AppError('UNSUPPORTED_OPERATION', `NoMac cannot ${operation} this lease.`, {
    leaseId: lease.leaseId,
    leaseProvider: lease.leaseProvider,
    leaseBackend: lease.backend,
  });
}

/** A lease asked of a runtime that is shutting down, or one the shutdown ended while its phone started. */
function runtimeShutDown(lease: DeviceLease): AppError {
  return new AppError(
    'SESSION_NOT_FOUND',
    `Cannot allocate NoMac lease '${lease.leaseId}': this runtime is shut down.`,
    { hint: 'Start the daemon again to allocate a NoMac phone.' },
  );
}

/** The allocation's error, naming the phone it may have left running. */
function phoneNotStopped(error: unknown, phone: string, stopError?: unknown): unknown {
  const details = {
    nomacPhoneNotStopped: phone,
    ...(stopError === undefined
      ? {}
      : { stopError: stopError instanceof Error ? stopError.message : String(stopError) }),
  };
  if (error instanceof AppError) {
    error.details = { ...error.details, ...details };
    return error;
  }
  return new AppError(
    'COMMAND_FAILED',
    `The NoMac allocation failed and ${phone} could not be stopped; stop it on nomac.app.`,
    details,
    error,
  );
}

/** NoMac's request keys take [A-Za-z0-9_.:-]{8,128}; a lease id that does not fit is hashed. */
export function leaseRequestKey(leaseId: string): string {
  const key = `agent-device-lease-${leaseId}`;
  return /^[A-Za-z0-9_.:-]{8,128}$/.test(key) ? key : `agent-device-lease-${hash(leaseId)}`;
}

/** NoMac's labels take [A-Za-z0-9._:@-]{1,64}. */
export function leaseLabel(leaseId: string): string {
  const label = `agent-device-${leaseId}`;
  return /^[A-Za-z0-9._:@-]{1,64}$/.test(label) ? label : `agent-device-${hash(leaseId)}`;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 32);

const execFileAsync = promisify(execFile);

/** The archive NoMac unpacks: a .zip or .tar.gz as it is, a .app directory packed into a .tar.gz. */
async function packApp(
  installablePath: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ file: string; cleanup(): Promise<void> }> {
  const stat = await fs.promises.stat(installablePath).catch(() => undefined);
  if (!stat) throw new AppError('INVALID_ARGS', `No app at ${installablePath}.`);
  if (stat.isFile()) {
    if (/\.ipa$/i.test(installablePath)) {
      throw new AppError(
        'INVALID_ARGS',
        'An .ipa is built for a real iPhone; NoMac phones are Simulators and need a Simulator .app.',
      );
    }
    if (!/\.(zip|tar\.gz|tgz)$/i.test(installablePath))
      throw new AppError(
        'INVALID_ARGS',
        `${path.basename(installablePath)} is not a .app, .zip or .tar.gz.`,
      );
    return { file: installablePath, cleanup: async () => {} };
  }
  if (!/\.app\/?$/.test(installablePath))
    throw new AppError('INVALID_ARGS', `${path.basename(installablePath)} is not a .app.`);
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agent-device-nomac-'));
  const cleanup = async () => await fs.promises.rm(dir, { recursive: true, force: true });
  const file = path.join(dir, 'app.tar.gz');
  const resolved = path.resolve(installablePath.replace(/\/$/, ''));
  try {
    await execFileAsync(
      'tar',
      ['-czf', file, '-C', path.dirname(resolved), path.basename(resolved)],
      { env: { ...env, COPYFILE_DISABLE: '1' } },
    );
  } catch (error) {
    await cleanup();
    throw new AppError(
      'COMMAND_FAILED',
      `Could not pack ${path.basename(resolved)} for NoMac.`,
      undefined,
      error,
    );
  }
  return { file, cleanup };
}
