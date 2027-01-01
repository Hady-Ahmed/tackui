import Image, { type StaticImageData } from "next/image";
import Link from "next/link";
import type { CSSProperties } from "react";
import tackLogo from "@/app/icon.svg";
import { getCurrentUser } from "@/lib/auth/context";
import { AGENTOS_ENABLED, DIRECT_CHAT_ENABLED, DIRECT_CHAT_OPENROUTER_API_KEY } from "@/lib/config/agentos";
import { BILLING_ENABLED } from "@/lib/config/saas";
import { DATA_SOURCE_ENGINES, type DataSourceEngine } from "@/lib/data-sources/contract";
import { demoChatHref, demoPanelHref } from "@/lib/demo/demo-location";
import { sampleAnswers, sampleStoreInsightsQuestion } from "@/lib/demo/sample-shop";
import { appsEnabled } from "@/lib/integrations/composio/client";
import githubLogo from "./app-logos/github.svg";
import gmailLogo from "./app-logos/gmail.svg";
import googleDriveLogo from "./app-logos/googledrive.svg";
import notionLogo from "./app-logos/notion.svg";
import slackLogo from "./app-logos/slack.svg";
import { KNOWLEDGE_ACCEPT_EXTENSIONS } from "./builder/builder-config";
import sqlServerLogo from "./database-logos/microsoftsqlserver.svg";
import mysqlLogo from "./database-logos/mysql.svg";
import postgresLogo from "./database-logos/postgresql.svg";
import snowflakeLogo from "./database-logos/snowflake.svg";
import { DemoIcon, type DemoIconName } from "./demo/demo-icon";
import sampleMug from "./demo/moss-glaze-mug.webp";
import { LandingMotion } from "./landing-motion";
import anthropicLogo from "./provider-logos/anthropic.svg";
import azureLogo from "./provider-logos/azure-color.svg";
import deepseekLogo from "./provider-logos/deepseek-color.svg";
import geminiLogo from "./provider-logos/gemini-color.svg";
import groqLogo from "./provider-logos/groq.svg";
import openaiLogo from "./provider-logos/openai.svg";
import openrouterLogo from "./provider-logos/openrouter.svg";
import { ThemeToggle } from "./theme-toggle";
import styles from "./landing.module.css";

const githubHref = "https://github.com/Hady-Ahmed/tackui";
const sampleHref = demoPanelHref("chat");
const missionHref = demoPanelHref("mission");
const advertisedAppCount = 150;

const modelProviders = [
  { name: "OpenAI", logo: openaiLogo, monochrome: true },
  { name: "Anthropic", logo: anthropicLogo, monochrome: true },
  { name: "Google Gemini", logo: geminiLogo, monochrome: false },
  { name: "DeepSeek", logo: deepseekLogo, monochrome: false },
  { name: "Groq", logo: groqLogo, monochrome: true },
  { name: "OpenRouter", logo: openrouterLogo, monochrome: true },
  { name: "Azure", logo: azureLogo, monochrome: false },
];

const featuredApps = [
  { name: "Gmail", logo: gmailLogo },
  { name: "Google Drive", logo: googleDriveLogo },
  { name: "Slack", logo: slackLogo },
  { name: "Notion", logo: notionLogo },
  { name: "GitHub", logo: githubLogo },
];

const engineLogos = {
  postgres: postgresLogo,
  mysql: mysqlLogo,
  mssql: sqlServerLogo,
  snowflake: snowflakeLogo,
} satisfies Record<DataSourceEngine, StaticImageData>;

const fileTypeIcons: Partial<Record<string, DemoIconName>> = {
  ".csv": "spreadsheet",
  ".xlsx": "spreadsheet",
  ".xls": "spreadsheet",
  ".pptx": "slides",
  ".json": "code",
};

const agentWorkflows = [
  {
    id: "data",
    icon: "chart",
    title: "Query your databases",
    description: "Ask an agent about live workspace data. Explore the answer as a chart or table, inspect the SQL, and download the CSV.",
    link: "Explore a sample sales chart",
    href: demoChatHref("products"),
  },
  {
    id: "knowledge",
    icon: "document",
    title: "Get answers from your documents",
    description: "Create a reusable knowledge base from your documents and attach it to an agent. Ask a question and see the source behind the answer.",
    link: "Ask the sample knowledge base",
    href: demoChatHref("returns"),
  },
  {
    id: "apps",
    icon: "mail",
    title: "Take action in your apps",
    description: "Give agents access to connected apps, built-in tools, and MCP servers. Choose which actions can run automatically and which need your approval.",
    link: "Try a research and email workflow",
    href: demoChatHref("research"),
  },
] satisfies { id: string; icon: DemoIconName; title: string; description: string; link: string; href: string }[];

const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

function Arrow() {
  return <DemoIcon name="arrow" className={styles.arrow} />;
}

function DatabaseEngines() {
  return (
    <ul className={styles.logoList} role="list" aria-label="Supported database engines">
      {(Object.keys(engineLogos) as DataSourceEngine[]).map((engine) => (
        <li key={engine}>
          <Image src={engineLogos[engine]} width={16} height={16} alt="" unoptimized className={styles.engineLogo} />
          {DATA_SOURCE_ENGINES[engine].label}
        </li>
      ))}
    </ul>
  );
}

function KnowledgeFileTypes() {
  return (
    <ul className={styles.logoList} role="list" aria-label="Supported knowledge base file types">
      {KNOWLEDGE_ACCEPT_EXTENSIONS.map((extension) => (
        <li key={extension}>
          <DemoIcon name={fileTypeIcons[extension] ?? "document"} className={styles.fileTypeIcon} />
          {extension.slice(1).toUpperCase()}
        </li>
      ))}
    </ul>
  );
}

function AppExamples() {
  return (
    <ul className={styles.appExamples} role="list" aria-label="Examples of connectable apps">
      {featuredApps.map(({ name, logo }) => (
        <li className={styles.appExampleLogo} key={name}>
          <Image src={logo} width={22} height={22} alt={name} title={name} unoptimized />
        </li>
      ))}
      <li>
        <Link href="/apps" prefetch={false} className={styles.textLink}>
          <span className={styles.appCountTile} aria-hidden="true">+{advertisedAppCount}</span>
          Browse apps <Arrow />
        </Link>
      </li>
    </ul>
  );
}

function ShopAnalystPreview() {
  const question = Array.from(sampleStoreInsightsQuestion.text);
  const result = sampleAnswers[sampleStoreInsightsQuestion.id].result;
  if (!result?.rows.length) return null;

  const rows = result.rows.slice(0, 3).map((row) => ({
    product: String(row.product),
    revenue: Number(row.revenue_usd),
  }));
  const [leader] = rows;

  return (
    <figure className={styles.productPreview} aria-labelledby="shop-analyst-example" data-landing-motion="conversation">
      <figcaption id="shop-analyst-example" className={styles.previewHeader}>
        <DemoIcon name="chat" />Shop analyst
      </figcaption>
      <div className={styles.previewConversation}>
        <div className={styles.previewMessages}>
          <p className={styles.prompt} data-conversation-prompt>
            <span className={styles.promptText}>{sampleStoreInsightsQuestion.text}</span>
            <span className={styles.promptTyping} aria-hidden="true">
              {question.map((character, index) => (
                <span key={index} style={{ "--character-progress": index / question.length } as CSSProperties}>{character}</span>
              ))}
            </span>
          </p>
          <div className={styles.reply}>
            <Image src={tackLogo} width={28} height={28} alt="" unoptimized />
            <div className={styles.replyContent}>
              <span className={styles.thinking} aria-hidden="true">
                <span className={styles.thinkingDots}><i /><i /><i /></span>Thinking
              </span>
              <p className={styles.queryStatus}><DemoIcon name="check" />Queried {result.source.toLowerCase()}</p>
              <p data-conversation-answer><strong>{leader.product}</strong> led December sales with <strong>{currency.format(leader.revenue)}</strong> in revenue.</p>
            </div>
          </div>
        </div>
        <div className={styles.chartResult} data-landing-motion="chart">
          <p className={styles.chartTitle}><DemoIcon name="chart" />{result.chart?.title}</p>
          <dl className={styles.chart}>
            {rows.map(({ product, revenue }) => (
              <div key={product} className={styles.chartRow}>
                <dt>{product}</dt>
                <dd>
                  <div aria-hidden="true" className={styles.chartTrack}>
                    <span style={{ width: `${leader.revenue > 0 ? revenue / leader.revenue * 100 : 0}%` }} />
                  </div>
                  <span>{currency.format(revenue)}</span>
                </dd>
              </div>
            ))}
          </dl>
          <Link href={demoChatHref(sampleStoreInsightsQuestion.id)} prefetch={false} className={styles.previewLink}>
            Try this query <Arrow />
          </Link>
        </div>
      </div>
    </figure>
  );
}

function MissionSection() {
  return (
    <section id="missions" className={styles.mission} aria-labelledby="missions-heading">
      <div className={`${styles.frame} ${styles.missionGrid}`}>
        <div className={styles.missionCopy}>
          <h2 id="missions-heading">Give ongoing work a Mission.</h2>
          <p>Set a goal and a schedule. Your Mission keeps working in the background, reports what changed, and asks for approval when it needs you.</p>
          <p>Follow each check-in in the timeline and step in to steer, approve an action, or pause the work.</p>
          <Link href={missionHref} prefetch={false} className={styles.missionAction}>
            Try the Mission demo <Arrow />
          </Link>
        </div>
        <figure className={styles.missionPreview} aria-label="Sample shop Mission timeline" data-landing-motion data-landing-entrance>
          <div className={styles.missionPreviewHeader}>
            <div className={styles.missionMark}><DemoIcon name="mission" /></div>
            <div>
              <p>Sample Mission</p>
              <strong>Manage my store</strong>
            </div>
            <span className={styles.schedule}>Daily · 9 AM</span>
          </div>
          <ol className={styles.timeline}>
            <li>
              <span className={styles.timelineMark}><DemoIcon name="check" /></span>
              <div><strong>Sales recap</strong><p>$684 in yesterday’s sales.</p></div>
            </li>
            <li>
              <span className={styles.timelineMark}><DemoIcon name="chart" /></span>
              <div><strong>Low stock flagged</strong><p>Only 6 moss glaze mugs left.</p></div>
            </li>
            <li className={styles.pending} data-landing-motion>
              <span className={styles.timelineMark}><DemoIcon name="mail" /></span>
              <div><strong>Restock request ready</strong><p>Waiting for your approval to send.</p></div>
              <Image src={sampleMug} width={48} height={48} alt="" />
            </li>
          </ol>
          <div className={styles.nextCheckIn}><span />Next check-in tomorrow at 9 AM</div>
        </figure>
      </div>
    </section>
  );
}

function AgentPaths() {
  return (
    <section id="agent-catalog" className={`${styles.frame} ${styles.agentPaths}`} aria-labelledby="agent-paths-heading">
      <h2 id="agent-paths-heading">Get an agent your way.</h2>
      <div className={styles.paths}>
        {AGENTOS_ENABLED && (
          <div data-landing-motion="path" data-landing-entrance>
            <h3><DemoIcon name="builder" className={styles.pathIcon} />Build one</h3>
            <p>Give it instructions, choose a model, and add the knowledge and tools it needs. Build it in your workspace without code.</p>
            <Link href={demoPanelHref("builder")} prefetch={false} className={styles.textLink}>Try the builder <Arrow /></Link>
          </div>
        )}
        <div data-landing-motion="path" data-landing-entrance>
          <h3><DemoIcon name="catalog" className={styles.pathIcon} />Install one</h3>
          <p>Find a ready-made agent in the catalog and see what it needs before adding it to your workspace.</p>
          <Link href="/catalog" className={styles.textLink}>Browse the catalog <Arrow /></Link>
        </div>
        <div data-landing-motion="path" data-landing-entrance>
          <h3><DemoIcon name="plug" className={styles.pathIcon} />Connect one</h3>
          <p>Bring your own AG-UI backend and use it in the same chat, with streaming replies, tool activity, and saved conversations.</p>
          <a href="https://docs.ag-ui.com/quickstart/server" className={styles.textLink}>Connect an AG-UI agent <Arrow /></a>
        </div>
      </div>
    </section>
  );
}

export async function Landing() {
  const user = await getCurrentUser();
  const appHref = user ? "/app" : "/signup";
  const appCatalogEnabled = appsEnabled();
  const startLabel = DIRECT_CHAT_ENABLED ? "Start chatting" : user ? "Open workspace" : "Get started";
  const modelAccessNote = DIRECT_CHAT_OPENROUTER_API_KEY
    ? "Bring your own API key or start with the included free OpenRouter option."
    : "Connect your own API key from a supported model provider.";

  return (
    <div className={styles.page}>
      <a href="#landing-content" className={styles.skip}>Skip to content</a>
      <header className={styles.header}>
        <div className={`${styles.frame} ${styles.headerInner}`}>
          <Link href="/" className={styles.brand}>
            <Image src={tackLogo} width={30} height={30} alt="" unoptimized />
            TackUI
          </Link>
          <nav aria-label="Main navigation" className={styles.nav}>
            {AGENTOS_ENABLED && <a href="#agents">What agents do</a>}
            <a href="#missions">Missions</a>
            <Link href="/catalog">Agent catalog</Link>
            {BILLING_ENABLED && <Link href="/pricing">Pricing</Link>}
          </nav>
          <div className={styles.account}>
            <ThemeToggle collapsed />
            {!user && <Link href="/login" className={styles.signIn}>Sign in</Link>}
            <Link href={appHref} className={styles.headerAction}>{user ? "Go to app" : "Sign up"}</Link>
          </div>
        </div>
      </header>

      <LandingMotion id="landing-content" tabIndex={-1}>
        <section className={`${styles.frame} ${styles.hero}`} aria-labelledby="landing-heading">
          <div className={styles.heroIntro}>
            <h1 id="landing-heading">{DIRECT_CHAT_ENABLED ? <>Start with a chat.<br /><span>Put AI to work.</span></> : <>Your AI agents,<br /><span>in one workspace.</span></>}</h1>
            <div className={styles.heroDetails}>
              <p>{DIRECT_CHAT_ENABLED
                ? "Pick a model and start a conversation. Build an agent that works with your data and apps, or give a Mission a goal to work on in the background."
                : "Install an agent from the catalog or connect your own backend. Explore what agents and background Missions can do in the sample shop."}</p>
              <div className={styles.actions}>
                <Link href={appHref} className={styles.primaryAction}>{startLabel} <Arrow /></Link>
                <Link href={sampleHref} prefetch={false} className={styles.secondaryAction}>Try the demo</Link>
              </div>
              <p className={styles.heroNote}>{DIRECT_CHAT_ENABLED ? modelAccessNote : "Explore the sample shop without an account."}</p>
              {DIRECT_CHAT_ENABLED && (
                <ul className={styles.logoList} role="list" aria-label="Examples of supported model providers">
                  {modelProviders.map(({ name, logo, monochrome }) => (
                    <li key={name}>
                      <Image src={logo} width={16} height={16} alt="" unoptimized className={monochrome ? styles.monochromeLogo : undefined} />
                      {name}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          <ShopAnalystPreview />
        </section>

        {AGENTOS_ENABLED && (
          <section id="agents" className={`${styles.frame} ${styles.workflows}`} aria-labelledby="workflows-heading">
            <div className={styles.workflowIntro}>
              <h2 id="workflows-heading">Ask your data. Act in your apps.</h2>
              <p>Connect the sources you use and choose what each agent can see and do.</p>
            </div>
            <div className={styles.workflowList}>
              {agentWorkflows.map(({ id, icon, title, description, link, href }) => {
                const showApps = id === "apps" && appCatalogEnabled;
                return (
                  <div key={id} className={styles.workflow} data-landing-motion data-landing-entrance>
                    <DemoIcon name={icon} className={styles.workflowIcon} />
                    <div>
                      <h3>{title}</h3>
                      <p>{showApps
                        ? `Give agents access to ${advertisedAppCount}+ apps through Composio, as well as built-in tools and MCP servers. Choose which actions need your approval.`
                        : description}</p>
                      {id === "data" && <DatabaseEngines />}
                      {id === "knowledge" && <KnowledgeFileTypes />}
                      {showApps && <AppExamples />}
                      <Link href={href} prefetch={false} className={styles.textLink}>{link} <Arrow /></Link>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        <MissionSection />
        <AgentPaths />

        <section className={styles.closing} aria-labelledby="closing-heading" data-landing-motion data-landing-entrance>
          <div className={`${styles.frame} ${styles.closingInner}`}>
            <h2 id="closing-heading">{DIRECT_CHAT_ENABLED ? "What will you work on first?" : "Open your own workspace."}</h2>
            <div className={styles.actions}>
              <Link href={appHref} className={styles.primaryAction}>{startLabel} <Arrow /></Link>
              <Link href={sampleHref} prefetch={false} className={styles.secondaryAction}>Explore the sample shop</Link>
            </div>
          </div>
        </section>
      </LandingMotion>

      <footer className={`${styles.frame} ${styles.footer}`}>
        <p>© {new Date().getFullYear()} TackUI</p>
        <nav aria-label="Footer navigation">
          {BILLING_ENABLED && <Link href="/pricing">Pricing</Link>}
          <Link href="/terms">Terms</Link>
          <Link href="/privacy">Privacy</Link>
          <a href={githubHref}>Self-host on GitHub</a>
        </nav>
      </footer>
    </div>
  );
}
