// A Go repository whose root module releases in one linked-versions group
// with the modules below it: the root tagged v<version>, each module below it
// <dir>/v<version>, configured as docs/release-please/configuration.md's "A root module in
// a linked group" shows. The root is tagged without its component, so the
// group finds it by the component its config sets.
export const ROOT_GROUP_CONFIG_FILE = 'release-please-config.json';
export const ROOT_GROUP_MANIFEST_FILE = '.release-please-manifest.json';

export const ROOT_GROUP_MODULES = ['driver', 'client', 'client/rpc'];

export const ROOT_GROUP_CONFIG = {
  'release-type': 'go',
  'include-component-in-tag': true,
  'include-v-in-tag': true,
  'tag-separator': '/',
  'bump-minor-pre-major': true,
  'separate-pull-requests': false,
  'always-update': true,
  plugins: [
    'first-parent',
    { type: 'linked-versions', groupName: 'mono', components: ['mono', ...ROOT_GROUP_MODULES], merge: false },
    'go-work-sum',
  ],
  packages: {
    '.': { 'include-component-in-tag': false, component: 'mono', 'exclude-paths': ['driver', 'client'] },
    driver: { component: 'driver' },
    client: { component: 'client', 'exclude-paths': ['client/rpc'] },
    'client/rpc': { component: 'client/rpc' },
  },
};

export const ROOT_GROUP_VERSION = '0.32.0';

const json = value => `${JSON.stringify(value, null, 2)}\n`;

// rootGroupFiles returns the repository's files by path, config replacing
// ROOT_GROUP_CONFIG when given.
export function rootGroupFiles(config = ROOT_GROUP_CONFIG) {
  const files = {
    [ROOT_GROUP_CONFIG_FILE]: json(config),
    [ROOT_GROUP_MANIFEST_FILE]: json(Object.fromEntries(['.', ...ROOT_GROUP_MODULES].map(path => [path, ROOT_GROUP_VERSION]))),
    'go.mod': 'module example.com/mono\n\ngo 1.26\n',
  };
  for (const dir of ROOT_GROUP_MODULES) files[`${dir}/go.mod`] = `module example.com/mono/${dir}\n\ngo 1.26\n`;
  return files;
}
