# @nomac/agent-device

[NoMac](https://nomac.app)'s cloud iPhone and iPad Simulators as an [agent-device](https://agent-device.dev) provider. You connect once, and `install`, `open`, `snapshot`, `press`, `fill`, `screenshot`, `logs` and the other device commands run on an iOS Simulator on a NoMac Mac, from any machine: Linux, Windows, CI or a cloud agent. NoMac bills phones per minute from prepaid credit.

NoMac makes and maintains the plugin. For questions and bugs, open an [issue](https://github.com/nomac-dot-app/agent-device-plugin/issues) or write to support@nomac.app.

## Install

It is built for and tested with agent-device 0.22.6, whose plugins use its plugin API 3. You also need Node 22.12 or later and a NoMac account.

```bash
agent-device plugins add @nomac/agent-device
```

After you add or update the plugin, close open sessions and run `agent-device daemon stop`; the next device command loads it.

## Connect with your NoMac key

```bash
export NOMAC_API_KEY=nmk_...            # an API key from https://nomac.app/dash/keys
export AGENT_DEVICE_SESSION=my-agent
agent-device connect nomac
```

`connect` checks the key against NoMac without starting a phone. The phone starts on the first device command, such as `install` or `open`, and stops when you disconnect, or at NoMac's limits for it: 2 hours, 10 idle minutes or $5, whichever comes first. A phone NoMac ended ends its agent-device session at the lease's next heartbeat. When the daemon stops, it stops every phone it started, including any still starting, and names any it could not stop.

The daemon reads `NOMAC_API_KEY` when it starts, so after you change it, run `agent-device daemon stop`. `NOMAC_API_URL` points the plugin at another NoMac address than `https://nomac.app`: an https address, or plain http only to this machine, for testing. Without a key, the plugin stays inactive and `connect nomac` says which variable to set.

Pick the phone with `--device`:

| Phone | Flags |
| --- | --- |
| iPhone 17 Pro, iOS 27 (default) | none, or `--device iphone` |
| iPad Pro 11-inch (M5), iOS 27 | `--device ipad` |
| iPhone 17 Pro Max, iOS 27 | `--device iphone-pro-max` |
| iPhone Duo, iOS 27 (folds) | `--device iphone-duo` |

`--device` also takes the model's name. Every NoMac phone runs iOS 27, so `--provider-os-version` takes `27` or a `27.x` version. Every other provider flag, such as `--provider-app`, is refused with the flag's name.

## Connect through DeviceRouter

DeviceRouter is Callstack's broker for cloud devices. NoMac is not one of its vendors yet; once it is, DeviceRouter books the phone with NoMac and hands agent-device a token for that one phone:

```bash
agent-device connect cloud --platform ios --vendor nomac
```

You need no NoMac key on your machine for this. The plugin takes everything from the booking: it sends that phone's token only to `https://nomac.app`, never starts or stops a phone, and stops sending when the booking ends. `install` uploads the app to the storage link NoMac answers with, which carries no token. `disconnect` lets go of the phone, and DeviceRouter ends it.

## Install and run an app

NoMac phones are Simulators, so they take an app built for the Simulator: a `.app` from `xcodebuild -sdk iphonesimulator`, or a `.zip` or `.tar.gz` of one. An `.ipa` built for a physical iPhone is refused.

```bash
agent-device install com.example.app ./build/Build/Products/Debug-iphonesimulator/MyApp.app
agent-device open com.example.app
agent-device logs start
agent-device snapshot -i
agent-device fill 'id="email"' 'me@example.com'
agent-device press 'label="Sign In"'
agent-device screenshot screen.png
agent-device logs read
agent-device disconnect
```

`install` uploads the app to NoMac's storage, unpacks it on the phone and installs it, and answers the bundle id. NoMac grants an installed app its permissions, so permission prompts do not stop it.

## What a NoMac phone supports

With agent-device 0.22.6:

- **Screen and input:** `snapshot` (the phone's accessibility tree), `screenshot` (one pixel per point; `--normalize-status-bar` works), `press` and `click`, `longpress`, `fill`, `focus`, `type`, `scroll`, `back`, `home`.
- **Apps:** `install`, `reinstall` (removes the old app and its data first), `uninstall`, `open` (an app, with `--launch-args`, or a URL), `close`, `trigger-app-event`, `push <bundle id> <payload>`.
- **Logs:** `logs start`, `read`, `path`, `mark`, `clear` and `stop`. The plugin reads the app's printed output and its system log lines every 3 seconds.
- **Settings:** `settings appearance light|dark`, `settings location set <lat> <lon>`, `settings location on|off --app <id>`, `settings permission grant|deny|reset <permission> --app <id>`, `settings text-size <size>`, `settings timezone <zone|reset>` and `settings locale <id>`.
- **iPhone Duo:** `fold closed|half-open|open`. The answer comes once the screen for that posture is in use. Other phones refuse `fold`.

Some commands work differently or are refused:

- `fill` replaces a field's text at once, so `fill --delay-ms` is refused; `focus` the field and `type --delay-ms` to type one character at a time.
- `scroll` moves about 0.8 of the screen per pass and takes no amount, `--pixels` or `--duration-ms`. `screenshot --pixel-density` other than 1 is refused.
- Orientation, the clipboard, `apps`, app state, `alert`, `keyboard`, `record`, gestures beyond scroll, network inspection, port reverse, reading a setting, and the settings not listed above are refused. Each refusal says why, so you never get a false success.

## Options

A JavaScript host that loads the plugin itself, or `plugins["@nomac/agent-device"].options` in agent-device's `config.json`, can pass:

| Option | Meaning |
| --- | --- |
| `apiKey` | Used instead of `NOMAC_API_KEY` |
| `baseUrl` | Used instead of `NOMAC_API_URL` |
| `maxDurationSeconds`, `idleTimeoutSeconds`, `spendCapMicrounits` | The phone's limits, instead of NoMac's 2 hours, 10 idle minutes and $5 (`"5000000"`) |

A DeviceRouter connection ignores all of these.

## How it is built

agent-device's provider plugins bundle parts of agent-device that are not published on their own. This package is built the same way Callstack builds `@agent-device/revyl`: inside agent-device's repository, at the release in [`AGENT_DEVICE_VERSION`](AGENT_DEVICE_VERSION).

```bash
scripts/build.sh
```

It clones that release, runs the unit tests and the type check, builds, and runs Callstack's package check against the published agent-device of the same release: an isolated install, then `connect` to a stand-in NoMac. It needs git, Node 22.12 or later, and npm.

## License

MIT. The published package bundles parts of agent-device (MIT, Callstack) and pngjs (MIT); their notices are in [LICENSE](LICENSE).
