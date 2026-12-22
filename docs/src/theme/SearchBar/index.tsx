import React, {useEffect, useState} from 'react';
import {useLocation} from '@docusaurus/router';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import {usePluginData} from '@docusaurus/useGlobalData';
import SearchBar from '@theme-original/SearchBar';
import {searchScope} from '../../search/scope.mjs';
import styles from './styles.module.css';

export default function SearchOnDemand() {
  const {pathname} = useLocation();
  const {siteConfig: {baseUrl}} = useDocusaurusContext();
  const {versionPaths} = usePluginData('docusaurus-lunr-search') as {versionPaths: string[]};
  const scope = searchScope(pathname.slice(baseUrl.length - 1), versionPaths);
  return <ScopedSearch key={scope} scope={scope} />;
}

function ScopedSearch({scope}: {scope: string}) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    function handleShortcut(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (open) document.getElementById('search_input_react')?.focus();
        else setOpen(true);
      }
    }

    window.addEventListener('keydown', handleShortcut);
    return () => window.removeEventListener('keydown', handleShortcut);
  }, [open]);

  if (open && failed) {
    return (
      <button type="button" className={`navbar__search-input ${styles.button}`} onClick={() => window.location.reload()}>
        Search unavailable. Reload
      </button>
    );
  }

  if (open) {
    return (
      <SearchBar autoFocus isSearchBarExpanded
        assetPrefix={scope ? `search/${scope}/` : ''}
        onLoadError={() => setFailed(true)} />
    );
  }

  return (
    <button
      type="button"
      className={`navbar__search-input ${styles.button}`}
      aria-keyshortcuts="Control+K Meta+K"
      onClick={() => setOpen(true)}>
      Search
    </button>
  );
}
