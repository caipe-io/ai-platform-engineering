import React from 'react';
import Link from '@docusaurus/Link';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import Layout from '@theme/Layout';
import Heading from '@theme/Heading';
import catalog from '../features/catalog.json';
import recentReleases from '../roadmap/recent-releases.json';
import layout from '../css/product-page.module.css';
import styles from './features.module.css';

const FEATURE_DEMOS = [
  {
    id: 'agent-builder',
    title: 'Agent Builder',
    description: 'Configure agents, tools, knowledge, skills, and runtime guardrails from one guided workspace.',
    gif: 'https://raw.githubusercontent.com/wiki/caipe-io/ai-platform-engineering/agent-builder-demo.gif',
    vidcast: 'https://app.vidcast.io/share/70f22189-0a44-42d3-b601-b5730504a8e3',
    alt: 'Agent Builder demo showing agent configuration steps',
  },
  {
    id: 'knowledge-bases',
    title: 'Knowledge Bases',
    description: 'Ingest sources, search governed content, and organize reusable collections for agents.',
    gif: 'https://raw.githubusercontent.com/wiki/caipe-io/ai-platform-engineering/knowledge-bases-demo.gif',
    vidcast: 'https://app.vidcast.io/share/e4c72165-7164-4dde-9e3d-7f0087b6bc13',
    alt: 'Knowledge Bases demo showing data sources, search, and collections',
  },
];

const demoIds = new Set(FEATURE_DEMOS.map(({id}) => id));
const featuresByVersion = catalog.filter(({id}) => !demoIds.has(id));
const versions = [...new Set(featuresByVersion.map(({since}) => since))]
  .sort((a, b) => b.localeCompare(a, 'en', {numeric: true}));
const sections = [
  {id: 'featured-demos', label: 'Featured demos', features: catalog.filter(({id}) => demoIds.has(id))},
  ...versions.map((version) => ({
    id: `since-${version.replace(/\./g, '-')}`,
    label: version,
    features: featuresByVersion.filter(({since}) => since === version),
  })),
];

export default function FeaturesPage() {
  const {siteConfig} = useDocusaurusContext();
  const [selectedDemo, setSelectedDemo] = React.useState<{
    demo: (typeof FEATURE_DEMOS)[number];
    docsPath: string;
  } | null>(null);
  const currentDocsPrefix = siteConfig.customFields?.currentDocsPrefix ?? '/docs';
  const docPath = (path: string) => String(currentDocsPrefix) + path.slice('/docs'.length);

  return (
    <Layout title="Features" description="Browse CAIPE features, documentation, and the releases that delivered them.">
      <main className={`${layout.page} ${styles.page}`}>
        <header className={layout.intro}>
          <Heading as="h1">CAIPE features</Heading>
          <nav className={layout.links} aria-label="Product pages">
            <Link to="/roadmap">Roadmap</Link>
            <Link to="/roadmap#recently-released">Recently released</Link>
            <Link to="/releases">Release notes</Link>
          </nav>
        </header>

        <nav className={layout.links} aria-label="Features by version">
          {sections.map(({id, label}) => <a key={id} href={`#${id}`}>{label}</a>)}
        </nav>

        {sections.map(({id, label, features}) => (
          <section key={id} className={styles.section} aria-labelledby={id}>
            <Heading as="h2" id={id}>{id === 'featured-demos' ? label : `Available since ${label}`}</Heading>
            {features.map((feature) => {
              const demo = FEATURE_DEMOS.find(({id: demoId}) => demoId === feature.id);
              const releases = recentReleases.filter(({features}) => features.includes(feature.id));
              const documentation = docPath(feature.to);
              return (
                <article key={feature.id} className={styles.feature} aria-labelledby={feature.id}>
                  <div>
                    <Heading as="h3" id={feature.id}>{feature.title}</Heading>
                    {demo && <p className={styles.since}>Available since {feature.since}</p>}
                  </div>
                  <div>
                    {feature.paragraphs.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
                    <div className={layout.links}>
                      <Link to={documentation}>Documentation</Link>
                      {releases.map(({version, href}) => <Link key={href} to={href}>Release {version} notes</Link>)}
                    </div>
                    {demo && (
                      <div className={styles.demo}>
                        <p>{demo.description}</p>
                        <button
                          type="button"
                          className={styles.demoPreview}
                          onClick={() => setSelectedDemo({demo, docsPath: documentation})}
                          aria-label={`Open the ${demo.title} demo preview`}
                        >
                          <img src={demo.gif} alt={demo.alt} loading="lazy" />
                          <span className={styles.demoPreviewLabel}>Expand preview ↗</span>
                        </button>
                        <a href={demo.vidcast}>Watch the {demo.title} walkthrough on Vidcast</a>
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
          </section>
        ))}

        <footer className={`${layout.links} ${styles.footer}`}>
          <Link to={docPath('/docs/getting-started/quick-start')}>Get started</Link>
          <Link to={docPath('/docs/installation/')}>Installation guide</Link>
          <Link href="https://github.com/caipe-io/ai-platform-engineering">GitHub</Link>
          <Link href="https://github.com/caipe-io/ai-platform-engineering/issues/new?template=feature_request.yml">
            Request a feature
          </Link>
        </footer>
      </main>
      {selectedDemo && (
        <DemoLightbox
          {...selectedDemo}
          onClose={() => setSelectedDemo(null)}
        />
      )}
    </Layout>
  );
}

function DemoLightbox({
  demo,
  docsPath,
  onClose,
}: {
  demo: (typeof FEATURE_DEMOS)[number];
  docsPath: string;
  onClose: () => void;
}) {
  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  return (
    <div className={styles.demoModalBackdrop} onClick={onClose} role="presentation">
      <div
        className={styles.demoModalDialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="feature-demo-title"
        onClick={(event) => event.stopPropagation()}
      >
        <button
          type="button"
          className={styles.demoModalClose}
          onClick={onClose}
          aria-label={`Close ${demo.title} demo preview`}
        >
          ×
        </button>
        <img className={styles.demoModalGif} src={demo.gif} alt={demo.alt} />
        <div className={styles.demoModalFooter}>
          <div>
            <Heading as="h2" className={styles.demoModalTitle} id="feature-demo-title">
              {demo.title}
            </Heading>
            <p className={styles.demoModalHint}>Preview the workflow, then watch the complete walkthrough.</p>
          </div>
          <div className={styles.demoModalActions}>
            <Link className={styles.demoDocsLink} to={docsPath}>Read the docs →</Link>
            <a className={styles.demoModalVidcast} href={demo.vidcast} target="_blank" rel="noopener noreferrer">
              Watch the full demo on Vidcast ↗
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
