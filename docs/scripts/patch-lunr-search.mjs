import {readFileSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
function patchTheme(name, changes) {
  const file = require.resolve(`docusaurus-lunr-search/src/theme/SearchBar/${name}`);
  const source = readFileSync(file, 'utf8');
  let patched = source;
  for (const [before, after] of changes) {
    if (patched.includes(after)) continue;
    if (!patched.includes(before)) throw new Error(`Review the scoped search patch for ${name}`);
    patched = patched.replace(before, () => after);
  }
  if (patched !== source) writeFileSync(file, patched);
}

// The pinned theme accepts a scoped asset path and reports failures to the navbar.
patchTheme('index.jsx', [
  ['useState, useEffect }', 'useState, useEffect, useLayoutEffect }'],
  ['const searchBarRef = useRef(null);', `const searchBarRef = useRef(null);
  const searchInstance = useRef(null);
  useLayoutEffect(() => () => searchInstance.current?.autocomplete.autocomplete.destroy(), []);`],
  ['new DocSearch({', 'searchInstance.current = new DocSearch({'],
  ['const { searchDocs, options } = searchDocFile;',
    'if (!searchBarRef.current) return;\n        const { searchDocs, options } = searchDocFile;'],
  ['const getSearchDoc = () =>', `const fetchSearchData = async (name) => {
    const response = await fetch(\x60\x24{assetUrl}\x24{props.assetPrefix || ""}\x24{name}\x60, {
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(\x60Search assets returned HTTP \x24{response.status}\x60);
    return response.json();
  };
  const getSearchDoc = () =>`],
  ['fetch(`${assetUrl}${pluginData.fileNames.searchDoc}`).then((content) => content.json())',
    'fetchSearchData(pluginData.fileNames.searchDoc)'],
  ['fetch(`${assetUrl}${pluginData.fileNames.lunrIndex}`).then((content) => content.json())',
    'fetchSearchData(pluginData.fileNames.lunrIndex)'],
  ['if (!searchDocs || searchDocs.length === 0) {\n          return;\n        }',
    'if (!searchDocs || searchDocs.length === 0) throw new Error("Search index is empty");'],
  ['setIndexReady(true);\n      });', 'setIndexReady(true);\n      }).catch(() => props.onLoadError?.());'],
]);

patchTheme('DocSearch.js', [[
  `// Ctrl/Cmd + K should focus the search bar, emulating the Algolia search UI
        document.addEventListener('keydown',  (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key == 'k') {
                this.input.focus();

                // By default, using Ctrl + K in Chrome will open the location bar, so disable this
                e.preventDefault();
            }
        });`,
  '// The navbar owns the search keyboard shortcut.',
]]);
