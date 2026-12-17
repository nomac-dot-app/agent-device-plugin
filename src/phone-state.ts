/** A screen's size in points. */
export type NomacScreenSize = Readonly<{ width: number; height: number }>;

/**
 * What a runtime has learned about one phone while it drives it. NoMac reports neither, so both are
 * kept here: the screen's size in points, which places a snapshot's tree on the screen, and the apps
 * this runtime removed, since simulator-use cannot say whether an app is installed.
 */
export class NomacPhoneState {
  /** Measured from a screenshot, which NoMac sizes to the screen's points. A fold forgets it. */
  screen: NomacScreenSize | undefined;
  /** Removed by this runtime and not installed again through it since. */
  readonly removedApps = new Set<string>();
}
