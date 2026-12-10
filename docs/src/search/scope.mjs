export function searchScope(path, versionPaths) {
  const [, root, version] = path.split('/');
  return root === 'docs' && versionPaths.includes(version) ? version : '';
}
