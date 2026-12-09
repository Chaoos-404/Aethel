/**
 * Drive allows names that some local file systems cannot store. On Windows a
 * file named `a?b.json` cannot exist, so a download of it can never succeed;
 * left alone it fails on every sync and lingers in staging forever. These
 * helpers say which remote paths cannot be represented locally so they can be
 * skipped and reported instead.
 */

const WINDOWS_FORBIDDEN_CHARS = /[<>:"\\|?*\u0000-\u001f]/;
const WINDOWS_DEVICE_NAMES = /^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])$/i;

function windowsSegmentProblem(segment) {
  const forbidden = segment.match(WINDOWS_FORBIDDEN_CHARS);
  if (forbidden) {
    const char = forbidden[0];
    const shown = char.charCodeAt(0) < 32
      ? `control character U+${char.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}`
      : `"${char}"`;
    return `contains ${shown}`;
  }
  if (/[. ]$/.test(segment)) return "ends with a dot or a space";
  // Windows reserves a device name even when an extension follows it.
  if (WINDOWS_DEVICE_NAMES.test(segment.split(".")[0].trimEnd())) {
    return `uses the reserved device name "${segment.split(".")[0]}"`;
  }
  return null;
}

/**
 * Why `relativePath` (a "/"-separated workspace path) cannot be stored on the
 * given platform, or null when it can. Only Windows restricts names beyond
 * what Drive allows.
 */
export function unrepresentableNameReason(relativePath, platform = process.platform) {
  if (platform !== "win32" || !relativePath) return null;
  const segments = String(relativePath).split("/");
  for (const [index, segment] of segments.entries()) {
    if (!segment) continue;
    const problem = windowsSegmentProblem(segment);
    if (!problem) continue;
    // The path is shown next to the reason, so name the segment only when it
    // is a folder above the file rather than the file itself.
    const subject = index === segments.length - 1 ? "name" : `folder "${segment}"`;
    return `${subject} ${problem}, which Windows does not allow`;
  }
  return null;
}

/**
 * Split remote items into those that can be stored locally and those that
 * cannot. `skipped` entries are `{ path, reason }`.
 */
export function partitionRepresentable(items, platform = process.platform) {
  if (platform !== "win32") return { kept: items, skipped: [] };
  const kept = [];
  const skipped = [];
  for (const item of items) {
    const reason = unrepresentableNameReason(item.path, platform);
    if (reason) skipped.push({ path: item.path, reason });
    else kept.push(item);
  }
  return { kept, skipped };
}
