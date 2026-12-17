import {
  flattenIosTree,
  resolveIosAxTreeViewport,
  type IosTreeNode,
} from '@agent-device/capture-kit/ios-ax-tree';
import { interpretIosNode } from '@agent-device/capture-kit/ios-node-interpretation';
import { createIosSnapshotAcquisition } from '@agent-device/capture-kit/ios-snapshot-acquisition';
import type { SnapshotRuntimeAcquiredResult } from '@agent-device/contracts/interactor-types';
import { acquireProviderKeyboard } from '@agent-device/contracts/tap-keyboard-occlusion';
import { AppError } from '@agent-device/kernel/errors';
import type { NomacClient } from './client.ts';
import type { NomacScreenSize } from './phone-state.ts';

// ui_look names the saved tree on its last line, a NoMac file link on a cloud phone.
const FULL_TREE = /full tree: (https:\/\/\S+)/;

// agent-device's iOS snapshot producers are a closed list that a plugin cannot add to
// (IosSnapshotProducer in its contracts). NoMac's tree is the same AXe accessibility JSON Revyl's is,
// read by the same reader, so it reports Revyl's producer, whose guarantees agent-device holds it to:
// no traversal depth, no hittability, no truncation evidence. Limrun's producer is held to the same.
const NOMAC_IOS_TREE_PRODUCER = 'revyl-ios-tree';

/**
 * The phone's whole tree: `ui_look` saves it (simulator-use's engine, in AXe's keys), NoMac hands it
 * over by link, and capture-kit's AX tree reader reads it as it reads Limrun's and Revyl's.
 */
export async function readNomacIosTree(
  client: NomacClient,
  phoneId: string,
  signal?: AbortSignal,
): Promise<IosTreeNode[]> {
  const look = await client.tool(phoneId, 'ui_look', { full: true }, signal);
  const link = FULL_TREE.exec(look.text)?.[1];
  if (look.isError || !link) {
    throw new AppError(
      'COMMAND_FAILED',
      `NoMac's phone could not read its screen: ${firstLine(look.text)}`,
      {
        hint: 'Retry the snapshot; a phone that is still booting reads within seconds.',
      },
    );
  }
  return parseTree(await client.download(link, signal));
}

/**
 * Whether the tree's root covers the whole screen from its origin: only then are the tree's points
 * the screen's, which agent-device needs before it taps an element by its frame.
 */
export function treeFillsScreen(tree: IosTreeNode[], screen: NomacScreenSize): boolean {
  return resolveIosAxTreeViewport(tree, screen).kind === 'reported';
}

/**
 * The acquisition for a tree already read, so tests and replays need no phone. With the screen's
 * size, a root that covers it is the screen's own frame; without it, the frame is only derived and
 * agent-device refuses to tap by it.
 */
export function nomacSnapshotFromTree(
  tree: IosTreeNode[],
  phoneId: string,
  screen?: NomacScreenSize,
): SnapshotRuntimeAcquiredResult {
  const viewport = resolveIosAxTreeViewport(tree, screen);
  const nodes = flattenIosTree(tree).map((node) => interpretIosNode(node));
  return createIosSnapshotAcquisition({
    producer: NOMAC_IOS_TREE_PRODUCER,
    ...acquireProviderKeyboard({
      nodes,
      viewport: viewport.kind === 'missing' ? null : viewport.rect,
    }),
    viewport,
    lineage: { targetId: phoneId },
  });
}

function parseTree(bytes: Buffer): IosTreeNode[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    throw new AppError(
      'COMMAND_FAILED',
      "NoMac's phone answered a tree that is not JSON.",
      undefined,
      error,
    );
  }
  const roots = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object'
      ? [parsed]
      : [];
  if (roots.length === 0) {
    throw new AppError('COMMAND_FAILED', "NoMac's phone answered an empty tree.", {
      hint: 'Retry the snapshot; a phone that is still booting reads within seconds.',
    });
  }
  return roots as IosTreeNode[];
}

function firstLine(text: string): string {
  return text.split('\n')[0]?.slice(0, 200) || 'no answer';
}
