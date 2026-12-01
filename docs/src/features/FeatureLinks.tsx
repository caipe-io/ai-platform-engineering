import React from 'react';
import Link from '@docusaurus/Link';
import catalog from './catalog.json';
import styles from '../css/product-page.module.css';

const featureTitles = new Map(catalog.map(({id, title}) => [id, title]));

export default function FeatureLinks({ids}: {ids: string[]}) {
  if (!ids.length) return null;
  return (
    <ul className={styles.linkList} aria-label="Related features">
      {ids.map((id) => {
        const title = featureTitles.get(id);
        if (!title) throw new Error(`Unknown feature ID: ${id}`);
        return <li key={id}><Link to={`/features#${id}`}>{title}</Link></li>;
      })}
    </ul>
  );
}
