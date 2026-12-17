import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepLinkTarget } from '@agent-device/contracts/command';
import type {
  FillBackendResult,
  Interactor,
  ScreenshotOptions,
} from '@agent-device/contracts/interactor-types';
import { PLATFORM_RUNTIME_REASONS } from '@agent-device/contracts/platform-runtime';
import type { ScrollExecutionOptions } from '@agent-device/contracts/scroll-command';
import {
  parseAppearanceAction,
  parseLocaleId,
  parsePermissionAction,
  parsePermissionTarget,
  parseTextSizeCategory,
  parseTimeZoneId,
  type SettingOptions,
} from '@agent-device/contracts/settings';
import { SETTING_RESET_STATE } from '@agent-device/contracts/settings-catalog';
import { AppError, discloseDispatchAfterSteps } from '@agent-device/kernel/errors';
import type { NomacClient, NomacToolResult } from './client.ts';
import type { NomacPhoneState, NomacScreenSize } from './phone-state.ts';

/**
 * A NoMac phone driven through simulator-use's tools on it: touches and text as `ui_act` steps at
 * points (`tap @x,y`, `hold @x,y 0.8`, `fill @x,y "text"`), apps and the phone's settings through
 * `app_control`, the screen through `ui_look`.
 */
export type NomacPhoneSession = Readonly<{
  client: NomacClient;
  phoneId: string;
  /** What the runtime has learned about the phone, shared by every command on it. */
  state?: NomacPhoneState;
  /** The command's own signal: a caller that hangs up stops the calls still to be sent. */
  signal?: AbortSignal;
}>;

export function createNomacIosInteractor(session: NomacPhoneSession): Interactor {
  return new NomacIosInteractor(session);
}

/** Hold applied when the caller names no duration; matches the other interactors. */
const DEFAULT_LONG_PRESS_MS = 800;

/**
 * simulator-use's permission names (`xcrun simctl privacy`), by agent-device's. `notifications` is
 * absent: simctl cannot set it, and agent-device answers the prompt with `alert` instead.
 */
const NOMAC_PERMISSIONS: Readonly<Record<string, string>> = {
  all: 'all',
  calendar: 'calendar',
  camera: 'camera',
  contacts: 'contacts',
  'contacts-limited': 'contacts-limited',
  location: 'location',
  'location-always': 'location-always',
  'media-library': 'media-library',
  microphone: 'microphone',
  motion: 'motion',
  photos: 'photos',
  reminders: 'reminders',
  siri: 'siri',
};

class NomacIosInteractor implements Interactor {
  private readonly session: NomacPhoneSession;

  constructor(session: NomacPhoneSession) {
    this.session = session;
  }

  async open(app: string, options?: { url?: string; launchArgs?: string[] }): Promise<void> {
    if (options?.url) {
      await this.launch(app, options.launchArgs);
      await this.appControl({ action: 'open_url', value: options.url });
      return;
    }
    if (isDeepLinkTarget(app)) {
      await this.appControl({ action: 'open_url', value: app });
      return;
    }
    await this.launch(app, options?.launchArgs);
  }

  /** app_control launch takes the app's launch arguments as shell words in its value. */
  private async launch(app: string, launchArgs: readonly string[] = []): Promise<void> {
    await this.appControl({
      action: 'launch',
      app,
      ...(launchArgs.length ? { value: launchArgs.map(shellWord).join(' ') } : {}),
    });
  }

  async openDevice(): Promise<void> {}

  /** A terminate of an app that is not running succeeds on the phone; anything else is a real failure. */
  async close(app: string): Promise<void> {
    if (app) await this.appControl({ action: 'terminate', app });
  }

  async tap(x: number, y: number): Promise<void> {
    await this.act([`tap ${point(x, y)}`]);
  }

  async longPress(x: number, y: number, durationMs = DEFAULT_LONG_PRESS_MS): Promise<void> {
    const seconds = Math.min(10, Math.max(0.1, durationMs / 1000));
    await this.act([`hold ${point(x, y)} ${Number(seconds.toFixed(2))}`]);
  }

  async focus(x: number, y: number): Promise<void> {
    await this.tap(x, y);
  }

  /** Types into whatever holds focus. A delay types one character at a time. */
  async type(text: string, delayMs?: number): Promise<void> {
    if (delayMs && delayMs > 0) {
      let dispatchedChars = 0;
      try {
        for (const char of Array.from(text)) {
          await this.act([`type ${JSON.stringify(char)}`]);
          dispatchedChars += 1;
          await sleep(delayMs, undefined, { signal: this.session.signal });
        }
      } catch (error) {
        throw discloseDispatchAfterSteps(error, dispatchedChars);
      }
      return;
    }
    await this.act([`type ${JSON.stringify(text)}`]);
  }

  /**
   * simulator-use's fill taps the field at the point, replaces its text, and reads the field back: a
   * field that shows something else fails the call. So a fill that answers has seen its own field
   * take the text.
   */
  async fill(x: number, y: number, text: string, delayMs?: number): Promise<FillBackendResult> {
    if (delayMs && delayMs > 0) {
      unsupported(
        'fill',
        'NoMac fills a field at once; drop --delay-ms, or focus it and type with a delay.',
      );
    }
    await this.act([`fill ${point(x, y)} ${JSON.stringify(text)}`]);
    return { textEntryReadiness: 'focused-element' };
  }

  /** One pass: a slow drag over most of the screen, its distance NoMac's own. */
  async scroll(
    direction: 'up' | 'down' | 'left' | 'right',
    options?: ScrollExecutionOptions,
  ): Promise<void> {
    if (
      options?.amount !== undefined ||
      options?.pixels !== undefined ||
      options?.durationMs !== undefined
    ) {
      unsupported(
        'scroll',
        'NoMac scrolls about 0.8 of the screen per pass; drop the amount, --pixels and --duration-ms.',
      );
    }
    await this.act([`scroll ${direction}`]);
  }

  /**
   * NoMac serves the screen as a JPEG sized to points, the 1x agent-device's iOS screenshots default
   * to; the PNG-only readers behind `outPath` get a PNG. It is written beside the target and renamed
   * into place, so a failed capture never leaves half a PNG at the path asked for.
   */
  async screenshot(outPath: string, options?: ScreenshotOptions): Promise<void> {
    if (options?.pixelDensity !== undefined && options.pixelDensity !== 1) {
      unsupported(
        'screenshot',
        'NoMac screenshots are 1x, one pixel per point; drop --pixel-density.',
      );
    }
    if (options?.normalizeStatusBar) {
      await this.appControl({ action: 'status_bar', value: 'clean' });
      try {
        await this.capture(outPath);
      } finally {
        await this.appControl({ action: 'status_bar', value: 'clear' }).catch(() => {});
      }
      return;
    }
    await this.capture(outPath);
  }

  private async capture(outPath: string): Promise<void> {
    const png = await this.screenImage('screenshot');
    const { encodePngAsync } = await import('@agent-device/capture-kit/png-worker-client');
    const bytes = await encodePngAsync(png);
    const directory = path.dirname(outPath);
    fs.mkdirSync(directory, { recursive: true });
    const temporary = path.join(directory, `.${path.basename(outPath)}.${randomUUID()}.tmp`);
    try {
      await fs.promises.writeFile(temporary, bytes);
      await fs.promises.rename(temporary, outPath);
    } finally {
      await fs.promises.rm(temporary, { force: true });
    }
  }

  /**
   * The screen as `ui_look` serves it, a JPEG sized to the screen's points, decoded. Its size is the
   * screen's, kept for the snapshots that follow.
   */
  private async screenImage(command: string) {
    const look = await this.tool('ui_look', { screenshot: true });
    const image = look.content.find((c) => c.type === 'image' && c.data);
    if (look.isError || !image?.data) throw failure(command, look);
    const { decodeScreenshotImageAsync } =
      await import('@agent-device/capture-kit/png-worker-client');
    const png = await decodeScreenshotImageAsync(
      Buffer.from(image.data, 'base64'),
      'NoMac iOS screenshot',
    );
    if (this.session.state) this.session.state.screen = { width: png.width, height: png.height };
    return png;
  }

  /** The screen's size in points, measured once per phone; undefined when it cannot be read. */
  private async measureScreen(): Promise<NomacScreenSize | undefined> {
    try {
      const { width, height } = await this.screenImage('snapshot');
      return { width, height };
    } catch (error) {
      if (this.session.signal?.aborted) throw error;
      return undefined;
    }
  }

  /**
   * The tree, placed on the screen: a root that covers the screen measured for this phone makes its
   * points the screen's, so agent-device can tap an element by its frame. The screen is measured the
   * first time, and again when the root does not cover it (a fold changes the screen in use); a tree
   * that still does not cover it stays derived, and agent-device then refuses to tap by its frames.
   */
  async snapshot() {
    const { nomacSnapshotFromTree, readNomacIosTree, treeFillsScreen } =
      await import('./snapshot.ts');
    const { client, phoneId, signal, state } = this.session;
    const tree = await readNomacIosTree(client, phoneId, signal);
    const known = state?.screen;
    const screen = known && treeFillsScreen(tree, known) ? known : await this.measureScreen();
    return nomacSnapshotFromTree(tree, phoneId, screen);
  }

  async back(): Promise<void> {
    await this.act(['back']);
  }

  async home(): Promise<void> {
    await this.act(['home']);
  }

  async setOrientation(): Promise<void> {
    unsupported(
      'orientation',
      'NoMac phones stay in portrait: simulator-use does not rotate them.',
    );
  }

  /**
   * The settings simulator-use's app_control sets: appearance, a location fix or an app's location
   * grant, permissions, text size, time zone and locale. Anything else is refused, naming it.
   */
  async setSetting(
    setting: string,
    state: string,
    appBundleId?: string,
    options?: SettingOptions,
  ): Promise<Record<string, unknown> | void> {
    switch (setting) {
      case 'appearance': {
        const action = parseAppearanceAction(state);
        if (action === 'toggle') {
          unsupported(
            'settings',
            'NoMac sets light or dark, and does not read which one the phone shows, so it cannot toggle.',
            'Run settings appearance light or settings appearance dark.',
          );
        }
        await this.appControl({ action: 'appearance', value: action });
        return { appearance: action };
      }
      case 'location':
        return await this.setLocation(state, appBundleId, options);
      case 'permission':
        return await this.setPermission(state, appBundleId, options);
      case 'text-size': {
        const category = parseTextSizeCategory(state);
        await this.appControl({ action: 'text_size', value: category });
        return { textSize: category };
      }
      case 'timezone': {
        if (state === SETTING_RESET_STATE) {
          await this.appControl({ action: 'timezone', value: 'clear' });
          return { timezone: 'reset' };
        }
        const zone = parseTimeZoneId(state);
        await this.appControl({ action: 'timezone', value: zone });
        return { timezone: zone };
      }
      case 'locale': {
        if (state === SETTING_RESET_STATE) {
          unsupported(
            'settings',
            'NoMac sets a locale but has no reset to the default.',
            'Set the locale you want back, such as settings locale en_US.',
          );
        }
        const locale = parseLocaleId(state);
        await this.appControl({ action: 'locale', value: locale });
        return { locale };
      }
    }
    unsupported(
      'settings',
      `NoMac does not set ${setting}; it sets appearance, location, permission, text-size, timezone and locale.`,
    );
  }

  /** `set <lat> <lon>` moves the phone; `on|off` is the app's location grant, as on any iOS simulator. */
  private async setLocation(
    state: string,
    appBundleId: string | undefined,
    options: SettingOptions | undefined,
  ): Promise<Record<string, unknown>> {
    const { latitude, longitude } = options ?? {};
    if (latitude !== undefined && longitude !== undefined) {
      await this.appControl({ action: 'location', value: `${latitude},${longitude}` });
      return { latitude, longitude };
    }
    if (state !== 'on' && state !== 'off') {
      unsupported('settings', `NoMac cannot set location ${state}.`);
    }
    const app = requireSettingsApp('location', appBundleId);
    await this.appControl({
      action: state === 'on' ? 'grant' : 'revoke',
      app,
      value: 'location',
    });
    return { app, permission: 'location', action: state === 'on' ? 'grant' : 'deny' };
  }

  private async setPermission(
    state: string,
    appBundleId: string | undefined,
    options: SettingOptions | undefined,
  ): Promise<Record<string, unknown>> {
    const action = parsePermissionAction(state);
    const target = parsePermissionTarget(options?.permissionTarget);
    if (options?.permissionMode !== undefined && options.permissionMode !== 'full') {
      unsupported('settings', 'NoMac grants photos in full; it has no limited mode.');
    }
    const permission = NOMAC_PERMISSIONS[target];
    if (!permission) {
      unsupported(
        'settings',
        `NoMac cannot set the ${target} permission on an iOS simulator.`,
        target === 'notifications'
          ? 'Answer the notification prompt with alert accept or alert dismiss.'
          : undefined,
      );
    }
    const app = requireSettingsApp('permission', appBundleId);
    await this.appControl({
      action: action === 'grant' ? 'grant' : action === 'deny' ? 'revoke' : 'reset_permissions',
      app,
      value: permission,
    });
    return { app, permission: target, action };
  }

  private async act(steps: string[]): Promise<NomacToolResult> {
    const result = await this.tool('ui_act', { steps });
    if (result.isError) throw failure(steps[0]!.split(' ')[0]!, result);
    return result;
  }

  private async appControl(args: Record<string, unknown>): Promise<NomacToolResult> {
    const result = await this.tool('app_control', args);
    if (result.isError) throw failure(String(args.action), result);
    return result;
  }

  private async tool(name: string, args: Record<string, unknown>): Promise<NomacToolResult> {
    return await this.session.client.tool(this.session.phoneId, name, args, this.session.signal);
  }
}

/** The app a permission names: agent-device resolves --app or the session's app before it gets here. */
function requireSettingsApp(setting: string, appBundleId: string | undefined): string {
  const app = appBundleId?.trim();
  if (app) return app;
  throw new AppError('INVALID_ARGS', `The ${setting} setting needs an app.`, {
    command: 'settings',
    hint: 'Pass --app <bundle id>, or open the app first.',
  });
}

/** One launch argument as one shell word, the way app_control's value reads them. */
function shellWord(word: string): string {
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(word)
    ? word
    : `'${word.replaceAll("'", String.raw`'\''`)}'`;
}

/** Points as ui_act takes them: whole points when they are, else two decimals. */
function point(x: number, y: number): string {
  const f = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(2));
  return `@${f(x)},${f(y)}`;
}

export function failure(command: string, result: NomacToolResult): AppError {
  return new AppError(
    'COMMAND_FAILED',
    `NoMac's phone could not ${command}: ${result.text.split('\n')[0]?.slice(0, 300) || 'no answer'}`,
    {
      command,
      phoneAnswer: result.text.slice(0, 2000),
    },
  );
}

function unsupported(command: string, message: string, hint?: string): never {
  throw new AppError('UNSUPPORTED_OPERATION', message, {
    reason: PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
    command,
    ...(hint ? { hint } : {}),
  });
}
