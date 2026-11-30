import React from 'react';
import Link from '@docusaurus/Link';
import Layout from '@theme/Layout';
import Heading from '@theme/Heading';
import roadmapContent from '../roadmap/roadmap.json';
import snapshot from '../roadmap/roadmap-progress.json';
import styles from './roadmap.module.css';

const REPO = 'https://github.com/caipe-io/ai-platform-engineering';
const roadmap: {
  release: string;
  milestone?: number;
  items: {
    id: string;
    issue: number;
    title: string;
    description: string;
    tentative?: boolean;
    relatedIssue?: number;
  }[];
}[] = roadmapContent;

const progress: {
  issues: Record<number, {total: number; completed: number}>;
  milestones: Record<number, string | null>;
} = snapshot;

function Progress({issue, title}: {issue: number; title: string}) {
  const tasks = progress.issues[issue];
  if (!tasks) return <span>Progress unavailable</span>;
  if (!tasks.total) return <span>No tasks tracked yet</span>;
  const percent = Math.round((tasks.completed / tasks.total) * 100);

  return (
    <div className={styles.progress}>
      <span>{percent}% <span className={styles.taskCount}>· {tasks.completed}/{tasks.total} tasks</span></span>
      <progress aria-label={`Tracked tasks completed for ${title}`} value={tasks.completed} max={tasks.total} />
    </div>
  );
}

function TargetDate({milestone}: {milestone: number}) {
  const due = progress.milestones[milestone];
  if (!due) return <span>No date announced</span>;
  return (
    <time dateTime={due.slice(0, 10)}>
      {new Intl.DateTimeFormat('en', {dateStyle: 'medium', timeZone: 'UTC'}).format(new Date(due))}
    </time>
  );
}

export default function RoadmapPage() {
  return (
    <Layout title="Roadmap" description="See what CAIPE is building, when it’s planned, and how far along it is.">
      <main className={styles.roadmap}>
        <header className={styles.intro}>
          <Heading as="h1">CAIPE roadmap</Heading>
          <p>See what’s coming in each release and what it will help you do.</p>
        </header>

        <section aria-labelledby="release-schedule">
          <Heading as="h2" id="release-schedule">Release schedule</Heading>
          <p>Release targets can change. Progress is the share of GitHub tasks closed for each item.</p>
          {roadmap.map(({release, milestone, items}) => (
            <section key={release} className={styles.release}>
              <div className={styles.releaseHeader}>
                <Heading as="h3">
                  {milestone ? <Link href={`${REPO}/milestone/${milestone}`}>Release {release}</Link> : release}
                </Heading>
                {milestone && <TargetDate milestone={milestone} />}
              </div>
              <ul className={styles.schedule}>
                {items.map(({id, issue, title, tentative}) => (
                  <li key={id}>
                    <div>
                      <a href={`#${id}`}>{title}</a>
                      {tentative && <span className={styles.tentative}>Tentative</span>}
                    </div>
                    <Progress issue={issue} title={title} />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </section>

        <section className={styles.details} aria-labelledby="roadmap-details">
          <Heading as="h2" id="roadmap-details">What we’re building</Heading>
          {roadmap.flatMap(({items}) => items.map((item) => (
            <article key={item.id} id={item.id} className={styles.detail}>
              <Heading as="h3">{item.title}</Heading>
              <p>{item.description}</p>
              <div className={styles.links}>
                <Link href={`${REPO}/issues/${item.issue}`}>Track work on GitHub (#{item.issue})</Link>
                {item.relatedIssue && <Link href={`${REPO}/issues/${item.relatedIssue}`}>Sandbox execution work</Link>}
              </div>
            </article>
          )))}
        </section>

        <footer className={styles.links}>
          <Link href="https://github.com/orgs/caipe-io/projects/1">GitHub project</Link>
          <Link href={`${REPO}/issues/new?template=feature_request.yml`}>Request a feature</Link>
          <Link to="/features">Available features</Link>
          <Link to="/community">Community meetings</Link>
        </footer>
      </main>
    </Layout>
  );
}
