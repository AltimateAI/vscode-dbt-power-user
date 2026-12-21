---
status: new
title: Optimize SQL with Altimate Code — Power User for dbt
description: "Get AI-powered SQL optimization suggestions including join order, predicate pushdown, and query restructuring."
---

# Optimize SQL with Altimate Code

Optimize with Altimate Code analyzes a SQL query (or selected snippet) and suggests rewrites for performance — join order, predicate pushdown, redundant scans, unnecessary `DISTINCT` / `ORDER BY`, and dialect-specific anti-patterns.

/// admonition | Requires the Altimate Workspaces extension
    type: info

Altimate Code features (Explain, Optimize, Change, Translate, Review) open a chat session through the **[Altimate Workspaces](https://marketplace.visualstudio.com/items?itemName=altimateai.vscode-altimate-mcp-server)** extension. Make sure Altimate Workspaces is installed and active before invoking these actions.
///

## Start an optimization

Open a `.sql` (or `.jinja-sql`) file. Optionally select the part you want to optimize — otherwise the whole file is used. You can trigger Optimize from two places.

### 1. Right-click → Altimate Code → Optimize with Altimate Code

Open the right-click context menu on the file, expand the **Altimate Code** submenu, and choose **Optimize with Altimate Code**.

![Right-click Altimate Code → Optimize](images/optimizeAltimateCodeRightClick.png)

/// admonition | Where to find it
    type: tip

**Optimize with Altimate Code** is the second entry in the Altimate Code submenu (after Explain) and only appears on `.sql` / `.jinja-sql` files.
///

### 2. Code lens at the top of the file

A code-lens row appears above every SQL file. Click **⚡ Optimize with Altimate Code** to run the same flow.

![Optimize code lens](images/optimizeAltimateCodeLens.png)

## Review the suggestions in the Altimate Code chat panel

Altimate Code opens in a side panel and returns a rewritten query alongside an explanation of why each change should help. You can ask follow-up questions (e.g. "show me the EXPLAIN plan for the rewrite", or "keep the CTE structure but only fix the join order") in the input box at the bottom.

![Optimize result in Altimate Code](images/optimizeAltimateCodeResult.png)

/// admonition | Please provide feedback on the suggestions using thumbs up / down buttons. Your feedback helps us improve this functionality.
    type: tip
///

/// admonition | This feature requires an API key. You can get it by signing up for free at [www.altimate.ai](https://www.altimate.ai?utm_source=help-docs&utm_medium=referral&utm_campaign=docs-inline-link)
    type: info
///

## Watch the Video

<figure class="video-clip">
<div class="video-clip__frame"><iframe src="https://www.youtube.com/embed/MDN2PSgVAmA?rel=0" title="Debug dbt Models and Profile CTEs in One Click | dbt Power User Spotlight 4" loading="lazy" allow="accelerometer; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe></div>
<figcaption>Video (8:17): Debug dbt Models and Profile CTEs in One Click | dbt Power User Spotlight 4. <a href="https://www.youtube.com/watch?v=MDN2PSgVAmA" target="_blank" rel="noopener">Watch on YouTube</a>.</figcaption>
</figure>
