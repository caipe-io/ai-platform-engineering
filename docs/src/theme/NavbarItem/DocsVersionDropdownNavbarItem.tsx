import React from 'react';
import {useActivePluginAndVersion} from '@docusaurus/plugin-content-docs/client';
import OriginalDocsVersionDropdown from '@theme-original/NavbarItem/DocsVersionDropdownNavbarItem';
import type {Props} from '@theme/NavbarItem/DocsVersionDropdownNavbarItem';

export default function DocsVersionDropdownNavbarItem(props: Props) {
  const docsContext = useActivePluginAndVersion();
  return docsContext?.activeVersion ? <OriginalDocsVersionDropdown {...props} /> : null;
}
