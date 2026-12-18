import type { IosTreeNode } from '@agent-device/capture-kit/ios-ax-tree';
import { crc32, deflateSync } from 'node:zlib';

/** One request the fake NoMac took, as a test reads it back. */
export type SeenRequest = {
  method: string;
  path: string;
  body?: any;
  key?: string | null;
  auth?: string | null;
};

/**
 * A valid blank PNG (each chunk with its CRC), 1x1 unless sized, so the screenshot path needs no JPEG
 * decoder. NoMac sizes its screenshots to the screen's points, which a sized one stands for.
 */
export function tinyPng(width = 1, height = 1): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    // Each row: filter byte 0, then transparent RGBA pixels.
    chunk('IDAT', deflateSync(Buffer.alloc(height * (1 + width * 4)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * The sign-in screen of simulator-use's SwiftUI demo as a NoMac phone's `ui_look` saves it, cut down to
 * the elements that matter: AXe's own shapes, so a secure field is a `TextField` with the
 * `AXSecureTextField` subrole and a switch is a `CheckBox` with `AXSwitch`, its value a number.
 */
export const SIGN_IN_TREE: IosTreeNode[] = [
  {
    type: 'Application',
    role: 'AXApplication',
    AXLabel: 'Demo',
    frame: { x: 0, y: 0, width: 402, height: 874 },
    children: [
      {
        type: 'Heading',
        role: 'AXHeading',
        AXLabel: 'Sign In',
        traits: ['Header'],
        frame: { x: 16, y: 119.67, width: 107.67, height: 40.67 },
      },
      {
        type: 'TextField',
        role: 'AXTextField',
        AXUniqueId: 'email',
        AXValue: 'Email',
        enabled: true,
        frame: { x: 32, y: 183, width: 338, height: 22 },
      },
      {
        type: 'TextField',
        role: 'AXTextField',
        subrole: 'AXSecureTextField',
        AXUniqueId: 'password',
        AXValue: 'Password',
        enabled: true,
        frame: { x: 32, y: 235.67, width: 338, height: 21 },
      },
      {
        type: 'CheckBox',
        role: 'AXCheckBox',
        subrole: 'AXSwitch',
        AXLabel: 'Remember me',
        AXUniqueId: 'remember',
        AXValue: '0',
        enabled: true,
        frame: { x: 16, y: 272, width: 370, height: 52 },
      },
      {
        type: 'Button',
        role: 'AXButton',
        AXLabel: 'Sign In',
        AXUniqueId: 'signIn',
        enabled: true,
        frame: { x: 16, y: 324, width: 370, height: 52 },
      },
      {
        type: 'StaticText',
        role: 'AXStaticText',
        AXLabel: 'Not signed in',
        AXUniqueId: 'status',
        enabled: true,
        frame: { x: 16, y: 376, width: 370, height: 52 },
      },
    ],
  },
];

/**
 * NoMac's REST API for phones, in memory: a phone that is ready after `readyAfter` reads, tools that
 * answer as simulator-use does, the tree behind a file link, and an upload then install.
 */
type FakePhone = {
  state: string;
  label?: string;
  device?: string;
  reads: number;
  failure_code?: string;
};

export function fakeNomac(
  options: {
    readyAfter?: number;
    failStart?: string;
    /** The tree behind the file link: the sign-in screen unless set. */
    tree?: unknown;
    toolAnswers?: Record<
      string,
      (args: any) => { text: string; isError?: boolean; image?: string }
    >;
    /** Every phone token is answered 401 token_expired, as NoMac answers an expired one. */
    rejectToken?: boolean;
    /** The screen in points, the size of the screenshots: the sign-in tree's 402 x 874 unless set. */
    screen?: { width: number; height: number };
  } = {},
) {
  const seen: SeenRequest[] = [];
  const phones = new Map<string, FakePhone>();
  let next = 0;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const answer = (text: string, isError = false, image?: string) =>
    json({
      state: 'done',
      result: {
        content: [
          { type: 'text', text },
          ...(image ? [{ type: 'image', data: image, mimeType: 'image/png' }] : []),
        ],
        ...(isError ? { isError } : {}),
      },
    });
  const notFound = (code: string, message: string) => json({ error: { code, message } }, 404);
  const startPhone = (body: { label?: string; device?: string }) => {
    const id = `ses_${String(++next).padStart(32, '0')}`;
    phones.set(id, {
      state: 'queued',
      label: body.label,
      device: body.device,
      reads: 0,
      ...(options.failStart ? { failure_code: options.failStart } : {}),
    });
    return json({ session: { id, state: 'queued', label: body.label, device: body.device } }, 202);
  };
  const listPhones = (label: string | null) =>
    json({
      sessions: [...phones]
        .filter(([, p]) => !label || p.label === label)
        .map(([id, p]) => ({ id, state: p.state, label: p.label })),
    });
  const readPhone = (id: string, phone: FakePhone) => {
    phone.reads++;
    if (phone.state === 'queued' && phone.reads >= (options.readyAfter ?? 1))
      phone.state = options.failStart ? 'failed' : 'ready';
    return json({
      session: {
        id,
        state: phone.state,
        label: phone.label,
        device: phone.device ?? 'iphone',
        failure_code: phone.failure_code ?? null,
      },
    });
  };
  const toolAnswer = (tool: string, body: Record<string, unknown>, origin: string) => {
    const custom = options.toolAnswers?.[tool];
    if (custom) {
      const out = custom(body);
      return answer(out.text, out.isError, out.image);
    }
    if (tool === 'ui_look' && body.full)
      return answer(`Demo · Sign In\nfull tree: ${origin}/api/v1/simulator/files/tree-token`);
    if (tool === 'ui_look' && body.screenshot)
      return answer(
        'Demo · Sign In',
        false,
        tinyPng(options.screen?.width ?? 402, options.screen?.height ?? 874).toString('base64'),
      );
    if (tool === 'app_control' && body.action === 'install')
      return answer(
        'Installed Demo (dev.simtap.demo) on iPhone 17 Pro (iOS 27.2). Next: app_control {action: "launch"}.',
      );
    return answer(`${tool} done`);
  };
  /** One phone's routes: itself (read, stop), its sync and its tools. */
  const phoneRoute = (
    method: string,
    rest: string,
    id: string,
    phone: FakePhone,
    body: Record<string, unknown>,
    origin: string,
  ) => {
    if (rest === '' && method === 'GET') return readPhone(id, phone);
    if (rest === '' && method === 'DELETE') {
      phone.state = 'stopping';
      return json({ session: { id, state: 'stopping' } }, 202);
    }
    if (rest === '/sync/upload')
      return json({ upload_url: 'https://storage.test/put?sig=1', archive: {} });
    if (rest === '/sync/fetch')
      return json({
        state: 'done',
        root: '/Volumes/nmw-x/src/agent-device-app',
        app: '/Volumes/nmw-x/src/agent-device-app/Demo.app',
      });
    const tool = /^\/tools\/([a-z_]+)$/.exec(rest)?.[1];
    if (tool) return toolAnswer(tool, body, origin);
    return notFound('not_found', `No route ${method} /api/v1/simulator/sessions/${id}${rest}`);
  };
  const fakeFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    seen.push({
      method,
      path: `${url.pathname}${url.search}`,
      body,
      key: headers.get('idempotency-key'),
      auth: headers.get('authorization'),
    });
    if (url.host === 'storage.test') return new Response(null, { status: 200 });
    if (url.pathname.startsWith('/api/v1/simulator/files/'))
      return new Response(JSON.stringify(options.tree === undefined ? SIGN_IN_TREE : options.tree));
    const auth = headers.get('authorization') ?? '';
    // A phone token reaches its own phone's tools, calls and sync, and reads that phone; nothing else.
    if (auth.startsWith('Bearer nmp_')) {
      const token = auth.slice('Bearer '.length);
      if (options.rejectToken)
        return json(
          {
            error: {
              code: 'token_expired',
              message: "This phone's token has expired; ask for a new one.",
            },
          },
          401,
        );
      const named = tokenPhoneOf(token);
      const path =
        /^\/api\/v1\/simulator\/sessions\/(ses_[A-Za-z0-9_-]+)(\/(?:tools|calls|sync)(?:\/.*)?)?$/.exec(
          url.pathname,
        );
      if (!path || path[1] !== named || (!path[2] && method !== 'GET'))
        return json(
          {
            error: {
              code: 'token_scope',
              message: "This token reaches one phone's tools, files, state and view only.",
            },
          },
          403,
        );
    }
    if (url.pathname === '/api/v1/simulator/sessions')
      return method === 'POST' ? startPhone(body) : listPhones(url.searchParams.get('label'));
    const m = /^\/api\/v1\/simulator\/sessions\/(ses_\d+)(\/.*)?$/.exec(url.pathname);
    const phone = m ? phones.get(m[1]!) : undefined;
    if (!m || !phone) return notFound('session_not_found', 'No phone with that id.');
    return phoneRoute(method, m[2] ?? '', m[1]!, phone, body ?? {}, url.origin);
  }) as typeof globalThis.fetch;
  return { fetch: fakeFetch, seen, phones };
}

/** A NoMac phone token for one phone, shaped as NoMac mints them (its signature is not checked here). */
export function phoneToken(phoneId: string, expiresAt = Date.now() + 3_600_000): string {
  const payload = Buffer.from(
    JSON.stringify({ o: 'org_test', s: phoneId, e: Math.floor(expiresAt / 1000), i: Date.now() }),
  ).toString('base64url');
  return `nmp_${payload}.${'s'.repeat(43)}`;
}

function tokenPhoneOf(token: string): string | undefined {
  try {
    const payload = token.slice(4).split('.')[0]!;
    return (JSON.parse(Buffer.from(payload, 'base64url').toString()) as { s?: string }).s;
  } catch {
    return undefined;
  }
}
