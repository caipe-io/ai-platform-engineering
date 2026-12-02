import React from 'react';
import Link from '@docusaurus/Link';
import {useBlogPost} from '@docusaurus/plugin-content-blog/client';
import BlogPostHeader from '@theme-original/BlogPostItem/Header';
import FeatureLinks from '../../../features/FeatureLinks';
import recentReleases from '../../../roadmap/recent-releases.json';

export default function ReleaseHeader() {
  const {metadata} = useBlogPost();
  const release = recentReleases.find(({href}) => href === metadata.permalink.replace(/\/$/, ''));

  return (
    <>
      <BlogPostHeader />
      {release && (
        <div className="margin-top--sm margin-bottom--md">
          <FeatureLinks ids={release.features} />
          <Link to="/roadmap#recently-released">Recently released on the roadmap</Link>
        </div>
      )}
    </>
  );
}
