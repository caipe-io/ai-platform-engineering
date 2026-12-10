import React from 'react';
import {useLocation} from '@docusaurus/router';
import useBaseUrl from '@docusaurus/useBaseUrl';
import Heading from '@theme/Heading';
import type {Props} from '@theme/BlogPostItems';
import BlogPostItems from '@theme-original/BlogPostItems';
import LastEdited from '../../components/LastEdited';

export default function ReleaseListItems(props: Props) {
  const {pathname} = useLocation();
  const releasePath = useBaseUrl('/releases');

  return (
    <>
      {pathname.replace(/\/$/, '') === releasePath && (
        <header className="margin-bottom--lg">
          <Heading as="h1">Releases</Heading>
          <LastEdited date="2026-12-10" />
        </header>
      )}
      <BlogPostItems {...props} />
    </>
  );
}
