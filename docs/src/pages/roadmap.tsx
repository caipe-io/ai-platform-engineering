import React from 'react';
import Link from '@docusaurus/Link';
import Layout from '@theme/Layout';
import Heading from '@theme/Heading';
import LastEdited from '../components/LastEdited';
import FeatureLinks from '../features/FeatureLinks';
import roadmapContent from '../roadmap/roadmap.json';
import snapshot from '../roadmap/roadmap-progress.json';
import recentReleases from '../roadmap/recent-releases.json';
import layout from '../css/product-page.module.css';
import styles from './roadmap.module.css';

const REPO = 'https://github.com/caipe-io/ai-platform-engineering';

type RoadmapItem = {
  id: string;
  issue: number;
  title: string;
  status: string;
  description: string;
  details?: string[];
  links?: {label: string; href: string}[];
};

const roadmap: {
  release: string;
  milestone?: number;
  estimate?: string;
  items: RoadmapItem[];
}[] = roadmapContent;

const progress: {
  issues: Record<number, {total: number; completed: number}>;
  milestones: Partial<Record<number, string | null>>;
} = snapshot;

const dateFormat = new Intl.DateTimeFormat('en', {dateStyle: 'medium', timeZone: 'UTC'});
const monthFormat = new Intl.DateTimeFormat('en', {month: 'short', year: 'numeric', timeZone: 'UTC'});
const periods = [
  {start: '2027-01-01', end: '2027-04-01', label: 'Jan–Mar 2027'},
  {start: '2027-04-01', end: '2027-07-01', label: 'Apr–Jun 2027'},
  {start: '2027-07-01', end: '2028-01-01', label: 'Jul–Dec 2027'},
];
const unscheduled = {start: 'unscheduled', label: 'No date yet'};

function getPeriod(date?: string) {
  if (!date) return unscheduled;
  return periods.find(({start, end}) => date >= start && date < end) ?? {
    start: `${date.slice(0, 7)}-01`,
    label: monthFormat.format(new Date(date)),
  };
}

const groups = roadmap.map((group) => {
  const milestoneDate = group.milestone ? progress.milestones[group.milestone] : undefined;
  const due = milestoneDate?.slice(0, 10);
  return {...group, due, period: getPeriod(due ?? group.estimate), dateUnavailable: milestoneDate === undefined};
});
const columns = [...new Map([...periods, ...groups.map(({period}) => period), unscheduled]
  .map((period) => [period.start, period])).values()].sort((a, b) => a.start.localeCompare(b.start));
const priorities = groups.flatMap((group) => group.items.map((item) => ({item, group})));

function Status({status}: {status: string}) {
  const icon = status === 'In development' ? styles.active :
    status === 'Under consideration' ? styles.considering : '';
  return <span className={styles.status}><span className={icon} aria-hidden="true" />{status}</span>;
}

function TaskProgress({item, compact = false}: {item: RoadmapItem; compact?: boolean}) {
  const tasks = progress.issues[item.issue];
  if (!tasks?.total) return compact ? null : <span>{tasks ? 'No tasks tracked yet' : 'Progress unavailable'}</span>;
  const percent = Math.round((tasks.completed / tasks.total) * 100);

  return (
    <span className={styles.progress}>
      {!compact && <progress aria-label={`Tracked tasks completed for ${item.title}`} value={tasks.completed} max={tasks.total} />}
      <span><strong>{percent}%</strong> <span className={styles.secondary}>· {tasks.completed}/{tasks.total} tasks</span></span>
    </span>
  );
}

function RoadmapLink({href, children}: {href: string; children: React.ReactNode}) {
  if (href.startsWith('#')) return <a href={href}>{children}</a>;
  if (href.startsWith('/')) return <Link to={href}>{children}</Link>;
  return <Link href={href}>{children}</Link>;
}

export default function RoadmapPage() {
  return (
    <Layout title="Roadmap" description="See what CAIPE is building, when it’s planned, and what has shipped.">
      <main className={`${layout.page} ${styles.roadmap}`}>
        <header className={layout.intro}>
          <Heading as="h1">CAIPE roadmap</Heading>
          <LastEdited date="2026-12-18" />
        </header>

        <section aria-labelledby="priorities">
          <Heading as="h2" id="priorities">Priorities</Heading>
          <p className={styles.scheduleNote}>
            Release windows are estimates and can change. Progress comes from closed tasks in each GitHub epic.
            {' '}The <Link href={`${REPO}/milestone/30`}>1.7.0 milestone</Link> also tracks notification delivery in
            browsers, Slack, and Webex, plus fixes and release verification.
          </p>
          <table className={styles.calendar} aria-labelledby="priorities">
            <thead>
              <tr>
                <th scope="col">Upcoming work</th>
                {columns.map(({start, label}) => <th key={start} scope="col">{label}</th>)}
              </tr>
            </thead>
            <tbody>
              {priorities.map(({item, group}, index) => (
                <tr key={item.id}>
                  <th scope="row">
                    <div className={styles.priority}>
                      <span className={styles.rank}>{index + 1}</span>
                      <div>
                        <a className={styles.priorityLink} href={`#${item.id}`}>{item.title}</a>
                        <div className={styles.metadata}>
                          <Status status={item.status} />
                          <TaskProgress item={item} compact />
                        </div>
                      </div>
                    </div>
                  </th>
                  {columns.map(({start, label}) => (
                    group.period.start !== start ? <td key={start} className={styles.empty} /> : (
                      <td key={start}>
                        {group.milestone ? (
                          <span className={`${styles.releaseMarker} ${item.status === 'Under consideration' ? styles.tentative : ''}`}>
                            <span className={styles.mobilePeriod}>{label}</span>
                            {group.release}{item.status === 'Under consideration' && ' stretch'}
                          </span>
                        ) : <span className={styles.unscheduled}>Unscheduled</span>}
                      </td>
                    )
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section className={styles.reading} aria-labelledby="roadmap-details">
          <Heading as="h2" id="roadmap-details">What we’re building</Heading>
          {priorities.map(({item, group}, index) => (
            <article key={item.id} id={item.id} className={styles.detail}>
              <Heading as="h3"><span className={styles.rank}>{index + 1}</span> {item.title}</Heading>
              <dl className={styles.facts}>
                <dt>Status</dt>
                <dd><Status status={item.status} /></dd>
                <dt>When</dt>
                <dd>
                  {group.milestone ? (
                    <>
                      <Link href={`${REPO}/milestone/${group.milestone}`}>Release {group.release}</Link>
                      {' · '}
                      {group.due
                        ? <time dateTime={group.due}>{dateFormat.format(new Date(group.due))}</time>
                        : `${group.period.label} (estimate)`}
                      {group.dateUnavailable && ' · GitHub date unavailable'}
                      {item.status === 'Under consideration' && ' · stretch proposal'}
                    </>
                  ) : 'No date yet'}
                </dd>
                <dt>Progress</dt>
                <dd><TaskProgress item={item} /></dd>
              </dl>
              <p>{item.description}</p>
              {item.details?.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
              <div className={layout.links}>
                <Link href={`${REPO}/issues/${item.issue}`}>Track on GitHub (#{item.issue})</Link>
                {item.links?.map(({href, label}) => <RoadmapLink key={href} href={href}>{label}</RoadmapLink>)}
              </div>
            </article>
          ))}
        </section>

        <section className={styles.reading} aria-labelledby="recently-released">
          <Heading as="h2" id="recently-released">Recently released</Heading>
          <ul className={styles.timeline}>
            {recentReleases.slice(0, 5).map(({date, title, href, summary, features}) => (
              <li key={href}>
                <time dateTime={date}>{dateFormat.format(new Date(date))}</time>
                <p><RoadmapLink href={href}>{title}</RoadmapLink></p>
                <p>{summary}</p>
                <FeatureLinks ids={features} />
              </li>
            ))}
          </ul>
          <Link to="/releases">All release notes</Link>
        </section>

        <footer className={layout.links}>
          <Link href="https://github.com/orgs/caipe-io/projects/1">GitHub project</Link>
          <Link href={`${REPO}/issues/new?template=feature_request.yml`}>Request a feature</Link>
          <Link to="/features">Available features</Link>
          <Link to="/community">Community meetings</Link>
        </footer>
      </main>
    </Layout>
  );
}
