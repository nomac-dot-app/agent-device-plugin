# @nomac/agent-device

[NoMac](https://nomac.app)'s cloud iPhone and iPad Simulators as an [agent-device](https://agent-device.dev) provider. Connect once with `agent-device connect nomac`, and `install`, `open`, `snapshot`, `click`, `fill`, `screenshot` and the other device commands run on an iOS Simulator on a NoMac Mac, from any machine: Linux, Windows, CI or a cloud agent. NoMac bills phones per minute from prepaid credit.

NoMac makes and maintains the plugin. For questions and bugs, open an [issue](https://github.com/NoMac-app/agent-device-plugin/issues) or write to support@nomac.app.

## Install

You need agent-device 0.21.29 or later, npm, and a NoMac account.

```bash
agent-device plugins add @nomac/agent-device
```

After you add or update the plugin, close open sessions and run `agent-device daemon stop`; the next device command loads it.

## Connect

```bash
export NOMAC_API_KEY=nmk_...            # an API key from https://nomac.app/dash/keys
export AGENT_DEVICE_SESSION=my-agent    # agent-device 0.21.36 and later need a named session
agent-device connect nomac
```

`connect` checks the key against NoMac without starting a phone. The phone starts on the first device command, such as `install` or `open`, and stops when the session closes, or at NoMac's limits for it: 2 hours, 10 idle minutes or $5, whichever comes first.

The daemon reads `NOMAC_API_KEY` when it starts, so after you change it, run `agent-device daemon stop`. `NOMAC_API_URL` points the plugin at another NoMac address than `https://nomac.app`.

Pick the phone with `--device`:

| Phone | Flags |
| --- | --- |
| iPhone 17 Pro, iOS 27 (default) | none, or `--device iphone` |
| iPad Pro 11-inch (M5), iOS 27 | `--device ipad` |
| iPhone 17 Pro Max, iOS 27 | `--device iphone-pro-max` |

`--device` also takes the model's name. Every NoMac phone runs iOS 27, so `--provider-os-version` takes `27` or a `27.x` version. Every other provider flag, such as `--provider-app`, is refused with the flag's name.

## Install and run an app

NoMac phones are Simulators, so they take an app built for the Simulator: a `.app` from `xcodebuild -sdk iphonesimulator`, or a `.zip` or `.tar.gz` of one. An `.ipa` built for a physical iPhone is refused.

```bash
agent-device connect nomac
agent-device install com.example.app ./build/Build/Products/Debug-iphonesimulator/MyApp.app
agent-device open com.example.app
agent-device snapshot -i
agent-device fill 'id="email"' 'me@example.com'
agent-device click 'label="Sign In"'
agent-device screenshot screen.png
agent-device close
```

`install` uploads the app to NoMac's storage, unpacks it on the phone and installs it, and answers the bundle id.

## What a NoMac phone supports

Checked on real phones (iPhone, iPad and Pro Max) with agent-device 0.21.36:

- `snapshot` (the phone's accessibility tree), `screenshot` (one pixel per point; `--normalize-status-bar` works), `click`, `press`, `longpress`, `fill`, `focus`, `type`, `scroll`, `back`, `home`, `open` (an app, with `--launch-args`, or a URL), `trigger-app-event`, `install`, `close` and `disconnect`.
- `fill` replaces a field's text at once, so `fill --delay-ms` is refused; `focus` the field and `type --delay-ms` to type one character at a time.
- `scroll` moves about 0.8 of the screen per pass and takes no amount, `--pixels` or `--duration-ms`. `screenshot --pixel-density` other than 1 is refused.
- NoMac answers the phone's permission prompts itself, so the `alert` commands are unavailable.
- Orientation, the clipboard, `apps`, `settings`, app logs, `record`, gestures beyond scroll, `uninstall` and port reverse are unavailable, each with a hint that says why. NoMac keeps a replay of every phone session, and `simulator-use cloud tunnel <port>` lets the phone's apps reach a local backend.

## Options

A JavaScript host that loads the plugin itself, or `plugins["@nomac/agent-device"].options` in agent-device's `config.json`, can pass:

| Option | Meaning |
| --- | --- |
| `apiKey` | Used instead of `NOMAC_API_KEY` |
| `baseUrl` | Used instead of `NOMAC_API_URL` |
| `maxDurationSeconds`, `idleTimeoutSeconds`, `spendCapMicrounits` | The phone's limits, instead of NoMac's 2 hours, 10 idle minutes and $5 (`"5000000"`) |

## How it is built

agent-device's provider plugins bundle parts of agent-device that are not published on their own. This package is built the same way Callstack builds `@agent-device/revyl` and `@agent-device/testmu`: inside agent-device's repository, at the release in [`AGENT_DEVICE_VERSION`](AGENT_DEVICE_VERSION).

```bash
scripts/build.sh
```

It clones that release, runs the unit tests and the type check, builds, and runs Callstack's package check against the published agent-device of the same release: an isolated `plugins add`-style install, then `connect` to a stand-in NoMac. It needs git, Node 22 or later and npm.

## License

MIT. The published package bundles parts of agent-device, which is MIT-licensed by Callstack; both notices are in [LICENSE](LICENSE).
