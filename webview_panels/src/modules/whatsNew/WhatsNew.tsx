import {
  executeRequestInAsync,
  executeRequestInSync,
} from "@modules/app/requestExecutor";
import { panelLogger } from "@modules/logger";
import { TelemetryEvents } from "@telemetryEvents";
import {
  type MouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import "./fonts.scss";
import {
  AltimateWordmark,
  ArrowIcon,
  ExternalArrowIcon,
  FunnelIcon,
  TagIcon,
} from "./icons";
import classes from "./whatsNew.module.scss";

// Tag vocabulary is the changelog source's, not ours — see
// altimate-website `src/data/changelog-taxonomy.js`. Keeping them identical
// means a new source tag renders instead of silently collapsing into
// "improved".
const TAG_ORDER = ["new", "improved", "beta", "fixed"] as const;
type Tag = (typeof TAG_ORDER)[number];

const TAG_LABEL: Record<Tag, string> = {
  new: "New",
  improved: "Improved",
  beta: "Beta",
  fixed: "Fixed",
};

const TAG_COLOR: Record<Tag, string> = {
  new: "var(--accent-success)",
  improved: "var(--accent-teal)",
  beta: "var(--accent-purple)",
  fixed: "var(--text-dim)",
};

interface WhatsNewItem {
  title: string;
  tag: Tag;
  summary: string;
  anchor: string;
  // YYYY-MM-DD — drives both the month grouping and the date stamp.
  date: string;
  // Optional until the changelog source carries a per-product version; the
  // chip simply doesn't render until then.
  version?: string;
}

interface WhatsNewManifest {
  product: string;
  version: string;
  generated_at: string;
  base_url: string;
  items: WhatsNewItem[];
}

interface MonthGroup {
  key: string;
  label: string;
  entries: WhatsNewItem[];
}

// Fixed product-discovery links — Power User for dbt stays the active editor;
// clicking opens the filtered website changelog in the browser.
const PRODUCT_LINKS = [
  {
    label: "Altimate Code",
    url: "https://altimate.ai/products/altimate-code?utm_source=dbt-power-user&utm_medium=extension",
  },
  {
    label: "Altimate MCP Server",
    url: "https://help.altimate.ai/datamates/",
  },
  {
    label: "Snowflake",
    url: "https://altimate.ai/altimate-on-snowflake?utm_source=dbt-power-user&utm_medium=extension",
  },
  {
    label: "Databricks",
    url: "https://altimate.ai/use-cases/altimate-for-databricks?utm_source=dbt-power-user&utm_medium=extension",
  },
];

// Launch banner shown above the feed. Edit this for the next launch; to retire
// it, remove this constant and the banner markup.
const ANNOUNCEMENT = {
  campaign: "datamods_launch",
  label: "New",
  title: "Data Mods for Claude Code",
  description:
    "Mods add live panes right inside Claude Code: a lineage view that follows the model Claude is editing, query results shown as a table, and a list of every dbt run. They also catch broken models and costly BigQuery scans before they ship.",
  cta: "Browse all 14 at datamods.ai",
  url: "https://datamods.ai/?utm_source=dbt-power-user&utm_medium=extension&utm_campaign=datamods_launch&utm_content=whats_new_banner",
};

const FULL_CHANGELOG_URL =
  "https://altimate.ai/changelog?utm_source=dbt-power-user&utm_medium=extension";
const ALTIMATE_SITE_URL =
  "https://altimate.ai?utm_source=dbt-power-user&utm_medium=extension";

/**
 * Click handler for a link that opens outside the editor.
 *
 * `preventDefault` stops the webview iframe navigating to the href, and
 * `stopPropagation` stops the click reaching VS Code's own webview anchor
 * handler, which would otherwise open the URL a second time — once through our
 * `openURL` message, once through the host's native external-link handling.
 * The href stays on the element so it remains a real, focusable link.
 */
const openExternal =
  (open: () => void) =>
  (e: MouseEvent<HTMLAnchorElement>): void => {
    e.preventDefault();
    e.stopPropagation();
    open();
  };

const monthKey = (iso: string): string => iso.slice(0, 7);

const monthLabel = (iso: string): string =>
  new Date(`${iso}T00:00:00`).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
  });

const shortDate = (iso: string): string =>
  new Date(`${iso}T00:00:00`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });

// The feed regularly carries a single entry for this product, so the count
// line has to read "1 update", not "1 updates".
const pluralize = (count: number, word: string): string =>
  count === 1 ? word : `${word}s`;

const openUrl = (url: string): void => {
  executeRequestInAsync("openURL", { url });
};

const track = (eventName: string, properties: Record<string, string>): void => {
  executeRequestInAsync("sendTelemetryEvent", { eventName, properties });
};

const WhatsNew = (): JSX.Element => {
  const [manifest, setManifest] = useState<WhatsNewManifest | null>(null);
  const [error, setError] = useState(false);
  const [activeTags, setActiveTags] = useState<Tag[]>([]);
  const [activeMonth, setActiveMonth] = useState<string | null>(null);

  useEffect(() => {
    executeRequestInSync("getWhatsNewManifest", {})
      .then((response) => setManifest(response as WhatsNewManifest))
      .catch((err) => {
        panelLogger.error("failed to load What's New manifest", err);
        setError(true);
      });
  }, []);

  // Newest first — the month grouping below relies on this order. `items` is
  // checked rather than trusted: it arrives from the host, which may be
  // serving a cached manifest written by an older build.
  const items = useMemo(() => {
    if (!manifest || !Array.isArray(manifest.items)) {
      return [];
    }
    return [...manifest.items].sort((a, b) => b.date.localeCompare(a.date));
  }, [manifest]);

  // Counts are over every item, not the filtered set, so the pills keep
  // showing what's available while a filter is on.
  const counts = useMemo(() => {
    const out = {} as Record<Tag, number>;
    for (const tag of TAG_ORDER) {
      out[tag] = items.filter((item) => item.tag === tag).length;
    }
    return out;
  }, [items]);

  const groups = useMemo((): MonthGroup[] => {
    const shown = activeTags.length
      ? items.filter((item) => activeTags.includes(item.tag))
      : items;
    const out: MonthGroup[] = [];
    const byKey: Record<string, MonthGroup> = {};
    for (const item of shown) {
      const key = monthKey(item.date);
      if (!byKey[key]) {
        byKey[key] = { key, label: monthLabel(item.date), entries: [] };
        out.push(byKey[key]);
      }
      byKey[key].entries.push(item);
    }
    return out;
  }, [items, activeTags]);

  // Month sections, keyed by month. Populated by callback refs so the panel
  // never reaches into the document to find its own nodes.
  const sectionRefs = useRef(new Map<string, HTMLElement>());

  // Scrollspy: highlight the month whose section is currently in view.
  useEffect(() => {
    if (!groups.length) {
      return;
    }
    setActiveMonth(groups[0].key);

    // The observer reports only sections whose intersection *changed*, so the
    // set of visible months is accumulated across callbacks. Recomputing from
    // `entries` alone would ignore months that were already on screen and
    // leave the highlight stuck on a section that has scrolled away.
    const visible = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const key = entry.target.getAttribute("data-month-key");
          if (!key) {
            continue;
          }
          if (entry.isIntersecting) {
            visible.add(key);
          } else {
            visible.delete(key);
          }
        }
        // Rects are read live: the ones on `entries` are snapshots from when
        // the callback was queued and go stale during a fast scroll.
        let topKey: string | null = null;
        let topOffset = Number.POSITIVE_INFINITY;
        for (const key of visible) {
          const el = sectionRefs.current.get(key);
          if (!el) {
            continue;
          }
          const top = el.getBoundingClientRect().top;
          if (top < topOffset) {
            topOffset = top;
            topKey = key;
          }
        }
        if (topKey) {
          setActiveMonth(topKey);
        }
      },
      { rootMargin: "-90px 0px -70% 0px" },
    );
    for (const group of groups) {
      const el = sectionRefs.current.get(group.key);
      if (el) {
        observer.observe(el);
      }
    }
    return () => observer.disconnect();
  }, [groups]);

  // Every event carries the running version so engagement can be read per
  // release rather than as one undifferentiated pile.
  const trackWithVersion = useCallback(
    (eventName: string, properties: Record<string, string> = {}): void => {
      track(eventName, { version: manifest?.version ?? "", ...properties });
    },
    [manifest],
  );

  // The ref is the synchronous source of truth for the toggle decision.
  // Reading `activeTags` directly would go stale between two clicks landing in
  // the same render (reporting "enabled" twice for an on/off pair), and
  // deciding inside the state updater would double-fire under StrictMode,
  // which invokes updaters twice.
  const activeTagsRef = useRef<Tag[]>([]);

  const toggleTag = useCallback(
    (tag: Tag): void => {
      const enabling = !activeTagsRef.current.includes(tag);
      const next = enabling
        ? [...activeTagsRef.current, tag]
        : activeTagsRef.current.filter((t) => t !== tag);
      activeTagsRef.current = next;
      trackWithVersion(TelemetryEvents["WhatsNew/FilterToggled"], {
        tag,
        enabled: String(enabling),
      });
      setActiveTags(next);
    },
    [trackWithVersion],
  );

  // Reached only if a filter can ever select zero entries. Today it can't —
  // pills with no entries are disabled, and filters union rather than
  // intersect — so this is a fallback, not a tracked path.
  const clearFilters = useCallback((): void => {
    activeTagsRef.current = [];
    setActiveTags([]);
  }, []);

  const onTimelineNavigate = useCallback(
    (month: string): void => {
      trackWithVersion(TelemetryEvents["WhatsNew/TimelineNavigated"], {
        month,
      });
    },
    [trackWithVersion],
  );

  const onProductLink = useCallback(
    (product: string, url: string): void => {
      trackWithVersion(TelemetryEvents["WhatsNew/ProductLinkClicked"], {
        product,
      });
      openUrl(url);
    },
    [trackWithVersion],
  );

  const onSiteLink = useCallback(
    (source: string): void => {
      trackWithVersion(TelemetryEvents["WhatsNew/SiteLinkClicked"], { source });
      openUrl(ALTIMATE_SITE_URL);
    },
    [trackWithVersion],
  );

  const onAnnouncement = useCallback((): void => {
    trackWithVersion(TelemetryEvents["WhatsNew/AnnouncementClicked"], {
      campaign: ANNOUNCEMENT.campaign,
    });
    openUrl(ANNOUNCEMENT.url);
  }, [trackWithVersion]);

  // `source` distinguishes the topbar link, the hero CTA, the footer link and
  // the error state — they all lead to the same place, so without it we can't
  // tell which one readers actually use.
  const onFullChangelog = useCallback(
    (source: string): void => {
      trackWithVersion(TelemetryEvents["WhatsNew/FullChangelogClicked"], {
        source,
      });
      openUrl(manifest?.base_url ?? FULL_CHANGELOG_URL);
    },
    [manifest, trackWithVersion],
  );

  if (error) {
    return (
      <div className={classes.page}>
        <div className={classes.stateWrap}>
          <p>Couldn&apos;t load What&apos;s New right now.</p>
          <a
            href={FULL_CHANGELOG_URL}
            title={`Open ${FULL_CHANGELOG_URL} in your browser`}
            onClick={openExternal(() => onFullChangelog("error_state"))}
          >
            Open the full changelog →
          </a>
        </div>
      </div>
    );
  }

  if (!manifest) {
    return (
      <div className={classes.page}>
        <div className={classes.stateWrap}>
          <div className={classes.spinner} role="status" aria-label="Loading" />
        </div>
      </div>
    );
  }

  const shownCount = groups.reduce((n, g) => n + g.entries.length, 0);

  return (
    <div className={classes.page}>
      <div className={classes.topbar}>
        <a
          className={classes.topbarLogo}
          href="https://altimate.ai?utm_source=dbt-power-user&utm_medium=extension"
          aria-label="Altimate AI"
          title="Open altimate.ai in your browser"
          onClick={openExternal(() => onSiteLink("logo"))}
        >
          <AltimateWordmark />
        </a>
        <div className={classes.topbarLinks}>
          <a
            className={classes.topbarLink}
            href={FULL_CHANGELOG_URL}
            title={`Open ${FULL_CHANGELOG_URL} in your browser`}
            onClick={openExternal(() => onFullChangelog("topbar"))}
          >
            Full changelog
          </a>
          <a
            className={classes.topbarLink}
            href="https://altimate.ai?utm_source=dbt-power-user&utm_medium=extension"
            title="Open altimate.ai in your browser"
            onClick={openExternal(() => onSiteLink("topbar"))}
          >
            altimate.ai
          </a>
        </div>
      </div>

      <header className={classes.header}>
        <div className={classes.headerMain}>
          <p className={classes.eyebrow}>Extension release notes</p>
          <h1 className={classes.title}>What&apos;s New</h1>
          <p className={classes.sub}>
            Every shipped update to <strong>Power User for dbt</strong>
            {manifest.version ? (
              <> — you&apos;re on {manifest.version}.</>
            ) : (
              "."
            )}
          </p>
          <a
            className={classes.cta}
            href={manifest.base_url}
            title={`Open ${manifest.base_url} in your browser`}
            onClick={openExternal(() => onFullChangelog("cta"))}
          >
            View full changelog
            <ArrowIcon />
          </a>
        </div>

        <aside className={classes.aside} aria-label="Also from Altimate AI">
          <span className={classes.asideLegend}>Also from Altimate AI</span>
          <nav className={classes.asideLinks}>
            {PRODUCT_LINKS.map((link) => (
              <a
                key={link.label}
                className={classes.asideLink}
                href={link.url}
                title={`Open ${link.url} in your browser`}
                onClick={openExternal(() =>
                  onProductLink(link.label, link.url),
                )}
              >
                {link.label}
                <ExternalArrowIcon className={classes.asideArrow} />
              </a>
            ))}
          </nav>
        </aside>
      </header>

      <a
        className={classes.announcement}
        href={ANNOUNCEMENT.url}
        title={`Open ${ANNOUNCEMENT.url} in your browser`}
        onClick={openExternal(onAnnouncement)}
      >
        <span className={classes.announcementLabel}>{ANNOUNCEMENT.label}</span>
        <span className={classes.announcementBody}>
          <strong className={classes.announcementTitle}>
            {ANNOUNCEMENT.title}
          </strong>
          <span className={classes.announcementDesc}>
            {ANNOUNCEMENT.description}
          </span>
        </span>
        <span className={classes.announcementCta}>
          {ANNOUNCEMENT.cta}
          <ExternalArrowIcon />
        </span>
      </a>

      <div className={classes.toolbar}>
        <div
          className={classes.filters}
          role="group"
          aria-label="Filter by change type"
        >
          <span className={classes.filtersLabel}>
            <FunnelIcon />
            Filter by type
          </span>
          {TAG_ORDER.map((tag) => (
            <button
              key={tag}
              className={classes.filter}
              type="button"
              data-active={activeTags.includes(tag)}
              aria-pressed={activeTags.includes(tag)}
              disabled={counts[tag] === 0}
              onClick={() => toggleTag(tag)}
            >
              <span
                className={classes.filterDot}
                style={{ background: TAG_COLOR[tag] }}
              />
              {TAG_LABEL[tag]}
              <span className={classes.filterCount}>{counts[tag]}</span>
            </button>
          ))}
        </div>
      </div>

      <div className={classes.shell}>
        <aside className={classes.timeline} aria-label="Changelog timeline">
          <span className={classes.timelineLegend}>Timeline</span>
          <nav className={classes.timelineNav}>
            {groups.map((group) => (
              <button
                key={group.key}
                className={classes.timelineLink}
                type="button"
                data-active={activeMonth === group.key}
                onClick={() => {
                  onTimelineNavigate(group.key);
                  setActiveMonth(group.key);
                  sectionRefs.current
                    .get(group.key)
                    ?.scrollIntoView({ behavior: "smooth", block: "start" });
                }}
              >
                {group.label}
              </button>
            ))}
          </nav>
        </aside>

        <div className={classes.feed}>
          <div className={classes.feedHead}>
            <span className={classes.resultsCount}>
              {shownCount === items.length
                ? `${items.length} ${pluralize(items.length, "update")}`
                : `Showing ${shownCount} of ${items.length} ${pluralize(
                    items.length,
                    "update",
                  )}`}
            </span>
          </div>

          {groups.map((group) => (
            <section
              key={group.key}
              className={classes.month}
              data-month-key={group.key}
              ref={(el) => {
                if (el) {
                  sectionRefs.current.set(group.key, el);
                } else {
                  sectionRefs.current.delete(group.key);
                }
              }}
            >
              <h2 className={classes.monthHead}>{group.label}</h2>
              <ol className={classes.entries}>
                {group.entries.map((item) => (
                  <li key={item.anchor} className={classes.entry}>
                    <span
                      className={classes.entryDot}
                      style={{ background: TAG_COLOR[item.tag] }}
                    />
                    <div className={classes.entryBody}>
                      <div className={classes.entryBadges}>
                        <span
                          className={classes.tag}
                          style={{ color: TAG_COLOR[item.tag] }}
                        >
                          <TagIcon tag={item.tag} />
                          {TAG_LABEL[item.tag]}
                        </span>
                        {item.version ? (
                          <span
                            className={`${classes.chip} ${classes.chipVer}`}
                          >
                            v{item.version}
                          </span>
                        ) : null}
                        <span className={classes.entryDate}>
                          {shortDate(item.date)}
                        </span>
                      </div>
                      {/*
                        Deliberately not a link. `base_url + anchor` resolves to
                        the entry on the public changelog, but that entry holds
                        the same tag/date/title/description rendered here — so
                        the click is a round trip to text the reader just read.
                        The "View full changelog" CTA covers the case that does
                        earn a trip out: other products and older releases.
                        `anchor` stays as the stable key.
                      */}
                      <h3 className={classes.entryTitle}>{item.title}</h3>
                      <p className={classes.entryDesc}>{item.summary}</p>
                    </div>
                  </li>
                ))}
              </ol>
            </section>
          ))}

          {shownCount === 0 ? (
            <div className={classes.empty}>
              <p>No updates match these filters.</p>
              <button
                type="button"
                className={classes.emptyButton}
                onClick={clearFilters}
              >
                Clear filters
              </button>
            </div>
          ) : null}
        </div>
      </div>

      <footer className={classes.foot}>
        Altimate AI ·{" "}
        <a
          href={FULL_CHANGELOG_URL}
          title={`Open ${FULL_CHANGELOG_URL} in your browser`}
          onClick={openExternal(() => onFullChangelog("footer"))}
        >
          See the full platform changelog →
        </a>
      </footer>
    </div>
  );
};

export default WhatsNew;
