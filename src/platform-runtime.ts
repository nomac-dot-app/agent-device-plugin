import { setTimeout as sleep } from 'node:timers/promises';
import { createProviderAppLogOperations } from '@agent-device/capture-kit/provider-app-log';
import type {
  AppDeploymentInput,
  AppDeploymentResult,
  AppUninstallResult,
  DeployMaterializedAppInput,
  MaterializeAppSourceInput,
  PushNotificationInput,
} from '@agent-device/contracts/app-deployment-runtime';
import {
  applicationLifecycleOperationFacts,
  availableApplicationLifecycleOperations,
} from '@agent-device/contracts/application-lifecycle-runtime';
import {
  bindDirectApplicationLifecycle,
  bindProviderApplicationLifecycleInteractor,
} from '@agent-device/contracts/application-lifecycle-interaction';
import { appEventRuntimeOperationFacts } from '@agent-device/contracts/app-event-runtime';
import { backRuntimeOperationFacts } from '@agent-device/contracts/back-runtime';
import type { ProviderDeviceInstallResult, SetFoldPoseInput } from '@agent-device/contracts/device';
import {
  bindProviderFocusInteractor,
  focusRuntimeOperationFacts,
} from '@agent-device/contracts/focus-runtime';
import {
  FOLD_REASONS,
  foldRuntimeOperationFacts,
  type SetFoldPoseResult,
} from '@agent-device/contracts/fold-runtime';
import { bindAdmittedProviderInteractorOperations } from '@agent-device/contracts/interactor-operation-binding';
import { INTERACTOR_OPERATIONS } from '@agent-device/contracts/interactor-operation-catalog';
import type { Interactor, RunnerContext } from '@agent-device/contracts/interactor-types';
import {
  type DeviceBinding,
  PLATFORM_RUNTIME_REASONS,
  providerRuntimeOwner,
  type RuntimeFacts,
  type RuntimeOperationFact,
  type RuntimeOperationUnavailability,
  sameRuntimeOwner,
  unavailableFact,
} from '@agent-device/contracts/platform-runtime';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeOperations,
  PlatformRuntimeOwner,
} from '@agent-device/contracts/platform-runtime-operations';
import { createUnavailablePlatformRuntimeFacts } from '@agent-device/contracts/platform-runtime-unavailable';
import {
  bindProviderScreenshotInteractor,
  defaultCaptureOnly,
  screenshotRuntimeOperationFacts,
} from '@agent-device/contracts/screenshot-runtime';
import {
  bindProviderScrollInteractor,
  scrollRuntimeOperationFacts,
} from '@agent-device/contracts/scroll-runtime';
import { settingsRuntimeOperationFacts } from '@agent-device/contracts/settings-runtime';
import {
  bindProviderSnapshotInteractor,
  snapshotRuntimeOperationFacts,
} from '@agent-device/contracts/snapshot-runtime';
import { systemButtonRuntimeOperationFacts } from '@agent-device/contracts/system-button-runtime';
import {
  bindProviderTouchInteractor,
  touchRuntimeOperationFacts,
} from '@agent-device/contracts/touch-runtime';
import {
  bindProviderTypeTextInteractor,
  typeTextRuntimeOperationFacts,
} from '@agent-device/contracts/type-text-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import {
  createNomacAppLogReader,
  type NomacAppLogDescriptor,
  nomacAppLogDescriptorCodec,
} from './app-logs.ts';
import {
  isFoldableNomacDevice,
  isSupportedNomacDevice,
  NOMAC_PROVIDER,
  parseNomacDeviceId,
} from './device.ts';
import { failure } from './interactor.ts';
import type { NomacPhoneHandle } from './runtime.ts';

const available = Object.freeze({ available: true } as const);
const unsupported = (message: string) =>
  unavailableFact(PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason, message);

/** Every operation's verdict when the device names no live NoMac phone. */
const liveSessionUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.ownerCapabilityMissing.reason,
  'NoMac requires a live phone for this device; open it again to start one.',
);

// What a live NoMac phone does not serve through agent-device, each with where to go instead.
const GAPS = {
  apps: unsupported('NoMac does not list installed apps; open an app by its bundle id.'),
  appState: unsupported('NoMac does not report which app is in the foreground.'),
  network: unsupported(
    "NoMac does not capture network traffic for agent-device; `simulator-use cloud tunnel` lists a local backend's requests.",
  ),
  screenRecording: unsupported(
    'NoMac records every phone as its replay; a recording is not started from agent-device.',
  ),
  viewport: unsupported('NoMac phones keep their screen size.'),
  gesture: unsupported(
    'NoMac does not run portable gesture plans; tap, long press, scroll, swipe by scroll and type are available.',
  ),
  elementText: unsupported('NoMac-owned devices read element text from the captured tree only.'),
  orientation: unsupported('NoMac phones stay in portrait: simulator-use does not rotate them.'),
  fold: unavailableFact(
    PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
    'Only the iPhone Duo folds; connect with --device iphone-duo for one.',
  ),
  telephony: unsupported('NoMac phones have no telephony.'),
  tvRemote: unavailableFact(
    PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
    'NoMac phones have no TV remote.',
  ),
  keyboard: unsupported(
    'NoMac does not expose keyboard actions; type, fill and back are available.',
  ),
  voiceOver: unsupported('NoMac does not expose VoiceOver.'),
  clipboard: unsupported('NoMac does not expose the pasteboard.'),
  systemButton: unsupported('NoMac phones press home only.'),
  settings: unsupported(
    'NoMac sets appearance, location, permission, text-size, timezone and locale; it does not expose this setting.',
  ),
  alert: unsupported(
    'NoMac grants an installed app its permissions, so their prompts do not appear; a system alert shows in the snapshot, where press answers it.',
  ),
  audioProbe: unsupported('NoMac does not expose the audio probe.'),
  perf: unsupported('NoMac does not expose frame, memory or profiler counters.'),
  shutdown: unsupported('NoMac owns the phone lifecycle; disconnecting ends it.'),
  customSnapshotActions: unsupported(
    'Custom snapshot actions need the Apple runner, which NoMac phones do not expose.',
  ),
  headless: unsupported('Headless boot is unavailable for provider-owned devices.'),
  runtimeHints: unsupported('Runtime hints are not applied to provider-owned devices.'),
  appleRunner: unsupported('Apple runner preparation is unavailable for NoMac phones.'),
  portReverse: unsupported(
    "NoMac phones reach a local port through `simulator-use cloud tunnel`, on a port of the phone's own.",
  ),
} satisfies Record<string, RuntimeOperationUnavailability>;

export type NomacPlatformRuntimeOwnerOptions = Readonly<{
  host: PlatformRuntimeHost;
  runtimeInstance: string;
  ownsDevice(device: DeviceInfo): boolean;
  hasLiveSession(device: DeviceInfo): boolean;
  getInteractor(device: DeviceInfo, runner?: RunnerContext): Interactor | undefined;
  phoneFor(device: DeviceInfo): NomacPhoneHandle | undefined;
  installApp(
    device: DeviceInfo,
    appPath: string,
    appHint: string | undefined,
    signal: AbortSignal,
  ): Promise<ProviderDeviceInstallResult | undefined>;
}>;

function lifecycleFacts(cell: RuntimeOperationFact) {
  return applicationLifecycleOperationFacts({
    resolveOpenTarget: cell,
    prepareApplicationOpen: cell,
    openApplication: cell,
    applyRuntimeHints: GAPS.runtimeHints,
    clearRuntimeHints: GAPS.runtimeHints,
    closeApplication: cell,
    finalizeApplicationClose: cell,
    prepareAppleRunner: GAPS.appleRunner,
    configureProviderPortReverse: GAPS.portReverse,
  });
}

/** What a NoMac phone serves: everything through its tools, or nothing without a live phone. */
function nomacRuntimeFacts(
  owner: ReturnType<typeof providerRuntimeOwner>,
  device: DeviceInfo,
  live: boolean,
): RuntimeFacts<PlatformRuntimeOperations> {
  const cell: RuntimeOperationFact =
    live && isSupportedNomacDevice(device) ? available : liveSessionUnavailable;
  const gap = (fact: RuntimeOperationUnavailability) =>
    cell.available ? fact : liveSessionUnavailable;
  const foldable = isFoldableNomacDevice(device);
  const base = createUnavailablePlatformRuntimeFacts(device, owner, {
    appLog: liveSessionUnavailable,
    apps: gap(GAPS.apps),
    appDeployment: liveSessionUnavailable,
    appState: gap(GAPS.appState),
    network: gap(GAPS.network),
    screenRecording: gap(GAPS.screenRecording),
    screenshot: liveSessionUnavailable,
    snapshot: liveSessionUnavailable,
    viewport: gap(GAPS.viewport),
    focus: liveSessionUnavailable,
    gesture: gap(GAPS.gesture),
    scroll: liveSessionUnavailable,
    typeText: liveSessionUnavailable,
    touch: gap(unsupported('NoMac taps, long-presses and fills at points.')),
    elementText: gap(GAPS.elementText),
    back: liveSessionUnavailable,
    orientation: gap(GAPS.orientation),
    fold: foldable ? liveSessionUnavailable : GAPS.fold,
    telephony: GAPS.telephony,
    tvRemote: GAPS.tvRemote,
    keyboard: gap(GAPS.keyboard),
    voiceOver: gap(GAPS.voiceOver),
    clipboard: gap(GAPS.clipboard),
    systemButton: gap(GAPS.systemButton),
    triggerAppEvent: liveSessionUnavailable,
    settings: gap(GAPS.settings),
    readAlert: gap(GAPS.alert),
    awaitAlert: gap(GAPS.alert),
    acceptAlert: gap(GAPS.alert),
    dismissAlert: gap(GAPS.alert),
    audioProbeCapture: gap(GAPS.audioProbe),
    audioProbeQuery: gap(GAPS.audioProbe),
    perf: gap(GAPS.perf),
    readiness: liveSessionUnavailable,
    shutdown: gap(GAPS.shutdown),
    lifecycle: lifecycleFacts(cell),
  });
  return Object.freeze({
    device: base.device,
    operations: Object.freeze({
      ...base.operations,
      ...snapshotRuntimeOperationFacts({
        capture: cell,
        customActions: gap(GAPS.customSnapshotActions),
        withoutActiveApp: cell,
      }),
      ...screenshotRuntimeOperationFacts({ capture: cell }),
      ...focusRuntimeOperationFacts({ focus: cell }),
      ...typeTextRuntimeOperationFacts({ type: cell }),
      ...touchRuntimeOperationFacts({
        unsupported: gap(unsupported('NoMac taps, long-presses and fills at points.')),
        tap: cell,
        longPress: cell,
        fill: cell,
      }),
      ...scrollRuntimeOperationFacts({ scroll: cell }),
      ...backRuntimeOperationFacts({ back: cell }),
      // An app event is a deep link, which the phone opens as it opens `open <url>`.
      ...appEventRuntimeOperationFacts({ triggerAppEvent: cell }),
      ...systemButtonRuntimeOperationFacts({ unsupported: gap(GAPS.systemButton), home: cell }),
      // simulator-use's app_control sets these; a read of any setting is not offered.
      ...settingsRuntimeOperationFacts({
        target: cell,
        unsupported: gap(GAPS.settings),
        write: {
          appearance: cell,
          location: cell,
          permission: cell,
          'text-size': cell,
          timezone: cell,
          locale: cell,
        },
      }),
      ...foldRuntimeOperationFacts({ fold: foldable ? cell : GAPS.fold }),
      // `logs start` follows simulator-use's app_logs into the session's app.log.
      appLogInspect: cell,
      appLogDoctor: cell,
      appLogStart: cell,
      appLogReattach: cell,
      appLogCleanup: cell,
      ensureReady: cell,
      bootTarget: cell,
      bootTargetHeadless: gap(GAPS.headless),
      deployApp: cell,
      materializeAppSource: cell,
      deployMaterializedApp: cell,
      sendPushNotification: cell,
      uninstallApp: cell,
    }),
  });
}

export function createNomacPlatformRuntimeOwner(
  options: NomacPlatformRuntimeOwnerOptions,
): PlatformRuntimeOwner {
  const owner = providerRuntimeOwner(NOMAC_PROVIDER, options.runtimeInstance);
  const ownsDevice = (device: DeviceInfo) =>
    isSupportedNomacDevice(device) && options.ownsDevice(device);
  const live = (device: DeviceInfo) => ownsDevice(device) && options.hasLiveSession(device);
  return Object.freeze({
    owner,
    ownsDevice,
    inspectFacts: async (device) => nomacRuntimeFacts(owner, device, live(device)),
    bind: async (request) => {
      if (request.intent.kind === 'exact-owner' && !sameRuntimeOwner(request.intent.owner, owner)) {
        throw new AppError('UNSUPPORTED_OPERATION', 'NoMac runtime owner identity does not match');
      }
      if (!isSupportedNomacDevice(request.device)) {
        throw new AppError('UNSUPPORTED_PLATFORM', 'NoMac serves iOS simulators it started');
      }
      if (!live(request.device)) {
        throw new AppError(
          'UNSUPPORTED_OPERATION',
          'The NoMac phone for this device is no longer live',
          { reason: PLATFORM_RUNTIME_REASONS.providerSessionUnavailable.reason },
        );
      }
      return bindNomacPhone(options, owner, request.device, request.scope.signal);
    },
    shutdown: async () => undefined,
  });
}

// iPhone Duo postures: simulator-use's names for agent-device's, and the angle its engine sets.
const FOLD_POSTURES = {
  closed: { posture: 'closed', hingeAngleDegrees: 0 },
  'half-open': { posture: 'book', hingeAngleDegrees: 90 },
  open: { posture: 'open', hingeAngleDegrees: 180 },
} as const;

const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;

function bindNomacPhone(
  options: NomacPlatformRuntimeOwnerOptions,
  owner: ReturnType<typeof providerRuntimeOwner>,
  device: DeviceInfo,
  signal: AbortSignal,
): DeviceBinding<PlatformRuntimeOperations> {
  const facts = nomacRuntimeFacts(owner, device, true);
  const resolveInteractor = (runner: RunnerContext) => options.getInteractor(device, runner);
  const phone = (): NomacPhoneHandle => {
    const handle = options.phoneFor(device);
    if (handle) return handle;
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'The NoMac phone for this device is no longer live.',
      {
        reason: PLATFORM_RUNTIME_REASONS.providerSessionUnavailable.reason,
      },
    );
  };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const { client, phoneId } = phone();
    return await client.tool(phoneId, name, args, signal);
  };
  const install = async (
    appPath: string,
    appHint: string | undefined,
  ): Promise<AppDeploymentResult> => {
    const result = await options.installApp(device, appPath, appHint, signal);
    if (!result)
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'The NoMac phone for this device is no longer live.',
      );
    return result;
  };
  /**
   * Whether an app is on the phone: app_logs answers "<id> is not installed" for an app the phone
   * does not have, and reads nothing else for a one-second window.
   */
  /**
   * simulator-use keeps no list of apps. `app_logs` says an app is not installed only when the phone
   * has no such app and it is not the app launched last, whose record outlives its removal: so that
   * answer is certain, and an app this runtime removed is kept apart.
   */
  const isInstalled = async (bundleId: string): Promise<boolean> => {
    const probe = await tool('app_logs', { app: bundleId, since: '1s' });
    return !(probe.isError && /\bis not installed on\b/.test(probe.text));
  };
  const uninstall = async (app: string): Promise<AppUninstallResult> => {
    const bundleId = requireBundleId(app, 'uninstall');
    const { state } = phone();
    // Removed by this runtime and not installed through it since: removed again all the same (a
    // phone without the app answers the same), so it is gone whatever happened on the phone meanwhile.
    const removedBefore = state.removedApps.has(bundleId);
    if (!removedBefore && !(await isInstalled(bundleId))) return { wasInstalled: false };
    const removed = await tool('app_control', { action: 'uninstall', app: bundleId });
    if (removed.isError) throw failure('uninstall', removed);
    state.removedApps.add(bundleId);
    return removedBefore ? { wasInstalled: false } : { wasInstalled: true, bundleId };
  };
  const appLogs = createProviderAppLogOperations<
    NomacAppLogDescriptor,
    ReturnType<typeof createNomacAppLogReader>
  >({
    host: options.host,
    device,
    owner,
    signal,
    provider: 'NoMac',
    backend: 'ios-simulator',
    sessionCheck: 'nomacPhoneLive',
    unavailableMessage: 'NoMac app logs require a live phone',
    codec: nomacAppLogDescriptorCodec,
    openCurrent: async () => {
      const handle = options.phoneFor(device);
      const leaseId = parseNomacDeviceId(device.id)?.leaseId;
      return handle && leaseId
        ? createNomacAppLogReader({ client: handle.client, leaseId, phoneId: handle.phoneId })
        : undefined;
    },
    describe: (reader, target) => ({
      transport: 'nomac-log-poller' as const,
      leaseId: reader.leaseId,
      phoneId: reader.phoneId,
      appBundleId: target.appBundleId,
      outputPath: target.outputPath,
      ...(target.lifetimeId === undefined ? {} : { lifetimeId: target.lifetimeId }),
    }),
    matchesDevice: (descriptor) => parseNomacDeviceId(device.id)?.leaseId === descriptor.leaseId,
    reconnect: async (descriptor) => {
      const handle = options.phoneFor(device);
      if (!handle) return { status: 'missing' };
      if (handle.phoneId !== descriptor.phoneId) return { status: 'ownership-lost' };
      return {
        status: 'opened',
        reader: createNomacAppLogReader({
          client: handle.client,
          leaseId: descriptor.leaseId,
          phoneId: handle.phoneId,
        }),
      };
    },
  });
  const operations = {
    ensureReady: async () => ({ ...device, booted: true }),
    bootTarget: async () => ({ ...device, booted: true }),
    ...availableApplicationLifecycleOperations(
      bindDirectApplicationLifecycle({
        owner: 'NoMac',
        openTargetIdentity: 'bundle-id',
        closeBeforeRelaunch: true,
        binding: bindProviderApplicationLifecycleInteractor({ device, signal, resolveInteractor }),
      }),
      lifecycleFacts(available),
    ),
    ...bindProviderSnapshotInteractor({
      device,
      signal,
      resolveInteractor,
      presentIosAcquisition: options.host.snapshot.presentIosAcquisition,
    }),
    ...bindProviderScreenshotInteractor({
      device,
      signal,
      resolveInteractor,
      captureCapabilities: defaultCaptureOnly('NoMac captures through its own API'),
    }),
    ...bindProviderFocusInteractor({ device, signal, resolveInteractor }),
    ...bindProviderTypeTextInteractor({ device, signal, resolveInteractor }),
    ...bindProviderTouchInteractor({
      device,
      signal,
      resolveInteractor,
      facts: facts.operations,
      pause: async (milliseconds) => await sleep(milliseconds, undefined, { signal }),
    }),
    ...bindProviderScrollInteractor({ device, signal, resolveInteractor }),
    ...bindAdmittedProviderInteractorOperations({
      operations: INTERACTOR_OPERATIONS,
      device,
      signal,
      resolveInteractor,
      facts: facts.operations,
    }),
    appLogInspect: appLogs.appLogInspect,
    appLogDoctor: appLogs.appLogDoctor,
    appLogStart: appLogs.appLogStart,
    appLogReattach: appLogs.appLogReattach,
    appLogCleanup: appLogs.appLogCleanup,
    // `reinstall` promises a clean app: the old one and its data go first, then the build goes on.
    deployApp: async (input: AppDeploymentInput) => {
      if (input.replaceExisting) await uninstall(requireBundleId(input.app, 'reinstall'));
      return await install(input.appPath, input.app);
    },
    materializeAppSource: async (input: MaterializeAppSourceInput) =>
      await options.host.appleDeployment.prepareArtifact(input, { signal }),
    deployMaterializedApp: async (input: DeployMaterializedAppInput) =>
      await install(input.artifact.installablePath, input.artifact.bundleId),
    uninstallApp: async (input: { app: string }) => await uninstall(input.app),
    sendPushNotification: async (input: PushNotificationInput) => {
      const bundleId = requireBundleId(input.appId, 'push');
      const sent = await tool('app_control', {
        action: 'push',
        app: bundleId,
        value: JSON.stringify(input.payload),
      });
      if (sent.isError) throw failure('push', sent);
      return {};
    },
    setFoldPose: async (input: SetFoldPoseInput): Promise<SetFoldPoseResult> => {
      if (input.pose === undefined) {
        throw new AppError(
          'UNSUPPORTED_OPERATION',
          'NoMac folds the iPhone Duo to closed, half-open or open; it does not play keyframes.',
          { reason: PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason },
        );
      }
      const { posture, hingeAngleDegrees } =
        FOLD_POSTURES[input.pose as keyof typeof FOLD_POSTURES];
      const folded = await tool('device_use', { fold: posture });
      if (folded.isError) throw failure('fold', folded);
      // Another posture, another screen in use: the next snapshot measures it.
      phone().state.screen = undefined;
      // simulator-use answers once the screen that goes with the posture is in use. Its fallback,
      // when its engine cannot run, moves the hinge without that check, and says so.
      if (/\(by AXe;/.test(folded.text)) {
        throw new AppError(
          'COMMAND_FAILED',
          `The iPhone Duo was folded ${input.pose}, but its screen was not confirmed yet.`,
          {
            reason: FOLD_REASONS.poseUnverified.reason,
            hint: 'Run snapshot in a few seconds to see the screen in use.',
            phoneAnswer: folded.text.slice(0, 500),
          },
        );
      }
      return { pose: input.pose, hingeAngleDegrees };
    },
  } satisfies Partial<DeviceBinding<PlatformRuntimeOperations>['operations']>;
  return Object.freeze({
    device,
    owner,
    facts,
    operations: Object.freeze(admittedOperations(facts, operations)),
    [Symbol.asyncDispose]: async () => undefined,
  });
}

/**
 * Drops every operation the binding's own facts refused, so a caller cannot reach one the facts said
 * NoMac has no action for (fold on a phone that does not fold).
 */
function admittedOperations(
  facts: RuntimeFacts<PlatformRuntimeOperations>,
  operations: Partial<PlatformRuntimeOperations>,
): Partial<PlatformRuntimeOperations> {
  const admitted: Record<string, unknown> = {};
  for (const [key, operation] of Object.entries(operations)) {
    if (facts.operations[key as keyof typeof facts.operations]?.available)
      admitted[key] = operation;
  }
  return admitted;
}

/** simulator-use names an app by its bundle id; a display name cannot be resolved on the phone. */
function requireBundleId(app: string, command: string): string {
  const trimmed = app.trim();
  if (BUNDLE_ID.test(trimmed) && trimmed.includes('.')) return trimmed;
  throw new AppError(
    'INVALID_ARGS',
    `NoMac needs the app's bundle id for ${command}, not "${app}".`,
    {
      hint: 'Pass the bundle id, such as com.example.app.',
    },
  );
}
