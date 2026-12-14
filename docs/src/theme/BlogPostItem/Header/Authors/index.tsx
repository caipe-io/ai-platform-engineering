import React from 'react';
import clsx from 'clsx';
import Link from '@docusaurus/Link';
import {useBlogPost} from '@docusaurus/plugin-content-blog/client';
import Authors from '@theme-original/BlogPostItem/Header/Authors';
import styles from './styles.module.css';

export default function ReleaseAuthors({className}: {className?: string}) {
  const {assets, isBlogPostPage, metadata: {authors}} = useBlogPost();

  if (isBlogPostPage) return <Authors className={className} />;
  if (!authors.length) return null;

  return (
    <ul className={clsx('margin-top--md margin-bottom--sm', styles.authors, className)}>
      {authors.map(({key, name, url, page, imageURL}, index) => {
        const link = page?.permalink ?? url;
        const label = name ?? key;
        const image = assets.authorsImageUrls[index] ?? imageURL;
        const byline = (
          <>
            {image && (
              <img className="avatar__photo avatar__photo--sm" src={image} alt={label ? '' : 'Contributor'}
                width={32} height={32} loading="lazy" decoding="async" />
            )}
            {label}
          </>
        );
        return (
          <li key={key ?? link ?? index}>
            {link ? <Link className={styles.author} to={link}>{byline}</Link> : <span className={styles.author}>{byline}</span>}
          </li>
        );
      })}
    </ul>
  );
}
