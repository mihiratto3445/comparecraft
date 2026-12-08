import type { ViewKind } from "./api";
import type { ComparisonListener } from "./comparisonStatus";

/** A file comparison a folder view can open in place of the current one. */
export interface NavTarget {
  readonly paths: string[];
  readonly kind?: ViewKind;
  readonly onComparison?: ComparisonListener;
  readonly options?: Record<string, unknown>;
}

/**
 * Next/Previous Difference Files: a folder view hands the file views it opens a navigator over
 * its differing files, so they can move on without returning to the folder view.
 */
export interface FileNavigator {
  /** Label of the folder comparison, for messages. */
  readonly source: string;
  /** The differing file after (`dir` 1) or before (-1) the one shown with `paths`. */
  step(dir: 1 | -1, paths: readonly string[]): NavTarget | null;
}

/** Left and right paths are what identify a file comparison. */
const SIDES = 2;
const samePaths = (a: readonly string[], b: readonly string[]): boolean => a.length >= SIDES && b.length >= SIDES && a[0] === b[0] && a[1] === b[1];

/** A navigator over an ordered list of comparisons, looked up when stepping so it stays current. */
export function listNavigator(source: string, items: () => readonly NavTarget[]): FileNavigator {
  return {
    source,
    step(dir, paths) {
      const list = items();
      if (!list.length) return null;
      const at = list.findIndex((t) => samePaths(t.paths, paths));
      const fromEnd = dir === 1 ? 0 : list.length - 1;
      return list[at < 0 ? fromEnd : at + dir] ?? null;
    },
  };
}
