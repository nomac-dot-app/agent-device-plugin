import { afterEach, expect, test } from 'vitest';
import type { DeviceLease } from '@agent-device/contracts/device';
import { AppError } from '@agent-device/kernel/errors';
import { resolveProviderPlugins, startProviderRegistry } from '@agent-device/plugins/registry';
import type { AttachmentInput, ProviderPluginHost } from 'agent-device/plugins';
import { inspectNomacAttachment } from './attachment.ts';
import { fakeNomac, phoneToken } from './fake-nomac.fixtures.ts';
import { bindNomacAttachment } from './hosted-attachment.ts';
import nomac from './index.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const lease = (leaseId: string): DeviceLease => ({
  leaseId,
  tenantId: 'cloud',
  runId: 'r',
  backend: 'ios-instance',
  leaseProvider: 'nomac',
  createdAt: 0,
  heartbeatAt: 0,
  expiresAt: 0,
});

// The environment of a daemon that also holds an account key: an attachment must never use it.
const ambient = { NOMAC_API_KEY: 'nmk_ambient_secret', NOMAC_API_URL: 'https://elsewhere.test' };
const host = (env: Record<string, string | undefined> = ambient): ProviderPluginHost =>
  ({
    env,
    options: {},
    clientVersion: '0.0.0-test',
    diagnostics: { emit: () => {} },
    createError: (code: never, message: string, details?: never) =>
      new AppError(code, message, details),
    runHostCommand: async () => {
      throw new Error('no host commands');
    },
  }) as unknown as ProviderPluginHost;

/** A booked phone on the fake NoMac, and the attachment a cloud service would hand over for it. */
async function booked(options: Parameters<typeof fakeNomac>[0] = {}) {
  const fake = fakeNomac(options);
  const started = await fake.fetch('https://nomac.app/api/v1/simulator/sessions', {
    method: 'POST',
    headers: { authorization: 'Bearer nmk_router' },
    body: JSON.stringify({ label: 'router' }),
  });
  const phoneId = ((await started.json()) as { session: { id: string } }).session.id;
  fake.seen.length = 0;
  const token = phoneToken(phoneId);
  const input: AttachmentInput = {
    sessionId: '9b2e4c1a-1d2f-4c3b-9a8e-7f6d5c4b3a21',
    platform: 'ios',
    expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    token,
    data: { apiUrl: 'https://nomac.app', phoneId },
  };
  globalThis.fetch = fake.fetch;
  return { fake, input, phoneId, token };
}

test('inspect names the phone by its address, the same for a renewed token, with no request', async () => {
  const { fake, input, phoneId } = await booked();
  const inspected = inspectNomacAttachment(input);
  expect(inspected).toEqual({
    target: 'mobile',
    assignment: `https://nomac.app/api/v1/simulator/sessions/${phoneId}`,
  });
  expect(inspectNomacAttachment({ ...input, token: phoneToken(phoneId, Date.now() + 1) })).toEqual(
    inspected,
  );
  expect(JSON.stringify(inspected)).not.toContain(input.token);
  expect(fake.seen).toEqual([]);
});

test('inspect refuses an attachment this plugin cannot drive safely', async () => {
  const { input, phoneId } = await booked();
  const refused = (change: Partial<AttachmentInput>, reason = 'provider-attachment-invalid') =>
    expect(() => inspectNomacAttachment({ ...input, ...change }), JSON.stringify(change)).toThrow(
      expect.objectContaining({ details: expect.objectContaining({ reason }) }),
    );
  refused({ platform: 'android' });
  refused({ sessionId: '../x' });
  refused({ token: 'nmk_account_key' });
  refused({ token: phoneToken('ses_00000000000000000000000000000099') });
  refused(
    { data: { apiUrl: 'https://elsewhere.test', phoneId } },
    'provider-attachment-origin-refused',
  );
  refused({ data: { apiUrl: 'http://nomac.app', phoneId } }, 'provider-attachment-origin-refused');
  refused(
    { data: { apiUrl: 'https://nomac.app.elsewhere.test', phoneId } },
    'provider-attachment-origin-refused',
  );
  refused({ data: { apiUrl: 'https://user:pass@nomac.app', phoneId } });
  refused({ data: { apiUrl: 'https://nomac.app/api', phoneId } });
  refused({ data: { apiUrl: 'https://nomac.app?x=1', phoneId } });
  refused({ data: { apiUrl: 'https://nomac.app', phoneId: 'mac_1' } });
  refused({ data: { apiUrl: 'https://nomac.app' } });
  // Nothing beside the phone's address may ride in data, the token least of all.
  refused({ data: { apiUrl: 'https://nomac.app', phoneId, token: input.token } });
});

test('bind builds the runtime from the input alone: no environment key, no request, no phone started', async () => {
  const { fake, input, phoneId, token } = await booked();
  const { runtime, platformModule } = await bindNomacAttachment(host(), input);
  expect(fake.seen).toEqual([]);
  expect(platformModule.owner).toMatchObject({ kind: 'provider-runtime', provider: 'nomac' });
  expect(runtime.rentalRecoveryPrincipal).not.toContain(token);
  const allocated = await runtime.leaseLifecycle.allocate!(lease('lease-1'));
  expect(allocated).toMatchObject({ nomacPhoneId: phoneId, device: { model: 'iPhone 17 Pro' } });
  expect(JSON.stringify(allocated)).not.toContain(token);
  const [device] = (await runtime.deviceInventoryProvider({
    leaseProvider: 'nomac',
    leaseId: 'lease-1',
  }))!;
  await runtime.getInteractor(device!)!.tap(10, 20);
  // Every request went to https://nomac.app with the phone's own token, never the ambient key.
  expect(fake.seen.map((r) => [r.method, r.path, r.auth])).toEqual([
    ['GET', `/api/v1/simulator/sessions/${phoneId}`, `Bearer ${token}`],
    ['POST', `/api/v1/simulator/sessions/${phoneId}/tools/ui_act`, `Bearer ${token}`],
  ]);
});

test('a release and a shutdown let go of the phone without stopping it; recovery has nothing to end', async () => {
  const { fake, input } = await booked();
  const { runtime } = await bindNomacAttachment(host(), input);
  await runtime.leaseLifecycle.allocate!(lease('lease-1'));
  await expect(runtime.leaseLifecycle.allocate!(lease('lease-2'))).rejects.toMatchObject({
    code: 'DEVICE_IN_USE',
  });
  expect(await runtime.leaseLifecycle.release!(lease('lease-1'))).toMatchObject({
    release: 'confirmed',
  });
  // Let go of, the phone takes the next lease.
  await runtime.leaseLifecycle.allocate!(lease('lease-2'));
  await runtime.shutdown();
  expect(
    await runtime.leaseLifecycle.recoverRental!(lease('lease-3'), { instanceId: 'x' }, () => {}),
  ).toBe(true);
  expect(fake.seen.filter((r) => r.method !== 'GET')).toEqual([]);
  expect([...fake.phones.values()].map((p) => p.state)).toEqual(['ready']);
});

test('an expired attachment is refused at bind, and a runtime past its end sends nothing more', async () => {
  const { fake, input } = await booked();
  await expect(
    bindNomacAttachment(host(), { ...input, expiresAt: new Date(Date.now() - 1).toISOString() }),
  ).rejects.toMatchObject({ details: { reason: 'cloud_attachment_token_rejected' } });
  const endsSoon = new Date(Date.now() + 150).toISOString();
  const { runtime } = await bindNomacAttachment(host(), { ...input, expiresAt: endsSoon });
  await runtime.leaseLifecycle.allocate!(lease('lease-1'));
  const [device] = (await runtime.deviceInventoryProvider({
    leaseProvider: 'nomac',
    leaseId: 'lease-1',
  }))!;
  const interactor = runtime.getInteractor(device!)!;
  await new Promise((resolve) => setTimeout(resolve, 200));
  const sent = fake.seen.length;
  await expect(interactor.tap(1, 2)).rejects.toMatchObject({
    details: { reason: 'cloud_attachment_token_rejected' },
  });
  expect(fake.seen.length).toBe(sent);
  expect(runtime.hasLiveSession(device!)).toBe(false);
});

test("NoMac's refusal of the token is a typed error that never names the token", async () => {
  const { input, token } = await booked({ rejectToken: true });
  const { runtime } = await bindNomacAttachment(host(), input);
  const error = await runtime.leaseLifecycle.allocate!(lease('lease-1')).catch(
    (error: unknown) => error,
  );
  expect(error).toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'cloud_attachment_token_rejected', status: 401 },
  });
  const said = JSON.stringify({
    message: (error as AppError).message,
    details: (error as AppError).details,
  });
  expect(said).not.toContain(token);
  expect(said).not.toContain(encodeURIComponent(token));
});

test('a redirect is refused, so the token never follows it to another host', async () => {
  const { fake, input } = await booked();
  const hosts: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    hosts.push(new URL(String(url)).host);
    if (new URL(String(url)).host === 'nomac.app' && init?.redirect !== 'manual')
      throw new Error('a credentialed request must not follow redirects');
    return new Response(null, { status: 307, headers: { location: 'https://elsewhere.test/x' } });
  }) as typeof globalThis.fetch;
  const { runtime } = await bindNomacAttachment(host(), input);
  await expect(runtime.leaseLifecycle.allocate!(lease('lease-1'))).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    message: expect.stringMatching(/redirect/),
  });
  expect(hosts).toEqual(['nomac.app']);
  expect(fake.seen).toEqual([]);
});

test('a phone that ended is the end of the session, not a phone to start again', async () => {
  const { fake, input, phoneId } = await booked();
  fake.phones.get(phoneId)!.state = 'stopped';
  const { runtime } = await bindNomacAttachment(host(), input);
  await expect(runtime.leaseLifecycle.allocate!(lease('lease-1'))).rejects.toMatchObject({
    details: { reason: 'cloud_session_ended' },
  });
  expect(fake.seen.map((r) => r.method)).toEqual(['GET']);
});

test("agent-device's registry binds the attachment instead of setup, with no key in its environment", async () => {
  const { input } = await booked();
  const resolved = await resolveProviderPlugins([
    { source: 'store', package: '@nomac/agent-device', load: () => nomac() },
  ]);
  const registry = await startProviderRegistry(
    resolved,
    { env: {}, cwd: '/tmp' },
    { hostedAttachment: { plugin: '@nomac/agent-device', input } },
  );
  expect(registry.inventory.map((entry) => [entry.provider, entry.state])).toEqual([
    ['nomac', 'active'],
  ]);
  expect(registry.registrations[0]?.runtime.provider).toBe('nomac');
  await registry.close();
});
