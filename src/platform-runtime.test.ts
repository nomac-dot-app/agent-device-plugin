import { expect, test } from 'vitest';
import type { DeviceLease } from '@agent-device/contracts/device';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import { fakeNomac } from './fake-nomac.fixtures.ts';
import { createNomacRuntime } from './runtime.ts';

const lease: DeviceLease = {
  leaseId: 'lease-p',
  tenantId: 't',
  runId: 'r',
  backend: 'ios-instance',
  leaseProvider: 'nomac',
  createdAt: 0,
  heartbeatAt: 0,
  expiresAt: 0,
};
const host = {
  snapshot: { presentIosAcquisition: async () => ({}) },
  appleDeployment: { prepareArtifact: async () => ({}) },
} as unknown as PlatformRuntimeHost;

async function setup(options: Parameters<typeof fakeNomac>[0] = {}) {
  const nomac = fakeNomac(options);
  const { runtime, platformModule } = createNomacRuntime({
    apiKey: 'nmk_test',
    baseUrl: 'https://nomac.test',
    clientVersion: '0.0.0-test',
    fetch: nomac.fetch,
  });
  const owner = await platformModule.loadRuntime(host);
  return { runtime, owner, nomac };
}

test("a live phone's facts: what NoMac serves is available, every gap says why and where to go", async () => {
  const { runtime, owner } = await setup();
  await runtime.leaseLifecycle.allocate!(lease);
  const [device] = (await runtime.deviceInventoryProvider({
    leaseProvider: 'nomac',
    leaseId: 'lease-p',
  }))!;
  const facts = (await owner.inspectFacts(device!)).operations as Record<
    string,
    { available: boolean; hint?: string }
  >;
  for (const op of [
    'captureSnapshot',
    'captureScreenshot',
    'tapPoint',
    'longPressPoint',
    'fillPoint',
    'focusPoint',
    'typeText',
    'scrollDirection',
    'back',
    'home',
    'openApplication',
    'closeApplication',
    'deployApp',
    'ensureReady',
    'appLogStart',
    'setSetting',
    'uninstallApp',
    'sendPushNotification',
  ]) {
    expect(facts[op]?.available, op).toBe(true);
  }
  for (const op of [
    'setOrientation',
    'readClipboard',
    'writeClipboard',
    'listApps',
    'appState',
    'performGesturePlan',
    'readSetting',
    'acceptAlert',
    'configureProviderPortReverse',
    'setFoldPose',
    'screenRecordingStart',
    'keyboardEnter',
  ]) {
    expect(facts[op]?.available, op).toBe(false);
  }
  expect(JSON.stringify(facts.configureProviderPortReverse)).toMatch(/cloud tunnel/);
  expect(owner.ownsDevice(device!)).toBe(true);
});

test('a phone that is no longer live reports nothing available and refuses to bind', async () => {
  const { runtime, owner } = await setup();
  await runtime.leaseLifecycle.allocate!(lease);
  const [device] = (await runtime.deviceInventoryProvider({
    leaseProvider: 'nomac',
    leaseId: 'lease-p',
  }))!;
  await runtime.leaseLifecycle.release!(lease);
  const facts = (await owner.inspectFacts(device!)).operations as Record<
    string,
    { available: boolean }
  >;
  expect(Object.values(facts).every((f) => !f.available)).toBe(true);
  await expect(
    owner.bind({
      device: device!,
      intent: { kind: 'ordinary' },
      scope: { signal: new AbortController().signal } as never,
    }),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
});

test("a live phone binds its operations without a tool call, and a bound one reaches the phone's tools", async () => {
  const { runtime, owner, nomac } = await setup();
  await runtime.leaseLifecycle.allocate!(lease);
  const [device] = (await runtime.deviceInventoryProvider({
    leaseProvider: 'nomac',
    leaseId: 'lease-p',
  }))!;
  const binding = await owner.bind({
    device: device!,
    intent: { kind: 'ordinary' },
    scope: { signal: new AbortController().signal } as never,
  });
  const ops = binding.operations as Record<string, unknown>;
  for (const op of [
    'captureSnapshot',
    'captureScreenshot',
    'tapPoint',
    'typeText',
    'scrollDirection',
    'back',
    'home',
    'openApplication',
    'deployApp',
    'deployMaterializedApp',
  ]) {
    expect(typeof ops[op], op).toBe('function');
  }
  expect(ops.setOrientation).toBeUndefined();
  expect(await (ops.ensureReady as () => Promise<{ booted: boolean }>)()).toMatchObject({
    booted: true,
  });
  expect(nomac.seen.filter((r) => r.path.includes('/tools/')).length).toBe(0);
  await (ops.tapPoint as (input: unknown) => Promise<unknown>)({
    point: { x: 201, y: 350 },
    options: {
      button: 'primary',
      count: 1,
      intervalMs: 0,
      holdMs: 0,
      jitterPx: 0,
      doubleTap: false,
    },
  });
  await (ops.triggerAppEvent as (input: unknown) => Promise<unknown>)({
    eventUrl: 'demo://items/3',
  });
  expect(
    nomac.seen
      .filter((r) => r.path.includes('/tools/'))
      .map((r) => [r.path.split('/').pop(), r.body]),
  ).toEqual([
    ['ui_act', { steps: ['tap @201,350'] }],
    ['app_control', { action: 'open_url', value: 'demo://items/3' }],
  ]);
  await binding[Symbol.asyncDispose]();
});

async function bound(
  options: Parameters<typeof fakeNomac>[0] = {},
  flags: Record<string, unknown> = {},
) {
  const { runtime, owner, nomac } = await setup(options);
  await runtime.leaseLifecycle.allocate!(lease, { flags });
  const [device] = (await runtime.deviceInventoryProvider({
    leaseProvider: 'nomac',
    leaseId: 'lease-p',
  }))!;
  const binding = await owner.bind({
    device: device!,
    intent: { kind: 'ordinary' },
    scope: { signal: new AbortController().signal } as never,
  });
  const facts = (await owner.inspectFacts(device!)).operations as Record<
    string,
    { available: boolean; hint?: string }
  >;
  const tools = () =>
    nomac.seen
      .filter((r) => r.path.includes('/tools/'))
      .map((r) => [r.path.split('/').pop(), r.body]);
  const state = runtime.phoneFor(device!)!.state;
  return { ops: binding.operations as Record<string, any>, facts, tools, nomac, state };
}

test('only the iPhone Duo folds: closed, half-open and open map to its postures, keyframes are refused', async () => {
  const phone = await bound();
  expect(phone.facts.setFoldPose).toMatchObject({
    available: false,
    hint: expect.stringMatching(/iphone-duo/),
  });
  expect(phone.ops.setFoldPose).toBeUndefined();
  const duo = await bound(
    {
      toolAnswers: {
        device_use: (args) => ({
          text: `Folded ${args.fold} in 15.2 s: the inner screen is in use.`,
        }),
      },
    },
    { device: 'iphone-duo' },
  );
  expect(duo.facts.setFoldPose?.available).toBe(true);
  duo.state.screen = { width: 402, height: 874 };
  expect(await duo.ops.setFoldPose({ pose: 'open' })).toEqual({
    pose: 'open',
    hingeAngleDegrees: 180,
  });
  // Another posture uses another screen: the next snapshot measures it.
  expect(duo.state.screen).toBeUndefined();
  expect(await duo.ops.setFoldPose({ pose: 'half-open' })).toEqual({
    pose: 'half-open',
    hingeAngleDegrees: 90,
  });
  await expect(
    duo.ops.setFoldPose({ keyframes: [{ atMs: 0, angleDegrees: 0 }] }),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
  expect(duo.tools()).toEqual([
    ['device_use', { fold: 'open' }],
    ['device_use', { fold: 'book' }],
  ]);
  const unverified = await bound(
    {
      toolAnswers: {
        device_use: () => ({
          text: 'Folded closed in 3.1 s (by AXe; the screen in use may take up to 20 s more to follow): call ui_look to see it.',
        }),
      },
    },
    { device: 'iphone-duo' },
  );
  await expect(unverified.ops.setFoldPose({ pose: 'closed' })).rejects.toMatchObject({
    details: { reason: 'fold-pose-unverified' },
  });
});

test('uninstall says whether the app was there, push sends its payload, and both need a bundle id', async () => {
  const phone = await bound({
    toolAnswers: {
      app_logs: (args) =>
        args.app === 'dev.simtap.gone'
          ? { text: 'dev.simtap.gone is not installed on iPhone 17 Pro.', isError: true }
          : { text: 'No log lines from Demo in the last 1 s.' },
    },
  });
  expect(await phone.ops.uninstallApp({ app: 'dev.simtap.demo' })).toEqual({
    wasInstalled: true,
    bundleId: 'dev.simtap.demo',
  });
  expect(await phone.ops.uninstallApp({ app: 'dev.simtap.gone' })).toEqual({ wasInstalled: false });
  await expect(phone.ops.uninstallApp({ app: 'Demo' })).rejects.toMatchObject({
    code: 'INVALID_ARGS',
  });
  await phone.ops.sendPushNotification({
    appId: 'dev.simtap.demo',
    payload: { aps: { alert: 'Hi' } },
  });
  expect(phone.tools().filter(([tool]) => tool === 'app_control')).toEqual([
    ['app_control', { action: 'uninstall', app: 'dev.simtap.demo' }],
    ['app_control', { action: 'push', app: 'dev.simtap.demo', value: '{"aps":{"alert":"Hi"}}' }],
  ]);
});

test('an app removed once is not there the second time, though app_logs still knows the last app launched', async () => {
  // simulator-use's app_logs answers for the app launched last even after its removal.
  const phone = await bound({
    toolAnswers: { app_logs: () => ({ text: 'No log lines from Demo in the last 1 s.' }) },
  });
  expect(await phone.ops.uninstallApp({ app: 'dev.simtap.demo' })).toEqual({
    wasInstalled: true,
    bundleId: 'dev.simtap.demo',
  });
  expect(await phone.ops.uninstallApp({ app: 'dev.simtap.demo' })).toEqual({ wasInstalled: false });
  // Removed again all the same, so it is gone whatever happened on the phone in between.
  expect(phone.tools().map(([tool, body]) => `${tool} ${body.action ?? ''}`)).toEqual([
    'app_logs ',
    'app_control uninstall',
    'app_control uninstall',
  ]);
  // Installed again through the runtime, it is there again.
  const dir = (await import('./tmp-dir.fixtures.ts')).mkdtempForTestSync('nomac-again-');
  const fs = await import('node:fs');
  fs.mkdirSync(`${dir}/Demo.app`);
  fs.writeFileSync(`${dir}/Demo.app/Info.plist`, '<plist/>');
  await phone.ops.deployApp({ app: 'dev.simtap.demo', appPath: `${dir}/Demo.app` });
  expect(await phone.ops.uninstallApp({ app: 'dev.simtap.demo' })).toEqual({
    wasInstalled: true,
    bundleId: 'dev.simtap.demo',
  });
});

test('settings reach app_control; a toggle, a locale reset and an unserved setting are refused', async () => {
  const phone = await bound();
  const set = (setting: string, state: string, appBundleId?: string, options?: object) =>
    phone.ops.setSetting({ setting, state, appBundleId, options });
  expect(await set('appearance', 'dark')).toEqual({ appearance: 'dark' });
  await set('location', 'set', undefined, { latitude: 47.4979, longitude: 19.0402 });
  await set('permission', 'grant', 'dev.simtap.demo', { permissionTarget: 'camera' });
  await set('permission', 'deny', 'dev.simtap.demo', { permissionTarget: 'photos' });
  await set('permission', 'reset', 'dev.simtap.demo', { permissionTarget: 'all' });
  await set('text-size', 'accessibility-large');
  await set('timezone', 'Asia/Kolkata');
  await set('timezone', 'reset');
  await set('locale', 'fr_FR');
  expect(phone.tools()).toEqual([
    ['app_control', { action: 'appearance', value: 'dark' }],
    ['app_control', { action: 'location', value: '47.4979,19.0402' }],
    ['app_control', { action: 'grant', app: 'dev.simtap.demo', value: 'camera' }],
    ['app_control', { action: 'revoke', app: 'dev.simtap.demo', value: 'photos' }],
    ['app_control', { action: 'reset_permissions', app: 'dev.simtap.demo', value: 'all' }],
    ['app_control', { action: 'text_size', value: 'accessibility-large' }],
    ['app_control', { action: 'timezone', value: 'Asia/Kolkata' }],
    ['app_control', { action: 'timezone', value: 'clear' }],
    // agent-device canonicalizes the id; simulator-use takes either separator.
    ['app_control', { action: 'locale', value: 'fr-FR' }],
  ]);
  for (const [setting, state, options] of [
    ['appearance', 'toggle', undefined],
    ['locale', 'reset', undefined],
    ['wifi', 'off', undefined],
    ['permission', 'grant', { permissionTarget: 'notifications' }],
    ['permission', 'grant', { permissionTarget: 'photos', permissionMode: 'limited' }],
  ] as const) {
    await expect(
      set(setting, state, 'dev.simtap.demo', options),
      `${setting} ${state}`,
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_OPERATION',
    });
  }
  await expect(
    set('permission', 'grant', undefined, { permissionTarget: 'camera' }),
  ).rejects.toMatchObject({
    code: 'INVALID_ARGS',
  });
});

test('reinstall removes the installed app first, so its data goes with it', async () => {
  const phone = await bound();
  const dir = (await import('./tmp-dir.fixtures.ts')).mkdtempForTestSync('nomac-reinstall-');
  const fs = await import('node:fs');
  fs.mkdirSync(`${dir}/Demo.app`);
  fs.writeFileSync(`${dir}/Demo.app/Info.plist`, '<plist/>');
  expect(
    await phone.ops.deployApp({
      app: 'dev.simtap.demo',
      appPath: `${dir}/Demo.app`,
      replaceExisting: true,
    }),
  ).toMatchObject({ bundleId: 'dev.simtap.demo' });
  expect(
    phone.tools().map(([tool, body]) => `${tool} ${(body as { action?: string }).action ?? ''}`),
  ).toEqual(['app_logs ', 'app_control uninstall', 'app_control install']);
});
