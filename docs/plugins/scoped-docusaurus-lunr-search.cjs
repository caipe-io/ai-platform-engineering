const fs = require('node:fs');
const path = require('node:path');
const createLunrSearch = require('docusaurus-lunr-search');
const {searchScope} = require('../src/search/scope.mjs');

module.exports = (context, {versionPaths, ...options}) => {
  const plugin = createLunrSearch(context, options);
  let fileNames;

  return {
    ...plugin,
    contentLoaded({actions}) {
      return plugin.contentLoaded({
        actions: {
          setGlobalData(data) {
            fileNames = data.fileNames;
            actions.setGlobalData({...data, versionPaths});
          },
        },
      });
    },
    async postBuild(args) {
      const groups = new Map([['', []]]);
      for (const route of args.routesPaths) {
        const routePath = route.slice(args.baseUrl.length - 1);
        if (!/^\/(?:docs|releases)(?:\/|$)/.test(routePath)) continue;

        const scope = searchScope(routePath, versionPaths);
        const docsPath = scope ? `/docs/${scope}` : '/docs';
        const section = routePath.slice(docsPath.length + 1).split('/')[0];
        if (routePath.startsWith(`${docsPath}/`) && section === 'specs') continue;
        if (!groups.has(scope)) groups.set(scope, []);
        groups.get(scope).push(route);
      }

      // The upstream plugin writes to the root. Move each alternate index before building the default.
      const defaultRoutes = groups.get('');
      groups.delete('');
      for (const [scope, routesPaths] of groups) {
        await plugin.postBuild({...args, routesPaths});
        const directory = path.join(args.outDir, 'search', scope);
        fs.mkdirSync(directory, {recursive: true});
        for (const name of Object.values(fileNames)) {
          fs.renameSync(path.join(args.outDir, name), path.join(directory, name));
        }
      }
      await plugin.postBuild({...args, routesPaths: defaultRoutes});
    },
  };
};
