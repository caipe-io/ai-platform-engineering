import * as fs from 'fs';
import * as path from 'path';
import {themes as prismThemes} from 'prism-react-renderer';
import {GlobExcludeDefault} from '@docusaurus/utils';
import type {Config} from '@docusaurus/types';
import type * as Preset from '@docusaurus/preset-classic';
import consolidatedDocs from './scripts/consolidated-docs.cjs';

// This runs in Node.js - Don't use client-side code here (browser APIs, JSX...)

// Versioned docs are generated at build time (see scripts/generate-versioned-docs.js)
// and `versions-config.json` is git-ignored. When it is absent (e.g. local authoring
// without generating versions), fall back to a current-docs-only build.
type VersionsConfig = {
  lastVersion: string;
  versions: Record<string, { label: string; path: string; badge: boolean }>;
};

const versionsConfigPath = path.join(__dirname, 'versions-config.json');
const versionsConfig: VersionsConfig | null = fs.existsSync(versionsConfigPath)
  ? (JSON.parse(fs.readFileSync(versionsConfigPath, 'utf8')) as VersionsConfig)
  : null;
const currentDocsPrefix = versionsConfig?.versions.current.path
  ? `/docs/${versionsConfig.versions.current.path}`
  : '/docs';

const docsPrefixes = ['/docs', ...Object.values(versionsConfig?.versions ?? {})
  .map(({path}) => path).filter(Boolean).map((version) => `/docs/${version}`)];
const docRoute = (id: string) => id.endsWith('/index') ? id.slice(0, -'index'.length) : id;
const consolidatedRedirects = docsPrefixes.flatMap((prefix) => Object.entries(consolidatedDocs)
  .map(([from, to]) => ({from: `${prefix}/${docRoute(from)}`, to: `${prefix}/${docRoute(to)}`})));

// Release notes are published once per minor series, under the series' `x.y.0` slug, and
// cover everything since the previous minor. Every retired per-patch post and standalone
// migration guide had a live public URL, so each redirects to the post that now covers it.
const patchSlugs = (minor: string, first: number, last: number) =>
  Array.from({length: last - first + 1}, (_, i) => `release-${minor}.${first + i}`);

// Pre-0.5 upgrade guides shipped as their own pages. The 0.4.0 post carries the only guide
// still worth reading (0.3.x → 0.4.0), so they all land there.
const legacyMigrationSlugs = [
  'migration-0.2.41-to-0.3.2',
  'migration-0.3.x-to-0.4.0',
  ...Array.from({length: 8}, (_, i) => `migration-0.4.${i}-to-0.4.${i + 1}`),
];

const currentReleaseSlugs = ['release-0.4.0', 'release-0.5.0', 'release-0.6.0', 'release-1.0.0'];

// Keyed by the surviving post; the values are slugs that no longer resolve to a page. A
// current slug must never appear in its own list, or it would redirect to itself.
const retiredReleaseSlugs: Record<string, string[]> = {
  'release-0.4.0': ['release-0.3.2', ...patchSlugs('0.4', 1, 18), ...legacyMigrationSlugs],
  'release-0.5.0': [...patchSlugs('0.5', 1, 69), 'release-0.5.52-upgrade-guide'],
  'release-1-2-0': ['release-1.2.0'],
};

const releaseRedirects = [
  ...Object.entries(retiredReleaseSlugs).map(([current, retired]) => ({
    to: `/releases/${current}`,
    from: retired.flatMap((slug) => [`/releases/${slug}`, `/blog/releases/${slug}`]),
  })),
  // Surviving posts kept their slug but moved out of `/blog`.
  ...currentReleaseSlugs.map((slug) => ({
    to: `/releases/${slug}`,
    from: [`/blog/releases/${slug}`],
  })),
  {from: ['/blog', '/blog/releases'], to: '/releases'},
  {from: ['/releases/tags', '/releases/tags/release'], to: '/releases'},
  {from: '/releases/tags/release/page/2', to: '/releases/page/2'},
  {from: '/blog/whats-new-in-0-5', to: '/releases/whats-new-in-0-5'},
];

const config: Config = {
  title: 'CAIPE',
  tagline: 'Build, govern, and run AI agents, skills, and workflows in one place.',
  favicon: 'img/favicon.ico',

  // Future flags, see https://docusaurus.io/docs/api/docusaurus-config#future
  future: {
    v4: true, // Improve compatibility with the upcoming Docusaurus v4
  },

  // GitHub Pages serves the project from the custom domain root.
  url: 'https://caipe.io',
  baseUrl: '/',
  customFields: {
    currentDocsPrefix,
  },

  // GitHub pages deployment config.
  // If you aren't using GitHub pages, you don't need these.
  organizationName: 'cnoe-io', // Usually your GitHub org/user name.
  projectName: 'ai-platform-engineering', // Usually your repo name.

  clientModules: ['./src/clientModules/mermaidFullscreen.js'],

  onBrokenLinks: 'throw',

  // Even if you don't use internationalization, you can use this field to set
  // useful metadata like html lang. For example, if your site is Chinese, you
  // may want to replace "en" with "zh-Hans".
  i18n: {
    defaultLocale: 'en',
    locales: ['en'],
  },

  plugins: [
    [
      require.resolve('./plugins/scoped-docusaurus-lunr-search.cjs'), {
        versionPaths: Object.values(versionsConfig?.versions ?? {}).map(({path}) => path).filter(Boolean),
        languages: ['en'],
        title: { boost: 200 },
        content: { boost: 2 },
        keywords: { boost: 100 }
      }
    ],
    [
      '@docusaurus/plugin-client-redirects',
      {
        // Keep custom-domain links that still include the former GitHub Pages
        // project path valid.
        createRedirects(existingPath: string) {
          return `/ai-platform-engineering${existingPath}`;
        },
        redirects: [
          // GitHub Pages strips the project prefix from legacy host URLs. These
          // historically published docs links also omitted the /docs route.
          {from: '/getting-started/quick-start', to: '/docs/getting-started/quick-start'},
          {from: '/knowledge_bases/graph_rag', to: '/docs/knowledge_bases/'},
          {from: '/docs/features/custom-agents', to: `${currentDocsPrefix}/features/agent-builder`},
          // /docs/index has no real page; redirect to Quick Start
          {from: '/docs/index', to: '/docs/getting-started/quick-start'},
          {from: '/blog/2026/03/04/cncf-sandbox-application', to: `${currentDocsPrefix}/community/cncf-sandbox-application`},
          {from: '/blog/ai-agent-vs-mcp-server', to: `${currentDocsPrefix}/architecture/ai-agent-vs-mcp-server`},
          {from: '/blog/migrate-to-monorepo', to: `${currentDocsPrefix}/development/migrate-to-monorepo`},
          ...['', ...Object.values(versionsConfig?.versions ?? {}).map(({path}) => path).filter(Boolean)]
            .map((version) => {
              const prefix = version ? `/docs/${version}` : '/docs';
              return [
                {from: `${prefix}/agent-ops/`, to: `${prefix}/development/ci-cd-and-releases`},
                {from: `${prefix}/specs/`, to: `${prefix}/development/spec-driven-development`},
              ];
            }).flat(),
          ...consolidatedRedirects,
          ...releaseRedirects,
        ],
      },
    ],
    [
      '@docusaurus/plugin-content-blog',
      {
        id: 'releases',
        path: 'releases',
        routeBasePath: 'releases',
        blogTitle: 'Releases',
        blogDescription: 'CAIPE release notes and upgrade guides',
        showReadingTime: false,
        blogSidebarCount: 'ALL',
        blogSidebarTitle: 'All Releases',
        onInlineTags: 'warn',
        onInlineAuthors: 'warn',
        onUntruncatedBlogPosts: 'warn',
      },
    ],
  ],

  presets: [
    [
      'classic',
      {
        docs: {
          routeBasePath: '/docs',
          exclude: [...GlobExcludeDefault, 'specs/**', 'agent-ops/**', 'changes/**',
            ...Object.keys(consolidatedDocs).map((id) => `${id}.md`)],
          sidebarPath: './sidebars.ts',
          editUrl:
            'https://github.com/caipe-io/ai-platform-engineering/tree/main/docs',
          ...(versionsConfig
            ? {
                lastVersion: versionsConfig.lastVersion,
                versions: versionsConfig.versions,
              }
            : {}),
        },
        blog: false,
        theme: {
          customCss: './src/css/custom.css',
        },
      } satisfies Preset.Options,
    ],
  ],

  themeConfig: {
    image: 'img/logo.svg',
    announcementBar: {
      id: 'holiday-break-2026',
      content:
        '🎄 Holiday break: Maintainers are away through January 4, 2027, and will gradually return to full speed. From December 18 through January 4, we are focusing on urgent security patches. ✨ Community meetings on December 21 and 28 are cancelled; meetings resume Monday, January 4, 2027. 📅 Security questions: <a href="mailto:caipe-security@googlegroups.com">caipe-security@googlegroups.com</a> or <a href="https://github.com/caipe-io/ai-platform-engineering/security">submit a private vulnerability report</a>. 🔐',
      backgroundColor: '#fff3cd',
      textColor: '#3d2b00',
      isCloseable: true,
    },
    colorMode: {
      defaultMode: 'dark',
      disableSwitch: false,
      respectPrefersColorScheme: false,
    },
    navbar: {
      title: 'CAIPE',
      logo: {
        alt: 'CAIPE Logo',
        src: 'img/logo.svg',
      },
      items: [
        {
          type: 'docSidebar',
          sidebarId: 'docsSidebar',
          position: 'left',
          label: 'Docs',
        },
        {to: '/features', label: 'Features', position: 'left'},
        {to: '/roadmap', label: 'Roadmap', position: 'left'},
        {to: '/community', label: 'Community', position: 'left'},
        {to: '/releases', label: 'Releases', position: 'left'},
        ...(versionsConfig ? [{
          type: 'docsVersionDropdown' as const,
          position: 'right' as const,
          dropdownActiveClassDisabled: true,
        }] : []),
        {
          href: 'https://github.com/caipe-io/ai-platform-engineering',
          position: 'right',
          label: 'GitHub',
          className: 'header-github-link',
          'aria-label': 'GitHub repository (opens in a new tab)',
        },
      ],
    },
    footer: {
      style: 'dark',
      links: [
        {
          title: 'Docs',
          items: [
            {
              label: 'Getting Started',
              to: '/docs/getting-started',
            },
            {
              label: 'Architecture',
              to: '/docs/architecture',
            },
            {
              label: 'Install with Helm',
              to: '/docs/getting-started/helm/setup',
            },
            {
              label: 'Contributing',
              to: '/docs/contributing',
            },
            {
              label: 'Releases',
              to: '/releases',
            },
          ],
        },
        {
          title: 'Project',
          items: [
            {
              label: 'GitHub Organization',
              href: 'https://github.com/caipe-io',
            },
            {
              label: 'GitHub Repository',
              href: 'https://github.com/caipe-io/ai-platform-engineering',
            },
            {
              label: 'caipe-cli',
              href: 'https://github.com/caipe-io/caipe-cli',
            },
            {
              label: 'caipe-sandbox',
              href: 'https://github.com/caipe-io/caipe-sandbox',
            },
            {
              label: 'Project Roadmap',
              href: 'https://github.com/orgs/caipe-io/projects/1',
            },
            {
              label: 'GitHub Issue Tracker',
              href: 'https://github.com/caipe-io/ai-platform-engineering/issues',
            },
            {
              label: 'Governance',
              href: 'https://github.com/caipe-io/governance',
            },
          ],
        },
        {
          title: 'Community',
          items: [
            {
              label: 'Community Meeting',
              to: '/community',
            },
            {
              label: 'CNCF Slack',
              href: 'https://cloud-native.slack.com/archives/C08N0AKR52S',
            },
            {
              label: 'Meeting Recordings',
              href: 'https://www.youtube.com/@caipe-io',
            },
          ],
        },
      ],
      logo: {
        alt: 'The Linux Foundation',
        src: 'img/foundation/lf-stacked-white.svg',
        href: 'https://www.linuxfoundation.org/',
        width: 160,
      },
      copyright: `Copyright © ${new Date().getFullYear()} CAIPE a Series of LF Projects, LLC.<br />
        For website terms of use, trademark policy and other project policies please see
        <a href="https://lfprojects.org/policies/">lfprojects.org/policies/</a>.<br />
        The Linux Foundation and The Linux Foundation logo design are registered trademarks of The Linux Foundation.
        Linux is a registered trademark of Linus Torvalds.`,
    },
    prism: {
      theme: prismThemes.github,
      darkTheme: prismThemes.dracula,
      additionalLanguages: [
        'bash',
        'yaml',
        'diff'
      ],
    },
    mermaid: {
      theme: {light: 'neutral', dark: 'dark'},
    },
  } satisfies Preset.ThemeConfig,

  markdown: {
    // Parse .md as CommonMark and reserve MDX syntax for .mdx files.
    format: 'detect',
    mermaid: true,
    hooks: {
      onBrokenMarkdownLinks: 'warn',
    },
  },
  themes: ['@docusaurus/theme-mermaid'],
};

export default config;
