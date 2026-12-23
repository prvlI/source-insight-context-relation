import { escape, Minimatch } from 'minimatch';

const defaults = [
  '.codegraph', '.cursor', '.git', '.vscode',
  'node_modules', 'build', 'out', 'dist', 'Debug', 'Release',
  'AUTOPACK', 'CHECK', 'UNPACK_TPK_NLD',
];
export const EXCLUDE_GLOB = `{${defaults.map(dir => `**/${dir}/**`).join(',')}}`;

function normalize(path: string): string {
  return path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
}

/** A folder selected in the dialog is a literal path, even if it contains e.g. [v1]. */
export function directoryRule(relative: string): string {
  return `${escape(normalize(relative), { windowsPathsNoEscape: true })}/**`;
}

/** Compile once per workspace folder. Only paths relative to that folder are matched. */
export function compileExclusions(rules: readonly string[], insensitive = process.platform === 'win32') {
  const fixed = new Set(defaults.map(dir => insensitive ? dir.toLowerCase() : dir));
  const patterns: Minimatch[] = [];
  for (const rule of rules) {
    if (typeof rule !== 'string') { continue; }
    const glob = normalize(rule.trim());
    if (!glob || glob.length > 65536) { continue; }
    patterns.push(new Minimatch(glob, {
      dot: true, nocase: insensitive, nonegate: true, nocomment: true, noext: true, nobrace: true,
    }));
  }
  return (relative: string): boolean => {
    let path = normalize(relative);
    const dirs = path.split('/').slice(0, -1);
    if (dirs.some(dir => fixed.has(insensitive ? dir.toLowerCase() : dir))) { return true; }
    if (!patterns.length) { return false; }
    // A plain directory path (e.g. sdk/vendor) excludes its descendants too.
    while (path) {
      if (patterns.some(pattern => pattern.match(path))) { return true; }
      const slash = path.lastIndexOf('/');
      if (slash < 0) { break; }
      path = path.slice(0, slash);
    }
    return false;
  };
}
